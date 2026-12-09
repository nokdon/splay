import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { paneStyle, sliceCells } from "./cells";
import { cellWidth } from "./text";
import type { NativeWatch } from "./native-turn-worker";
import type { NativeEvent } from "./native-turns";
import type { AgentName, AgentNotice, CellRun, DialogueSource, DialogueStatus, NativeBoundary, NativeSession, StyledLine } from "./types";

export interface DialogueCapture {
  agent: AgentName;
  key: string;
  prompt: string;
  reply: string;
  at: number;
  recovered?: boolean;
  rendered?: StyledLine[];
  session?: NativeSession;
  codeUnverified?: boolean;
  status: DialogueStatus;
  source?: DialogueSource;
  boundary?: NativeBoundary;
  verifyBoundary?: () => Promise<boolean>;
  previousKey?: string;
}

export interface TerminalLine { text: string; wrapped: boolean; runs?: () => CellRun[] }

export class NativeTurnWatch {
  private worker?: Worker;
  private readonly receivers = new Map<string, (events: NativeEvent[]) => void>();
  private readonly flushed = new Map<string, { done: Promise<boolean>; finish: (ok: boolean) => void }>();

  track(watch: NativeWatch, onEvents: (events: NativeEvent[]) => void): void {
    if (!this.worker) {
      this.worker = new Worker(join(__dirname, "native-turn-worker.js"));
      this.worker.on("message", ({ id, events, flushed, ok }: { id?: string; events?: NativeEvent[]; flushed?: string; ok?: boolean }) => {
        if (id && events) this.receivers.get(id)?.(events);
        if (flushed) this.flushed.get(flushed)?.finish(ok === true);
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

  flush(id: string): Promise<boolean> {
    if (!this.worker || !this.receivers.has(id)) return Promise.resolve(false);
    const pending = this.flushed.get(id);
    if (pending) return pending.done;
    let resolve!: (ok: boolean) => void;
    const done = new Promise<boolean>(complete => { resolve = complete; });
    const finish = (ok: boolean) => {
      clearTimeout(timeout);
      this.flushed.delete(id);
      resolve(ok);
    };
    const timeout = setTimeout(finish, 1000, false).unref();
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
  generation: number;
  native: boolean;
  prompt: string;
  session?: NativeSession;
  turnId?: string;
  at: number;
  parts: Set<string>;
  length: number;
  truncated?: boolean;
  gap?: boolean;
  terminalReply?: string;
  rendered?: StyledLine[];
  recovered?: boolean;
  previousKey?: string;
  notify?: boolean;
}

const promptGlyph = /^\s*[›❯»>][ \t]*(.*)$/u;
const replyGlyph = /^\s*[•⏺✦●][ \t]+(.*)$/u;
const footer = /^\s*(?:[─━═]{3,}|[╰╭└┌][─━═]{3,}|\? for shortcuts\b|\d+% context left\b)/u;
const busyLine = /(?:esc to (?:interrupt|cancel)|ctrl\+c to (?:stop|interrupt)|waiting for approval|tool permission)/i;
const modeHint = /\(shift\+tab to cycle\)\s*$/i;
const limit = 2 * 1024 * 1024;

function comparable(value: string): string {
  return value.trim().replace(/\s+/gu, " ");
}

function promptMatches(display: string, native: string, allowWrap: boolean): boolean {
  return display === native || (allowWrap && display.length >= 32 && native.startsWith(display + " "));
}

export class PaneHistory {
  readonly since = Date.now();
  private draft?: Draft;
  private unfinished?: Draft;
  private expected = 0;
  private nativeKey = "";
  private invalidNative = false;
  private startedLive = false;
  private readonly seen = new Set<string>();
  private fallback?: { prompt: string; at: number; key: string; generation: number };
  private timer?: NodeJS.Timeout;
  private release?: NodeJS.Timeout;
  private finished = false;
  private generation = 0;
  private lastSubmit = 0;
  private previousSubmit = 0;
  private firstSubmit = 0;
  private awaitingPrompt = false;
  private pendingRequest?: { id: string; sessionId?: string; at: number };
  private screen?: () => TerminalLine[];

  constructor(
    private readonly agent: AgentName,
    private readonly busy: (active: boolean) => void,
    private readonly store: (capture: DialogueCapture) => void,
    private readonly refreshNative: () => Promise<boolean>,
    initial?: string,
    private readonly recover = false,
    private readonly onPrompt?: (prompt: string) => void,
    private readonly onNotice?: (notice: AgentNotice) => void,
    private readonly onRequestEnd?: () => void,
  ) {
    if (initial) {
      this.firstSubmit = this.since;
      this.awaitingPrompt = true;
      this.expectPrompt();
    }
  }

  get observing(): boolean {
    return !this.finished && (!!this.draft || Date.now() <= this.expected);
  }

  setScreen(screen: () => TerminalLine[]): void {
    this.screen = screen;
  }

  submit(): void {
    this.generation++;
    this.previousSubmit = this.lastSubmit;
    this.lastSubmit = Date.now();
    this.firstSubmit ||= this.lastSubmit;
    this.awaitingPrompt = true;
    this.expectPrompt();
  }

  request(id: string, sessionId?: string): void {
    if (!this.firstSubmit || this.finished) return;
    const draft = this.draft ?? this.unfinished;
    if (draft?.notify && draft.session && (!sessionId || draft.session.id === sessionId)) {
      this.onNotice?.({ agent: this.agent, kind: "request", sessionId: draft.session.id, turnId: draft.turnId ?? draft.key, requestId: id });
    } else if (this.awaitingPrompt) {
      this.pendingRequest = { id, sessionId, at: Date.now() };
    }
  }

  private expectPrompt(): void {
    if (this.finished) return;
    this.expected = Date.now() + 1800;
    this.busy(true);
    clearTimeout(this.release);
    this.release = setTimeout(() => {
      if (!this.draft) this.busy(false);
    }, 1850).unref();
  }

  private begin(key: string, value: string, at: number, native: boolean, recovered = false, previousKey?: string): void {
    this.finishTurn(undefined, true);
    this.generation++;
    this.draft = { key, generation: this.generation, prompt: value, at, native, parts: new Set(), length: 0, recovered, previousKey };
    this.busy(true);
    this.onPrompt?.(value);
  }

  private append(text: string): void {
    const draft = this.draft;
    if (!draft || !text.trim() || draft.parts.has(text)) return;
    const room = limit - draft.length;
    if (text.length > room) draft.truncated = true;
    if (room > 0) {
      draft.parts.add(text.slice(0, room));
      draft.length += Math.min(room, text.length + 2);
    }
  }

  native(events: NativeEvent[]): void {
    for (const event of events) {
      if (event.kind === "prompt") {
        if (this.unfinished?.key === event.key) continue;
        this.unfinished = undefined;
        this.nativeKey = event.key;
        this.invalidNative = false;
        const recovered = !!event.at && event.at < this.since - 1000;
        if (recovered && (!this.recover || this.startedLive)) { this.invalidNative = true; continue; }
        if (!recovered) this.startedLive = true;
        if (this.seen.has(event.key)) {
          this.invalidNative = true;
          continue;
        }
        const promptKey = comparable(event.text);
        if (this.draft?.key === event.key) {
          // A provider can publish the same authored item twice.
        } else if (this.draft && this.draft.turnId && this.draft.turnId === event.turnId && this.draft.session?.id === event.session?.id) {
          if (comparable(this.draft.prompt) !== promptKey) this.draft.prompt += "\n\n" + event.text;
          this.draft.key = event.key;
        } else if (this.draft && !this.draft.native && this.draft.generation === this.generation &&
                   promptMatches(comparable(this.draft.prompt), promptKey, this.agent === "claude")) {
          this.draft.key = event.key;
          this.draft.native = true;
          this.draft.prompt = event.text;
          this.draft.at = event.at || this.draft.at;
        } else if (this.fallback && Math.abs((event.at || Date.now()) - this.fallback.at) < 4000 &&
                   promptMatches(this.fallback.prompt, promptKey, this.agent === "claude" && this.fallback.generation === this.generation)) {
          const previous = this.fallback;
          this.fallback = undefined;
          if (previous.generation === this.generation && !this.draft) {
            this.begin(event.key, event.text, event.at || Date.now(), true, recovered, previous.key);
          } else {
            this.seen.add(event.key);
            this.invalidNative = true;
          }
        } else {
          this.begin(event.key, event.text, event.at || Date.now(), true, recovered);
        }
        if (this.draft?.key === event.key) {
          this.draft.session = event.session;
          this.draft.turnId = event.turnId;
          // Agy rounds prompt timestamps down to the second. Its watcher filters inherited steps.
          const submittedAt = this.agent === "agy" ? Math.floor(this.firstSubmit / 1000) * 1000 : this.firstSubmit;
          this.draft.notify = !!(this.firstSubmit && event.session && !recovered && event.at >= submittedAt);
          if (this.draft.notify) {
            this.awaitingPrompt = false;
            const waiting = this.pendingRequest;
            this.pendingRequest = undefined;
            if (waiting && event.at <= waiting.at) this.request(waiting.id, waiting.sessionId);
          }
        }
      } else {
        if (!this.draft && this.unfinished?.key === this.nativeKey) {
          this.draft = this.unfinished;
          this.unfinished = undefined;
        }
        if (this.invalidNative || !this.draft?.native || this.draft.key !== this.nativeKey) continue;
        if (event.kind === "gap") {
          this.draft.gap = true;
          continue;
        }
        if (event.turnId && this.draft.turnId && event.turnId !== this.draft.turnId) continue;
        if (event.text) this.append(event.text);
        if (event.kind === "end") this.finishTurn(event);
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
      if (modeHint.test(prompt)) continue;
      if (this.draft && !promptMatches(comparable(prompt), comparable(this.draft.prompt), this.agent === "claude")) continue;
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
        if (footer.test(line.text)) {
          // Below Claude's composer divider, the effort indicator looks like a reply bullet.
          if (this.agent === "claude" && !response.length) break;
          continue;
        }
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
      if (!reply && !this.draft) return;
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

  private finishTurn(end?: Extract<NativeEvent, { kind: "end" }>, superseded = false): void {
    clearTimeout(this.timer);
    const draft = this.draft;
    if (!draft) return;
    clearTimeout(this.release);
    if (this.screen && !draft.recovered) this.observe(this.screen(), true);
    this.draft = undefined;
    this.expected = 0;
    this.seen.add(draft.key);
    if (!draft.native) this.fallback = { prompt: comparable(draft.prompt), at: draft.at, key: draft.key, generation: this.generation };
    else if (!end && !superseded && !this.finished) {
      this.unfinished = { ...draft, previousKey: draft.previousKey ?? draft.key };
    }
    const session = !draft.recovered ? draft.session : undefined;
    const coarse = (end?.timePrecision ?? 1) > 1;
    // Antigravity records seconds. The originating submission can be later
    // than the rounded timestamp, but a second submission in that interval is ambiguous.
    const overlapping = end?.at && (coarse
      ? this.lastSubmit >= draft.at + end.timePrecision! || this.previousSubmit >= draft.at
      : this.lastSubmit > end.at);
    const codeUnverified = superseded || !!draft.gap || !!overlapping;
    const boundary = !codeUnverified && session && end?.boundaryId && end.at && end.session?.id === session.id &&
      (this.agent !== "codex" || draft.turnId === end.boundaryId) && (this.agent !== "agy" || end.transcriptDigest)
      ? { session, id: end.boundaryId, transcriptDigest: end.transcriptDigest } : undefined;
    const generation = this.generation;
    const verifyBoundary = boundary ? async () => await this.refreshNative() && generation === this.generation : undefined;
    const nativeReply = [...draft.parts].join("\n\n");
    const reply = nativeReply || draft.terminalReply?.slice(0, limit) || "";
    const clipped = draft.gap || draft.truncated || (!nativeReply && (draft.terminalReply?.length ?? 0) > limit);
    const completion = end?.status ?? (end?.boundaryId ? "complete" : undefined);
    let status: DialogueStatus;
    if (clipped || completion === "truncated") status = "truncated";
    else if (completion === "failed" || completion === "interrupted") status = completion;
    else if (draft.native && (superseded || (this.finished && !end))) status = "interrupted";
    else if (!reply.trim()) status = "missing-reply";
    else status = draft.native && nativeReply && completion === "complete" ? "complete" : "unverified";
    const source = draft.session ? { session: draft.session, key: draft.key, turnId: draft.turnId } : undefined;
    this.store({ agent: this.agent, key: draft.key, prompt: draft.prompt, recovered: draft.recovered, rendered: draft.rendered,
      at: draft.at, session, boundary, verifyBoundary, previousKey: draft.previousKey, codeUnverified,
      status, source,
      reply: clipped ? reply + "\n\n[Splay display archive incomplete.]" : reply });
    if (draft.notify && (end || superseded || this.finished)) {
      this.onRequestEnd?.();
      if (end?.completedResponse && end.boundaryId && session && end.session?.id === session.id && nativeReply.trim()) {
        this.onNotice?.({ agent: this.agent, kind: "done", sessionId: session.id, turnId: end.boundaryId });
      }
    }
    this.busy(false);
  }

  close(): void {
    this.finished = true;
    clearTimeout(this.release);
    this.finishTurn();
    this.busy(false);
  }
}
