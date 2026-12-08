import { open, readFile, readdir, stat } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { homedir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { parentPort } from "node:worker_threads";
import { nativeEvents, type NativeEvent } from "./native-turns";
import type { AgentName } from "./types";

export interface NativeWatch {
  id: string;
  program: AgentName;
  cwd: string;
  codexHome?: string;
  claudeHome?: string;
  agyHome?: string;
}

interface Source {
  file: string;
  offset: number;
  inode: number;
  time: number;
  prefix: Buffer;
  valid: boolean;
  carry: Buffer;
}

interface Watch extends NativeWatch {
  discovering: number;
  source?: Source;
  polling?: Promise<void>;
}

const watches = new Map<string, Watch>();
const maxLine = 4 * 1024 * 1024;
const readBlock = 256 * 1024;

function within(root: string, file: string): boolean {
  const path = relative(root, file);
  return !!path && path !== ".." && !path.startsWith("../") && !isAbsolute(path);
}

async function codexFile(watch: Watch): Promise<string | undefined> {
  const home = watch.codexHome || join(homedir(), ".codex");
  const sessions = join(home, "sessions");
  let db: DatabaseSync | undefined;
  try {
    const databases = (await readdir(home)).filter(name => /^state_\d+\.sqlite$/.test(name))
      .sort((a, b) => b.localeCompare(a, "en", { numeric: true }));
    if (databases[0]) {
      db = new DatabaseSync(join(home, databases[0]), { readOnly: true });
      const entries = db.prepare(`SELECT rollout_path FROM threads
        WHERE cwd = ? AND archived = 0 AND source IN ('cli', 'vscode')
        ORDER BY updated_at DESC LIMIT 8`).all(watch.cwd);
      const files = entries.map(row => String(row.rollout_path)).filter(file => within(sessions, file));
      const newest = await newestFile(files);
      if (newest) return newest;
    }
  } catch {
    // Rollout discovery below also supports installations without a thread index.
  } finally { db?.close(); }

  const paths = await Promise.all([0, 1].map(async days => {
    const parts = new Date(Date.now() - days * 86400000).toISOString().slice(0, 10).split("-");
    const folder = join(sessions, ...parts);
    return (await readdir(folder).catch(() => [])).filter(name => /^rollout-.*\.jsonl$/.test(name)).sort()
      .slice(-32).map(name => join(folder, name));
  }));
  const files = await recentFiles(paths.flat());
  for (const { file } of files.slice(0, 24)) {
    const fd = await open(file, "r").catch(() => undefined);
    if (!fd) continue;
    try {
      const buffer = Buffer.alloc(32768);
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, 0);
      const newline = buffer.subarray(0, bytesRead).indexOf(10);
      if (newline < 0) continue;
      const header = JSON.parse(buffer.toString("utf8", 0, newline));
      if (header.type === "session_meta" && header.payload?.cwd === watch.cwd &&
          ["cli", "vscode"].includes(header.payload.source)) return file;
    } catch { /* An incomplete metadata line can be retried on discovery. */ }
    finally { await fd.close(); }
  }
}

async function recentFiles(files: string[]): Promise<{ file: string; time: number }[]> {
  const candidates = await Promise.all(files.map(async file => {
    const info = await stat(file).catch(() => undefined);
    return info?.isFile() ? { file, time: info.mtimeMs } : undefined;
  }));
  return candidates.filter((entry): entry is { file: string; time: number } => !!entry).sort((a, b) => b.time - a.time);
}

async function newestFile(files: string[]): Promise<string | undefined> {
  return (await recentFiles(files))[0]?.file;
}

async function discover(watch: Watch): Promise<string | undefined> {
  if (watch.program === "codex") return codexFile(watch);
  if (watch.program === "claude") {
    const root = watch.claudeHome || join(homedir(), ".claude");
    const directory = join(root, "projects", watch.cwd.replace(/[^a-zA-Z0-9-]/g, "-"));
    const names = await readdir(directory).catch(() => []);
    return newestFile(names.filter(name => /^[a-zA-Z0-9-]+\.jsonl$/.test(name)).map(name => join(directory, name)));
  }
  const root = watch.agyHome || join(homedir(), ".gemini", "antigravity-cli");
  const mapping = JSON.parse(await readFile(join(root, "cache", "last_conversations.json"), "utf8").catch(() => "{}"));
  const value = mapping[watch.cwd];
  if (typeof value !== "string" || !/^[a-zA-Z0-9-]+$/.test(value)) return;
  const logs = join(root, "brain", value, ".system_generated", "logs");
  // The full mirror can be written after the live transcript. Tail the live one first.
  return await newestFile([join(logs, "transcript.jsonl")]) ?? newestFile([join(logs, "transcript_full.jsonl")]);
}

async function verifyCodex(source: Source, watch: Watch): Promise<boolean> {
  // The state index already selected the exact cwd. Check the rollout too after discovery or rotation.
  if (source.valid || watch.program !== "codex") return true;
  const fd = await open(source.file, "r");
  try {
    const head = Buffer.alloc(131072);
    const { bytesRead } = await fd.read(head, 0, head.length, 0);
    const newline = head.subarray(0, bytesRead).indexOf(10);
    if (newline < 0) return false;
    const row = JSON.parse(head.toString("utf8", 0, newline));
    source.valid = row.type === "session_meta" && row.payload?.cwd === watch.cwd;
    return source.valid;
  } finally { await fd.close(); }
}

function send(watch: Watch, source: Source, events: NativeEvent[]): void {
  if (!events.length || watches.get(watch.id) !== watch) return;
  const name = watch.program === "agy" ? basename(dirname(dirname(dirname(source.file)))) : basename(source.file);
  for (const event of events) if (event.kind === "prompt") event.key = name + ":" + event.key;
  parentPort!.postMessage({ id: watch.id, events });
}

async function tail(watch: Watch, source: Source): Promise<void> {
  const info = await stat(source.file);
  if (source.time === info.mtimeMs && source.offset >= info.size) return;
  const fd = await open(source.file, "r");
  try {
    // Antigravity can replace the display transcript instead of appending to it.
    if (source.offset && watch.program === "agy") {
      const prefix = Buffer.alloc(source.prefix.length);
      await fd.read(prefix, 0, prefix.length, Math.max(0, source.offset - prefix.length));
      if (!prefix.equals(source.prefix)) source.offset = 0;
    }
    if (source.inode !== info.ino || source.offset > info.size || source.offset === 0) {
      source.offset = 0;
      source.carry = Buffer.alloc(0);
      source.inode = info.ino;
      source.valid = false;
    }
    if (!await verifyCodex(source, watch)) return;
    source.time = info.mtimeMs;
    const buffer = Buffer.alloc(readBlock);
    let count = 0;
    const events: NativeEvent[] = [];
    while (source.offset < info.size && count < 4 * 1024 * 1024) {
      const { bytesRead } = await fd.read(buffer, 0, buffer.length, source.offset);
      if (!bytesRead) break;
      const end = source.offset + bytesRead;
      const data = Buffer.concat([source.carry, buffer.subarray(0, bytesRead)]);
      let start = 0;
      for (let newline = data.indexOf(10); newline >= 0; newline = data.indexOf(10, start)) {
        if (newline - start <= maxLine) {
          try {
            const row = JSON.parse(data.toString("utf8", start, newline));
            events.push(...nativeEvents(watch.program, row, end - data.length + start, watch.cwd));
          } catch { /* Tool output and partially written records are not turns. */ }
        }
        start = newline + 1;
      }
      source.carry = data.subarray(start).length <= maxLine ? data.subarray(start) : Buffer.alloc(0);
      source.offset = end;
      count += bytesRead;
      source.prefix = Buffer.from(buffer.subarray(Math.max(0, bytesRead - 64), bytesRead));
    }
    send(watch, source, events);
  } finally { await fd.close(); }
}

async function poll(watch: Watch, force = false): Promise<void> {
  if (watch.polling) {
    if (!force) return;
    await watch.polling;
  }
  const task = read(watch, force);
  watch.polling = task;
  await task;
  if (watch.polling === task) watch.polling = undefined;
}

async function read(watch: Watch, force: boolean): Promise<void> {
  try {
    const now = Date.now();
    if (force || now >= watch.discovering) {
      watch.discovering = now + (watch.source ? 1800 : 550);
      const file = await discover(watch);
      if (file && resolve(file) !== watch.source?.file) {
        watch.source = { file: resolve(file), offset: 0, inode: 0, time: 0, prefix: Buffer.alloc(0), carry: Buffer.alloc(0), valid: false };
      }
    }
    if (watch.source) await tail(watch, watch.source);
  } catch {
    // Native logs are optional and can rotate or briefly be unavailable.
  }
}

const timer = setInterval(() => { for (const watch of watches.values()) void poll(watch); }, 140);
timer.unref();
parentPort!.on("message", (message: { watch?: NativeWatch; remove?: string; flush?: string }) => {
  if (message.flush) {
    const watch = watches.get(message.flush);
    void (watch ? poll(watch, true) : Promise.resolve()).finally(() => parentPort!.postMessage({ flushed: message.flush }));
  }
  if (message.remove) watches.delete(message.remove);
  if (message.watch) {
    const watch = { ...message.watch, discovering: 0 };
    watches.set(watch.id, watch);
    void poll(watch);
  }
});
