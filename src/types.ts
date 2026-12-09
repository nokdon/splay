import type { TerminalColors } from "./theme";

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
export type PaneProgram = AgentName | "shell";
export type AgentTransport = "jsonl" | "acp";
export type NotificationKind = "done" | "request";

export interface AgentNotice {
  agent: AgentName;
  sessionId: string;
  turnId: string;
  kind: NotificationKind;
  requestId?: string;
}

export interface BranchNotice {
  branchId: string;
  kind: NotificationKind | null;
}

export interface AgentEnvironment {
  path: string;
  cwd: string;
  nvmDir?: string;
  nvmBin?: string;
  npmPrefix?: string;
  pnpmHome?: string;
  voltaHome?: string;
  shell?: string;
  codexHome?: string;
  claudeHome?: string;
  agyHome?: string;
  locale?: Partial<Record<"LANG" | "LC_ALL" | "LC_CTYPE", string>>;
}

export interface DiffStat {
  added: number;
  deleted: number;
  files: number;
}

export interface PaneSize {
  cols: number;
  rows: number;
}

export interface PanePresentation extends PaneSize {
  colors?: TerminalColors;
}

export interface PaneInfo {
  branchId: string;
  program: PaneProgram;
  activity: "working" | "idle" | "attention" | "exited";
  exitCode?: number;
  previousExitCode?: number;
  exitError?: string;
  resumed?: boolean;
}

// Each run has an explicit cell width and optional synthesized SGR parameters.
export type CellRun = [text: string, width: number, sgr?: string];
export interface StyledLine { text: string; cells: CellRun[] }
export interface PaneCursor { x: number; y: number; shape: number }
export interface PaneFrame extends PaneSize {
  branchId: string;
  full?: true;
  lines: [row: number, cells: CellRun[]][];
  cursor: PaneCursor | null;
  mouseMotion: boolean;
}

export interface PaneMouse {
  x: number;
  y: number;
  button: number;
  released: boolean;
}

export interface PaneStart extends PanePresentation {
  branchId: string;
  program?: PaneProgram;
  prompt?: string;
  fresh?: boolean;
}

export interface NativeSession {
  agent: AgentName;
  id: string;
  cwd: string;
  home: string;
  path: string;
  version?: string;
  contextFile?: string;
  inherited?: { source: string; local: string };
}

export interface NativeBoundary {
  session: NativeSession;
  id: string;
  transcriptDigest?: string;
}

export type DialogueStatus = "complete" | "interrupted" | "failed" | "truncated" | "missing-reply" | "unverified";

export interface DialogueSource {
  session: NativeSession;
  key: string;
  turnId?: string;
}

export interface ContextGap {
  depth: number;
  agent: AgentName;
  reason: Exclude<DialogueStatus, "complete"> | "missing-archive" | "corrupt" | "ambiguous";
  retained: "none" | "prompt" | "partial";
}

export const contextGapReasons: Record<ContextGap["reason"], string> = {
  "missing-archive": "Archive missing", "missing-reply": "No reply was recorded", corrupt: "Corrupted archive or transcript",
  ambiguous: "Multiple transcript matches", interrupted: "Turn ended before completion", failed: "Agent request failed",
  truncated: "Reply truncated", unverified: "Reply completeness unverified",
};

export interface ContextReview {
  approval: string;
  gaps: ContextGap[];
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
  nameSource?: "automatic" | "prompt" | "manual";
  path: string | null;
  status: BranchStatus;
  live?: LiveTurn;
  program?: PaneProgram;
  lastAgent?: AgentName;
  contextFile?: string;
  session?: NativeSession;
  sessionUncertain?: boolean;
  changes?: DiffStat;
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
  dialogue?: { agent: AgentName; path: string; at: number; source?: DialogueSource };
  native?: NativeBoundary;
  codeUnverified?: boolean;
  changes?: DiffStat;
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
  sidebar?: boolean;
  spaceViews?: Record<string, { screen: "live" | "history" | "drawer"; mode: "full" | "diff" | "code" }>;
}

export interface Snapshot {
  revision: number;
  workspaces: Workspace[];
  branches: Branch[];
  turns: Turn[];
  view: ViewState | null;
}

// Only existing branches and their newly appended checkpoints can be patched.
export interface SnapshotUpdate {
  revision: number;
  branches: Branch[];
  turns: Turn[];
}

export const pageSize = 48;

export interface PatchSource {
  path: string;
  kind: "diff" | "log" | "reply" | "code";
  width?: number;
  snapshot?: { root: string; oid: string };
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

export interface PrunePreview {
  branches: { id: string; name: string }[];
  checkpoints: number;
  token: string;
}

export interface PruneResult { worktrees: number; checkpoints: number }

export interface RequestMap {
  hello: { params: { version: number; build: string }; result: { version: number; build: string } };
  attach: { params: { directory: string; name?: string; environment?: AgentEnvironment; newTask?: boolean }; result: Workspace };
  snapshot: { params: null | { metadata: true }; result: Snapshot };
  snapshotIfChanged: { params: { revision: number }; result: Snapshot | null };
  snapshotUpdates: { params: { revision: number }; result: Snapshot | SnapshotUpdate | null };
  fork: { params: { turnId: string; branchId: string; name?: string }; result: Branch };
  forkNative: { params: { turnId: string; branchId: string; name?: string }; result: Branch };
  forkWithContext: { params: { turnId: string; branchId: string; agent: AgentName; name?: string; approval?: string };
    result: Branch | ContextReview };
  forkCapability: { params: { turnId: string; branchId?: string }; result: { agent?: AgentName; reason?: string } };
  rename: { params: { branchId: string; name: string }; result: Branch };
  renameSpace: { params: { workspaceId: string; name: string }; result: Workspace };
  deleteSpace: { params: { workspaceId: string }; result: null };
  previewPrune: { params: { workspaceId: string; branchId: string }; result: PrunePreview };
  prune: { params: { workspaceId: string; branchId: string; token: string }; result: PruneResult };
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
  previewApply: { params: { branchId: string; live?: boolean }; result: ApplyPreview };
  apply: { params: { branchId: string; turnId: string; live?: boolean }; result: ApplyResult };
  export: { params: { branchId: string; turnId: string; name: string; live?: boolean }; result: ExportResult };
  fixture: { params: { branchId: string; lines: number; delay: number }; result: null };
  panes: { params: null; result: PaneInfo[] };
  paneOpen: { params: PaneStart & { replace?: boolean }; result: PaneInfo };
  paneFocus: { params: ({ branchId: string; watching?: boolean } & PanePresentation) | null; result: null };
  paneInput: { params: { branchId: string; data: string; paste?: boolean }; result: null };
  paneMouse: { params: { branchId: string; event: PaneMouse }; result: null };
  paneAttention: { params: { branchId: string; token: string; sessionId: string }; result: null };
  notifications: { params: null; result: { enabled: boolean; branches: BranchNotice[] } };
  toggleNotifications: { params: null; result: boolean };
  previewNotification: { params: { kind: NotificationKind; agent?: AgentName }; result: string };
  capture: { params: { branchId: string }; result: Turn };
  compareLive: { params: { from: string; to: string }; result: PatchSource };
}

export function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
