import { appendFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AgentEvent, AgentName, Turn } from "../types";
import type { AgentFiles } from "./process";

const replyLimit = 8000;

export async function makeAgentFiles(directory: string, runId: string): Promise<AgentFiles> {
  const files = {
    stdout: join(directory, `${runId}.stdout.jsonl`),
    stderr: join(directory, `${runId}.stderr.log`),
    events: join(directory, `${runId}.events.jsonl`),
    trace: join(directory, `${runId}.log`),
    display: join(directory, `${runId}.display.log`),
    reply: join(directory, `${runId}.reply.txt`),
  };
  await Promise.all(Object.values(files).map(path => writeFile(path, "", { flag: "wx", mode: 0o600 })));
  return files;
}

export class Transcript {
  private queue = Promise.resolve();
  private readonly toolStates = new Map<string, string>();
  private readonly toolLabels = new Map<string, string>();
  private lineKind = "";
  private displayAnswer = false;
  private readonly displayedEdits = new Set<string>();
  reply = "";

  constructor(readonly files: AgentFiles) {}

  start(agent: AgentName, prompt: string): Promise<void> {
    return this.append(`[${agent}] ${prompt}\n`);
  }

  private append(text: string, event?: AgentEvent, display = "", reply = ""): Promise<void> {
    const written = this.queue.then(async () => {
      if (event) {
        await appendFile(this.files.events, JSON.stringify(event) + "\n");
      }
      if (text) await appendFile(this.files.trace, text);
      if (display) await appendFile(this.files.display, display);
      if (reply) await appendFile(this.files.reply, reply);
    });
    this.queue = written.catch(() => {});
    return written;
  }

  note(text: string): Promise<void> {
    this.lineKind = "";
    const show = /^\[turn (?:failed|cancelled)\]|^Checkpoint failed/.test(text);
    return this.append("\n" + text + "\n", undefined, show ? `\n• ${text}\n` : "");
  }

  emit(event: AgentEvent): Promise<void> {
    let text = "";
    let display = "";
    let reply = "";
    if (event.type === "answer" || event.type === "reasoning") {
      if (event.type === "answer" && event.text) {
        this.reply = (this.reply + event.text).slice(-replyLimit);
        reply = event.text;
        display = (this.displayAnswer ? "" : "\n• ") + event.text;
        this.displayAnswer = true;
      }
      if (this.lineKind !== event.type) {
        text = event.type === "reasoning" ? "\n[reasoning] " : "\n[assistant] ";
      }
      this.lineKind = event.type;
      text += event.text;
    } else if (event.type === "tool") {
      const state = this.toolStates.get(event.id);
      const label = event.label || this.toolLabels.get(event.id) || "tool";
      if (label) this.toolLabels.set(event.id, label);
      if (state !== event.status) {
        text = `\n[${event.status}] ${label}\n`;
        this.toolStates.set(event.id, event.status);
        if (event.status !== "running" && label && label !== "Tool result") {
          display = `\n• ${event.status === "error" ? "Tool failed" : "Ran"} ${label.replace(/\s+/g, " ").slice(0, 360)}\n`;
          this.displayAnswer = false;
        }
      }
      text += event.output ?? "";
      this.lineKind = "";
    } else if (event.type === "edit" && event.path) {
      text = `\n[edit] ${event.action} ${event.path}\n`;
      this.lineKind = "";
      if (!this.displayedEdits.has(event.path)) {
        this.displayedEdits.add(event.path);
        display = `\n• Edited ${event.path.replace(/\s+/g, " ").slice(0, 360)}\n`;
        this.displayAnswer = false;
      }
    } else if (event.type === "diagnostic" && event.text) {
      text = `\n[${event.text}]\n`;
      this.lineKind = "";
    } else if (event.type === "finished" && event.answer && !this.reply.trim()) {
      this.reply = event.answer.slice(-replyLimit);
      text = `\n[assistant] ${event.answer}\n`;
      display = `\n• ${event.answer}\n`;
      reply = event.answer;
    }
    return this.append(text, event, display, reply);
  }
}

export function carryOver(tip: Turn, lookup: (id: string) => Turn | undefined): string {
  const history: string[] = [];
  let remaining = 12000;
  let current: Turn | undefined = tip;
  for (let visited = 0; current && visited < 128 && remaining > 100 && history.length < 6; visited++) {
    const agent = current.agent;
    if (agent) {
      const entry = `User: ${agent.prompt.slice(0, 1300)}\nAssistant: ${agent.reply.slice(-2000)}`.slice(0, remaining);
      history.push(entry);
      remaining -= entry.length;
    }
    current = current.parentId ? lookup(current.parentId) : undefined;
  }
  if (!history.length) return "";
  return "Prior conversation through the selected Git checkpoint. This is context for the current request.\n\n" +
    history.reverse().join("\n\n") + "\n\nCurrent user request:\n";
}
