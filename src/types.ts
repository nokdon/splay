export interface Repository {
  root: string;
  gitDir: string;
  pool: string;
}

export interface Workspace extends Repository {
  id: string;
  name: string;
  rootTurnId: string;
  mainBranchId: string;
}

export type BranchStatus = "done" | "running" | "approval" | "error" | "removed";

export interface Branch {
  id: string;
  workspaceId: string;
  fromBranchId: string | null;
  forkTurnId: string;
  tipId: string;
  name: string;
  path: string | null;
  status: BranchStatus;
}

export interface Turn {
  id: string;
  workspaceId: string;
  branchId: string;
  parentId: string | null;
  oid: string;
  depth: number;
  label: string;
  logPath: string | null;
  diffPath?: string;
}

export interface Position {
  branchId: string;
  turnId: string;
  depth: number;
  forkTurnId: string | null;
}

export interface ViewState {
  workspaceId: string;
  positions: Record<string, Position>;
  offsets: Record<string, number>;
  lastChild: Record<string, string>;
}

export interface Snapshot {
  revision: number;
  workspaces: Workspace[];
  branches: Branch[];
  turns: Turn[];
  view: ViewState | null;
}

export interface PatchSource {
  path: string;
  kind: "diff" | "log";
}

export interface RequestMap {
  attach: { params: { directory: string; name?: string }; result: Workspace };
  snapshot: { params: null; result: Snapshot };
  fork: { params: { turnId: string; branchId: string }; result: Branch };
  checkpoint: { params: { branchId: string; label: string }; result: Turn };
  patch: { params: { turnId: string }; result: PatchSource };
  view: { params: ViewState; result: null };
  delete: { params: { branchId: string }; result: null };
  cancel: { params: { branchId: string }; result: null };
  shutdown: { params: null; result: null };
  fixture: { params: { branchId: string; lines: number; delay: number }; result: null };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
