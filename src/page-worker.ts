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
  bgColor?: number;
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
const conversations = new Map<string, { bytes: number; rows: { text: string; language?: string; code?: boolean }[] }>();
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
  function: 117, "class-name": 159, property: 117, operator: 248,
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
    return [{ text, color: 110 }];
  }
  if (text.startsWith("@@")) return [{ text, color: 81 }];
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

function markdown(text: string): Span[] {
  if (/^• (?:Edited|Ran|Tool failed|\[turn|Checkpoint failed)\b/.test(text)) return [{ text, color: 248 }];
  const heading = /^#{1,6}\s+/.exec(text);
  if (heading) return [{ text: text.slice(heading[0].length), color: 117, bold: true }];
  const runs: Span[] = [];
  let start = 0;
  for (const match of text.matchAll(/`([^`]+)`|\*\*([^*]+)\*\*/g)) {
    if (match.index > start) runs.push({ text: text.slice(start, match.index) });
    runs.push(match[1] ? { text: match[1], color: 222 } : { text: match[2], bold: true });
    start = match.index + match[0].length;
  }
  if (start < text.length) runs.push({ text: text.slice(start) });
  return runs;
}

async function conversationPage(source: PatchSource, start: number): Promise<Page> {
  const { size } = await stat(source.path);
  const width = Math.max(12, source.width ?? 80);
  const key = `${source.path}:${width}`;
  let cached = conversations.get(key);
  if (!cached || cached.bytes !== size) {
    const input = (await readFile(source.path, "utf8")).trimEnd();
    let code = false;
    let language: string | undefined;
    const rows: { text: string; language?: string; code?: boolean }[] = [];
    for (const raw of input ? input.split("\n") : []) {
      const text = safeText(raw);
      const fence = /^\s*(?:• )?```\s*([\w-]*)\s*$/.exec(text);
      if (fence) {
        code = !code;
        const name = fence[1].toLowerCase();
        language = languages["." + name] ?? (/^[a-z][\w-]*$/.test(name) ? name : undefined);
        if (code && name) rows.push({ text: name, code: true });
        continue;
      }
      if (!rows.length && !text.trim()) continue;
      for (const line of wrapLine(text, width)) rows.push({ text: line, code, language });
    }
    cached = { bytes: size, rows };
    conversations.set(key, cached);
    if (conversations.size > 12) conversations.delete(conversations.keys().next().value!);
  }
  const rows = cached.rows.slice(start, start + blockSize).map(row => {
    if (!row.code) return markdown(row.text);
    const spans: Span[] = [];
    try {
      if (row.language) {
        if (!prism.languages[row.language]) load(row.language);
        tokens(prism.tokenize(row.text, prism.languages[row.language]), spans, 250);
        return spans;
      }
    } catch {
      // Unknown or incomplete code fences still render as literal text.
    }
    return [{ text: row.text, color: 250 }];
  });
  return { start, total: cached.rows.length, rows, size };
}

async function page(source: PatchSource, start: number): Promise<Page> {
  if (source.kind === "conversation") return conversationPage(source, start);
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
