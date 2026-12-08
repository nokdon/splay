import { randomUUID } from "node:crypto";
import { acpUpdate, array, object, string, type Json } from "./events";
import { AgentProcess } from "./process";
import type { AdapterRequest, AdapterResult } from "./run";

class RpcError extends Error {
  constructor(readonly code: number, message: string) { super(message); }
}

export class AcpUnavailable extends Error {}
class AcpClosed extends Error {}

interface Pending {
  resolve: (value: Json) => void;
  reject: (error: Error) => void;
  timer?: NodeJS.Timeout;
}

function sessionMissing(error: unknown): boolean {
  return error instanceof RpcError && (error.code === -32601 || error.code === -32602 ||
    /session.*(?:not found|unknown|not loaded|does not exist)|no (?:saved )?session/i.test(error.message));
}

export async function runAcp(options: AdapterRequest): Promise<AdapterResult> {
  const pending = new Map<number, Pending>();
  let nextId = 0;
  let listening = false;
  let session = "";
  let settled = false;
  let prompted = false;

  const child = new AgentProcess(options.executable, ["acp", "--stdio", "--sandbox"], options.cwd, options.path, options.files,
    async message => {
      if (typeof message.id === "number" && (message.result !== undefined || message.error !== undefined)) {
        const request = pending.get(message.id);
        if (!request) return;
        pending.delete(message.id);
        clearTimeout(request.timer);
        if (message.error !== undefined) {
          const error = object(message.error);
          request.reject(new RpcError(Number(error.code), string(error.message) || "ACP request failed"));
        } else request.resolve(object(message.result));
        return;
      }
      if (message.method === "session/update") {
        const update = object(message.params);
        if (listening && (update.sessionId === session || update.sessionId === undefined)) {
          for (const event of acpUpdate(update.update)) await options.emit(event);
        }
      }
      if (message.id !== undefined && typeof message.method === "string") {
        if (message.method !== "session/request_permission") {
          child.write({ jsonrpc: "2.0", id: message.id, error: { code: -32601, message: "Client method unavailable" } });
          return;
        }
        void approve(message).catch(() => {});
      }
    }, options.signal, () => {
      if (session) child.write({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: session } });
    });

  async function approve(message: Json): Promise<void> {
    const request = object(message.params);
    const choices = array(request.options).map(object);
    const allow = string(choices.find(choice => choice.kind === "allow_once")?.optionId);
    const reject = string(choices.find(choice => choice.kind === "reject_once")?.optionId);
    const tool = object(request.toolCall);
    const input = object(tool.rawInput);
    const details = string(input.CommandLine) || string(input.command) || string(tool.title) || "Tool permission";
    let decision: boolean | null = null;
    if (listening && request.sessionId === session) {
      decision = await options.permission({ id: randomUUID(), title: details.slice(0, 1000), canAllow: !!allow });
    }
    const id = decision === true ? allow : decision === false ? reject : "";
    child.write({ jsonrpc: "2.0", id: message.id, result: {
      outcome: id ? { outcome: "selected", optionId: id } : { outcome: "cancelled" },
    } });
  }

  function rpc(method: string, params: Json, timeout?: number): Promise<Json> {
    if (settled || options.signal.aborted) return Promise.reject(new AcpClosed("ACP process closed"));
    const id = ++nextId;
    return new Promise((resolve, reject) => {
      const request: Pending = { resolve, reject };
      if (timeout) request.timer = setTimeout(() => {
        pending.delete(id);
        reject(new Error(`ACP ${method} timed out`));
      }, timeout);
      pending.set(id, request);
      child.write({ jsonrpc: "2.0", id, method, params });
    });
  }

  function ended(error: Error): void {
    settled = true;
    for (const request of pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    pending.clear();
  }
  void child.done.then(exit => {
    ended(new AcpClosed(exit.diagnostic || `ACP process exited (${exit.code ?? exit.signal})`));
  }, error => ended(new AcpClosed((error as Error).message)));

  try {
    let init: Json;
    try {
      init = await rpc("initialize", {
        protocolVersion: 1, clientCapabilities: {}, clientInfo: { name: "splay", version: "0.1.0" },
      }, 12000);
      if (init.protocolVersion !== 1) throw new Error("Antigravity did not negotiate ACP v1");
    } catch (error) {
      throw new AcpUnavailable((error as Error).message);
    }
    const caps = object(init.agentCapabilities);
    const sessions = object(caps.sessionCapabilities ?? caps.session_capabilities);
    const native = options.native?.session.transport === "acp" ? options.native : undefined;
    const params = { cwd: options.cwd, mcpServers: [] };
    let continuity: AdapterResult["continuity"] = options.handoff ? "transcript" : "new";
    if (native) {
      const method = native.mode === "fork"
        ? (sessions.fork !== undefined ? "session/fork" : "")
        : (sessions.resume !== undefined ? "session/resume" : caps.loadSession === true ? "session/load" : "");
      if (method) {
        try {
          const result = await rpc(method, { ...params, sessionId: native.session.id }, 30000);
          session = native.mode === "resume" ? string(result.sessionId) || native.session.id : string(result.sessionId);
          if (native.mode === "fork" && session === native.session.id) session = "";
          if (session) continuity = native.mode === "fork" ? "forked" : "resumed";
        } catch (error) {
          if (!sessionMissing(error)) throw error;
          await options.emit({ type: "diagnostic", text: "Antigravity could not open the saved session. Carrying over the checkpoint transcript." });
        }
      }
    }
    if (!session) {
      try {
        const created = await rpc("session/new", params, 30000);
        session = string(created.sessionId);
      } catch (error) {
        if (error instanceof RpcError && error.code === -32601) throw new AcpUnavailable(error.message);
        throw error;
      }
      if (!session) throw new AcpUnavailable("Antigravity ACP did not return a session ID");
    }
    await options.emit({ type: "session", id: session });
    listening = true;
    prompted = true;
    await options.emit({ type: "started" });
    const actual = continuity === "forked" || continuity === "resumed" || !options.handoff
      ? options.prompt : options.handoff + options.prompt;
    const result = await rpc("session/prompt", { sessionId: session, prompt: [{ type: "text", text: actual }] });
    const ok = result.stopReason === "end_turn";
    const error = ok ? undefined : `Antigravity stopped: ${string(result.stopReason) || "unknown reason"}`;
    await options.emit({ type: "finished", ok, error });
    return { transport: "acp", sessionId: session, ok, error, continuity };
  } catch (error) {
    if (!prompted && error instanceof AcpUnavailable) throw error;
    if (!prompted && error instanceof AcpClosed) throw new AcpUnavailable(error.message);
    return { transport: "acp", sessionId: session, ok: false, error: (error as Error).message,
      continuity: options.handoff ? "transcript" : "new" };
  } finally {
    child.child.stdin.end();
    const closed = child.done.catch(() => {});
    await Promise.race([closed, new Promise<void>(resolve => setTimeout(resolve, 350).unref())]);
    if (!settled) await child.stop();
    await closed;
    // Permission callbacks are settled by the engine on cancellation or completion.
    listening = false;
  }
}
