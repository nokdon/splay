import { randomUUID } from "node:crypto";
import { access, stat } from "node:fs/promises";
import { constants } from "node:fs";
import type { Socket } from "node:net";
import { agentHome, agentNames, codexTrustArgs, resolveAgents } from "./agents/config";
import { checkClaudeResume, sessionFile, uuid } from "./agents/native-fork";
import { claudeNotificationSettings } from "./agents/notification-hook";
import type { Engine } from "./engine";
import type { Notifications } from "./notifications";
import { Pane, type PaneScreen } from "./pane";
import { NativeTurnWatch, PaneHistory } from "./pane-history";
import { errorMessage, type AgentEnvironment, type Branch, type PaneFrame, type PaneInfo, type PaneMouse,
  type PanePresentation, type PaneStart, type Workspace } from "./types";
import { sendFrame } from "./wire";

interface Subscription extends PanePresentation {
  branchId: string;
  watching?: boolean;
  full: boolean;
  screen?: PaneScreen;
  waitingForDrain?: boolean;
}

export class Panes {
  private readonly panes = new Map<string, Pane>();
  private readonly starting = new Map<string, Promise<PaneInfo>>();
  private readonly subscriptions = new Map<Socket, Subscription>();
  private readonly timers = new Map<string, { timer: NodeJS.Timeout; due: number }>();
  private readonly lastPaint = new Map<string, number>();
  private readonly transcripts = new NativeTurnWatch();
  private closing = false;

  constructor(private readonly engine: Engine, private readonly status: (info: PaneInfo) => void,
    private readonly notifications: Notifications, private readonly socketPath: string) {}

  list(): PaneInfo[] {
    return [...this.panes.values()].map(pane => pane.info);
  }

  flushHistory(id: string): Promise<boolean> {
    return this.transcripts.flush(id);
  }

  open(request: PaneStart, client: AgentEnvironment, replace = false): Promise<PaneInfo> {
    if (this.closing) return Promise.reject(new Error("Splay is shutting down"));
    const { branchId } = request;
    const pending = this.starting.get(branchId);
    if (pending) return pending;
    const existing = this.panes.get(branchId);
    if (existing && existing.info.activity !== "exited" && (!replace || (!request.fresh && request.program === existing.info.program))) {
      return Promise.resolve(existing.info);
    }
    const starting = this.start(request, client, existing).finally(() => this.starting.delete(branchId));
    this.starting.set(branchId, starting);
    return starting;
  }

  private async prepare(request: PaneStart, client: AgentEnvironment, branch: Branch, workspace: Workspace) {
    const preferred = request.program ?? branch.program ?? "codex";
    const { binaries, path } = await resolveAgents(client, preferred === "shell" ? [] : [preferred]);
    const program = preferred !== "shell" && !binaries[preferred] && !request.program && !branch.program
      ? "shell" : preferred;
    let shell = client.shell || process.env.SHELL || "/bin/sh";
    if (program === "shell") {
      try { await access(shell, constants.X_OK); }
      catch { shell = "/bin/sh"; }
    }
    const executable = program === "shell" ? shell : binaries[program];
    if (!executable) throw new Error(`${program} was not found on the attaching shell's PATH`);
    await access(executable, constants.X_OK);
    const cwd = branch.path!;
    const environment: NodeJS.ProcessEnv = {
      ...process.env, PATH: path, SHELL: shell, TERM: "xterm-256color", COLORTERM: "truecolor",
      FORCE_COLOR: "3",
    };
    if (client.locale) {
      for (const key of ["LANG", "LC_ALL", "LC_CTYPE"] as const) {
        delete environment[key];
        if (client.locale[key]) environment[key] = client.locale[key];
      }
    }
    if (!/utf-?8/i.test(environment.LC_ALL || environment.LC_CTYPE || environment.LANG || "")) {
      delete environment.LC_ALL;
      environment.LC_CTYPE = process.platform === "darwin" ? "en_US.UTF-8" : "C.UTF-8";
    }
    environment.CODEX_HOME = agentHome("codex", client);
    environment.CLAUDE_CONFIG_DIR = agentHome("claude", client);
    environment.ANTIGRAVITY_CLI_HOME = agentHome("agy", client);
    for (const key of ["TMUX", "TMUX_PANE", "STY", "LINES", "COLUMNS", "TERM_PROGRAM", "GIT_INDEX_FILE",
      "GIT_DIR", "GIT_WORK_TREE", "GIT_COMMON_DIR", "GIT_PREFIX", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES",
      "NO_COLOR", "NODE_DISABLE_COLORS", "CLICOLOR", "CLICOLOR_FORCE"]) {
      delete environment[key];
    }
    const args: string[] = [];
    if (program === "codex") {
      args.push("-s", "workspace-write", ...await codexTrustArgs(workspace.root, workspace.pool, cwd, environment.CODEX_HOME));
      args.push("-c", 'tui.notifications=["approval-requested","plan-mode-prompt","async-question"]',
        "-c", 'tui.notification_method="osc9"', "-c", 'tui.notification_condition="always"');
    }
    if (program === "agy") args.push("--settings", '{"notifications":true}');
    const noticeToken = program === "claude" ? randomUUID() : undefined;
    if (noticeToken) args.push("--settings", claudeNotificationSettings(this.socketPath, request.branchId, noticeToken));
    if (branch.fromBranchId) {
      // These stores can contain facts learned on the source after the fork point.
      if (program === "codex") args.push("-c", "features.memories=false");
      if (program === "claude") environment.CLAUDE_CODE_DISABLE_AUTO_MEMORY = "1";
    }
    const session = branch.session?.agent === program && !request.fresh ? branch.session : undefined;
    let resumeOffset: number | undefined;
    if (session) {
      if (branch.sessionUncertain) throw new Error("Splay lost track of the current native session. Start a new session explicitly from the command palette.");
      if (session.cwd !== cwd || agentHome(session.agent, client) !== session.home) {
        throw new Error(`Open Splay with the ${program} profile and worktree that own this conversation`);
      }
      if (!uuid(session.id) || request.prompt) throw new Error("Invalid request to resume the saved native session");
      const file = await sessionFile(session).catch(() => {
        throw new Error(`The saved ${program} session is unavailable. Use the command palette to start a new session explicitly.`);
      });
      resumeOffset = file.endsWith(".jsonl") ? (await stat(file)).size : 0;
      if (program === "codex") args.push("resume", session.id);
      if (program === "claude") {
        await checkClaudeResume(executable, environment, cwd);
        args.push("--resume", session.id);
      }
      if (program === "agy") args.push("--conversation", session.id);
    }
    const contextFile = program === "claude" && !request.fresh ? session?.contextFile ?? branch.contextFile : undefined;
    if (contextFile) {
      await access(contextFile, constants.R_OK).catch(() => { throw new Error("The recorded Claude context file is unavailable"); });
      args.push("--append-system-prompt-file", contextFile);
    }
    const expectedId = program === "claude" && !session ? randomUUID() : undefined;
    if (expectedId) args.push("--session-id", expectedId);
    const initial = request.prompt;
    if (program === "shell") args.push("-i");
    else if (initial) {
      if (program === "agy") args.push(`--prompt-interactive=${initial}`);
      else args.push("--", initial);
    }
    return { program, args, environment, cwd, executable, session, resumeOffset, expectedId, initial, contextFile, noticeToken };
  }

  private async start(request: PaneStart, client: AgentEnvironment, existing?: Pane): Promise<PaneInfo> {
    const { branchId } = request;
    let prepared: Awaited<ReturnType<Panes["prepare"]>> | undefined;
    if (existing?.info.program === "shell" && existing.info.activity !== "exited") {
      // Check the saved profile and agent binary while the shell is still usable.
      const branch = this.engine.store.branch(branchId);
      const workspace = branch && this.engine.store.workspace(branch.workspaceId);
      if (!branch?.path || !workspace) throw new Error("This branch has no worktree");
      prepared = await this.prepare(request, client, branch, workspace);
    }
    await existing?.stop();
    if (this.closing) throw new Error("Splay is shutting down");
    return this.engine.startPane(branchId, async (branch, workspace) => {
      const { program, args, environment, cwd, executable, session, resumeOffset, expectedId, initial, contextFile, noticeToken } =
        prepared ?? await this.prepare(request, client, branch, workspace);
      const size = this.controller(branchId) ?? request;
      const recoverHistory = !session && !request.fresh && !initial && branch.program === program && branch.tipId === branch.forkTurnId;
      const history = program === "shell" ? undefined : new PaneHistory(program,
        active => this.engine.paneTurnActivity(branchId, active),
        capture => {
          void this.engine.recordDialogue(branchId, capture).catch(error => {
            process.stderr.write(`splayd: save turn: ${error.message}\n`);
          });
        }, () => this.transcripts.flush(branchId), initial, recoverHistory,
        prompt => { void this.engine.nameFromPrompt(branchId, prompt).catch(() => {}); }, notice => {
          const current = this.panes.get(branchId);
          if (!this.closing && current === pane && current.info.activity !== "exited" && !current.stopRequested) {
            this.notifications.report(branchId, notice, current.atBottom && this.isWatched(branchId));
          }
        }, () => this.notifications.acknowledge(branchId, "request"));
      if (request.prompt) void this.engine.nameFromPrompt(branchId, request.prompt).catch(() => {});
      const pane = new Pane(branchId, program, { cols: size.cols, rows: size.rows, colors: size.colors, cwd, environment, args, executable, noticeToken },
        () => this.schedule(branchId), () => this.publishInfo(branchId), async () => {
          await this.transcripts.flush(branchId);
          this.transcripts.remove(branchId);
          history?.close();
          this.notifications.acknowledge(branchId, "request");
          this.engine.endPane(branchId);
          if (!this.closing) void this.engine.capture(branchId, false).catch(() => {});
        }, history);
      if (program === "shell" && existing?.info.program !== "shell" && existing?.info.exitCode) {
        pane.info.previousExitCode = existing.info.exitCode;
      }
      if (session) pane.info.resumed = true;
      if (history && program !== "shell") this.transcripts.track({
        id: branchId, program, cwd, codexHome: environment.CODEX_HOME,
        claudeHome: environment.CLAUDE_CONFIG_DIR, agyHome: environment.ANTIGRAVITY_CLI_HOME,
        session, resumeOffset, expectedId, contextFile, openedAt: history.since, recover: recoverHistory,
      }, events => history.native(events));
      if (existing) this.forget(branchId, existing);
      this.panes.set(branchId, pane);
      for (const subscription of this.subscriptions.values()) {
        if (subscription.branchId === branchId) subscription.full = true;
      }
      pane.setFocus(this.isWatched(branchId));
      this.publishInfo(branchId);
      this.schedule(branchId);
      if (program !== "shell") void this.returnToShell(pane, request, client);
      return { program, pane: pane.info, session, contextFile };
    });
  }

  private async returnToShell(pane: Pane, size: PanePresentation, client: AgentEnvironment): Promise<void> {
    const { branchId } = pane.info;
    await pane.exited;
    await this.starting.get(branchId)?.catch(() => {});
    if (this.closing || pane.stopRequested || this.panes.get(branchId) !== pane) return;
    try { await this.open({ cols: size.cols, rows: size.rows, colors: size.colors, branchId, program: "shell" }, client); }
    catch (error) {
      if (this.closing || this.panes.get(branchId) !== pane) return;
      pane.info.exitError = `Could not return to a shell. ${errorMessage(error)}`;
      this.publishInfo(branchId);
    }
  }

  private publishInfo(id: string): void {
    const pane = this.panes.get(id);
    if (pane) this.status(pane.info);
  }

  private controller(id: string): Subscription | undefined {
    let controlling: Subscription | undefined;
    for (const subscription of this.subscriptions.values()) {
      if (subscription.branchId === id) controlling = subscription;
    }
    return controlling;
  }

  private isWatched(id: string): boolean {
    for (const subscription of this.subscriptions.values()) {
      if (subscription.branchId === id && subscription.watching !== false) return true;
    }
    return false;
  }

  focus(socket: Socket, request: ({ branchId: string; watching?: boolean } & PanePresentation) | null): void {
    const old = this.subscriptions.get(socket);
    this.subscriptions.delete(socket);
    const same = old && request?.branchId === old.branchId;
    if (old && !same) {
      const pane = this.panes.get(old.branchId);
      const next = this.controller(old.branchId);
      pane?.setFocus(this.isWatched(old.branchId));
      if (next) pane?.resize(next);
    }
    if (!request) return;
    this.subscriptions.set(socket, same ? { ...old, ...request } : { ...request, full: true });
    const pane = this.panes.get(request.branchId);
    if (pane) {
      pane.resize(request);
      pane.setFocus(this.isWatched(request.branchId));
      if (request.watching && pane.atBottom && (!same || !old.watching)) this.notifications.acknowledge(request.branchId, "done");
      this.schedule(request.branchId, !same || old.cols !== request.cols || old.rows !== request.rows);
    }
  }

  private schedule(id: string, immediately = false): void {
    if (!this.controller(id)) return;
    const now = performance.now();
    const remaining = immediately ? 0 : 1000 / 60 - (now - (this.lastPaint.get(id) ?? 0));
    const syncDelay = this.panes.get(id)?.syncDelay() ?? 0;
    const wait = Math.ceil(Math.max(remaining, syncDelay));
    const due = now + wait;
    const pending = this.timers.get(id);
    if (pending) {
      if (pending.due <= due && !immediately) return;
      clearTimeout(pending.timer);
      this.timers.delete(id);
    }
    if (!wait) {
      this.paint(id);
      return;
    }
    // A provider can finish a synchronized redraw before the watchdog fires.
    // Recheck the frame on wakeup and let completed redraws move the timer earlier.
    const timer = setTimeout(() => {
      this.timers.delete(id);
      this.schedule(id, immediately);
    }, wait).unref();
    this.timers.set(id, { timer, due });
  }

  private paint(id: string): void {
    const pane = this.panes.get(id);
    if (!pane || !this.controller(id)) return;
    const now = performance.now();
    let latest: PaneScreen | undefined;
    for (const [socket, subscription] of this.subscriptions) {
      if (subscription.branchId !== id || socket.destroyed) continue;
      if (socket.writableNeedDrain) {
        if (!subscription.waitingForDrain) {
          subscription.waitingForDrain = true;
          socket.once("drain", () => {
            subscription.waitingForDrain = false;
            this.schedule(id);
          });
        }
        continue;
      }
      latest ??= pane.screen();
      const last = subscription.screen;
      const { cols, rows, cursor, mouseMotion } = latest;
      const full = subscription.full || !last || cols !== last.cols || rows !== last.rows;
      const lines: PaneFrame["lines"] = [];
      latest.lines.forEach((line, y) => {
        if (full || line !== last?.lines[y]) lines.push([y, line.runs]);
      });
      if (full || lines.length || mouseMotion !== last?.mouseMotion || cursor?.x !== last?.cursor?.x ||
          cursor?.y !== last?.cursor?.y || cursor?.shape !== last?.cursor?.shape) {
        const paneFrame: PaneFrame = { branchId: id, cols, rows, lines, cursor, mouseMotion, full: full ? true : undefined };
        sendFrame(socket, { paneFrame });
        this.lastPaint.set(id, now);
      }
      subscription.screen = latest;
      subscription.full = false;
    }
  }

  input(socket: Socket, id: string, data: string, paste: boolean): void {
    if (this.subscriptions.get(socket)?.branchId !== id) return;
    if (!paste && (data === "\r" || data === "\x1b" || data === "\x03")) this.notifications.acknowledge(id);
    this.panes.get(id)?.input(data, paste);
  }

  attention(id: string, token: string, sessionId: string): void {
    if (uuid(sessionId)) this.panes.get(id)?.relayAttention(token, sessionId);
  }

  mouse(socket: Socket, id: string, event: PaneMouse): void {
    if (this.subscriptions.get(socket)?.branchId === id) this.panes.get(id)?.mouse(event);
  }

  async remove(id: string): Promise<void> {
    await this.starting.get(id)?.catch(() => {});
    const pane = this.panes.get(id);
    if (pane) await this.discard(id, pane);
    this.notifications.acknowledge(id);
  }

  private async discard(id: string, pane: Pane): Promise<void> {
    await pane.stop();
    this.forget(id, pane);
  }

  private forget(id: string, pane: Pane): void {
    if (this.panes.get(id) !== pane) return;
    clearTimeout(this.timers.get(id)?.timer);
    this.timers.delete(id);
    this.lastPaint.delete(id);
    this.panes.delete(id);
    pane.dispose();
  }

  async close(): Promise<void> {
    this.closing = true;
    await Promise.allSettled(this.starting.values());
    await Promise.all([...this.panes.keys()].map(id => this.remove(id)));
    await this.transcripts.close();
  }
}

export function readPaneStart(parameters: Record<string, unknown>, size: PanePresentation, branchId: string): PaneStart {
  const { prompt, program } = parameters;
  if (program !== undefined && program !== "shell" && !agentNames.some(name => name === program)) {
    throw new Error("Unknown pane program");
  }
  if (prompt !== undefined && (typeof prompt !== "string" || prompt.length > 24000 || prompt.includes("\0") || program === "shell")) {
    throw new Error("Invalid initial prompt");
  }
  return { ...size, branchId, prompt, program: program as PaneStart["program"], fresh: parameters.fresh === true };
}
