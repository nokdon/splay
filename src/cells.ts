import { cellWidth, clip } from "./text";
import { palette, rgbSgr } from "./theme";
import type { CellRun } from "./types";

export const defaultFg = rgbSgr(38, palette.foreground);
export const defaultBg = "49";
export const paneStyle = defaultFg + ";" + defaultBg;

export function cells(text: string, sgr: string, limit = Infinity): CellRun {
  const clipped = limit === Infinity ? text : clip(text, limit);
  return [clipped, cellWidth(clipped), sgr];
}

export function blanks(width: number, sgr = paneStyle): CellRun {
  return [" ".repeat(width), width, sgr];
}

const segments = new Intl.Segmenter();

export function sliceCells(line: CellRun[], from: number, to: number): CellRun[] {
  const result: CellRun[] = [];
  let x = 0;
  for (const run of line) {
    const [text, width, sgr] = run;
    const start = Math.max(0, from - x);
    const end = Math.min(width, to - x);
    x += width;
    if (end <= start) continue;
    if (start === 0 && end === width) result.push(run);
    else if (text.length === width && /^[\x20-\x7e]*$/.test(text)) result.push([text.slice(start, end), end - start, sgr]);
    else {
      let value = "";
      let column = 0;
      for (const { segment } of segments.segment(text)) {
        const size = cellWidth(segment);
        const overlap = Math.min(end, column + size) - Math.max(start, column);
        if (overlap > 0) value += overlap === size ? segment : " ".repeat(overlap);
        column += size;
        if (column >= end) break;
      }
      result.push([value.padEnd(value.length + Math.max(0, end - start - cellWidth(value))), end - start, sgr]);
    }
    if (x >= to) break;
  }
  return result;
}

export function fit(line: CellRun[], width: number, sgr = paneStyle): CellRun[] {
  const length = line.reduce((sum, run) => sum + run[1], 0);
  if (length === width) return line;
  if (length > width) return sliceCells(line, 0, width);
  return [...line, blanks(width - length, sgr)];
}
