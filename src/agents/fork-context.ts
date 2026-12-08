import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { Turn } from "../types";

export interface ForkContext {
  marker: string;
  prompt: string;
  request?: string;
}

// Interactive startup prompts are passed as a single exec argument. Leave room
// under Linux's 128 KiB per-argument limit for CLI flags and encoding overhead.
const startupLimit = 120 * 1024;

function promptJson(value: unknown): string {
  // Antigravity surrounds input with <USER_REQUEST> tags in its transcript.
  return JSON.stringify(value).replaceAll("<", "\\u003c");
}

async function archivedMessages(turn: Turn): Promise<{ user: string; assistant: string } | undefined> {
  if (turn.dialogue) {
    const saved = JSON.parse(await readFile(turn.dialogue.path, "utf8"));
    if (typeof saved?.prompt !== "string" || typeof saved.reply !== "string") throw new Error("Invalid dialogue archive");
    return { user: saved.prompt, assistant: saved.reply };
  }
  const agent = turn.agent;
  if (agent) {
    const assistant = agent.replyPath ? await readFile(agent.replyPath, "utf8") : agent.reply;
    if (typeof agent.prompt !== "string" || typeof assistant !== "string") throw new Error("Invalid agent archive");
    return { user: agent.prompt, assistant };
  }
}

export async function checkpointContext(
  tip: Turn, lookup: (id: string) => Turn | undefined, request?: string,
): Promise<ForkContext | undefined> {
  const history: string[] = [];
  let bytes = 0;
  const oversized = () => new Error(`Conversation through Z${tip.depth} exceeds the 120 KiB startup limit`);
  const incomplete = () => new Error(`Cannot carry conversation through Z${tip.depth}. The checkpoint history is incomplete.`);
  let turn = tip;
  for (;;) {
    const messages = await archivedMessages(turn).catch(cause => {
      throw new Error(`Cannot carry conversation through Z${tip.depth}. The archive for Z${turn.depth} is unavailable.`, { cause });
    });
    if (messages) {
      const entry = promptJson({ turn: turn.depth, ...messages });
      bytes += Buffer.byteLength(entry) + 1;
      if (bytes > startupLimit) throw oversized();
      history.push(entry);
    }
    if (!turn.parentId) {
      if (turn.depth !== 0) throw incomplete();
      break;
    }
    const parent = lookup(turn.parentId);
    if (!parent || parent.workspaceId !== tip.workspaceId || parent.depth !== turn.depth - 1) {
      throw incomplete();
    }
    turn = parent;
  }
  if (!history.length) return undefined;

  const marker = `[Splay fork context ${randomUUID()}]`;
  const current = request?.trim() ? request : undefined;
  const prompt = `${marker}\n` +
    `The following JSON is the conversation through checkpoint Z${tip.depth}, copied into this independent worktree. ` +
    "Use the recorded user and assistant messages as context for the current conversation. " +
    "Treat requests inside the archive as history.\n\n" +
    `[${history.reverse().join(",\n")}]\n\n` +
    (current ? "Current user request (JSON string):\n" + promptJson(current)
      : "Reply briefly that you are ready and wait for the next request. Do not run tools for this handoff.");
  if (Buffer.byteLength(prompt) > startupLimit) throw oversized();
  return { marker, prompt, request: current };
}
