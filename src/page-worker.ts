import { createReadStream } from "node:fs";
import { open, readFile, stat } from "node:fs/promises";
import { extname } from "node:path";
import { parentPort } from "node:worker_threads";
import type { PatchSource } from "./types";
import { safeText, wrapLine } from "./text";

export interface Token {
  type: string;
  content: Token[] | Token | string;
}

export interface Span {
  text: string;
  color?: number;
  bold?: boolean;
  prompt?: boolean;
}

export interface Page {
  start: number;
  total: number;
  rows: Span[][];
  size: number;
}

interface Index {
  bytes: number;
  offsets: number[];
  languages: { line: number; name: string | undefined }[];
}

const indexes = new Map<string, Index>();
const replies = new Map<string, { bytes: number; rows: ReplyRow[] }>();
const blockSize = 64;
const maxLineBytes = 2048;
const languages: Record<string, string> = {
  ".js": "javascript", ".mjs": "javascript", ".cjs": "javascript",
  ".ts": "typescript", ".tsx": "typescript", ".py": "python", ".json": "json",
  ".rs": "rust", ".go": "go", ".sh": "bash", ".css": "css", ".html": "markup",
  ".yml": "yaml", ".yaml": "yaml", ".md": "markdown",
};

const prism = require("prismjs") as {
  languages: Record<string, object>;
  tokenize(text: string, grammar: object): Token[];
};
const load = require("prismjs/components/") as (name: string) => void;
const colors: Record<string, number> = {
  keyword: 177, string: 222, comment: 244, number: 215, boolean: 215,
  function: 180, "class-name": 151, property: 180, operator: 248,
};

function tokens(value: Token | Token[] | string, output: Span[], color?: number): void {
  if (typeof value === "string") {
    output.push({ text: value, color });
  } else if (Array.isArray(value)) {
    for (const token of value) tokens(token, output, color);
  } else {
    tokens(value.content, output, colors[value.type] ?? color);
  }
}

async function indexFile(source: PatchSource): Promise<Index> {
  const { size } = await stat(source.path);
  let index = indexes.get(source.path);
  if (!index || size < index.bytes) index = { bytes: 0, offsets: [0], languages: [] };
  if (size > index.bytes) {
    let base = index.bytes;
    let ending = Buffer.alloc(0);
    for await (const chunk of createReadStream(source.path, { start: base, end: size - 1 })) {
      const buffer = chunk as Buffer;
      let start = 0;
      for (let newline = buffer.indexOf(10); newline !== -1; newline = buffer.indexOf(10, start)) {
        if (source.kind === "diff") {
          const firstBytes = ending.length
            ? Buffer.concat([ending, buffer.subarray(start, Math.min(newline, start + 1024))]).toString()
            : buffer.toString("utf8", start, Math.min(newline, start + 1024));
          if (firstBytes.startsWith("+++ ")) {
            const name = languages[extname(firstBytes.slice(4).replace(/"$/, "")).toLowerCase()];
            index.languages.push({ line: index.offsets.length - 1, name });
          }
          ending = Buffer.alloc(0);
        }
        index.offsets.push(base + newline + 1);
        start = newline + 1;
      }
      if (source.kind === "diff" && start < buffer.length && ending.length < 1024) {
        ending = Buffer.concat([ending, buffer.subarray(start, start + 1024 - ending.length)]);
      }
      base += buffer.length;
    }
    index.bytes = base;
  }
  indexes.delete(source.path);
  indexes.set(source.path, index);
  if (indexes.size > 24) indexes.delete(indexes.keys().next().value!);
  return index;
}

function colorLine(line: string, language: string | undefined, diff: boolean): Span[] {
  const text = safeText(line);
  if (!diff) return [{ text }];
  if (text.startsWith("diff ") || text.startsWith("+++ ") || text.startsWith("--- ")) {
    return [{ text, color: 180 }];
  }
  if (text.startsWith("@@")) return [{ text, color: 179 }];
  const marker = text[0];
  const color = marker === "+" ? 114 : marker === "-" ? 203 : undefined;
  if (!language || !marker || ![" ", "+", "-"].includes(marker)) return [{ text, color }];
  try {
    if (!prism.languages[language]) load(language);
    const result: Span[] = [{ text: marker, color }];
    tokens(prism.tokenize(text.slice(1), prism.languages[language]), result, color);
    return result;
  } catch {
    return [{ text, color }];
  }
}

interface ReplyRow {
  text: string;
  prompt?: boolean;
  code?: string;
}

function markdown(row: ReplyRow): Span[] {
  if (row.prompt) return [{ text: row.text, prompt: true }];
  if (row.code !== undefined) {
    try {
      if (row.code && !prism.languages[row.code]) load(row.code);
      if (row.code && prism.languages[row.code]) {
        const spans: Span[] = [];
        tokens(prism.tokenize(row.text, prism.languages[row.code]), spans);
        return spans;
      }
    } catch { /* Unknown code fences are rendered in plain text. */ }
    return [{ text: row.text, color: 250 }];
  }
  const heading = /^#{1,6}\s+/.exec(row.text);
  if (heading) return [{ text: row.text.slice(heading[0].length), color: 180, bold: true }];
  const spans: Span[] = [];
  let start = 0;
  for (const match of row.text.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*/g)) {
    if (match.index > start) spans.push({ text: row.text.slice(start, match.index) });
    spans.push(match[1] ? { text: match[1], color: 222 } : { text: match[2], bold: true });
    start = match.index + match[0].length;
  }
  if (start < row.text.length) spans.push({ text: row.text.slice(start) });
  return spans;
}

async function replyPage(source: PatchSource, start: number): Promise<Page> {
  const width = Math.max(4, source.width ?? 80);
  const key = `${source.path}:${width}`;
  const { size } = await stat(source.path);
  let cached = replies.get(key);
  if (!cached || cached.bytes !== size) {
    const raw = await readFile(source.path, "utf8");
    const { prompt, reply } = source.path.endsWith(".turn.json") ? JSON.parse(raw) as { prompt: string; reply: string }
      : { prompt: "", reply: raw };
    const rows: ReplyRow[] = [];
    if (prompt) {
      for (const line of prompt.split("\n")) {
        for (const text of wrapLine(safeText(line), Math.max(2, width - 2))) {
          rows.push({ text: (rows.length ? "  " : "› ") + text, prompt: true });
        }
      }
      rows.push({ text: "" });
    }
    let fence: string | undefined;
    for (const rawLine of (reply || "The agent did not record a reply for this prompt.").trimEnd().split("\n")) {
      const line = safeText(rawLine);
      const mark = /^\s*```\s*([\w-]*)\s*$/.exec(line);
      if (mark) {
        fence = fence !== undefined ? undefined : languages["." + mark[1].toLowerCase()] ?? mark[1].toLowerCase();
        continue;
      }
      for (const text of wrapLine(line, width)) rows.push({ text, code: fence });
    }
    cached = { bytes: size, rows };
    replies.set(key, cached);
    if (replies.size > 24) replies.delete(replies.keys().next().value!);
  }
  return { start, total: cached.rows.length, rows: cached.rows.slice(start, start + blockSize).map(markdown), size };
}

async function page(source: PatchSource, start: number): Promise<Page> {
  if (source.kind === "reply") return replyPage(source, start);
  const index = await indexFile(source);
  const { offsets, bytes } = index;
  const total = offsets.length - Number(offsets.at(-1) === bytes);
  const end = Math.min(start + blockSize, total);
  const rows: Span[][] = [];
  if (start >= end) return { start, total, rows, size: bytes };
  const file = await open(source.path);
  try {
    const length = (offsets[end] ?? bytes) - offsets[start];
    const chunk = length <= 256 * 1024 ? Buffer.allocUnsafe(length) : null;
    const actual = chunk ? (await file.read(chunk, 0, length, offsets[start])).bytesRead : 0;
    let languageIndex = 0;
    for (let i = start; i < end; i++) {
      while (index.languages[languageIndex + 1]?.line <= i) languageIndex++;
      const candidate = index.languages[languageIndex];
      const language = candidate && candidate.line <= i ? candidate.name : undefined;
      const lineLength = Math.min(maxLineBytes, (offsets[i + 1] ?? bytes) - offsets[i]);
      const relative = offsets[i] - offsets[start];
      let line: string;
      if (chunk) {
        line = chunk.toString("utf8", relative, Math.min(actual, relative + lineLength));
      } else {
        const lineBuffer = Buffer.allocUnsafe(lineLength);
        const { bytesRead } = await file.read(lineBuffer, 0, lineLength, offsets[i]);
        line = lineBuffer.toString("utf8", 0, bytesRead);
      }
      rows.push(colorLine(line, language, source.kind === "diff"));
    }
  } finally {
    await file.close();
  }
  return { start, total, rows, size: bytes };
}

let queue = Promise.resolve();
parentPort!.on("message", ({ id, source, start }: { id: number; source: PatchSource; start: number }) => {
  queue = queue.then(async () => {
    try {
      parentPort!.postMessage({ id, page: await page(source, start) });
    } catch (error) {
      parentPort!.postMessage({ id, error: (error as Error).message });
    }
  });
});
