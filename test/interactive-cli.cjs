#!/usr/bin/env node
const { basename, dirname, join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { appendFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");
const { createInterface } = require("node:readline");

const agent = basename(process.argv[1]);
const args = process.argv.slice(2);
if (agent === "claude" && args[0] === "--version") {
  process.stdout.write("2.1.121 (Claude Code)\n");
  return;
}
const after = flag => args.includes(flag) ? args[args.indexOf(flag) + 1] : undefined;
const codexPath = id => join(process.env.CODEX_HOME, "sessions", `rollout-${id}.jsonl`);
const agyPath = id => join(process.env.ANTIGRAVITY_CLI_HOME, "brain", id, ".system_generated", "logs", "transcript.jsonl");
const agyDatabase = id => join(process.env.ANTIGRAVITY_CLI_HOME, "conversations", id + ".db");
const readRows = path => readFileSync(path, "utf8").trim().split("\n").map(line => JSON.parse(line));
const rowsText = rows => rows.map(row => JSON.stringify(row)).join("\n") + "\n";

if (agent === "codex" && args[0] === "app-server") {
  if (args[1] === "generate-json-schema") {
    const root = join(after("--out"), "v2");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "ThreadForkParams.json"), JSON.stringify({ properties: { lastTurnId: {}, cwd: {}, excludeTurns: {} } }));
    writeFileSync(join(root, "ThreadInjectItemsParams.json"), JSON.stringify({ properties: { threadId: {}, items: {} } }));
    return;
  }
  const methods = {
    initialize: () => ({}),
    "thread/start": ({ cwd }) => {
      const id = randomUUID(), path = codexPath(id);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, rowsText([{ type: "session_meta", payload: { id, cwd, source: "app-server" } }]));
      return { thread: { id, cwd, path } };
    },
    "thread/inject_items": ({ threadId, items }) => {
      appendFileSync(codexPath(threadId), rowsText(items.map(payload => ({ type: "response_item", payload }))));
      return {};
    },
    "thread/fork": ({ threadId, lastTurnId, cwd, excludeTurns }) => {
      if (!lastTurnId || !excludeTurns) throw new Error("An exact cutoff is required");
      const rows = readRows(codexPath(threadId));
      const end = rows.findIndex(row => row.payload?.type === "task_complete" && row.payload.turn_id === lastTurnId);
      if (end < 0) throw new Error("Unknown native turn");
      const id = randomUUID();
      const file = codexPath(id);
      const selected = rows.slice(0, end + 1);
      Object.assign(selected[0].payload, { id, cwd, source: "vscode", forked_from_id: threadId });
      writeFileSync(file, rowsText(selected));
      return { thread: { id, cwd, path: file, forkedFromId: threadId } };
    },
    "thread/turns/list": ({ threadId, limit }) => ({ data: readRows(codexPath(threadId))
      .filter(row => row.payload?.type === "task_complete").map(row => ({ id: row.payload.turn_id, status: "completed" }))
      .reverse().slice(0, limit) }),
  };
  createInterface({ input: process.stdin }).on("line", line => {
    const { method, params, id } = JSON.parse(line);
    if (id === undefined) return;
    try { process.stdout.write(JSON.stringify({ id, result: methods[method](params) }) + "\n"); }
    catch (error) { process.stdout.write(JSON.stringify({ id, error: { message: error.message } }) + "\n"); }
  });
  return;
}
if (agent === "agy" && args[0] === "acp") {
  const send = message => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\n");
  const methods = {
    initialize: () => ({ protocolVersion: 1, agentCapabilities: { sessionCapabilities: { fork: {} },
      _meta: { antigravity: { systemPrompt: { append: true } } } } }),
    "session/new": ({ _meta }) => {
      const sessionId = randomUUID(), path = agyDatabase(sessionId);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, _meta.antigravity.systemPrompt.append);
      return { sessionId };
    },
    "session/fork": ({ sessionId: source }) => {
      const sessionId = randomUUID(), path = agyPath(sessionId);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, readFileSync(agyPath(source)));
      return { sessionId };
    },
    "session/load": ({ sessionId }) => {
      for (const row of readRows(agyPath(sessionId))) send({ method: "session/update", params: { sessionId, update: {
        sessionUpdate: row.type === "USER_INPUT" ? "user_message_chunk" : "agent_message_chunk",
        content: { type: "text", text: /^<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>$/.exec(row.content)?.[1] ?? row.content },
      } } });
      return {};
    },
  };
  createInterface({ input: process.stdin }).on("line", line => {
    const { method, params, id } = JSON.parse(line);
    try { send({ id, result: methods[method](params) }); }
    catch (error) { send({ id, error: { message: error.message } }); }
  });
  return;
}
if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Missing controlling PTY");
if (agent === "codex" && !args.includes("workspace-write")) throw new Error("Missing writable sandbox");
if (process.env.SPLAY_MOCK_CHECK_PATH) {
  execFileSync("splay-path-check");
  if (process.env.TERM !== "xterm-256color" || process.env.COLORTERM !== "truecolor" ||
      process.env.NO_COLOR || process.env.FORCE_COLOR !== "3" ||
      !/utf-?8/i.test(process.env.LC_ALL || process.env.LC_CTYPE || process.env.LANG || "")) {
    throw new Error("Missing managed-pane color or UTF-8 capability");
  }
}
const prompt = args.find(arg => arg.startsWith("--prompt-interactive="))?.split("=").slice(1).join("=")
  ?? after("--") ?? "";
const claudeResume = agent === "claude" ? after("--resume") : undefined;
const resumedId = claudeResume ?? after(agent === "agy" ? "--conversation" : "resume");
if (resumedId && prompt) throw new Error("Resuming should not supply an initial prompt");
const sessionId = resumedId ?? after("--session-id") ?? randomUUID();
const demo = process.env.SPLAY_DEMO_SCENARIO && JSON.parse(readFileSync(process.env.SPLAY_DEMO_SCENARIO, "utf8"));
let screen = resumedId ? "Native conversation loaded" : "Ready";
let edge = false;
let nativePath = resumedId && agent === "codex" ? codexPath(sessionId) : undefined;
let claudeParent;
let ordinal = 0;
const warning = "▲ 1 warning · f2 to view";
const paint = () => {
  if (demo) {
    process.stdout.write("\x1b[2J\x1b[H\r\n  \x1b[1mCodex demo fixture\x1b[0m\r\n\r\n" + screen + "\r\n\r\n  \x1b[36m›\x1b[0m ");
    return;
  }
  process.stdout.write("\x1b[2J\x1b[H\x1b[38;2;13;42;75;48;2;49;27;11m" +
    `Native ${agent} ${process.stdout.columns}x${process.stdout.rows} pid=${process.pid} 界\x1b[0m\r\n` +
    (prompt ? `Race prompt: ${prompt}\r\n` : "") + screen + (edge
      ? "\x1b[16;1H" + "界" + ".".repeat(Math.max(0, process.stdout.columns - 11)) + "visualize" +
        `\x1b[${process.stdout.rows};${Math.max(1, process.stdout.columns - warning.length + 1)}H${warning}`
      : "") + "\x1b[5 q");
};
process.stdout.write("\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[?2004h");
process.stdout.on("resize", paint);
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
let value = "";
let editing = false;
let endRedraw;
let pasted = false;
let pasteText = "";
const pasteStart = "\x1b[200~";
const pasteEnd = "\x1b[201~";
const report = text => {
  screen += "\r\n" + text;
  if (screen.split("\n").length > 15) screen = screen.split("\r\n").slice(-14).join("\r\n");
  paint();
};

function submit() {
  const submitted = value;
  value = "";
  if (submitted === "/exit") {
    process.stdin.setRawMode(false);
    process.stdout.write("\x1b[?1049l\x1b[?1002l\x1b[?1006l\x1b[?2004l", () => process.exit(0));
    return;
  }
  if (submitted.startsWith("edit ")) writeFileSync("agent-output.txt", submitted.slice(5) + "\n");
  if (submitted === "edge") { edge = true; paint(); return; }
  if (submitted === "editor sync") { editing = true; report("Editor: []"); return; }
  if (submitted === "theme") {
    process.stdout.write("\x1b]10;?\x07\x1b]11;?\x07");
    return;
  }
  if (submitted === "seed-old-log") {
    question("ask earlier question", true, 60000);
    report("Seeded native history");
    return;
  }
  if (demo && Object.hasOwn(demo, submitted)) {
    question(`ask ${submitted}`, true);
    return;
  }
  if (submitted.startsWith("ask ") || submitted.startsWith("screen-only ")) {
    question(submitted, submitted.startsWith("ask "));
    return;
  }
  if (submitted === "tick") setTimeout(() => report("Tick after detach"), 450);
  if (submitted === "bell") setTimeout(() => process.stdout.write("\x07"), 450);
  if (submitted === "permission") {
    report("Do you want to proceed?\r\n1. Yes, proceed\r\n2. No");
    return;
  }
  if (process.env.SPLAY_MOCK_NOTICE_RELEASE && submitted.startsWith("notify-later ")) {
    const release = process.env.SPLAY_MOCK_NOTICE_RELEASE;
    const body = submitted.slice("notify-later ".length);
    report("Waiting to answer " + body);
    const waiting = setInterval(() => {
      if (!existsSync(release)) return;
      unlinkSync(release);
      clearInterval(waiting);
      question("ask " + body, true);
    }, 20).unref();
    return;
  }
  if (submitted === "cwd") return report("CWD " + process.cwd());
  report("Input " + submitted);
}

function writeEvents(events) {
  appendFileSync(nativePath, rowsText(events));
}

function openNativeLog() {
  const cwd = process.cwd();
  if (agent === "codex") {
    const root = process.env.CODEX_HOME;
    nativePath = codexPath(sessionId);
    mkdirSync(dirname(nativePath), { recursive: true });
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    try {
      // The daemon may be discovering another pane through the same fixture index.
      db.exec("PRAGMA busy_timeout = 2500");
      db.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT, cwd TEXT, source TEXT, archived INTEGER, rollout_path TEXT, updated_at INTEGER)");
      db.prepare("INSERT INTO threads VALUES (?, ?, 'cli', 0, ?, ?)").run(sessionId, cwd, nativePath, Date.now());
    } finally { db.close(); }
    writeEvents([{ type: "session_meta", timestamp: new Date().toISOString(),
      payload: { id: sessionId, cwd, source: "vscode", originator: "codex-tui", cli_version: "0.174.0" } }]);
  } else if (agent === "claude") {
    nativePath = join(process.env.CLAUDE_CONFIG_DIR, "projects", cwd.replace(/[^a-zA-Z0-9-]/g, "-"), sessionId + ".jsonl");
    mkdirSync(dirname(nativePath), { recursive: true });
    if (claudeResume) {
      const previous = readRows(nativePath);
      claudeParent = previous.findLast(row => row.type === "assistant")?.uuid;
    }
  } else {
    const root = process.env.ANTIGRAVITY_CLI_HOME;
    const cache = join(root, "cache", "last_conversations.json");
    mkdirSync(dirname(cache), { recursive: true });
    let entries = {};
    try { entries = JSON.parse(readFileSync(cache, "utf8")); } catch {}
    entries[cwd] = sessionId;
    writeFileSync(cache, JSON.stringify(entries));
    nativePath = agyPath(sessionId);
    mkdirSync(dirname(nativePath), { recursive: true });
    if (resumedId) {
      try { ordinal = Math.floor(readRows(nativePath).at(-1).step_index / 2) + 1; }
      catch { /* A seeded ACP session has no previous tool steps. */ }
    }
  }
}

function question(value, native, age = 0) {
  const body = value.slice(value.indexOf(" ") + 1);
  const scene = demo?.[body];
  const styled = body === "color reply";
  const emphasis = "\x1b[38:2::17:83:149;48:2::23:31:47;1;2;3;4:3;58:2::113:91:77;7;9m";
  const indexed = "\x1b[38;5;112;48;5;234m";
  if (!age) {
    const reply = styled ? emphasis + "Exact RGB and modifiers\x1b[0m\r\n" + indexed + "Indexed colors\x1b[0m"
      : (native ? "Live reply " : "Screen reply ") + body;
    screen = scene ? `  \x1b[36m›\x1b[0m ${body}\r\n\r\n  ${scene.live.replaceAll("\n", "\r\n  ")}`
      : "Ready\r\n› " + body + "\r\n• " + reply + "\r\n› ";
    paint();
  }
  if (!native) return;
  if (!nativePath) openNativeLog();
  const timestamp = new Date(Date.now() - age).toISOString();
  const content = scene?.reply ?? (styled ? "Exact RGB and modifiers\nIndexed colors"
    : `Archived ${agent} answer to **${body}** with \`code\`\n\n` +
    (body === "long proof" ? Array.from({ length: 60 }, (_, i) => `Proof row ${i + 1}`).join("\n")
      : body === "sample code" ? "\`\`\`js\nconst evidence = 42;\n\`\`\`\nDone." : "Finished."));
  if (scene?.file) writeFileSync(scene.file, scene.contents);
  if (body === "add fib") writeFileSync("fib.js", "export const fib = (n) => n < 2 ? n : fib(n - 1) + fib(n - 2);\n");
  if (body === "replace fib") writeFileSync("fib.js", "future file state\nsecond line\n");
  const id = String(ordinal++);
  if (agent === "codex") {
    const turnId = randomUUID();
    const event = payload => ({ type: "event_msg", timestamp, payload: { ...payload, turn_id: turnId } });
    if (body === "notification approval") {
      writeEvents([event({ type: "user_message", message: body })]);
      report("Approve the fixture command?");
      process.stdout.write("\x1b]9;Approval requested: fixture command\x07".repeat(2));
      return;
    }
    writeEvents([
      event({ type: "item_completed", item: { type: "UserMessage", id: turnId, content: [{ type: "text", text: body }] } }),
      event({ type: "item_completed", item: { type: "AgentMessage", id, content: [{ type: "Text", text: content }] } }),
      event({ type: "task_complete", last_agent_message: content }),
    ]);
  } else if (agent === "claude") {
    const base = { cwd: process.cwd(), timestamp, sessionId, userType: "external", version: "2.1.120", isSidechain: false };
    const user = randomUUID(), assistant = randomUUID();
    writeEvents([
      { ...base, type: "user", uuid: user, parentUuid: claudeParent ?? null, message: { role: "user", content: body } },
      { ...base, type: "assistant", uuid: assistant, parentUuid: user, message: { role: "assistant", id: "msg_" + assistant, content: [{ type: "text", text: content }], stop_reason: "end_turn" } },
    ]);
    claudeParent = assistant;
  } else {
    writeEvents([
      { type: "USER_INPUT", step_index: Number(id) * 2, created_at: timestamp, status: "DONE", content: `<USER_REQUEST>\n${body}\n</USER_REQUEST>` },
      { type: "PLANNER_RESPONSE", step_index: Number(id) * 2 + 1, created_at: timestamp, status: "DONE", content, tool_calls: [] },
    ]);
  }
}

let buffered = "";
const colors = {};
process.stdin.on("data", chunk => {
  if (editing) {
    for (const key of chunk) value = key === "\x7f" ? value.slice(0, -1) : value + key;
    screen = `Editor: [${value}]`;
    process.stdout.write("\x1b[?2026h\x1b[2J\x1b[HSPLAY_PARTIAL_FRAME");
    clearTimeout(endRedraw);
    endRedraw = setTimeout(() => {
      paint();
      process.stdout.write("\x1b[?2026l");
    }, 25);
    return;
  }
  buffered += chunk;
  while (buffered.length) {
    if (pasted) {
      const end = buffered.indexOf(pasteEnd);
      if (end < 0) return;
      pasteText += buffered.slice(0, end);
      buffered = buffered.slice(end + pasteEnd.length);
      pasted = false;
      report("Paste " + pasteText.replace(/\n/g, "|"));
      pasteText = "";
      continue;
    }
    const match = /^\x1b\[<(\d+);(\d+);(\d+)[Mm]/.exec(buffered);
    if (match) {
      report(`Mouse ${match[1]}·${match[2]}·${match[3]}`);
      buffered = buffered.slice(match[0].length);
      continue;
    }
    if (buffered.startsWith(pasteStart)) {
      pasted = true;
      buffered = buffered.slice(pasteStart.length);
      continue;
    }
    if (buffered.startsWith("\x1b]")) {
      const color = /^\x1b\](10|11);rgb:([a-f0-9]{4})\/([a-f0-9]{4})\/([a-f0-9]{4})\x1b\\/.exec(buffered);
      if (!color) break;
      colors[color[1]] = "#" + color.slice(2).map(component => component.slice(0, 2)).join("");
      buffered = buffered.slice(color[0].length);
      if (colors[10] && colors[11]) report(`Native theme ${colors[10]} ${colors[11]}`);
      continue;
    }
    if (buffered.startsWith("\x1b[A")) {
      report("Arrow Up");
      buffered = buffered.slice(3);
      continue;
    }
    if (buffered.startsWith("\x1b[1;2A")) {
      report("Shift Arrow Up");
      buffered = buffered.slice(6);
      continue;
    }
    const page = /^\x1b\[([56])~/.exec(buffered);
    if (page) {
      report(page[1] === "5" ? "Native Page Up" : "Native Page Down");
      buffered = buffered.slice(page[0].length);
      continue;
    }
    const char = buffered[0];
    buffered = buffered.slice(1);
    if (char === "\r") submit();
    else if (char === "\x03") report("Native Ctrl+C");
    else if (char === "\x1b") report("Native Escape");
    else value += char;
  }
});
if (resumedId) {
  const directory = join(process.env.SPLAY_STATE_DIR, "native-resumes");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${basename(process.cwd())}.json`), JSON.stringify({ args, sessionId, memory: process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY }));
}
paint();
