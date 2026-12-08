import { lstat, mkdir, realpath } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

export interface Runtime {
  state: string;
  socket: string;
}

export function runtime(): Runtime {
  const state = resolve(process.env.SPLAY_STATE_DIR ||
    join(process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"), "splay"));
  const defaultSocketDir = !process.env.SPLAY_STATE_DIR && process.env.XDG_RUNTIME_DIR
    ? join(process.env.XDG_RUNTIME_DIR, "splay")
    : state;
  return { state, socket: resolve(process.env.SPLAY_SOCKET || join(defaultSocketDir, "splay.sock")) };
}

async function privateDirectory(path: string): Promise<void> {
  await mkdir(path, { recursive: true, mode: 0o700 });
  const info = await lstat(path);
  if (!info.isDirectory() || info.uid !== process.getuid?.() || (info.mode & 0o077)) {
    throw new Error(`Splay needs a private directory owned by the current user at ${path}`);
  }
}

export async function prepareRuntime(paths: Runtime): Promise<Runtime> {
  await privateDirectory(paths.state);
  await privateDirectory(dirname(paths.socket));
  const socket = join(await realpath(dirname(paths.socket)), paths.socket.split("/").at(-1)!);
  if (Buffer.byteLength(socket) >= 108) {
    throw new Error("Unix socket path is too long. Set SPLAY_SOCKET to a shorter private path.");
  }
  return { state: await realpath(paths.state), socket };
}
