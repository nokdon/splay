import { DatabaseSync } from "node:sqlite";
import type { AgentSession, Branch, Repository, Snapshot, Turn, ViewState, Workspace } from "./types";

export interface JournalEntry {
  id: string;
  mode: "create" | "delete" | "prune" | "close-space";
  repo: Repository;
  path?: string;
  ref?: string;
  contextFile?: string;
  branchId?: string;
  workspaceId?: string;
  pruneTree?: string;
  unusedAt?: string;
  pruned?: { workspaceId: string; branches: string[]; turns: { id: string; oid: string }[] };
  forked?: Branch;
}

function decode<T>(row: Record<string, unknown> | undefined): T | undefined {
  return row ? JSON.parse(String(row.data)) as T : undefined;
}

function mergeViewFields<T>(saved: Record<string, T>, previous: Record<string, T>, next: Record<string, T>): Record<string, T> {
  const merged = { ...saved };
  for (const [key, value] of Object.entries(next)) {
    if (JSON.stringify(value) !== JSON.stringify(previous[key])) merged[key] = value;
  }
  return merged;
}

export class Store {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    this.db = new DatabaseSync(path);
    this.db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS workspaces (
        id TEXT PRIMARY KEY, root TEXT NOT NULL, name TEXT NOT NULL, data TEXT NOT NULL, UNIQUE(root, name)
      );
      CREATE TABLE IF NOT EXISTS branches (
        id TEXT PRIMARY KEY, fork_turn TEXT NOT NULL, from_branch TEXT, data TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS branches_fork ON branches(fork_turn);
      CREATE TABLE IF NOT EXISTS turns (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS journal (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS view_state (id INTEGER PRIMARY KEY CHECK(id = 1), data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS session_anchors (id TEXT PRIMARY KEY, turn_id TEXT);
    `);
  }

  close(): void {
    this.db.close();
  }

  transaction<T>(callback: () => T): T {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const result = callback();
      this.db.exec("COMMIT");
      return result;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  workspace(id: string): Workspace | undefined {
    return decode(this.db.prepare("SELECT data FROM workspaces WHERE id = ?").get(id));
  }

  workspaces(): Workspace[] {
    return this.db.prepare("SELECT data FROM workspaces ORDER BY rowid").all().map(row => decode<Workspace>(row)!);
  }

  findWorkspace(root: string, name: string): Workspace | undefined {
    return decode(this.db.prepare("SELECT data FROM workspaces WHERE root = ? AND name = ?").get(root, name));
  }

  defaultWorkspace(root: string): Workspace | undefined {
    return decode(this.db.prepare("SELECT data FROM workspaces WHERE root = ? ORDER BY name != 'main', rowid LIMIT 1").get(root));
  }

  taskNames(root: string): Set<string> {
    return new Set(this.db.prepare("SELECT name FROM workspaces WHERE root = ?").all(root).map(row => String(row.name)));
  }

  putWorkspace(workspace: Workspace): void {
    this.db.prepare(`INSERT INTO workspaces VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET name = excluded.name, data = excluded.data`)
      .run(workspace.id, workspace.root, workspace.name, JSON.stringify(workspace));
  }

  branch(id: string): Branch | undefined {
    return decode(this.db.prepare("SELECT data FROM branches WHERE id = ?").get(id));
  }

  branches(): Branch[] {
    return this.db.prepare("SELECT data FROM branches ORDER BY rowid").all().map(row => decode<Branch>(row)!);
  }

  branchNames(workspaceId: string): Set<string> {
    const rows = this.db.prepare(`SELECT json_extract(data, '$.name') AS name FROM branches
      WHERE json_extract(data, '$.workspaceId') = ? AND json_extract(data, '$.path') IS NOT NULL`).all(workspaceId);
    return new Set(rows.map(row => String(row.name)));
  }

  forkContinuation(turnId: string): string | undefined {
    const row = this.db.prepare("SELECT from_branch FROM branches WHERE fork_turn = ? AND from_branch IS NOT NULL LIMIT 1")
      .get(turnId);
    return row ? String(row.from_branch) : undefined;
  }

  putBranch(branch: Branch): void {
    this.db.prepare(`INSERT INTO branches VALUES (?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data`)
      .run(branch.id, branch.forkTurnId, branch.fromBranchId, JSON.stringify(branch));
  }

  turn(id: string): Turn | undefined {
    return decode(this.db.prepare("SELECT data FROM turns WHERE id = ?").get(id));
  }

  turnMetadata(id: string): Turn | undefined {
    return decode(this.db.prepare("SELECT json_remove(data, '$.agent') AS data FROM turns WHERE id = ?").get(id));
  }

  firstPrompt(branchId: string): string | undefined {
    const row = this.db.prepare(`SELECT coalesce(json_extract(data, '$.agent.prompt'), json_extract(data, '$.label')) AS prompt
      FROM turns WHERE json_extract(data, '$.branchId') = ?
        AND (json_type(data, '$.agent') = 'object' OR json_type(data, '$.dialogue') = 'object')
      ORDER BY rowid LIMIT 1`).get(branchId);
    return typeof row?.prompt === "string" ? row.prompt : undefined;
  }

  putTurn(turn: Turn): void {
    this.db.prepare(`INSERT INTO turns VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data`).run(turn.id, JSON.stringify(turn));
  }

  removePruned(branches: string[], turns: { id: string }[], workspaceId?: string): void {
    const removed = new Set(turns.map(turn => turn.id));
    const deleteTurn = this.db.prepare("DELETE FROM turns WHERE id = ?");
    const deleteAnchor = this.db.prepare("DELETE FROM session_anchors WHERE turn_id = ?");
    const deleteBranch = this.db.prepare("DELETE FROM branches WHERE id = ?");
    for (const id of removed) {
      deleteAnchor.run(id);
      deleteTurn.run(id);
    }
    for (const id of branches) deleteBranch.run(id);
    if (workspaceId) this.db.prepare("DELETE FROM workspaces WHERE id = ?").run(workspaceId);
    const view = decode<ViewState>(this.db.prepare("SELECT data FROM view_state WHERE id = 1").get());
    if (!view) return;
    const gone = new Set(branches);
    for (const [space, position] of Object.entries(view.positions)) {
      if (gone.has(position.branchId) || removed.has(position.turnId)) delete view.positions[space];
    }
    if (workspaceId) {
      delete view.positions[workspaceId];
      delete view.spaceViews?.[workspaceId];
      if (view.workspaceId === workspaceId) view.workspaceId = "";
    }
    for (const [parent, child] of Object.entries(view.lastChild)) {
      if (removed.has(parent) || removed.has(child)) delete view.lastChild[parent];
    }
    for (const key of Object.keys(view.offsets)) {
      if (removed.has(key.slice(key.lastIndexOf(":") + 1))) delete view.offsets[key];
    }
    this.saveView(view);
  }

  sessionAnchor(session: AgentSession): string | undefined {
    const row = this.db.prepare("SELECT turn_id FROM session_anchors WHERE id = ?")
      .get(`${session.agent}:${session.id}`);
    return typeof row?.turn_id === "string" ? row.turn_id : undefined;
  }

  putSessionAnchor(session: AgentSession, turnId: string | null): void {
    this.db.prepare(`INSERT INTO session_anchors VALUES (?, ?)
      ON CONFLICT(id) DO UPDATE SET turn_id = excluded.turn_id`).run(`${session.agent}:${session.id}`, turnId);
  }

  journalEntries(): JournalEntry[] {
    return this.db.prepare("SELECT data FROM journal ORDER BY rowid").all().map(row => decode<JournalEntry>(row)!);
  }

  begin(entry: JournalEntry): void {
    this.db.prepare("INSERT INTO journal VALUES (?, ?)").run(entry.id, JSON.stringify(entry));
  }

  updateJournal(entry: JournalEntry): void {
    this.db.prepare("UPDATE journal SET data = ? WHERE id = ?").run(JSON.stringify(entry), entry.id);
  }

  finish(id: string): void {
    this.db.prepare("DELETE FROM journal WHERE id = ?").run(id);
  }

  view(): ViewState | undefined {
    return decode(this.db.prepare("SELECT data FROM view_state WHERE id = 1").get());
  }

  saveView(view: ViewState, previous?: ViewState): void {
    const saved = previous ? this.view() : undefined;
    if (previous && saved) view = {
      workspaceId: view.workspaceId === previous.workspaceId ? saved.workspaceId : view.workspaceId,
      sidebar: view.sidebar === previous.sidebar ? saved.sidebar : view.sidebar,
      positions: mergeViewFields(saved.positions, previous.positions, view.positions),
      offsets: mergeViewFields(saved.offsets, previous.offsets, view.offsets),
      lastChild: mergeViewFields(saved.lastChild, previous.lastChild, view.lastChild),
      spaceViews: mergeViewFields(saved.spaceViews ?? {}, previous.spaceViews ?? {}, view.spaceViews ?? {}),
    };
    this.db.prepare(`INSERT INTO view_state VALUES (1, ?)
      ON CONFLICT(id) DO UPDATE SET data = excluded.data`).run(JSON.stringify(view));
  }

  snapshot(revision: number, metadata = false): Snapshot {
    const turns = this.db.prepare(metadata
      ? "SELECT json_remove(data, '$.agent') AS data FROM turns ORDER BY rowid"
      : "SELECT data FROM turns ORDER BY rowid");
    return {
      revision,
      workspaces: this.workspaces(),
      branches: this.branches(),
      turns: turns.all().map(row => decode<Turn>(row)!),
      view: this.view() ?? null,
    };
  }
}
