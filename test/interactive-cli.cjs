#!/usr/bin/env node
const { basename, dirname, join } = require("node:path");
const { execFileSync } = require("node:child_process");
const { appendFileSync, mkdirSync, readFileSync, writeFileSync } = require("node:fs");
const { randomUUID } = require("node:crypto");

const agent = basename(process.argv[1]);
const args = process.argv.slice(2);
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
  ?? (args.includes("--") ? args[args.indexOf("--") + 1] : "");
const handoff = prompt?.startsWith("[Splay fork context ");
if (handoff && agent === "claude" && process.env.CLAUDE_CODE_DISABLE_AUTO_MEMORY !== "1") {
  throw new Error("Claude fork loaded shared auto memory");
}
const request = handoff ? /^Current user request \(JSON string\):\n(.*)$/m.exec(prompt)?.[1] : undefined;
const current = request ? JSON.parse(request) : undefined;
let screen = "Ready";
let edge = false;
let nativePath;
let ordinal = 0;
const sessionId = randomUUID();
const warning = "▲ 1 warning · f2 to view";
const paint = () => {
  process.stdout.write("\x1b[2J\x1b[H\x1b[38;2;13;42;75;48;2;49;27;11m" +
    `Native ${agent} ${process.stdout.columns}x${process.stdout.rows} pid=${process.pid} 界\x1b[0m\r\n` +
    (current || (prompt && !handoff) ? `Race prompt: ${current ?? prompt}\r\n` : "") + screen + (edge
      ? "\x1b[16;1H" + "界" + ".".repeat(Math.max(0, process.stdout.columns - 11)) + "visualize" +
        `\x1b[${process.stdout.rows};${Math.max(1, process.stdout.columns - warning.length + 1)}H${warning}`
      : "") + "\x1b[5 q");
};
process.stdout.write("\x1b[?1049h\x1b[?1002h\x1b[?1006h\x1b[?2004h");
process.stdout.on("resize", paint);
process.stdin.setRawMode(true);
process.stdin.setEncoding("utf8");
let value = "";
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
  if (submitted.startsWith("edit ")) writeFileSync("agent-output.txt", submitted.slice(5) + "\n");
  if (submitted === "edge") { edge = true; paint(); return; }
  if (submitted === "seed-old-log") {
    question("ask earlier question", true, 60000);
    report("Seeded native history");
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
  if (submitted === "cwd") return report("CWD " + process.cwd());
  report("Input " + submitted);
}

function writeEvents(events) {
  appendFileSync(nativePath, events.map(event => JSON.stringify(event)).join("\n") + "\n");
}

function openNativeLog() {
  const cwd = process.cwd();
  if (agent === "codex") {
    const root = process.env.CODEX_HOME;
    nativePath = join(root, "sessions", `rollout-${sessionId}.jsonl`);
    mkdirSync(dirname(nativePath), { recursive: true });
    const { DatabaseSync } = require("node:sqlite");
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    db.exec("CREATE TABLE IF NOT EXISTS threads (id TEXT, cwd TEXT, source TEXT, archived INTEGER, rollout_path TEXT, updated_at INTEGER)");
    db.prepare("INSERT INTO threads VALUES (?, ?, 'cli', 0, ?, ?)").run(sessionId, cwd, nativePath, Date.now());
    db.close();
    writeEvents([{ type: "session_meta", payload: { cwd, source: "cli" } }]);
  } else if (agent === "claude") {
    nativePath = join(process.env.CLAUDE_CONFIG_DIR, "projects", cwd.replace(/[^a-zA-Z0-9-]/g, "-"), sessionId + ".jsonl");
    mkdirSync(dirname(nativePath), { recursive: true });
  } else {
    const root = process.env.ANTIGRAVITY_CLI_HOME;
    const cache = join(root, "cache", "last_conversations.json");
    mkdirSync(dirname(cache), { recursive: true });
    let entries = {};
    try { entries = JSON.parse(readFileSync(cache, "utf8")); } catch {}
    entries[cwd] = sessionId;
    writeFileSync(cache, JSON.stringify(entries));
    nativePath = join(root, "brain", sessionId, ".system_generated", "logs", "transcript.jsonl");
    mkdirSync(dirname(nativePath), { recursive: true });
  }
}

function question(value, native, age = 0) {
  const body = value.slice(value.indexOf(" ") + 1);
  const starting = handoff && body === prompt;
  const startupReply = current ? "Fork reply " + current : "Fork context ready";
  const styled = body === "color reply";
  const emphasis = "\x1b[38:2::17:83:149;48:2::23:31:47;1;2;3;4:3;58:2::113:91:77;7;9m";
  const indexed = "\x1b[38;5;112;48;5;234m";
  if (!age) {
    const reply = starting ? startupReply : styled ? emphasis + "Exact RGB and modifiers\x1b[0m\r\n" + indexed + "Indexed colors\x1b[0m"
      : (native ? "Live reply " : "Screen reply ") + body;
    screen = "Ready\r\n› " + (starting ? body.split("\n", 1)[0] : body) + "\r\n• " + reply + "\r\n› ";
    paint();
  }
  if (!native) return;
  if (!nativePath) openNativeLog();
  const timestamp = new Date(Date.now() - age).toISOString();
  const content = starting ? startupReply : styled ? "Exact RGB and modifiers\nIndexed colors"
    : `Archived ${agent} answer to **${body}** with \`code\`\n\n` +
    (body === "long proof" ? Array.from({ length: 60 }, (_, i) => `Proof row ${i + 1}`).join("\n")
      : body === "sample code" ? "\`\`\`js\nconst evidence = 42;\n\`\`\`\nDone." : "Finished.");
  if (body === "add fib") writeFileSync("fib.js", "export const fib = (n) => n < 2 ? n : fib(n - 1) + fib(n - 2);\n");
  if (body === "replace fib") writeFileSync("fib.js", "future file state\nsecond line\n");
  const id = String(ordinal++);
  if (agent === "codex") {
    const event = payload => ({ type: "event_msg", timestamp, payload });
    writeEvents([
      event({ type: "item_completed", item: { type: "UserMessage", id, content: [{ type: "text", text: body }] } }),
      event({ type: "item_completed", item: { type: "AgentMessage", id, content: [{ type: "Text", text: content }] } }),
      event({ type: "task_complete", last_agent_message: content }),
    ]);
  } else if (agent === "claude") {
    const base = { cwd: process.cwd(), timestamp, uuid: id };
    writeEvents([
      { ...base, type: "user", message: { role: "user", content: body } },
      { ...base, type: "assistant", message: { role: "assistant", content: [{ type: "text", text: content }], stop_reason: "end_turn" } },
    ]);
  } else {
    writeEvents([
      { type: "USER_INPUT", step_index: Number(id) * 2, created_at: timestamp, status: "DONE", content: `<USER_REQUEST>\n${body}\n</USER_REQUEST>` },
      { type: "PLANNER_RESPONSE", step_index: Number(id) * 2 + 1, created_at: timestamp, status: "DONE", content, tool_calls: [] },
    ]);
  }
}

let buffered = "";
process.stdin.on("data", chunk => {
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
    const char = buffered[0];
    buffered = buffered.slice(1);
    if (char === "\r") submit();
    else if (char === "\x03") report("Native Ctrl+C");
    else if (char === "\x1b") report("Native Escape");
    else value += char;
  }
});
if (handoff) {
  const directory = join(process.env.SPLAY_STATE_DIR, "native-handoffs");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, `${basename(process.cwd())}.json`), JSON.stringify(args));
  question("ask " + prompt, true);
} else paint();
