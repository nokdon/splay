import type { AgentEvent, AgentName, AgentSession, AgentTransport, AgentTurn, Approval } from "../types";
import { AcpUnavailable, runAcp } from "./acp";
import { inheritedTrust } from "./config";
import { PrintEvents } from "./events";
import { AgentProcess, type AgentFiles } from "./process";

export interface AdapterRequest {
  agent: AgentName;
  executable: string;
  path: string;
  cwd: string;
  sourceRoot: string;
  pool: string;
  prompt: string;
  handoff: string;
  native?: { mode: "resume" | "fork"; session: AgentSession };
  files: AgentFiles;
  signal: AbortSignal;
  emit(event: AgentEvent): Promise<void>;
  permission(request: Approval): Promise<boolean | null>;
}

export interface AdapterResult {
  transport: AgentTransport;
  ok: boolean;
  error?: string;
  sessionId?: string;
  continuity: AgentTurn["continuity"];
}

function missingSession(message: string): boolean {
  return /(?:session|thread|conversation|rollout).*(?:not found|does not exist|not saved)|(?:no|unknown|unable to find|could not find) (?:saved |matching )?(?:session|thread|conversation|rollout)/i.test(message);
}

async function printMode(options: AdapterRequest, allowNative: boolean): Promise<AdapterResult> {
  const native = allowNative && options.native?.session.transport === "jsonl" &&
    (options.agent !== "agy" || options.native.mode === "resume") ? options.native : undefined;
  const prompt = native || !options.handoff ? options.prompt : options.handoff + options.prompt;
  const continuity = native
    ? (native.mode === "fork" ? "forked" : "resumed")
    : (options.handoff ? "transcript" : "new");
  let args: string[];
  let stdin: string | undefined;
  if (options.agent === "codex") {
    args = ["exec", "--json", "--color", "never", "-C", options.cwd, "-s", "workspace-write"];
    if (await inheritedTrust(options.sourceRoot, options.pool, options.cwd)) args.push("--trust");
    if (native) args.push(native.mode, native.session.id);
    args.push("-");
    stdin = prompt;
  } else if (options.agent === "claude") {
    args = ["-p", "--verbose", "--output-format", "stream-json", "--include-partial-messages",
      "--input-format", "stream-json", "--permission-mode", "acceptEdits"];
    if (native) {
      args.push("--resume", native.session.id);
      if (native.mode === "fork") args.push("--fork-session");
    }
    stdin = JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: prompt }] },
      parent_tool_use_id: null, session_id: "" }) + "\n";
  } else {
    args = ["--output-format", "stream-json", "--mode", "accept-edits", "--sandbox", "--disable-slash-commands"];
    if (native) args.push("--conversation", native.session.id);
    args.push(`-p=${prompt}`);
  }

  const normalizer = new PrintEvents(options.agent);
  let started = false;
  let sessionId = "";
  let finished: Extract<AgentEvent, { type: "finished" }> | undefined;
  let diagnostic = "";
  const process = new AgentProcess(options.executable, args, options.cwd, options.path, options.files, async message => {
    for (const event of normalizer.read(message)) {
      if (event.type === "session") sessionId = event.id || sessionId;
      if (event.type === "finished") finished = event;
      if (event.type === "diagnostic") diagnostic = event.text || diagnostic;
      if (event.type === "started" || event.type === "answer" || event.type === "tool" || event.type === "edit") started = true;
      await options.emit(event);
    }
  }, options.signal);
  process.child.stdin.end(stdin);
  const exit = await process.done;
  const terminal = finished as Extract<AgentEvent, { type: "finished" }> | undefined;
  const validFork = !native || native.mode !== "fork" || sessionId !== native.session.id;
  const ok = exit.code === 0 && terminal?.ok === true && validFork;
  const error = ok ? undefined : !validFork ? "Provider returned the parent session ID for a fork"
    : terminal?.error || diagnostic || exit.diagnostic || `${options.agent} exited without completing the turn (${exit.code ?? exit.signal})`;
  if (!ok && native && !started && !options.signal.aborted && missingSession(error + "\n" + exit.diagnostic)) {
    await options.emit({ type: "diagnostic", text: "Native session was unavailable. Carrying over the checkpoint transcript." });
    return printMode(options, false);
  }
  return { transport: "jsonl", ok, error, sessionId, continuity };
}

export async function runAgent(options: AdapterRequest): Promise<AdapterResult> {
  if (options.signal.aborted) throw new Error("Run cancelled");
  if (options.agent === "agy") {
    try {
      return await runAcp(options);
    } catch (error) {
      if (!(error instanceof AcpUnavailable) || options.signal.aborted) throw error;
      await options.emit({ type: "diagnostic", text: "Antigravity ACP is unavailable. Using its headless JSON stream." });
    }
  }
  return printMode(options, true);
}
