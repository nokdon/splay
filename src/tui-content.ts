import { diffDocument, fileDocument, type Document, type Pager } from "./pager";
import type { Span } from "./page-worker";
import { safeText, wrapLine } from "./text";
import type { ScreenRow } from "./terminal";
import type { Branch, LiveTurn, Turn } from "./types";

export type DisplayMode = "conversation" | "code" | "compare" | "log";
export const shades = { bar: 236, composer: 237, menu: 235, selected: 24 };

type Block = { rows: ScreenRow[] } | { document: Document; live?: boolean };

interface Content {
  blocks: Block[];
  key: string;
  live?: LiveTurn;
}

function row(text: string, color?: number, bgColor?: number): ScreenRow {
  return { spans: [{ text, color }], bgColor };
}

export class Conversation {
  private readonly prompts = new Map<string, ScreenRow[]>();

  private wrapped(key: string, text: string, width: number, prompt: boolean): ScreenRow[] {
    const memoKey = `${key}:${width}`;
    const cached = this.prompts.get(memoKey);
    if (cached) return cached;
    const lines = text.split("\n").flatMap(line => wrapLine(safeText(line), Math.max(2, width - 2)));
    const rows = lines.map((line, index) =>
      row((index === 0 ? (prompt ? "› " : "• ") : "  ") + line, undefined, prompt ? shades.menu : undefined));
    this.prompts.set(memoKey, rows);
    if (this.prompts.size > 24) this.prompts.delete(this.prompts.keys().next().value!);
    return rows;
  }

  content(turn: Turn, branch: Branch, mode: DisplayMode, width: number, sibling?: { branch: Branch; turn: Turn }): Content {
    const live = branch.tipId === turn.id ? branch.live : undefined;
    if (mode === "compare") {
      if (!sibling) return { blocks: [{ rows: [row("No sibling branch to compare", 248)] }], key: `compare:${turn.id}` };
      const key = `compare:${sibling.turn.id}:${turn.id}`;
      return { key, blocks: [
        { rows: [row(`${sibling.branch.name} → ${branch.name}`, 117)] },
        { document: { kind: "compare", key, from: sibling.turn.id, to: turn.id } },
      ] };
    }
    if (mode === "code") return { key: `code:${turn.id}`, blocks: [{ document: diffDocument(turn) }] };
    if (mode === "log") {
      const path = live?.logPath ?? turn.logPath;
      return { key: `log:${live?.id ?? turn.id}`, live,
        blocks: path ? [{ document: fileDocument(path, "log"),
          live: turn.id === branch.tipId && (branch.status === "running" || branch.status === "approval") }] : [] };
    }
    const blocks: Block[] = [];
    if (live) {
      if (live.prompt) blocks.push({ rows: this.wrapped(live.id, live.prompt, width, true) });
      const seconds = Math.max(0, Math.floor((Date.now() - (live.startedAt ?? Date.now())) / 1000));
      const status = branch.status === "approval" ? `${live.agent} is waiting for approval`
        : branch.status === "error" ? `${live.agent} stopped` : `Running ${live.agent} (${seconds}s · Esc to cancel)`;
      blocks.push({ rows: [row("", undefined), row(status, 248)] });
      blocks.push({
        document: fileDocument(live.displayPath ?? live.logPath, live.displayPath ? "conversation" : "log", live.displayPath ? width : undefined),
        live: branch.status !== "error",
      });
      return { blocks, key: `live:${live.id}`, live };
    }
    if (turn.agent) {
      blocks.push({ rows: this.wrapped(turn.agent.runId, turn.agent.prompt, width, true) });
      if (turn.agent.displayPath) {
        blocks.push({ rows: [row("")] });
        blocks.push({ document: fileDocument(turn.agent.displayPath, "conversation", width) });
      } else {
        const reply = turn.agent.reply || turn.agent.error;
        if (reply) blocks.push({ rows: [row(""), ...this.wrapped(`${turn.id}:reply`, reply, width, false)] });
      }
    }
    blocks.push({ document: diffDocument(turn) });
    return { blocks, key: turn.id };
  }
}

export function contentRows(content: Content, pager: Pager): number | undefined {
  let total = 0;
  for (const block of content.blocks) {
    if ("rows" in block) total += block.rows.length;
    else {
      const count = pager.total(block.document);
      if (count === undefined) return;
      total += count;
    }
  }
  return total;
}

export function paintContent(content: Content, pager: Pager, top: number, count: number): ScreenRow[] {
  const rows: ScreenRow[] = [];
  let skip = top;
  for (const block of content.blocks) {
    const available = count - rows.length;
    if (available <= 0) break;
    if ("rows" in block) {
      rows.push(...block.rows.slice(skip, skip + available));
      skip = Math.max(0, skip - block.rows.length);
      continue;
    }
    const total = pager.total(block.document);
    if (total === undefined) {
      pager.request(block.document, 0, available + 6, block.live);
      if (!block.live) rows.push(row("Loading…", 248));
      continue;
    }
    if (block.live) pager.request(block.document, Math.min(skip, total), available + 6, true);
    if (skip >= total) {
      skip -= total;
      continue;
    }
    const end = Math.min(total, skip + available);
    pager.request(block.document, skip, end - skip + 6, block.live);
    for (let index = skip; index < end; index++) {
      const line = pager.line(block.document, index);
      rows.push({ spans: line ?? (index === skip ? [{ text: "Loading…", color: 248 }] : []) });
    }
    skip = 0;
  }
  return rows;
}
