import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import type { NativeWatch } from "./native-turn-worker";
import type { NativeEvent } from "./native-turns";
import type { AgentName } from "./types";

export interface DialogueCapture {
  agent: AgentName;
  key: string;
  prompt: string;
  reply: string;
  at: number;
  recovered?: boolean;
}

export interface TerminalLine { text: string; wrapped: boolean }

export class NativeTurnWatch {
  private worker?: Worker;
  private readonly receivers = new Map<string, (events: NativeEvent[]) => void>();
  private readonly flushed = new Map<string, () => void>();

  track(watch: NativeWatch, onEvents: (events: NativeEvent[]) => void): void {
    if (!this.worker) {
      this.worker = new Worker(join(__dirname, "native-turn-worker.js"));
      this.worker.on("message", ({ id, events, flushed }: { id?: string; events?: NativeEvent[]; flushed?: string }) => {
        if (id && events) this.receivers.get(id)?.(events);
        if (flushed) this.flushed.get(flushed)?.();
      });
      this.worker.on("error", error => process.stderr.write(`splayd: native transcript: ${error.message}\n`));
      this.worker.on("exit", () => { this.worker = undefined; });
    }
    this.receivers.set(watch.id, onEvents);
    this.worker.postMessage({ watch });
  }

  remove(id: string): void {
    this.receivers.delete(id);
    this.worker?.postMessage({ remove: id });
  }

  flush(id: string): Promise<void> {
    if (!this.worker || !this.receivers.has(id)) return Promise.resolve();
    return new Promise(resolve => {
      const finish = () => {
        clearTimeout(timeout);
        this.flushed.delete(id);
        resolve();
      };
      const timeout = setTimeout(finish, 550).unref();
      this.flushed.set(id, finish);
      this.worker?.postMessage({ flush: id });
    });
  }

  async close(): Promise<void> {
    await this.worker?.terminate();
  }
}

interface Draft {
  key: string;
  native: boolean;
  prompt: string;
  at: number;
  parts: Set<string>;
  terminalReply?: string;
  recovered?: boolean;
}

const promptGlyph = /^\s*[›❯»>][ \t]*(.*)$/u;
const replyGlyph = /^\s*[•⏺✦●][ \t]+(.*)$/u;
const footer = /^\s*(?:[─━═]{3,}|[╰╭└┌][─━═]{3,}|\? for shortcuts\b|\d+% context left\b)/u;
const busyLine = /(?:esc to (?:interrupt|cancel)|ctrl\+c to (?:stop|interrupt)|waiting for approval|tool permission)/i;
const limit = 2 * 1024 * 1024;

function comparable(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

export class PaneHistory {
  readonly since = Date.now();
  private draft?: Draft;
  private expected = 0;
  private nativeKey = "";
  private invalidNative = false;
  private startedLive = false;
  private readonly seen = new Set<string>();
  private fallback?: { prompt: string; at: number };
  private timer?: NodeJS.Timeout;
  private release?: NodeJS.Timeout;
  private finished = false;

  constructor(
    private readonly agent: AgentName,
    private readonly busy: (active: boolean) => void,
    private readonly store: (capture: DialogueCapture) => void,
    initial?: string,
    private readonly recover = false,
  ) {
    if (initial) this.submit();
  }

  get observing(): boolean {
    return !this.finished && (!!this.draft || Date.now() <= this.expected);
  }

  submit(): void {
    if (this.finished) return;
    this.expected = Date.now() + 1800;
    this.busy(true);
    clearTimeout(this.release);
    this.release = setTimeout(() => {
      if (!this.draft) this.busy(false);
    }, 1850).unref();
  }

  private begin(key: string, value: string, at: number, native: boolean, recovered = false): void {
    this.finishTurn();
    this.draft = { key, prompt: value, at, native, parts: new Set(), recovered };
    this.busy(true);
  }

  private append(text: string): void {
    if (!this.draft || !text.trim()) return;
    this.draft.parts.add(text.slice(0, limit));
  }

  native(events: NativeEvent[]): void {
    for (const event of events) {
      if (event.kind === "prompt") {
        this.nativeKey = event.key;
        this.invalidNative = false;
        const recovered = !!event.at && event.at < this.since - 1000;
        if (recovered && (!this.recover || this.startedLive)) { this.invalidNative = true; continue; }
        if (!recovered) this.startedLive = true;
        if (this.draft?.key === event.key) continue;
        if (this.seen.has(event.key)) { this.invalidNative = true; continue; }
        if (this.draft && !this.draft.native && comparable(this.draft.prompt) === comparable(event.text)) {
          this.draft.key = event.key;
          this.draft.native = true;
        } else if (this.fallback && Math.abs((event.at || Date.now()) - this.fallback.at) < 4000 &&
                   comparable(event.text) === this.fallback.prompt) {
          this.seen.add(event.key);
          this.fallback = undefined;
          this.invalidNative = true;
        } else {
          this.begin(event.key, event.text, event.at || Date.now(), true, recovered);
        }
      } else if (!this.invalidNative && this.draft?.native && this.draft.key === this.nativeKey) {
        if (event.text) this.append(event.text);
        if (event.kind === "end") this.finishTurn();
      }
    }
  }

  observe(lines: TerminalLine[]): void {
    if (!this.observing) return;
    // The posted prompt must have an assistant anchor after it. An echoed draft or a
    // credentials field is never enough to start a turn.
    for (let i = lines.length - 1; i >= 0; i--) {
      const match = promptGlyph.exec(lines[i].text);
      if (!match?.[1] || !match[1].trim() || match[1].startsWith("/")) continue;
      let prompt = match[1].trim();
      let from = i + 1;
      while (lines[from]?.wrapped) prompt += lines[from++].text.trimEnd();
      if (this.draft && comparable(prompt) !== comparable(this.draft.prompt)) continue;
      const response: string[] = [];
      let ready = false;
      let busy = false;
      for (const line of lines.slice(from)) {
        const next = promptGlyph.exec(line.text);
        if (next && !line.wrapped) {
          ready = !next[1].trim() || /^(Ask |Type |Try |Enter )/i.test(next[1]);
          break;
        }
        if (busyLine.test(line.text)) { busy = true; continue; }
        if (footer.test(line.text)) continue;
        const answer = replyGlyph.exec(line.text);
        if (answer) response.push(answer[1]);
        else if (response.length) response.push(line.text);
      }
      const reply = response.join("\n").trimEnd();
      if (!reply && !busy && !this.draft) return;
      if (!this.draft) {
        if (Date.now() > this.expected) return;
        this.begin("terminal:" + randomUUID(), prompt, Date.now(), false);
        this.expected = 0;
      }
      const draft = this.draft!;
      if (draft.terminalReply !== reply || !ready || busy) clearTimeout(this.timer);
      draft.terminalReply = reply;
      if (!busy && ready) {
        clearTimeout(this.timer);
        this.timer = setTimeout(() => {
          if (this.draft === draft) this.finishTurn();
        }, 520).unref();
      }
      return;
    }
  }

  private finishTurn(): void {
    clearTimeout(this.timer);
    const draft = this.draft;
    if (!draft) return;
    this.draft = undefined;
    this.expected = 0;
    this.seen.add(draft.key);
    if (!draft.native) this.fallback = { prompt: comparable(draft.prompt), at: draft.at };
    const pieces: string[] = [];
    let length = 0;
    for (const part of draft.parts) {
      if (length >= limit) break;
      pieces.push(part.slice(0, limit - length));
      length += part.length + 2;
    }
    this.store({ agent: this.agent, key: draft.key, prompt: draft.prompt, recovered: draft.recovered,
      at: draft.at, reply: pieces.join("\n\n") || draft.terminalReply?.slice(0, limit) || "" });
    this.busy(false);
  }

  close(): void {
    this.finished = true;
    clearTimeout(this.release);
    this.finishTurn();
    this.busy(false);
  }
}
