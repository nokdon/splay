import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Navigation } from "./navigation";
import { Pager } from "./pager";
import { TerminalScreen } from "./terminal";
import type { Span } from "./page-worker";
import { errorMessage, type AgentName, type ApplyPreview, type Snapshot, type Turn } from "./types";
import type { Client } from "./wire";

const marks = { done: "●", running: "⠋", approval: "!", error: "✗", removed: "·" };
const branchColors = { done: 114, running: 117, approval: 221, error: 203, removed: 245 };

function header(turn: Turn | undefined, color: number, prefix = ""): Span[] {
  if (!turn) return [];
  return [{ text: `${prefix}Z${turn.depth}  ${turn.label}`, color }];
}

type Editing =
  | { kind: "checkpoint" | "prompt"; text: string; branchId: string }
  | { kind: "export"; text: string; branchId: string; turnId: string };

export async function runTui(client: Client, snapshot: Snapshot, workspaceId: string): Promise<void> {
  const nav = new Navigation(snapshot, workspaceId);
  const logOffsets = new Map<string, number>();
  const logViews = new Set<string>();
  const hiddenLiveLogs = new Set<string>();
  const agentChoices = new Map<string, AgentName>();
  let agents: AgentName[] = [];
  let revision = snapshot.revision;
  let quitting = false;
  let editing: Editing | null = null;
  let confirmingDelete = false;
  let confirmingApply: { branchId: string; preview: ApplyPreview } | null = null;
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
    if (editing !== null || confirmingDelete || confirmingApply) return;
    if (alt) nav.z(delta);
    else scroll(offset() + delta);
    changed();
  }, schedule);

  function pane() {
    const turn = nav.turn;
    const live = turn.id === nav.branch.tipId ? nav.branch.live : undefined;
    if (live && !hiddenLiveLogs.has(live.id)) {
      return { turn: { ...turn, logPath: live.logPath }, expanded: true, live, key: live.id };
    }
    return { turn, expanded: !!turn.logPath && logViews.has(turn.id), live: undefined, key: turn.id };
  }

  function selectedAgent(): AgentName | undefined {
    const saved = agentChoices.get(nav.branch.id) ?? nav.turn.agent?.agent;
    return saved && agents.includes(saved) ? saved : agents[0];
  }

  function offset(): number {
    const view = pane();
    if (!view.expanded) return nav.offset;
    if (view.live && !logOffsets.has(view.key)) {
      return Math.max(0, (pager.total(view.turn, true) ?? 0) - viewportRows());
    }
    return logOffsets.get(view.key) ?? 0;
  }

  function viewportRows(): number {
    const height = terminal.dimensions().height;
    return Math.max(1, height - (height >= 12 ? 7 : 4));
  }

  function maxOffset(): number {
    const view = pane();
    return Math.max(0, (pager.total(view.turn, view.expanded) ?? offset() + viewportRows()) - viewportRows());
  }

  function scroll(next: number): void {
    const value = Math.max(0, Math.min(next, maxOffset()));
    const view = pane();
    if (view.expanded) logOffsets.set(view.key, value);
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
    const { workspace, branch } = nav;
    const { turn, expanded, live } = pane();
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
    rows.push(live ? [{ text: `${live.agent}  ·  ${branch.status}`, color: branchColors[branch.status] }] : header(turn, 255));
    const preview = confirmingApply?.preview;
    const paths = preview?.paths.slice(0, Math.max(0, count - 2)) ?? [];
    const conflicts = new Set(preview?.conflicts ?? []);
    for (let i = 0; i < count; i++) {
      if (preview) {
        const path = paths[i - 1];
        rows.push(i === 0 ? [{ text: `Apply to ${preview.source}`, color: 117 }] : path
          ? [{ text: (conflicts.has(path) ? "! " : "  ") + path, color: conflicts.has(path) ? 203 : 252 }]
          : i === paths.length + 1 && preview.paths.length > paths.length
            ? [{ text: `  … ${preview.paths.length - paths.length} more paths`, color: 244 }] : []);
        continue;
      }
      const line = pager.line(turn, expanded, top + i);
      rows.push(line ?? (i === 0 && !total
        ? [{ text: total === 0 ? (expanded ? "No tool output yet" : "No file changes") : "Loading…", color: 244 }]
        : []));
    }
    if (height >= 12) rows.push(header(nav.next(), 246, "  "));
    const lineLabel = `Y ${top + 1}/${total ?? "…"}`;
    if (confirmingDelete) {
      rows.push([{ text: `Delete worktree for ${branch.name}?  y delete  n back`, color: 221 }]);
    } else if (preview) {
      rows.push([{ text: preview.conflicts.length ? `${preview.conflicts.length} conflicting paths  Esc back`
        : `Apply ${preview.paths.length} paths?  y apply  n back`, color: 221 }]);
    } else if (editing) {
      const label = editing.kind === "checkpoint" ? "Checkpoint label"
        : editing.kind === "export" ? "Export branch" : `Prompt [${selectedAgent() ?? "agent"}]`;
      const room = Math.max(1, terminal.dimensions().width - label.length - 4);
      rows.push([{ text: `${label}  ${editing.text.slice(-room).replace(/\n/g, "↵")}▏`, color: 221 }]);
    } else if (branch.live?.approval) {
      const approval = branch.live.approval;
      rows.push([{ text: `${approval.canAllow ? "y allow once  " : ""}n deny  ·  ${approval.title}`, color: 221 }]);
    } else {
      rows.push([{ text: `${lineLabel}  ${expanded ? "Log" : "Diff"}  ${notice ||
        `i prompt  a ${selectedAgent() ?? "agent"}  b fork  m apply  e export  v log  q detach`}`, color: 244 }]);
    }
    terminal.paint(rows);
    if (!preview) pager.request(turn, expanded, top, count + 6,
      expanded && (branch.status === "running" || branch.status === "approval"));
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
    const before = nav.branch;
    const atTip = nav.turn.id === before.tipId;
    const current = await client.call("snapshot", null);
    if (current.revision < revision) return;
    revision = current.revision;
    nav.load(current);
    if (atTip && before.live && nav.branch.id === before.id && !nav.branch.live && nav.branch.tipId !== before.tipId) {
      nav.selectBranch(before.id, true);
      if (nav.turn.agent?.error && nav.turn.agent.outcome === "failed") notice = nav.turn.agent.error;
    }
    schedule();
  }

  function command(action: () => Promise<void | string>): void {
    if (busy) return;
    busy = true;
    notice = "Working…";
    schedule();
    void action().then(message => { notice = message || ""; }, error => { notice = errorMessage(error); })
      .finally(() => { busy = false; changed(); });
  }

  function handleKey(key: string, character: boolean, pasted?: string): void {
    if (key === "CTRL_C" || (editing === null && key === "q")) {
      quit();
      return;
    }
    if (confirmingApply) {
      const { branchId, preview } = confirmingApply;
      if (key === "y" && !preview.conflicts.length && preview.paths.length) {
        command(async () => {
          const result = await client.call("apply", { branchId, turnId: preview.turnId });
          await reload();
          return `Applied ${result.paths.length} paths${result.warning ? `. ${result.warning}` : ""}`;
        });
      } else if (key !== "n" && key !== "ESCAPE") {
        return;
      }
      confirmingApply = null;
      changed();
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
      else if (key === "BACKSPACE") editing.text = Array.from(editing.text).slice(0, -1).join("");
      else if (key === "ENTER" || key === "KP_ENTER") {
        const entry = editing;
        editing = null;
        command(async () => {
          if (entry.kind === "export") {
            const result = await client.call("export", { branchId: entry.branchId, turnId: entry.turnId, name: entry.text.trim() });
            await reload();
            return `Exported ${result.ref}${result.warning ? `. ${result.warning}` : ""}`;
          }
          if (entry.kind === "prompt") {
            const agent = selectedAgent();
            if (!agent) throw new Error("Install claude, codex, or agy on PATH");
            const before = nav.branch.tipId;
            await client.call("prompt", { branchId: entry.branchId, agent, prompt: entry.text });
            await reload();
            if (nav.branch.id === entry.branchId && nav.turn.id === before && nav.branch.tipId !== before) {
              nav.selectBranch(entry.branchId, true);
            }
            return nav.turn.agent?.outcome === "failed" ? nav.turn.agent.error : undefined;
          }
          await client.call("checkpoint", { branchId: entry.branchId, label: entry.text });
          await reload();
          nav.selectBranch(entry.branchId, true);
        });
      } else if (character || pasted) {
        const limit = editing.kind === "prompt" ? 24000 : 240;
        editing.text = (editing.text + (pasted ?? key)).slice(0, limit);
      }
      schedule();
      return;
    }
    switch (key) {
      case "j": case "DOWN": scroll(offset() + 1); break;
      case "k": case "UP": scroll(offset() - 1); break;
      case "CTRL_D": scroll(offset() + Math.ceil(viewportRows() / 2)); break;
      case "CTRL_U": scroll(offset() - Math.ceil(viewportRows() / 2)); break;
      case "g": scroll(0); break;
      case "G": {
        const view = pane();
        if (view.live) logOffsets.delete(view.key);
        else scroll(maxOffset());
        break;
      }
      case "K": case "[": nav.z(-1); break;
      case "J": case "]": nav.z(1); break;
      case "h": case "LEFT": nav.x(-1); break;
      case "l": case "RIGHT": nav.x(1); break;
      case "TAB": nav.shiftWorkspace(1); break;
      case "SHIFT_TAB": nav.shiftWorkspace(-1); break;
      case "s": editing = { kind: "checkpoint", branchId: nav.branch.id, text: "" }; break;
      case "i": case "ENTER": case "KP_ENTER":
        if (!nav.branch.path) notice = "Fork this checkpoint before prompting";
        else if (nav.turn.id !== nav.branch.tipId) notice = "Fork here with b or return to the branch tip before prompting";
        else if (nav.branch.live && nav.branch.status !== "error") notice = "This branch already has an active run";
        else if (!selectedAgent()) notice = "Install claude, codex, or agy on PATH";
        else editing = { kind: "prompt", branchId: nav.branch.id, text: "" };
        break;
      case "a":
        if (agents.length) {
          const next = agents[(agents.indexOf(selectedAgent()!) + 1) % agents.length];
          agentChoices.set(nav.branch.id, next);
          notice = `Agent ${next}`;
        } else notice = "No local agents found on PATH";
        break;
      case "m": {
        const branchId = nav.branch.id;
        command(async () => {
          const preview = await client.call("previewApply", { branchId });
          if (!preview.paths.length) return "There are no branch changes to apply";
          confirmingApply = { branchId, preview };
        });
        break;
      }
      case "e":
        editing = { kind: "export", branchId: nav.branch.id, turnId: nav.branch.tipId, text: "" };
        break;
      case "y": case "n": {
        const { id: branchId, live } = nav.branch;
        if (!live?.approval) return;
        const id = live.approval.id;
        command(async () => {
          await client.call("permission", { branchId, id, allow: key === "y" });
          await reload();
        });
        break;
      }
      case "D": if (nav.branch.path) confirmingDelete = true; break;
      case "v":
        if (nav.branch.live && nav.branch.tipId === nav.turn.id) {
          if (hiddenLiveLogs.has(nav.branch.live.id)) hiddenLiveLogs.delete(nav.branch.live.id);
          else hiddenLiveLogs.add(nav.branch.live.id);
        } else if (logViews.has(nav.turn.id)) logViews.delete(nav.turn.id);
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
    if (nav.turn.id === nav.branch.tipId && pane().expanded &&
        (nav.branch.status === "running" || nav.branch.status === "approval")) schedule();
  }, 34);
  try {
    await terminal.enter();
    void client.call("agents", null).then(result => { agents = result; schedule(); }, error => {
      notice = errorMessage(error) === "Unknown daemon command"
        ? "Restart the older daemon with splay --shutdown after its runs finish"
        : errorMessage(error);
      schedule();
    });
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
