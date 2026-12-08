import { homedir } from "node:os";
import { basename, join } from "node:path";
import { blanks, cells, defaultBg, defaultFg, fit, paneStyle, sliceCells } from "./cells";
import { Composer } from "./composer";
import { Navigation } from "./navigation";
import { diffDocument, fileDocument, Pager, type Document } from "./pager";
import type { Span } from "./page-worker";
import { TerminalScreen } from "./terminal";
import { cellWidth, ellipsis, safeText } from "./text";
import { errorMessage, type ApplyPreview, type Branch, type CellRun, type PaneFrame, type PaneInfo,
  type PaneMouse, type PaneProgram, type PaneSize, type Snapshot, type Turn } from "./types";
import type { Client } from "./wire";

const mutedFg = "38;2;164;148;134";
const warmFg = "38;2;247;190;142";
const mintFg = "38;2;164;186;142";
const sidebarBg = "48;2;34;31;29";
const topBg = "48;2;38;33;30";
const panelBg = "48;2;48;41;36";
const warmBg = "48;2;69;50;39";
const hair = "38;2;81;65;55";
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

function fuzzy(text: string, input: string): boolean {
  const name = text.toLowerCase();
  let next = 0;
  for (const char of input.trim().toLowerCase()) {
    const found = name.indexOf(char, next);
    if (found < 0) return false;
    next = found + 1;
  }
  return true;
}

function contentCells(spans: Span[]): CellRun[] {
  return spans.map(span => {
    const color = span.color === undefined ? defaultFg : `38;5;${span.color}`;
    return cells(span.text, `${color};${span.prompt ? topBg : defaultBg}${span.bold ? ";1" : ""}`);
  });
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
  let history = false;
  let diffOnly = false;
  let historyLastOffset: number | undefined;
  let overlay: Menu | Field | undefined;
  let alternate: DrawerDocument | undefined;
  let brief = "";
  let noticeTimer: NodeJS.Timeout | undefined;
  let viewTimer: NodeJS.Timeout | undefined;
  let redraw: NodeJS.Immediate | undefined;
  let stopped = false;
  let exitError: unknown;
  let treeAt = 0;
  let treeSize = 0;
  let hit: Hit[] = [];
  let loading = false;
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
    clearTimeout(viewTimer);
    viewTimer = setTimeout(() => { void client.call("view", nav.state).catch(() => {}); }, 140).unref();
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
    history = false;
    nav.selectWorkspace(id);
    afterNav();
  }

  function toggleDrawer(): void {
    overlay = undefined;
    drawer = !drawer;
    alternate = undefined;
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

  async function reload(): Promise<void> {
    if (loading) { dirty = true; return; }
    loading = true;
    try {
      do {
        dirty = false;
        const fresh = await client.call("snapshot", { metadata: true });
        const wasTip = nav.turn.id === nav.branch.tipId;
        const id = nav.branch.id;
        nav.load(fresh);
        if (!history && wasTip && nav.branch.id === id && nav.turn.id !== nav.branch.tipId) nav.selectBranch(id, true);
        syncFocus();
        schedule();
      } while (dirty);
    } finally {
      loading = false;
    }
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
    const trail = historyTrail();
    if (!history && delta > 0) return;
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
    return `${diffOnly ? "diff" : "reply"}:${nav.turn.id}`;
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

  function activity(branch: Branch): { icon: string; style: string; label: string } {
    const state = infos.get(branch.id)?.activity;
    const attention = state === "attention" || (!state && ["approval", "error"].includes(branch.status));
    const working = state === "working" || (!state && branch.status === "running");
    return { icon: attention ? "!" : working ? "●" : "○", style: attention ? warmFg : working ? mintFg : mutedFg,
      label: infos.get(branch.id)?.program ?? branch.program ?? branch.live?.agent ?? "" };
  }

  function stat(branch: Branch): string {
    return `+${compact.format(branch.changes?.added ?? 0)} -${compact.format(branch.changes?.deleted ?? 0)}`;
  }

  function sidebarRows(height: number, width: number): CellRun[][] {
    if (!width) return Array.from({ length: height }, () => []);
    const inner = width - 1;
    const spaces = nav.tasks();
    const branches = nav.workspaceBranches().filter(branch => branch.path);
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
      const style = space.id === nav.workspace.id ? selected : sidebarStyle;
      rows[y] = fit([cells("  " + ellipsis(spaceLabel(space.root, space.name), inner - 3), style)], inner, style);
      addHit(0, y, inner, () => switchSpace(space.id));
    }
    if (divide < height) rows[divide] = [cells("─".repeat(inner), hair + ";" + sidebarBg)];
    section(divide + 1, "branches");
    const hints = height >= 9 ? 2 : 0;
    const available = Math.max(0, height - divide - 3 - hints);
    const from = visibleWindow(branches.length, branches.findIndex(branch => branch.id === nav.branch.id), available);
    for (const [i, branch] of branches.slice(from, from + available).entries()) {
      const y = divide + 2 + i;
      const active = branch.id === nav.branch.id;
      const style = active ? selected : sidebarStyle;
      const status = activity(branch);
      const diff = stat(branch);
      const left = ` ${status.icon} `;
      const limit = Math.max(1, inner - cellWidth(left) - diff.length - 1);
      const label = status.label ? " · " + status.label : "";
      const nameWidth = Math.max(1, limit - label.length);
      const name = safeText(branch.name);
      const short = branch.id.replace(/-/g, "").slice(0, Math.min(6, nameWidth));
      const branchName = (cellWidth(name) <= nameWidth ? name : short) + label;
      const gap = Math.max(1, inner - cellWidth(left + branchName) - diff.length);
      const statusStyle = status.style + ";" + (active ? warmBg : sidebarBg);
      rows[y] = fit([cells(left, statusStyle), cells(branchName, style), blanks(gap, style),
        cells(diff, mutedFg + ";" + (active ? warmBg : sidebarBg))], inner, style);
      addHit(0, y, inner, () => switchBranch(branch.id));
    }
    if (height > 2) {
      const bottom = height - 1 - hints;
      rows[bottom] = fit([cells(" [+ new/fork] ", warmFg + ";" + sidebarBg), cells("[menu]", sidebarStyle)], inner, sidebarStyle);
      addHit(0, bottom, 14, () => chooseProgram("fork"));
      addHit(14, bottom, inner - 14, actionMenu);
      if (hints) {
        const style = mutedFg + ";" + sidebarBg;
        rows[height - 2] = fit([cells(" Ctrl+↑↓ Z · Ctrl+←→ X", style)], inner, style);
        rows[height - 1] = fit([cells("Ctrl+G diffs Ctrl+B menu", style)], inner, style);
      }
    }
    return rows.map(row => [...row, cells("│", hair + ";" + sidebarBg)]);
  }

  function topRow(width: number, left: number): CellRun[] {
    const tip = nav.checkpoint(nav.branch.tipId);
    const files = nav.branch.changes?.files ?? 0;
    const live = !drawer && !history && width >= 65 ? "Live · " : "";
    const suffix = width >= 48 ? `${live}Z${tip?.depth ?? 0} · ${files} ${files === 1 ? "file" : "files"} · ${stat(nav.branch)}  [Diffs] `
      : `Z${tip?.depth ?? 0} [Diffs] `;
    const badge = cells(suffix, warmFg + ";" + topBg, Math.max(0, width - 2));
    const list = activeTab();
    const active = Math.max(0, list.findIndex(branch => branch.id === nav.branch.id));
    const available = Math.max(0, width - badge[1] - 3);
    const branchTab = (branch: Branch) => ` ${activity(branch).icon} ${safeText(branch.name)} `;
    let from = active;
    let used = list[active] ? Math.min(available, cellWidth(branchTab(list[active]))) : 0;
    while (from > 0 && used + cellWidth(branchTab(list[from - 1])) <= available) used += cellWidth(branchTab(list[--from]));
    const out: CellRun[] = [];
    let x = 0;
    for (const branch of list.slice(from)) {
      if (x + 2 >= available) break;
      const tab = cells(ellipsis(branchTab(branch), available - x), branch.id === nav.branch.id ? selected : barStyle);
      out.push(tab);
      addHit(left + x, 0, tab[1], () => switchBranch(branch.id));
      x += tab[1];
    }
    const add = cells(" + ", barStyle, width - badge[1] - x);
    addHit(left + x, 0, add[1], () => chooseProgram("fork"));
    out.push(add);
    x += add[1];
    out.push(blanks(Math.max(0, width - x - badge[1]), barStyle), badge);
    addHit(left + width - badge[1], 0, badge[1], toggleDrawer);
    return out;
  }

  function historyRows(count: number, width: number): CellRun[][] {
    const turn = nav.turn;
    const trail = historyTrail();
    const index = trail.findIndex(item => item.id === turn.id);
    const precedents = trail.slice(Math.max(0, index - Math.min(2, Math.max(0, count - 4))), Math.max(0, index));
    const title = (item: Turn) => {
      const stat = item.changes?.files ? `  +${item.changes.added} -${item.changes.deleted}` : "";
      return `Z${item.depth}: ${safeText(item.label)}${stat}`;
    };
    const headers = precedents.map((item, index) => {
      const indent = " ".repeat(precedents.length - index + 1);
      return fit([cells(indent + ellipsis(title(item), width - indent.length), barStyle)], width, barStyle);
    });
    headers.push(fit([cells(" [" + ellipsis(title(turn), width - 3) + "]", selected)], width, selected));
    const room = Math.max(0, count - headers.length - 1);
    const diff = diffDocument(turn);
    const reply = !diffOnly && turn.dialogue ? fileDocument(turn.dialogue.path, "reply", width - 2) : undefined;
    const replyCount = reply ? pager.total(reply) : 0;
    const wantsDiff = !reply || turn.changes?.files !== 0;
    const diffCount = wantsDiff ? pager.total(diff) : 0;
    const canShowDiff = wantsDiff && (!reply || diffCount !== 0);
    const divider = reply && canShowDiff ? 2 : 0;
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
        if (!diffOnly && neighbor.dialogue) pager.request(fileDocument(neighbor.dialogue.path, "reply", width - 2), 0, room);
        if (diffOnly || !neighbor.dialogue || neighbor.changes?.files !== 0) pager.request(diffDocument(neighbor), 0, room);
      }
    }

    const body = Array.from({ length: room }, (_, y) => {
      const at = from + y;
      let spans: Span[] | undefined;
      if (reply && (replyCount === undefined || at < replyCount)) {
        spans = pager.line(reply, at);
        if (!spans && y === 0) return fit([cells(" Loading turn…", muted)], width);
      } else {
        const next = at - (replyCount ?? 0);
        if (divider && next === 1) return fit([cells(" Changes in this turn", warmFg + ";" + topBg)], width, topBg);
        if (canShowDiff && next >= divider) spans = pager.line(diff, next - divider);
        if (!reply && next === 0 && diffCount === 0) return fit([cells(" No file changes in this turn", muted)], width);
        if (!reply && next === 0 && diffCount === undefined) return fit([cells(" Loading diff…", muted)], width);
      }
      const shade = spans?.[0]?.prompt ? topBg : paneStyle;
      return fit([blanks(1, shade), ...contentCells(spans ?? [])], width, shade);
    });
    const hints = brief || `Ctrl+↑↓ turns  ·  d ${diffOnly ? "full turn" : "diff"}  ·  b fork here  ·  Esc live`;
    return [...headers, ...body, fit([cells(" " + ellipsis(hints, width - 1), barStyle)], width, barStyle)].slice(0, count);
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
        : review.kind === "apply" ? "Enter apply  ·  PgUp/PgDn scroll  ·  Esc close" : "Enter name branch  ·  Esc close"
      : "d compare  ·  m apply  ·  e export  ·  c checkpoint  ·  f fork  ·  Esc close";
    const conflict = review?.kind === "apply" && review.preview.conflicts.length ? review.preview.conflicts : undefined;
    const headers = review ? 2 : 1;
    const rows = Math.max(0, count - headers - 1);
    if (!conflict) pager.request(doc, offset, rows + 8);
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
          main = line ? [blanks(1), ...contentCells(line)] : [];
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
    if (!popup || !body.length) return;
    const panelWidth = Math.min(width, 59);
    const x = Math.floor((width - panelWidth) / 2);
    const inner = Math.max(1, panelWidth - 4);
    const choices = popup.kind === "menu" ? popup.choices() : [];
    const filter = popup.kind === "menu" ? popup.filter : undefined;
    const count = Math.max(0, Math.min(choices.length, body.length - (filter ? 4 : 3)));
    const rows: CellRun[][] = [[cells("  " + ellipsis(popup.title, inner), warmFg + ";" + panelBg + ";1")]];
    if (popup.kind === "menu") {
      if (filter) rows.push([cells("  " + (filter.text ? filter.visible(inner, 1)[0] : "Type to filter"), mutedPanel)]);
      const first = visibleWindow(choices.length, popup.selected, count);
      for (let i = first; i < first + count; i++) {
        const choice = choices[i];
        const style = i === popup.selected ? selected : panelStyle;
        const detail = choice.detail ? "  " + safeText(choice.detail) : "";
        rows.push(fit([cells("  " + ellipsis(choice.label + detail, inner), style)], panelWidth, style));
      }
    } else {
      const lines = popup.editor.visible(inner, Math.max(1, Math.min(5, body.length - 2)));
      for (const line of lines) rows.push([cells("  " + ellipsis(line, inner), panelStyle)]);
    }
    rows.push([cells("  " + ellipsis(popup.hint ?? "↑↓ choose  ·  Enter select  ·  Esc close", inner), mutedPanel)]);
    const top = Math.floor((body.length - Math.min(rows.length, body.length)) / 2);
    const firstItem = filter ? 2 : 1;
    const firstChoice = popup.kind === "menu" ? visibleWindow(choices.length, popup.selected, count) : 0;
    // The popup owns input throughout the pane until dismissed.
    hit = [];
    for (const [y, row] of rows.slice(0, body.length).entries()) {
      const line = body[top + y];
      body[top + y] = [...sliceCells(line, 0, x), ...fit(row, panelWidth, panelStyle), ...sliceCells(line, x + panelWidth, width)];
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
      { label: history ? "Fork here" : "Fork Worktree", detail: history ? `Z${nav.turn.depth}` : undefined,
        run: () => chooseProgram("fork") },
      { label: "New Agent Tab", run: () => chooseProgram("new") },
      { label: "Parallel Race Worktrees", run: chooseRace },
      { label: "Diffs and Checkpoints", run: () => { if (!drawer) toggleDrawer(); else setOverlay(); } },
      { label: "Apply to Main", run: () => startReview("apply") },
      { label: "Export Branch", run: () => startReview("export") },
      { label: "Switch Space or Repo", run: chooseSpace },
      { label: sidebar ? "Hide Sidebar" : "Show Sidebar", run: () => {
        sidebar = !sidebar;
        nav.state.sidebar = sidebar;
        setOverlay();
        saveSoon();
      } },
      { label: "Detach", detail: "q", run: () => quit() },
      { label: "Shutdown Daemon", run: confirmShutdown },
    ];
    if (canOpen && nav.branch.path) actions.splice(2, 0, { label: "Open Program Here", run: () => chooseProgram("restart") });
    showChoices("Splay", actions);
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
      choices: () => [...nav.tasks().filter(space => fuzzy(spaceLabel(space.root, space.name) + " " + space.root, filter.text))
        .map(space => ({ label: spaceLabel(space.root, space.name), run: () => switchSpace(space.id) })),
      { label: "Attach a repository…", run: () => showField("Repository path", "Enter attach  ·  Esc cancel", value => {
        if (!value) return;
        const directory = value === "~" ? homedir() : value.startsWith("~/") ? join(homedir(), value.slice(2)) : value;
        command(async () => {
          const workspace = await client.call("attach", { directory });
          nav.load(await client.call("snapshot", { metadata: true }));
          switchSpace(workspace.id);
        });
      }) }],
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
      command(async () => {
        const result = await client.call("apply", { branchId: branch.id, turnId: preview.turnId, live: true });
        alternate = undefined;
        notice(result.warning ?? `Applied ${result.paths.length} paths to ${basename(preview.source)}`);
      });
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
      else if (active.filter?.edit(key, character, paste ? safeText(data) : undefined)) active.selected = 0;
    }
    schedule();
  }

  function handleKey(data: string, paste?: boolean): void {
    if (stopped) return;
    if (!paste) {
      if (/^(?:\x02|\x1b\[(?:98;5u|27;5;98~))$/.test(data)) { actionMenu(); return; }
      if (/^(?:\x07|\x1b\[(?:103;5u|27;5;103~))$/.test(data)) { toggleDrawer(); return; }
      const arrow = /^\x1b\[(?:1;[35]|)[CD]$/.exec(data);
      if (arrow && data.length > 3) { stepBranch(data.endsWith("D") ? -1 : 1); return; }
      if (!overlay && /^\x1b\[(?:1;)?5[AB]$/.test(data)) { stepHistory(data.endsWith("A") ? -1 : 1); return; }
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
      else if (key === "d") { diffOnly = !diffOnly; historyLastOffset = undefined; schedule(); }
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
    await client.call("view", nav.state).catch(() => {});
  }
}
