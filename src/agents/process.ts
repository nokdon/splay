import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { open } from "node:fs/promises";
import { StringDecoder } from "node:string_decoder";
import { setTimeout as delay } from "node:timers/promises";
import type { Readable } from "node:stream";
import { object, type Json } from "./events";

export interface AgentFiles {
  stdout: string;
  stderr: string;
  events: string;
  trace: string;
  display: string;
  reply: string;
}

export interface Exit {
  code: number | null;
  signal: NodeJS.Signals | null;
  diagnostic: string;
}

const lineLimit = 8 * 1024 * 1024;
const diagnosticLimit = 8192;

async function copy(stream: Readable, destination: string, receive: (chunk: Buffer) => Promise<void>): Promise<void> {
  // Subscribe before opening the spool. A short-lived CLI can exit while the
  // open is pending, at which point Node drains any pipe without a reader.
  const reader = stream[Symbol.asyncIterator]();
  const first = reader.next();
  void first.catch(() => {});
  let file: Awaited<ReturnType<typeof open>> | undefined;
  try {
    file = await open(destination, "a", 0o600);
    for (let next = await first; !next.done; next = await reader.next()) {
      const chunk = next.value;
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      await file.appendFile(buffer);
      await receive(buffer);
    }
  } finally {
    await file?.close();
    await reader.return?.();
  }
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export class AgentProcess {
  readonly child: ChildProcessWithoutNullStreams;
  readonly done: Promise<Exit>;
  private readonly diagnostics = new StringDecoder("utf8");
  private diagnostic = "";
  private readonly stdout = new StringDecoder("utf8");
  private pending = "";
  private dropping = false;
  private termination?: Promise<void>;
  private closed = false;

  constructor(
    executable: string,
    args: string[],
    cwd: string,
    path: string,
    files: AgentFiles,
    receive: (message: Json) => Promise<void>,
    signal: AbortSignal,
    cancel?: () => void,
  ) {
    const child = this.child = spawn(executable, args, {
      cwd, env: { ...process.env, PATH: path }, detached: true, stdio: "pipe",
    });
    child.stdin.on("error", () => {});
    const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once("error", reject);
      child.once("close", (code, signalName) => {
        this.closed = true;
        resolve({ code, signal: signalName });
      });
    });
    const onAbort = () => {
      cancel?.();
      void this.stop().catch(() => {});
    };
    signal.addEventListener("abort", onAbort, { once: true });
    if (signal.aborted) onAbort();
    const io = Promise.all([
      copy(child.stdout, files.stdout, chunk => this.lines(this.stdout.write(chunk), receive)).then(async () => {
        await this.lines(this.stdout.end() + "\n", receive);
      }),
      copy(child.stderr, files.stderr, async chunk => {
        this.diagnostic = (this.diagnostic + this.diagnostics.write(chunk)).slice(-diagnosticLimit);
      }),
    ]);
    this.done = Promise.all([exited, io]).then(async ([exit]) => {
      await this.termination;
      return { ...exit, diagnostic: (this.diagnostic + this.diagnostics.end()).trim() };
    }).catch(async error => {
      await this.stop();
      await Promise.allSettled([exited, io]);
      throw error;
    }).finally(() => signal.removeEventListener("abort", onAbort));
  }

  private async lines(chunk: string, receive: (message: Json) => Promise<void>): Promise<void> {
    let start = 0;
    for (let end = chunk.indexOf("\n"); end !== -1; end = chunk.indexOf("\n", start)) {
      const line = chunk.slice(start, end);
      if (!this.dropping && this.pending.length + line.length <= lineLimit) {
        const complete = this.pending + line;
        let value: unknown;
        try {
          value = JSON.parse(complete);
        } catch {
          if (complete.trim()) this.diagnostic = (this.diagnostic + "\n" + complete).slice(-diagnosticLimit);
        }
        if (value) await receive(object(value));
      }
      this.pending = "";
      this.dropping = false;
      start = end + 1;
    }
    if (this.dropping) return;
    if (this.pending.length + chunk.length - start > lineLimit) {
      this.pending = "";
      this.dropping = true;
    } else {
      this.pending += chunk.slice(start);
    }
  }

  write(message: object): void {
    if (!this.child.stdin.destroyed) this.child.stdin.write(JSON.stringify(message) + "\n");
  }

  stop(): Promise<void> {
    if (this.termination) return this.termination;
    this.termination = (async () => {
      const pid = this.child.pid;
      if (!pid || this.closed) return;
      // Give transports such as ACP a chance to deliver their cancellation first.
      await delay(80);
      if (this.closed) return;
      signalGroup(pid, "SIGTERM");
      await delay(300);
      signalGroup(pid, "SIGKILL");
    })();
    return this.termination;
  }
}
