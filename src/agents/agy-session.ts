import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import type { NativeBoundary } from "../types";
import { agyStep, nativeEvents } from "../native-turns";
import { object, string, type Json } from "./events";
import { withLocalRpc, type LocalRpc } from "./local-rpc";

export const agyHistoricalLimit = "Antigravity CLI has no historical cutoff. Native continuation is available at its latest verified turn.";

export function agyTranscript(home: string, id: string): string {
  return join(home, "brain", id, ".system_generated", "logs", "transcript.jsonl");
}

function agyServer<T>(executable: string, env: NodeJS.ProcessEnv, cwd: string,
  use: (rpc: LocalRpc, capabilities: Json) => Promise<T>): Promise<T> {
  return withLocalRpc("Antigravity ACP", executable, ["acp", "--stdio"], cwd, env, async rpc => {
    const initialized = await rpc.request("initialize", {
      protocolVersion: 1, clientCapabilities: { session: { cursors: true } }, clientInfo: { name: "splay", version: "0.1.0" },
    });
    if (initialized.protocolVersion !== 1) throw new Error("Antigravity did not negotiate ACP v1");
    return use(rpc, object(initialized.agentCapabilities));
  }, "2.0");
}

export function agyForkAvailable(executable: string, env: NodeJS.ProcessEnv, cwd: string): Promise<boolean> {
  return agyServer(executable, env, cwd, async (_, caps) => object(caps.sessionCapabilities).fork !== undefined);
}

export function seedAgy(executable: string, env: NodeJS.ProcessEnv, cwd: string, context: string): Promise<string> {
  return agyServer(executable, env, cwd, async (rpc, caps) => {
    const antigravity = object(object(caps._meta).antigravity);
    if (object(antigravity.systemPrompt).append !== true) {
      throw new Error("This Antigravity version does not support loading recorded context. Update Antigravity to use Fork with context.");
    }
    const result = await rpc.request("session/new", {
      cwd, mcpServers: [], _meta: { antigravity: { systemPrompt: { append: context } } },
    });
    return string(result.sessionId);
  });
}

function normalize(text: string): string {
  return text.trim().replace(/\s+/gu, " ");
}

export async function agyLatest(boundary: NativeBoundary): Promise<{ digest: string; prompts: string[]; reply: string }> {
  const { session } = boundary;
  const text = await readFile(session.path, "utf8");
  const digest = createHash("sha256").update(text).digest("hex");
  if (digest !== boundary.transcriptDigest) throw new Error(agyHistoricalLimit);
  let latest: number | undefined;
  let reply = "";
  const prompts: string[] = [];
  for (const [cursor, line] of text.trimEnd().split("\n").entries()) {
    const row = object(JSON.parse(line));
    const step = agyStep(row.step_index);
    if (step === undefined || (latest !== undefined && step <= latest)) {
      throw new Error("The saved Antigravity steps are incomplete or out of order");
    }
    latest = step;
    const events = nativeEvents("agy", row, cursor, session.cwd);
    for (const event of events) if (event.kind === "prompt") prompts.push(normalize(event.text));
    reply = events.some(event => event.kind === "end" && event.boundaryId === boundary.id) ? string(row.content) : "";
  }
  if (latest === undefined || String(latest) !== boundary.id || !prompts.length || !reply) throw new Error(agyHistoricalLimit);
  return { digest, prompts, reply: normalize(reply) };
}

export async function forkLatestAgy(executable: string, env: NodeJS.ProcessEnv, cwd: string, boundary: NativeBoundary): Promise<string> {
  const before = await agyLatest(boundary);
  const id = await agyServer(executable, env, cwd, async (rpc, caps) => {
    if (object(caps.sessionCapabilities).fork === undefined) throw new Error("This Antigravity version does not support native forks");
    const result = await rpc.request("session/fork", { sessionId: boundary.session.id, cwd, mcpServers: [], additionalDirectories: [] });
    const id = string(result.sessionId);
    if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id) || id === boundary.session.id) {
      throw new Error("Antigravity did not return an independent conversation ID");
    }
    const prompts: string[] = [];
    let reply = "";
    await rpc.request("session/load", { sessionId: id, cwd, mcpServers: [], additionalDirectories: [] }, message => {
      if (message.method !== "session/update") return;
      const params = object(message.params);
      if (params.sessionId !== id) return;
      const update = object(params.update);
      const content = object(update.content);
      if (content.type !== "text") return;
      if (update.sessionUpdate === "user_message_chunk") {
        prompts.push(normalize(string(content.text)));
        reply = "";
      } else if (update.sessionUpdate === "agent_message_chunk") reply += string(content.text);
    });
    if (JSON.stringify(prompts) !== JSON.stringify(before.prompts) || !normalize(reply).endsWith(before.reply)) {
      throw new Error("Antigravity could not verify the new conversation through the selected latest turn");
    }
    return id;
  });
  if ((await agyLatest(boundary)).digest !== before.digest) throw new Error("Antigravity advanced while forking. Select its latest turn and retry.");
  return id;
}
