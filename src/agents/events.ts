import type { AgentEvent, AgentName } from "../types";

export type Json = Record<string, unknown>;

export function object(value: unknown): Json {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? value as Json : {};
}

export function string(value: unknown): string {
  return typeof value === "string" ? value : "";
}

export function array(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function content(value: unknown): string {
  if (typeof value === "string") return value;
  return array(value).map(part => string(object(part).text)).filter(Boolean).join("\n");
}

function errorText(value: unknown): string {
  return string(value) || string(object(value).message) || string(object(value).error);
}

function phase(value: string): "running" | "done" | "error" {
  return /error|fail/i.test(value) ? "error" : /completed|done|success/i.test(value) ? "done" : "running";
}

export class PrintEvents {
  private readonly stdoutLengths = new Map<string, number>();
  private claudeText = false;
  private agyText = false;

  constructor(private readonly agent: AgentName) {}

  read(message: Json): AgentEvent[] {
    if (this.agent === "codex") return this.codex(message);
    if (this.agent === "claude") return this.claude(message);
    return this.agy(message);
  }

  private codex(event: Json): AgentEvent[] {
    switch (event.type) {
      case "thread.started":
        return [{ type: "session", id: string(event.thread_id) }];
      case "turn.started":
        return [{ type: "started" }];
      case "turn.completed":
        return [{ type: "finished", ok: true }];
      case "turn.failed":
        return [{ type: "finished", ok: false, error: errorText(event.error) }];
      case "error":
        return [{ type: "diagnostic", text: errorText(event.message || event.error) }];
    }
    if (typeof event.type !== "string" || !event.type.startsWith("item.")) return [];
    const item = object(event.item);
    const id = string(item.id);
    const status = phase(string(item.status) || event.type);
    const end = event.type === "item.completed";
    switch (item.type) {
      case "agent_message":
        return end ? [{ type: "answer", text: string(item.text) + "\n" }] : [];
      case "reasoning":
        return end ? [{ type: "reasoning", text: string(item.text) }] : [];
      case "file_change":
        return array(item.changes).map(object).map(change => ({
          type: "edit", path: string(change.path), action: string(change.kind) || status,
        }));
      case "command_execution": {
        const output = string(item.aggregated_output);
        const previous = this.stdoutLengths.get(id) ?? 0;
        if (end) this.stdoutLengths.delete(id);
        else if (output) this.stdoutLengths.set(id, output.length);
        return [{
          type: "tool", id, label: string(item.command) || "command", status,
          output: output.length >= previous ? output.slice(previous) : output,
        }];
      }
      case "mcp_tool_call":
        return [{ type: "tool", id, label: [item.server, item.tool].filter(Boolean).join("/"), status,
          output: content(object(item.result).content) || errorText(item.error) }];
      case "web_search":
        return [{ type: "tool", id, label: `Search ${string(item.query)}`, status }];
      case "error":
        return [{ type: "diagnostic", text: errorText(item.message) }];
      default:
        return [];
    }
  }

  private claude(event: Json): AgentEvent[] {
    if (event.type === "system" && event.subtype === "init") {
      return [{ type: "session", id: string(event.session_id) }];
    }
    if (event.type === "stream_event") {
      const partial = object(event.event);
      if (partial.type === "message_start") return [{ type: "started" }];
      const delta = object(partial.delta);
      if (delta.type === "text_delta" && typeof delta.text === "string") {
        this.claudeText = true;
        return [{ type: "answer", text: delta.text }];
      }
      if (delta.type === "thinking_delta") return [{ type: "reasoning", text: string(delta.thinking) }];
      return [];
    }
    if (event.type === "assistant") {
      const result: AgentEvent[] = [];
      if (event.error) result.push({ type: "diagnostic", text: errorText(event.error) });
      for (const part of array(object(event.message).content).map(object)) {
        if (part.type === "text" && !this.claudeText) {
          result.push({ type: "answer", text: string(part.text) + "\n" });
        } else if (part.type === "tool_use") {
          const label = string(part.name);
          const path = string(object(part.input).file_path);
          result.push({ type: "tool", id: string(part.id), status: "running",
            label: string(object(part.input).command) || [label, path].filter(Boolean).join(" ") });
          if (path && /edit|write/i.test(label)) result.push({ type: "edit", path, action: label });
        }
      }
      this.claudeText = false;
      return result;
    }
    if (event.type === "user") {
      return array(object(event.message).content).map(object).filter(part => part.type === "tool_result")
        .map(part => ({ type: "tool", id: string(part.tool_use_id), status: part.is_error ? "error" : "done",
          label: "Tool result", output: content(part.content) }));
    }
    if (event.type === "result") {
      const ok = event.is_error !== true && event.subtype === "success";
      return [{ type: "finished", ok, answer: ok ? string(event.result) : "",
        error: ok ? undefined : errorText(event.result) || array(event.errors).map(errorText).join("\n") }];
    }
    return [];
  }

  private agy(event: Json): AgentEvent[] {
    if (event.event === "init") {
      return [{ type: "session", id: string(event.conversation_id) || string(object(event.init).conversation_id) }];
    }
    if (event.event === "step_update") {
      const step = object(event.step_update);
      const id = String(step.step_index ?? "");
      const text = string(step.text_delta);
      switch (step.step_type) {
        case "user_input":
          return [{ type: "started" }];
        case "agent_response":
          this.agyText ||= !!text;
          return text ? [{ type: "answer", text }] : [];
        case "reasoning":
        case "thinking":
          return text ? [{ type: "reasoning", text }] : [];
        case "tool": {
          const tool = object(step.tool_info);
          const params = object(tool.parameters);
          const name = string(step.tool_name) || string(tool.name);
          const file = string(params.TargetFile) || string(params.target_file);
          const result: AgentEvent[] = [{
            type: "tool", id, label: string(params.CommandLine) || name,
            status: tool.error ? "error" : phase(string(step.state)),
            output: string(tool.output) || errorText(tool.error),
          }];
          if (file && /write|replace|edit/.test(name)) result.push({ type: "edit", path: file, action: name });
          return result;
        }
      }
    }
    if (event.event === "result") {
      const result = object(event.result);
      const ok = result.status === "SUCCESS";
      return [{ type: "finished", ok, answer: this.agyText ? undefined : string(result.response),
        error: ok ? undefined : errorText(result.error) || string(result.status) }];
    }
    return [];
  }
}

export function acpUpdate(value: unknown): AgentEvent[] {
  const update = object(value);
  const block = object(update.content);
  const text = block.type === "text" ? string(block.text) : "";
  switch (update.sessionUpdate) {
    case "agent_message_chunk":
      return text ? [{ type: "answer", text }] : [];
    case "agent_thought_chunk":
      return text ? [{ type: "reasoning", text }] : [];
    case "tool_call":
    case "tool_call_update": {
      const toolContent = array(update.content).map(object);
      const output = toolContent.map(part => content(object(part.content).text)).filter(Boolean).join("\n");
      const events: AgentEvent[] = [{ type: "tool", id: string(update.toolCallId), label: string(update.title),
        status: phase(string(update.status)), output }];
      for (const part of toolContent) {
        if (part.type === "diff") events.push({ type: "edit", path: string(part.path), action: "edit" });
      }
      return events;
    }
    default:
      return [];
  }
}
