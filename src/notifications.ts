import { spawn, type ChildProcess } from "node:child_process";
import { access } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { configPath, readConfig, updateConfig } from "./appearance";
import { errorMessage, type AgentName, type AgentNotice, type BranchNotice, type NotificationKind } from "./types";

const sounds = join(__dirname, "..", "assets", "sounds");
const programs = {
  darwin: [["afplay"]],
  linux: [["pw-play"], ["paplay"], ["ffplay", "-nodisp", "-autoexit", "-loglevel", "error"],
    ["mpg123", "-q"], ["mpv", "--no-video", "--no-terminal", "--no-config", "--"]],
} as const;

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export class SoundPlayer {
  private readonly pending = new Map<string, Promise<void>>();
  private tail = Promise.resolve();
  private child?: ChildProcess;
  private stopped = false;

  constructor(private readonly environment = process.env, private readonly platform = process.platform) {}

  get disabled(): boolean { return this.environment.SPLAY_NO_SOUND === "1"; }

  close(): void {
    this.stopped = true;
    this.child?.kill("SIGKILL");
  }

  play(path: string): Promise<void> {
    if (this.disabled) return Promise.reject(new Error("Sound is disabled by SPLAY_NO_SOUND=1"));
    const same = this.pending.get(path);
    if (same) return same;
    const attempt = this.tail.then(() => this.playFile(path));
    this.pending.set(path, attempt);
    this.tail = attempt.catch(() => {}).then(() => { this.pending.delete(path); });
    return attempt;
  }

  private async playFile(path: string): Promise<void> {
    await access(path).catch(() => { throw new Error(`Cannot read notification sound ${path}`); });
    const players = this.platform === "linux" || this.platform === "darwin" ? programs[this.platform] : [];
    let found = false;
    for (const [player, ...args] of players) {
      if (this.stopped) return;
      const played = await new Promise<boolean>(complete => {
        const child = this.child = spawn(player, [...args, path], { stdio: "ignore", env: this.environment });
        const deadline = setTimeout(() => child.kill("SIGKILL"), 6000).unref();
        child.once("spawn", () => { found = true; });
        child.once("error", () => {});
        child.once("close", code => {
          clearTimeout(deadline);
          this.child = undefined;
          complete(code === 0);
        });
      });
      if (played) return;
    }
    if (this.stopped) return;
    throw new Error(found ? "Could not play the notification sound. Check your audio output."
      : "No notification audio player found on PATH");
  }
}

export class Notifications {
  private settings: Record<string, unknown> = {};
  private readonly branches = new Map<string, NotificationKind>();
  private readonly seen = new Set<string>();
  private lastError?: string;
  private toggling?: Promise<boolean>;

  constructor(private readonly publish: (state: BranchNotice) => void, private readonly player = new SoundPlayer()) {}

  async load(): Promise<void> {
    try { this.settings = object((await readConfig()).notifications); }
    catch (error) { this.warn(error); }
  }

  get enabled(): boolean { return this.settings.enabled !== false && !this.player.disabled; }

  close(): void { this.player.close(); }

  list(): BranchNotice[] {
    return Array.from(this.branches, ([branchId, kind]) => ({ branchId, kind }));
  }

  toggle(): Promise<boolean> {
    if (this.player.disabled) return Promise.reject(new Error("Sound is disabled by SPLAY_NO_SOUND=1"));
    let updated: Record<string, unknown>;
    return this.toggling ??= updateConfig(config => {
      const settings = object(config.notifications);
      updated = config.notifications = { ...settings, enabled: settings.enabled === false };
    }).then(() => { this.settings = updated; return this.enabled; }).finally(() => { this.toggling = undefined; });
  }

  private agentSettings(agent?: AgentName): Record<string, unknown> {
    return agent ? object(object(this.settings.agents)[agent]) : {};
  }

  preview(kind: NotificationKind, agent?: AgentName): Promise<void> {
    const key = kind === "done" ? "donePath" : "requestPath";
    const configured = this.agentSettings(agent)[key] ?? this.settings[key];
    const path = typeof configured === "string" && configured
      ? configured.startsWith("~/") ? join(homedir(), configured.slice(2)) : resolve(dirname(configPath()), configured)
      : join(sounds, `${kind}.mp3`);
    return this.player.play(path);
  }

  report(branchId: string, notice: AgentNotice, watched = false): void {
    const key = JSON.stringify([notice.agent, notice.sessionId, notice.turnId, notice.kind, notice.requestId]);
    if (this.seen.has(key)) return;
    this.seen.add(key);
    if (this.seen.size > 4096) this.seen.delete(this.seen.values().next().value!);
    const observed = notice.kind === "done" && watched;
    this.set(branchId, observed ? null : notice.kind);
    if (!observed && this.enabled && this.agentSettings(notice.agent).enabled !== false) {
      void this.preview(notice.kind, notice.agent).catch(error => this.warn(error));
    }
  }

  acknowledge(branchId: string, kind?: NotificationKind): void {
    if (!kind || this.branches.get(branchId) === kind) this.set(branchId, null);
  }

  private set(branchId: string, kind: NotificationKind | null): void {
    if ((this.branches.get(branchId) ?? null) === kind) return;
    if (kind) this.branches.set(branchId, kind);
    else this.branches.delete(branchId);
    this.publish({ branchId, kind });
  }

  private warn(error: unknown): void {
    const message = errorMessage(error);
    if (message !== this.lastError) process.stderr.write(`splayd: notifications: ${message}\n`);
    this.lastError = message;
  }
}
