import type { AgentName, DialogueStatus, NativeSession } from "./types";

export type NativeEvent =
  | { kind: "prompt"; key: string; text: string; at: number; turnId?: string; session?: NativeSession }
  | { kind: "reply"; text: string; turnId?: string }
  | { kind: "gap" }
  | { kind: "end"; text?: string; at?: number; timePrecision?: number; turnId?: string; boundaryId?: string;
      session?: NativeSession; transcriptDigest?: string; status?: DialogueStatus; completedResponse?: boolean };

type Fields = Record<string, unknown>;

function fields(value: unknown): Fields {
  return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Fields : {};
}

function text(value: unknown): string {
  return typeof value === "string" ? value : "";
}

function content(value: unknown): string {
  if (typeof value === "string") return value;
  if (!Array.isArray(value)) return "";
  return value.map(value => {
    const block = fields(value);
    if (["text", "Text", "input_text", "output_text"].includes(text(block.type))) return text(block.text);
    if (["image", "input_image", "local_image"].includes(text(block.type))) return "[Image]";
    return "";
  }).filter(Boolean).join("\n");
}

function timestamp(value: unknown): number {
  if (typeof value === "number") return value < 1e11 ? value * 1000 : value;
  return Date.parse(text(value)) || 0;
}

export function agyStep(value: unknown): number | undefined {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

export const agyTruncation = /\n<truncated \d+ bytes>\n/u;

function prompt(key: string, value: string, at: number, turnId?: string): NativeEvent[] {
  return value.trim() ? [{ kind: "prompt", key, text: value.trim(), at, turnId }] : [];
}

function reply(value: string, turnId?: string): NativeEvent[] {
  return value.trim() ? [{ kind: "reply", text: value, turnId }] : [];
}

export function codexResponseItem(value: unknown): string {
  const row = fields(value);
  const item = fields(row.payload);
  return row.type === "response_item" && item.type === "message" && item.role === "assistant" ? content(item.content) : "";
}

/** Decode the authored messages and boundaries, leaving tools and injected context to the live CLI. */
export function nativeEvents(agent: AgentName, value: unknown, cursor: number, cwd: string): NativeEvent[] {
  const row = fields(value);
  if (agent === "codex") {
    if (row.type !== "event_msg") return [];
    const payload = fields(row.payload);
    const item = fields(payload.item);
    const turnId = text(payload.turn_id);
    const key = text(item.id) || text(payload.id) || String(row.ordinal ?? cursor);
    if (payload.type === "item_completed" && item.type === "UserMessage") {
      return prompt(key, content(item.content), timestamp(row.timestamp), turnId || undefined);
    }
    if (payload.type === "user_message") return prompt(key, text(payload.message), timestamp(row.timestamp), turnId || undefined);
    if (payload.type === "item_completed" && item.type === "AgentMessage") return reply(content(item.content), turnId || undefined);
    if (payload.type === "agent_message") return reply(text(payload.message), turnId || undefined);
    if (["task_complete", "turn_completed", "task_aborted", "turn_aborted", "turn_failed"].includes(text(payload.type))) {
      const status = payload.type === "task_complete" || payload.type === "turn_completed" ? "complete"
        : payload.type === "turn_failed" ? "failed" : "interrupted";
      return [{ kind: "end", text: text(payload.last_agent_message), at: timestamp(row.timestamp), turnId: turnId || undefined,
        boundaryId: status === "complete" ? turnId || undefined : undefined, status,
        completedResponse: status === "complete" && !payload.error && (!payload.status || payload.status === "completed") }];
    }
    return [];
  }
  if (agent === "claude") {
    if (row.isSidechain || row.isMeta || (row.cwd && row.cwd !== cwd)) return [];
    const message = fields(row.message);
    const value = content(message.content);
    if (row.type === "user" && message.role === "user") {
      if (/^\s*<(?:local-command-|command-(?:name|message|args)|system-reminder)\b[^>]*>/.test(value)) return [];
      return prompt(text(row.uuid) || String(cursor), value, timestamp(row.timestamp));
    }
    if (row.type === "assistant" && message.role === "assistant") {
      const stop = ["end_turn", "stop_sequence", "max_tokens", "refusal"].includes(text(message.stop_reason));
      const events = reply(value);
      if (stop) {
        const successful = !row.isApiErrorMessage && !row.error;
        const final = message.stop_reason === "end_turn" || message.stop_reason === "stop_sequence";
        events.push({ kind: "end", at: timestamp(row.timestamp), boundaryId: successful && final ? text(row.uuid) || undefined : undefined,
          status: !successful ? "failed" : message.stop_reason === "max_tokens" ? "truncated" : "complete",
          completedResponse: successful && final && !!value.trim() });
      }
      return events;
    }
    if (row.type === "result" || (row.type === "system" && row.subtype === "turn_duration")) {
      return [{ kind: "end" }];
    }
    return [];
  }

  if (row.type === "USER_INPUT") {
    const raw = text(row.content);
    const request = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/.exec(raw);
    return prompt(String(row.step_index ?? cursor), request?.[1] ?? raw, timestamp(row.created_at));
  }
  if (row.type === "PLANNER_RESPONSE" && (!row.status || row.status === "DONE")) {
    const value = text(row.content);
    const hasTools = Array.isArray(row.tool_calls) && row.tool_calls.length > 0;
    const events = reply(value);
    if (value.trim() && !hasTools) {
      const step = agyStep(row.step_index);
      const timePrecision = typeof row.created_at === "string" && /:\d\dZ$/.test(row.created_at) ? 1000 : 1;
      events.push({ kind: "end", at: timestamp(row.created_at), timePrecision, boundaryId: step === undefined ? undefined : String(step),
        status: agyTruncation.test(value) ? "truncated" : "complete", completedResponse: row.status === "DONE" });
    }
    return events;
  }
  if (["FINISH", "TURN_END", "ERROR"].includes(text(row.type))) {
    return [{ kind: "end", status: row.type === "ERROR" ? "failed" : "unverified" }];
  }
  return [];
}
