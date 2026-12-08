import { createHash, randomUUID } from "node:crypto";
import { lstat, mkdir, open, readdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { spawn, type ChildProcess } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import * as git from "./git";
import { Store, type JournalEntry } from "./store";
import type { Branch, PatchSource, Repository, Snapshot, Turn, ViewState, Workspace } from "./types";
import { errorMessage } from "./types";

interface Run {
  child: ChildProcess;
  closed: Promise<void>;
  stopping: boolean;
}

function required<T>(value: T | undefined, what: string): T {
  if (!value) throw new Error(`${what} was not found`);
  return value;
}

function signalGroup(pid: number, signal: NodeJS.Signals): void {
  try {
    process.kill(-pid, signal);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ESRCH") throw error;
  }
}

export class Engine {
  readonly store: Store;
  private readonly scratch: string;
  private readonly patches: string;
  private readonly logs: string;
  private readonly pendingPatches = new Map<string, Promise<void>>();
  private readonly runs = new Map<string, Run>();
  private queue: Promise<unknown> = Promise.resolve();
  private revision = 0;
  private closing = false;

  constructor(state: string, private readonly onChange: (revision: number) => void = () => {}) {
    this.store = new Store(join(state, "splay.sqlite"));
    this.scratch = join(state, "scratch");
    this.patches = join(state, "patches");
    this.logs = join(state, "logs");
  }

  async recover(): Promise<void> {
    await Promise.all([this.scratch, this.patches, this.logs].map(path => mkdir(path, { mode: 0o700, recursive: true })));
    for (const entry of this.store.journalEntries()) await this.reconcile(entry);
    for (const name of await readdir(this.scratch)) {
      if (name.startsWith("index-")) await rm(join(this.scratch, name), { recursive: true, force: true });
    }
    for (const branch of this.store.snapshot(this.revision).branches) {
      if (branch.status === "running") this.store.putBranch({ ...branch, status: "error" });
    }
  }

  private changed(): void {
    this.onChange(++this.revision);
  }

  private mutate<T>(callback: () => Promise<T>): Promise<T> {
    if (this.closing) return Promise.reject(new Error("Splay is shutting down"));
    const result = this.queue.then(callback);
    this.queue = result.catch(() => {});
    return result;
  }

  private async reconcile(entry: JournalEntry): Promise<void> {
    if (entry.path) await git.removeWorktree(entry.repo, entry.path);
    if (entry.ref) await git.unpin(entry.repo, entry.ref);
    this.store.transaction(() => {
      if (entry.mode === "delete") {
        const branch = required(this.store.branch(entry.branchId!), "Branch");
        this.store.putBranch({ ...branch, path: null, status: "removed" });
      }
      this.store.finish(entry.id);
    });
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

  snapshot(): Snapshot {
    return this.store.snapshot(this.revision);
  }

  saveView(view: ViewState): void {
    this.store.saveView(view);
  }

  attach(directory: string, name = "main"): Promise<Workspace> {
    return this.mutate(async () => {
      const repo = await git.inspectRepository(directory);
      const existing = this.store.findWorkspace(repo.root, name);
      if (existing) return existing;

      const workspace: Workspace = {
        ...repo, id: randomUUID(), rootTurnId: randomUUID(), mainBranchId: randomUUID(), name,
      };
      const branch: Branch = {
        id: workspace.mainBranchId, workspaceId: workspace.id, fromBranchId: null,
        forkTurnId: workspace.rootTurnId, tipId: workspace.rootTurnId, name: "main",
        path: join(repo.pool, workspace.mainBranchId), status: "done",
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
        return workspace;
      });
    });
  }

  fork(turnId: string, fromBranchId: string): Promise<Branch> {
    return this.mutate(async () => {
      const turn = required(this.store.turn(turnId), "Turn");
      const workspace = required(this.store.workspace(turn.workspaceId), "Workspace");
      const from = required(this.store.branch(fromBranchId), "Branch");
      if (from.workspaceId !== workspace.id) throw new Error("Branch and turn are from different workspaces");
      const id = randomUUID();
      const branch: Branch = {
        id, workspaceId: workspace.id, fromBranchId: this.store.forkContinuation(turnId) ?? fromBranchId,
        forkTurnId: turnId, tipId: turnId, name: `fork ${id.slice(0, 6)}`,
        path: join(workspace.pool, id), status: "done",
      };
      const entry: JournalEntry = { id: randomUUID(), mode: "create", repo: workspace, path: branch.path! };
      return this.withJournal(entry, async () => {
        await git.addWorktree(workspace, branch.path!, turn.oid);
        await git.hydrate(workspace.root, branch.path!, process.env.SPLAY_HYDRATE === "copy");
        this.store.transaction(() => {
          this.store.putBranch(branch);
          this.store.finish(entry.id);
        });
        this.changed();
        return branch;
      });
    });
  }

  checkpoint(branchId: string, label: string): Promise<Turn> {
    return this.mutate(async () => {
      const branch = required(this.store.branch(branchId), "Branch");
      if (!branch.path) throw new Error("This branch has no worktree");
      if (this.runs.has(branchId)) throw new Error("Wait for the current run before recording a checkpoint");
      const parent = required(this.store.turn(branch.tipId), "Parent turn");
      const workspace = required(this.store.workspace(branch.workspaceId), "Workspace");
      const turnId = randomUUID();
      const ref = git.turnRef(workspace.id, turnId);
      const entry: JournalEntry = { id: randomUUID(), mode: "create", repo: workspace, ref };
      return this.withJournal(entry, async () => {
        const oid = await git.checkpoint(branch.path!, this.scratch, parent.oid);
        await git.pin(workspace, ref, oid);
        const { path: diffPath } = await this.cachePatch(workspace, parent.oid, oid);
        const turn: Turn = {
          id: turnId, workspaceId: workspace.id, branchId, parentId: parent.id, oid,
          depth: parent.depth + 1, label: label.trim() || `Checkpoint ${parent.depth + 1}`, logPath: null, diffPath,
        };
        this.store.transaction(() => {
          this.store.putTurn(turn);
          this.store.putBranch({ ...branch, tipId: turn.id, status: "done" });
          this.store.finish(entry.id);
        });
        this.changed();
        return turn;
      });
    });
  }

  async patch(turnId: string): Promise<PatchSource> {
    const turn = required(this.store.turn(turnId), "Turn");
    const workspace = required(this.store.workspace(turn.workspaceId), "Workspace");
    const parent = turn.parentId ? required(this.store.turn(turn.parentId), "Parent turn") : null;
    return this.cachePatch(workspace, parent?.oid ?? null, turn.oid);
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

  deleteBranch(branchId: string): Promise<void> {
    return this.mutate(async () => {
      const branch = required(this.store.branch(branchId), "Branch");
      if (!branch.path) return;
      const workspace = required(this.store.workspace(branch.workspaceId), "Workspace");
      await this.stopRun(branchId);
      const entry: JournalEntry = {
        id: randomUUID(), mode: "delete", repo: workspace, path: branch.path, branchId,
      };
      this.store.begin(entry);
      await this.reconcile(entry);
      this.changed();
    });
  }

  // Phase 1 uses this runner to exercise process ownership and disk spooling with a fixture.
  startRun(branchId: string, executable: string, args: string[]): Promise<void> {
    return this.mutate(async () => {
      const branch = required(this.store.branch(branchId), "Branch");
      if (!branch.path) throw new Error("This branch has no worktree");
      if (this.runs.has(branchId)) throw new Error("This branch is already running");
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
              this.changed();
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
    this.changed();
  }

  cancel(branchId: string): Promise<void> {
    return this.mutate(() => this.stopRun(branchId));
  }

  async close(): Promise<void> {
    this.closing = true;
    await this.queue;
    await Promise.all([...this.runs.keys()].map(id => this.stopRun(id)));
    await Promise.allSettled([...this.pendingPatches.values()]);
    this.store.close();
  }
}
