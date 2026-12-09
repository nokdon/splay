import { createHash } from "node:crypto";
import { createReadStream } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { pathToFileURL } from "node:url";
import { codexResponseItem, nativeEvents } from "../native-turns";
import type { AgentEnvironment, AgentName, Branch, DialogueStatus, Turn } from "../types";
import { agyTranscript } from "./agy-session";
import { agentHome } from "./config";
import { object, string } from "./events";
import { uuid } from "./native-fork";

interface LogFile { path: string; id: string }
interface Exchange {
  id: string;
  prompt: string;
  reply: string;
  status: DialogueStatus | "corrupt";
  at: number;
  keys: string[];
  turnId?: string;
  boundaryId?: string;
}

export type RecoveredExchange = Exchange | { status: "ambiguous" };

function under(root: string, file: string): boolean {
  const subpath = relative(root, file);
  return !!subpath && subpath !== ".." && !subpath.startsWith("../") && !isAbsolute(subpath);
}

function indexedPaths(database: string, sql: string, cwd: string): string[] {
  let db: DatabaseSync | undefined;
  try {
    db = new DatabaseSync(database, { readOnly: true });
    return db.prepare(sql).all(cwd).map(row => string(row.value)).filter(Boolean);
  } catch { return []; }
  finally { db?.close(); }
}

async function codexPaths(home: string, cwd: string, at: number): Promise<string[]> {
  const names = await readdir(home).catch(() => []);
  const state = names.filter(name => /^state_\d+\.sqlite$/u.test(name)).sort((a, b) => b.localeCompare(a, "en", { numeric: true }))[0];
  const paths = state ? indexedPaths(join(home, state), "SELECT rollout_path AS value FROM threads WHERE cwd = ?", cwd) : [];
  if (!at || paths.length) return paths;
  const nearby = await Promise.all([-1, 0, 1].map(async delta => {
    const date = new Date(at + delta * 86400000);
    const folder = join(home, "sessions", String(date.getFullYear()), String(date.getMonth() + 1).padStart(2, "0"),
      String(date.getDate()).padStart(2, "0"));
    return (await readdir(folder).catch(() => [])).map(name => join(folder, name));
  }));
  return paths.concat(nearby.flat());
}

async function claudePaths(home: string, cwd: string): Promise<string[]> {
  const root = join(home, "projects");
  const slug = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
  const dirs = slug.length <= 200 ? [slug] : (await readdir(root).catch(() => [])).filter(name => name.startsWith(slug.slice(0, 180)));
  return (await Promise.all(dirs.map(async name => {
    const dir = join(root, name);
    return (await readdir(dir).catch(() => [])).map(file => join(dir, file));
  }))).flat();
}

async function agyPaths(home: string, cwd: string, sessionId?: string): Promise<string[]> {
  const map = await readFile(join(home, "cache", "last_conversations.json"), "utf8")
    .then(text => object(JSON.parse(text))).catch(() => ({} as Record<string, unknown>));
  const ids = indexedPaths(join(home, "conversation_summaries.db"), `SELECT conversation_id AS value
    FROM conversation_summaries WHERE EXISTS (SELECT 1 FROM json_each(CASE WHEN json_valid(workspace_uris)
      THEN workspace_uris ELSE '[]' END) WHERE value = ?)`, pathToFileURL(cwd).href);
  return [...new Set([sessionId, map[cwd], ...ids].filter(uuid))].flatMap(id => {
    const file = agyTranscript(home, id);
    return [file, file.replace(/\.jsonl$/u, "_full.jsonl")];
  });
}

async function safeLog(home: string, agent: AgentName, path: string): Promise<LogFile | undefined> {
  if (!path.endsWith(".jsonl")) return;
  const file = await realpath(path).catch(() => undefined);
  if (!file || !under(home, file)) return;
  const prefix = agent === "codex" ? /^(?:sessions|archived_sessions)\//u : agent === "claude" ? /^projects\//u : /^brain\//u;
  if (!prefix.test(relative(home, file)) || basename(file) !== basename(path)) return;
  const id = agent === "agy" ? relative(home, file).split("/")[1] :
    /(?:^|[-_])([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.jsonl$/iu.exec(basename(file))?.[1];
  if (!uuid(id) || (agent === "agy" && id !== basename(dirname(dirname(dirname(path)))))) return;
  if ((await stat(file).catch(() => undefined))?.isFile()) return { path: file, id };
}

type Prompt = Extract<ReturnType<typeof nativeEvents>[number], { kind: "prompt" }>;
interface Draft { prompt: Prompt; keys: string[]; parts: Set<string>; raw: Set<string>; corrupt?: boolean }

async function readExchanges(file: LogFile, agent: AgentName, cwd: string): Promise<Exchange[]> {
  const exchanges: Exchange[] = [];
  const input = createReadStream(file.path, { encoding: "utf8" });
  const lines = createInterface({ input, crlfDelay: Infinity });
  let draft: Draft | undefined;
  let offset = 0;
  let identified = agent !== "codex";
  function finish(status: DialogueStatus, boundaryId?: string): void {
    if (!draft) return;
    const parts = !draft.parts.size && status === "complete" && boundaryId ? draft.raw : draft.parts;
    const reply = [...parts].join("\n\n");
    exchanges.push({ id: file.id, prompt: draft.prompt.text, at: draft.prompt.at, keys: draft.keys, turnId: draft.prompt.turnId,
      reply, status: draft.corrupt ? "corrupt" : status === "complete" && !reply.trim() ? "missing-reply" : status, boundaryId });
    draft = undefined;
  }
  try {
    for await (const line of lines) {
      const cursor = offset;
      offset += Buffer.byteLength(line) + 1;
      if (!line.trim()) continue;
      let row: Record<string, unknown>;
      try { row = object(JSON.parse(line)); }
      catch {
        if (!identified) break;
        if (draft) {
          draft.corrupt = true;
          finish("unverified");
        }
        continue;
      }
      if (!identified) {
        const meta = object(row.payload);
        if (row.type !== "session_meta" || meta.cwd !== cwd || meta.id !== file.id) break;
        identified = true;
        continue;
      }
      if (agent === "claude" && (row.sessionId !== file.id || row.cwd !== cwd)) continue;
      if (draft && agent === "codex") {
        const text = codexResponseItem(row);
        if (text.trim()) draft.raw.add(text);
      }
      for (const event of nativeEvents(agent, row, cursor, cwd)) {
        if (event.kind === "prompt") {
          const keys = [`${file.id}:${event.key}`, `${basename(file.path)}:${event.key}`];
          if (draft && event.turnId && event.turnId === draft.prompt.turnId && event.text === draft.prompt.text) {
            draft.keys.push(...keys);
            continue;
          }
          finish("interrupted");
          draft = { prompt: event, keys, parts: new Set(), raw: new Set() };
        } else if (draft && event.kind !== "gap" && (!event.turnId || !draft.prompt.turnId || event.turnId === draft.prompt.turnId)) {
          if (event.text?.trim()) draft.parts.add(event.text);
          if (event.kind === "end") finish(event.status ?? (event.boundaryId ? "complete" : "unverified"), event.boundaryId);
        }
      }
    }
    finish("unverified");
  } catch { finish("unverified"); }
  finally { lines.close(); input.destroy(); }
  return exchanges;
}

export class NativeRecovery {
  private readonly logs = new Map<string, Promise<string[]>>();
  private readonly exchanges = new Map<string, Promise<Exchange[]>>();

  constructor(private readonly client: AgentEnvironment) {}

  async find(turn: Turn, branch: Branch, cwd: string, expectedPrompt?: string): Promise<RecoveredExchange | undefined> {
    const agent = turn.dialogue?.agent ?? turn.agent?.agent;
    if (!agent) return;
    const home = await realpath(agentHome(agent, this.client)).catch(() => undefined);
    if (!home) return;
    const source = turn.dialogue?.source;
    const boundary = turn.native;
    const session = source?.session ?? boundary?.session ?? branch.session;
    const known = session?.agent === agent && session.cwd === cwd && session.home === agentHome(agent, this.client) ? session : undefined;
    if ((source || boundary) && !known) return;
    const requiredId = source || boundary ? known?.id : undefined;
    const at = turn.dialogue?.at ?? 0;
    // An identified transcript suffices even if the provider's index has been rotated.
    const indexKey = JSON.stringify([agent, home, cwd, agent === "codex" ? new Date(at).toDateString() : known?.id]);
    let paths = this.logs.get(indexKey);
    if (!paths) {
      paths = agent === "codex" ? codexPaths(home, cwd, at) : agent === "claude" ? claudePaths(home, cwd) : agyPaths(home, cwd, known?.id);
      this.logs.set(indexKey, paths);
    }
    const matches = new Map<string, { exchange: Exchange; score: number }>();
    for (const path of new Set([...(known ? [known.path] : []), ...await paths])) {
      const readKey = JSON.stringify([agent, cwd, path, requiredId]);
      let read = this.exchanges.get(readKey);
      if (!read) {
        read = safeLog(home, agent, path).then(file => {
          if (!file || (requiredId && file.id !== requiredId)) return [];
          return readExchanges(file, agent, cwd);
        });
        this.exchanges.set(readKey, read);
      }
      for (const exchange of await read) {
        const anchored = (source && (exchange.keys.includes(source.key) || (source.turnId && source.turnId === exchange.turnId))) ||
          (boundary && boundary.id === exchange.boundaryId);
        const hashed = exchange.keys.some(key => createHash("sha256").update(turn.branchId).update("\0").update(key).digest("hex") === turn.id);
        const delta = Math.abs(exchange.at - at);
        const textMatch = !!at && !!exchange.at && delta <= 4000 && expectedPrompt?.trim() === exchange.prompt.trim();
        const score = anchored || hashed ? 3 : textMatch && delta === 0 ? 2 : textMatch ? 1 : 0;
        if (!score) continue;
        const key = `${exchange.id}:${exchange.turnId ?? exchange.keys[0]}`;
        const previous = matches.get(key);
        if (!previous || (previous.exchange.status !== "complete" && exchange.status === "complete")) matches.set(key, { exchange, score });
        else if (exchange.status === "complete" && previous.exchange.reply !== exchange.reply) return { status: "ambiguous" };
      }
    }
    const ranked = [...matches.values()].sort((a, b) => b.score - a.score);
    return ranked[0]?.score === ranked[1]?.score && ranked.length > 1 ? { status: "ambiguous" } : ranked[0]?.exchange;
  }
}
