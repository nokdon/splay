import { execFile } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { Terminal, type ITerminalAddon } from "@xterm/headless";
import { spawn, type IPty } from "node-pty";
import type { PaneHistory, TerminalLine } from "./pane-history";
import { PtyColors } from "./pty-colors";
import type { CellRun, PaneCursor, PaneInfo, PaneMouse, PanePresentation, PaneProgram, PaneSize } from "./types";

const { Unicode11Addon } = require("@xterm/addon-unicode11") as { Unicode11Addon: new () => ITerminalAddon };
const esc = "\x1b";
const normalArrows = /^\x1b\[([ABCDHF])$/;
const execute = promisify(execFile);

interface DrawnLine {
  key: string;
  runs: CellRun[];
}

export interface PaneScreen extends PaneSize {
  lines: DrawnLine[];
  cursor: PaneCursor | null;
  mouseMotion: boolean;
}

interface Launch extends PanePresentation {
  executable: string;
  args: string[];
  environment: NodeJS.ProcessEnv;
  cwd: string;
  noticeToken?: string;
}

async function processTable(): Promise<{ pid: number; group: number; session: string; tty: string }[]> {
  const { stdout } = await execute("/bin/ps", ["-A", "-o", "pid=", "-o", "pgid=", "-o", "sess=", "-o", "tty="], {
    env: { ...process.env, LC_ALL: "C" }, maxBuffer: 8 * 1024 * 1024,
  });
  return stdout.trim().split("\n").map(line => {
    const [pid, group, session, tty] = line.trim().split(/\s+/);
    return { pid: Number(pid), group: Number(group), session, tty };
  });
}

function signalGroups(groups: Iterable<number>, signal: NodeJS.Signals): void {
  for (const group of new Set(groups)) {
    if (!Number.isInteger(group) || group <= 1) continue;
    try { process.kill(-group, signal); }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
    }
  }
}

export class Pane {
  readonly info: PaneInfo;
  readonly exited: Promise<void>;
  private readonly term: Terminal;
  private readonly colors = new PtyColors();
  private readonly pty: IPty;
  private pendingBytes = 0;
  private paused = false;
  private idleTimer?: NodeJS.Timeout;
  private syncSince?: number;
  private cursorVisible = true;
  private cursorShape = 0;
  private mouseEncoding = 0;
  private focused = false;
  private stopping?: Promise<void>;
  private previous: DrawnLine[] = [];
  private cachedScreen?: PaneScreen;
  private observeTimer?: NodeJS.Timeout;

  constructor(
    branchId: string, program: PaneProgram, start: Launch,
    private readonly onUpdate: () => void, private readonly status: () => void, exit: () => Promise<void>,
    private readonly history?: PaneHistory,
  ) {
    this.info = { branchId, program, activity: "idle" };
    this.term = new Terminal({
      allowProposedApi: true, cols: start.cols, rows: start.rows, scrollback: 10000,
      windowOptions: { getWinSizeChars: true },
    });
    this.term.loadAddon(new Unicode11Addon());
    this.term.unicode.activeVersion = "11";
    try {
      this.pty = spawn(start.executable, start.args, {
        name: "xterm-256color", cwd: start.cwd, env: start.environment, cols: start.cols, rows: start.rows,
        encoding: null,
      });
    } catch (error) {
      this.term.dispose();
      throw error;
    }

    for (const final of ["h", "l"]) {
      this.term.parser.registerCsiHandler({ prefix: "?", final }, params => {
        for (const mode of params) {
          if (mode === 25) this.cursorVisible = final === "h";
          if ([1005, 1006, 1015, 1016].includes(Number(mode))) this.mouseEncoding = final === "h" ? Number(mode) : 0;
          if (mode === 2026) {
            if (final === "h") this.syncSince ??= performance.now();
            else this.syncSince = undefined;
          }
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
      this.syncSince = undefined;
      return false;
    });
    this.colors.setHost(start.colors);
    this.colors.install(this.term, data => this.pty.write(data));
    this.history?.setScreen(() => this.historyLines(true));

    this.term.onData(data => this.pty.write(data));
    // Both CLIs emit native OSC 9 alerts. Agy also rings for completed turns.
    if (history && (program === "agy" || program === "codex")) {
      this.term.parser.registerOscHandler(9, message => {
        if (program === "codex" || message === "Antigravity CLI needs tool confirmation") {
          history.request(message.slice(0, 512));
        }
        return true;
      });
    }
    if (program !== "agy") this.term.onBell(() => this.activity("attention"));
    this.noticeToken = start.noticeToken;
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

  private readonly noticeToken?: string;

  relayAttention(token: string, sessionId: string): void {
    if (token === this.noticeToken && this.info.activity !== "exited" && !this.stopRequested) {
      this.history?.request("claude-notification", sessionId);
    }
  }

  get atBottom(): boolean {
    const { viewportY, baseY } = this.term.buffer.active;
    return this.info.activity !== "exited" && viewportY === baseY;
  }

  private update(): void {
    this.cachedScreen = undefined;
    this.onUpdate();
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
      if (this.info.activity === "working") this.activity(this.approvalVisible() ? "attention" : "idle");
    }, 1400).unref();
  }

  private approvalVisible(): boolean {
    if (this.info.program === "shell") return false;
    const buffer = this.term.buffer.active;
    const recent: string[] = [];
    for (let y = buffer.baseY + this.term.rows - 1; y >= buffer.baseY && recent.length < 14; y--) {
      const line = buffer.getLine(y)?.translateToString(true).trim();
      if (line) recent.push(line);
    }
    const dialog = recent.join("\n");
    // Permission dialogs include a question and distinct accept/reject controls.
    // A word like "approval" alone can also turn up in ordinary replies.
    return /(?:permission required|approval required|(?:do you want|would you like) to (?:run|proceed|allow|make)|allow this (?:tool|command))/i.test(dialog) &&
      /(?:allow once|yes, proceed|\b1[.)]\s*yes\b)/i.test(dialog) &&
      /(?:\bdeny\b|\b[23][.)]\s*no\b|no, and tell)/i.test(dialog);
  }

  setFocus(focused: boolean): void {
    if (this.info.activity === "exited" || this.focused === focused) return;
    this.focused = focused;
    if (focused && this.info.activity === "attention" && !this.approvalVisible()) this.activity("idle");
    if (this.term.modes.sendFocusMode) this.pty.write(esc + (focused ? "[I" : "[O"));
  }

  resize({ cols, rows, colors }: PanePresentation): void {
    this.colors.setHost(colors);
    if (this.info.activity === "exited" || (cols === this.term.cols && rows === this.term.rows)) return;
    this.term.resize(cols, rows);
    this.pty.resize(cols, rows);
    this.update();
  }

  input(data: string, paste: boolean): void {
    if (this.info.activity === "exited") return;
    if (!paste && (data === esc + "[I" || data === esc + "[O") && !this.term.modes.sendFocusMode) return;
    const { type, baseY, viewportY } = this.term.buffer.active;
    if (!paste && type === "normal") {
      const up = data === esc + "[5~" && baseY > 0;
      const down = data === esc + "[6~" && viewportY < baseY;
      if (up || down) {
        this.term.scrollLines((up ? -1 : 1) * Math.max(1, this.term.rows - 1));
        this.update();
        return;
      }
    }
    if (viewportY !== baseY) {
      this.term.scrollToBottom();
      this.update();
    }
    if (!paste && (data === "\r" || data === "\n")) this.history?.submit();
    if (this.info.activity === "attention") this.activity("idle");
    if (paste && this.term.modes.bracketedPasteMode) data = esc + "[200~" + data + esc + "[201~";
    else if (!paste && this.term.modes.applicationCursorKeysMode) data = data.replace(normalArrows, esc + "O$1");
    this.pty.write(data);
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
    return this.syncSince !== undefined && this.term.modes.synchronizedOutputMode
      ? Math.max(0, 100 - (performance.now() - this.syncSince)) : 0;
  }

  private observeHistory(): void {
    if (this.history?.observing) this.history.observe(this.historyLines(false));
  }

  private historyLines(styled: boolean): TerminalLine[] {
    const buffer = this.term.buffer.active;
    const lines: TerminalLine[] = [];
    const reuse = styled ? buffer.getNullCell() : undefined;
    for (let y = Math.max(0, buffer.baseY - 96); y < buffer.baseY + this.term.rows; y++) {
      const line = buffer.getLine(y);
      if (line) lines.push({ text: line.translateToString(true), wrapped: line.isWrapped,
        runs: reuse ? () => this.colors.line(line, this.term.cols, reuse) : undefined });
    }
    return lines;
  }

  screen(): PaneScreen {
    if (this.cachedScreen) return this.cachedScreen;
    const { cols, rows } = this.term;
    const buffer = this.term.buffer.active;
    const nullCell = buffer.getNullCell();
    const lines: DrawnLine[] = [];
    for (let y = 0; y < rows; y++) {
      const row = buffer.getLine(y + buffer.viewportY);
      const runs = this.colors.line(row, cols, nullCell);
      const key = JSON.stringify(runs);
      const last = this.previous[y];
      lines.push(last?.key === key ? last : { key, runs });
    }
    this.previous = lines;

    const cursor = this.cursorVisible && this.info.activity !== "exited" && buffer.viewportY === buffer.baseY
      ? { x: Math.min(cols - 1, buffer.cursorX), y: buffer.cursorY, shape: this.cursorShape } : null;
    return this.cachedScreen = { cols, rows, lines, cursor, mouseMotion: this.term.modes.mouseTrackingMode === "any" };
  }

  stop(): Promise<void> {
    return this.stopping ??= this.stopProcess();
  }

  get stopRequested(): boolean {
    return this.stopping !== undefined;
  }

  private async stopProcess(): Promise<void> {
    if (this.info.activity === "exited") return this.exited;
    const leader = this.pty.pid;
    const before = await processTable().catch(() => []);
    const shell = before.find(row => row.pid === leader && row.group === leader);
    const own = before.find(row => row.pid === process.pid);
    const session = shell?.session;
    const tty = shell?.tty;
    // Darwin may hide session IDs. Remember jobs attached to the PTY before hangup.
    const hasSession = session && /^(?!0+$)[a-f0-9]+$/i.test(session) && session !== own?.session;
    const hasTty = tty && !/^[-?]+$/.test(tty) && tty !== own?.tty;
    const belongsToPane = (row: typeof before[number]) => row.group !== own?.group &&
      (hasSession ? row.session === session : hasTty && row.tty === tty);
    const jobs = new Map(before.filter(belongsToPane).map(row => [row.pid, row.group]));
    signalGroups([leader, ...jobs.values()], "SIGHUP");
    await Promise.race([this.exited, delay(250)]);
    const after = await processTable().catch(() => []);
    signalGroups(after.filter(row => belongsToPane(row) || jobs.get(row.pid) === row.group).map(row => row.group), "SIGKILL");
    if ((this.info as PaneInfo).activity !== "exited") this.pty.kill("SIGKILL");
    await this.exited;
  }

  dispose(): void {
    this.term.dispose();
  }
}
