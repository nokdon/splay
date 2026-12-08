import { createHash } from "node:crypto";
import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";

export interface Runtime {
  state: string;
  socket: string;
}

async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error(`Splay needs a private directory owned by the current user at ${path}`);
  }
}

export async function prepareRuntime(): Promise<Runtime> {
  const stateDirectory = resolve(process.env.SPLAY_STATE_DIR ||
    join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "splay"));
  await privateDirectory(stateDirectory);
  const state = await realpath(stateDirectory);
  const socketDirectory = !process.env.SPLAY_STATE_DIR && process.env.XDG_RUNTIME_DIR
    ? join(process.env.XDG_RUNTIME_DIR, "splay")
    : state;
  let socket = resolve(process.env.SPLAY_SOCKET || join(socketDirectory, "splay.sock"));
  if (Buffer.byteLength(socket) < 90) {
    const parent = dirname(socket);
    if (parent !== state) await privateDirectory(parent);
    socket = join(await realpath(parent), basename(socket));
    if (Buffer.byteLength(socket) < 90) return { state, socket };
  }
  if (process.env.SPLAY_SOCKET) {
    throw new Error("Unix socket path is too long. Set SPLAY_SOCKET to a shorter private path.");
  }
  const stateKey = createHash("sha256").update(state).digest("hex").slice(0, 20);
  const shortDirectory = join("/tmp", `splay-${process.getuid?.()}-${stateKey}`);
  await privateDirectory(shortDirectory);
  return { state, socket: join(await realpath(shortDirectory), "splay.sock") };
}
