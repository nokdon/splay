import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Navigation } from "./navigation";
import { Pager } from "./pager";
import { TerminalScreen } from "./terminal";
import type { Span } from "./page-worker";
import { errorMessage, type Snapshot, type Turn } from "./types";
import type { Client } from "./wire";

const marks = { done: "●", running: "⠋", approval: "!", error: "✗", removed: "·" };
const branchColors = { done: 114, running: 117, approval: 221, error: 203, removed: 245 };

function header(turn: Turn | undefined, color: number, prefix = ""): Span[] {
  if (!turn) return [];
  return [{ text: `${prefix}Z${turn.depth}  ${turn.label}`, color }];
}

export async function runTui(client: Client, snapshot: Snapshot, workspaceId: string): Promise<void> {
  const nav = new Navigation(snapshot, workspaceId);
  const logOffsets = new Map<string, number>();
  const logViews = new Set<string>();
  let revision = snapshot.revision;
  let quitting = false;
  let editing: string | null = null;
  let confirmingDelete = false;
  let notice = "";
  let busy = false;
  let frame: NodeJS.Immediate | undefined;
  let refresh: NodeJS.Timeout | undefined;
  let persist: NodeJS.Timeout | undefined;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const pager = new Pager(client, error => {
    if (error) notice = error;
    schedule();
  });
  const terminal = new TerminalScreen(handleKey, (delta, alt) => {
    if (editing !== null || confirmingDelete) return;
    if (alt) nav.z(delta);
    else scroll(offset() + delta);
    changed();
  }, schedule);

  function log(): boolean {
    return !!nav.turn.logPath && logViews.has(nav.turn.id);
  }

  function offset(): number {
    return log() ? logOffsets.get(nav.turn.id) ?? 0 : nav.offset;
  }

  function viewportRows(): number {
    const height = terminal.dimensions().height;
    return Math.max(1, height - (height >= 12 ? 7 : 4));
  }

  function maxOffset(): number {
    return Math.max(0, (pager.total(nav.turn, log()) ?? offset() + viewportRows()) - viewportRows());
  }

  function scroll(next: number): void {
    const value = Math.max(0, Math.min(next, maxOffset()));
    if (log()) logOffsets.set(nav.turn.id, value);
    else nav.scroll(value);
  }

  function save(): Promise<null> {
    return client.call("view", nav.state);
  }

  function changed(): void {
    clearTimeout(persist);
    persist = setTimeout(() => { void save().catch(() => {}); }, 160);
    schedule();
  }

  function schedule(): void {
    if (frame || quitting) return;
    frame = setImmediate(() => {
      frame = undefined;
      try { draw(); } catch (error) { quit(error); }
    });
  }

  function draw(): void {
    const { turn, workspace, branch } = nav;
    const expanded = log();
    const height = terminal.dimensions().height;
    const count = viewportRows();
    const top = offset();
    const total = pager.total(turn, expanded);
    const rows: Span[][] = [];
    rows.push([{ text: `${basename(workspace.root)}  /  ${workspace.name}  ·  ${branch.name}`, color: 117 }]);
    const branches = nav.rail();
    const selected = Math.max(0, branches.findIndex(item => item.id === branch.id));
    const rail = branches.slice(Math.max(0, selected - 3), selected + 4)
      .map(item => ({
        text: item.id === branch.id ? `[ ${marks[item.status]} ${item.name} ]  ` : `${marks[item.status]} ${item.name}  `,
        color: branchColors[item.status],
      }));
    rows.push(rail.length ? rail : [{ text: "Worktree removed", color: 244 }]);
    if (height >= 12) {
      const prev = nav.previous();
      rows.push(header(prev && nav.previous(prev), 239, "    "));
      rows.push(header(prev, 246, "  "));
    }
    rows.push(header(turn, 255));
    for (let i = 0; i < count; i++) {
      const line = pager.line(turn, expanded, top + i);
      rows.push(line ?? (i === 0 && !total
        ? [{ text: total === 0 ? (expanded ? "No tool output yet" : "No file changes") : "Loading…", color: 244 }]
        : []));
    }
    if (height >= 12) rows.push(header(nav.next(), 246, "  "));
    const lineLabel = `Y ${top + 1}/${total ?? "…"}`;
    if (confirmingDelete) {
      rows.push([{ text: `Delete worktree for ${branch.name}?  y delete  n back`, color: 221 }]);
    } else if (editing !== null) {
      rows.push([{ text: `Checkpoint label  ${editing}▏`, color: 221 }]);
    } else {
      rows.push([{ text: `${lineLabel}  ${expanded ? "Log" : "Diff"}  ${notice || "j/k read  J/K turns  h/l branches  Tab tasks  s record  b fork  v log  q detach"}`, color: 244 }]);
    }
    terminal.paint(rows);
    pager.request(turn, expanded, top, count + 6, expanded && branch.status === "running");
    const before = nav.previous();
    const after = nav.next();
    const neighbors = [
      before, after, nav.sibling(-1)?.turn, nav.sibling(1)?.turn,
      before && nav.previous(before), after && nav.next(after),
    ];
    for (const neighbor of neighbors) {
      if (neighbor && neighbor.id !== turn.id) {
        pager.request(neighbor, false, nav.state.offsets[neighbor.id] ?? 0, count);
      }
    }
  }

  async function reload(): Promise<void> {
    const current = await client.call("snapshot", null);
    if (current.revision < revision) return;
    revision = current.revision;
    nav.load(current);
    schedule();
  }

  function command(action: () => Promise<void>): void {
    if (busy) return;
    busy = true;
    notice = "Working…";
    schedule();
    void action().then(() => { notice = ""; }, error => { notice = errorMessage(error); })
      .finally(() => { busy = false; changed(); });
  }

  function handleKey(key: string, character: boolean): void {
    if (key === "CTRL_C" || (editing === null && key === "q")) {
      quit();
      return;
    }
    if (confirmingDelete) {
      if (key === "y") {
        const branchId = nav.branch.id;
        command(async () => {
          await client.call("delete", { branchId });
          await reload();
        });
      } else if (key !== "n" && key !== "ESCAPE") {
        return;
      }
      confirmingDelete = false;
      changed();
      return;
    }
    if (editing !== null) {
      if (key === "ESCAPE") editing = null;
      else if (key === "BACKSPACE") editing = Array.from(editing).slice(0, -1).join("");
      else if (key === "ENTER" || key === "KP_ENTER") {
        const label = editing;
        const branchId = nav.branch.id;
        editing = null;
        command(async () => {
          await client.call("checkpoint", { branchId, label });
          await reload();
          nav.selectBranch(branchId, true);
        });
      } else if (character && editing.length < 240) editing += key;
      schedule();
      return;
    }
    switch (key) {
      case "j": case "DOWN": scroll(offset() + 1); break;
      case "k": case "UP": scroll(offset() - 1); break;
      case "CTRL_D": scroll(offset() + Math.ceil(viewportRows() / 2)); break;
      case "CTRL_U": scroll(offset() - Math.ceil(viewportRows() / 2)); break;
      case "g": scroll(0); break;
      case "G": scroll(maxOffset()); break;
      case "K": case "[": nav.z(-1); break;
      case "J": case "]": nav.z(1); break;
      case "h": case "LEFT": nav.x(-1); break;
      case "l": case "RIGHT": nav.x(1); break;
      case "TAB": nav.shiftWorkspace(1); break;
      case "SHIFT_TAB": nav.shiftWorkspace(-1); break;
      case "s": editing = ""; break;
      case "D": if (nav.branch.path) confirmingDelete = true; break;
      case "v":
        if (logViews.has(nav.turn.id)) logViews.delete(nav.turn.id);
        else if (nav.turn.logPath) logViews.add(nav.turn.id);
        else notice = "This turn has no tool log";
        break;
      case "b": {
        const { turn, branch } = nav;
        command(async () => {
          const fork = await client.call("fork", { turnId: turn.id, branchId: branch.id });
          await reload();
          nav.selectBranch(fork.id);
        });
        break;
      }
      case "CTRL_X": {
        const branchId = nav.branch.id;
        command(async () => {
          await client.call("cancel", { branchId });
          await reload();
        });
        break;
      }
      default: return;
    }
    changed();
  }

  function quit(error?: unknown): void {
    if (quitting) return;
    quitting = true;
    if (error) {
      process.exitCode = 1;
      notice = errorMessage(error);
    }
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
  client.onChange = () => {
    if (refresh || quitting) return;
    refresh = setTimeout(() => {
      refresh = undefined;
      void reload().catch(quit);
    }, 24);
  };
  const followLog = setInterval(() => {
    if (log() && nav.branch.status === "running") schedule();
  }, 125);
  try {
    await terminal.enter();
    schedule();
    await done;
  } finally {
    clearInterval(followLog);
    clearTimeout(refresh);
    clearTimeout(persist);
    if (frame) clearImmediate(frame);
    client.onChange = undefined;
    client.onClose = undefined;
    pager.close();
    await terminal.leave();
    await Promise.race([save().catch(() => {}), delay(180, undefined, { ref: false })]);
    process.off("SIGINT", interrupt);
    process.off("SIGTERM", terminate);
    process.off("SIGHUP", hangup);
    process.off("uncaughtException", crash);
    process.stdout.off("drain", schedule);
    if (process.exitCode === 1 && notice) process.stderr.write(`splay: ${notice}\n`);
  }
}
