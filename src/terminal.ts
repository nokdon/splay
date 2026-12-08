import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";
import type { Span } from "./page-worker";

interface TerminalKit {
  Terminal: { create(options: { generic: string }): KitTerminal };
  ScreenBuffer: new (options: { dst: KitTerminal; width: number; height: number }) => ScreenBuffer;
}

interface KitTerminal {
  width: number;
  height: number;
  raw: (chunk: string) => boolean;
  onStdin: (chunk: Buffer) => void;
  grabInput(options: { mouse: "button" } | false): void;
  on(event: "key", listener: (key: string, matches: string[], data: { isCharacter: boolean }) => void): void;
  on(event: "mouse", listener: (key: string, data: { alt?: boolean }) => void): void;
}

interface ScreenBuffer {
  cx: number;
  fill(options: { attr: CellStyle; region?: { x: number; y: number; width: number; height: number } }): void;
  put(options: { x?: number; y?: number; attr: CellStyle; wrap: boolean }, text: string): void;
  draw(options: { delta: boolean }): void;
}

interface CellStyle {
  color: number;
  bgColor: number;
  bold?: boolean;
}

export interface ScreenRow {
  spans: Span[];
  bgColor?: number;
  pad?: number;
}

const canvas = 234;
export const syncQuery = "\x1b[?2026$p";
const syncBegin = "\x1b[?2026h";
const syncEnd = "\x1b[?2026l";
const reset = syncEnd + "\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1004l\x1b[?1006l" +
  "\x1b[?2004l\x1b[0m\x1b[?25h\x1b[?1049l";
const recovery = 'printf 1 >&4\nIFS= read -r unused || :\nprintf "%s" "$2"\nstty "$1" <&3';

async function guardTTY(): Promise<ChildProcess> {
  const saved = execFileSync("stty", ["-g"], { stdio: [0, "pipe", "ignore"], encoding: "utf8" }).trim();
  const guard = spawn("/bin/sh", ["-c", recovery, "splay-tty-guard", saved, reset], {
    detached: true,
    stdio: ["pipe", 1, "ignore", 0, "pipe"],
  });
  const readiness = guard.stdio[4] as Readable;
  await Promise.race([
    once(readiness, "data"),
    once(guard, "close").then(() => { throw new Error("Could not start the terminal recovery guard"); }),
  ]);
  return guard;
}

export class TerminalScreen {
  private readonly kit: TerminalKit;
  private readonly terminal: KitTerminal;
  private guard?: ChildProcess;
  private screen?: ScreenBuffer;
  private width = 0;
  private height = 0;
  private synchronized = false;
  private readonly decoder = new StringDecoder("utf8");
  private keyBuffer = "";
  private paste: string | null = null;
  private escapeTimer?: NodeJS.Timeout;
  private open = false;

  constructor(
    private readonly onKey: (key: string, character: boolean, pasted?: string) => void,
    onWheel: (delta: -1 | 1, alt: boolean) => void,
    onResize: () => void,
  ) {
    this.kit = require("terminal-kit") as TerminalKit;
    this.terminal = this.kit.Terminal.create({ generic: process.env.TERM || "xterm" });
    const parse = this.terminal.onStdin;
    this.terminal.onStdin = chunk => this.input(this.decoder.write(chunk), parse);
    this.terminal.on("key", (key, _matches, data) => onKey(key, !!data.isCharacter));
    this.terminal.on("mouse", (event, data) => {
      if (event === "MOUSE_WHEEL_UP") onWheel(-1, data.alt === true);
      if (event === "MOUSE_WHEEL_DOWN") onWheel(1, data.alt === true);
    });
    process.stdout.on("resize", onResize);
  }

  private input(chunk: string, parse: (value: Buffer) => void): void {
    clearTimeout(this.escapeTimer);
    this.keyBuffer += chunk;
    while (this.keyBuffer.length) {
      if (this.paste !== null) {
        const close = this.keyBuffer.indexOf("\x1b[201~");
        if (close === -1) {
          const keep = Math.max(0, this.keyBuffer.length - 5);
          this.paste = (this.paste + this.keyBuffer.slice(0, keep)).slice(0, 24000);
          this.keyBuffer = this.keyBuffer.slice(keep);
          break;
        }
        const text = (this.paste + this.keyBuffer.slice(0, close)).slice(0, 24000)
          .replace(/\r\n?/g, "\n").replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
        this.paste = null;
        this.keyBuffer = this.keyBuffer.slice(close + 6);
        this.onKey("PASTE", false, text);
        continue;
      }
      if (this.keyBuffer[0] !== "\x1b") {
        const nextEscape = this.keyBuffer.indexOf("\x1b");
        const count = nextEscape < 0 ? this.keyBuffer.length : nextEscape;
        parse(Buffer.from(this.keyBuffer.slice(0, count)));
        this.keyBuffer = this.keyBuffer.slice(count);
        continue;
      }
      const key = this.keyBuffer.startsWith("\x1b[")
        ? /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(this.keyBuffer)?.[0]
        : this.keyBuffer.startsWith("\x1bO")
          ? /^\x1bO[ -~]/.exec(this.keyBuffer)?.[0]
          : /^\x1b[^\x1b]/u.exec(this.keyBuffer)?.[0];
      if (!key) {
        if (this.keyBuffer.startsWith("\x1b\x1b")) {
          parse(Buffer.from("\x1b"));
          this.keyBuffer = this.keyBuffer.slice(1);
          continue;
        }
        this.escapeTimer = setTimeout(() => {
          if (this.keyBuffer === "\x1b") parse(Buffer.from(this.keyBuffer));
          this.keyBuffer = "";
        }, 25);
        if (this.keyBuffer.length > 512) this.keyBuffer = "";
        break;
      }
      const mode = /^\x1b\[\?2026;([0-4])\$y$/.exec(key);
      if (key === "\x1b[200~") this.paste = "";
      else if (key === "\x1b[13;2u" || key === "\x1b[27;2;13~") this.onKey("SHIFT_ENTER", false);
      else if (mode) this.synchronized = mode[1] === "1" || mode[1] === "2";
      else parse(Buffer.from(key));
      this.keyBuffer = this.keyBuffer.slice(key.length);
    }
  }

  async enter(): Promise<void> {
    this.guard = await guardTTY();
    this.open = true;
    process.stdout.write("\x1b[?1049h\x1b[?25l\x1b[?2004h");
    this.terminal.grabInput({ mouse: "button" });
    process.stdout.write(syncQuery);
  }

  dimensions(): { width: number; height: number } {
    return { width: process.stdout.columns || 80, height: process.stdout.rows || 24 };
  }

  copy(text: string): void {
    const bytes = Buffer.from(text);
    if (bytes.length > 75000) throw new Error("This content is too large for terminal clipboard transfer");
    if (!bytes.length) throw new Error("There is no content to copy");
    process.stdout.write(`\x1b]52;c;${bytes.toString("base64")}\x07`);
  }

  paint(rows: ScreenRow[]): void {
    if (!this.open || process.stdout.writableNeedDrain) return;
    const { width, height } = this.dimensions();
    this.terminal.width = width;
    this.terminal.height = height;
    if (!this.screen || width !== this.width || height !== this.height) {
      this.screen = new this.kit.ScreenBuffer({ dst: this.terminal, width, height });
      this.width = width;
      this.height = height;
    }
    this.screen.fill({ attr: { color: 252, bgColor: canvas } });
    for (let y = 0; y < Math.min(rows.length, height); y++) {
      const row = rows[y];
      const bgColor = row.bgColor ?? canvas;
      if (bgColor !== canvas) {
        this.screen.fill({ attr: { color: 252, bgColor }, region: { x: 0, y, width, height: 1 } });
      }
      let x = Math.min(row.pad ?? 2, Math.max(0, width - 1));
      for (const span of row.spans) {
        if (x >= width) break;
        this.screen.put({
          x, y, wrap: false, attr: { color: span.color ?? 252, bgColor: span.bgColor ?? bgColor, bold: span.bold },
        }, span.text.replace(/[\x00-\x1f\x7f-\x9f]/g, ""));
        x = this.screen.cx;
      }
    }
    const chunks: string[] = [];
    const raw = this.terminal.raw;
    this.terminal.raw = chunk => { chunks.push(chunk); return true; };
    try {
      this.screen.draw({ delta: true });
    } finally {
      this.terminal.raw = raw;
    }
    if (chunks.length) {
      const delta = chunks.join("");
      process.stdout.write(this.synchronized ? syncBegin + delta + syncEnd : delta);
    }
  }

  async leave(): Promise<void> {
    if (!this.open) return;
    this.open = false;
    clearTimeout(this.escapeTimer);
    this.terminal.grabInput(false);
    const closed = once(this.guard!, "close");
    this.guard!.stdin!.end();
    await closed;
  }
}
