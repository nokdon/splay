import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { StringDecoder } from "node:string_decoder";
import type { Readable } from "node:stream";
import { paneStyle } from "./cells";
import { neutral, parseColor, rgbSgr, solidBackground, terminalPalette, type TerminalColors } from "./theme";
import type { CellRun, PaneCursor, PaneMouse } from "./types";

const esc = "\x1b";
export const syncQuery = esc + "[?2026$p";
const syncBegin = esc + "[?2026h";
const syncEnd = esc + "[?2026l";
export const colorQuery = esc + "]10;?\x07" + esc + "]11;?\x07";
const reset = syncEnd + esc + "[?1000l" + esc + "[?1002l" + esc + "[?1003l" + esc + "[?1004l" +
  esc + "[?1006l" + esc + "[?2004l" + esc + "[?7h" + esc + "[0 q" + esc + "[0m" + esc + "[?25h" + esc + "[?1049l";
const mousePattern = /^\x1b\[<(\d+);(\d+);(\d+)([Mm])$/;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const pureAscii = /^[\x20-\x7e]*$/;
const defaultBackground = /^((?:3[0-7]|9[0-7]|39|38;5;\d+|38;2;\d+;\d+;\d+);)49(?=;|$)/;
const pasteEnd = esc + "[201~";

async function guardTTY(): Promise<ChildProcess> {
  const guard = spawn(process.execPath, [join(__dirname, "tty-guard.js"), String(process.pid), reset], {
    detached: true,
    stdio: ["ignore", 1, 2, 0, "pipe"],
  });
  const readiness = guard.stdio[4] as Readable;
  await Promise.race([
    once(readiness, "data"),
    once(guard, "close").then(() => { throw new Error("Could not start the terminal recovery guard"); }),
  ]);
  return guard;
}

function move(x: number, y: number): string {
  return `\x1b[${y + 1};${x + 1}H`;
}

export class TerminalScreen {
  private guard?: ChildProcess;
  private width = 0;
  private height = 0;
  private synchronized = false;
  private readonly decoder = new StringDecoder("utf8");
  private buffered = "";
  private paste: string | null = null;
  private escapeTimer?: NodeJS.Timeout;
  private open = false;
  private previous: CellRun[][] = [];
  private previousSidebar?: CellRun[][];
  private previousLeft = 0;
  private cursor?: PaneCursor | null;
  private motion = false;
  private opaque = false;
  private hostColors: TerminalColors = {};
  private hostPalette = terminalPalette(this.hostColors);
  private solid = solidBackground();
  private solidInk = rgbSgr(38, neutral.foreground) + ";";

  constructor(
    private readonly onKey: (data: string, paste?: boolean) => void,
    private readonly onMouse: (event: PaneMouse) => void,
    private readonly onResize: () => void,
    private readonly onColors: () => void = () => {},
  ) {}

  private readonly receive = (chunk: Buffer) => this.input(this.decoder.write(chunk));

  private input(chunk: string): void {
    clearTimeout(this.escapeTimer);
    this.buffered += chunk;
    while (this.buffered.length) {
      if (this.paste !== null) {
        const end = this.buffered.indexOf(pasteEnd);
        const length = end < 0 ? Math.max(0, this.buffered.length - (pasteEnd.length - 1)) : end;
        this.paste = (this.paste + this.buffered.slice(0, length)).slice(0, 128 * 1024);
        this.buffered = this.buffered.slice(length);
        if (end < 0) return;
        this.buffered = this.buffered.slice(pasteEnd.length);
        const value = this.paste;
        this.paste = null;
        this.onKey(value, true);
        continue;
      }

      let token: string | undefined;
      if (this.buffered.startsWith(esc)) {
        const osc = this.buffered[1] === "]";
        const color = osc ? /^\x1b\](10|11);([^\x1b\x07]{1,48})(?:\x07|\x1b\\)/u.exec(this.buffered) : null;
        if (color) {
          this.buffered = this.buffered.slice(color[0].length);
          const value = parseColor(color[2]);
          const field = color[1] === "10" ? "foreground" : "background";
          if (value !== undefined && this.hostColors[field] !== value) {
            this.hostColors = { ...this.hostColors, [field]: value };
            this.hostPalette = terminalPalette(this.hostColors);
            this.solid = solidBackground(this.hostColors.background);
            this.solidInk = this.hostColors.background === undefined ? rgbSgr(38, neutral.foreground) + ";" : "39;";
            if (this.opaque) this.previous = [];
            this.onColors();
          }
          continue;
        }
        const doubleEscapeArrow = /^\x1b\x1b(?:\[|O)([ABCD])/.exec(this.buffered);
        if (doubleEscapeArrow) {
          this.buffered = this.buffered.slice(doubleEscapeArrow[0].length);
          this.onKey(esc + "[1;3" + doubleEscapeArrow[1]);
          continue;
        }
        if (this.buffered.startsWith(esc + "[")) token = /^\x1b\[[0-?]*[ -/]*[@-~]/.exec(this.buffered)?.[0];
        else if (this.buffered.startsWith(esc + "O")) token = /^\x1bO[ -~]/.exec(this.buffered)?.[0];
        else if (this.buffered.startsWith(esc + esc) && !/^\x1b\x1b(?:\[|O)?$/.test(this.buffered)) token = esc;
        else if (osc && /^\x1b\](?:1[01]?(?:;[^\x07]{0,48})?)?$/u.test(this.buffered)) token = undefined;
        else token = /^\x1b[^\x1b]/u.exec(this.buffered)?.[0];
        if (!token) {
          this.escapeTimer = setTimeout(() => {
            const remaining = this.buffered;
            this.buffered = "";
            if (/^\x1b\]1[01];/u.test(remaining)) return;
            if (remaining === esc + esc) {
              this.onKey(esc);
              this.onKey(esc);
            } else this.onKey(remaining);
          }, 22);
          return;
        }
      } else {
        const control = this.buffered.search(controls);
        token = this.buffered.slice(0, control < 0 ? this.buffered.length : Math.max(1, control));
      }
      this.buffered = this.buffered.slice(token.length);

      const mode = /^\x1b\[\?2026;([0-4])\$y$/.exec(token);
      const mouse = mousePattern.exec(token);
      if (mode) {
        this.synchronized = mode[1] === "1" || mode[1] === "2";
      } else if (token === esc + "[200~") {
        this.paste = "";
      } else if (mouse) {
        this.onMouse({ button: Number(mouse[1]), x: Number(mouse[2]), y: Number(mouse[3]), released: mouse[4] === "m" });
      } else {
        this.onKey(token);
      }
    }
  }

  async enter(): Promise<void> {
    this.guard = await guardTTY();
    this.open = true;
    process.stdin.on("data", this.receive);
    process.stdout.on("resize", this.onResize);
    process.stdout.write(esc + "[?1049h" + esc + "[?7l" + esc + "[?25l" + esc + "[?1002h" + esc + "[?1004h" +
      esc + "[?1006h" + esc + "[?2004h" + syncQuery + colorQuery);
  }

  dimensions(): { width: number; height: number } {
    return { width: process.stdout.columns || 80, height: process.stdout.rows || 24 };
  }

  get colors(): TerminalColors { return this.hostColors; }
  get palette(): ReturnType<typeof terminalPalette> { return this.hostPalette; }

  copy(text: string): void {
    const bytes = Buffer.from(text);
    if (!bytes.length) throw new Error("Nothing to copy in this view");
    if (bytes.length > 74000) throw new Error("Selection exceeds the terminal clipboard limit");
    process.stdout.write(`${esc}]52;c;${bytes.toString("base64")}\x07`);
  }

  setOpaque(opaque: boolean): void {
    if (this.opaque === opaque) return;
    this.opaque = opaque;
    this.previous = [];
  }

  paint(rows: CellRun[][], cursor: PaneCursor | null = null, motion = false, sidebar?: CellRun[][], left = 0): boolean {
    if (!this.open || process.stdout.writableNeedDrain) return false;
    const { width, height } = this.dimensions();
    let output = "";
    let paintX = -1;
    let paintY = -1;
    let style = "";
    if (width !== this.width || height !== this.height) {
      this.width = width;
      this.height = height;
      this.previous = [];
      output = esc + "[0m" + esc + "[2J";
    }

    const sameLayout = this.previous.length > 0 && this.previousLeft === left;
    const paintRow = (y: number, x: number, row: CellRun[], previous?: CellRun[]) => {
      if (row === previous) return;
      let oldX = x;
      let oldIndex = 0;
      for (const [text, length, sgr = paneStyle] of row) {
        if (length < 1) continue;
        while (previous && oldIndex < previous.length && oldX + previous[oldIndex][1] <= x) oldX += previous[oldIndex++][1];
        const old = oldX === x ? previous?.[oldIndex] : undefined;
        if (old?.[1] === length && old[2] === sgr && old[0] === text) {
          x += length;
          continue;
        }
        let start = 0;
        let end = text.length;
        if (old?.[1] === length && old[2] === sgr && pureAscii.test(old[0]) && pureAscii.test(text)) {
          while (start < end && text[start] === old[0][start]) start++;
          while (end > start && text[end - 1] === old[0][end - 1]) end--;
        }
        if (start < end) {
          const adjacent = x + start;
          if (paintX !== adjacent || paintY !== y) output += move(adjacent, y);
          if (style !== sgr) {
            const resolved = this.opaque ? sgr.replace(defaultBackground, (_, foreground: string) =>
              (foreground === "39;" ? this.solidInk : foreground) + this.solid) : sgr;
            output += `\x1b[0;${resolved}m`;
            style = sgr;
          }
          const content = start === 0 && end === text.length ? text : text.slice(start, end);
          if (pureAscii.test(content)) {
            output += content;
            paintX = adjacent + content.length < width ? adjacent + content.length : -1;
          } else {
            output += content.replace(/[\x00-\x1f\x7f-\x9f]/g, "");
            paintX = -1;
          }
          paintY = y;
        }
        x += length;
      }
    };
    for (let y = 0; y < rows.length; y++) {
      if (sidebar) paintRow(y, 0, sidebar[y], sameLayout ? this.previousSidebar?.[y] : undefined);
      paintRow(y, left, rows[y], sameLayout ? this.previous[y] : undefined);
    }
    this.previousSidebar = sidebar;
    this.previousLeft = left;
    this.previous = rows;
    if (motion !== this.motion) {
      output += motion ? esc + "[?1003h" : esc + "[?1003l" + esc + "[?1002h";
      this.motion = motion;
    }
    if (output || cursor?.x !== this.cursor?.x || cursor?.y !== this.cursor?.y || cursor?.shape !== this.cursor?.shape) {
      if (cursor) output += move(cursor.x, cursor.y) + `\x1b[${cursor.shape} q` + esc + "[?25h";
      output = esc + "[?25l" + output;
      process.stdout.write(this.synchronized ? syncBegin + output + syncEnd : output);
    }
    this.cursor = cursor;
    return true;
  }

  async leave(): Promise<void> {
    if (!this.open) return;
    this.open = false;
    clearTimeout(this.escapeTimer);
    process.stdin.off("data", this.receive);
    process.stdin.pause();
    process.stdout.off("resize", this.onResize);
    const guard = this.guard!;
    if (guard.exitCode === null && guard.signalCode === null) {
      const closed = once(guard, "close");
      guard.kill("SIGTERM");
      await closed;
    }
  }
}
