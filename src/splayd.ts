#!/usr/bin/env node
import { chmod, lstat, unlink } from "node:fs/promises";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { agentNames, currentAgentEnvironment, readAgentEnvironment } from "./agents/config";
import { Notifications } from "./notifications";
import { buildId, upgradeMessage, wireVersion } from "./protocol";
import { errorMessage, type ViewState, type AgentName, type AgentEnvironment, type PanePresentation } from "./types";
import { readTerminalColors } from "./theme";
import { prepareRuntime, type Runtime } from "./runtime";
import { Client, daemonSocketUnavailable, listenFrames, sendFrame, type Call } from "./wire";
import type { Engine } from "./engine";

function listen(server: Server, path: string): Promise<void> {
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(path, () => {
      server.off("error", reject);
      resolve();
    });
  });
}

function text(value: unknown): string {
  if (typeof value !== "string" || value.length > 4096) throw new Error("Invalid text argument");
  return value;
}

function integer(value: unknown, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isInteger(value) || value < min || value > max) {
    throw new Error("Invalid terminal coordinates");
  }
  return value;
}

function dimensions(parameters: Record<string, unknown>): PanePresentation {
  return { cols: integer(parameters.cols, 2, 512), rows: integer(parameters.rows, 1, 200), colors: readTerminalColors(parameters.colors) };
}

async function acquireStateLock(lock: DatabaseSync, socket: string, wait: boolean): Promise<boolean> {
  // The old daemon can have closed the socket while it is still saving its state.
  const deadline = performance.now() + 5000;
  lock.exec("PRAGMA busy_timeout = 0");
  for (;;) {
    try { lock.exec("BEGIN IMMEDIATE"); return true; }
    catch (error) {
      if ((error as { errcode?: number }).errcode !== 5) throw error; // SQLITE_BUSY
      if (!wait) return false;
    }
    try {
      const running = await Client.connect(socket);
      running.close();
      return false;
    } catch (error) {
      if (!daemonSocketUnavailable(error)) throw error;
    }
    if (performance.now() >= deadline) {
      throw new Error("Splay state is still locked. Check whether another daemon is starting or shutting down.");
    }
    await delay(50);
  }
}

async function main(): Promise<void> {
  if (process.argv.includes("--help")) {
    process.stdout.write("Usage: splayd\nRun the Splay local Unix-socket daemon.\n");
    return;
  }

  process.umask(0o077);
  const paths = await prepareRuntime();
  // Use a separate database so the process-lifetime write lock leaves the store writable.
  const lock = new DatabaseSync(join(paths.state, "daemon-lock.sqlite"));
  try {
    if (await acquireStateLock(lock, paths.socket, process.argv.includes("--wait-for-lock")) && await socketAvailable(paths.socket)) {
      await serve(paths);
    }
  } finally {
    lock.close();
  }
}

async function socketAvailable(path: string): Promise<boolean> {
  const previous = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!previous) return true;
  if (!previous.isSocket()) throw new Error(`Expected a Unix socket at ${path}`);
  try {
    const existing = await Client.connect(path);
    existing.close();
    return false;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return true;
    if ((error as NodeJS.ErrnoException).code !== "ECONNREFUSED") throw error;
  }
  await unlink(path);
  return true;
}

async function serve(paths: Runtime): Promise<void> {
  const build = buildId();
  const clients = new Set<Socket>();
  const compatible = new WeakSet<Socket>();
  const agentEnvironments = new WeakMap<Socket, AgentEnvironment>();
  const views = new WeakMap<Socket, ViewState>();
  const notifications = new Notifications(notification => {
    for (const client of clients) if (compatible.has(client)) sendFrame(client, { notification });
  });
  await notifications.load();
  const { Engine: LocalEngine } = await import("./engine.js");
  const engine: Engine = new LocalEngine(paths.state, revision => {
    for (const client of clients) sendFrame(client, { revision });
  }, true, (id, notice) => {
    if (notice) notifications.report(id, notice);
    else notifications.acknowledge(id, "request");
  });
  const { Panes, readPaneStart } = await import("./panes.js");
  const panes = new Panes(engine, paneInfo => {
    for (const client of clients) sendFrame(client, { paneInfo });
  }, notifications, paths.socket);
  let finish!: () => void;
  const closed = new Promise<void>(resolve => { finish = resolve; });
  let closing = false;
  const close = async (reply?: { socket: Socket; id: number }) => {
    if (closing) return;
    closing = true;
    server.close();
    notifications.close();
    try {
      await panes.close();
      await engine.close();
      if (reply) sendFrame(reply.socket, { id: reply.id, result: null });
    } catch (error) {
      if (reply) sendFrame(reply.socket, { id: reply.id, error: errorMessage(error) });
      else throw error;
    } finally {
      for (const client of clients) client.end();
      finish();
    }
  };

  const server = createServer(socket => {
    clients.add(socket);
    socket.on("error", () => {});
    socket.once("close", () => {
      clients.delete(socket);
      panes.focus(socket, null);
    });
    listenFrames(socket, message => {
      const call = message as Call;
      if (!call || !Number.isSafeInteger(call.id) || typeof call.method !== "string") {
        socket.destroy();
        return;
      }
      void respond(call, socket);
    });
  });

  async function respond(call: Call, socket: Socket): Promise<void> {
    try {
      if (closing) throw new Error("Splay is shutting down");
      const parameters = (call.params ?? {}) as Record<string, unknown>;
      let result: unknown = null;
      switch (call.method) {
        case "hello":
          if (parameters.version !== wireVersion || parameters.build !== build) throw new Error(upgradeMessage);
          compatible.add(socket);
          result = { version: wireVersion, build };
          break;
        case "attach":
          if (!compatible.has(socket)) throw new Error("This Splay client needs to be updated to connect to the running daemon");
          if (parameters.environment !== undefined || !agentEnvironments.has(socket)) {
            agentEnvironments.set(socket, readAgentEnvironment(parameters.environment));
          }
          result = await engine.attach(text(parameters.directory),
            parameters.name === undefined ? undefined : text(parameters.name), parameters.newTask === true);
          break;
        case "snapshot": {
          const snapshot = engine.snapshot(parameters.metadata === true);
          if (compatible.has(socket) && !views.has(socket)) views.set(socket, snapshot.view ?? {
            workspaceId: "", positions: {}, offsets: {}, lastChild: {},
          });
          result = snapshot;
          break;
        }
        case "snapshotUpdates":
          result = engine.snapshotUpdates(integer(parameters.revision, 0, Number.MAX_SAFE_INTEGER));
          break;
        case "snapshotIfChanged":
          result = engine.snapshotIfChanged(integer(parameters.revision, 0, Number.MAX_SAFE_INTEGER));
          break;
        case "fork":
          result = await engine.fork(text(parameters.turnId), text(parameters.branchId),
            parameters.name === undefined ? undefined : text(parameters.name));
          break;
        case "forkNative":
        case "forkWithContext": {
          if (!compatible.has(socket)) throw new Error("Connect with the current Splay client to fork a conversation");
          const client = agentEnvironments.get(socket) ?? currentAgentEnvironment();
          const turnId = text(parameters.turnId), branchId = text(parameters.branchId);
          const name = parameters.name === undefined ? undefined : text(parameters.name);
          if (call.method === "forkNative") result = await engine.fork(turnId, branchId, name, { kind: "native", client });
          else result = await engine.fork(turnId, branchId, name, { kind: "context", client, agent: text(parameters.agent) as AgentName,
            approval: parameters.approval === undefined ? undefined : text(parameters.approval) });
          break;
        }
        case "forkCapability":
          result = await engine.forkCapability(text(parameters.turnId), agentEnvironments.get(socket) ?? currentAgentEnvironment(),
            parameters.branchId === undefined ? undefined : text(parameters.branchId));
          break;
        case "rename":
          result = await engine.rename(text(parameters.branchId), text(parameters.name));
          break;
        case "renameSpace":
          result = await engine.renameSpace(text(parameters.workspaceId), text(parameters.name));
          break;
        case "deleteSpace":
          await engine.deleteSpace(text(parameters.workspaceId), id => panes.remove(id));
          break;
        case "previewPrune":
          result = await engine.previewPrune(text(parameters.workspaceId), text(parameters.branchId));
          break;
        case "prune":
          result = await engine.pruneUnused(text(parameters.workspaceId), text(parameters.branchId), text(parameters.token));
          break;
        case "checkpoint": {
          const id = text(parameters.branchId);
          await panes.flushHistory(id);
          result = await engine.checkpoint(id, text(parameters.label));
          break;
        }
        case "patch":
          result = await engine.patch(text(parameters.turnId));
          break;
        case "compare":
          result = await engine.compare(text(parameters.from), text(parameters.to));
          break;
        case "compareLive":
          result = await engine.compareLive(text(parameters.from), text(parameters.to));
          break;
        case "capture":
          await panes.flushHistory(text(parameters.branchId));
          result = await engine.capture(text(parameters.branchId));
          break;
        case "view": {
          if (!call.params || typeof call.params !== "object") throw new Error("Invalid view state");
          const view = call.params as ViewState;
          engine.saveView(view, views.get(socket));
          if (compatible.has(socket)) views.set(socket, view);
          break;
        }
        case "delete":
          await engine.deleteBranch(text(parameters.branchId), id => panes.remove(id));
          break;
        case "cancel":
          await engine.cancel(text(parameters.branchId));
          break;
        case "agents":
          result = await engine.agents(agentEnvironments.get(socket));
          break;
        case "panes":
          result = panes.list();
          break;
        case "paneOpen":
          result = await panes.open(readPaneStart(parameters, dimensions(parameters), text(parameters.branchId)),
            agentEnvironments.get(socket) ?? currentAgentEnvironment(), parameters.replace === true);
          break;
        case "paneFocus":
          panes.focus(socket, call.params === null ? null : { branchId: text(parameters.branchId),
            watching: parameters.watching !== false, ...dimensions(parameters) });
          break;
        case "paneAttention":
          panes.attention(text(parameters.branchId), text(parameters.token), text(parameters.sessionId));
          break;
        case "notifications":
          result = { enabled: notifications.enabled, branches: notifications.list() };
          break;
        case "toggleNotifications":
          if (!compatible.has(socket)) throw new Error("Connect with the current Splay client to configure notifications");
          result = await notifications.toggle();
          for (const client of clients) if (compatible.has(client)) sendFrame(client, { notificationSounds: result });
          break;
        case "previewNotification": {
          if (!compatible.has(socket)) throw new Error("Connect with the current Splay client to preview notifications");
          const { kind } = parameters;
          const agent = agentNames.find(name => name === parameters.agent);
          if (kind !== "done" && kind !== "request") throw new Error("Unknown notification sound");
          await notifications.preview(kind, agent);
          result = kind === "done" ? "Played completion sound" : "Played attention sound";
          break;
        }
        case "paneInput": {
          const { data } = parameters;
          if (typeof data !== "string" || data.length > 128 * 1024) throw new Error("Invalid terminal input");
          panes.input(socket, text(parameters.branchId), data, parameters.paste === true);
          break;
        }
        case "paneMouse": {
          const event = parameters.event as Record<string, unknown> | undefined;
          if (!event || typeof event.released !== "boolean") throw new Error("Invalid mouse event");
          panes.mouse(socket, text(parameters.branchId), {
            x: integer(event.x, 1, 512), y: integer(event.y, 1, 200), button: integer(event.button, 0, 255), released: event.released,
          });
          break;
        }
        case "prompt":
          if (typeof parameters.prompt !== "string" || parameters.prompt.length > 24000) {
            throw new Error("Agent prompts may contain up to 24,000 characters");
          }
          result = await engine.startAgent(text(parameters.branchId), text(parameters.agent) as AgentName,
            parameters.prompt, agentEnvironments.get(socket));
          break;
        case "race":
          if (!Array.isArray(parameters.agents) || typeof parameters.prompt !== "string") {
            throw new Error("Invalid race request");
          }
          result = await engine.race(text(parameters.branchId), text(parameters.turnId),
            parameters.agents.map(item => text(item) as AgentName), parameters.prompt, agentEnvironments.get(socket));
          break;
        case "permission":
          if (typeof parameters.allow !== "boolean") throw new Error("Invalid permission decision");
          engine.approve(text(parameters.branchId), text(parameters.id), parameters.allow);
          break;
        case "previewApply":
          result = await engine.previewApply(text(parameters.branchId), parameters.live === true);
          break;
        case "apply":
          result = await engine.apply(text(parameters.branchId), text(parameters.turnId), parameters.live === true);
          break;
        case "export":
          result = await engine.exportBranch(text(parameters.branchId), text(parameters.turnId), text(parameters.name), parameters.live === true);
          break;
        case "fixture": {
          const job = process.env.SPLAY_FIXTURE_JOB;
          if (!job) throw new Error("Fixture support is disabled");
          if (!Number.isInteger(parameters.lines) || !Number.isInteger(parameters.delay)) throw new Error("Invalid fixture");
          await engine.startRun(text(parameters.branchId), process.execPath, [
            job, String(parameters.lines), String(parameters.delay),
          ]);
          break;
        }
        case "shutdown":
          await close({ socket, id: call.id });
          return;
        default:
          throw new Error("Unknown daemon command");
      }
      sendFrame(socket, { id: call.id, result });
    } catch (error) {
      sendFrame(socket, { id: call.id, error: errorMessage(error) });
    }
  }

  try {
    await engine.recover();
    await listen(server, paths.socket);
    await chmod(paths.socket, 0o600);
  } catch (error) {
    await close();
    throw error;
  }
  process.on("SIGHUP", () => {});
  const stop = () => void close().catch(error => {
    process.stderr.write(`splayd: ${errorMessage(error)}\n`);
    process.exitCode = 1;
  });
  process.once("SIGTERM", stop);
  process.once("SIGINT", stop);
  return closed;
}

main().catch(error => {
  process.stderr.write(`splayd: ${errorMessage(error)}\n`);
  process.exitCode = 1;
});
