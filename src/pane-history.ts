import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { paneStyle, sliceCells } from "./cells";
import { cellWidth } from "./text";
import type { NativeWatch } from "./native-turn-worker";
import type { NativeEvent } from "./native-turns";
import type { AgentName, CellRun, StyledLine } from "./types";

export interface DialogueCapture {
  agent: AgentName;
  key: string;
  prompt: string;
  reply: string;
  at: number;
  recovered?: boolean;
  rendered?: StyledLine[];
}

export interface TerminalLine { text: string; wrapped: boolean; runs?: () => CellRun[] }

export class NativeTurnWatch {
  private worker?: Worker;
  private readonly receivers = new Map<string, (events: NativeEvent[]) => void>();
  private readonly flushed = new Map<string, { done: Promise<void>; finish: () => void }>();

  track(watch: NativeWatch, onEvents: (events: NativeEvent[]) => void): void {
    if (!this.worker) {
      this.worker = new Worker(join(__dirname, "native-turn-worker.js"));
      this.worker.on("message", ({ id, events, flushed }: { id?: string; events?: NativeEvent[]; flushed?: string }) => {
        if (id && events) this.receivers.get(id)?.(events);
        if (flushed) this.flushed.get(flushed)?.finish();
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
    const pending = this.flushed.get(id);
    if (pending) return pending.done;
    let resolve!: () => void;
    const done = new Promise<void>(complete => { resolve = complete; });
    const finish = () => {
      clearTimeout(timeout);
      this.flushed.delete(id);
      resolve();
    };
    const timeout = setTimeout(finish, 550).unref();
    this.flushed.set(id, { done, finish });
    this.worker.postMessage({ flush: id });
    return done;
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
  rendered?: StyledLine[];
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
  private screen?: () => TerminalLine[];

  constructor(
    private readonly agent: AgentName,
    private readonly busy: (active: boolean) => void,
    private readonly store: (capture: DialogueCapture) => void,
    private readonly refreshNative: () => Promise<void>,
    initial?: string,
    private readonly recover = false,
    private readonly onPrompt?: (prompt: string) => void,
  ) {
    if (initial) this.submit();
  }

  get observing(): boolean {
    return !this.finished && (!!this.draft || Date.now() <= this.expected);
  }

  setScreen(screen: () => TerminalLine[]): void {
    this.screen = screen;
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
    this.onPrompt?.(value);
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

  observe(lines: TerminalLine[], captureStyles = false): void {
    if (!this.observing && !(captureStyles && this.draft)) return;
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
      const styled: StyledLine[] = [];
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
        const content = answer?.[1] ?? (response.length ? line.text : undefined);
        if (content === undefined) continue;
        if (line.wrapped && response.length) response[response.length - 1] += content;
        else response.push(content);
        if (captureStyles && line.runs) {
          const prefix = cellWidth(line.text.slice(0, line.text.length - content.length));
          const runs = sliceCells(line.runs(), prefix, prefix + cellWidth(content));
          const previous = styled.at(-1);
          if (previous && line.wrapped) {
            previous.text += content;
            previous.cells.push(...runs);
          } else styled.push({ text: content, cells: runs });
        }
      }
      const reply = response.join("\n").trimEnd();
      if (!reply && !busy && !this.draft) return;
      if (!this.draft) {
        if (Date.now() > this.expected) return;
        this.begin("terminal:" + randomUUID(), prompt, Date.now(), false);
        this.expected = 0;
      }
      const draft = this.draft!;
      if (captureStyles) {
        draft.rendered = styled.filter(row => row.cells.some(run => run[2] && run[2] !== paneStyle));
      }
      if (draft.terminalReply !== reply || !ready || busy) {
        clearTimeout(this.timer);
        this.timer = undefined;
      }
      draft.terminalReply = reply;
      if (!captureStyles && !busy && ready) {
        clearTimeout(this.timer);
        const timer = this.timer = setTimeout(() => {
          // A new transcript can appear between the worker's discovery polls.
          void this.refreshNative().then(() => {
            if (this.draft === draft && this.timer === timer) this.finishTurn();
          });
        }, 520).unref();
      }
      return;
    }
  }

  private finishTurn(): void {
    clearTimeout(this.timer);
    const draft = this.draft;
    if (!draft) return;
    if (this.screen && !draft.recovered) this.observe(this.screen(), true);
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
    this.store({ agent: this.agent, key: draft.key, prompt: draft.prompt, recovered: draft.recovered, rendered: draft.rendered,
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
