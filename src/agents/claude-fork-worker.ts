import { parentPort, workerData } from "node:worker_threads";
import type { NativeBoundary } from "../types";

async function fork({ session, id }: NativeBoundary): Promise<void> {
  const { forkSession, getSessionMessages } = await import("@anthropic-ai/claude-agent-sdk");
  const dir = session.cwd;
  const { sessionId } = await forkSession(session.id, { dir, upToMessageId: id });
  // The SDK assigns new message UUIDs. Checkpoints on the child use the new ID.
  const last = (await getSessionMessages(sessionId, { dir })).at(-1);
  if (last?.type !== "assistant") throw new Error("The fork did not end at a completed assistant message");
  parentPort!.postMessage({ sessionId, lastMessage: last.uuid });
}

void fork(workerData as NativeBoundary).catch(error => parentPort!.postMessage({ error: String(error.message) }));
