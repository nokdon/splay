import { closeSync, fstatSync, openSync, readFileSync, readSync, statSync } from "node:fs";
import { extname } from "node:path";
import { parentPort } from "node:worker_threads";
import { sliceCells } from "./cells";
import { readDialogue, replyLines } from "./dialogue";
import { renderReplyMath } from "./math";
import { renderPlotRequest, renderReplyGraphs } from "./reply-graphs";
import { renderReplyImage } from "./reply-image";
import { ink } from "./theme";
import { pageSize, type CellRun, type PatchSource, type StyledLine } from "./types";
import { safeText, wrapLine } from "./text";

interface Token {
  type: string;
  content: Token[] | Token | string;
}

export interface Span {
  text: string;
  sgr?: string;
}

type Tone = "prompt" | "addition" | "deletion" | "file" | "hunk" | "gutter";

export interface RenderLine {
  spans?: Span[];
  cells?: CellRun[];
  tone?: Tone;
  old?: number;
  next?: number;
}

export interface Page {
  start: number;
  total: number;
  rows: RenderLine[];
  size: number;
}

export interface PageJob {
  rows?: number;
  source: PatchSource;
  start: number;
}

export type PageResult = { page: Page; error?: never } | { error: string; page?: never };

interface DiffLine {
  tone?: Tone;
  old?: number;
  next?: number;
  language?: string;
}

interface DiffIndex {
  runs: (DiffLine & { start: number })[];
  old: number;
  next: number;
  remainingOld: number;
  remainingNext: number;
  language?: string;
}

interface Index {
  bytes: number;
  offsets: number[];
  diff?: DiffIndex;
}

interface ReplyRow {
  text?: string;
  prompt?: boolean;
  language?: string;
  cells?: CellRun[];
}

const indexes = new Map<string, Index>();
const replies = new Map<string, { bytes: number; rows: ReplyRow[] }>();
const highlighted = new Map<string, { grammar: object; spans: Span[] }>();
const maxLineBytes = 2048;
const languages: Record<string, string> = {
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".ts": "typescript", ".tsx": "typescript", ".py": "python", ".json": "json",
  ".rs": "rust", ".go": "go", ".sh": "bash", ".css": "css", ".html": "markup",
  ".yml": "yaml", ".yaml": "yaml", ".md": "markdown",
};
const plainFences = new Set(["math", "mermaid", "plot"]);

const prism = require("prismjs") as {
  languages: Record<string, object>;
  tokenize(text: string, grammar: object): Token[];
};
const load = require("prismjs/components/") as (name: string) => void;
const colors: Record<string, string> = {
  keyword: "35", string: ink.success, comment: "2", number: "35", boolean: "35",
  function: ink.accent, "class-name": ink.accent, property: "39", operator: "39",
};

function tokens(value: Token | Token[] | string, output: Span[], sgr?: string): void {
  if (typeof value === "string") {
    const previous = output.at(-1);
    if (previous && previous.sgr === sgr) previous.text += value;
    else output.push(sgr ? { text: value, sgr } : { text: value });
  } else if (Array.isArray(value)) {
    for (const token of value) tokens(token, output, sgr);
  } else {
    tokens(value.content, output, colors[value.type] ?? sgr);
  }
}

function highlight(text: string, language?: string): Span[] {
  if (language && !plainFences.has(language)) {
    try {
      if (!prism.languages[language]) load(language);
      const grammar = prism.languages[language];
      if (grammar) {
        const key = `${language}\0${text}`;
        let cached = highlighted.get(key);
        if (cached?.grammar !== grammar) {
          const spans: Span[] = [];
          tokens(prism.tokenize(text, grammar), spans);
          cached = { grammar, spans };
          highlighted.set(key, cached);
          if (highlighted.size > 4096) highlighted.delete(highlighted.keys().next().value!);
        }
        return cached.spans;
      }
    } catch { /* An unknown language still has a readable source view. */ }
  }
  return [{ text }];
}

// Consecutive additions, deletions and context lines have consecutive gutter
// numbers. Store their initial coordinates once, including across page breaks.
function indexDiff(index: DiffIndex, row: number, bytes: Buffer, start: number, end: number): void {
  const marker = start < end ? bytes[start] : undefined;
  let tone: Tone | undefined;
  let old: number | undefined;
  let next: number | undefined;
  const header = () => bytes.toString("utf8", start, Math.min(end, start + 1024));
  if (marker === 100 && header().startsWith("diff --git ")) {
    index.language = undefined;
    index.remainingOld = index.remainingNext = 0;
    tone = "file";
  } else if (marker === 64 && header().startsWith("@@ ")) {
    const match = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(header());
    if (match) {
      index.old = Number(match[1]);
      index.next = Number(match[3]);
      index.remainingOld = Number(match[2] ?? 1);
      index.remainingNext = Number(match[4] ?? 1);
    }
    tone = "hunk";
  } else if (index.remainingOld || index.remainingNext) {
    if (marker === 43) {
      tone = "addition";
      next = index.next++;
      index.remainingNext--;
    } else if (marker === 45) {
      tone = "deletion";
      old = index.old++;
      index.remainingOld--;
    } else if (marker === 32) {
      tone = "gutter";
      old = index.old++;
      next = index.next++;
      index.remainingOld--;
      index.remainingNext--;
    }
  } else if (marker === 43) {
    const line = header();
    if (line.startsWith("+++ ")) index.language = languages[extname(line.slice(4).replace(/"$/, "")).toLowerCase()];
  }
  const last = index.runs.at(-1);
  if (!last || last.tone !== tone) {
    const language = old !== undefined || next !== undefined ? index.language : undefined;
    index.runs.push({ start: row, tone, old, next, language });
  }
}

function diffRunAt(index: DiffIndex, row: number): number {
  let lo = 0;
  let hi = index.runs.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (index.runs[mid].start <= row) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

function indexFile(source: PatchSource, fd: number): { index: Index; contents?: Buffer } {
  const { size } = fstatSync(fd);
  let index = indexes.get(source.path);
  let contents: Buffer | undefined;
  if (!index || size < index.bytes) {
    index = { bytes: 0, offsets: [0] };
    if (source.kind === "diff") index.diff = { runs: [], old: 0, next: 0, remainingOld: 0, remainingNext: 0 };
  }
  if (size > index.bytes) {
    let base = index.bytes;
    const prefix = index.diff ? Buffer.allocUnsafe(1024) : undefined;
    const chunk = Buffer.allocUnsafe(Math.min(size - base, 64 * 1024));
    while (base < size) {
      const count = readSync(fd, chunk, 0, Math.min(chunk.length, size - base), base);
      if (!count) break;
      const buffer = chunk.subarray(0, count);
      // Reuse a complete first read for the viewport without retaining the file in the index cache.
      if (base === 0 && count === size) contents = buffer;
      let start = 0;
      for (let newline = buffer.indexOf(10); newline !== -1; newline = buffer.indexOf(10, start)) {
        if (index.diff) {
          const lineStart = index.offsets.at(-1)!;
          if (lineStart >= base) indexDiff(index.diff, index.offsets.length - 1, buffer, start, newline);
          else {
            // A header can straddle read blocks or a later append.
            const length = readSync(fd, prefix!, 0, Math.min(1024, base + newline - lineStart), lineStart);
            indexDiff(index.diff, index.offsets.length - 1, prefix!, 0, length);
          }
        }
        index.offsets.push(base + newline + 1);
        start = newline + 1;
      }
      base += buffer.length;
    }
    index.bytes = base;
  }
  indexes.delete(source.path);
  indexes.set(source.path, index);
  if (indexes.size > 24) indexes.delete(indexes.keys().next().value!);
  return { index, contents };
}

function diffLine(raw: string, info: DiffLine, offset: number): RenderLine {
  const text = safeText(raw);
  if (info.tone === "file") return { tone: info.tone, spans: [{ text, sgr: "1" }] };
  if (info.tone === "hunk") return { tone: info.tone, spans: [{ text, sgr: ink.accent }] };
  const spans = info.language ? [{ text: text[0] }, ...highlight(text.slice(1), info.language)] : [{ text }];
  return { spans, tone: info.tone, old: info.old === undefined ? undefined : info.old + offset,
    next: info.next === undefined ? undefined : info.next + offset };
}

function markdown(text: string): Span[] {
  const heading = /^#{1,6}\s+/.exec(text);
  if (heading) return [{ text: text.slice(heading[0].length), sgr: "1" }];
  const spans: Span[] = [];
  let start = 0;
  for (const match of text.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*/g)) {
    if (match.index > start) spans.push({ text: text.slice(start, match.index) });
    spans.push(match[1] ? { text: match[1], sgr: ink.accent } : { text: match[2], sgr: "1" });
    start = match.index + match[0].length;
  }
  if (start < text.length) spans.push({ text: text.slice(start) });
  return spans;
}

const styleKey = (text: string) => safeText(text).trim().replace(/\s+/gu, " ");

function validStyle(line: StyledLine): boolean {
  return typeof line.text === "string" && Array.isArray(line.cells) && line.cells.every(([text, width, sgr]) =>
    typeof text === "string" && Number.isInteger(width) && width > 0 && width <= 4096 &&
    typeof sgr === "string" && /^[\d;:]{1,160}$/.test(sgr));
}

async function ansiLines(reply: string): Promise<StyledLine[]> {
  const pattern = /\x1b\[[\d;:]*m/;
  if (!pattern.test(reply)) return [];
  const { Terminal } = require("@xterm/headless") as typeof import("@xterm/headless");
  const { PtyColors } = require("./pty-colors") as typeof import("./pty-colors");
  const term = new Terminal({ allowProposedApi: true, cols: 120, rows: 12, scrollback: 2400 });
  const colors = new PtyColors();
  const data = reply.split(/(\x1b\[[\d;:]*m)/g).map((part, index) => index % 2 ? part
    : part.split("\n").map(safeText).join("\r\n")).join("");
  try {
    await new Promise<void>(resolve => term.write(data, resolve));
    const buffer = term.buffer.active;
    const reuse = buffer.getNullCell();
    const lines: StyledLine[] = [];
    for (let y = 0; y <= buffer.baseY + buffer.cursorY; y++) {
      const row = buffer.getLine(y);
      if (!row) continue;
      const text = row.translateToString(!buffer.getLine(y + 1)?.isWrapped);
      const runs = colors.line(row, term.cols, reuse);
      const length = term.cols - (row.translateToString(false).length - text.length);
      const cells = sliceCells(runs, 0, length);
      if (row.isWrapped && lines.length) {
        lines.at(-1)!.text += text;
        lines.at(-1)!.cells.push(...cells);
      } else lines.push({ text, cells });
    }
    return lines;
  } finally { term.dispose(); }
}

function addStyled(rows: ReplyRow[], runs: CellRun[], width: number): void {
  const length = runs.reduce((sum, run) => sum + run[1], 0);
  for (let at = 0; at < length; at += width) rows.push({ cells: sliceCells(runs, at, at + width) });
}

async function replyPage(source: PatchSource, start: number): Promise<Page> {
  const width = Math.max(4, source.width ?? 80);
  const codeOnly = source.kind === "code";
  const key = `${source.kind}:${source.path}:${width}:${source.snapshot?.oid ?? ""}`;
  const { size } = statSync(source.path);
  let cached = replies.get(key);
  if (!cached || cached.bytes !== size) {
    const { prompt, reply, rendered, styleVersion } = readDialogue(source.path, readFileSync(source.path, "utf8"));
    const styled = new Map<string, CellRun[][]>();
    const archived = (rendered ?? []).filter(validStyle);
    if (styleVersion === undefined) {
      // Older captures encoded Splay's default foreground as RGB instead of SGR 39.
      for (const line of archived) line.cells = line.cells.map(([text, width, sgr]): CellRun =>
        [text, width, sgr?.replace(/^38;2;222;211;202;49(?=;|$)/u, "39;49")]);
    }
    for (const line of [...archived, ...await ansiLines(reply)]) {
      if (!validStyle(line)) continue;
      const key = styleKey(line.text);
      const matches = styled.get(key) ?? [];
      matches.push(line.cells);
      styled.set(key, matches);
    }
    const rows: ReplyRow[] = [];
    if (!codeOnly && prompt) {
      for (const line of prompt.split("\n")) {
        for (const text of wrapLine(safeText(line), Math.max(2, width - 2))) {
          rows.push({ text: (rows.length ? "  " : "› ") + text, prompt: true });
        }
      }
      rows.push({ text: "" });
    }
    const dialogue = replyLines((reply || "The agent did not record a reply for this prompt.").trimEnd());
    const renderedReply = codeOnly ? undefined : renderReplyGraphs(renderReplyMath(dialogue, width), width);
    const replyStart = rows.length;
    let hasImage = false;
    let images = 0;
    for (const row of renderedReply?.lines ?? dialogue) {
      if (codeOnly && row.language === undefined) continue;
      const line = safeText(row.text);
      const image = row.language === undefined && images < 4 && /^\s*!\[([^\]]*)\]\((?:<([^>]+)>|([^\s()]+))\)\s*$/u.exec(line);
      if (image) {
        images++;
        const preview = await renderReplyImage(image[2] ?? image[3], width, source.snapshot);
        if (preview) {
          hasImage = true;
          if (image[1]) for (const text of wrapLine(image[1], width)) rows.push({ text });
          for (const cells of preview) rows.push({ cells });
          continue;
        }
      }
      const look = styled.size && styleKey(row.language === undefined ? markdown(line).map(span => span.text).join("") : line);
      const exact = look ? styled.get(look)?.shift() : undefined;
      if (exact?.length) addStyled(rows, exact, width);
      else {
        const language = row.language === undefined ? undefined : languages["." + row.language] ?? row.language;
        for (const text of wrapLine(line, width)) rows.push({ text, language });
      }
    }
    if (renderedReply && !renderedReply.hasPlot && !hasImage) {
      const plot = renderPlotRequest(prompt, width);
      if (plot) rows.splice(replyStart, 0, ...plot.map(text => ({ text, language: "" })), { text: "" });
    }
    if (codeOnly) while (rows.length && rows.at(-1)?.text === "") rows.pop();
    cached = { bytes: size, rows };
    replies.set(key, cached);
    if (replies.size > 24) replies.delete(replies.keys().next().value!);
  }
  const visible = cached.rows.slice(start, start + pageSize).map((row): RenderLine => {
    if (row.cells) return { cells: row.cells };
    if (row.prompt) return { tone: "prompt", spans: [{ text: row.text! }] };
    return { spans: row.language !== undefined ? highlight(row.text!, row.language) : markdown(row.text!) };
  });
  return { start, total: cached.rows.length, rows: visible, size };
}

async function page(source: PatchSource, start: number, rowsPerPage: number): Promise<Page> {
  if (source.kind === "reply" || source.kind === "code") return replyPage(source, start);
  // Keep the index and viewport reads on one descriptor in this dedicated worker.
  const fd = openSync(source.path, "r");
  try {
    const { index, contents } = indexFile(source, fd);
    const { offsets, bytes } = index;
    const total = offsets.length - Number(offsets.at(-1) === bytes);
    const end = Math.min(start + rowsPerPage, total);
    const rows: RenderLine[] = [];
    if (start >= end) return { start, total, rows, size: bytes };
    const from = offsets[start];
    const to = offsets[end] ?? bytes;
    const length = to - from;
    const chunk = contents?.subarray(from, to) ?? (length <= 256 * 1024 ? Buffer.allocUnsafe(length) : null);
    const actual = contents ? length : chunk ? readSync(fd, chunk, 0, length, from) : 0;
    let runIndex = index.diff ? diffRunAt(index.diff, start) : -1;
    for (let i = start; i < end; i++) {
      const lineLength = Math.min(maxLineBytes, (offsets[i + 1] ?? bytes) - offsets[i]);
      const relative = offsets[i] - offsets[start];
      let line: string;
      if (chunk) {
        line = chunk.toString("utf8", relative, Math.min(actual, relative + lineLength));
      } else {
        const lineBuffer = Buffer.allocUnsafe(lineLength);
        const bytesRead = readSync(fd, lineBuffer, 0, lineLength, offsets[i]);
        line = lineBuffer.toString("utf8", 0, bytesRead);
      }
      if (index.diff) {
        if (index.diff.runs[runIndex + 1]?.start === i) runIndex++;
        const run = index.diff.runs[runIndex];
        const indexed = run && i < offsets.length - 1;
        rows.push(indexed ? diffLine(line, run, i - run.start) : diffLine(line, {}, 0));
      } else rows.push({ spans: [{ text: safeText(line) }] });
    }
    return { start, total, rows, size: bytes };
  } finally {
    closeSync(fd);
  }
}

parentPort!.on("message", async (jobs: PageJob[]) => {
  const results: PageResult[] = [];
  for (const { source, start, rows = pageSize } of jobs) {
    try { results.push({ page: await page(source, start, rows) }); }
    catch (error) { results.push({ error: error instanceof Error ? error.message : String(error) }); }
  }
  parentPort!.postMessage(results);
});
