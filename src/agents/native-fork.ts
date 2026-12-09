import { execFile, spawn } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, realpath, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { createInterface } from "node:readline";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import type { AgentEnvironment, NativeBoundary, NativeSession } from "../types";
import { agentHome, resolveAgents } from "./config";
import { array, object, string, type Json } from "./events";

const execute = promisify(execFile);
const schemaChecks = new Map<string, { stamp: number; supported: Promise<boolean> }>();
const claudeVersions = new Map<string, { stamp: number; version: Promise<string> }>();
const nativeTimeout = 20_000;

export function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

export async function sessionFile(session: NativeSession): Promise<string> {
  const directory = await realpath(session.home);
  const file = await realpath(session.path);
  const subpath = relative(directory, file);
  const prefix = session.agent === "codex" ? "sessions/" : session.agent === "claude" ? "projects/" : "brain/";
  if (!subpath.startsWith(prefix) || !(await stat(file)).isFile()) throw new Error("Native session is outside its provider's session directory");
  const identity = session.agent === "codex" ? basename(file).endsWith(`-${session.id}.jsonl`)
    : session.agent === "claude" ? basename(file) === `${session.id}.jsonl` : subpath.startsWith(`brain/${session.id}/`);
  if (!identity) throw new Error("Native session file does not match the recorded session ID");
  return file;
}

export async function checkClaudeResume(executable: string, env: NodeJS.ProcessEnv, cwd: string): Promise<void> {
  const binary = await realpath(executable);
  const stamp = (await stat(binary)).mtimeMs;
  let release = claudeVersions.get(binary);
  if (release?.stamp !== stamp) {
    const version = execute(executable, ["--version"], { env, cwd, timeout: 5000, maxBuffer: 4096 }).then(({ stdout }) => {
      const current = /^v?(\d+\.\d+\.\d+)\b/m.exec(stdout)?.[1];
      if (!current) throw new Error("Could not verify the installed Claude Code version");
      return current;
    });
    release = { stamp, version };
    claudeVersions.set(binary, release);
  }
  // Anthropic issue #53041: 2.1.120 crashes when mounted with restored messages.
  if (await release.version === "2.1.120") throw new Error("Claude Code 2.1.120 has a resume bug. Update Claude Code to continue.");
}

async function supportsCodexFork(executable: string, env: NodeJS.ProcessEnv, cwd: string): Promise<boolean> {
  const binary = await realpath(executable);
  const stamp = (await stat(binary)).mtimeMs;
  const previous = schemaChecks.get(binary);
  if (previous?.stamp === stamp) return previous.supported;
  const supported = (async () => {
    const directory = await mkdtemp(join(tmpdir(), "splay-codex-schema-"));
    try {
      await execute(executable, ["app-server", "generate-json-schema", "--out", directory], {
        env, cwd, timeout: 5000, maxBuffer: 64 * 1024,
      });
      const schema = JSON.parse(await readFile(join(directory, "v2", "ThreadForkParams.json"), "utf8"));
      return !!schema.properties?.lastTurnId && !!schema.properties?.cwd && !!schema.properties?.excludeTurns;
    } catch { return false; }
    finally { await rm(directory, { recursive: true, force: true }); }
  })();
  schemaChecks.set(binary, { stamp, supported });
  return supported;
}

async function forkCodex(executable: string, env: NodeJS.ProcessEnv, boundary: NativeBoundary, cwd: string): Promise<NativeSession> {
  if (!await supportsCodexFork(executable, env, cwd)) throw new Error("This Codex version cannot fork at an exact historical turn");
  const process = spawn(executable, ["app-server", "--listen", "stdio://", "--disable", "memories"], {
    env, cwd, stdio: ["pipe", "pipe", "ignore"], signal: AbortSignal.timeout(nativeTimeout),
  });
  const done = new Promise<void>(resolve => process.once("close", () => resolve()));
  let failure: Error | undefined;
  process.on("error", error => { failure = error; });
  process.stdin.on("error", error => { failure = error; });
  const lines = createInterface({ input: process.stdout, crlfDelay: Infinity });
  const messages = lines[Symbol.asyncIterator]();
  let requestId = 0;
  const send = (json: Json) => process.stdin.write(JSON.stringify(json) + "\n");
  const request = async (method: string, params: Json): Promise<Json> => {
    const id = ++requestId;
    send({ id, method, params });
    for (let message = await messages.next(); !message.done; message = await messages.next()) {
      const row = object(JSON.parse(message.value));
      if (row.id !== id) continue;
      if (row.error) throw new Error(`Codex ${method} failed: ${string(object(row.error).message).slice(0, 360)}`);
      return object(row.result);
    }
    throw new Error(`Codex App Server stopped during ${method}${failure ? ` (${failure.name})` : ""}`);
  };
  try {
    await request("initialize", { clientInfo: { name: "splay", version: "0.1.0" }, capabilities: { experimentalApi: true } });
    send({ method: "initialized" });
    const result = await request("thread/fork", {
      threadId: boundary.session.id, lastTurnId: boundary.id, cwd, excludeTurns: true, ephemeral: false,
    });
    const thread = object(result.thread);
    if (!uuid(thread.id) || thread.id === boundary.session.id || thread.forkedFromId !== boundary.session.id ||
        thread.cwd !== cwd || typeof thread.path !== "string" || !isAbsolute(thread.path)) {
      throw new Error("Codex did not return an independent persisted session in the new worktree");
    }
    const session: NativeSession = { ...boundary.session, id: thread.id, path: thread.path, cwd,
      inherited: { source: boundary.id, local: boundary.id } };
    await sessionFile(session);
    const latest = object(array((await request("thread/turns/list", {
      threadId: session.id, limit: 1, itemsView: "notLoaded", sortDirection: "desc",
    })).data)[0]);
    if (latest.id !== boundary.id || latest.status !== "completed") {
      throw new Error("Codex did not verify the selected turn as the end of the new session");
    }
    return session;
  } finally {
    lines.close();
    process.stdin.end();
    await done;
  }
}

async function forkClaude(boundary: NativeBoundary, cwd: string): Promise<NativeSession> {
  const slug = cwd.replace(/[^a-zA-Z0-9-]/g, "-");
  if (slug.length > 200) throw new Error("This Claude worktree path is too long to locate its native project folder reliably");
  const { sessionId, lastMessage } = await new Promise<{ sessionId: string; lastMessage: string }>((resolve, reject) => {
    const worker = new Worker(join(__dirname, "claude-fork-worker.js"), {
      workerData: boundary, env: { ...process.env, CLAUDE_CONFIG_DIR: boundary.session.home },
    });
    const timer = setTimeout(() => { reject(new Error("Claude Agent SDK fork timed out")); void worker.terminate(); }, nativeTimeout).unref();
    worker.once("message", (response: { sessionId?: string; lastMessage?: string; error?: string }) => {
      if (uuid(response.sessionId) && uuid(response.lastMessage)) resolve({ sessionId: response.sessionId, lastMessage: response.lastMessage });
      else reject(new Error(`Claude could not fork this message: ${response.error?.slice(0, 360) ?? "invalid session ID"}`));
    });
    worker.once("error", reject);
    worker.once("exit", code => {
      clearTimeout(timer);
      reject(new Error(`Claude Agent SDK worker exited (${code})`));
    });
  });
  if (sessionId === boundary.session.id) throw new Error("Claude returned the source session ID");
  const name = sessionId + ".jsonl";
  const created = join(dirname(boundary.session.path), name);
  const projects = join(await realpath(boundary.session.home), "projects");
  const directory = join(projects, slug);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (await realpath(directory) !== directory) throw new Error("Claude's destination project directory is a symbolic link");
  const path = join(directory, name);
  const session = { ...boundary.session, id: sessionId, cwd, path,
    inherited: { source: boundary.id, local: lastMessage } };
  // The installed interactive CLI resolves resume by UUID in its project. Move
  // only the SDK-created child, keeping the native transcript bytes intact.
  const from = await sessionFile({ ...session, path: created });
  await link(from, path);
  try { await unlink(from); }
  catch (error) { await unlink(path); throw error; }
  return session;
}

export async function nativeFork(boundary: NativeBoundary, cwd: string, client: AgentEnvironment): Promise<NativeSession> {
  const { executable, env } = await nativeProvider(boundary, client);
  if (boundary.session.agent === "claude") return forkClaude(boundary, cwd);
  return forkCodex(executable, env, boundary, cwd);
}

export async function nativeProvider(boundary: NativeBoundary, client: AgentEnvironment): Promise<{
  executable: string; env: NodeJS.ProcessEnv;
}> {
  const { agent, id, home } = boundary.session;
  if (agent === "agy") throw new Error("Antigravity CLI cannot fork at a historical turn");
  if (!uuid(id) || !uuid(boundary.id)) throw new Error("The selected checkpoint has an invalid native session or turn ID");
  if (home !== agentHome(agent, client)) throw new Error(`Open Splay with the ${agent} profile that owns this conversation`);
  await sessionFile(boundary.session).catch(() => { throw new Error(`The saved ${agent} session is unavailable`); });
  const found = await resolveAgents(client, [agent]);
  const executable = found.binaries[agent];
  if (!executable) throw new Error(`${agent} was not found on the attaching shell's PATH`);
  const env = { ...process.env, PATH: found.path, CODEX_HOME: agent === "codex" ? home : process.env.CODEX_HOME };
  if (agent === "codex" && !await supportsCodexFork(executable, env, client.cwd)) {
    throw new Error("This Codex version has no historical fork API");
  }
  if (agent === "claude") await checkClaudeResume(executable, env, client.cwd);
  return { executable, env };
}
