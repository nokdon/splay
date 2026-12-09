import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { object, string, type Json } from "./events";

export interface LocalRpc {
  request(method: string, params: Json, onMessage?: (message: Json) => void): Promise<Json>;
  notify(method: string): void;
}

export async function withLocalRpc<T>(
  label: string, executable: string, args: string[], cwd: string, env: NodeJS.ProcessEnv,
  use: (rpc: LocalRpc) => Promise<T>, jsonrpc?: "2.0",
): Promise<T> {
  const child = spawn(executable, args, { env, cwd, stdio: ["pipe", "pipe", "ignore"], signal: AbortSignal.timeout(20_000) });
  const done = new Promise<void>(resolve => child.once("close", () => resolve()));
  let failure: Error | undefined;
  child.on("error", error => { failure = error; });
  child.stdin.on("error", error => { failure = error; });
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
  const messages = lines[Symbol.asyncIterator]();
  let requestId = 0;
  const send = (json: Json) => child.stdin.write(JSON.stringify({ jsonrpc, ...json }) + "\n");
  const request: LocalRpc["request"] = async (method, params, onMessage) => {
    const id = ++requestId;
    send({ id, method, params });
    for (let message = await messages.next(); !message.done; message = await messages.next()) {
      const row = object(JSON.parse(message.value));
      if (row.id !== id) { onMessage?.(row); continue; }
      if (row.error) throw new Error(`${label} ${method} failed: ${string(object(row.error).message).slice(0, 360)}`);
      return object(row.result);
    }
    throw new Error(`${label} stopped during ${method}${failure ? ` (${failure.name})` : ""}`);
  };
  try { return await use({ request, notify: method => { send({ method }); } }); }
  finally {
    lines.close();
    child.stdin.end();
    await done;
  }
}
