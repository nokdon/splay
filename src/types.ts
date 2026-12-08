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

export type AgentName = "claude" | "codex" | "agy";
export type AgentTransport = "jsonl" | "acp";

export interface AgentEnvironment {
  path: string;
  cwd: string;
  nvmDir?: string;
  nvmBin?: string;
  npmPrefix?: string;
  pnpmHome?: string;
  voltaHome?: string;
}

export interface AgentSession {
  agent: AgentName;
  transport: AgentTransport;
  id: string;
  cwd: string;
}

export interface AgentTurn {
  agent: AgentName;
  transport: AgentTransport;
  runId: string;
  prompt: string;
  reply: string;
  outcome: "completed" | "failed" | "cancelled";
  continuity: "new" | "resumed" | "forked" | "transcript";
  session?: AgentSession;
  error?: string;
  stdout: string;
  stderr: string;
  events: string;
  displayPath?: string;
  replyPath?: string;
}

export interface Approval {
  id: string;
  title: string;
  canAllow: boolean;
}

export interface LiveTurn {
  id: string;
  agent: AgentName;
  logPath: string;
  prompt?: string;
  startedAt?: number;
  displayPath?: string;
  replyPath?: string;
  approval?: Approval;
}

export type AgentEvent =
  | { type: "session"; id: string }
  | { type: "started" }
  | { type: "answer" | "reasoning" | "diagnostic"; text: string }
  | { type: "tool"; id: string; label: string; status: "running" | "done" | "error"; output?: string }
  | { type: "edit"; path: string; action: string }
  | { type: "finished"; ok: boolean; answer?: string; error?: string };

export interface Branch {
  id: string;
  workspaceId: string;
  fromBranchId: string | null;
  forkTurnId: string;
  tipId: string;
  name: string;
  path: string | null;
  status: BranchStatus;
  live?: LiveTurn;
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
  agent?: AgentTurn;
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
  kind: "diff" | "log" | "conversation";
  width?: number;
}

export interface RaceEntry {
  agent: AgentName;
  branch?: Branch;
  error?: string;
}

export interface ApplyPreview {
  turnId: string;
  source: string;
  paths: string[];
  conflicts: string[];
}

export interface ApplyResult {
  paths: string[];
  pruned: boolean;
  warning?: string;
}

export interface ExportResult {
  ref: string;
  oid: string;
  pruned: boolean;
  warning?: string;
}

export interface RequestMap {
  attach: { params: { directory: string; name?: string; environment?: AgentEnvironment }; result: Workspace };
  snapshot: { params: null; result: Snapshot };
  fork: { params: { turnId: string; branchId: string }; result: Branch };
  checkpoint: { params: { branchId: string; label: string }; result: Turn };
  patch: { params: { turnId: string }; result: PatchSource };
  compare: { params: { from: string; to: string }; result: PatchSource };
  view: { params: ViewState; result: null };
  delete: { params: { branchId: string }; result: null };
  cancel: { params: { branchId: string }; result: null };
  shutdown: { params: null; result: null };
  agents: { params: null; result: AgentName[] };
  prompt: { params: { branchId: string; agent: AgentName; prompt: string }; result: LiveTurn };
  race: { params: { branchId: string; turnId: string; agents: AgentName[]; prompt: string }; result: RaceEntry[] };
  permission: { params: { branchId: string; id: string; allow: boolean }; result: null };
  previewApply: { params: { branchId: string }; result: ApplyPreview };
  apply: { params: { branchId: string; turnId: string }; result: ApplyResult };
  export: { params: { branchId: string; turnId: string; name: string }; result: ExportResult };
  fixture: { params: { branchId: string; lines: number; delay: number }; result: null };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
