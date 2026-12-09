import { execFile } from "node:child_process";
import { link, mkdir, mkdtemp, readFile, realpath, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative } from "node:path";
import { promisify } from "node:util";
import { Worker } from "node:worker_threads";
import type { AgentEnvironment, NativeBoundary, NativeSession } from "../types";
import { agyForkAvailable, agyLatest, agyTranscript, forkLatestAgy, seedAgy } from "./agy-session";
import { agentHome, resolveAgents } from "./config";
import { array, object } from "./events";
import { withLocalRpc, type LocalRpc } from "./local-rpc";
import type { RecordedExchange } from "./recorded-context";

const execute = promisify(execFile);
const schemaChecks = new Map<string, { stamp: number; supported: Promise<{ fork: boolean; inject: boolean }> }>();
const claudeVersions = new Map<string, { stamp: number; version: Promise<string> }>();
const nativeTimeout = 20_000;

export function uuid(value: unknown): value is string {
  return typeof value === "string" && /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(value);
}

export async function sessionFile(session: NativeSession): Promise<string> {
  const directory = await realpath(session.home);
  let file: string;
  try { file = await realpath(session.path); }
  catch (error) {
    if (session.agent !== "agy" || !uuid(session.id) || (error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    // ACP creates the native conversation before the interactive transcript exists.
    const database = join(directory, "conversations", session.id + ".db");
    if (await realpath(database) !== database || !(await stat(database)).isFile()) throw error;
    return database;
  }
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

async function codexCapabilities(executable: string, env: NodeJS.ProcessEnv, cwd: string): Promise<{ fork: boolean; inject: boolean }> {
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
      const readSchema = (name: string) => readFile(join(directory, "v2", name + ".json"), "utf8")
        .then(value => JSON.parse(value).properties, () => undefined);
      const [fork, inject] = await Promise.all([readSchema("ThreadForkParams"), readSchema("ThreadInjectItemsParams")]);
      return { fork: !!fork?.lastTurnId && !!fork.cwd && !!fork.excludeTurns, inject: !!inject?.threadId && !!inject.items };
    } catch { return { fork: false, inject: false }; }
    finally { await rm(directory, { recursive: true, force: true }); }
  })();
  schemaChecks.set(binary, { stamp, supported });
  return supported;
}

async function codexServer<T>(executable: string, env: NodeJS.ProcessEnv, cwd: string, use: (rpc: LocalRpc) => Promise<T>): Promise<T> {
  return withLocalRpc("Codex App Server", executable, ["app-server", "--listen", "stdio://", "--disable", "memories"], cwd, env, async rpc => {
    const { request } = rpc;
    await request("initialize", { clientInfo: { name: "splay", version: "0.1.0" }, capabilities: { experimentalApi: true } });
    rpc.notify("initialized");
    return use(rpc);
  });
}

export async function seedCodex(executable: string, env: NodeJS.ProcessEnv, cwd: string, home: string,
  exchanges: RecordedExchange[]): Promise<NativeSession> {
  if (!(await codexCapabilities(executable, env, cwd)).inject) {
    throw new Error("This Codex version cannot load recorded context without starting a turn. Update Codex to use Fork with context.");
  }
  const session = await codexServer(executable, env, cwd, async ({ request }) => {
    const thread = object((await request("thread/start", { cwd, ephemeral: false, sandbox: "workspace-write" })).thread);
    if (!uuid(thread.id) || thread.cwd !== cwd || typeof thread.path !== "string" || !isAbsolute(thread.path)) {
      throw new Error("Codex did not return a persisted conversation in the new worktree");
    }
    await request("thread/inject_items", { threadId: thread.id, items: exchanges.flatMap(({ prompt, reply }) => [
      { type: "message", role: "user", content: [{ type: "input_text", text: prompt }] },
      ...(reply ? [{ type: "message", role: "assistant", content: [{ type: "output_text", text: reply }] }] : []),
    ]) });
    return { agent: "codex" as const, id: thread.id, path: thread.path, cwd, home };
  });
  await sessionFile(session);
  return session;
}

export async function seedAntigravity(executable: string, env: NodeJS.ProcessEnv, cwd: string, home: string,
  context: string): Promise<NativeSession> {
  const id = await seedAgy(executable, env, cwd, context);
  if (!uuid(id)) throw new Error("Antigravity did not return a persisted conversation ID");
  const session: NativeSession = { agent: "agy", id, path: agyTranscript(home, id), cwd, home };
  await sessionFile(session);
  return session;
}

async function forkCodex(executable: string, env: NodeJS.ProcessEnv, boundary: NativeBoundary, cwd: string): Promise<NativeSession> {
  return codexServer(executable, env, cwd, async ({ request }) => {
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
  });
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
  if (boundary.session.agent === "agy") {
    const id = await forkLatestAgy(executable, env, cwd, boundary);
    const session: NativeSession = { ...boundary.session, id, path: agyTranscript(boundary.session.home, id), cwd,
      inherited: { source: boundary.id, local: boundary.id } };
    await sessionFile(session);
    return session;
  }
  return forkCodex(executable, env, boundary, cwd);
}

export async function nativeProvider(boundary: NativeBoundary, client: AgentEnvironment): Promise<{
  executable: string; env: NodeJS.ProcessEnv;
}> {
  const { agent, id, home } = boundary.session;
  if (!uuid(id) || (agent === "agy" ? !/^\d+$/.test(boundary.id) : !uuid(boundary.id))) {
    throw new Error("The selected checkpoint has an invalid native session or turn ID");
  }
  if (home !== agentHome(agent, client)) throw new Error(`Open Splay with the ${agent} profile that owns this conversation`);
  await sessionFile(boundary.session).catch(() => { throw new Error(`The saved ${agent} session is unavailable`); });
  const found = await resolveAgents(client, [agent]);
  const executable = found.binaries[agent];
  if (!executable) throw new Error(`${agent} was not found on the attaching shell's PATH`);
  const env: NodeJS.ProcessEnv = { ...process.env, PATH: found.path };
  if (agent === "codex") env.CODEX_HOME = home;
  if (agent === "codex" && !(await codexCapabilities(executable, env, client.cwd)).fork) {
    throw new Error("This Codex version has no historical fork API");
  }
  if (agent === "claude") await checkClaudeResume(executable, env, client.cwd);
  if (agent === "agy") {
    env.ANTIGRAVITY_CLI_HOME = home;
    await agyLatest(boundary);
    if (!await agyForkAvailable(executable, env, client.cwd)) throw new Error("This Antigravity version does not support native forks");
  }
  return { executable, env };
}
