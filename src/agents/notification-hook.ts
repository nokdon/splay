import { createConnection } from "node:net";
import { join } from "node:path";

export function claudeNotificationSettings(socket: string, branchId: string, token: string): string {
  const command = [process.execPath, join(__dirname, "notification-hook.js"), socket, branchId, token]
    .map(value => "'" + value.replaceAll("'", "'\\''") + "'").join(" ");
  return JSON.stringify({ hooks: { Notification: [{ matcher: "permission_prompt|elicitation_dialog|elicitation_url_dialog",
    hooks: [{ type: "command", command, async: true, timeout: 2 }] }] } });
}

async function relay(): Promise<void> {
  const [socket, branchId, token] = process.argv.slice(2);
  if (!socket || !branchId || !token) return;
  let input = "";
  process.stdin.setEncoding("utf8");
  for await (const chunk of process.stdin) {
    input += chunk;
    if (input.length > 65536) return;
  }
  const event = JSON.parse(input);
  if (event?.hook_event_name !== "Notification" ||
      !["permission_prompt", "elicitation_dialog", "elicitation_url_dialog"].includes(event.notification_type) ||
      typeof event.session_id !== "string") return;
  const client = createConnection(socket);
  client.on("error", () => {});
  client.setTimeout(1000, () => client.destroy());
  client.on("connect", () => client.end(JSON.stringify({ id: 1, method: "paneAttention",
    params: { branchId, token, sessionId: event.session_id } }) + "\n"));
  client.resume();
}

if (require.main === module) void relay().catch(() => {});
