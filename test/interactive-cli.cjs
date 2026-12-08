#!/usr/bin/env node
const { basename } = require("node:path");
const { execFileSync } = require("node:child_process");
const { writeFileSync } = require("node:fs");

const agent = basename(process.argv[1]);
const args = process.argv.slice(2);
if (!process.stdin.isTTY || !process.stdout.isTTY) throw new Error("Missing controlling PTY");
if (agent === "codex" && !args.includes("workspace-write")) throw new Error("Missing writable sandbox");
if (process.env.SPLAY_MOCK_CHECK_PATH) execFileSync("splay-path-check");
const prompt = args.find(arg => arg.startsWith("--prompt-interactive="))?.split("=").slice(1).join("=")
  ?? (args.includes("--") ? args[args.indexOf("--") + 1] : "");
let screen = "Ready";
const paint = () => {
  process.stdout.write("\x1b[2J\x1b[H\x1b[38;2;13;42;75;48;2;49;27;11m" +
    `Native ${agent} ${process.stdout.columns}x${process.stdout.rows} pid=${process.pid} 界\x1b[0m\r\n` +
    (prompt ? `Race prompt: ${prompt}\r\n` : "") + screen + "\x1b[5 q");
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
  if (submitted === "tick") setTimeout(() => report("Tick after detach"), 450);
  if (submitted === "bell") setTimeout(() => process.stdout.write("\x07"), 450);
  if (submitted === "cwd") return report("CWD " + process.cwd());
  report("Input " + submitted);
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
    const char = buffered[0];
    buffered = buffered.slice(1);
    if (char === "\r") submit();
    else if (char === "\x03") report("Native Ctrl+C");
    else if (char === "\x1b") report("Native Escape");
    else value += char;
  }
});
paint();
