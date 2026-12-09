import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, resolve } from "node:path";
import { loadOpaqueBackground, saveOpaqueBackground } from "./appearance";
import { blanks, cells, defaultBg, defaultFg, fit, paneStyle, sliceCells } from "./cells";
import { Composer } from "./composer";
import { readDialogue, replyLines } from "./dialogue";
import { Navigation } from "./navigation";
import { diffDocument, fileDocument, Pager, type Document } from "./pager";
import type { RenderLine } from "./page-worker";
import { TerminalScreen } from "./terminal";
import { ink } from "./theme";
import { cellWidth, ellipsis, safeText, wrapLine } from "./text";
import { contextGapReasons, errorMessage, type AgentName, type ApplyPreview, type Branch, type BranchNotice, type CellRun, type DiffStat,
  type NotificationKind, type PaneFrame, type PaneInfo, type PaneMouse, type PanePresentation, type PaneProgram,
  type Snapshot, type Turn, type ViewState, type Workspace } from "./types";
import type { Client } from "./wire";

const accentFg = ink.accent;
const attentionFg = ink.warning;
const addedFg = ink.success;
const removedFg = ink.danger;
const programNames: Record<PaneProgram, string> = { codex: "Codex", claude: "Claude Code", agy: "Antigravity", shell: "Shell" };
const selected = paneStyle + ";1";
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 0 });
const navMarker = "\x1b";
const sidebarColumns = 27;
const dividerColumns = 1;
const spinnerFrames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
type SpaceView = NonNullable<ViewState["spaceViews"]>[string];

interface Hit {
  x: number;
  y: number;
  width: number;
  action: () => void;
  context?: (x: number, y: number) => void;
}

interface WorktreeOffset { start: number; branchId: string }
interface WorktreeViewport extends WorktreeOffset {
  workspaceId: string;
  top: number;
  bottom: number;
  max: number;
}
interface SidebarFrame {
  rows: CellRun[][];
  hit: Hit[];
  worktrees?: WorktreeViewport;
}

interface Choice { label: string; detail?: string; group?: string; danger?: boolean; run: () => void }
interface Menu {
  kind: "menu";
  title: string;
  choices: () => Choice[];
  selected: number;
  hint?: string;
  details?: string[];
  filter?: Composer;
  placeholder?: string;
  anchor?: { x: number; y: number };
  toggle?: (index: number) => void;
  accept?: () => void;
}
interface Field {
  kind: "field";
  title: string;
  hint: string;
  editor: Composer;
  submit: (value: string) => void;
  multiline?: boolean;
}
interface Review { kind: "apply" | "export"; branch: Branch; preview: ApplyPreview }
interface DrawerDocument { document: Document; title: string; offset: number; review?: Review }
interface Frame extends Omit<PaneFrame, "lines"> { screen: CellRun[][] }

function editorKey(data: string): string {
  const keys: Record<string, string> = {
    "\r": "ENTER", "\n": "ENTER", "\x7f": "BACKSPACE", "\x08": "BACKSPACE",
    "\x01": "CTRL_A", "\x05": "CTRL_E",
    "\x1b[A": "UP", "\x1b[B": "DOWN", "\x1b[C": "RIGHT", "\x1b[D": "LEFT",
    "\x1bOA": "UP", "\x1bOB": "DOWN", "\x1bOC": "RIGHT", "\x1bOD": "LEFT",
    "\x1b[H": "HOME", "\x1b[F": "END", "\x1b[3~": "DELETE",
    "\x1b\r": "SHIFT_ENTER", "\x1b[13;2u": "SHIFT_ENTER", "\x1b[27;2;13~": "SHIFT_ENTER",
    "\x1b[5~": "PAGE_UP", "\x1b[6~": "PAGE_DOWN",
  };
  return keys[data] ?? data;
}

// A dialogue trail can omit plain checkpoints. Depths stay strictly increasing
// through inherited history, even on a branch shorter than the requested depth.
function indexAtDepth(trail: Turn[], depth: number): number {
  let lo = 0;
  let hi = trail.length;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (trail[mid].depth <= depth) lo = mid + 1;
    else hi = mid;
  }
  return lo - 1;
}

function visibleWindow(total: number, active: number, count: number): number {
  return Math.max(0, Math.min(total - count, active - Math.floor(count / 2)));
}

function padded(left: CellRun[], right: CellRun[], width: number, style: string): CellRun[] {
  return [...fit(left, Math.max(0, width - right.reduce((sum, run) => sum + run[1], 0)), style), ...right];
}

function spaceLabel(root: string, name: string): string {
  const repo = basename(root) || root;
  return safeText(name === "main" ? repo : `${repo} · ${name}`);
}

function fuzzyRank(text: string, input: string): number {
  const name = text.toLowerCase();
  const query = input.trim().toLowerCase();
  if (!query) return 0;
  const start = name.indexOf(query);
  if (start >= 0) return start;
  let next = 0;
  let cost = 200;
  for (const char of query) {
    if (char === " ") continue;
    const found = name.indexOf(char, next);
    if (found < 0) return Infinity;
    cost += (found - next) * 3 + (found && /[a-z0-9]/.test(name[found - 1]) ? 1 : 0);
    next = found + 1;
  }
  return cost;
}

interface TreeStroke {
  glyph: "│" | "├" | "└";
  bright: boolean;
  arm?: boolean;
}

type TreeTrack = TreeStroke | undefined;

interface WorktreeRow {
  branch: Branch;
  title: TreeTrack[];
  continuation: TreeTrack[];
}

const visibleTreeTracks = 4;

function visibleTracks(tracks: TreeTrack[], below = tracks): TreeTrack[] {
  if (tracks.length < visibleTreeTracks || (tracks.length === visibleTreeTracks && below.length <= visibleTreeTracks)) return tracks;
  // Deeper levels share the final column. Match the junction to the strokes below it in that column.
  const last = visibleTreeTracks - 1;
  const folded = tracks.slice(last);
  const arm = tracks.at(-1)?.arm;
  const bright = folded.some(track => track?.bright);
  const tail: TreeTrack = arm !== undefined ? { glyph: below.slice(last).some(Boolean) ? "├" : "└", bright, arm }
    : folded.some(Boolean) ? { glyph: "│", bright } : undefined;
  return [...tracks.slice(0, last), tail];
}

function worktreeTree(branches: Branch[], activeId?: string): WorktreeRow[] {
  const byId = new Map(branches.map(branch => [branch.id, branch]));
  const lineage = new Set<string>();
  for (let branch = activeId ? byId.get(activeId) : undefined; branch && !lineage.has(branch.id);
    branch = branch.fromBranchId ? byId.get(branch.fromBranchId) : undefined) {
    lineage.add(branch.id);
  }
  const children = new Map<string | null, Branch[]>();
  for (const branch of branches) {
    const parent = branch.fromBranchId && byId.has(branch.fromBranchId) ? branch.fromBranchId : null;
    const siblings = children.get(parent) ?? [];
    siblings.push(branch);
    children.set(parent, siblings);
  }
  const rows: WorktreeRow[] = [];
  function append(parent: string | null, stems: TreeTrack[]): void {
    const siblings = children.get(parent) ?? [];
    const path = siblings.findIndex(branch => lineage.has(branch.id));
    siblings.forEach((branch, index) => {
      const more = index < siblings.length - 1;
      const onPath = lineage.has(branch.id);
      const title: TreeTrack[] = parent ? [...stems, { glyph: more ? "├" : "└", bright: path >= index, arm: onPath }] : [];
      const below: TreeTrack[] = parent ? [...stems, more ? { glyph: "│", bright: path > index } : undefined] : [];
      const nested = children.get(branch.id);
      const continuation: TreeTrack[] = nested?.length
        ? [...below, { glyph: "│", bright: onPath && branch.id !== activeId }] : below;
      rows.push({ branch, title: visibleTracks(title, continuation), continuation: visibleTracks(continuation) });
      append(branch.id, below);
    });
  }
  append(null, []);
  return rows;
}

function treeRuns(tracks: TreeTrack[], style: string, bright: string): CellRun[] {
  const runs: CellRun[] = [blanks(2, style)];
  for (const track of tracks) {
    if (!track) runs.push(blanks(2, style));
    else {
      runs.push([track.glyph, 1, track.bright ? bright : paneStyle]);
      runs.push(track.arm === undefined ? blanks(1, style) : ["─", 1, track.arm ? bright : paneStyle]);
    }
  }
  return runs;
}

type Palette = TerminalScreen["palette"];
const contentCache = new WeakMap<RenderLine, { width: number; palette: Palette; runs: CellRun[] }>();

function contentRow(line: RenderLine | undefined, width: number, palette: Palette): CellRun[] {
  const cached = line && contentCache.get(line);
  if (cached?.width === width && cached.palette === palette) return cached.runs;
  const tone = line?.tone;
  const bg = tone === "addition" ? palette.addition : tone === "deletion" ? palette.deletion : defaultBg;
  const surface = `${defaultFg};${bg}`;
  const plain = tone === "addition" ? `${addedFg};${bg}` : tone === "deletion" ? `${removedFg};${bg}` : surface;
  const prefix = [blanks(1, surface)];
  if (line?.old !== undefined || line?.next !== undefined) {
    const number = (value: number | undefined) => (value === undefined ? "" : String(value)).padStart(4);
    const gutter = `${number(line.old)} ${number(line.next)} │ `;
    prefix.push([gutter, gutter.length, palette.secondary(bg)]);
  }
  const text = line?.cells ?? (line?.spans ?? []).map(span => cells(span.text, span.sgr ? plain + ";" + span.sgr : plain));
  const runs = fit([...prefix, ...text], width, surface);
  if (line) contentCache.set(line, { width, palette, runs });
  return runs;
}

const statsCache = new WeakMap<DiffStat, { muted: string; runs: CellRun[] }>();

function stats(changes: DiffStat | undefined, muted: string): CellRun[] {
  if (!changes?.files) return [];
  const cached = statsCache.get(changes);
  if (cached?.muted === muted) return cached.runs;
  const runs: CellRun[] = [];
  if (changes.added) runs.push(cells("+" + compact.format(changes.added), `${addedFg};${defaultBg}`));
  if (changes.added && changes.deleted) runs.push(blanks(1, muted));
  if (changes.deleted) runs.push(cells("-" + compact.format(changes.deleted), `${removedFg};${defaultBg}`));
  if (!runs.length) runs.push(cells(`${changes.files}f`, muted));
  statsCache.set(changes, { muted, runs });
  return runs;
}

export async function runTui(client: Client, snapshot: Snapshot, workspaceId: string, prefer?: PaneProgram,
  forceOpaque = false): Promise<void> {
  const updates: BranchNotice[] = [];
  client.onNotification = update => updates.push(update);
  const [initial, savedOpaque, notifications] = await Promise.all([client.call("panes", null).catch(error => {
    if (errorMessage(error) === "Unknown daemon command") {
      throw new Error("The running daemon predates PTY support. Detach from any active work first, then run splay --shutdown and relaunch.");
    }
    throw error;
  }), forceOpaque ? Promise.resolve(true) : loadOpaqueBackground(), client.call("notifications", null)]);
  const notificationsByBranch = new Map<string, NotificationKind>();
  let soundsEnabled = notifications.enabled;
  function updateNotification({ branchId, kind }: BranchNotice): void {
    if (kind) notificationsByBranch.set(branchId, kind);
    else notificationsByBranch.delete(branchId);
  }
  for (const update of [...notifications.branches, ...updates]) updateNotification(update);
  const nav = new Navigation(snapshot, workspaceId);
  const infos = new Map(initial.map(info => [info.branchId, info]));
  const frames = new Map<string, Frame>();
  const opening = new Set<string>();
  const failed = new Map<string, string>();
  let queued: { branchId: string; keys: { data: string; paste?: boolean }[]; size: number } | undefined;
  let terminalFocused = true;
  let focus: { branchId: string; watching: boolean } & PanePresentation | undefined;
  let sidebar = snapshot.view?.sidebar !== false;
  let drawer = false;
  let drawerDirection: -1 | 1 = -1;
  let checkpointWindow: { trail: Turn[]; size: number; start: number } | undefined;
  const checkpointRows = new WeakMap<Turn, { width: number; normal: CellRun[]; active: CellRun[] }>();
  let opaque = savedOpaque;
  let history = false;
  let historyDirection: -1 | 1 = -1;
  let historyMode: SpaceView["mode"] = "full";
  let historyLastOffset: number | undefined;
  const dialogueTrails = new WeakMap<Turn[], Turn[]>();
  let overlay: Menu | Field | undefined;
  let alternate: DrawerDocument | undefined;
  let brief = "";
  let noticeTimer: NodeJS.Timeout | undefined;
  let viewTimer: NodeJS.Timeout | undefined;
  let animation: NodeJS.Timeout | undefined;
  let spinner = 0;
  let redraw: NodeJS.Immediate | undefined;
  let stopped = false;
  let exitError: unknown;
  let treeAt = 0;
  let treeSize = 0;
  let hit: Hit[] = [];
  const sidebars = new Map<string, SidebarFrame>();
  const worktreeOffsets = new Map<string, WorktreeOffset>();
  let visibleWorktrees: WorktreeViewport | undefined;
  let paintedTurn: { region: string; key: string } | undefined;
  let paneInfoRevision = 0;
  let revision = snapshot.revision;
  let refreshing: Promise<void> | undefined;
  let dirty = false;
  let pending = false;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const refreshTerminal = () => { syncFocus(); schedule(); };
  const terminal = new TerminalScreen(handleKey, handleMouse, refreshTerminal, () => {
    muted = terminal.palette.secondary(defaultBg);
    sidebars.clear();
    refreshTerminal();
  });
  let muted = terminal.palette.secondary(defaultBg);
  terminal.setOpaque(opaque);
  const pager = new Pager(client, error => { if (error) notice(error); else schedule(); });

  function geometry() {
    const { width, height } = terminal.dimensions();
    const left = sidebar && width >= sidebarColumns + dividerColumns + 28 && height >= 8 ? sidebarColumns + dividerColumns : 0;
    return { width, height, left, cols: Math.min(512, Math.max(2, width - left)), rows: Math.min(200, Math.max(1, height - 1)) };
  }

  function schedule(): void {
    if (!redraw && !stopped) redraw = setImmediate(() => {
      redraw = undefined;
      draw();
    });
  }

  function notice(text: string): void {
    brief = safeText(text);
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { brief = ""; schedule(); }, 4200).unref();
    schedule();
  }

  function saveSoon(): void {
    rememberSpace();
    clearTimeout(viewTimer);
    viewTimer = setTimeout(() => { void client.call("view", nav.state).catch(() => {}); }, 140).unref();
  }

  function rememberSpace(): void {
    if (!nav.hasSpace) return;
    nav.state.spaceViews ??= {};
    nav.state.spaceViews[nav.workspace.id] = { screen: drawer ? "drawer" : history ? "history" : "live", mode: historyMode };
  }

  function command(action: () => Promise<unknown>, onError = notice): void {
    if (pending) return;
    pending = true;
    void action().catch(error => onError(errorMessage(error))).finally(() => {
      pending = false;
      schedule();
    });
  }

  function document(): Document {
    return alternate?.document ?? diffDocument(nav.turn);
  }

  function afterNav(): void {
    brief = "";
    overlay = undefined;
    alternate = undefined;
    saveSoon();
    syncFocus();
    schedule();
  }

  function switchBranch(id: string): void {
    if (id === nav.branch.id) return;
    nav.selectBranch(id, true, history);
    selectHistoryDepth();
    afterNav();
  }

  function switchSpace(id: string): void {
    rememberSpace();
    nav.selectWorkspace(id);
    restoreSpaceView();
    afterNav();
  }

  function restoreSpaceView(): void {
    const view = nav.hasSpace ? nav.state.spaceViews?.[nav.state.workspaceId] : undefined;
    history = view?.screen === "history";
    drawer = view?.screen === "drawer";
    historyMode = view?.mode ?? "full";
    historyLastOffset = undefined;
  }

  function stepSpace(delta: -1 | 1): void {
    if (!nav.hasSpace) return;
    rememberSpace();
    nav.shiftWorkspace(delta);
    restoreSpaceView();
    afterNav();
  }

  function toggleDrawer(): void {
    overlay = undefined;
    drawer = !drawer;
    alternate = undefined;
    saveSoon();
    syncFocus();
    schedule();
  }

  function setOverlay(next?: Menu | Field): void {
    if (next) brief = "";
    overlay = next;
    syncFocus();
    schedule();
  }

  function sendInput(branchId: string, data: string, paste?: boolean): void {
    void client.call("paneInput", { branchId, data, paste }).catch(error => notice(errorMessage(error)));
  }

  async function openPane(branchId: string, program?: PaneProgram, prompt?: string, replace = false, fresh = false): Promise<void> {
    if (opening.has(branchId)) return;
    opening.add(branchId);
    failed.delete(branchId);
    schedule();
    try {
      const { cols, rows } = geometry();
      const info = await client.call("paneOpen", { branchId, program, prompt, replace, fresh, cols, rows, colors: terminal.colors });
      infos.set(branchId, info);
      paneInfoRevision++;
      if (queued?.branchId === branchId) {
        if (focus?.branchId === branchId) for (const key of queued.keys) sendInput(branchId, key.data, key.paste);
        queued = undefined;
      }
    } catch (error) {
      failed.set(branchId, errorMessage(error));
      if (queued?.branchId === branchId) queued = undefined;
      throw error;
    } finally {
      opening.delete(branchId);
      schedule();
    }
  }

  function syncFocus(): void {
    if (stopped) return;
    if (drawer || history || overlay || !nav.hasSpace || !nav.branch.path) {
      if (focus) {
        focus = undefined;
        void client.call("paneFocus", null).catch(error => notice(errorMessage(error)));
      }
      return;
    }
    const { cols, rows } = geometry();
    const next = { branchId: nav.branch.id, cols: Math.max(2, cols), rows, colors: terminal.colors, watching: terminalFocused };
    if (focus?.branchId !== next.branchId || focus.cols !== next.cols || focus.rows !== next.rows ||
        focus.colors !== next.colors || focus.watching !== next.watching) {
      focus = next;
      void client.call("paneFocus", next).catch(error => notice(errorMessage(error)));
    }
    if (!infos.has(next.branchId) && !opening.has(next.branchId) && !failed.has(next.branchId)) {
      const program = prefer;
      prefer = undefined;
      void openPane(next.branchId, program).catch(error => notice(errorMessage(error)));
    }
    prefer = undefined;
  }

  function reload(): Promise<void> {
    if (refreshing) { dirty = true; return refreshing; }
    refreshing = (async () => {
      do {
        dirty = false;
        const fresh = await client.call("snapshotUpdates", { revision }).catch(error => {
          if (errorMessage(error) === "Unknown daemon command") return client.call("snapshot", { metadata: true });
          throw error;
        });
        if (!fresh) continue;
        const space = nav.state.workspaceId;
        const id = nav.hasSpace ? nav.branch.id : undefined;
        const wasTip = nav.hasSpace && nav.turn.id === nav.branch.tipId;
        if ("workspaces" in fresh) nav.load(fresh);
        else nav.update(fresh);
        revision = fresh.revision;
        if (space !== nav.state.workspaceId) {
          restoreSpaceView();
          alternate = undefined;
          overlay = undefined;
        } else if (id && nav.hasSpace && nav.branch.id !== id) {
          history = drawer = false;
          alternate = undefined;
          overlay = undefined;
        } else if (!history && wasTip && id && nav.turn.id !== nav.branch.tipId) nav.selectBranch(id, true);
        syncFocus();
        schedule();
      } while (dirty);
    })().finally(() => { refreshing = undefined; });
    return refreshing;
  }

  function activeTab(): Branch[] {
    const siblings = nav.rail();
    return siblings.length > 1 ? siblings : nav.workspaceBranches().filter(branch => !!branch.path);
  }

  function stepBranch(delta: -1 | 1): void {
    if (nav.x(delta)) {
      selectHistoryDepth();
      afterNav();
      return;
    }
    const tabs = activeTab();
    const branch = tabs[tabs.findIndex(item => item.id === nav.branch.id) + delta];
    if (branch) switchBranch(branch.id);
  }

  function stepCheckpoint(delta: -1 | 1): void {
    drawerDirection = delta;
    nav.z(delta);
    alternate = undefined;
    saveSoon();
    schedule();
  }

  function historyTrail(): Turn[] {
    const trail = nav.trail();
    const cached = dialogueTrails.get(trail);
    if (cached) return cached;
    const dialogue = trail.filter(turn => !!turn.dialogue);
    const visible = dialogue.length ? dialogue : trail;
    dialogueTrails.set(trail, visible);
    return visible;
  }

  function historyIndex(trail: Turn[], turn: Turn): number {
    const index = indexAtDepth(trail, turn.depth);
    return trail[index]?.id === turn.id ? index : -1;
  }

  function selectHistoryDepth(): void {
    if (!history) return;
    const trail = historyTrail();
    const index = Math.max(0, indexAtDepth(trail, nav.position.depth));
    const turn = trail[index];
    if (turn) nav.selectCheckpoint(turn, true);
  }

  function returnLive(): void {
    history = false;
    drawer = false;
    overlay = undefined;
    alternate = undefined;
    nav.selectBranch(nav.branch.id, true);
    saveSoon();
    syncFocus();
    schedule();
  }

  function stepHistory(delta: -1 | 1): void {
    if (drawer) { stepCheckpoint(delta); return; }
    if (history) { moveHistory(delta); return; }
    if (delta > 0) return;
    const branch = nav.branch.id;
    // The daemon can commit the just-finished turn before its revision reaches the TUI.
    void reload().then(() => {
      if (!stopped && !drawer && !overlay && nav.hasSpace && nav.branch.id === branch) moveHistory(delta);
    }).catch(error => notice(errorMessage(error)));
  }

  function moveHistory(delta: -1 | 1): void {
    historyDirection = delta;
    const trail = historyTrail();
    const index = history ? historyIndex(trail, nav.turn) : trail.length;
    const next = index + delta;
    if (next >= trail.length) { returnLive(); return; }
    if (next < 0 || !trail[next]) return;
    history = true;
    nav.selectCheckpoint(trail[next]);
    overlay = undefined;
    alternate = undefined;
    historyLastOffset = undefined;
    saveSoon();
    syncFocus();
    schedule();
  }

  function historyScrollKey(): string {
    return `${historyMode === "full" ? "reply" : historyMode}:${nav.turn.id}`;
  }

  function scrollHistory(change: number): void {
    const key = historyScrollKey();
    const current = nav.state.offsets[key] ?? 0;
    nav.state.offsets[key] = Math.max(0, Math.min(historyLastOffset ?? current, current + change));
    saveSoon();
    schedule();
  }

  function scrollDiff(change: number): void {
    const doc = document();
    const end = pager.total(doc);
    const current = alternate?.offset ?? nav.offset;
    const useful = Math.max(1, geometry().height - 4);
    const next = Math.max(0, Math.min(end === undefined ? current : Math.max(0, end - useful), current + change));
    if (alternate) alternate.offset = next;
    else {
      nav.scroll(next);
      saveSoon();
    }
    schedule();
  }

  function addHit(x: number, y: number, width: number, action: () => void, context?: Hit["context"]): void {
    if (width > 0) hit.push({ x, y, width, action, context });
  }

  function activity(branch: Branch): { icon: string; color?: string; label?: PaneProgram; working: boolean; state: string } {
    const pane = infos.get(branch.id);
    const state = pane?.activity;
    const label = pane?.program ?? branch.program ?? branch.live?.agent;
    const notification = notificationsByBranch.get(branch.id);
    const attention = notification === "request" || state === "attention" || (!state && branch.status === "approval");
    const completed = !attention && notification === "done";
    const working = !attention && !completed && (state === "working" || (!state && branch.status === "running"));
    const failed = state === "exited" ? !!pane?.exitCode : !state && branch.status === "error";
    const exited = state === "exited" || failed;
    return { icon: attention ? "!" : completed ? "✓" : working ? spinnerFrames[spinner] : exited ? "×" : label === "shell" ? "›" : label ? "●" : "○",
      color: attention ? attentionFg : completed ? addedFg : working ? accentFg : failed ? removedFg : undefined, label, working,
      state: attention ? "attention" : completed ? "done" : working ? "working" : failed ? "failed" : exited ? "exited" : "idle" };
  }

  function tickSpinner(): void {
    if (animation || !nav.workspaceBranches().some(branch => branch.path && activity(branch).working)) return;
    animation = setTimeout(() => {
      animation = undefined;
      spinner = (spinner + 1) % spinnerFrames.length;
      schedule();
    }, 100).unref();
  }

  function sidebarFrame(height: number, width: number): Omit<SidebarFrame, "hit"> {
    if (!width) return { rows: Array.from({ length: height }, () => []) };
    const sidebarStyle = paneStyle;
    const inner = width - dividerColumns;
    const spaces = nav.tasks();
    const activeSpace = nav.state.workspaceId;
    const activeBranch = nav.hasSpace ? nav.branch.id : undefined;
    const worktrees = nav.workspaceBranches().filter(branch => !!branch.path);
    const branches = worktreeTree(worktrees, activeBranch);
    const rows = Array.from({ length: height }, () => [blanks(inner, sidebarStyle)]);
    const footer = height - 1;
    const stride = height >= 19 ? 3 : 2;
    const spacesCount = Math.min(spaces.length, Math.max(1, Math.floor((height - 6) * .42 / stride)));
    const divide = 1 + spacesCount * stride + Number(stride === 2);
    const metadata = muted;
    const lineage = `${terminal.palette.lineage};${defaultBg}`;
    const section = (y: number, label: string) => {
      if (y < footer) rows[y] = fit([cells("  " + label, `${metadata};1`)], inner, sidebarStyle);
    };
    section(0, "spaces");
    const start = visibleWindow(spaces.length, spaces.findIndex(space => space.id === activeSpace), spacesCount);
    for (const [i, space] of spaces.slice(start, start + spacesCount).entries()) {
      const y = 1 + i * stride;
      const active = space.id === activeSpace;
      const style = active ? selected : sidebarStyle;
      const branches = nav.workspaceBranches(space.id).filter(branch => branch.path);
      const count = branches.length;
      const countLabel = ` · ${count} ${count === 1 ? "branch" : "branches"}`;
      const repo = ellipsis(safeText(basename(space.root) || space.root), inner - 4 - countLabel.length);
      const attention = branches.some(branch => notificationsByBranch.get(branch.id) === "request");
      const completed = !attention && branches.some(branch => notificationsByBranch.get(branch.id) === "done");
      const mark = attention ? "!" : completed ? "✓" : active ? "●" : "○";
      const markStyle = attention ? `${attentionFg};${defaultBg}` : completed ? `${addedFg};${defaultBg}` : active ? `${accentFg};${defaultBg}` : metadata;
      const marker = cells((active ? "┃ " : "  ") + mark + " ", markStyle);
      rows[y] = fit([marker, cells(ellipsis(safeText(space.name), inner - 6), style)], inner, style);
      rows[y + 1] = fit([active ? cells("┃", `${accentFg};${defaultBg}`) : blanks(1),
        cells("  " + repo + countLabel, metadata)], inner, metadata);
      const context = (x: number, row: number) => spaceContext(space, { x, y: row });
      addHit(0, y, inner, () => switchSpace(space.id), context);
      addHit(0, y + 1, inner, () => switchSpace(space.id), context);
    }
    const splitStyle = `${defaultFg};${defaultBg};1`;
    const menu = cells("menu  ", splitStyle);
    rows[divide] = padded([cells("  + new", splitStyle)], [menu], inner, splitStyle);
    addHit(0, divide, inner - menu[1], addMenu);
    addHit(inner - menu[1], divide, menu[1], actionMenu);
    const title = divide + (stride === 3 ? 2 : 1);
    section(title, "worktrees");
    const available = Math.max(0, Math.floor((footer - title - 1 + stride - 2) / stride));
    const activeIndex = branches.findIndex(({ branch }) => branch.id === activeBranch);
    const saved = worktreeOffsets.get(activeSpace);
    const max = Math.max(0, branches.length - available);
    let from = saved?.start ?? visibleWindow(branches.length, activeIndex, available);
    if (saved && saved.branchId !== activeBranch && activeIndex >= 0) {
      from = Math.min(activeIndex, Math.max(activeIndex - available + 1, from));
    }
    from = Math.min(max, from);
    for (const [i, { branch, title: strokes, continuation }] of branches.slice(from, from + available).entries()) {
      const y = title + 1 + i * stride;
      const active = branch.id === activeBranch;
      const style = active ? selected : sidebarStyle;
      const state = activity(branch);
      const badges = stats(branch.changes, metadata);
      const end = badges.reduce((total, run) => total + run[1], 0);
      const rail = treeRuns(strokes, style, lineage);
      if (active) rail[0] = cells("┃ ", lineage);
      const left = 4 + 2 * strokes.length;
      const nameWidth = Math.max(2, inner - left - (end ? end + 1 : 0) - 2);
      const name = safeText(branch.name).replace(/^fork ([a-f0-9]{6})$/, "$1");
      let short = ellipsis(name, nameWidth);
      if (short !== name && worktrees.some(peer => peer.id !== branch.id && ellipsis(safeText(peer.name), nameWidth) === short)) {
        const id = branch.id.slice(0, Math.min(4, nameWidth));
        short = nameWidth > id.length + 1 ? ellipsis(name, nameWidth - id.length - 1) + " " + id : id;
      }
      rows[y] = padded([...rail, cells(state.icon + " ", state.color ? `${state.color};${defaultBg}` : metadata),
        cells(short, style)], [...badges, blanks(2, style)], inner, style);
      const below = treeRuns(continuation, metadata, lineage);
      if (active) below[0] = cells("┃ ", lineage);
      const agent = state.label ?? "";
      const detailWidth = agent ? agent.length + 3 + state.state.length : state.state.length;
      const detailAt = Math.max(2 + 2 * continuation.length, Math.min(left, inner - 1 - detailWidth));
      const detailRoom = inner - 1 - detailAt - agent.length;
      const separator = !agent ? "" : detailRoom >= 3 + state.state.length ? " · " : " ";
      rows[y + 1] = fit([...fit(below, detailAt, metadata), ...(agent ? [cells(agent, paneStyle)] : []),
        cells(separator + ellipsis(state.state, detailRoom - separator.length), metadata)], inner, metadata);
      if (stride === 3 && y + 2 < footer) {
        rows[y + 2] = fit(treeRuns(continuation, sidebarStyle, lineage), inner, sidebarStyle);
      }
      const context = (x: number, row: number) => branchContext(branch, { x, y: row });
      addHit(0, y, inner, () => switchBranch(branch.id), context);
      addHit(0, y + 1, inner, () => switchBranch(branch.id), context);
    }
    const help = cells("? help  ", metadata);
    rows[footer] = padded([cells("  «", metadata)], [help], inner, metadata);
    addHit(0, footer, 5, toggleSidebar);
    addHit(inner - help[1], footer, help[1], showHelp);
    return {
      rows: rows.map(row => [...row, cells("│", metadata)]),
      worktrees: available && activeBranch ? { workspaceId: activeSpace, branchId: activeBranch,
        start: from, max, top: title, bottom: footer } : undefined,
    };
  }

  function topRow(width: number, left: number): CellRun[] {
    const barStyle = muted;
    const { pill, secondary } = terminal.palette;
    const activeBranch = nav.hasSpace ? nav.branch : undefined;
    const branchId = activeBranch?.id;
    const list = nav.hasSpace ? activeTab() : [];
    const index = Math.max(0, list.findIndex(branch => branch.id === branchId));
    const trail = drawer ? nav.trail() : history ? historyTrail() : [];
    const coordinates = !drawer && !history ? " ● LIVE "
      : ` Z ${nav.turn.depth}/${trail.at(-1)?.depth ?? nav.turn.depth}${width >= 46 ? ` · X ${index + 1}/${Math.max(1, list.length)}` : ""} `;
    const diffs = branchId ? cells(" [Diffs] ", secondary(pill), width) : undefined;
    const badge = diffs ? [cells(coordinates, `${accentFg};${pill};1`, width - diffs[1]), diffs] : [];
    if (branchId && width >= 48) {
      const counts = stats(activeBranch?.changes, muted);
      if (counts.length) badge.unshift(blanks(1, barStyle), ...counts, blanks(2, barStyle));
    }
    const badgeWidth = badge.reduce((sum, run) => sum + run[1], 0);
    const expandWidth = !sidebar && width - badgeWidth >= 6 ? 3 : 0;
    const addWidth = Math.min(3, width - badgeWidth - expandWidth);
    const available = width - badgeWidth - addWidth - expandWidth;
    const tabWidth = (branch: Branch) => Math.min(26, cellWidth(safeText(branch.name)) + 6);
    let from = index;
    let used = list[index] ? Math.min(available, tabWidth(list[index])) : 0;
    while (from > 0 && used + 1 + tabWidth(list[from - 1]) <= available) used += 1 + tabWidth(list[--from]);
    const out: CellRun[] = [];
    if (expandWidth) {
      out.push(cells(" » ", barStyle));
      addHit(0, 0, expandWidth, toggleSidebar);
    }
    let x = 0;
    for (let i = from; i < list.length; i++) {
      const branch = list[i];
      const size = Math.min(available - x, tabWidth(branch));
      if (size < 6) break;
      const active = branch.id === branchId;
      const state = activity(branch);
      const label = ellipsis(safeText(branch.name), size - 6);
      const marker = active && !state.working && state.state === "idle" ? accentFg : state.color;
      const bg = active ? pill : defaultBg;
      const surface = `${defaultFg};${bg}`;
      out.push(...fit([cells("  " + state.icon + " ", marker ? `${marker};${bg}` : secondary(bg)),
        cells(label, active ? `${surface};1;4` : surface)], size, surface));
      addHit(left + expandWidth + x, 0, size, () => switchBranch(branch.id));
      x += size;
      if (x < available) { out.push(blanks(1, barStyle)); x++; }
    }
    const add = cells(addWidth === 3 ? " + " : "+", selected, addWidth);
    addHit(left + expandWidth + x, 0, add[1], addMenu);
    out.push(add);
    x += add[1];
    const gap = Math.max(0, width - expandWidth - x - badgeWidth);
    const parent = activeBranch?.fromBranchId && nav.workspaceBranches().find(branch => branch.id === activeBranch.fromBranchId);
    const origin = activeBranch?.fromBranchId && (!parent || parent.tipId !== activeBranch.forkTurnId)
      ? nav.checkpoint(activeBranch.forkTurnId) : undefined;
    const originHint = origin ? ` from ${origin.oid.slice(0, 6)}  ` : "";
    const pane = branchId ? infos.get(branchId) : undefined;
    const agent = activeBranch && pane?.program === "shell" && !drawer && !history && previousAgent(activeBranch);
    const shellHint = agent ? pane?.previousExitCode
      ? ` ${programNames[agent]} exited (${pane.previousExitCode}) · Ctrl+B ` : ` Ctrl+B to reopen ${programNames[agent]} ` : "";
    const hint = shellHint && shellHint.length <= gap ? shellHint : originHint;
    if (hint && hint === shellHint) addHit(left + expandWidth + x, 0, hint.length, actionMenu);
    out.push(...fit(hint && hint.length <= gap ? [[hint, hint.length, barStyle]] : [], gap, barStyle), ...badge);
    addHit(left + width - badgeWidth, 0, badgeWidth, toggleDrawer);
    return out;
  }

  function historyRows(count: number, width: number, waitForPage: boolean): CellRun[][] | undefined {
    const palette = terminal.palette;
    const turn = nav.turn;
    const trail = historyTrail();
    const index = historyIndex(trail, turn);
    const precedents = trail.slice(Math.max(0, index - Math.min(2, Math.max(0, count - 4))), Math.max(0, index));
    const title = (item: Turn) => `Z${item.depth}: ${safeText(item.label)}`;
    const headers = precedents.map((item, index) => {
      const indent = " ".repeat(precedents.length - index + 1);
      return fit([cells(indent + ellipsis(title(item), width - indent.length), muted)], width, muted);
    });
    const accent = cells("┃", `${accentFg};${defaultBg}`);
    const counts = stats(turn.changes, muted);
    const reserved = counts.reduce((sum, run) => sum + run[1], 0);
    const heading = cells(" [" + ellipsis(title(turn), Math.max(0, width - reserved - 6)) + "]",
      selected);
    headers.push(fit([accent, heading, ...(reserved ? [blanks(2), ...counts] : [])], width));
    const room = Math.max(0, count - headers.length - 1);
    const inner = Math.max(0, width - 2);
    const diff = diffDocument(turn);
    const format = historyMode === "code" ? "code" : "reply";
    const reply = historyMode !== "diff" && turn.dialogue
      ? fileDocument(turn.dialogue.path, format, inner - 1, { root: nav.workspace.root, oid: turn.oid }) : undefined;
    const replyCount = reply ? pager.total(reply) : 0;
    const wantsDiff = !reply || turn.changes?.files !== 0;
    const diffCount = wantsDiff ? pager.total(diff) : 0;
    const canShowDiff = wantsDiff && (!reply || diffCount !== 0);
    const divider = reply && canShowDiff && replyCount !== 0 ? 2 : 0;
    const offsetKey = historyScrollKey();
    const requested = nav.state.offsets[offsetKey] ?? 0;
    // While the off-screen diff is unpaged, the reader can already scroll
    // through the known reply and reach the divider to request the diff.
    historyLastOffset = replyCount === undefined ? undefined
      : Math.max(diffCount === undefined ? requested : 0, replyCount + divider + (diffCount ?? 1) - room);
    const from = Math.min(historyLastOffset ?? requested, requested);
    if (reply) pager.request(reply, from, Math.min(room, Math.max(0, (replyCount ?? Infinity) - from)));
    const diffStart = (replyCount ?? 0) + divider;
    if (canShowDiff && diffStart < from + room) {
      pager.request(diff, Math.max(0, from - diffStart), Math.min(room, from + room - diffStart));
    }
    // Queue the active page first, then warm a few turns while its frame is being prepared.
    for (const step of [1, 2, 3, 4, 5, 6, -1]) {
      const neighbor = trail[index + step * historyDirection];
      if (!neighbor) continue;
      const offset = nav.state.offsets[`${historyMode === "full" ? "reply" : historyMode}:${neighbor.id}`] ?? 0;
      let diffAt = 0;
      if (historyMode !== "diff" && neighbor.dialogue) {
        const doc = fileDocument(neighbor.dialogue.path, format, inner - 1, { root: nav.workspace.root, oid: neighbor.oid });
        const lines = pager.total(doc);
        pager.request(doc, offset, Math.min(room, Math.max(0, (lines ?? Infinity) - offset)), { prefetch: true });
        if (lines) diffAt = lines + 2;
      }
      if (diffAt < offset + room && (historyMode === "diff" || !neighbor.dialogue || neighbor.changes?.files !== 0)) {
        pager.request(diffDocument(neighbor), Math.max(0, offset - diffAt), Math.min(room, offset + room - diffAt), { prefetch: true });
      }
    }
    if (waitForPage) {
      const needsReply = reply && (replyCount === undefined || (from < replyCount && !pager.line(reply, from)));
      const diffAt = (replyCount ?? 0) + divider;
      const diffOffset = Math.max(0, from - diffAt);
      const needsDiff = canShowDiff && diffAt < from + room &&
        (diffCount === undefined || (diffOffset < diffCount && !pager.line(diff, diffOffset)));
      if (needsReply || needsDiff) return;
    }

    const body = Array.from({ length: room }, (_, y) => {
      const at = from + y;
      let line: RenderLine | undefined;
      let message: string | undefined;
      if (reply && (replyCount === undefined || at < replyCount)) {
        line = pager.line(reply, at);
        if (!line && y === 0) message = "Loading turn…";
      } else {
        const next = at - (replyCount ?? 0);
        if (divider && next === 1) line = { tone: "file", spans: [{ text: "Changes in this turn", sgr: accentFg + ";1" }] };
        else if (canShowDiff && next >= divider) line = pager.line(diff, next - divider);
        if (y === 0 && !replyCount && diffCount === 0) message = historyMode === "code"
          ? "No code or file changes in this turn" : "No file changes in this turn";
        if (!reply && next === 0 && diffCount === undefined) message = "Loading diff…";
      }
      const row = message ? fit([cells(" " + message, muted)], inner) : contentRow(line, inner, palette);
      return fit([accent, ...row, blanks(1)], width);
    });
    const liveHint = " ↓ Live ";
    const hints = brief || `d ${historyMode === "diff" ? "full" : "diff"}  ·  c ${historyMode === "code" ? "full" : "code"}  ·  y copy  ·  b fork`;
    const footer = fit([cells(" " + ellipsis(hints, width - liveHint.length - 1), muted)], Math.max(0, width - liveHint.length), muted);
    return [...headers, ...body, fit([...footer, cells(liveHint, `${accentFg};${defaultBg}`)], width, muted)].slice(0, count);
  }

  function drawerRows(count: number, width: number, left: number, waitForPage: boolean): CellRun[][] | undefined {
    const palette = terminal.palette;
    const trail = nav.trail();
    const current = nav.turn;
    const doc = document();
    const total = pager.total(doc);
    const offset = alternate?.offset ?? nav.offset;
    const chosen = indexAtDepth(trail, current.depth);
    treeSize = width >= 49 ? Math.min(24, Math.floor(width / 3)) : 0;
    treeAt = left;
    const room = width - treeSize;
    const review = alternate?.review;
    const title = alternate?.title ?? `Z${current.depth}  ${safeText(current.label)}`;
    const controls = review
      ? review.preview.conflicts.length && review.kind === "apply"
        ? "Resolve conflicts in the source checkout  ·  Esc close"
        : review.kind === "apply" ? "Enter confirm  ·  PgUp/PgDn scroll  ·  Esc close" : "Enter name branch  ·  Esc close"
      : "d compare  ·  m apply  ·  e export  ·  y copy  ·  c checkpoint  ·  f fork";
    const conflict = review?.kind === "apply" && review.preview.conflicts.length ? review.preview.conflicts : undefined;
    const headers = review ? 2 : 1;
    const rows = Math.max(0, count - headers - 1);
    if (!conflict) {
      pager.request(doc, offset, rows);
      if (!alternate) {
        const neighbor = drawerDirection < 0 ? (turn: Turn) => nav.previous(turn) : (turn: Turn) => nav.next(turn);
        let upcoming = neighbor(current);
        for (let count = 0; upcoming && count < 6; count++) {
          pager.request(diffDocument(upcoming), nav.state.offsets[upcoming.id] ?? 0, rows, { prefetch: true });
          upcoming = neighbor(upcoming);
        }
      }
      if (waitForPage && (total === undefined || (offset < total && !pager.line(doc, offset)))) return;
    }
    const railHeight = Math.max(0, count - 2);
    if (checkpointWindow?.trail !== trail || checkpointWindow.size !== railHeight ||
        chosen < checkpointWindow.start || chosen >= checkpointWindow.start + railHeight) {
      checkpointWindow = { trail, size: railHeight, start: visibleWindow(trail.length, chosen, railHeight) };
    }
    const start = checkpointWindow.start;
    const railWidth = treeSize - 1;
    const divider: CellRun = ["│", 1, muted];
    const railHeading = treeSize ? fit([cells(ellipsis(" checkpoints", railWidth), paneStyle)], railWidth) : [];
    const railBlank = treeSize ? [blanks(railWidth)] : [];
    return Array.from({ length: count }, (_, y) => {
      let main: CellRun[];
      if (y === 0) main = [cells(" " + ellipsis(title, room - 1), `${accentFg};${defaultBg}`)];
      else if (y === count - 1) main = [cells(" " + ellipsis(brief || controls, room - 1), muted)];
      else if (review && y === 1) {
        main = [cells(" " + ellipsis(conflict ? `${conflict.length} conflicting paths`
          : `${review.preview.paths.length} paths · ${review.preview.source}`, room - 1), muted)];
      } else {
        const at = offset + y - headers;
        if (conflict) main = at < conflict.length ? [cells(" " + safeText(conflict[at]), accentFg + ";" + defaultBg)] : [];
        else {
          const line = pager.line(doc, at);
          main = line ? contentRow(line, room, palette) : [];
          if (at === 0 && total === 0 && !review) main = [cells(" No changes in this checkpoint", muted)];
          if (at === 0 && total === undefined) main = [cells(" Loading diff…", muted)];
        }
      }
      const filled = fit(main, room, y === 0 || y === count - 1 ? muted : paneStyle);
      if (!treeSize) return filled;
      const turn = y > 0 && y < count - 1 ? trail[start + y - 1] : undefined;
      if (!turn) return [...(y === 0 ? railHeading : railBlank), divider, ...filled];
      let row = checkpointRows.get(turn);
      if (row?.width !== railWidth) {
        const label = ellipsis(` Z${turn.depth}  ${safeText(turn.label)}`, railWidth);
        row = { width: railWidth,
          normal: fit([cells(label, paneStyle)], railWidth),
          active: fit([cells(label, selected)], railWidth, selected) };
        checkpointRows.set(turn, row);
      }
      addHit(left, y + 1, railWidth, () => {
        nav.selectCheckpoint(turn);
        alternate = undefined;
        saveSoon();
        schedule();
      });
      return [...(turn.id === current.id ? row.active : row.normal), divider, ...filled];
    });
  }

  function overlayRows(screen: CellRun[][], width: number): void {
    const popup = overlay;
    const height = screen.length - 1;
    if (!popup || height < 1 || width < 4) return;
    const anchor = popup.kind === "menu" ? popup.anchor : undefined;
    const panelWidth = Math.min(width, anchor ? 34 : 66);
    const x = anchor ? Math.min(anchor.x, width - panelWidth) : Math.floor((width - panelWidth) / 2);
    const border = height >= 5 && panelWidth >= 8;
    const interior = panelWidth - (border ? 2 : 0);
    const pad = Math.min(2, Math.floor((interior - 1) / 2));
    const inner = interior - 2 * pad;
    const { panel: panelBg, pill, secondary } = terminal.palette;
    const panelStyle = `${defaultFg};${panelBg}`;
    const inputStyle = `${defaultFg};${pill}`;
    const mutedPanel = secondary(panelBg);
    const rows: { cells: CellRun[]; action?: () => void }[] = [];
    const line = (content: CellRun[], style = panelStyle, action?: () => void) => {
      const body = [blanks(pad, style), ...fit(content, inner, style), blanks(pad, style)];
      rows.push({ cells: border ? [cells("│", mutedPanel), ...body, cells("│", mutedPanel)] : body, action });
    };
    if (border) rows.push({ cells: [cells("╭" + "─".repeat(interior) + "╮", mutedPanel)] });
    line([cells(ellipsis(popup.title, inner), accentFg + ";" + panelBg + ";1")]);
    let room = Math.max(0, height - (border ? 4 : 2));
    if (popup.kind === "menu") {
      const details = popup.details?.flatMap(text => wrapLine(safeText(text), inner)) ?? [];
      for (const text of details.slice(0, Math.max(0, room - 1))) {
        line([cells(ellipsis(text, inner), mutedPanel)]);
        room--;
      }
      const choices = popup.choices();
      const filter = popup.filter;
      if (filter && room > 0) {
        const query = filter.text ? filter.visible(Math.max(2, inner - 2), 1)[0] : popup.placeholder ?? "Type to filter";
        line([cells("› ", `${accentFg};${pill};1`), cells(ellipsis(query, Math.max(0, inner - 2)),
          filter.text ? inputStyle : secondary(pill))], inputStyle);
      }
      const entries: ({ heading: string } | { choice: Choice; index: number })[] = [];
      choices.forEach((choice, index) => {
        if (choice.group && choice.group !== choices[index - 1]?.group) entries.push({ heading: choice.group });
        entries.push({ choice, index });
      });
      const visible = Math.max(0, room - Number(!!filter));
      const current = entries.findIndex(entry => "choice" in entry && entry.index === popup.selected);
      const first = visibleWindow(entries.length, current, visible);
      if (!entries.length && visible) line([cells("No matching commands", mutedPanel)]);
      for (const entry of entries.slice(first, first + visible)) {
        if ("heading" in entry) { line([cells(ellipsis(entry.heading, inner), `${mutedPanel};1`)]); continue; }
        const { choice, index } = entry;
        const active = index === popup.selected;
        const style = active ? (pill === panelBg ? `${panelStyle};7;1` : `${inputStyle};1`) : panelStyle;
        const detail = choice.detail ? cells(ellipsis(safeText(choice.detail), Math.floor(inner / 2)), active ? style : mutedPanel) : undefined;
        const gap = detail ? 2 : 0;
        const label = cells(ellipsis(safeText(choice.label), Math.max(0, inner - (detail?.[1] ?? 0) - gap)),
          choice.danger && !active ? `${removedFg};${panelBg}` : style);
        line(padded([label], detail ? [detail] : [], inner, style), style, () => {
          popup.selected = index;
          if (popup.toggle) popup.toggle(index);
          else choice.run();
          schedule();
        });
      }
    } else {
      for (const text of popup.editor.visible(inner, Math.max(1, Math.min(5, room))).slice(0, room)) {
        line([cells(ellipsis(text, inner), inputStyle)], inputStyle);
      }
    }
    line([cells(ellipsis(brief || popup.hint || "↑↓ choose  ·  Enter select  ·  Esc close", inner), mutedPanel)]);
    if (border) rows.push({ cells: [cells("╰" + "─".repeat(interior) + "╯", mutedPanel)] });
    const top = anchor ? Math.max(1, Math.min(anchor.y, screen.length - rows.length))
      : 1 + Math.max(0, Math.floor((height - rows.length) / 2));
    hit = [];
    for (const [offset, row] of rows.slice(0, height).entries()) {
      const y = top + offset;
      const background = screen[y];
      screen[y] = [...sliceCells(background, 0, x), ...row.cells, ...sliceCells(background, x + panelWidth, width)];
      if (row.action) addHit(x, y, panelWidth, row.action);
    }
  }

  function draw(): void {
    const { width, height, left, cols, rows } = geometry();
    pager.beginFrame(height);
    const paneWidth = width - left;
    const previousHit = hit;
    hit = [];
    const branch = nav.hasSpace ? nav.branch : undefined;
    const cached = branch ? frames.get(branch.id) : undefined;
    const frame = cached?.cols === cols && cached.rows === rows ? cached : undefined;
    const info = branch ? infos.get(branch.id) : undefined;
    treeSize = 0;
    const turnKey = drawer ? document().key : history ? historyScrollKey() : undefined;
    const region = `${width}:${height}:${left}:${drawer ? "drawer" : "history"}`;
    const waitForPage = !!turnKey && !overlay && !alternate && !brief && paintedTurn?.region === region && paintedTurn.key !== turnKey;
    const body = drawer ? drawerRows(height - 1, paneWidth, left, waitForPage)
      : history ? historyRows(height - 1, paneWidth, waitForPage)
      : Array.from({ length: height - 1 }, (_, y) => fit(frame?.screen[y] ?? [], paneWidth));
    if (!body) {
      hit = previousHit;
      return;
    }
    if (!drawer && !history && !frame && body.length) {
      const message = !branch ? "Attach a repository to start a space" : failed.get(branch.id) ?? (branch.path
        ? cached ? "Resizing terminal…" : `Opening ${info?.program ?? branch.program ?? "terminal"}…`
        : "Use + to fork a new worktree");
      body[0] = fit([cells(" " + ellipsis(message, paneWidth - 1), muted)], paneWidth);
      if (!branch) addHit(left, 1, paneWidth, attachRepo);
    }
    if (!drawer && !history && body.length && (brief || info?.activity === "exited")) {
      const text = brief || `${info?.exitError ?? `${info?.program} exited (${info?.exitCode ?? 0})`}  ·  Enter to reopen`;
      body[body.length - 1] = fit([cells(" " + ellipsis(text, paneWidth - 1), muted)], paneWidth, muted);
    }
    const bodyHits = hit;
    hit = [];
    const worktreeOffset = worktreeOffsets.get(nav.state.workspaceId);
    const sidebarKey = `${height}:${left}:${revision}:${paneInfoRevision}:${spinner}:${nav.state.workspaceId}:${branch?.id}:${worktreeOffset?.branchId}:${worktreeOffset?.start}`;
    let cachedSidebar = sidebars.get(sidebarKey);
    if (!cachedSidebar) {
      const sidebar = sidebarFrame(height, left);
      cachedSidebar = { ...sidebar, hit: hit.slice() };
      sidebars.set(sidebarKey, cachedSidebar);
      if (sidebars.size > 8) sidebars.delete(sidebars.keys().next().value!);
    } else hit.push(...cachedSidebar.hit);
    const top = topRow(paneWidth, left);
    hit.push(...bodyHits);
    let screen = [top, ...body];
    if (overlay) {
      screen = screen.map((row, y) => [...cachedSidebar.rows[y], ...row]);
      overlayRows(screen, width);
    }
    const cursor = !drawer && !history && !overlay && frame?.cursor && frame.cursor.x < paneWidth && frame.cursor.y < height - 1
      ? { x: left + frame.cursor.x, y: frame.cursor.y + 1, shape: frame.cursor.shape } : null;
    if (terminal.paint(screen, cursor, !drawer && !history && !overlay && !!frame?.mouseMotion,
      overlay || !left ? undefined : cachedSidebar.rows, overlay ? 0 : left)) {
      paintedTurn = turnKey && !overlay && !alternate ? { region, key: turnKey } : undefined;
      visibleWorktrees = cachedSidebar.worktrees;
      if (visibleWorktrees) worktreeOffsets.set(visibleWorktrees.workspaceId, visibleWorktrees);
    } else hit = previousHit;
    tickSpinner();
  }

  function showField(title: string, hint: string, submit: (value: string) => void, seed = "", multiline = false): void {
    const editor = new Composer();
    editor.replace(seed);
    setOverlay({ kind: "field", title, hint, editor, submit, multiline });
  }

  function showChoices(title: string, choices: Choice[], extra: Partial<Menu> = {}): void {
    setOverlay({ kind: "menu", title, choices: () => choices, selected: 0, ...extra });
  }

  function actionMenu(): void {
    if (overlay?.kind === "menu" && overlay.title === "Command Palette") { setOverlay(); return; }
    const workspace = nav.hasSpace ? nav.workspace : undefined;
    const branch = workspace ? nav.branch : undefined;
    const pane = branch ? infos.get(branch.id) : undefined;
    const reopen = branch && (!pane || pane.program === "shell" || pane.activity === "exited") ? reopenAgent(branch) : undefined;
    const categories: [string, Choice[]][] = [
      ["◇  Branches (X)", branch ? [
        ...(reopen ? [reopen] : []),
        ...(!pane || pane.activity === "exited"
          ? [{ label: "Open a shell", run: () => startProgram(branch.id, "shell", false) }] : []),
        { label: history ? "Fork here" : "Fork worktree", detail: history ? `Z${nav.turn.depth}` : undefined, run: () => chooseProgram("fork") },
        { label: "Parallel Agent Race", run: chooseRace },
        { label: "New agent tab", run: () => chooseProgram("new") },
        { label: "Rename branch", run: () => renameBranch(branch) },
        { label: "Delete branch", run: () => confirmDeleteBranch(branch) },
        { label: "Switch branch agent", run: () => chooseProgram("switch") },
      ] : []],
      ["○  Spaces (W)", [
        { label: "Switch space", detail: "Alt+1…9", run: chooseSpace },
        ...(workspace ? [{ label: "New chat / task in repo", run: newChat }] : []),
        { label: "Attach another repo", run: attachRepo },
        ...(workspace ? [
          { label: "Rename space", run: () => renameSpace(workspace) },
          { label: "Close / Delete space", run: () => confirmDeleteSpace(workspace) },
        ] : []),
      ]],
      ["≡  Checkpoints & Diffs (Z)", branch ? [
        { label: "Open Diff & Z-Checkpoints", detail: "Ctrl+G", run: openDrawer },
        { label: "Save manual checkpoint", detail: "c in drawer", run: saveCheckpoint },
        { label: "Cross-branch diff", detail: "d in drawer", run: compare },
        { label: "Apply winning diff to main", detail: "m in drawer", run: () => startReview("apply") },
        { label: "Export as Git branch", detail: "e in drawer", run: () => startReview("export") },
        { label: "Prune unused branches & checkpoints", run: previewPrune },
      ] : []],
      ["▤  Session & View", [
        { label: "Toggle sidebar", detail: sidebar ? "«" : "»", run: toggleSidebar },
        { label: "Toggle transparent background", detail: opaque ? "Solid" : "Transparent", run: toggleBackground },
        { label: "Toggle notification sounds", detail: soundsEnabled ? "On" : "Off", run: toggleNotificationSounds },
        { label: "Preview completion sound", run: () => previewNotification("done") },
        { label: "Preview attention sound", run: () => previewNotification("request") },
        { label: "Keyboard shortcuts", detail: "?", run: showHelp },
        { label: "Detach", detail: "Keep agents running", run: () => quit() },
        { label: "Shutdown daemon", run: confirmShutdown },
      ]],
    ];
    const filter = new Composer();
    showChoices("Command Palette", [], {
      filter, placeholder: "Type a command...", hint: "↑↓ Navigate  ·  Enter run  ·  Esc close",
      choices: () => categories.map(([group, commands]) => commands.map(choice => ({ ...choice, group,
        rank: Math.min(fuzzyRank(choice.label, filter.text), fuzzyRank(`${group} ${choice.label} ${choice.detail ?? ""}`, filter.text) + 60),
      })).filter(choice => Number.isFinite(choice.rank)).sort((a, b) => a.rank - b.rank))
        .filter(group => group.length).sort((a, b) => a[0].rank - b[0].rank).flat(),
    });
  }

  function showHelp(): void {
    if (overlay?.title === "Keyboard shortcuts") { setOverlay(); return; }
    const bindings = [
      ["Command palette", "Ctrl+B"], ["Diff & Z-Checkpoints", "Ctrl+G"],
      ["Browse turns", "Alt+↑↓ / Ctrl+↑↓"], ["Switch branches", "Alt+←→ / Ctrl+←→"],
      ["Cycle spaces", "Ctrl+Shift+↑↓"], ["Jump to a space", "Alt+1…9"],
      ["Browse turns with the mouse", "Alt+wheel"], ["Space or branch actions", "Right-click a row"],
      ["Page through scrollback, turns, or diffs", "PgUp/PgDn"], ["Scroll the worktree list", "Wheel over worktrees"],
      ["Scroll a turn one line", "↑↓ / j/k"],
      ["Browse checkpoints in the drawer", "↑↓ / j/k"], ["Browse turns and branches in history", "Shift+arrows"],
      ["Fork at a past turn", "b in history / f in drawer"], ["Save a manual checkpoint", "c in drawer"],
      ["Copy code or reply in history", "y"], ["Code-only scrub in history", "c"],
      ["Compare branches in the drawer", "d"], ["Apply / Export in the drawer", "m / e"],
      ["Return to the interactive terminal", "Esc"],
    ];
    showChoices("Keyboard shortcuts", bindings.map(([label, detail]) => ({ label, detail, run: () => {} })),
      { hint: "Esc close" });
  }

  function toggleSidebar(): void {
    sidebar = !sidebar;
    nav.state.sidebar = sidebar;
    setOverlay();
    saveSoon();
  }

  function toggleBackground(): void {
    command(async () => {
      const next = !opaque;
      await saveOpaqueBackground(next);
      opaque = next;
      terminal.setOpaque(next);
      setOverlay();
      notice(next ? "Solid background" : "Transparent background");
    });
  }

  function toggleNotificationSounds(): void {
    command(async () => {
      soundsEnabled = await client.call("toggleNotifications", null);
      setOverlay();
      notice(soundsEnabled ? "Notification sounds on" : "Notification sounds off");
    });
  }

  function previewNotification(kind: NotificationKind): void {
    const program = nav.hasSpace ? activity(nav.branch).label : undefined;
    setOverlay();
    command(async () => notice(await client.call("previewNotification", { kind, agent: program === "shell" ? undefined : program })));
  }

  function addMenu(): void {
    showChoices("Add to Splay", [
      ...(nav.hasSpace ? [
        { label: "New Chat / Task", detail: "W · fresh space in this repo", run: newChat },
        { label: "Fork Branch", detail: "X · isolated worktree", run: () => chooseProgram("fork") },
      ] : []),
      { label: "Attach a repository", detail: "W", run: attachRepo },
    ]);
  }

  function attachRepo(): void {
    showField("Attach a repository", "Repository path  ·  Enter attach  ·  Esc cancel", value => {
      if (!value) return;
      const directory = value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : resolve(value);
      command(async () => {
        const workspace = await client.call("attach", { directory });
        await reload();
        switchSpace(workspace.id);
      });
    });
  }

  function newChat(): void {
    const directory = nav.workspace.root;
    const program = infos.get(nav.branch.id)?.program ?? nav.branch.program;
    showField("New Chat / Task", "Enter create  ·  Leave blank for the next chat name", name => command(async () => {
      const workspace = await client.call("attach", { directory, name, newTask: true });
      await reload();
      prefer = program;
      switchSpace(workspace.id);
    }));
  }

  function renameBranch(branch: Branch): void {
    if (!branch.path) { notice("This branch has no worktree"); setOverlay(); return; }
    showField(`Rename ${safeText(branch.name)}`, "Enter save  ·  Esc cancel", name => command(async () => {
      if (!name) return;
      await client.call("rename", { branchId: branch.id, name });
      await reload();
      setOverlay();
      notice(`Renamed to ${name}`);
    }), branch.name);
  }

  function renameSpace(workspace: Workspace): void {
    showField(`Rename space ${safeText(workspace.name)}`, "Enter save  ·  Esc cancel", name => command(async () => {
      if (!name) return;
      await client.call("renameSpace", { workspaceId: workspace.id, name });
      await reload();
      setOverlay();
      notice(`Renamed to ${name}`);
    }), workspace.name);
  }

  function confirmDeleteSpace(workspace: Workspace): void {
    showChoices(`Delete space ${safeText(workspace.name)}?`, [
      { label: "Keep space", run: () => setOverlay() },
      { label: "Delete space", danger: true, run: () => command(async () => {
        await client.call("deleteSpace", { workspaceId: workspace.id });
        await reload();
        setOverlay();
        saveSoon();
        notice(`Deleted space ${workspace.name}`);
      }) },
    ], { hint: "Stops its terminals and deletes managed worktrees and edits" });
  }

  function confirmDeleteBranch(branch: Branch): void {
    if (nav.workspaceBranches(branch.workspaceId).filter(item => item.path).length === 1) {
      const workspace = nav.tasks().find(item => item.id === branch.workspaceId);
      if (workspace) confirmDeleteSpace(workspace);
      return;
    }
    showChoices(`Delete branch ${safeText(branch.name)}?`, [
      { label: "Keep branch", run: () => setOverlay() },
      { label: "Delete branch", danger: true, run: () => command(async () => {
        await client.call("delete", { branchId: branch.id });
        await reload();
        setOverlay();
        saveSoon();
        notice(`Deleted branch ${branch.name}`);
      }) },
    ], { hint: "Stops its terminal and deletes this worktree and its edits" });
  }

  function branchContext(branch: Branch, anchor: NonNullable<Menu["anchor"]>): void {
    showChoices(safeText(branch.name), [
      { label: "Rename", run: () => renameBranch(branch) },
      { label: "Fork", run: () => { switchBranch(branch.id); chooseProgram("fork"); } },
      { label: "Diff / Apply", run: () => {
        switchBranch(branch.id);
        showChoices("Diff / Apply", [
          { label: "Open checkpoints", run: openDrawer },
          { label: "Cross-branch diff", run: compare },
          { label: "Apply to main", run: () => startReview("apply") },
        ], { anchor });
      } },
      { label: "Delete branch", danger: true, run: () => confirmDeleteBranch(branch) },
    ], { anchor });
  }

  function spaceContext(workspace: Workspace, anchor: NonNullable<Menu["anchor"]>): void {
    showChoices(safeText(workspace.name), [
      { label: "Rename", run: () => renameSpace(workspace) },
      { label: "New Branch", run: () => { switchSpace(workspace.id); chooseProgram("fork"); } },
      { label: "Delete Space", danger: true, run: () => confirmDeleteSpace(workspace) },
    ], { anchor });
  }

  function openDrawer(): void {
    if (drawer) setOverlay();
    else toggleDrawer();
  }

  function saveCheckpoint(): void {
    const branchId = nav.branch.id;
    command(async () => {
      const turn = await client.call("capture", { branchId });
      await reload();
      if (nav.hasSpace && nav.branch.id === branchId) {
        openDrawer();
        nav.selectCheckpoint(turn);
        alternate = undefined;
        saveSoon();
        notice(`Z${turn.depth} · ${turn.label}`);
      }
    });
  }

  function previewPrune(): void {
    const workspaceId = nav.workspace.id;
    const branchId = nav.branch.id;
    command(async () => {
      const preview = await client.call("previewPrune", { workspaceId, branchId });
      if (!preview.branches.length && !preview.checkpoints) {
        setOverlay();
        notice("This space has no unused worktrees or checkpoints");
        return;
      }
      const description = `${preview.branches.length} unused worktrees · ${preview.checkpoints} orphaned checkpoints`;
      showChoices("Prune this space", [
        { label: "Keep worktrees and checkpoints", run: () => setOverlay() },
        { label: "Prune", detail: description, run: () => command(async () => {
          const result = await client.call("prune", { workspaceId, branchId, token: preview.token });
          setOverlay();
          notice(`Pruned ${result.worktrees} worktrees and ${result.checkpoints} checkpoints`);
        }) },
      ], { hint: preview.branches.map(branch => branch.name).join(" · ") || description });
    });
  }

  function confirmShutdown(): void {
    showChoices("Shut down Splay and stop its running panes?", [
      { label: "Keep running", run: () => setOverlay() },
      { label: "Shut down", run: () => command(async () => {
        // Save before asking the daemon to close our connection.
        await client.call("view", nav.state);
        client.onClose = () => quit();
        await client.call("shutdown", null);
        quit();
      }) },
    ]);
  }

  function programs(): Promise<PaneProgram[]> {
    return client.call("agents", null).then(names => [...names, "shell"]);
  }

  function previousAgent(branch: Branch): AgentName | undefined {
    const program = infos.get(branch.id)?.program ?? branch.program;
    return branch.session?.agent ?? branch.lastAgent ?? (program === "shell" ? undefined : program);
  }

  function reopenAgent(branch: Branch): Choice | undefined {
    const agent = previousAgent(branch);
    if (!agent) return;
    const resume = branch.session?.agent === agent && !branch.sessionUncertain;
    const withContext = agent === "claude" && !!branch.contextFile && !branch.session;
    return { label: resume ? `Resume ${programNames[agent]}` : `Reopen ${programNames[agent]}`,
      detail: resume ? "Saved conversation" : withContext ? "Transferred context" : "New conversation",
      run: () => startProgram(branch.id, agent, !resume && !withContext) };
  }

  function startProgram(branchId: string, program: PaneProgram, fresh: boolean): void {
    const info = infos.get(branchId);
    const replace = !!info && info.activity !== "exited";
    const launch = () => command(async () => {
      const started = openPane(branchId, program, undefined, replace, fresh);
      if (nav.hasSpace && nav.branch.id === branchId) setOverlay();
      await started;
      if (nav.hasSpace && nav.branch.id === branchId) returnLive();
    });
    if (replace) showChoices(`Switch to ${programNames[program]}?`, [
      { label: "Keep current terminal", run: () => setOverlay() },
      { label: `Switch to ${programNames[program]}`, run: launch },
    ], { hint: "Ends the current terminal session on this branch" });
    else launch();
  }

  function forkPoint(live: boolean): { branchId: string; turnId: string; live: boolean } {
    return { branchId: nav.branch.id, turnId: nav.turn.id,
      live: !!nav.branch.path && (live || (!history && !drawer)) };
  }

  async function checkpointFor(point: ReturnType<typeof forkPoint>): Promise<string> {
    return point.live ? (await client.call("capture", { branchId: point.branchId })).id : point.turnId;
  }

  function forkError(title: string, reason: string, back?: () => void): void {
    showChoices(title, [{ label: back ? "Back to fork options" : "Close", run: back ?? (() => setOverlay()) }],
      { details: reason.split("\n"), hint: "Enter continue  ·  Esc close" });
  }

  function chooseProgram(mode: "fork" | "new" | "restart" | "switch", name?: string,
    point = forkPoint(mode === "new")): void {
    const branch = nav.branch;
    command(async () => {
      const available = await programs();
      const freshLabel = (program: PaneProgram) => program === "shell" ? "Open a shell" : `New ${programNames[program]} session`;
      if (mode === "restart" || mode === "switch") {
        const saved = branch.session?.agent;
        showChoices(mode === "switch" ? "Switch branch agent" : "Open Program Here", [
          ...(saved && !branch.sessionUncertain && available.includes(saved) && (mode === "restart" || infos.get(branch.id)?.program === "shell")
            ? [{ label: `Resume ${programNames[saved]}`, run: () => startProgram(point.branchId, saved, false) }] : []),
          ...available.map(program => ({ label: freshLabel(program), run: () => startProgram(point.branchId, program, true) })),
        ]);
        return;
      }

      const checkpoint = point.live ? await client.call("capture", { branchId: point.branchId }) : nav.checkpoint(point.turnId);
      if (!checkpoint) throw new Error("The selected checkpoint is unavailable");
      if (checkpoint.codeUnverified) throw new Error("This reply has no verified code checkpoint. Select another turn to fork.");
      const selection = { branchId: point.branchId, turnId: checkpoint.id, name };
      const capability = mode === "fork" ? await client.call("forkCapability", selection) : undefined;
      const hasContext = mode === "fork" && (checkpoint.dialogue || checkpoint.agent ||
        nav.trail().some(turn => turn.depth <= checkpoint.depth && (turn.dialogue || turn.agent)));
      const back = () => chooseProgram(mode, name, { ...point, live: false, turnId: checkpoint.id });
      const fork = (program: PaneProgram, choice: "native" | "context" | "fresh", approval?: string) => command(async () => {
        const created = choice === "context" && program !== "shell"
          ? await client.call("forkWithContext", { ...selection, agent: program, approval })
          : await client.call(choice === "native" ? "forkNative" : "fork", selection);
        if ("approval" in created) {
          showChoices(`Review partial context at Z${checkpoint.depth}`, [
            { label: "Back to fork options", run: back },
            { label: `Transfer partial context to ${programNames[program]}`, run: () => fork(program, "context", created.approval) },
            ...created.gaps.map(gap => ({ label: `Z${gap.depth} · ${programNames[gap.agent]} · ${contextGapReasons[gap.reason]}`,
              detail: gap.retained === "none" ? "Omitted" : gap.retained === "prompt" ? "Prompt only" : "Partial text",
              group: "Affected turns", run: () => {} })),
          ], { details: ["Only the available text will be sent."], hint: "Review affected turns before confirming  ·  Esc cancel" });
          return;
        }
        try { await openPane(created.id, program); }
        catch (error) {
          await showBranch(created.id);
          forkError(`Fork created. ${programNames[program]} could not open`, `${errorMessage(error)}\nUse Ctrl+B to reopen the program in this worktree.`);
          return;
        }
        await showBranch(created.id);
      }, error => forkError(`Could not fork at Z${checkpoint.depth}`, error, back));
      const agent = capability?.agent && available.includes(capability.agent) ? capability.agent : undefined;
      showChoices(mode === "new" ? "Start a new tab" : `Start a fork at Z${checkpoint.depth}`, [
        ...(agent ? [{ label: `Continue with ${programNames[agent]}`, group: "Continue conversation",
          detail: agent === "agy" ? "Native · latest turn" : "Native fork", run: () => fork(agent, "native") }] : []),
        ...(hasContext ? available.filter(program => program !== "shell").map(program => ({
          label: `${programNames[program]} with context`, group: "Fork with context", detail: "Recorded text · uses tokens",
          run: () => fork(program, "context"),
        })) : []),
        ...available.map(program => ({ label: freshLabel(program), group: "New session", detail: "Code only", run: () => fork(program, "fresh") })),
        ...(mode === "fork" && !name ? [{ label: "Name the worktree…", run: () => showField("Worktree name", "Enter continue  ·  Esc cancel",
          value => { if (value) chooseProgram(mode, value, { ...point, live: false, turnId: checkpoint.id }); }) }] : []),
      ], { hint: capability?.reason });
    }, mode === "fork" || mode === "new" ? error => forkError("Could not open fork options", error) : notice);
  }

  async function showBranch(id: string): Promise<void> {
    await reload();
    drawer = false;
    history = false;
    nav.selectBranch(id, true);
    afterNav();
  }

  function chooseRace(): void {
    const point = forkPoint(false);
    command(async () => {
      const available = (await programs()).filter(program => program !== "shell");
      const picked = new Set<PaneProgram>();
      if (available.length < 2) { notice("Install at least two coding agents to start a race"); return; }
      showChoices("Parallel Race Worktrees", [], {
        choices: () => available.map(program => ({ label: `${picked.has(program) ? "●" : "○"}  ${program}`, run: () => {} })),
        hint: "Code only  ·  Space or click select  ·  Enter continue",
        toggle: index => { const name = available[index]; if (picked.has(name)) picked.delete(name); else picked.add(name); },
        accept: () => {
          if (picked.size < 2) { notice("Select at least two agents"); return; }
          showField("Initial prompt for the race", "Enter start  ·  Alt+Enter newline  ·  Leave blank for open panes", prompt => {
            command(async () => {
              const turnId = await checkpointFor(point);
              const branches = await Promise.allSettled([...picked].map(async program => {
                const branch = await client.call("fork", { branchId: point.branchId, turnId });
                await openPane(branch.id, program, prompt);
                return branch;
              }));
              const started = branches.flatMap(result => result.status === "fulfilled" ? [result.value] : []);
              if (started.length) await showBranch(started[0].id);
              const failure = branches.find(result => result.status === "rejected");
              if (failure) notice(`Started ${started.length} of ${branches.length} race panes · ${errorMessage(failure.reason)}`);
            });
          }, "", true);
        },
      });
    });
  }

  function chooseSpace(): void {
    const filter = new Composer();
    showChoices("Switch Space or Repo", [], {
      filter,
      choices: () => [...nav.tasks().map((space, index) => {
        const label = spaceLabel(space.root, space.name);
        const labelRank = fuzzyRank(label, filter.text);
        const rank = Math.min(labelRank, fuzzyRank(space.root, filter.text) + 60);
        return { label, rank, detail: index < 9 ? `Alt+${index + 1}` : undefined, run: () => switchSpace(space.id) };
      }).filter(space => Number.isFinite(space.rank)).sort((a, b) => a.rank - b.rank),
      { label: "Attach a repository…", run: attachRepo }],
      hint: "Type to filter  ·  Enter switch  ·  Esc close",
    });
  }

  function compare(): void {
    const current = nav.branch;
    const peers = nav.workspaceBranches().filter(branch => branch.path && branch.id !== current.id);
    if (!peers.length) { notice("Create a sibling worktree to compare"); return; }
    showChoices("Compare worktree with", peers.map(peer => ({ label: safeText(peer.name), run: () => command(async () => {
      const source = await client.call("compareLive", { from: peer.id, to: current.id });
      drawer = true;
      alternate = { document: fileDocument(source.path, "diff"), title: `${peer.name} → ${current.name}`, offset: 0 };
      setOverlay();
      saveSoon();
    }) })));
  }

  function startReview(kind: Review["kind"]): void {
    const branch = nav.branch;
    if (!branch.path) { notice("This branch has no worktree"); setOverlay(); return; }
    command(async () => {
      const preview = await client.call("previewApply", { branchId: branch.id, live: true });
      const base = nav.workspace.rootTurnId;
      drawer = true;
      alternate = {
        document: { kind: "compare", key: `review:${base}:${preview.turnId}`, from: base, to: preview.turnId },
        title: kind === "apply" ? `Apply ${branch.name} to main` : `Export ${branch.name}`,
        offset: 0,
        review: { kind, branch, preview },
      };
      setOverlay();
    });
  }

  function submitReview(review: Review): void {
    const { branch, preview } = review;
    if (!preview.paths.length) { notice("There are no changes to apply or export"); return; }
    if (review.kind === "apply") {
      if (preview.conflicts.length) return;
      showChoices(`Apply to ${basename(preview.source)}`, [
        { label: "Keep reviewing", run: () => setOverlay() },
        { label: `Apply ${preview.paths.length} ${preview.paths.length === 1 ? "path" : "paths"}`, run: () => command(async () => {
          const result = await client.call("apply", { branchId: branch.id, turnId: preview.turnId, live: true });
          alternate = undefined;
          setOverlay();
          notice(result.warning ?? `Applied ${result.paths.length} paths to ${basename(preview.source)}`);
        }) },
      ], { hint: "Only the previewed changes will be applied" });
    } else {
      const label = branch.name.replace(/[^a-zA-Z0-9_-]+/g, "-") || "worktree";
      showField("Export as Git branch", "Enter export  ·  Esc cancel", name => {
        if (!name) return;
        command(async () => {
          const result = await client.call("export", { branchId: branch.id, turnId: preview.turnId, name, live: true });
          alternate = undefined;
          setOverlay();
          notice(result.warning ?? `Exported ${result.ref.replace(/^refs\/heads\//, "")}`);
        });
      }, `splay/${label}`);
    }
  }

  function yank(): void {
    const turn = nav.turn;
    const scope = drawer ? document() : diffDocument(turn);
    const codeOnly = !drawer && historyMode === "code";
    command(async () => {
      async function read(doc: Document): Promise<string> {
        const source = await pager.source(doc);
        const file = await open(source.path, "r");
        try {
          if ((await file.stat()).size > 8 * 1024 * 1024) throw new Error("Selection exceeds the terminal clipboard limit");
          return await file.readFile("utf8");
        } finally { await file.close(); }
      }

      const dialogue = turn.dialogue ? fileDocument(turn.dialogue.path, "reply") : undefined;
      let rawReply: string | undefined;
      if (codeOnly && dialogue) {
        rawReply = await read(dialogue);
        const { reply } = readDialogue(turn.dialogue!.path, rawReply);
        const snippet = replyLines(reply).filter(row => row.language !== undefined)
          .map(row => safeText(row.text)).join("\n").trimEnd();
        if (snippet) { terminal.copy(snippet); notice("Copied code via OSC 52"); return; }
      }
      const text = await read(scope);
      if (text.trim()) {
        terminal.copy(text);
        notice(scope.kind === "file" && scope.format === "log" ? "Copied log via OSC 52" : "Copied diff via OSC 52");
      } else if (dialogue) {
        const entry = readDialogue(turn.dialogue!.path, rawReply ?? await read(dialogue));
        terminal.copy(entry.reply.split("\n").map(safeText).join("\n"));
        notice("Copied reply via OSC 52");
      } else notice("Nothing to copy in this view");
    });
  }

  function handleOverlay(data: string, paste?: boolean): void {
    const active = overlay!;
    const key = paste ? "PASTE" : editorKey(data);
    if (!paste && (key === navMarker || key === "\x03")) { setOverlay(); return; }
    const character = !paste && /^[^\x00-\x1f\x7f-\x9f]+$/u.test(data);
    if (active.kind === "field") {
      if (key === "ENTER") active.submit(active.editor.text.trim());
      else if (key !== "SHIFT_ENTER" || active.multiline) {
        const content = paste ? data.replace(/\r\n?/g, "\n").split("\n").map(safeText).join(active.multiline ? "\n" : " ") : undefined;
        active.editor.edit(key, character, content);
      }
    } else {
      const choices = active.choices();
      if (!paste && key === "?" && (active.title === "Command Palette" || active.title === "Keyboard shortcuts")) {
        showHelp();
      } else if (key === "ENTER") {
        if (active.accept) active.accept();
        else choices[active.selected]?.run();
      } else if (key === "UP" || key === "DOWN" || (!active.filter && ["j", "k"].includes(key))) {
        const step = key === "UP" || key === "k" ? -1 : 1;
        active.selected = Math.max(0, Math.min(choices.length - 1, active.selected + step));
      } else if (key === " " && active.toggle) active.toggle(active.selected);
      else if (active.filter?.edit(key, character, paste ? safeText(data) : undefined)) active.selected = 0;
    }
    schedule();
  }

  function handleKey(data: string, paste?: boolean): void {
    if (stopped) return;
    if (!paste) {
      if (data === "\x1b[I" || data === "\x1b[O") {
        terminalFocused = data === "\x1b[I";
        syncFocus();
        return;
      }
      if (/^(?:\x02|\x1b\[(?:98;5u|27;5;98~))$/.test(data)) { actionMenu(); return; }
      if (nav.hasSpace && /^(?:\x07|\x1b\[(?:103;5u|27;5;103~))$/.test(data)) { toggleDrawer(); return; }
      if (/^\x1b\[(?:1;)?6[AB]$/.test(data)) { stepSpace(data.endsWith("A") ? -1 : 1); return; }
      const slot = /^\x1b([1-9])$/.exec(data)?.[1];
      const kittySlot = /^\x1b\[(49|5[0-7]);3u$/.exec(data)?.[1];
      if (slot || kittySlot) {
        const index = slot ? Number(slot) - 1 : Number(kittySlot) - 49;
        const workspace = nav.tasks()[index];
        if (workspace) { switchSpace(workspace.id); return; }
      }
      const arrow = /^\x1b\[(?:1;)?([2359])([ABCD])$/.exec(data);
      if (nav.hasSpace && arrow && (arrow[1] !== "2" || (!overlay && (history || drawer)))) {
        const direction = arrow[2];
        if (direction === "D" || direction === "C") { stepBranch(direction === "D" ? -1 : 1); return; }
        if (!overlay) { stepHistory(direction === "A" ? -1 : 1); return; }
      }
    }
    if (overlay) { handleOverlay(data, paste); return; }
    if (!paste && data === "?" && (drawer || history || !nav.hasSpace)) { showHelp(); return; }
    if (drawer) {
      if (paste) return;
      const key = editorKey(data);
      if (key === navMarker) returnLive();
      else if (key === "UP" || key === "k") stepCheckpoint(-1);
      else if (key === "DOWN" || key === "j") stepCheckpoint(1);
      else if (key === "PAGE_UP" || key === "\x15") scrollDiff(-Math.max(1, geometry().rows - 4));
      else if (key === "PAGE_DOWN" || key === "\x04") scrollDiff(Math.max(1, geometry().rows - 4));
      else if (key === "f") chooseProgram("fork");
      else if (key === "d") compare();
      else if (key === "m") startReview("apply");
      else if (key === "e") startReview("export");
      else if (key === "y") yank();
      else if (key === "ENTER" && alternate?.review) submitReview(alternate.review);
      else if (key === "c") saveCheckpoint();
      else if (key === "l" && nav.turn.logPath) {
        alternate = { document: fileDocument(nav.turn.logPath, "log"), title: `Z${nav.turn.depth} · Log`, offset: 0 };
        schedule();
      }
      return;
    }
    if (history) {
      if (paste) return;
      const key = editorKey(data);
      if (key === navMarker) returnLive();
      else if (key === "b") chooseProgram("fork");
      else if (key === "y") yank();
      else if (key === "d" || key === "c") {
        const selected = key === "d" ? "diff" : "code";
        historyMode = historyMode === selected ? "full" : selected;
        historyLastOffset = undefined;
        saveSoon();
        schedule();
      }
      else if (key === "UP" || key === "k") scrollHistory(-1);
      else if (key === "DOWN" || key === "j") scrollHistory(1);
      else if (key === "PAGE_UP" || key === "\x15") scrollHistory(-Math.max(1, geometry().rows - 5));
      else if (key === "PAGE_DOWN" || key === "\x04") scrollHistory(Math.max(1, geometry().rows - 5));
      return;
    }
    const id = focus?.branchId;
    if (!id) return;
    if (opening.has(id) && !infos.has(id)) {
      if (queued?.branchId !== id) queued = { branchId: id, keys: [], size: 0 };
      if (queued.size + data.length <= 128 * 1024) {
        queued.keys.push({ data, paste });
        queued.size += data.length;
      }
    } else if ((infos.get(id)?.activity === "exited" || (!infos.has(id) && failed.has(id))) && data === "\r") chooseProgram("restart");
    else sendInput(id, data, paste);
  }

  function handleMouse(event: PaneMouse): void {
    const { left } = geometry();
    const x = event.x - 1;
    const y = event.y - 1;
    const wheel = (event.button & 64) !== 0;
    const motion = (event.button & 32) !== 0;
    if (!event.released && !wheel && !motion) {
      const target = hit.find(item => item.y === y && x >= item.x && x < item.x + item.width);
      const button = event.button & 3;
      if (button === 0 && target) { target.action(); return; }
      if (button === 2 && target?.context) { target.context(left + 1, y); return; }
      if (button === 0 && overlay) { setOverlay(); return; }
    }
    const delta = (event.button & 1) ? 1 : -1;
    if (overlay) {
      if (wheel && overlay.kind === "menu") {
        overlay.selected = Math.max(0, Math.min(overlay.choices().length - 1, overlay.selected + delta));
        schedule();
      }
    } else if (nav.hasSpace && wheel && (event.button & 8)) {
      stepHistory(delta);
    } else if (wheel && !event.released && (event.button & 3) < 2 && x >= 0 && x < left && nav.hasSpace && visibleWorktrees &&
               y >= visibleWorktrees.top && y < visibleWorktrees.bottom &&
               visibleWorktrees.workspaceId === nav.state.workspaceId && visibleWorktrees.branchId === nav.branch.id) {
      const { workspaceId, branchId, max, start } = visibleWorktrees;
      const current = worktreeOffsets.get(workspaceId)?.start ?? start;
      const next = Math.max(0, Math.min(max, current + delta));
      if (next !== current) {
        worktreeOffsets.set(workspaceId, { branchId, start: next });
        schedule();
      }
    } else if (drawer && wheel && x >= left && y >= 1) {
      if (x < treeAt + treeSize) stepCheckpoint(delta);
      else scrollDiff(delta * 3);
    } else if (history && wheel && x >= left && y >= 1) {
      scrollHistory(delta * 3);
    } else if (!drawer && !history && focus && x >= left && y >= 1 && x - left < focus.cols && y <= focus.rows) {
      void client.call("paneMouse", { branchId: focus.branchId,
        event: { ...event, x: x - left + 1, y } }).catch(error => notice(errorMessage(error)));
    }
  }

  function quit(error?: unknown): void {
    if (stopped) return;
    stopped = true;
    exitError = error;
    finish();
  }

  const interrupt = () => { process.exitCode = 130; quit(); };
  const terminate = () => { process.exitCode = 143; quit(); };
  const hangup = () => quit();
  const crash = (error: Error) => quit(error);
  process.once("SIGINT", interrupt);
  process.once("SIGTERM", terminate);
  process.once("SIGHUP", hangup);
  process.once("uncaughtException", crash);
  process.stdout.on("drain", schedule);
  client.onClose = () => quit(new Error("Splay daemon disconnected"));
  client.onChange = () => { if (!stopped) void reload().catch(error => notice(errorMessage(error))); };
  client.onPaneInfo = info => {
    infos.set(info.branchId, info);
    paneInfoRevision++;
    schedule();
  };
  client.onNotification = update => {
    updateNotification(update);
    paneInfoRevision++;
    schedule();
  };
  client.onNotificationSounds = enabled => { soundsEnabled = enabled; };
  client.onPaneFrame = frame => {
    const previous = frames.get(frame.branchId);
    const screen = frame.full ? Array<CellRun[]>(frame.rows).fill([]) : previous?.screen;
    if (!screen) return;
    for (const [row, cells] of frame.lines) screen[row] = cells;
    frames.delete(frame.branchId);
    frames.set(frame.branchId, { ...frame, screen });
    if (frames.size > 24) frames.delete(frames.keys().next().value!);
    if (nav.hasSpace && nav.branch.id === frame.branchId && !drawer && !history) schedule();
  };

  try {
    await terminal.enter();
    syncFocus();
    schedule();
    await done;
    if (exitError) throw exitError;
  } finally {
    clearTimeout(viewTimer);
    clearTimeout(noticeTimer);
    clearTimeout(animation);
    clearImmediate(redraw);
    process.removeListener("SIGINT", interrupt);
    process.removeListener("SIGTERM", terminate);
    process.removeListener("SIGHUP", hangup);
    process.removeListener("uncaughtException", crash);
    process.stdout.off("drain", schedule);
    client.onPaneFrame = undefined;
    client.onPaneInfo = undefined;
    client.onNotification = undefined;
    client.onNotificationSounds = undefined;
    client.onChange = undefined;
    pager.close();
    await terminal.leave();
    rememberSpace();
    await client.call("view", nav.state).catch(() => {});
  }
}
