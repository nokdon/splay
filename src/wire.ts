import { createConnection, type Socket } from "node:net";
import { open } from "node:fs/promises";
import { spawn, type ChildProcess } from "node:child_process";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { buildId, upgradeMessage, wireVersion } from "./protocol";
import { prepareRuntime, type Runtime } from "./runtime";
import type { BranchNotice, PaneFrame, PaneInfo, RequestMap } from "./types";

type Method = keyof RequestMap;
export interface Call {
  id: number;
  method: Method;
  params: unknown;
}

const maxMessage = 8 * 1024 * 1024;
const maxQueue = 4 * maxMessage;

export function listenFrames(socket: Socket, receive: (message: unknown) => void): void {
  let fragments: string[] = [];
  let pendingLength = 0;
  socket.setEncoding("utf8").on("data", (chunk: string) => {
    let start = 0;
    try {
      while (start < chunk.length) {
        const newline = chunk.indexOf("\n", start);
        const end = newline < 0 ? chunk.length : newline;
        const part = chunk.slice(start, end);
        pendingLength += part.length;
        if (pendingLength > maxMessage) throw new Error("Message too large");
        if (newline < 0) {
          fragments.push(part);
          break;
        }
        let line = part;
        if (fragments.length) {
          fragments.push(part);
          line = fragments.join("");
          fragments = [];
        }
        pendingLength = 0;
        receive(JSON.parse(line));
        start = newline + 1;
      }
    } catch (error) {
      socket.destroy(error as Error);
    }
  });
}

export function sendFrame(socket: Socket, message: object): void {
  if (socket.destroyed) return;
  const frame = JSON.stringify(message) + "\n";
  if (frame.length > maxMessage || socket.writableLength + Buffer.byteLength(frame) > maxQueue) {
    socket.destroy(new Error("Splay socket buffer limit exceeded"));
    return;
  }
  socket.write(frame);
}

interface Response {
  id?: number;
  revision?: number;
  result?: unknown;
  error?: string;
  paneFrame?: PaneFrame;
  paneInfo?: PaneInfo;
  notification?: BranchNotice;
  notificationSounds?: boolean;
}

export function daemonSocketUnavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException).code;
  return code === "ENOENT" || code === "ECONNREFUSED";
}

export class Client {
  private nextId = 0;
  private readonly pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  onChange?: (revision: number) => void;
  onPaneFrame?: (frame: PaneFrame) => void;
  onPaneInfo?: (info: PaneInfo) => void;
  onNotification?: (notification: BranchNotice) => void;
  onNotificationSounds?: (enabled: boolean) => void;
  onClose?: () => void;

  private constructor(private readonly socket: Socket) {
    listenFrames(socket, message => {
      const { id, revision, result, error, paneFrame, paneInfo, notification, notificationSounds } = message as Response;
      if (revision !== undefined) this.onChange?.(revision);
      if (paneFrame) this.onPaneFrame?.(paneFrame);
      if (paneInfo) this.onPaneInfo?.(paneInfo);
      if (notification) this.onNotification?.(notification);
      if (notificationSounds !== undefined) this.onNotificationSounds?.(notificationSounds);
      if (id === undefined) return;
      const request = this.pending.get(id);
      if (!request) return;
      this.pending.delete(id);
      if (error === undefined) request.resolve(result);
      else request.reject(new Error(error));
    });
    socket.on("error", () => {});
    socket.once("close", () => {
      for (const request of this.pending.values()) request.reject(new Error("Splay daemon disconnected"));
      this.pending.clear();
      this.onClose?.();
    });
  }

  static connect(path: string): Promise<Client> {
    return new Promise((resolve, reject) => {
      const socket = createConnection(path);
      socket.once("error", reject);
      socket.once("connect", () => {
        socket.off("error", reject);
        resolve(new Client(socket));
      });
    });
  }

  call<K extends Method>(method: K, params: RequestMap[K]["params"], timeout?: number): Promise<RequestMap[K]["result"]> {
    if (this.socket.destroyed) return Promise.reject(new Error("Splay daemon disconnected"));
    const id = ++this.nextId;
    return new Promise((resolve, reject) => {
      const timer = timeout === undefined ? undefined : setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Splay daemon did not reply to ${method}`));
      }, timeout).unref();
      this.pending.set(id, {
        resolve: value => { clearTimeout(timer); resolve(value as RequestMap[K]["result"]); },
        reject: error => { clearTimeout(timer); reject(error); },
      });
      sendFrame(this.socket, { id, method, params });
    });
  }

  close(): void {
    this.socket.end();
  }
}

async function connectCompatible(socket: string): Promise<Client> {
  const client = await Client.connect(socket);
  try {
    const build = buildId();
    const daemon = await client.call("hello", { version: wireVersion, build }, 2500);
    if (daemon?.version !== wireVersion || daemon.build !== build) throw new Error(upgradeMessage);
    return client;
  } catch (error) {
    client.close();
    if ((error as Error).message === "Unknown daemon command") throw new Error(upgradeMessage);
    throw error;
  }
}

async function launch(paths: Runtime): Promise<ChildProcess> {
  const log = await open(join(paths.state, "daemon.log"), "a", 0o600);
  try {
    const child = spawn(process.execPath, [join(__dirname, "splayd.js"), "--wait-for-lock"], {
      detached: true,
      stdio: ["ignore", log.fd, log.fd],
      env: { ...process.env, SPLAY_STATE_DIR: paths.state, SPLAY_SOCKET: paths.socket },
    });
    await new Promise<void>((resolve, reject) => {
      child.once("spawn", resolve);
      child.once("error", reject);
    });
    child.unref();
    return child;
  } finally {
    await log.close();
  }
}

export async function connectOrStart(): Promise<Client> {
  const paths = await prepareRuntime();
  try {
    return await connectCompatible(paths.socket);
  } catch (error) {
    if (!daemonSocketUnavailable(error)) throw error;
  }
  const child = await launch(paths);
  const log = join(paths.state, "daemon.log");
  const deadline = performance.now() + 7000;
  while (performance.now() < deadline) {
    try {
      return await connectCompatible(paths.socket);
    } catch (error) {
      if (!daemonSocketUnavailable(error)) throw error;
      const { exitCode, signalCode } = child;
      if (signalCode || (exitCode !== null && exitCode !== 0)) {
        const status = signalCode ?? `exit status ${exitCode}`;
        throw new Error(`Splay daemon exited during startup (${status}). See ${log}`);
      }
      await delay(12);
    }
  }
  throw new Error(`Splay daemon startup timed out. See ${log}`);
}
