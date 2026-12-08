import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { blanks, cells, defaultBg, defaultFg, fit, paneStyle, sliceCells } from "./cells";
import { Composer } from "./composer";
import { readDialogue, replyLines } from "./dialogue";
import { Navigation } from "./navigation";
import { diffDocument, fileDocument, Pager, type Document } from "./pager";
import type { RenderLine } from "./page-worker";
import { TerminalScreen } from "./terminal";
import { palette, rgbSgr } from "./theme";
import { cellWidth, ellipsis, safeText } from "./text";
import { errorMessage, type ApplyPreview, type Branch, type CellRun, type DiffStat, type PaneFrame, type PaneInfo,
  type PaneMouse, type PaneProgram, type PaneSize, type Snapshot, type Turn, type ViewState } from "./types";
import type { Client } from "./wire";

const mutedFg = rgbSgr(38, palette.muted);
const dimFg = rgbSgr(38, palette.dim);
const warmFg = rgbSgr(38, palette.peach);
const amberFg = rgbSgr(38, palette.amber);
const emeraldFg = rgbSgr(38, palette.emerald);
const roseFg = rgbSgr(38, palette.rose);
const sidebarBg = rgbSgr(48, palette.sidebar);
const topBg = sidebarBg;
const panelBg = rgbSgr(48, palette.raised);
const warmBg = rgbSgr(48, palette.selection);
const hair = rgbSgr(38, palette.hairline);
const addedBg = rgbSgr(48, palette.added);
const removedBg = rgbSgr(48, palette.removed);
const sidebarStyle = defaultFg + ";" + sidebarBg;
const barStyle = mutedFg + ";" + topBg;
const selected = warmFg + ";" + warmBg + ";1";
const panelStyle = defaultFg + ";" + panelBg;
const mutedPanel = mutedFg + ";" + panelBg;
const muted = mutedFg + ";" + defaultBg;
const compact = new Intl.NumberFormat("en", { notation: "compact", maximumFractionDigits: 0 });
const navMarker = "\x1b";
const sidebarColumns = 24;
const dividerColumns = 1;
const spinnerFrames = "⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏";
const agentColors: Record<PaneProgram, string> = {
  codex: emeraldFg, claude: rgbSgr(38, palette.terracotta), agy: rgbSgr(38, palette.periwinkle), shell: rgbSgr(38, palette.stone),
};
type SpaceView = NonNullable<ViewState["spaceViews"]>[string];

interface Hit {
  x: number;
  y: number;
  width: number;
  action: () => void;
}

interface Choice { label: string; detail?: string; run: () => void }
interface Menu {
  kind: "menu";
  title: string;
  choices: () => Choice[];
  selected: number;
  hint?: string;
  filter?: Composer;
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

function visibleWindow(total: number, active: number, count: number): number {
  return Math.max(0, Math.min(total - count, active - Math.floor(count / 2)));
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

function worktreeTree(branches: Branch[]): { branch: Branch; edge: string }[] {
  const ids = new Set(branches.map(branch => branch.id));
  const children = new Map<string | null, Branch[]>();
  for (const branch of branches) {
    const parent = branch.fromBranchId && ids.has(branch.fromBranchId) ? branch.fromBranchId : null;
    const siblings = children.get(parent) ?? [];
    siblings.push(branch);
    children.set(parent, siblings);
  }
  const rows: { branch: Branch; edge: string }[] = [];
  function append(parent: string | null, stems: string): void {
    const siblings = children.get(parent) ?? [];
    siblings.forEach((branch, index) => {
      const last = index === siblings.length - 1;
      rows.push({ branch, edge: parent ? stems + (last ? "└─" : "├─") : "" });
      append(branch.id, parent ? stems + (last ? "  " : "│ ") : "");
    });
  }
  append(null, "");
  return rows;
}

const contentCache = new WeakMap<RenderLine, { width: number; runs: CellRun[] }>();

function contentRow(line: RenderLine | undefined, width: number): CellRun[] {
  const cached = line && contentCache.get(line);
  if (cached?.width === width) return cached.runs;
  const tone = line?.tone;
  const bg = tone === "addition" ? addedBg : tone === "deletion" ? removedBg
    : tone === "file" || tone === "prompt" ? panelBg : tone === "hunk" ? sidebarBg : defaultBg;
  const base = defaultFg + ";" + bg;
  const prefix = [blanks(1, base)];
  if (line?.old !== undefined || line?.next !== undefined) {
    const number = (value: number | undefined) => (value === undefined ? "" : String(value)).padStart(4);
    prefix.push(cells(`${number(line.old)} ${number(line.next)} │ `, dimFg + ";" + bg));
  }
  const text = line?.cells ?? (line?.spans ?? []).map(span => cells(span.text,
    span.sgr?.startsWith("38;") ? span.sgr + ";" + bg : span.sgr ? base + ";" + span.sgr : base));
  const runs = fit([...prefix, ...text], width, base);
  if (line) contentCache.set(line, { width, runs });
  return runs;
}

function stats(changes: DiffStat | undefined, bg: string): CellRun[] {
  if (!changes?.files) return [];
  const runs: CellRun[] = [];
  if (changes.added) runs.push(cells("+" + compact.format(changes.added), emeraldFg + ";" + bg));
  if (changes.added && changes.deleted) runs.push(blanks(1, mutedFg + ";" + bg));
  if (changes.deleted) runs.push(cells("-" + compact.format(changes.deleted), roseFg + ";" + bg));
  if (!runs.length) runs.push(cells(`${changes.files}f`, mutedFg + ";" + bg));
  return runs;
}

export async function runTui(client: Client, snapshot: Snapshot, workspaceId: string, prefer?: PaneProgram): Promise<void> {
  const initial = await client.call("panes", null).catch(error => {
    if (errorMessage(error) === "Unknown daemon command") {
      throw new Error("The running daemon predates PTY support. Detach from any active work first, then run splay --shutdown and relaunch.");
    }
    throw error;
  });
  const nav = new Navigation(snapshot, workspaceId);
  const infos = new Map(initial.map(info => [info.branchId, info]));
  const frames = new Map<string, Frame>();
  const opening = new Set<string>();
  const failed = new Map<string, string>();
  let queued: { branchId: string; keys: { data: string; paste?: boolean }[]; size: number } | undefined;
  let focus: { branchId: string } & PaneSize | undefined;
  let sidebar = snapshot.view?.sidebar !== false;
  let drawer = false;
  let drawerDirection: -1 | 1 = -1;
  let history = false;
  let historyMode: SpaceView["mode"] = "full";
  let historyLastOffset: number | undefined;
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
  let revision = snapshot.revision;
  let refreshing: Promise<void> | undefined;
  let dirty = false;
  let pending = false;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const terminal = new TerminalScreen(handleKey, handleMouse, () => { syncFocus(); schedule(); });
  const pager = new Pager(client, error => { if (error) notice(error); else schedule(); });

  function geometry() {
    const { width, height } = terminal.dimensions();
    const left = sidebar && width >= 51 ? sidebarColumns + dividerColumns : 0;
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
    nav.state.spaceViews ??= {};
    nav.state.spaceViews[nav.workspace.id] = { screen: drawer ? "drawer" : history ? "history" : "live", mode: historyMode };
  }

  function command(action: () => Promise<unknown>): void {
    if (pending) return;
    pending = true;
    void action().catch(error => notice(errorMessage(error))).finally(() => {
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
    const view = nav.state.spaceViews?.[nav.workspace.id];
    history = view?.screen === "history";
    drawer = view?.screen === "drawer";
    historyMode = view?.mode ?? "full";
    historyLastOffset = undefined;
    afterNav();
  }

  function stepSpace(delta: -1 | 1): void {
    const spaces = nav.tasks();
    const index = spaces.findIndex(space => space.id === nav.workspace.id);
    switchSpace(spaces[(index + delta + spaces.length) % spaces.length].id);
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
    overlay = next;
    syncFocus();
    schedule();
  }

  function sendInput(branchId: string, data: string, paste?: boolean): void {
    void client.call("paneInput", { branchId, data, paste }).catch(error => notice(errorMessage(error)));
  }

  async function openPane(branchId: string, program?: PaneProgram, prompt?: string): Promise<void> {
    if (opening.has(branchId)) return;
    opening.add(branchId);
    failed.delete(branchId);
    schedule();
    try {
      const { cols, rows } = geometry();
      const info = await client.call("paneOpen", { branchId, program, prompt, cols: Math.max(2, cols), rows });
      infos.set(branchId, info);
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
    if (drawer || history || overlay || !nav.branch.path) {
      if (focus) {
        focus = undefined;
        void client.call("paneFocus", null).catch(error => notice(errorMessage(error)));
      }
      return;
    }
    const { cols, rows } = geometry();
    const next = { branchId: nav.branch.id, cols: Math.max(2, cols), rows };
    if (focus?.branchId !== next.branchId || focus.cols !== next.cols || focus.rows !== next.rows) {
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
        const fresh = await client.call("snapshotIfChanged", { revision }).catch(error => {
          if (errorMessage(error) === "Unknown daemon command") return client.call("snapshot", { metadata: true });
          throw error;
        });
        if (!fresh) continue;
        const wasTip = nav.turn.id === nav.branch.tipId;
        const id = nav.branch.id;
        nav.load(fresh);
        revision = fresh.revision;
        if (!history && wasTip && nav.branch.id === id && nav.turn.id !== nav.branch.tipId) nav.selectBranch(id, true);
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
    if (nav.sibling(delta)) {
      nav.x(delta);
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
    const dialogue = trail.filter(turn => !!turn.dialogue);
    return dialogue.length ? dialogue : trail;
  }

  function selectHistoryDepth(): void {
    if (!history) return;
    const trail = historyTrail();
    let index = trail.length - 1;
    while (index > 0 && trail[index].depth > nav.position.depth) index--;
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
      if (!stopped && !drawer && !overlay && nav.branch.id === branch) moveHistory(delta);
    }).catch(error => notice(errorMessage(error)));
  }

  function moveHistory(delta: -1 | 1): void {
    const trail = historyTrail();
    const index = history ? trail.findIndex(turn => turn.id === nav.turn.id) : trail.length;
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

  function addHit(x: number, y: number, width: number, action: () => void): void {
    if (width > 0) hit.push({ x, y, width, action });
  }

  function activity(branch: Branch): { icon: string; style: string; label?: PaneProgram; working: boolean } {
    const state = infos.get(branch.id)?.activity;
    const label = infos.get(branch.id)?.program ?? branch.program ?? branch.live?.agent;
    const attention = state === "attention" || (!state && ["approval", "error"].includes(branch.status));
    const working = state === "working" || (!state && branch.status === "running");
    return { icon: attention ? "!" : working ? spinnerFrames[spinner] : label ? "●" : "○",
      style: attention || working ? amberFg : label ? agentColors[label] : dimFg, label, working };
  }

  function tickSpinner(): void {
    if (animation || !nav.workspaceBranches().some(branch => branch.path && activity(branch).working)) return;
    animation = setTimeout(() => {
      animation = undefined;
      spinner = (spinner + 1) % spinnerFrames.length;
      schedule();
    }, 100).unref();
  }

  function sidebarRows(height: number, width: number): CellRun[][] {
    if (!width) return Array.from({ length: height }, () => []);
    const inner = width - dividerColumns;
    const spaces = nav.tasks();
    const branches = worktreeTree(nav.workspaceBranches().filter(branch => !!branch.path));
    const rows = Array.from({ length: height }, () => [blanks(inner, sidebarStyle)]);
    const spacesHeight = Math.min(Math.max(1, spaces.length), Math.max(1, Math.floor((height - 4) * .45)));
    const divide = spacesHeight + 1;
    const section = (y: number, label: string) => {
      if (y < height) rows[y] = fit([cells("  " + label, mutedFg + ";" + sidebarBg, inner)], inner, sidebarStyle);
    };
    section(0, "spaces");
    const start = visibleWindow(spaces.length, spaces.findIndex(space => space.id === nav.workspace.id), spacesHeight);
    for (const [i, space] of spaces.slice(start, start + spacesHeight).entries()) {
      const y = i + 1;
      if (y >= height - 1) break;
      const active = space.id === nav.workspace.id;
      const style = active ? selected : sidebarStyle;
      const label = spaceLabel(space.root, space.name);
      rows[y] = fit([cells((active ? " ▏" : "  ") + ellipsis(label, inner - 3), style)], inner, style);
      addHit(0, y, inner, () => switchSpace(space.id));
    }
    if (divide < height) rows[divide] = [cells("─".repeat(inner), hair + ";" + sidebarBg)];
    section(divide + 1, "worktrees");
    const hints = height >= 9 ? 2 : 0;
    const available = Math.max(0, height - divide - 3 - hints);
    const from = visibleWindow(branches.length, branches.findIndex(({ branch }) => branch.id === nav.branch.id), available);
    for (const [i, { branch, edge }] of branches.slice(from, from + available).entries()) {
      const y = divide + 2 + i;
      const active = branch.id === nav.branch.id;
      const bg = active ? warmBg : sidebarBg;
      const style = active ? selected : sidebarStyle;
      const state = activity(branch);
      const badges = stats(branch.changes, bg);
      const end = badges.reduce((width, run) => width + run[1], 0);
      const indent = edge.length <= 6 ? edge : " …" + edge.slice(-2);
      const agent = state.label ?? "";
      const left = 3 + cellWidth(indent);
      const nameWidth = Math.max(2, inner - left - (agent ? agent.length + 1 : 0) - (end ? end + 1 : 0));
      const name = safeText(branch.name).replace(/^fork ([a-f0-9]{6})$/, "$1");
      let short = ellipsis(name, nameWidth);
      if (branches.some(({ branch: peer }) => peer.id !== branch.id && ellipsis(safeText(peer.name), nameWidth) === short)) {
        const id = branch.id.replace(/-/g, "").slice(0, Math.min(4, nameWidth));
        short = nameWidth > id.length + 1 ? ellipsis(name, nameWidth - id.length - 1) + id : id;
      }
      const label = agent ? [cells(" " + agent, (state.label ? agentColors[state.label] : mutedFg) + ";" + bg)] : [];
      const gap = Math.max(0, inner - left - cellWidth(short) - (agent ? agent.length + 1 : 0) - end);
      rows[y] = fit([
        cells(" " + indent, hair + ";" + bg), cells(state.icon + " ", state.style + ";" + bg),
        cells(short, style), ...label, blanks(gap, style), ...badges,
      ], inner, style);
      addHit(0, y, inner, () => switchBranch(branch.id));
    }
    if (height > 2) {
      const bottom = height - 1 - hints;
      rows[bottom] = fit([cells(" [ + ] ", warmFg + ";" + panelBg), cells(" [ menu ] ", mutedPanel)], inner, sidebarStyle);
      addHit(0, bottom, 7, addMenu);
      addHit(7, bottom, inner - 7, actionMenu);
      if (hints) {
        const style = mutedFg + ";" + sidebarBg;
        const modifier = process.platform === "darwin" ? "Alt" : "Ctrl";
        rows[height - 2] = fit([cells(` ${modifier}+↑↓ Z · ${modifier}+←→ X`, style)], inner, style);
        rows[height - 1] = fit([cells(" Ctrl+B menu  ⇧↑↓ W", style)], inner, style);
      }
    }
    return rows.map(row => [...row, cells("│", hair + ";" + sidebarBg)]);
  }

  function topRow(width: number, left: number): CellRun[] {
    const list = activeTab();
    const index = Math.max(0, list.findIndex(branch => branch.id === nav.branch.id));
    const trail = drawer ? nav.trail() : history ? historyTrail() : [];
    const selectedTurn = trail.findIndex(turn => turn.id === nav.turn.id);
    const position = Math.max(1, selectedTurn + 1);
    const coordinates = !drawer && !history ? " ● LIVE "
      : width >= 46 ? ` Z ${position}/${trail.length} · X ${index + 1}/${Math.max(1, list.length)} ` : ` Z ${position} `;
    const badge = [cells(coordinates, warmFg + ";" + panelBg + ";1", Math.max(0, width - 2))];
    if (width >= 48) {
      const counts = stats(nav.branch.changes, topBg);
      if (counts.length) badge.unshift(blanks(1, barStyle), ...counts, blanks(2, barStyle));
      badge.push(cells(" [Diffs] ", barStyle));
    }
    const badgeWidth = badge.reduce((sum, run) => sum + run[1], 0);
    const available = Math.max(0, width - badgeWidth - 3);
    const label = (branch: Branch) => ` ${safeText(branch.name)} `;
    const tabWidth = (branch: Branch) => cellWidth(label(branch)) + 2;
    let from = index;
    let used = list[index] ? Math.min(available, tabWidth(list[index])) : 0;
    while (from > 0 && used + tabWidth(list[from - 1]) <= available) used += tabWidth(list[--from]);
    const out: CellRun[] = [];
    let x = 0;
    for (const branch of list.slice(from)) {
      if (x + 2 >= available) break;
      const bg = branch.id === nav.branch.id ? warmBg : topBg;
      const state = activity(branch);
      const tab = cells(ellipsis(label(branch), available - x - 2), branch.id === nav.branch.id ? selected : barStyle);
      out.push(cells(" " + state.icon, state.style + ";" + bg), tab);
      addHit(left + x, 0, tab[1] + 2, () => switchBranch(branch.id));
      x += tab[1] + 2;
    }
    const add = cells(" + ", barStyle, width - badgeWidth - x);
    addHit(left + x, 0, add[1], addMenu);
    out.push(add);
    x += add[1];
    out.push(blanks(Math.max(0, width - x - badgeWidth), barStyle), ...badge);
    addHit(left + width - badgeWidth, 0, badgeWidth, toggleDrawer);
    return out;
  }

  function historyRows(count: number, width: number): CellRun[][] {
    const turn = nav.turn;
    const trail = historyTrail();
    const index = trail.findIndex(item => item.id === turn.id);
    const precedents = trail.slice(Math.max(0, index - Math.min(2, Math.max(0, count - 4))), Math.max(0, index));
    const title = (item: Turn) => `Z${item.depth}: ${safeText(item.label)}`;
    const headers = precedents.map((item, index) => {
      const indent = " ".repeat(precedents.length - index + 1);
      const style = (index === precedents.length - 1 ? mutedFg : dimFg) + ";" + sidebarBg;
      return fit([cells(indent + ellipsis(title(item), width - indent.length), style)], width, style);
    });
    const accent = cells("┃", amberFg + ";" + panelBg);
    const counts = stats(turn.changes, panelBg);
    const reserved = counts.reduce((sum, run) => sum + run[1], 0);
    const heading = cells(" [" + ellipsis(title(turn), Math.max(0, width - reserved - 6)) + "]",
      warmFg + ";" + panelBg + ";1");
    headers.push(fit([accent, heading, ...(reserved ? [blanks(2, panelStyle), ...counts] : [])], width, panelStyle));
    const room = Math.max(0, count - headers.length - 1);
    const inner = Math.max(0, width - 2);
    const diff = diffDocument(turn);
    const format = historyMode === "code" ? "code" : "reply";
    const reply = historyMode !== "diff" && turn.dialogue ? fileDocument(turn.dialogue.path, format, inner - 1) : undefined;
    const replyCount = reply ? pager.total(reply) : 0;
    const wantsDiff = !reply || turn.changes?.files !== 0;
    const diffCount = wantsDiff ? pager.total(diff) : 0;
    const canShowDiff = wantsDiff && (!reply || diffCount !== 0);
    const divider = reply && canShowDiff && replyCount !== 0 ? 2 : 0;
    const offsetKey = historyScrollKey();
    const requested = nav.state.offsets[offsetKey] ?? 0;
    historyLastOffset = replyCount === undefined || diffCount === undefined ? undefined
      : Math.max(0, replyCount + divider + diffCount - room);
    const from = Math.min(historyLastOffset ?? requested, requested);
    if (reply) pager.request(reply, from, Math.min(room + 5, Math.max(0, (replyCount ?? Infinity) - from)));
    if (canShowDiff && (replyCount ?? 0) + divider < from + room + 5) {
      pager.request(diff, Math.max(0, from - (replyCount ?? 0) - divider), room + 5);
    }

    // Warm adjacent turns after the active document is readable.
    if (replyCount !== undefined && diffCount !== undefined) {
      for (const neighbor of [trail[index - 1], trail[index + 1]]) {
        if (!neighbor) continue;
        if (historyMode !== "diff" && neighbor.dialogue) pager.request(fileDocument(neighbor.dialogue.path, format, inner - 1), 0, room);
        if (historyMode === "diff" || !neighbor.dialogue || neighbor.changes?.files !== 0) pager.request(diffDocument(neighbor), 0, room);
      }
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
        if (divider && next === 1) line = { tone: "file", spans: [{ text: "Changes in this turn", sgr: warmFg + ";1" }] };
        else if (canShowDiff && next >= divider) line = pager.line(diff, next - divider);
        if (y === 0 && !replyCount && diffCount === 0) message = historyMode === "code"
          ? "No code or file changes in this turn" : "No file changes in this turn";
        if (!reply && next === 0 && diffCount === undefined) message = "Loading diff…";
      }
      const row = message ? fit([cells(" " + message, muted)], inner) : contentRow(line, inner);
      return fit([accent, ...row, blanks(1)], width);
    });
    const liveHint = " ↓ Live ";
    const hints = brief || `d ${historyMode === "diff" ? "full" : "diff"}  ·  c ${historyMode === "code" ? "full" : "code"}  ·  y copy  ·  b fork`;
    const footer = fit([cells(" " + ellipsis(hints, width - liveHint.length - 1), barStyle)], Math.max(0, width - liveHint.length), barStyle);
    return [...headers, ...body, fit([...footer, cells(liveHint, warmFg + ";" + panelBg)], width, barStyle)].slice(0, count);
  }

  function drawerRows(count: number, width: number, left: number): CellRun[][] {
    const trail = nav.trail();
    const doc = document();
    const total = pager.total(doc);
    const offset = alternate?.offset ?? nav.offset;
    const chosen = trail.findIndex(turn => turn.id === nav.turn.id);
    treeSize = width >= 49 ? Math.min(24, Math.floor(width / 3)) : 0;
    treeAt = left;
    const room = width - treeSize;
    const review = alternate?.review;
    const title = alternate?.title ?? `Z${nav.turn.depth}  ${safeText(nav.turn.label)}`;
    const controls = review
      ? review.preview.conflicts.length && review.kind === "apply"
        ? "Resolve conflicts in the source checkout  ·  Esc close"
        : review.kind === "apply" ? "Enter confirm  ·  PgUp/PgDn scroll  ·  Esc close" : "Enter name branch  ·  Esc close"
      : "d compare  ·  m apply  ·  e export  ·  y copy  ·  c checkpoint  ·  f fork";
    const conflict = review?.kind === "apply" && review.preview.conflicts.length ? review.preview.conflicts : undefined;
    const headers = review ? 2 : 1;
    const rows = Math.max(0, count - headers - 1);
    if (!conflict) {
      pager.request(doc, offset, rows + 8);
      if (!alternate && total !== undefined) {
        const upcoming = drawerDirection < 0 ? nav.previous() : nav.next();
        if (upcoming) pager.request(diffDocument(upcoming), nav.state.offsets[upcoming.id] ?? 0, rows + 8);
      }
    }
    const start = visibleWindow(trail.length, chosen, count - 2);
    return Array.from({ length: count }, (_, y) => {
      let main: CellRun[];
      if (y === 0) main = [cells(" " + ellipsis(title, room - 1), warmFg + ";" + topBg)];
      else if (y === count - 1) main = [cells(" " + ellipsis(brief || controls, room - 1), barStyle)];
      else if (review && y === 1) {
        main = [cells(" " + ellipsis(conflict ? `${conflict.length} conflicting paths`
          : `${review.preview.paths.length} paths · ${review.preview.source}`, room - 1), muted)];
      } else {
        const at = offset + y - headers;
        if (conflict) main = at < conflict.length ? [cells(" " + safeText(conflict[at]), warmFg + ";" + defaultBg)] : [];
        else {
          const line = pager.line(doc, at);
          main = line ? contentRow(line, room) : [];
          if (at === 0 && total === 0 && !review) main = [cells(" No changes in this checkpoint", muted)];
          if (at === 0 && total === undefined) main = [cells(" Loading diff…", muted)];
        }
      }
      const filled = fit(main, room, y === 0 || y === count - 1 ? barStyle : paneStyle);
      if (!treeSize) return filled;
      const turn = y > 0 && y < count - 1 ? trail[start + y - 1] : undefined;
      const style = turn?.id === nav.turn.id ? selected : sidebarStyle;
      const text = y === 0 ? " checkpoints" : turn ? ` Z${turn.depth}  ${safeText(turn.label)}` : "";
      if (turn) addHit(left, y + 1, treeSize - 1, () => {
        nav.selectCheckpoint(turn);
        alternate = undefined;
        saveSoon();
        schedule();
      });
      return [...fit([cells(ellipsis(text, treeSize - 1), style)], treeSize - 1, style),
        cells("│", hair + ";" + sidebarBg), ...filled];
    });
  }

  function overlayRows(body: CellRun[][], width: number, left: number): void {
    const popup = overlay;
    if (!popup || !body.length || width < 4) return;
    const panelWidth = Math.min(width, 61);
    const x = Math.floor((width - panelWidth) / 2);
    const interior = panelWidth - 2;
    const inner = Math.max(1, interior - 4);
    const edge = hair + ";" + panelBg;
    const border = body.length >= 5;
    const choices = popup.kind === "menu" ? popup.choices() : [];
    const filter = popup.kind === "menu" ? popup.filter : undefined;
    const count = Math.max(0, Math.min(choices.length, body.length - (border ? 4 : 2) - Number(!!filter)));
    const titled = [cells("  " + ellipsis(popup.title, inner), warmFg + ";" + panelBg + ";1")];
    const rows: CellRun[][] = border ? [[cells("╭" + "─".repeat(interior) + "╮", edge)]] : [];
    const wrapped = (line: CellRun[], style = panelStyle): CellRun[] => border
      ? [cells("│", edge), ...fit(line, interior, style), cells("│", edge)] : fit(line, panelWidth, style);
    rows.push(wrapped(titled));
    if (popup.kind === "menu") {
      if (filter) rows.push(wrapped([cells("  " + (filter.text ? filter.visible(inner, 1)[0] : "Type to filter"), mutedPanel)]));
      const first = visibleWindow(choices.length, popup.selected, count);
      for (let i = first; i < first + count; i++) {
        const choice = choices[i];
        const style = i === popup.selected ? selected : panelStyle;
        const detail = choice.detail ? "  " + safeText(choice.detail) : "";
        rows.push(wrapped([cells("  " + ellipsis(choice.label + detail, inner), style)], style));
      }
    } else {
      const lines = popup.editor.visible(inner, Math.max(1, Math.min(5, body.length - (border ? 4 : 2))));
      for (const line of lines) rows.push(wrapped([cells("  " + ellipsis(line, inner), panelStyle)]));
    }
    rows.push(wrapped([cells("  " + ellipsis(popup.hint ?? "↑↓ choose  ·  Enter select  ·  Esc close", inner), mutedPanel)]));
    if (border) rows.push([cells("╰" + "─".repeat(interior) + "╯", edge)]);
    const top = Math.floor((body.length - Math.min(rows.length, body.length)) / 2);
    const firstItem = 1 + Number(!!filter) + Number(border);
    const firstChoice = popup.kind === "menu" ? visibleWindow(choices.length, popup.selected, count) : 0;
    hit = [];
    for (const [y, row] of rows.slice(0, body.length).entries()) {
      const line = body[top + y];
      body[top + y] = [...sliceCells(line, 0, x), ...row, ...sliceCells(line, x + panelWidth, width)];
      const index = firstChoice + y - firstItem;
      if (popup.kind === "menu" && y >= firstItem && y < firstItem + count) {
        addHit(left + x, top + y + 1, panelWidth, () => {
          popup.selected = index;
          if (popup.toggle) popup.toggle(index);
          else choices[index].run();
          schedule();
        });
      }
    }
  }

  function draw(): void {
    const { width, height, left, cols, rows } = geometry();
    const paneWidth = width - left;
    hit = [];
    const side = sidebarRows(height, left);
    const top = topRow(paneWidth, left);
    const cached = frames.get(nav.branch.id);
    const frame = cached?.cols === cols && cached.rows === rows ? cached : undefined;
    const info = infos.get(nav.branch.id);
    treeSize = 0;
    const body = drawer ? drawerRows(height - 1, paneWidth, left)
      : history ? historyRows(height - 1, paneWidth)
      : Array.from({ length: height - 1 }, (_, y) => fit(frame?.screen[y] ?? [], paneWidth));
    if (!drawer && !history && !frame && !cached && height > 1) {
      const message = failed.get(nav.branch.id) ?? (nav.branch.path
        ? `Opening ${info?.program ?? nav.branch.program ?? "terminal"}…` : "Use + to fork a new worktree");
      body[0] = fit([cells(" " + ellipsis(message, paneWidth - 1), muted)], paneWidth);
    }
    if (!drawer && !history && body.length && (brief || info?.activity === "exited")) {
      const text = brief || `${info?.program} exited (${info?.exitCode ?? 0})  ·  Ctrl+B to reopen`;
      body[body.length - 1] = fit([cells(" " + ellipsis(text, paneWidth - 1), barStyle)], paneWidth, barStyle);
    }
    overlayRows(body, paneWidth, left);
    const cursor = !drawer && !history && !overlay && frame?.cursor && frame.cursor.x < paneWidth && frame.cursor.y < height - 1
      ? { x: left + frame.cursor.x, y: frame.cursor.y + 1, shape: frame.cursor.shape } : null;
    terminal.paint(side.map((row, y) => [...row, ...(y === 0 ? top : body[y - 1])]),
      cursor, !drawer && !history && !overlay && !!frame?.mouseMotion);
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
    if (overlay?.kind === "menu" && overlay.title === "Splay") { setOverlay(); return; }
    const canOpen = !infos.has(nav.branch.id) || infos.get(nav.branch.id)?.activity === "exited";
    const actions: Choice[] = [
      { label: "Switch Space or Repo", detail: "w", run: chooseSpace },
      { label: "New Chat / Task", detail: "W", run: newChat },
      { label: history ? "Fork here" : "Fork Branch", detail: history ? `Z${nav.turn.depth}` : "X",
        run: () => chooseProgram("fork") },
      { label: "New Agent Tab", run: () => chooseProgram("new") },
      { label: "Parallel Race Worktrees", run: chooseRace },
      { label: "Diffs and Checkpoints", run: () => { if (!drawer) toggleDrawer(); else setOverlay(); } },
      { label: "Rename branch", run: renameBranch },
      { label: "Apply to Main", run: () => startReview("apply") },
      { label: "Export Branch", run: () => startReview("export") },
      { label: "Prune unused branches & checkpoints", run: previewPrune },
      { label: sidebar ? "Hide Sidebar" : "Show Sidebar", run: () => {
        sidebar = !sidebar;
        nav.state.sidebar = sidebar;
        setOverlay();
        saveSoon();
      } },
      { label: "Detach", detail: "q", run: () => quit() },
      { label: "Shutdown Daemon", run: confirmShutdown },
    ];
    if (canOpen && nav.branch.path) actions.splice(4, 0, { label: "Open Program Here", run: () => chooseProgram("restart") });
    showChoices("Splay", actions);
  }

  function addMenu(): void {
    showChoices("Add to Splay", [
      { label: "New Chat / Task", detail: "W · fresh space in this repo", run: newChat },
      { label: "Fork Branch", detail: "X · isolated sibling worktree", run: () => chooseProgram("fork") },
    ]);
  }

  function newChat(): void {
    const directory = nav.workspace.root;
    const program = infos.get(nav.branch.id)?.program ?? nav.branch.program;
    showField("New Chat / Task", "Enter create  ·  Leave blank for the next chat name", name => command(async () => {
      const workspace = await client.call("attach", { directory, name, newTask: true });
      nav.load(await client.call("snapshot", { metadata: true }));
      prefer = program;
      switchSpace(workspace.id);
    }));
  }

  function renameBranch(): void {
    const branch = nav.branch;
    if (!branch.path) { notice("This branch has no worktree"); setOverlay(); return; }
    showField(`Rename ${safeText(branch.name)}`, "Enter save  ·  Esc cancel", name => command(async () => {
      if (!name) return;
      await client.call("rename", { branchId: branch.id, name });
      setOverlay();
      notice(`Renamed to ${name}`);
    }), branch.name);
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

  function forkPoint(live: boolean): { branchId: string; turnId: string; live: boolean } {
    return { branchId: nav.branch.id, turnId: nav.turn.id,
      live: !!nav.branch.path && (live || (!history && (!drawer || nav.turn.id === nav.branch.tipId))) };
  }

  async function checkpointFor(point: ReturnType<typeof forkPoint>): Promise<string> {
    return point.live ? (await client.call("capture", { branchId: point.branchId })).id : point.turnId;
  }

  function chooseProgram(mode: "fork" | "new" | "restart", name?: string): void {
    const point = forkPoint(mode === "new");
    command(async () => {
      const available = await programs();
      showChoices(mode === "restart" ? "Open Program Here" : `Start ${mode === "new" ? "a new tab" : `a fork at Z${nav.turn.depth}`}`, [
        ...available.map(program => ({ label: program, detail: program === "shell" ? "$SHELL" : undefined, run: () => {
          if (mode === "restart") {
            failed.delete(point.branchId);
            // Start the chosen process before refocusing this branch.
            command(async () => { await openPane(point.branchId, program); setOverlay(); });
          } else {
            command(async () => {
              const turnId = await checkpointFor(point);
              const branch = await client.call("fork", { branchId: point.branchId, turnId, name });
              try { await openPane(branch.id, program); }
              finally { await showBranch(branch.id); }
            });
          }
        } })),
        ...(mode === "fork" && !name ? [{ label: "Name the worktree…", run: () => showField("Worktree name", "Enter continue  ·  Esc cancel",
          value => { if (value) chooseProgram(mode, value); }) }] : []),
      ]);
    });
  }

  async function showBranch(id: string): Promise<void> {
    nav.load(await client.call("snapshot", { metadata: true }));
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
        hint: "Space or click select  ·  Enter continue  ·  Esc close",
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
              if (started.length !== branches.length) notice(`Started ${started.length} of ${branches.length} race panes`);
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
      { label: "Attach a repository…", run: () => showField("Repository path", "Enter attach  ·  Esc cancel", value => {
        if (!value) return;
        const directory = value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
        command(async () => {
          const workspace = await client.call("attach", { directory });
          nav.load(await client.call("snapshot", { metadata: true }));
          switchSpace(workspace.id);
        });
      }) }],
      hint: "Type to filter  ·  Enter switch  ·  Esc close",
    });
  }

  function compare(): void {
    const current = nav.branch;
    const peers = nav.workspaceBranches().filter(branch => branch.path && branch.id !== current.id);
    if (!peers.length) { notice("Create a sibling worktree to compare"); return; }
    showChoices("Compare worktree with", peers.map(peer => ({ label: safeText(peer.name), run: () => command(async () => {
      const source = await client.call("compareLive", { from: peer.id, to: current.id });
      alternate = { document: fileDocument(source.path, "diff"), title: `${peer.name} → ${current.name}`, offset: 0 };
      setOverlay();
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
      if (key === "ENTER") {
        if (active.accept) active.accept();
        else choices[active.selected]?.run();
      } else if (key === "UP" || key === "DOWN" || (!active.filter && ["j", "k"].includes(key))) {
        const step = key === "UP" || key === "k" ? -1 : 1;
        active.selected = Math.max(0, Math.min(choices.length - 1, active.selected + step));
      } else if (key === " " && active.toggle) active.toggle(active.selected);
      else if (key === "q" && active.title === "Splay") quit();
      else if (key === "w" && active.title === "Splay") chooseSpace();
      else if (active.filter?.edit(key, character, paste ? safeText(data) : undefined)) active.selected = 0;
    }
    schedule();
  }

  function handleKey(data: string, paste?: boolean): void {
    if (stopped) return;
    if (!paste) {
      if (/^(?:\x02|\x1b\[(?:98;5u|27;5;98~))$/.test(data)) { actionMenu(); return; }
      if (/^(?:\x07|\x1b\[(?:103;5u|27;5;103~))$/.test(data)) { toggleDrawer(); return; }
      if (/^\x1b\[(?:1;)?6[AB]$/.test(data)) { stepSpace(data.endsWith("A") ? -1 : 1); return; }
      const slot = /^\x1b([1-9])$/.exec(data)?.[1];
      const kittySlot = /^\x1b\[(49|5[0-7]);3u$/.exec(data)?.[1];
      if (slot || kittySlot) {
        const index = slot ? Number(slot) - 1 : Number(kittySlot) - 49;
        const workspace = nav.tasks()[index];
        if (workspace) { switchSpace(workspace.id); return; }
      }
      const arrow = /^\x1b\[(?:1;)?([2359])([ABCD])$/.exec(data);
      if (arrow && (arrow[1] !== "2" || (!overlay && (history || drawer)))) {
        const direction = arrow[2];
        if (direction === "D" || direction === "C") { stepBranch(direction === "D" ? -1 : 1); return; }
        if (!overlay) { stepHistory(direction === "A" ? -1 : 1); return; }
      }
    }
    if (overlay) { handleOverlay(data, paste); return; }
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
      else if (key === "c") command(async () => {
        const turn = await client.call("capture", { branchId: nav.branch.id });
        await reload();
        nav.selectCheckpoint(turn);
        alternate = undefined;
        notice(`Z${turn.depth} · ${turn.label}`);
      });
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
    } else if (infos.get(id)?.activity === "exited" && data === "\r") chooseProgram("restart");
    else sendInput(id, data, paste);
  }

  function handleMouse(event: PaneMouse): void {
    const { left } = geometry();
    const x = event.x - 1;
    const y = event.y - 1;
    const wheel = (event.button & 64) !== 0;
    const motion = (event.button & 32) !== 0;
    if (!event.released && !wheel && !motion && (event.button & 3) === 0) {
      const target = hit.find(item => item.y === y && x >= item.x && x < item.x + item.width);
      if (target) { target.action(); return; }
    }
    const delta = (event.button & 1) ? 1 : -1;
    if (overlay) {
      if (wheel && overlay.kind === "menu") {
        overlay.selected = Math.max(0, Math.min(overlay.choices().length - 1, overlay.selected + delta));
        schedule();
      }
    } else if (wheel && (event.button & 8)) {
      stepHistory(delta);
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
    schedule();
  };
  client.onPaneFrame = frame => {
    const previous = frames.get(frame.branchId);
    const screen = frame.full ? Array<CellRun[]>(frame.rows).fill([]) : previous?.screen;
    if (!screen) return;
    for (const [row, cells] of frame.lines) screen[row] = cells;
    frames.delete(frame.branchId);
    frames.set(frame.branchId, { ...frame, screen });
    if (frames.size > 24) frames.delete(frames.keys().next().value!);
    if (nav.branch.id === frame.branchId && !drawer && !history) schedule();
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
    client.onChange = undefined;
    pager.close();
    await terminal.leave();
    rememberSpace();
    await client.call("view", nav.state).catch(() => {});
  }
}
