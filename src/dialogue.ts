import type { StyledLine } from "./types";

export interface DialogueFile {
  prompt: string;
  reply: string;
  rendered?: StyledLine[];
  styleVersion?: number;
}

export function readDialogue(path: string, raw: string): DialogueFile {
  if (!path.endsWith(".turn.json")) return { prompt: "", reply: raw };
  const entry = JSON.parse(raw) as DialogueFile;
  return { prompt: entry.prompt ?? "", reply: entry.reply ?? "", rendered: entry.rendered, styleVersion: entry.styleVersion };
}

export function replyLines(reply: string): { text: string; language?: string }[] {
  const lines: { text: string; language?: string }[] = [];
  let fence: { marker: string; language: string } | undefined;
  for (const text of reply.split("\n")) {
    const start = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)/.exec(text);
    if (!fence && start) {
      fence = { marker: start[1], language: start[2].toLowerCase() };
    } else if (fence && start && start[1][0] === fence.marker[0] && start[1].length >= fence.marker.length && !start[2]) {
      // Preserve a separation between adjacent fenced blocks when yanking.
      lines.push({ text: "", language: "" });
      fence = undefined;
    } else lines.push({ text, language: fence?.language });
  }
  return lines;
}
