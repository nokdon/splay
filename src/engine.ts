import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import * as git from "./git";
import { agyHistoricalLimit } from "./agents/agy-session";
import { agentHome, agentNames, installedAgents, resolveAgents } from "./agents/config";
import { nativeFork, nativeProvider, seedAntigravity, seedCodex, sessionFile } from "./agents/native-fork";
import { NativeRecovery } from "./agents/native-recovery";
import { checkpointContext, quotedContext } from "./agents/recorded-context";
import { runAgent, type AdapterRequest, type AdapterResult } from "./agents/run";
import { carryOver, makeAgentFiles, Transcript } from "./agents/transcript";
import { Store, type JournalEntry } from "./store";
import { WorktreeWatch } from "./worktree-watch";
import type { DialogueCapture } from "./pane-history";
import type { AgentEnvironment, AgentName, AgentNotice, AgentSession, AgentTurn, ApplyPreview, ApplyResult, Approval, Branch, ContextReview, ExportResult, LiveTurn, NativeBoundary, NativeSession, PaneProgram, PatchSource, PrunePreview, PruneResult, RaceEntry, Repository, Snapshot, SnapshotUpdate, Turn, ViewState, Workspace } from "./types";
import { errorMessage } from "./types";

interface Run {
  child: ChildProcess;
  closed: Promise<void>;
  stopping: boolean;
}

interface AgentJob {
  controller: AbortController;
  completion: Promise<void>;
  permissions: Map<string, { request: Approval; settle: (answer: boolean | null) => void }>;
}

interface PaneActivity {
  active: boolean;
}

type NativeFork = { kind: "native"; client: AgentEnvironment };
type ContextFork = { kind: "context"; client: AgentEnvironment; agent: AgentName; approval?: string };

interface Checkpoint {
  tree?: string;
  agent?: { metadata: AgentTurn; logPath: string };
  dialogue?: NonNullable<Turn["dialogue"]> & { id: string };
  activity?: PaneActivity | null;
  codeUnverified?: boolean;
  boundary?: NativeBoundary;
  verifyBoundary?: () => Promise<boolean>;
}

function required<T>(value: T | undefined, what: string): T {
  if (!value) throw new Error(`${what} was not found`);
  return value;
}

async function statDirectory(path: string): Promise<boolean> {
  return (await lstat(path).catch(() => undefined))?.isDirectory() === true && await realpath(path) === path;
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

const promptFillers = new Set("a an and are as at be by can could do for from have how i in is it just me of on or our please should that the this to use we what with would you your".split(" "));

function validName(name: string): boolean {
  return !!name && name.length <= 64 && !/[\x00-\x1f\x7f-\x9f]/.test(name);
}

interface PrunePlan {
  preview: PrunePreview;
  workspace: Workspace;
  worktrees: { branch: Branch; oid: string }[];
  orphaned: NonNullable<JournalEntry["pruned"]>;
}

export class Engine {
  readonly store: Store;
  private readonly scratch: string;
  private readonly patches: string;
  private readonly logs: string;
  private readonly pendingPatches = new Map<string, Promise<void>>();
  private readonly runs = new Map<string, Run>();
  private readonly agentRuns = new Map<string, AgentJob>();
  private readonly sessionLocks = new Set<string>();
  private readonly interactive = new Set<string>();
  private readonly paneActivity = new Map<string, PaneActivity>();
  private readonly deferredCaptures = new Set<string>();
  private readonly removing = new Set<string>();
  private readonly closingSpaces = new Map<string, JournalEntry>();
  private readonly watches?: WorktreeWatch;
  private queue: Promise<unknown> = Promise.resolve();
  private revision = 0;
  private readonly recentChanges: { branchId: string; appendedTurnId?: string }[] = [];
  private closing = false;

  constructor(state: string, private readonly onChange: (revision: number) => void = () => {}, watchWorktrees = false,
    private readonly onNotice?: (branchId: string, notice: AgentNotice | null) => void) {
    this.store = new Store(join(state, "splay.sqlite"));
    this.scratch = join(state, "scratch");
    this.patches = join(state, "patches");
    this.logs = join(state, "logs");
    if (watchWorktrees) this.watches = new WorktreeWatch(id => this.capture(id, false));
  }

  async recover(): Promise<void> {
    await Promise.all([this.scratch, this.patches, this.logs].map(path => mkdir(path, { mode: 0o700, recursive: true })));
    for (const entry of this.store.journalEntries()) {
      if (entry.mode === "close-space") {
        this.closingSpaces.set(entry.workspaceId!, entry);
        await this.reconcile(entry).catch(error => process.stderr.write(`splayd: close space: ${errorMessage(error)}\n`));
      } else await this.reconcile(entry);
    }
    for (const name of await readdir(this.scratch)) {
      if (name.startsWith("index-")) await rm(join(this.scratch, name), { recursive: true, force: true });
    }
    for (const branch of this.store.branches()) {
      if (branch.status === "running" || branch.status === "approval") {
        this.store.putBranch({ ...branch, status: "error", live: undefined });
      }
      if (branch.path && !this.closingSpaces.has(branch.workspaceId)) this.watches?.add(branch.id, branch.path);
    }
  }

  private changed(branchId?: string, appendedTurnId?: string): void {
    // A structural edit, prune, or rewrite makes older deltas unusable. A client
    // behind this window receives the authoritative SQLite snapshot.
    if (branchId) {
      this.recentChanges.push({ branchId, appendedTurnId });
      if (this.recentChanges.length > 64) this.recentChanges.shift();
    } else this.recentChanges.length = 0;
    this.onChange(++this.revision);
  }

  private mutate<T>(callback: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("Splay is shutting down"));
    return this.enqueue(callback);
  }

  private enqueue<T>(callback: () => Promise<T>): Promise<T> {
    const result = this.queue.then(callback);
    this.queue = result.catch(() => {});
    return result;
  }

  private async reconcile(entry: JournalEntry): Promise<boolean> {
    if (entry.forked && entry.path && await statDirectory(entry.path)) {
      const expected = this.store.turn(entry.forked.forkTurnId);
      const current = await git.head({ ...entry.repo, root: entry.path }).catch(() => undefined);
      const { session, contextFile } = entry.forked;
      const recorded = session ? !!await sessionFile(session).catch(() => undefined) : !!contextFile &&
        (await lstat(contextFile).catch(() => undefined))?.isFile() === true;
      if (expected && expected.oid === current && recorded) {
        this.store.transaction(() => {
          this.store.putBranch(entry.forked!);
          this.store.finish(entry.id);
        });
        return true;
      }
    }
    if (entry.mode === "close-space") {
      const workspaceId = entry.workspaceId!;
      const snapshot = this.snapshot(true);
      const branches = snapshot.branches.filter(branch => branch.workspaceId === workspaceId);
      const turns = snapshot.turns.filter(turn => turn.workspaceId === workspaceId);
      for (const branch of branches) this.checkWorktreeSources(branch, snapshot.workspaces);
      for (const branch of branches) {
        if (!branch.path) continue;
        await this.watches?.remove(branch.id);
        await git.removeWorktree(entry.repo, branch.path);
        this.store.putBranch({ ...branch, path: null, status: "removed" });
      }
      await git.unpinCheckpoints(entry.repo, workspaceId, turns);
      this.store.transaction(() => {
        this.store.removePruned(branches.map(branch => branch.id), turns, workspaceId);
        this.store.finish(entry.id);
      });
      this.closingSpaces.delete(workspaceId);
      return true;
    }
    if (entry.pruned) {
      await git.unpinCheckpoints(entry.repo, entry.pruned.workspaceId, entry.pruned.turns);
      this.store.transaction(() => {
        this.store.removePruned(entry.pruned!.branches, entry.pruned!.turns);
        this.store.finish(entry.id);
      });
      return true;
    }
    if (entry.path) {
      if (entry.mode === "delete") {
        const branch = this.store.branch(entry.branchId!);
        if (branch?.path !== entry.path) {
          this.store.finish(entry.id);
          return true;
        }
        this.checkWorktreeSources(branch);
      }
      if (entry.pruneTree || entry.unusedAt) {
        const info = await lstat(entry.path).catch((error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return null;
        });
        if (info) {
          if (!info.isDirectory() || await realpath(entry.path) !== entry.path ||
              await git.deviceId(entry.path) !== await git.deviceId(entry.repo.root)) {
            throw new Error("The managed worktree path changed before cleanup");
          }
          if ((entry.pruneTree && await git.workingTree(entry.path, this.scratch) !== entry.pruneTree) ||
              (entry.unusedAt && !await git.unusedFork(entry.path, entry.unusedAt))) {
            this.store.finish(entry.id);
            return false;
          }
        }
      }
      await git.removeWorktree(entry.repo, entry.path);
    }
    if (entry.ref) await git.unpin(entry.repo, entry.ref);
    if (entry.contextFile) await rm(entry.contextFile, { force: true });
    this.store.transaction(() => {
      if (entry.mode === "delete") {
        const branch = required(this.store.branch(entry.branchId!), "Branch");
        this.store.putBranch({ ...branch, path: null, status: "removed" });
      }
      this.store.finish(entry.id);
    });
    return true;
  }

  private async withJournal<T>(entry: JournalEntry, action: () => Promise<T>): Promise<T> {
    this.store.begin(entry);
    try {
      return await action();
    } catch (error) {
      if (entry.mode === "create") {
        try {
          await this.reconcile(entry);
        } catch (recoveryError) {
          throw new Error(`${errorMessage(error)}. Recovery is pending: ${errorMessage(recoveryError)}`);
        }
      }
      throw error;
    }
  }

  snapshot(metadata = false): Snapshot {
    return this.store.snapshot(this.revision, metadata);
  }

  snapshotIfChanged(revision: number): Snapshot | null {
    return this.revision === revision ? null : this.snapshot(true);
  }

  snapshotUpdates(revision: number): Snapshot | SnapshotUpdate | null {
    if (revision === this.revision) return null;
    const count = this.revision - revision;
    if (count < 1 || count > this.recentChanges.length) return this.snapshot(true);
    const branchIds = new Set<string>();
    const turnIds = new Set<string>();
    for (const change of this.recentChanges.slice(-count)) {
      branchIds.add(change.branchId);
      if (change.appendedTurnId) turnIds.add(change.appendedTurnId);
    }
    const branches = [...branchIds].map(id => required(this.store.branch(id), "Updated branch"));
    const turns = [...turnIds].map(id => required(this.store.turnMetadata(id), "Appended turn"));
    return { revision: this.revision, branches, turns };
  }

  saveView(view: ViewState, previous?: ViewState): void {
    this.store.saveView(view, previous);
  }

  private checkSpaceOpen(workspaceId: string): void {
    if (this.removing.has(workspaceId) || this.closingSpaces.has(workspaceId)) {
      throw new Error("This space is closing");
    }
  }

  private checkBranchOpen(branch: Branch): void {
    this.checkSpaceOpen(branch.workspaceId);
    if (this.removing.has(branch.id)) throw new Error("This worktree is closing");
  }

  private checkWorktreeSources(branch: Branch, workspaces = this.store.workspaces()): void {
    const path = branch.path;
    if (!path) return;
    const dependent = workspaces.find(space => space.id !== branch.workspaceId &&
      [space.root, space.gitDir, space.pool].some(directory => directory === path || directory.startsWith(path + "/")));
    if (dependent) throw new Error(`Space ${dependent.name} uses this worktree as its repository. Close it first.`);
  }

  async attach(directory: string, requestedName?: string, newTask = false): Promise<Workspace> {
    const repo = await git.inspectRepository(directory);
    if (this.closing) throw new Error("Splay is shutting down");
    const existing = () => {
      if (newTask) return;
      return requestedName === undefined
        ? this.store.defaultWorkspace(repo.root) : this.store.findWorkspace(repo.root, requestedName);
    };
    const saved = existing();
    if (saved) {
      this.checkSpaceOpen(saved.id);
      return saved;
    }

    return this.mutate(async () => {
      const saved = existing();
      if (saved) {
        this.checkSpaceOpen(saved.id);
        return saved;
      }
      let name = requestedName ?? "main";
      if (newTask) {
        const names = this.store.taskNames(repo.root);
        name = requestedName?.trim() ?? "";
        if (!name) {
          let sequence = 1;
          while (names.has(`Chat ${sequence}`)) sequence++;
          name = `Chat ${sequence}`;
        }
        if (!validName(name) || names.has(name)) throw new Error("Enter a unique chat name of up to 64 characters");
      }
      const workspace: Workspace = {
        ...repo, id: randomUUID(), rootTurnId: randomUUID(), mainBranchId: randomUUID(), name,
      };
      const branch: Branch = {
        id: workspace.mainBranchId, workspaceId: workspace.id, fromBranchId: null,
        forkTurnId: workspace.rootTurnId, tipId: workspace.rootTurnId, name: "main",
        path: join(repo.pool, workspace.mainBranchId), status: "done",
        changes: { files: 0, added: 0, deleted: 0 },
      };
      const ref = git.turnRef(workspace.id, workspace.rootTurnId);
      const entry: JournalEntry = { id: randomUUID(), mode: "create", repo, path: branch.path!, ref };
      return this.withJournal(entry, async () => {
        const base = await git.head(repo);
        const oid = await git.checkpoint(repo.root, this.scratch, base);
        await git.pin(repo, ref, oid);
        await git.addWorktree(repo, branch.path!, oid);
        await git.hydrate(repo.root, branch.path!, process.env.SPLAY_HYDRATE === "copy");
        const { path: diffPath } = await this.cachePatch(repo, base, oid);
        this.store.transaction(() => {
          this.store.putWorkspace(workspace);
          this.store.putBranch(branch);
          this.store.putTurn({
            id: workspace.rootTurnId, workspaceId: workspace.id, branchId: branch.id,
            parentId: null, oid, depth: 0, label: "Initial checkpoint", logPath: null, diffPath,
          });
          this.store.finish(entry.id);
        });
        this.changed();
        this.watches?.add(branch.id, branch.path!);
        return workspace;
      });
    });
  }

  fork(turnId: string, fromBranchId: string, requestedName?: string, mode?: NativeFork): Promise<Branch>;
  fork(turnId: string, fromBranchId: string, requestedName: string | undefined, mode: ContextFork): Promise<Branch | ContextReview>;
  fork(turnId: string, fromBranchId: string, requestedName?: string, mode?: NativeFork | ContextFork): Promise<Branch | ContextReview> {
    return this.mutate(async () => {
      const turn = required(this.store.turn(turnId), "Turn");
      const workspace = required(this.store.workspace(turn.workspaceId), "Workspace");
      const from = required(this.store.branch(fromBranchId), "Branch");
      if (from.workspaceId !== workspace.id) throw new Error("Branch and turn are from different workspaces");
      this.checkBranchOpen(from);
      let ancestor = this.store.turn(from.tipId);
      while (ancestor?.parentId && ancestor.depth > turn.depth) ancestor = this.store.turn(ancestor.parentId);
      if (ancestor?.id !== turn.id) throw new Error("The selected checkpoint is outside this worktree's history");
      if (turn.codeUnverified) throw new Error("This reply has no verified code checkpoint. Select another turn to fork.");
      const native = mode?.kind === "native" ? turn.native : undefined;
      if (mode?.kind === "native" && !native) throw new Error("This checkpoint has no verified native conversation boundary");
      const agyActivity = native?.session.agent === "agy" ? this.agyForkPoint(turn, from) : undefined;
      let context: Awaited<ReturnType<typeof checkpointContext>> | undefined;
      if (mode?.kind === "context") {
        if (!agentNames.includes(mode.agent)) throw new Error("Unknown context transfer agent");
        const recovery = new NativeRecovery(mode.client);
        context = await checkpointContext(turn, id => this.store.turn(id), (ancestor, prompt) => {
          const owner = this.store.branch(ancestor.branchId);
          if (!owner || owner.workspaceId !== workspace.id) return Promise.resolve(undefined);
          const cwd = owner.path ?? join(workspace.pool, owner.id);
          return recovery.find(ancestor, owner, cwd, prompt);
        });
        if (context.gaps.length) {
          const hash = createHash("sha256").update(JSON.stringify([fromBranchId, turnId, mode.agent, context.gaps]));
          for (const exchange of context.exchanges) hash.update(JSON.stringify(exchange));
          const approval = hash.digest("hex");
          if (approval !== mode.approval) return { approval, gaps: context.gaps };
        }
      }
      const names = this.store.branchNames(workspace.id);
      const requested = requestedName?.trim();
      if (requested && (!validName(requested) || names.has(requested))) {
        throw new Error("Use a unique branch name of up to 64 characters");
      }
      let sequence = 1;
      while (names.has(`fork-${sequence}`)) sequence++;
      const baseline = required(this.store.turn(workspace.rootTurnId), "Task baseline");
      const id = randomUUID();
      const branch: Branch = {
        id, workspaceId: workspace.id, fromBranchId: this.store.forkContinuation(turnId) ?? fromBranchId,
        forkTurnId: turnId, tipId: turnId, name: requested || `fork-${sequence}`,
        nameSource: requested ? "manual" : "automatic",
        path: join(workspace.pool, id), status: "done",
        changes: await git.diffStat(workspace, baseline.oid, turn.oid),
      };
      const entry: JournalEntry = { id: randomUUID(), mode: "create", repo: workspace, path: branch.path! };
      return this.withJournal(entry, async () => {
        await git.addWorktree(workspace, branch.path!, turn.oid);
        await git.hydrate(workspace.root, branch.path!, process.env.SPLAY_HYDRATE === "copy");
        if (mode?.kind === "native" && native) {
          branch.session = await nativeFork(native, branch.path!, mode.client);
          if (native.session.agent === "agy" && this.paneActivity.get(from.id) !== agyActivity) {
            throw new Error("Antigravity advanced while forking. Select its latest turn and retry.");
          }
          branch.program = branch.session.agent;
        } else if (mode?.kind === "context" && context) {
          const { agent, client } = mode;
          const { binaries, path } = await resolveAgents(client, [agent]);
          const executable = binaries[agent];
          if (!executable) throw new Error(`${agent} was not found on the attaching shell's PATH`);
          const home = agentHome(agent, client);
          const env = { ...process.env, PATH: path, CODEX_HOME: client.codexHome, ANTIGRAVITY_CLI_HOME: client.agyHome };
          branch.program = agent;
          if (agent === "codex") {
            branch.session = await seedCodex(executable, { ...env, CODEX_HOME: home }, branch.path!, home, context.exchanges);
          } else if (agent === "agy") {
            branch.session = await seedAntigravity(executable, { ...env, ANTIGRAVITY_CLI_HOME: home }, branch.path!, home, quotedContext(context.exchanges));
          } else {
            const file = join(this.logs, `${branch.id}.context.txt`);
            entry.contextFile = file;
            this.store.updateJournal(entry);
            await writeFile(file, quotedContext(context.exchanges), { mode: 0o600, flag: "wx" });
            branch.contextFile = file;
          }
        }
        if (mode) {
          entry.forked = branch;
          this.store.updateJournal(entry);
        }
        this.store.transaction(() => {
          this.store.putBranch(branch);
          this.store.finish(entry.id);
        });
        this.changed();
        this.watches?.add(branch.id, branch.path!);
        return branch;
      });
    });
  }

  private agyForkPoint(turn: Turn, branch: Branch): PaneActivity | undefined {
    if (turn.id !== branch.tipId || turn.native?.session.id !== branch.session?.id) throw new Error(agyHistoricalLimit);
    const activity = this.paneActivity.get(branch.id);
    if (activity?.active || branch.sessionUncertain) throw new Error("Wait for a verified Antigravity turn before forking its conversation");
    return activity;
  }

  async forkCapability(turnId: string, client: AgentEnvironment, branchId?: string): Promise<{ agent?: AgentName; reason?: string }> {
    const turn = required(this.store.turn(turnId), "Turn");
    if (!turn.native) return { reason: turn.dialogue?.agent === "agy" || turn.agent?.agent === "agy"
      ? agyHistoricalLimit : "No verified native boundary at this checkpoint" };
    try {
      if (turn.native.session.agent === "agy") this.agyForkPoint(turn, required(branchId ? this.store.branch(branchId) : undefined, "Branch"));
      await nativeProvider(turn.native, client);
    }
    catch (error) { return { reason: errorMessage(error) }; }
    return { agent: turn.native.session.agent };
  }

  rename(branchId: string, value: string): Promise<Branch> {
    return this.mutate(async () => {
      const branch = required(this.store.branch(branchId), "Branch");
      this.checkBranchOpen(branch);
      if (!branch.path) throw new Error("This branch has no worktree");
      const name = value.trim();
      if (!validName(name) || (name !== branch.name && this.store.branchNames(branch.workspaceId).has(name))) {
        throw new Error("Enter a unique branch name of up to 64 characters");
      }
      const named: Branch = { ...branch, name, nameSource: "manual" };
      this.store.putBranch(named);
      this.changed(branch.id);
      return named;
    });
  }

  renameSpace(workspaceId: string, value: string): Promise<Workspace> {
    return this.mutate(async () => {
      const workspace = required(this.store.workspace(workspaceId), "Space");
      this.checkSpaceOpen(workspaceId);
      const name = value.trim();
      if (!validName(name) || (name !== workspace.name && this.store.taskNames(workspace.root).has(name))) {
        throw new Error("Enter a unique space name of up to 64 characters");
      }
      const named = { ...workspace, name };
      this.store.putWorkspace(named);
      this.changed();
      return named;
    });
  }

  private withPromptName(branch: Branch, prompt: string): Branch {
    const automatic = branch.nameSource === "automatic" ||
      (!branch.nameSource && /^fork(?:-\d+| [a-f\d]{6})$/.test(branch.name));
    if (!branch.fromBranchId || !automatic) return branch;
    const first = this.store.firstPrompt(branch.id) ?? prompt;
    const words = first.normalize("NFKD").toLowerCase().replace(/\p{M}/gu, "").match(/[\p{L}\p{N}]+/gu) ?? [];
    const meaningful = words.filter(word => !promptFillers.has(word));
    const base = (meaningful.length ? meaningful : words).slice(0, 3).join("-").slice(0, 38).replace(/-+$/g, "");
    if (!base) return branch;
    const names = this.store.branchNames(branch.workspaceId);
    names.delete(branch.name);
    let name = base;
    if (names.has(name)) {
      const id = branch.id.replace(/-/g, "");
      let length = 4;
      while (names.has(name) && length <= id.length) name = `${base}-${id.slice(0, length++)}`;
      let serial = 2;
      while (names.has(name)) name = `${base}-${id.slice(0, 6)}-${serial++}`;
    }
    return { ...branch, name, nameSource: "prompt" };
  }

  nameFromPrompt(branchId: string, prompt: string): Promise<void> {
    return this.mutate(async () => {
      const branch = required(this.store.branch(branchId), "Branch");
      const named = this.withPromptName(branch, prompt);
      if (named !== branch) {
        this.store.putBranch(named);
        this.changed(branch.id);
      }
    });
  }

  checkpoint(branchId: string, label: string): Promise<Turn> {
    return this.mutate(async () => {
      const branch = required(this.store.branch(branchId), "Branch");
      if (this.runs.has(branchId) || this.agentRuns.has(branchId)) {
        throw new Error("Wait for the current run before recording a checkpoint");
      }
      return this.recordCheckpoint(branch, label);
    });
  }

  capture(branchId: string, manual = true): Promise<Turn> {
    return this.mutate(() => this.captureEdits(branchId, manual, !manual));
  }

  private async captureEdits(branchId: string, manual = false, deferActive = false): Promise<Turn> {
    const branch = required(this.store.branch(branchId), "Branch");
    const tip = required(this.store.turn(branch.tipId), "Branch tip");
    if (!branch.path) throw new Error("This branch has no worktree");
    const activity = this.paneActivity.get(branchId) ?? null;
    if (deferActive && activity?.active) {
      this.deferredCaptures.add(branchId);
      return tip;
    }
    // The existing one-shot adapters own their turn boundary.
    if (this.runs.has(branchId) || this.agentRuns.has(branchId)) {
      if (manual) throw new Error("Wait for the current run before recording a checkpoint");
      return tip;
    }
    const workspace = required(this.store.workspace(branch.workspaceId), "Workspace");
    const [tree, previous] = await Promise.all([
      git.workingTree(branch.path, this.scratch),
      git.treeOf(workspace, tip.oid),
    ]);
    if (deferActive && (this.paneActivity.get(branchId) ?? null) !== activity) {
      // Input and transcript events can advance while Git is reading the worktree.
      // Let the dialogue checkpoint own those edits before checking again.
      this.deferredCaptures.add(branchId);
      this.flushDeferredCapture(branchId);
      return tip;
    }
    if (tree !== previous) return this.recordCheckpoint(branch, manual ? "Manual checkpoint" : "Worktree edits", { tree, activity });
    if (!branch.changes) {
      const baseline = required(this.store.turn(workspace.rootTurnId), "Task baseline");
      this.store.putBranch({ ...branch, changes: await git.diffStat(workspace, baseline.oid, tip.oid) });
      this.changed(branch.id);
    }
    return tip;
  }

  startPane<T>(branchId: string, start: (branch: Branch, workspace: Workspace) => Promise<{
    program: PaneProgram; pane: T; session?: NativeSession; contextFile?: string;
  }>): Promise<T> {
    return this.mutate(async () => {
      const branch = required(this.store.branch(branchId), "Branch");
      this.checkBranchOpen(branch);
      if (!branch.path) throw new Error("This branch has no worktree");
      if (this.runs.has(branchId) || this.agentRuns.has(branchId) || this.interactive.has(branchId)) {
        throw new Error("This branch already has a running process");
      }
      const workspace = required(this.store.workspace(branch.workspaceId), "Workspace");
      const { pane, program, session, contextFile } = await start(branch, workspace);
      this.interactive.add(branchId);
      if (!this.paneActivity.has(branchId)) this.paneActivity.set(branchId, { active: false });
      const shell = program === "shell";
      const agent = branch.program === "shell" ? branch.lastAgent : branch.program;
      const lastAgent = shell ? agent ?? branch.session?.agent : undefined;
      const savedSession = shell ? branch.session : session;
      const savedContext = shell ? branch.contextFile : contextFile;
      if (branch.program !== program || branch.lastAgent !== lastAgent || savedSession?.id !== branch.session?.id || branch.contextFile !== savedContext) {
        this.store.putBranch({ ...branch, program, lastAgent, session: savedSession, contextFile: savedContext,
          sessionUncertain: shell ? branch.sessionUncertain : undefined });
        this.changed(branch.id);
      }
      return pane;
    });
  }

  endPane(branchId: string): void {
    this.interactive.delete(branchId);
    this.paneActivity.delete(branchId);
  }

  paneTurnActivity(branchId: string, active: boolean): void {
    if (active || this.paneActivity.get(branchId)?.active) this.paneActivity.set(branchId, { active });
    if (!active) this.flushDeferredCapture(branchId);
  }

  private flushDeferredCapture(branchId: string): void {
    if (this.paneActivity.get(branchId)?.active || !this.deferredCaptures.delete(branchId) || this.closing) return;
    void this.capture(branchId, false).catch(error => {
      if (!this.closing && this.store.branch(branchId)?.path) process.stderr.write(`splayd: checkpoint: ${errorMessage(error)}\n`);
    });
  }

  recordDialogue(branchId: string, capture: DialogueCapture): Promise<Turn> {
    const turnId = (key: string) => createHash("sha256").update(branchId).update("\0").update(key).digest("hex");
    const id = turnId(capture.key);
    return this.mutate(async () => {
      const existing = this.store.turn(id);
      if (existing && (!capture.previousKey || capture.status !== "complete")) return existing;
      const branch = required(this.store.branch(branchId), "Branch");
      const archive = () => JSON.stringify({ prompt: capture.prompt, reply: capture.reply, rendered: capture.rendered,
        styleVersion: capture.rendered ? 2 : undefined, status: capture.status, incomplete: capture.status !== "complete" });
      const previous = capture.previousKey ? this.store.turn(turnId(capture.previousKey)) : undefined;
      if (previous) {
        // A terminal reply can be visible before the provider flushes its log.
        // Bind the existing Git checkpoint only when its worktree still agrees.
        if (previous.id !== branch.tipId || !branch.path || !capture.session) return previous;
        const workspace = required(this.store.workspace(branch.workspaceId), "Workspace");
        const [tree, saved] = await Promise.all([git.workingTree(branch.path, this.scratch), git.treeOf(workspace, previous.oid)]);
        const codeUnverified = capture.codeUnverified || previous.codeUnverified;
        const native = !codeUnverified && tree === saved && capture.boundary && await capture.verifyBoundary?.() ? capture.boundary : undefined;
        const dialogue = previous.dialogue && { ...previous.dialogue, at: capture.at, source: capture.source ?? previous.dialogue.source };
        const revised = { ...previous, native, codeUnverified, dialogue };
        if (capture.status === "complete" && previous.dialogue) {
          const temporary = previous.dialogue.path + "." + randomUUID();
          try {
            await writeFile(temporary, archive(), { mode: 0o600, flag: "wx" });
            await rename(temporary, previous.dialogue.path);
          } finally { await rm(temporary, { force: true }); }
        }
        this.store.transaction(() => {
          this.store.putTurn(revised);
          this.store.putBranch({ ...branch, session: capture.session, sessionUncertain: undefined });
        });
        this.changed();
        return revised;
      }
      const path = join(this.logs, id + ".turn.json");
      const prompt = capture.prompt;
      // Older prompts can share a known unchanged checkpoint. Never use newer
      // worktree contents to manufacture an older diff.
      const recoveredTree = capture.recovered
        ? await git.treeOf(required(this.store.workspace(branch.workspaceId), "Workspace"),
          required(this.store.turn(branch.tipId), "Branch tip").oid)
        : undefined;
      await writeFile(path, archive(), { mode: 0o600 });
      try {
        const session = capture.session ?? branch.session;
        const sessionUncertain = !!session && !capture.session && !capture.recovered;
        const named = this.withPromptName({ ...branch, session, sessionUncertain: sessionUncertain || undefined }, prompt);
        return await this.recordCheckpoint(named, prompt.replace(/\s+/gu, " ").trim().slice(0, 92), {
          tree: recoveredTree, dialogue: { id, agent: capture.agent, path, at: capture.at, source: capture.source },
          codeUnverified: capture.codeUnverified, boundary: capture.boundary, verifyBoundary: capture.verifyBoundary,
        });
      } catch (error) {
        await rm(path, { force: true });
        throw error;
      }
    });
  }

  private recordCheckpoint(branch: Branch, label: string, options: Checkpoint = {}): Promise<Turn> {
    if (!branch.path) throw new Error("This branch has no worktree");
    const directory = branch.path;
    const parent = required(this.store.turn(branch.tipId), "Parent turn");
    const workspace = required(this.store.workspace(branch.workspaceId), "Workspace");
    const baseline = required(this.store.turn(workspace.rootTurnId), "Task baseline");
    const activity = options.activity === undefined ? this.paneActivity.get(branch.id) ?? null : options.activity;
    const { tree, agent, dialogue } = options;
    const turnId = dialogue?.id ?? randomUUID();
    const ref = git.turnRef(workspace.id, turnId);
    const entry: JournalEntry = { id: randomUUID(), mode: "create", repo: workspace, ref };
    return this.withJournal(entry, async () => {
      const oid = tree ? await git.commitTree(directory, tree, parent.oid)
        : await git.checkpoint(directory, this.scratch, parent.oid);
      await git.pin(workspace, ref, oid);
      const branchStats = git.diffStat(workspace, baseline.oid, oid);
      const [{ path: diffPath }, changes, turnChanges] = await Promise.all([
        this.cachePatch(workspace, parent.oid, oid),
        branchStats,
        parent.id === baseline.id ? branchStats : git.diffStat(workspace, parent.oid, oid),
      ]);
      const session = branch.session;
      const inheritedId = session && parent.native ? session.id === parent.native.session.id ? parent.native.id
        : session.inherited?.source === parent.native.id ? session.inherited.local : undefined : undefined;
      const inherited = session && inheritedId ? { ...(session.id === parent.native?.session.id ? parent.native : undefined),
        session, id: inheritedId } : undefined;
      let native: NativeBoundary | undefined;
      let codeUnverified = false;
      if (dialogue) {
        codeUnverified = !!tree || !!options.codeUnverified;
        if (!codeUnverified && options.boundary) {
          if (await options.verifyBoundary?.()) native = options.boundary;
          else codeUnverified = true;
        }
      } else if (!agent && !branch.sessionUncertain && !activity?.active && (this.paneActivity.get(branch.id) ?? null) === activity) {
        native = inherited;
      }
      const turn: Turn = {
        id: turnId, workspaceId: workspace.id, branchId: branch.id, parentId: parent.id, oid,
        depth: parent.depth + 1, label: label.trim() || `Checkpoint ${parent.depth + 1}`,
        logPath: agent?.logPath ?? null, diffPath, agent: agent?.metadata, changes: turnChanges,
        dialogue: dialogue && { agent: dialogue.agent, path: dialogue.path, at: dialogue.at, source: dialogue.source },
        native, codeUnverified: codeUnverified || undefined,
      };
      this.store.transaction(() => {
        this.store.putTurn(turn);
        this.store.putBranch({ ...branch, tipId: turn.id, changes, live: undefined,
          status: agent?.metadata.outcome === "failed" ? "error" : "done" });
        if (agent?.metadata.session) this.store.putSessionAnchor(agent.metadata.session, turn.id);
        this.store.finish(entry.id);
      });
      this.changed(branch.id, turn.id);
      return turn;
    });
  }

  agents(environment?: AgentEnvironment): Promise<AgentName[]> {
    return installedAgents(environment);
  }

  private recentSession(tip: Turn, agent: AgentName): AgentSession | undefined {
    let turn: Turn | undefined = tip;
    for (let visited = 0; turn && visited < 128; visited++) {
      if (turn.agent) {
        const session = turn.agent.session;
        if (session?.agent === agent && this.store.sessionAnchor(session) === turn.id &&
            !this.sessionLocks.has(`${session.agent}:${session.id}`)) return session;
        return undefined;
      }
      turn = turn.parentId ? this.store.turn(turn.parentId) : undefined;
    }
    return undefined;
  }

  async startAgent(branchId: string, agent: AgentName, prompt: string, environment?: AgentEnvironment): Promise<LiveTurn> {
    if (!agentNames.includes(agent)) throw new Error("Unknown coding agent");
    const { binaries, path } = await resolveAgents(environment, [agent]);
    const executable = binaries[agent];
    if (!executable) throw new Error(`${agent} was not found in the attaching shell's PATH or standard bin directories`);
    return this.mutate(async () => {
      if (!prompt.trim()) throw new Error("Enter a prompt before starting an agent");
      const branch = required(this.store.branch(branchId), "Branch");
      this.checkBranchOpen(branch);
      if (!branch.path) throw new Error("This branch has no worktree");
      if (this.runs.has(branchId) || this.agentRuns.has(branchId) || this.interactive.has(branchId)) {
        throw new Error("This branch already has an active run");
      }
      const workspace = required(this.store.workspace(branch.workspaceId), "Workspace");
      const parent = required(this.store.turn(branch.tipId), "Branch tip");
      const id = randomUUID();
      const files = await makeAgentFiles(this.logs, id);
      const transcript = new Transcript(files);
      await transcript.start(agent, prompt);
      const live: LiveTurn = { id, agent, logPath: files.trace, displayPath: files.display, replyPath: files.reply,
        prompt, startedAt: Date.now() };
      const session = this.recentSession(parent, agent);
      const native: AdapterRequest["native"] = session
        ? { session, mode: session.cwd === branch.path ? "resume" : "fork" } : undefined;
      const lock = session ? `${session.agent}:${session.id}` : "";
      const job: AgentJob = { controller: new AbortController(), completion: Promise.resolve(), permissions: new Map() };
      this.store.transaction(() => {
        if (native?.mode === "resume") this.store.putSessionAnchor(native.session, null);
        this.store.putBranch({ ...this.withPromptName(branch, prompt), live, status: "running" });
      });
      if (lock) this.sessionLocks.add(lock);
      this.agentRuns.set(branchId, job);
      this.changed(branch.id);
      job.completion = this.finishAgent(branchId, agent, prompt, transcript, job, lock, {
        agent, executable, path, cwd: branch.path, sourceRoot: workspace.root, pool: workspace.pool, prompt, native,
        handoff: carryOver(parent, turnId => this.store.turn(turnId)), files, signal: job.controller.signal,
        emit: event => transcript.emit(event), permission: approval => this.requestPermission(branchId, job, approval),
      });
      return live;
    });
  }

  async race(
    branchId: string, turnId: string, agents: AgentName[], prompt: string, environment?: AgentEnvironment,
  ): Promise<RaceEntry[]> {
    const selected = [...new Set(agents)];
    if (selected.length < 2 || !selected.every(agent => agentNames.includes(agent))) {
      throw new Error("Choose at least two different coding agents");
    }
    if (!prompt.trim() || prompt.length > 24000) throw new Error("Enter a prompt before starting the race");
    const available = await this.agents(environment);
    if (!selected.every(agent => available.includes(agent))) throw new Error("A selected agent is no longer available");
    const forks = await Promise.allSettled(selected.map(() => this.fork(turnId, branchId)));
    return Promise.all(forks.map(async (result, index) => {
      const agent = selected[index];
      if (result.status === "rejected") return { agent, error: errorMessage(result.reason) };
      const branch = result.value;
      try {
        await this.startAgent(branch.id, agent, prompt, environment);
        return { agent, branch };
      } catch (error) {
        return { agent, branch, error: errorMessage(error) };
      }
    }));
  }

  private async finishAgent(
    branchId: string, agent: AgentName, prompt: string, transcript: Transcript,
    job: AgentJob, lock: string, request: AdapterRequest,
  ): Promise<void> {
    let result: AdapterResult;
    try {
      result = await runAgent(request);
    } catch (error) {
      result = { ok: false, transport: "jsonl", error: errorMessage(error), continuity: "new" };
    }
    for (const permission of job.permissions.values()) permission.settle(null);
    job.permissions.clear();
    const outcome = job.controller.signal.aborted ? "cancelled" : result.ok ? "completed" : "failed";
    await transcript.note(outcome === "completed" ? "[turn completed]"
      : outcome === "cancelled" ? "[turn cancelled]" : `[turn failed] ${result.error ?? "Unknown error"}`).catch(() => {});
    await this.enqueue(async () => {
      const branch = required(this.store.branch(branchId), "Branch");
      const files = transcript.files;
      const metadata: AgentTurn = {
        agent, runId: branch.live!.id, prompt, reply: transcript.reply, outcome, transport: result.transport,
        continuity: result.continuity, error: result.error?.slice(0, 4000), stdout: files.stdout,
        stderr: files.stderr, events: files.events, displayPath: files.display, replyPath: files.reply,
      };
      if (outcome === "completed" && result.sessionId) {
        metadata.session = { agent, transport: result.transport, id: result.sessionId, cwd: request.cwd };
      }
      if (outcome === "completed" && metadata.reply.trim() && !this.closing) {
        this.onNotice?.(branchId, { agent, kind: "done", sessionId: result.sessionId ?? metadata.runId, turnId: metadata.runId });
      } else this.onNotice?.(branchId, null);
      try {
        const label = prompt.trim().replace(/\s+/g, " ").slice(0, 72);
        await this.recordCheckpoint(branch, label, { agent: { metadata, logPath: files.trace } });
      } catch (error) {
        await transcript.note(`Checkpoint failed: ${errorMessage(error)}`).catch(() => {});
        this.store.putBranch({ ...branch, live: { id: metadata.runId, agent, logPath: files.trace }, status: "error" });
        this.changed(branch.id);
      } finally {
        if (lock) this.sessionLocks.delete(lock);
        this.agentRuns.delete(branchId);
      }
    });
  }

  private requestPermission(branchId: string, job: AgentJob, request: Approval): Promise<boolean | null> {
    if (job.controller.signal.aborted) return Promise.resolve(null);
    return new Promise(resolve => {
      job.permissions.set(request.id, { request, settle: resolve });
      this.showApproval(branchId, job);
    });
  }

  private showApproval(branchId: string, job: AgentJob): void {
    const branch = required(this.store.branch(branchId), "Branch");
    const approval = job.permissions.values().next().value?.request;
    if (!branch.live) return;
    this.store.putBranch({ ...branch, live: { ...branch.live, approval }, status: approval ? "approval" : "running" });
    this.onNotice?.(branchId, approval ? { agent: branch.live.agent, kind: "request", sessionId: branch.live.id,
      turnId: branch.live.id, requestId: approval.id } : null);
    this.changed(branch.id);
  }

  approve(branchId: string, id: string, allow: boolean): void {
    const job = required(this.agentRuns.get(branchId), "Run");
    const permission = required(job.permissions.get(id), "Permission request");
    if (allow && !permission.request.canAllow) throw new Error("This permission has no allow-once option");
    job.permissions.delete(id);
    permission.settle(allow);
    this.showApproval(branchId, job);
  }

  async patch(turnId: string): Promise<PatchSource> {
    const turn = required(this.store.turn(turnId), "Turn");
    const workspace = required(this.store.workspace(turn.workspaceId), "Workspace");
    const parent = turn.parentId ? required(this.store.turn(turn.parentId), "Parent turn") : null;
    return this.cachePatch(workspace, parent?.oid ?? null, turn.oid);
  }

  compare(fromId: string, toId: string): Promise<PatchSource> {
    const from = required(this.store.turn(fromId), "Base checkpoint");
    const to = required(this.store.turn(toId), "Target checkpoint");
    if (from.workspaceId !== to.workspaceId) throw new Error("Compare checkpoints in the same workspace");
    return this.cachePatch(required(this.store.workspace(to.workspaceId), "Workspace"), from.oid, to.oid);
  }

  compareLive(fromId: string, toId: string): Promise<PatchSource> {
    return this.mutate(async () => {
      const from = required(this.store.branch(fromId), "Base branch");
      const to = required(this.store.branch(toId), "Target branch");
      if (from.workspaceId !== to.workspaceId) throw new Error("Compare branches in the same workspace");
      const base = await this.captureEdits(fromId);
      const target = await this.captureEdits(toId);
      return this.compare(base.id, target.id);
    });
  }

  private async cachePatch(repo: Repository, from: string | null, oid: string): Promise<PatchSource> {
    const name = createHash("sha256").update(repo.root).update("\0")
      .update(from ?? "").update("\0").update(oid).digest("hex");
    const path = join(this.patches, name);
    let writing = this.pendingPatches.get(path);
    if (!writing) {
      writing = (async () => {
        const exists = await lstat(path).then(() => true, (error: NodeJS.ErrnoException) => {
          if (error.code !== "ENOENT") throw error;
          return false;
        });
        if (!exists) await git.writePatch(repo, from, oid, path);
      })().finally(() => this.pendingPatches.delete(path));
      this.pendingPatches.set(path, writing);
    }
    await writing;
    return { path, kind: "diff" };
  }

  async deleteBranch(branchId: string, stopPane?: (id: string) => Promise<void>): Promise<void> {
    const workspace = await this.mutate(async () => {
      const branch = required(this.store.branch(branchId), "Branch");
      this.checkBranchOpen(branch);
      if (!branch.path) return;
      const snapshot = this.snapshot(true);
      this.checkWorktreeSources(branch, snapshot.workspaces);
      if (!snapshot.branches.some(peer => peer.workspaceId === branch.workspaceId &&
          peer.id !== branchId && peer.path && !this.removing.has(peer.id))) {
        throw new Error("Close the space to delete its last worktree");
      }
      const workspace = required(this.store.workspace(branch.workspaceId), "Workspace");
      this.removing.add(branchId);
      return workspace;
    });
    if (!workspace) return;
    try {
      await stopPane?.(branchId);
      await this.cancel(branchId);
      await this.mutate(async () => {
        if (this.interactive.has(branchId)) throw new Error("A process is still open on this branch");
        await this.prune(required(this.store.branch(branchId), "Branch"), workspace);
      });
    } finally {
      this.removing.delete(branchId);
    }
  }

  async deleteSpace(workspaceId: string, stopPane?: (id: string) => Promise<void>): Promise<void> {
    const { workspace, ids } = await this.mutate(async () => {
      const workspace = required(this.store.workspace(workspaceId), "Space");
      const snapshot = this.snapshot(true);
      const branches = snapshot.branches.filter(branch => branch.workspaceId === workspaceId);
      const ids = branches.map(branch => branch.id);
      if (this.removing.has(workspaceId) || ids.some(id => this.removing.has(id))) {
        throw new Error("A worktree in this space is already closing");
      }
      for (const branch of branches) this.checkWorktreeSources(branch, snapshot.workspaces);
      this.removing.add(workspaceId);
      return { workspace, ids };
    });
    try {
      const stopped = await Promise.allSettled(ids.map(async id => {
        await stopPane?.(id);
        await this.cancel(id);
      }));
      const failed = stopped.find(result => result.status === "rejected");
      if (failed) throw failed.reason;
      await this.mutate(async () => {
        if (ids.some(id => this.interactive.has(id))) throw new Error("A process is still open in this space");
        let entry = this.closingSpaces.get(workspaceId);
        if (!entry) {
          entry = { id: randomUUID(), mode: "close-space", repo: workspace, workspaceId };
          this.store.begin(entry);
          this.closingSpaces.set(workspaceId, entry);
        }
        try { await this.reconcile(entry); }
        finally { this.changed(); }
      });
    } finally {
      this.removing.delete(workspaceId);
    }
  }

  private async prune(branch: Branch, workspace: Workspace, pruneTree?: string, unusedAt?: string): Promise<boolean> {
    if (!branch.path) return false;
    const entry: JournalEntry = {
      id: randomUUID(), mode: "delete", repo: workspace, path: branch.path, branchId: branch.id, pruneTree, unusedAt,
    };
    this.store.begin(entry);
    const pruned = await this.reconcile(entry);
    if (pruned) {
      await this.watches?.remove(branch.id);
      this.changed();
    }
    return pruned;
  }

  private orphaned(workspace: Workspace, snapshot: Snapshot, removing: Set<string>): PrunePlan["orphaned"] {
    const branches = new Map(snapshot.branches.filter(branch => branch.workspaceId === workspace.id)
      .map(branch => [branch.id, branch]));
    const turns = new Map(snapshot.turns.filter(turn => turn.workspaceId === workspace.id)
      .map(turn => [turn.id, turn]));
    const keptBranches = new Set<string>();
    const keptTurns = new Set<string>();
    const pending: (Branch | Turn | undefined)[] = [turns.get(workspace.rootTurnId), branches.get(workspace.mainBranchId)];
    for (const branch of branches.values()) {
      if (branch.path && !removing.has(branch.id)) pending.push(branch);
    }
    while (pending.length) {
      const item = pending.pop();
      if (!item) continue;
      if ("tipId" in item) {
        if (keptBranches.has(item.id)) continue;
        keptBranches.add(item.id);
        pending.push(turns.get(item.tipId), turns.get(item.forkTurnId));
        if (item.fromBranchId) pending.push(branches.get(item.fromBranchId));
      } else {
        if (keptTurns.has(item.id)) continue;
        keptTurns.add(item.id);
        pending.push(branches.get(item.branchId));
        if (item.parentId) pending.push(turns.get(item.parentId));
      }
    }
    return {
      workspaceId: workspace.id,
      branches: [...branches.keys()].filter(id => !keptBranches.has(id)),
      turns: [...turns.values()].filter(turn => !keptTurns.has(turn.id)).map(({ id, oid }) => ({ id, oid })),
    };
  }

  private async planPrune(workspaceId: string, branchId: string): Promise<PrunePlan> {
    const snapshot = this.snapshot(true);
    const workspace = required(this.store.workspace(workspaceId), "Workspace");
    this.checkSpaceOpen(workspaceId);
    const branch = required(this.store.branch(branchId), "Branch");
    if (branch.workspaceId !== workspace.id) throw new Error("Branch is in a different space");
    const active = new Set([branchId, workspace.mainBranchId, ...(Object.values(snapshot.view?.positions ?? {})
      .map(position => position.branchId))]);
    const worktrees: PrunePlan["worktrees"] = [];
    for (const item of snapshot.branches) {
      if (item.workspaceId !== workspaceId || !item.path || active.has(item.id) || item.tipId !== item.forkTurnId ||
          this.removing.has(item.id) || this.interactive.has(item.id) || this.agentRuns.has(item.id) || this.runs.has(item.id)) continue;
      const fork = required(this.store.turn(item.forkTurnId), "Fork checkpoint");
      if (await git.unusedFork(item.path, fork.oid).catch(() => false)) worktrees.push({ branch: item, oid: fork.oid });
    }
    const orphaned = this.orphaned(workspace, snapshot, new Set(worktrees.map(({ branch }) => branch.id)));
    const list = worktrees.map(({ branch: { id, name } }) => ({ id, name }));
    const token = createHash("sha256").update(JSON.stringify({ list, orphaned })).digest("hex");
    return { workspace, worktrees, orphaned, preview: { branches: list, checkpoints: orphaned.turns.length, token } };
  }

  previewPrune(workspaceId: string, branchId: string): Promise<PrunePreview> {
    return this.mutate(async () => (await this.planPrune(workspaceId, branchId)).preview);
  }

  pruneUnused(workspaceId: string, branchId: string, token: string): Promise<PruneResult> {
    return this.mutate(async () => {
      const plan = await this.planPrune(workspaceId, branchId);
      if (plan.preview.token !== token) throw new Error("The space changed. Review the prune preview again.");
      let worktrees = 0;
      for (const { branch, oid } of plan.worktrees) {
        if (await this.prune(branch, plan.workspace, undefined, oid)) worktrees++;
      }
      const orphaned = this.orphaned(plan.workspace, this.snapshot(true), new Set());
      if (orphaned.branches.length || orphaned.turns.length) {
        const entry: JournalEntry = { mode: "prune", id: randomUUID(), repo: plan.workspace, pruned: orphaned };
        this.store.begin(entry);
        await this.reconcile(entry);
        this.changed();
      }
      return { worktrees, checkpoints: orphaned.turns.length };
    });
  }

  private winner(branchId: string, expected?: string): { branch: Branch; workspace: Workspace; baseline: Turn; tip: Turn } {
    const branch = required(this.store.branch(branchId), "Branch");
    this.checkBranchOpen(branch);
    if (expected && expected !== branch.tipId) throw new Error("The branch advanced since the preview. Open a new preview.");
    if (this.runs.has(branchId) || this.agentRuns.has(branchId)) throw new Error("Wait for the branch run to finish first");
    const workspace = required(this.store.workspace(branch.workspaceId), "Workspace");
    const baseline = required(this.store.turn(workspace.rootTurnId), "Task baseline");
    const tip = required(this.store.turn(branch.tipId), "Branch tip");
    return { branch, workspace, baseline, tip };
  }

  previewApply(branchId: string, live = false): Promise<ApplyPreview> {
    return this.mutate(async () => {
      if (live) await this.captureEdits(branchId);
      const { workspace, baseline, tip } = this.winner(branchId);
      return { turnId: tip.id, source: workspace.root,
        ...await git.previewApply(workspace, baseline.oid, tip.oid, this.scratch) };
    });
  }

  private async pruneWinner(branch: Branch, workspace: Workspace, tip: Turn): Promise<{ pruned: boolean; warning?: string }> {
    if (!branch.path || this.interactive.has(branch.id)) return { pruned: false };
    try {
      if (!await this.prune(branch, workspace, await git.treeOf(workspace, tip.oid))) {
        return { pruned: false, warning: "The managed worktree still contains unrecorded edits." };
      }
      return { pruned: true };
    } catch (error) {
      return { pruned: false, warning: `Managed worktree cleanup failed: ${errorMessage(error)}` };
    }
  }

  apply(branchId: string, expected: string, live = false): Promise<ApplyResult> {
    return this.mutate(async () => {
      if (live) await this.captureEdits(branchId);
      const { branch, workspace, baseline, tip } = this.winner(branchId, expected);
      const paths = await git.applyChanges(workspace, baseline.oid, tip.oid, this.scratch);
      if (!paths.length) return { paths, pruned: false };
      return { paths, ...await this.pruneWinner(branch, workspace, tip) };
    });
  }

  exportBranch(branchId: string, expected: string, name: string, live = false): Promise<ExportResult> {
    return this.mutate(async () => {
      if (live) await this.captureEdits(branchId);
      const { branch, workspace, baseline, tip } = this.winner(branchId, expected);
      const exported = await git.exportChanges(workspace, baseline.oid, tip.oid, this.scratch, name);
      return { ...exported, ...await this.pruneWinner(branch, workspace, tip) };
    });
  }

  // Phase 1 uses this runner to exercise process ownership and disk spooling with a fixture.
  startRun(branchId: string, executable: string, args: string[]): Promise<void> {
    return this.mutate(async () => {
      const branch = required(this.store.branch(branchId), "Branch");
      this.checkBranchOpen(branch);
      if (!branch.path) throw new Error("This branch has no worktree");
      if (this.runs.has(branchId) || this.agentRuns.has(branchId) || this.interactive.has(branchId)) {
        throw new Error("This branch is already running");
      }
      const turn = required(this.store.turn(branch.tipId), "Turn");
      const logPath = join(this.logs, `${randomUUID()}.log`);
      const log = await open(logPath, "wx", 0o600);
      try {
        const child = spawn(executable, args, { cwd: branch.path, detached: true, stdio: ["ignore", log.fd, log.fd] });
        const run: Run = { child, closed: Promise.resolve(), stopping: false };
        run.closed = new Promise(resolve => {
          child.once("error", () => {});
          child.once("close", (code) => {
            if (!run.stopping) {
              this.runs.delete(branchId);
              this.store.putBranch({ ...branch, status: code === 0 ? "done" : "error" });
              this.changed(branch.id);
            }
            resolve();
          });
        });
        this.runs.set(branchId, run);
        this.store.transaction(() => {
          this.store.putBranch({ ...branch, status: "running" });
          this.store.putTurn({ ...turn, logPath });
        });
        this.changed();
      } finally {
        await log.close();
      }
    });
  }

  private async stopRun(branchId: string): Promise<void> {
    const run = this.runs.get(branchId);
    if (!run) return;
    run.stopping = true;
    if (run.child.pid) signalGroup(run.child.pid, "SIGTERM");
    await Promise.race([run.closed, delay(250, undefined, { ref: false })]);
    if (run.child.pid) signalGroup(run.child.pid, "SIGKILL");
    await run.closed;
    this.runs.delete(branchId);
    const branch = required(this.store.branch(branchId), "Branch");
    this.store.putBranch({ ...branch, status: "done" });
    this.changed(branch.id);
  }

  private abortJob(job: AgentJob): void {
    job.controller.abort();
    for (const permission of job.permissions.values()) permission.settle(null);
    job.permissions.clear();
  }

  async cancel(branchId: string): Promise<void> {
    const job = await this.mutate(async () => {
      const active = this.agentRuns.get(branchId);
      if (active) this.abortJob(active);
      else await this.stopRun(branchId);
      return active;
    });
    await job?.completion;
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.watches?.close();
    await this.queue;
    const jobs = [...this.agentRuns.values()];
    for (const job of jobs) this.abortJob(job);
    await Promise.allSettled(jobs.map(job => job.completion));
    await Promise.all([...this.runs.keys()].map(id => this.stopRun(id)));
    await Promise.allSettled([...this.pendingPatches.values()]);
    this.store.close();
  }
}
