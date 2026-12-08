import type { IBufferCell, IBufferLine, Terminal } from "@xterm/headless";
import { defaultBg, paneStyle } from "./cells";
import { palette, rgbSgr } from "./theme";
import type { CellRun } from "./types";

const escape = "\x1b";
const ansi16 = [
  0x000000, 0xcd0000, 0x00cd00, 0xcdcd00, 0x0000ee, 0xcd00cd, 0x00cdcd, 0xe5e5e5,
  0x7f7f7f, 0xff0000, 0x00ff00, 0xffff00, 0x5c5cff, 0xff00ff, 0x00ffff, 0xffffff,
];
const attributes = [
  ["isBold", 1], ["isDim", 2], ["isItalic", 3], ["isBlink", 5], ["isInverse", 7],
  ["isInvisible", 8], ["isStrikethrough", 9], ["isOverline", 53],
] as const;
const palette16 = 0x1000000;
const rgbMode = 0x3000000;

interface ExtendedCell extends IBufferCell {
  getUnderlineStyle?(): number;
  getUnderlineColor?(): number;
  getUnderlineColorMode?(): number;
  isUnderlineColorDefault?(): boolean;
}

function indexedColor(value: number): number {
  if (value < 16) return ansi16[value];
  if (value > 231) return (8 + 10 * (value - 232)) * 0x010101;
  const offset = value - 16;
  const step = (index: number) => index ? 55 + index * 40 : 0;
  return step(Math.floor(offset / 36)) * 65536 + step(Math.floor(offset / 6) % 6) * 256 + step(offset % 6);
}

function parseColor(text: string): number | undefined {
  const match = /^rgb:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})$/i.exec(text);
  if (match) return match.slice(1).reduce((value, part) =>
    value * 256 + Math.round(parseInt(part, 16) * 255 / (16 ** part.length - 1)), 0);
  if (/^#[\da-f]{6}$/i.test(text)) return parseInt(text.slice(1), 16);
  if (/^#[\da-f]{3}$/i.test(text)) return parseInt([...text.slice(1)].map(ch => ch + ch).join(""), 16);
  return undefined;
}

function report(color: number): string {
  return [16, 8, 0].map(shift => ((color >> shift) & 255).toString(16).padStart(2, "0").repeat(2)).join("/");
}

export class PtyColors {
  private readonly colors = new Map<number, number>();
  private foreground: number = palette.foreground;
  private background?: number;
  private cursor: number = palette.foreground;
  private fg = rgbSgr(38, palette.foreground);
  private bg = defaultBg;
  private defaults = paneStyle;

  private syncDefaults(): void {
    this.fg = rgbSgr(38, this.foreground);
    this.bg = this.background === undefined ? defaultBg : rgbSgr(48, this.background);
    this.defaults = this.fg + ";" + this.bg;
  }

  private send(command: number, prefix: string, value: number, write: (data: string) => void): void {
    write(`${escape}]${command};${prefix}rgb:${report(value)}${escape}\\`);
  }

  install(terminal: Terminal, write: (data: string) => void): void {
    terminal.parser.registerOscHandler(4, data => {
      const pairs = data.split(";");
      for (let i = 0; i + 1 < pairs.length; i += 2) {
        const index = Number(pairs[i]);
        if (!/^\d+$/.test(pairs[i]) || index < 0 || index > 255) continue;
        const spec = pairs[i + 1];
        const value = parseColor(spec);
        if (spec === "?") this.send(4, `${index};`, this.colors.get(index) ?? indexedColor(index), write);
        else if (value !== undefined) this.colors.set(index, value);
      }
      return true;
    });
    terminal.parser.registerOscHandler(104, data => {
      if (!data) this.colors.clear();
      else for (const index of data.split(";")) this.colors.delete(Number(index));
      return true;
    });
    const keys = ["foreground", "background", "cursor"] as const;
    for (const [index, key] of keys.entries()) {
      terminal.parser.registerOscHandler(10 + index, data => {
        for (const [offset, spec] of data.split(";").entries()) {
          const field = keys[index + offset];
          if (!field) break;
          const value = parseColor(spec);
          if (spec === "?") this.send(10 + index + offset, "", this[field] ?? palette.canvas, write);
          else if (value !== undefined) this[field] = value;
        }
        this.syncDefaults();
        return true;
      });
      terminal.parser.registerOscHandler(110 + index, () => {
        if (key === "background") this.background = undefined;
        else this[key] = palette.foreground;
        this.syncDefaults();
        return true;
      });
    }
  }

  private color(channel: 38 | 48 | 58, mode: number, value: number): string {
    if (mode === rgbMode) return rgbSgr(channel, value);
    const override = this.colors.get(value);
    if (override !== undefined) return rgbSgr(channel, override);
    if (mode === palette16 && channel !== 58) {
      return String((channel === 38 ? 30 : 40) + (value < 8 ? value : value + 52));
    }
    return `${channel};5;${value}`;
  }

  private style(cell: ExtendedCell): string {
    if (cell.isAttributeDefault()) return this.defaults;
    const fg = cell.isFgDefault() ? this.fg : this.color(38, cell.getFgColorMode(), cell.getFgColor());
    const bg = cell.isBgDefault() ? this.bg : this.color(48, cell.getBgColorMode(), cell.getBgColor());
    let style = fg + ";" + bg;
    for (const [test, code] of attributes) if (cell[test]()) style += ";" + code;
    if (cell.isUnderline()) {
      // The pinned headless xterm build exposes extended underline data at runtime.
      const underline = cell.getUnderlineStyle?.() ?? 1;
      style += underline > 1 ? `;4:${underline}` : ";4";
      if (cell.isUnderlineColorDefault?.() === false) {
        style += ";" + this.color(58, cell.getUnderlineColorMode!(), cell.getUnderlineColor!());
      }
    }
    return style;
  }

  line(row: IBufferLine | undefined, width: number, reuse: IBufferCell): CellRun[] {
    const runs: CellRun[] = [];
    let current: CellRun | undefined;
    let asciiRun = false;
    for (let x = 0; x < width; x++) {
      const cell = row?.getCell(x, reuse);
      const width = cell?.getWidth() ?? 1;
      if (!width) continue;
      const text = cell?.getChars() || " ";
      const style = cell ? this.style(cell) : this.defaults;
      // Start a new run after a wide glyph so the host terminal reanchors the cursor.
      const ascii = width === 1 && text.length === 1 && text.charCodeAt(0) < 127;
      if (ascii && asciiRun && current?.[2] === style) {
        current[0] += text;
        current[1] += width;
      } else {
        current = [text, width, style];
        runs.push(current);
      }
      asciiRun = ascii;
    }
    return runs;
  }
}
