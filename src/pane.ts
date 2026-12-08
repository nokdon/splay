import { readdir, readFile } from "node:fs/promises";
import { setTimeout as delay } from "node:timers/promises";
import { Terminal, type IBufferCell, type ITerminalAddon } from "@xterm/headless";
import { spawn, type IPty } from "node-pty";
import { defaultBg, defaultFg, paneStyle } from "./cells";
import type { PaneHistory, TerminalLine } from "./pane-history";
import type { CellRun, PaneCursor, PaneInfo, PaneMouse, PaneProgram, PaneSize } from "./types";

const { Unicode11Addon } = require("@xterm/addon-unicode11") as { Unicode11Addon: new () => ITerminalAddon };
const esc = "\x1b";
const normalArrows = /^\x1b\[([ABCDHF])$/;
const flags = [
  ["isBold", 1], ["isDim", 2], ["isItalic", 3], ["isUnderline", 4],
  ["isBlink", 5], ["isInverse", 7], ["isInvisible", 8], ["isStrikethrough", 9], ["isOverline", 53],
] as const;

function ansiColor(base: number, rgb: boolean, value: number): string {
  return rgb ? `${base};2;${value >> 16};${(value >> 8) & 255};${value & 255}` : `${base};5;${value}`;
}

function cellStyle(cell: IBufferCell): string {
  if (cell.isAttributeDefault()) return paneStyle;
  const fg = cell.isFgDefault() ? defaultFg : ansiColor(38, cell.isFgRGB(), cell.getFgColor());
  const bg = cell.isBgDefault() ? defaultBg : ansiColor(48, cell.isBgRGB(), cell.getBgColor());
  let style = fg + ";" + bg;
  for (const [test, code] of flags) {
    if (cell[test]()) style += ";" + code;
  }
  return style;
}

interface DrawnLine {
  key: string;
  runs: CellRun[];
}

export interface PaneScreen extends PaneSize {
  lines: DrawnLine[];
  cursor: PaneCursor | null;
  mouseMotion: boolean;
}

interface Launch extends PaneSize {
  executable: string;
  args: string[];
  environment: NodeJS.ProcessEnv;
  cwd: string;
}

async function signalSession(leader: number, signal: NodeJS.Signals): Promise<void> {
  const processes = (await readdir("/proc")).filter(name => /^\d+$/.test(name));
  const groups = new Set<number>();
  // Bash job control can make multiple process groups in one PTY session.
  await Promise.all(processes.map(async name => {
    const stat = await readFile(`/proc/${name}/stat`, "utf8").catch(() => "");
    if (!stat) return;
    const [, , pgid, sid] = stat.slice(stat.lastIndexOf(")") + 2).split(" ", 4);
    if (Number(sid) === leader && Number(pgid) > 1) groups.add(Number(pgid));
  }));
  for (const group of groups) {
    try { process.kill(-group, signal); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

export class Pane {
  readonly info: PaneInfo;
  private readonly term: Terminal;
  private readonly pty: IPty;
  private readonly exited: Promise<void>;
  private pendingBytes = 0;
  private paused = false;
  private idleTimer?: NodeJS.Timeout;
  private syncSince = 0;
  private cursorVisible = true;
  private cursorShape = 0;
  private mouseEncoding = 0;
  private focused = false;
  private stopping?: Promise<void>;
  private previous: DrawnLine[] = [];
  private observeTimer?: NodeJS.Timeout;

  constructor(
    branchId: string, program: PaneProgram, start: Launch,
    private readonly update: () => void, private readonly status: () => void, exit: () => Promise<void>,
    private readonly history?: PaneHistory,
  ) {
    this.info = { branchId, program, activity: "idle" };
    this.term = new Terminal({
      allowProposedApi: true, cols: start.cols, rows: start.rows, scrollback: 10000,
      windowOptions: { getWinSizeChars: true },
    });
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = "11";
    this.pty = spawn(start.executable, start.args, {
      name: "xterm-256color", cwd: start.cwd, env: start.environment, cols: start.cols, rows: start.rows,
      encoding: null,
    });

    for (const final of ["h", "l"]) {
      this.term.parser.registerCsiHandler({ prefix: "?", final }, params => {
        for (const mode of params) {
          if (mode === 25) this.cursorVisible = final === "h";
          if ([1005, 1006, 1015, 1016].includes(Number(mode))) this.mouseEncoding = final === "h" ? Number(mode) : 0;
          if (mode === 2026) this.syncSince = final === "h" ? Date.now() : 0;
        }
        return false;
      });
    }
    this.term.parser.registerCsiHandler({ intermediates: " ", final: "q" }, params => {
      this.cursorShape = Math.max(0, Math.min(6, Number(params[0]) || 0));
      return false;
    });
    this.term.parser.registerEscHandler({ final: "c" }, () => {
      this.cursorShape = 0;
      this.cursorVisible = true;
      this.mouseEncoding = 0;
      this.syncSince = 0;
      return false;
    });
    for (const [command, color] of [[10, "dddd/d3d3/c8c8"], [11, "1b1b/1919/1818"], [12, "dddd/d3d3/c8c8"]] as const) {
      this.term.parser.registerOscHandler(command, data => {
        if (data !== "?") return false;
        this.pty.write(`\x1b]${command};rgb:${color}\x1b\\`);
        return true;
      });
    }

    this.term.onData(data => this.pty.write(data));
    this.term.onBell(() => this.activity("attention"));
    this.pty.onData(data => this.output(data));
    this.exited = new Promise(resolve => {
      this.pty.onExit(({ exitCode }) => {
        // Wait for the emulated stream to reach EOF before publishing the last screen.
        this.term.write("", () => {
          clearTimeout(this.idleTimer);
          clearTimeout(this.observeTimer);
          this.observeHistory();
          this.info.exitCode = exitCode;
          this.activity("exited");
          this.update();
          void exit().catch(error => process.stderr.write(`splayd: close pane: ${error.message}\n`)).finally(resolve);
        });
      });
    });
  }

  private activity(state: PaneInfo["activity"]): void {
    if (this.info.activity === state) return;
    this.info.activity = state;
    this.status();
  }

  private output(data: string | Buffer): void {
    this.pendingBytes += data.length;
    if (!this.paused && this.pendingBytes > 256 * 1024) {
      this.pty.pause();
      this.paused = true;
    }
    this.term.write(data, () => {
      this.pendingBytes -= data.length;
      if (this.paused && this.pendingBytes < 64 * 1024) {
        this.paused = false;
        this.pty.resume();
      }
      this.update();
      if (this.history?.observing && !this.observeTimer) {
        this.observeTimer = setTimeout(() => {
          this.observeTimer = undefined;
          this.observeHistory();
        }, 20).unref();
      }
    });
    if (this.info.activity !== "attention") this.activity("working");
    clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(() => {
      if (this.info.activity === "working") this.activity("idle");
    }, 1400).unref();
  }

  setFocus(focused: boolean): void {
    if (this.info.activity === "exited" || this.focused === focused) return;
    this.focused = focused;
    if (focused && this.info.activity === "attention") this.activity("idle");
    if (this.term.modes.sendFocusMode) this.pty.write(esc + (focused ? "[I" : "[O"));
  }

  resize({ cols, rows }: PaneSize): void {
    if (this.info.activity === "exited" || (cols === this.term.cols && rows === this.term.rows)) return;
    this.term.resize(cols, rows);
    this.pty.resize(cols, rows);
    this.update();
  }

  input(data: string, paste: boolean): void {
    if (this.info.activity === "exited") return;
    if (!paste && (data === esc + "[I" || data === esc + "[O") && !this.term.modes.sendFocusMode) return;
    this.term.scrollToBottom();
    if (!paste && (data === "\r" || data === "\n")) this.history?.submit();
    if (this.info.activity === "attention") this.activity("idle");
    if (paste && this.term.modes.bracketedPasteMode) data = esc + "[200~" + data + esc + "[201~";
    else if (!paste && this.term.modes.applicationCursorKeysMode) data = data.replace(normalArrows, esc + "O$1");
    this.pty.write(data);
    this.update();
  }

  mouse(event: PaneMouse): void {
    const { x, y, button, released } = event;
    if (x > this.term.cols || y > this.term.rows) return;
    const wheel = (button & 64) !== 0;
    const motion = (button & 32) !== 0;
    const mode = this.term.modes.mouseTrackingMode;
    if (mode === "none" || this.info.activity === "exited") {
      if (wheel && this.term.buffer.active.type === "normal") {
        this.term.scrollLines((button & 1) ? 3 : -3);
        this.update();
      } else if (wheel && this.info.activity !== "exited") {
        this.input(`\x1b[${(button & 1) ? "B" : "A"}`, false);
      }
      return;
    }
    if (mode === "x10" && (released || motion || wheel)) return;
    if (motion && (mode === "vt200" || (mode === "drag" && (button & 3) === 3))) return;
    if (this.mouseEncoding === 1006 || this.mouseEncoding === 1016) {
      this.pty.write(`\x1b[<${button};${x};${y}${released ? "m" : "M"}`);
      return;
    }
    const code = released ? (button & ~3) | 3 : button;
    if (this.mouseEncoding === 1015) this.pty.write(`\x1b[${32 + code};${x};${y}M`);
    else if (this.mouseEncoding === 1005) this.pty.write(esc + "[M" + String.fromCodePoint(32 + code, 32 + x, 32 + y));
    else if (x <= 223 && y <= 223) this.pty.write(Buffer.from([27, 91, 77, 32 + code, 32 + x, 32 + y]));
  }

  syncDelay(): number {
    return this.syncSince && this.term.modes.synchronizedOutputMode ? Math.max(0, 100 - (Date.now() - this.syncSince)) : 0;
  }

  private observeHistory(): void {
    if (!this.history?.observing) return;
    const buffer = this.term.buffer.active;
    const lines: TerminalLine[] = [];
    for (let y = Math.max(0, buffer.baseY - 96); y < buffer.baseY + this.term.rows; y++) {
      const line = buffer.getLine(y);
      if (line) lines.push({ text: line.translateToString(true), wrapped: line.isWrapped });
    }
    this.history.observe(lines);
  }

  screen(): PaneScreen {
    const { cols, rows } = this.term;
    const buffer = this.term.buffer.active;
    const nullCell = buffer.getNullCell();
    const lines: DrawnLine[] = [];
    for (let y = 0; y < rows; y++) {
      const row = buffer.getLine(y + buffer.viewportY);
      const runs: CellRun[] = [];
      let current: CellRun | undefined;
      let asciiRun = false;
      for (let x = 0; x < cols; x++) {
        const cell = row?.getCell(x, nullCell);
        const width = cell?.getWidth() ?? 1;
        if (!width) continue;
        const text = cell?.getChars() || " ";
        const style = cell ? cellStyle(cell) : paneStyle;
        // Address the cell after a wide glyph explicitly. Host terminals can
        // disagree on the width of a grapheme, especially emoji.
        const ascii = width === 1 && text.length === 1 && text.charCodeAt(0) < 127;
        if (ascii && asciiRun && current && current[2] === style) {
          current[0] += text;
          current[1] += width;
        } else {
          current = [text, width, style];
          runs.push(current);
        }
        asciiRun = ascii;
      }
      const key = JSON.stringify(runs);
      const last = this.previous[y];
      lines.push(last?.key === key ? last : { key, runs });
    }
    this.previous = lines;

    const cursor = this.cursorVisible && this.info.activity !== "exited" && buffer.viewportY === buffer.baseY
      ? { x: Math.min(cols - 1, buffer.cursorX), y: buffer.cursorY, shape: this.cursorShape } : null;
    return { cols, rows, lines, cursor, mouseMotion: this.term.modes.mouseTrackingMode === "any" };
  }

  stop(): Promise<void> {
    return this.stopping ??= this.stopProcess();
  }

  private async stopProcess(): Promise<void> {
    if (this.info.activity === "exited") return this.exited;
    await signalSession(this.pty.pid, "SIGHUP");
    await Promise.race([this.exited, delay(250)]);
    await signalSession(this.pty.pid, "SIGKILL");
    if ((this.info as PaneInfo).activity !== "exited") this.pty.kill("SIGKILL");
    await this.exited;
  }

  dispose(): void {
    this.term.dispose();
  }
}
