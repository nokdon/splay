#!/usr/bin/env node
const { randomUUID } = require("node:crypto");
const { readFileSync, writeFileSync } = require("node:fs");
const { basename, join } = require("node:path");
const { createInterface } = require("node:readline");

const agent = basename(process.argv[1]);
const args = process.argv.slice(2);
const home = process.env.SPLAY_MOCK_SESSIONS;
const cwd = process.cwd();
const outputName = "agent-output.txt";
const send = message => process.stdout.write(JSON.stringify(message) + "\n");

function session(id, fork = false) {
  const saved = id ? JSON.parse(readFileSync(join(home, id), "utf8")) : { context: "", cwd };
  return { ...saved, id: id && !fork ? id : randomUUID() };
}

function advance(saved, prompt) {
  saved.context += "\n" + prompt;
  saved.cwd = cwd;
  writeFileSync(join(home, saved.id), JSON.stringify(saved));
  const markers = [...saved.context.matchAll(/\bCONTEXT_[A-Z0-9_]+\b/g)].map(match => match[0]);
  return [...new Set(markers)].join(" ") || "fixture response";
}

async function stdin() {
  let input = "";
  for await (const chunk of process.stdin) input += chunk;
  return input;
}

function acp() {
  let pending;
  let active;
  const lines = createInterface({ input: process.stdin });
  const emit = message => send({ jsonrpc: "2.0", ...message });
  const result = (id, value) => emit({ id, result: value });
  lines.on("line", line => {
    const request = JSON.parse(line);
    switch (request.method) {
      case "initialize":
        result(request.id, { protocolVersion: process.env.SPLAY_MOCK_NO_ACP ? 0 : 1,
          agentCapabilities: { loadSession: true, sessionCapabilities: { fork: {}, resume: {} } } });
        break;
      case "session/new":
      case "session/fork":
      case "session/resume":
      case "session/load":
        active = session(request.params.sessionId, request.method === "session/fork");
        result(request.id, { sessionId: active.id });
        break;
      case "session/prompt":
        pending = request;
        emit({ id: 501, method: "session/request_permission", params: {
          sessionId: active.id, toolCall: { title: "Write fixture file" },
          options: [{ optionId: "once", kind: "allow_once" }, { optionId: "deny", kind: "reject_once" }],
        } });
        break;
      case "session/cancel":
        if (pending) result(pending.id, { stopReason: "cancelled" });
        break;
      default:
        if (request.id === 501 && pending) {
          const prompt = pending.params.prompt[0].text;
          if (request.result.outcome.optionId === "once") writeFileSync(join(cwd, outputName), "approved\n");
          emit({ method: "session/update", params: { sessionId: active.id, update: {
            sessionUpdate: "agent_message_chunk", content: { type: "text", text: advance(active, prompt) },
          } } });
          result(pending.id, { stopReason: "end_turn" });
          pending = undefined;
        }
    }
  });
}

async function main() {
  if (agent === "agy" && args[0] === "acp") return acp();
  if (agent === "claude") {
    const prompt = JSON.parse(await stdin()).message.content[0].text;
    const resume = args.includes("--resume") ? args[args.indexOf("--resume") + 1] : undefined;
    const saved = session(resume, args.includes("--fork-session"));
    if (resume && saved.cwd !== cwd) {
      send({ type: "result", subtype: "error", is_error: true, result: "No conversation found with session ID" });
      process.exitCode = 1;
      return;
    }
    send({ type: "system", subtype: "init", session_id: saved.id });
    const text = advance(saved, prompt);
    send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text } } });
    send({ type: "assistant", message: { content: [{ type: "text", text }] } });
    send({ type: "result", subtype: "success", is_error: false, result: text });
    return;
  }
  if (agent === "agy") {
    const saved = session();
    const prompt = args.find(arg => arg.startsWith("-p=")).slice(3);
    const response = advance(saved, prompt);
    send({ event: "init", conversation_id: saved.id, init: { cwd } });
    send({ event: "step_update", step_update: { step_type: "agent_response", state: "DONE", text_delta: response } });
    send({ event: "result", result: { status: "SUCCESS", response } });
    return;
  }
  const prompt = await stdin();
  const mode = args.findIndex(arg => arg === "resume" || arg === "fork");
  if (args[args.indexOf("-s") + 1] !== "workspace-write" || args[args.indexOf("-C") + 1] !== cwd ||
      args.includes("--trust")) throw new Error("Unexpected Codex sandbox, directory, or trust flags");
  const saved = session(mode < 0 ? undefined : args[mode + 1], args[mode] === "fork");
  send({ type: "thread.started", thread_id: saved.id });
  send({ type: "turn.started" });
  if (prompt.includes("CONTEXT_PTY") && process.env.SPLAY_MOCK_CHECK_PATH) {
    require("node:child_process").execFileSync("splay-path-check", []);
  }
  const qna = prompt.includes("fixture q&a");
  if (!qna) writeFileSync(join(cwd, outputName), "written by fixture\n");
  if (prompt.includes("large fixture")) {
    const log = Array.from({ length: 50000 }, (_, i) => `tool row ${i + 1}\n`).join("");
    send({ type: "item.completed", item: { id: "tool-1", type: "command_execution", status: "completed",
      command: "fixture output", aggregated_output: log } });
  }
  if (!qna) send({ type: "item.completed", item: { type: "file_change", changes: [{ path: outputName, kind: "add" }] } });
  const reply = advance(saved, prompt);
  send({ type: "item.completed", item: { type: "agent_message",
    text: qna ? "**A readable reply** with `inline code` and no file changes.\n\n" + reply : reply } });
  send({ type: "turn.completed" });
}

main().catch(error => { console.error(error); process.exitCode = 1; });
