import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { Composer } from "./composer";
import { Navigation } from "./navigation";
import { diffDocument, Pager, type Document } from "./pager";
import { TerminalScreen, type ScreenRow } from "./terminal";
import { cellWidth, ellipsis, safeText } from "./text";
import { Conversation, contentRows, paintContent, shades, type DisplayMode } from "./tui-content";
import { errorMessage, type AgentName, type ApplyPreview, type Branch, type Snapshot } from "./types";
import type { Client } from "./wire";

const commands = [
  ["agent", "Choose the coding agent"], ["fork", "Fork this checkpoint into a worktree"],
  ["race", "Run one prompt across sibling worktrees"], ["diff", "Compare against a sibling branch"],
  ["code", "Toggle code-only checkpoint browsing"], ["apply", "Preview and apply the branch changes"],
  ["export", "Export the changes as a Git branch"], ["tasks", "Switch repositories or tasks"],
  ["tree", "Toggle the checkpoint graph"], ["copy", "Copy a reply or diff to the clipboard"],
  ["log", "Toggle the full tool log"], ["checkpoint", "Record manual worktree edits"],
  ["delete", "Remove the managed worktree"], ["help", "Show keyboard shortcuts"],
  ["quit", "Detach from Splay"],
] as const;
type CommandName = typeof commands[number][0];
type Picker = { kind: "agent" | "tasks" | "copy" | "race"; index: number; query: Composer; agents?: Set<AgentName>; prompt?: string };
type Intent = { kind: "prompt" }
  | { kind: "export"; branchId: string; turnId: string }
  | { kind: "checkpoint"; branchId: string }
  | { kind: "race"; branchId: string; turnId: string; agents: AgentName[] };
type Review = { kind: "apply"; branchId: string; preview: ApplyPreview }
  | { kind: "delete"; branchId: string; name: string };
type Choice = { id: string; title: string; detail?: string };

const marks = { done: "○", running: "●", approval: "!", error: "×", removed: "·" };
const branchColors = { done: 250, running: 117, approval: 221, error: 203, removed: 245 };

function row(text: string, color?: number, bgColor?: number): ScreenRow {
  return { spans: [{ text, color }], bgColor };
}

function fuzzyScore(text: string, query: string): number {
  const haystack = text.toLowerCase();
  const needle = query.trim().toLowerCase();
  const direct = haystack.indexOf(needle);
  if (!needle || direct >= 0) return direct;
  let at = 0;
  let score = haystack.length;
  for (const char of needle) {
    const found = haystack.indexOf(char, at);
    if (found < 0) return Infinity;
    score += found - at;
    at = found + 1;
  }
  return score;
}

export async function runTui(client: Client, snapshot: Snapshot, workspaceId: string): Promise<void> {
  const nav = new Navigation(snapshot, workspaceId);
  const composer = new Composer();
  const conversation = new Conversation();
  const agentChoices = new Map<string, AgentName>();
  const offsets = new Map<string, number>();
  let agents: AgentName[] = [];
  let discovering = true;
  let revision = snapshot.revision;
  let mode: DisplayMode = "conversation";
  let picker: Picker | undefined;
  let slashIndex = 0;
  let review: Review | undefined;
  let intent: Intent = { kind: "prompt" };
  let tree = false;
  let help = false;
  let quitting = false;
  let notice = "";
  let busy = false;
  let frame: NodeJS.Immediate | undefined;
  let refresh: NodeJS.Timeout | undefined;
  let persist: NodeJS.Timeout | undefined;
  let visibleRows = 1;
  let lastTotal: number | undefined;
  let lastContentKey = "";
  let lastTop = 0;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const pager = new Pager(client, error => {
    if (error) notice = error;
    schedule();
  });
  const terminal = new TerminalScreen(handleKey, (delta, alt) => {
    if (picker || review || help) return;
    if (alt) navigate(() => nav.z(delta));
    else scroll(delta);
  }, schedule);

  function agentFor(branch: Branch): AgentName | undefined {
    return agentChoices.get(branch.id) ?? branch.live?.agent ?? nav.checkpoint(branch.tipId)?.agent?.agent;
  }

  function selectedAgent(): AgentName | undefined {
    const selected = agentFor(nav.branch);
    return selected && agents.includes(selected) ? selected : agents[0];
  }

  function discover(): void {
    discovering = true;
    void client.call("agents", null).then(result => { agents = result; }, error => {
      notice = errorMessage(error);
    }).finally(() => {
      if (notice === "Checking local agents…") notice = "";
      discovering = false;
      schedule();
    });
  }

  function save(): Promise<null> {
    return client.call("view", nav.state);
  }

  function changed(): void {
    clearTimeout(persist);
    persist = setTimeout(() => { void save().catch(() => {}); }, 160);
    schedule();
  }

  function navigate(action: () => void): void {
    action();
    notice = "";
    lastTop = nav.offset;
    lastContentKey = nav.turn.id;
    lastTotal = undefined;
    changed();
  }

  function scroll(delta: number): void {
    const maximum = Math.max(0, (lastTotal ?? lastTop + visibleRows) - visibleRows);
    const next = Math.max(0, Math.min(lastTop + delta, maximum));
    if (lastContentKey === nav.turn.id) nav.scroll(next);
    else offsets.set(lastContentKey, next);
    lastTop = next;
    changed();
  }

  function schedule(): void {
    if (frame || quitting) return;
    frame = setImmediate(() => {
      frame = undefined;
      try { draw(); } catch (error) { quit(error); }
    });
  }

  function slashChoices(): Choice[] {
    if (intent.kind !== "prompt" || !/^\/[a-z-]*$/i.test(composer.text)) return [];
    const filter = composer.text.slice(1).toLowerCase();
    return commands.filter(([name]) => name.startsWith(filter))
      .map(([id, detail]) => ({ id, title: `/${id}`, detail }));
  }

  function pickerChoices(active: Picker): Choice[] {
    if (active.kind === "agent") return agents.map(agent => ({ id: agent, title: agent,
      detail: agent === selectedAgent() ? "current" : "" }));
    if (active.kind === "race") return agents.map(agent => ({
      id: agent, title: `${active.agents?.has(agent) ? "●" : "○"}  ${agent}`,
    }));
    if (active.kind === "copy") return [{ id: "reply", title: "Agent reply" }, { id: "diff", title: "Checkpoint diff" }];
    return nav.tasks().map(workspace => {
      const title = `${basename(workspace.root)} / ${workspace.name}`;
      return { id: workspace.id, title, detail: workspace.root, score: fuzzyScore(title + " " + workspace.root, active.query.text) };
    }).filter(item => item.score < Infinity).sort((a, b) => a.score - b.score);
  }

  function menuRows(width: number, height: number): ScreenRow[] {
    const choices = picker ? pickerChoices(picker) : slashChoices();
    if (!picker && !choices.length) return [];
    if (height < 5) return [];
    const index = Math.max(0, Math.min((picker?.index ?? slashIndex), choices.length - 1));
    const count = Math.max(1, Math.min(height - 6, 6, choices.length));
    const title = picker?.kind === "tasks" ? `Tasks  ${picker.query.visible(width - 12, 1)[0]}`
      : picker?.kind === "agent" ? "Select an agent"
      : picker?.kind === "race" ? "Choose agents  ·  Space toggles  ·  Enter confirms"
      : picker?.kind === "copy" ? "Copy to clipboard" : "Commands";
    const rows = [row(ellipsis(title, width - 4), 117, shades.menu)];
    const first = Math.max(0, index - count + 1);
    if (!choices.length) rows.push(row("No matches", 248, shades.menu));
    for (const [offset, item] of choices.slice(first, first + count).entries()) {
      const selected = first + offset === index;
      rows.push(row(ellipsis(`${selected ? "› " : "  "}${item.title}${item.detail ? `    ${item.detail}` : ""}`, width - 4),
        selected ? 255 : 250, selected ? shades.selected : shades.menu));
    }
    return rows;
  }

  function approvalBranch(): Branch | undefined {
    return nav.branch.live?.approval ? nav.branch : nav.rail().find(branch => !!branch.live?.approval);
  }

  function spatialHeader(width: number): ScreenRow[] {
    const room = Math.max(1, width - 4);
    const rail = nav.rail();
    const current = Math.max(0, rail.findIndex(branch => branch.id === nav.branch.id));
    const repo = ellipsis(`${safeText(basename(nav.workspace.root))} / ${safeText(nav.workspace.name)}`, Math.floor(room * 0.35));
    const spans: ScreenRow["spans"] = [{ text: repo + "  ", color: 255, bold: true }];
    let remaining = room - cellWidth(repo) - 2;
    const pills = rail.length ? rail.slice(Math.max(0, current - (width >= 85 ? 1 : 0)), current + 3) : [nav.branch];
    for (const branch of pills) {
      const agent = branch.id === nav.branch.id ? selectedAgent() : agentFor(branch);
      if (branch.id !== nav.branch.id && remaining < 20) continue;
      // Leave space for the active branch even when an adjacent branch has a long name.
      const slot = Math.min(branch.id === nav.branch.id ? remaining : Math.floor(remaining / 2), 34);
      if (slot < 4) continue;
      const text = " " + ellipsis(`${marks[branch.status]} ${safeText(branch.name)}${agent ? ` (${agent})` : ""}`, slot - 2) + " ";
      spans.push({ text, color: branch.id === nav.branch.id ? 255 : branchColors[branch.status],
        bgColor: branch.id === nav.branch.id ? shades.selected : undefined, bold: branch.id === nav.branch.id });
      remaining -= cellWidth(text);
    }
    const ancestors = [];
    let parent = nav.previous();
    for (let index = 0; parent && index < (width >= 78 ? 2 : 1); index++) {
      ancestors.unshift(parent);
      parent = nav.previous(parent);
    }
    const crumb = ancestors.map(turn => ({
      text: ellipsis(`Z${turn.depth} ${safeText(turn.label)}`, Math.min(24, Math.floor(room / 4))) + "  ›  ",
      color: 245,
    }));
    const activeRoom = Math.max(1, room - crumb.reduce((sum, item) => sum + cellWidth(item.text), 0));
    return [
      { spans, bgColor: shades.bar },
      { spans: [...crumb, { text: ellipsis(`[Z${nav.turn.depth} ${safeText(nav.turn.label)}]`, activeRoom),
        color: 117, bold: true }] },
    ];
  }

  function treeRows(width: number): ScreenRow[] {
    if (!tree) return [];
    const all = nav.workspaceBranches();
    const names = new Map(all.map(branch => [branch.id, branch.name]));
    const visible = [nav.branch, ...all.filter(branch => branch.id !== nav.branch.id)];
    return [row("Checkpoint graph", 117, shades.menu), ...visible.slice(0, 4).map(branch => {
      const from = names.get(branch.fromBranchId ?? "");
      const entry = from ? `${from} Z${nav.checkpoint(branch.forkTurnId)?.depth ?? "?"} → ${branch.name}` : branch.name;
      return row(ellipsis(`${marks[branch.status]}  ${entry}  ·  Z${nav.checkpoint(branch.tipId)?.depth ?? "?"}`, width - 4),
        branchColors[branch.status], shades.menu);
    })];
  }

  function helpRows(): ScreenRow[] {
    return [
      row("Splay shortcuts", 117, shades.menu),
      row("Enter  send   ·   Shift+Enter / Alt+Enter  newline   ·   Esc  cancel", 252, shades.menu),
      row("PgUp / PgDn   ·   Ctrl+U / Ctrl+D   ·   wheel  read this turn", 252, shades.menu),
      row("Alt+↑↓ / Ctrl+↑↓  turns   ·   Alt+←→ / Ctrl+←→  sibling branches", 252, shades.menu),
      row("Ctrl+P  tasks   ·   /  commands   ·   Ctrl+C  detach", 252, shades.menu),
      row("At the bottom with an empty composer, Ctrl+D detaches.", 248, shades.menu),
      row("Esc to close help", 248, shades.menu),
    ];
  }

  function promptRows(width: number, height: number): ScreenRow[] {
    const agent = selectedAgent();
    const placeholder = intent.kind === "export" ? "Name the Git branch"
      : intent.kind === "checkpoint" ? "Label this checkpoint"
      : intent.kind === "race" ? `Ask ${intent.agents.join(" + ")}…`
      : agent ? `Ask ${agent}…` : discovering ? "Finding local agents…" : "Choose an agent with /agent";
    if (!composer.text) return [row(`› ${placeholder}`, 250, shades.composer)];
    return composer.visible(width - 6, Math.max(1, Math.min(4, height - 5)))
      .map((text, index) => row((index === 0 ? "› " : "  ") + text, 255, shades.composer));
  }

  function reviewRows(count: number): ScreenRow[] {
    if (!review) return [];
    if (review.kind === "delete") return [row(`Remove the ${review.name} worktree?`, 221)];
    const { preview } = review;
    const conflicts = new Set(preview.conflicts);
    const paths = preview.paths.slice(0, Math.max(0, count - 2));
    const rows = [row(`Apply to ${preview.source}`, 117)];
    rows.push(...paths.map(path => row((conflicts.has(path) ? "! " : "  ") + path, conflicts.has(path) ? 203 : 252)));
    if (paths.length < preview.paths.length) rows.push(row(`… ${preview.paths.length - paths.length} more paths`, 248));
    return rows;
  }

  function draw(): void {
    const { width, height } = terminal.dimensions();
    const { turn, branch } = nav;
    const head = height >= 3 ? spatialHeader(width).slice(0, height >= 5 ? 2 : 1) : [];
    const composerRows = promptRows(width, height);
    const approval = approvalBranch();
    const permission = approval?.live?.approval;
    const controls = [];
    if (review && height >= 6) controls.push(row(review.kind === "delete" ? "y Remove  ·  n Back"
      : review.preview.conflicts.length ? `${review.preview.conflicts.length} conflicting paths  ·  Esc back`
        : `Apply ${review.preview.paths.length} paths?  y Apply  ·  n Back`, 221, shades.menu));
    else controls.push(...menuRows(width, height));
    if (permission && height >= 7) {
      const prefix = composer.text ? "Alt+" : "";
      controls.push(row(ellipsis(
        `[${approval.name} · ${approval.live!.agent}] ${permission.title}  ·  ${permission.canAllow ? `${prefix}1 Allow  ` : ""}${prefix}2 Deny  ${prefix}3 Jump`,
        width - 4), 221, shades.menu));
    }
    const headerExtras = tree && height >= 12 ? treeRows(width).slice(0, Math.max(0, height - head.length - controls.length - composerRows.length - 4)) : [];
    const available = height - head.length - controls.length - composerRows.length - headerExtras.length - 1;
    const bodyCount = Math.max(0, available);
    visibleRows = Math.max(1, bodyCount);
    const sibling = mode === "compare" ? nav.sibling(-1) ?? nav.sibling(1) : undefined;
    const content = conversation.content(turn, branch, mode, width - 4, sibling);
    const total = contentRows(content, pager);
    const saved = content.key === turn.id ? nav.offset : offsets.get(content.key);
    const top = saved ?? (content.live ? Math.max(0, (total ?? bodyCount) - bodyCount) : 0);
    lastTop = top;
    lastTotal = total;
    lastContentKey = content.key;
    let body = review ? reviewRows(bodyCount) : help ? helpRows()
      : paintContent(content, pager, top, bodyCount);
    if (!body.length && bodyCount) {
      const agent = selectedAgent();
      const empty = mode === "conversation" && !turn.agent && !content.live
        ? (agent && turn.id === branch.tipId
          ? `› Ask ${agent} below, or use /fork to explore another branch.`
          : "Use /fork to explore from this checkpoint.")
        : mode === "log" ? "No tool output for this turn" : mode === "conversation" ? "" : "No file changes";
      body = [row(empty, 248)];
    }
    while (body.length < bodyCount) body.push(row(""));
    const identity = `${selectedAgent() ?? (discovering ? "detecting agents" : "no agent")} · ${safeText(branch.name)} · Z${turn.depth} · Y ${top + 1}/${total ?? "…"}`;
    const hints = notice || (width >= 100 ? "Alt+↑↓ turns · Alt+←→ branches · /fork · /race · /agent · /apply"
      : width >= 70 ? "Alt+↑↓ Z · Alt+←→ X · /fork /race /agent /apply" : "/ commands");
    const status = row(ellipsis(identity + "   " + hints, width - 4), 248, shades.bar);
    terminal.paint(height === 1 ? composerRows.slice(-1)
      : [...head, ...headerExtras, ...body.slice(0, bodyCount), ...controls, ...composerRows, status].slice(-height));

    const before = nav.previous();
    const after = nav.next();
    const neighbors = [before, after, nav.sibling(-1)?.turn, nav.sibling(1)?.turn,
      before && nav.previous(before), after && nav.next(after)];
    for (const neighbor of neighbors) {
      if (neighbor && neighbor.id !== turn.id) {
        pager.request(diffDocument(neighbor), nav.state.offsets[neighbor.id] ?? 0, visibleRows);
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

  function openPicker(kind: Picker["kind"], prompt?: string): void {
    picker = { kind, index: 0, query: new Composer(), prompt,
      agents: kind === "race" ? new Set(agents.slice(0, 2)) : undefined };
    if ((kind === "agent" || kind === "race") && !agents.length && !discovering) discover();
    schedule();
  }

  function submitPrompt(value: string): void {
    const agent = selectedAgent();
    if (!agent) {
      notice = discovering ? "Checking local agents…" : "Choose an installed agent with /agent";
      schedule();
      return;
    }
    const { branch, turn } = nav;
    if (!branch.path || turn.id !== branch.tipId) {
      notice = "Use /fork to prompt from this checkpoint";
      schedule();
      return;
    }
    if (branch.live && branch.status !== "error") {
      notice = "A turn is running on this branch";
      schedule();
      return;
    }
    composer.replace("");
    mode = "conversation";
    command(async () => {
      await client.call("prompt", { branchId: branch.id, agent, prompt: value });
      await reload();
      if (nav.branch.id === branch.id && nav.turn.id === turn.id && nav.branch.tipId !== turn.id) {
        nav.selectBranch(branch.id, true);
      }
    });
  }

  function copyDiff(document: Document): void {
    command(async () => {
      const { path } = await pager.source(document);
      if ((await stat(path)).size > 75000) throw new Error("This diff is too large for terminal clipboard transfer");
      terminal.copy(await readFile(path, "utf8"));
      return "Sent diff to the clipboard";
    });
  }

  function currentDiff(): Document {
    const sibling = mode === "compare" ? nav.sibling(-1) ?? nav.sibling(1) : undefined;
    return sibling
      ? { kind: "compare", key: `compare:${sibling.turn.id}:${nav.turn.id}`, from: sibling.turn.id, to: nav.turn.id }
      : diffDocument(nav.turn);
  }

  function replySource(): { path?: string; text?: string } {
    if (nav.branch.live?.replyPath && nav.turn.id === nav.branch.tipId) return { path: nav.branch.live.replyPath };
    return { path: nav.turn.agent?.replyPath, text: nav.turn.agent?.reply };
  }

  function submitIntent(value: string): void {
    const action = intent;
    if (action.kind === "prompt") {
      submitPrompt(value);
      return;
    }
    if (busy) return;
    intent = { kind: "prompt" };
    composer.replace("");
    command(async () => {
      if (action.kind === "export") {
        const result = await client.call("export", { branchId: action.branchId, turnId: action.turnId, name: value });
        await reload();
        return `Exported ${result.ref}${result.warning ? `. ${result.warning}` : ""}`;
      }
      if (action.kind === "checkpoint") {
        await client.call("checkpoint", { branchId: action.branchId, label: value });
        await reload();
        nav.selectBranch(action.branchId, true);
        return;
      }
      mode = "conversation";
      const results = await client.call("race", { ...action, prompt: value });
      await reload();
      const launched = results.filter(result => result.branch && !result.error);
      if (nav.branch.id === action.branchId && nav.turn.id === action.turnId && launched[0]?.branch) {
        nav.selectBranch(launched[0].branch.id, true);
      }
      const errors = results.filter(result => result.error).map(result => `${result.agent} ${result.error}`);
      return `Started ${launched.length} sibling runs${errors.length ? ` · ${errors.join(" · ")}` : ""}`;
    });
  }

  function choose(active: Picker, id: string): void {
    if (active.kind === "race") {
      const selected = [...active.agents ?? []];
      if (selected.length < 2) {
        notice = "Choose at least two agents";
        schedule();
        return;
      }
      picker = undefined;
      intent = { kind: "race", branchId: nav.branch.id, turnId: nav.turn.id, agents: selected };
      if (active.prompt) submitIntent(active.prompt);
    } else {
      picker = undefined;
      if (active.kind === "agent") agentChoices.set(nav.branch.id, id as AgentName);
      if (active.kind === "tasks") navigate(() => nav.selectWorkspace(id));
      if (active.kind === "copy") {
        if (id === "reply") {
          const { path, text } = replySource();
          command(async () => {
            if (path && (await stat(path)).size > 75000) throw new Error("This reply is too large for terminal clipboard transfer");
            terminal.copy(path ? await readFile(path, "utf8") : text ?? "");
            return "Sent reply to the clipboard";
          });
        } else {
          copyDiff(currentDiff());
        }
      }
    }
    schedule();
  }

  function slash(name: CommandName, argument = ""): void {
    if (busy && ["fork", "apply", "export", "race", "delete", "checkpoint"].includes(name)) return;
    composer.replace("");
    slashIndex = 0;
    const { branch, turn } = nav;
    switch (name) {
      case "agent": openPicker("agent"); break;
      case "tasks": openPicker("tasks"); break;
      case "race": openPicker("race", argument); break;
      case "tree": tree = !tree; break;
      case "help": help = !help; break;
      case "code": mode = mode === "code" ? "conversation" : "code"; break;
      case "diff": mode = mode === "compare" ? "conversation" : "compare"; break;
      case "log": mode = mode === "log" ? "conversation" : "log"; break;
      case "quit": quit(); break;
      case "copy":
        if (replySource().path || replySource().text) openPicker("copy");
        else copyDiff(currentDiff());
        break;
      case "fork":
        command(async () => {
          const fork = await client.call("fork", { turnId: turn.id, branchId: branch.id });
          await reload();
          nav.selectBranch(fork.id);
        });
        break;
      case "apply":
        command(async () => {
          const preview = await client.call("previewApply", { branchId: branch.id });
          if (!preview.paths.length) return "There are no branch changes to apply";
          review = { kind: "apply", branchId: branch.id, preview };
        });
        break;
      case "export":
        intent = { kind: "export", branchId: branch.id, turnId: branch.tipId };
        if (argument) submitIntent(argument);
        break;
      case "checkpoint":
        intent = { kind: "checkpoint", branchId: branch.id };
        if (argument) submitIntent(argument);
        break;
      case "delete":
        if (branch.path) review = { kind: "delete", branchId: branch.id, name: branch.name };
        break;
    }
    schedule();
  }

  function confirm(key: string): void {
    const current = review!;
    if (key === "ESCAPE" || key === "n") {
      review = undefined;
      schedule();
    } else if (key === "y" && (current.kind === "delete" || !current.preview.conflicts.length)) {
      review = undefined;
      command(async () => {
        if (current.kind === "delete") {
          await client.call("delete", { branchId: current.branchId });
          await reload();
          return "Removed the managed worktree";
        }
        const result = await client.call("apply", { branchId: current.branchId, turnId: current.preview.turnId });
        await reload();
        return `Applied ${result.paths.length} paths${result.warning ? ` · ${result.warning}` : ""}`;
      });
    }
  }

  function handleKey(key: string, character: boolean, pasted?: string): void {
    if (key === "CTRL_C") { quit(); return; }
    if (help) {
      if (key === "ESCAPE" || key === "?") { help = false; schedule(); }
      return;
    }
    if (review) { confirm(key); return; }
    if (picker) {
      const choices = pickerChoices(picker);
      if (key === "ESCAPE") picker = undefined;
      else if (key === "UP" || key === "DOWN") {
        picker.index = Math.max(0, Math.min(choices.length - 1, picker.index + (key === "DOWN" ? 1 : -1)));
      } else if ((key === "ENTER" || key === "KP_ENTER") && choices[picker.index]) {
        choose(picker, choices[picker.index].id);
      } else if (picker.kind === "race" && key === " " && choices[picker.index]) {
        const agent = choices[picker.index].id as AgentName;
        if (picker.agents?.has(agent)) picker.agents.delete(agent);
        else picker.agents?.add(agent);
      } else if (picker.kind === "tasks" && picker.query.edit(key, character, pasted)) picker.index = 0;
      schedule();
      return;
    }
    if (key === "CTRL_P") { openPicker("tasks"); return; }
    if (key === "F1") { help = true; schedule(); return; }
    if (key === "CTRL_HOME" || key === "CTRL_END") { scroll(key === "CTRL_HOME" ? -Infinity : Infinity); return; }
    if (key === "ESCAPE") {
      if (intent.kind !== "prompt" || composer.text.startsWith("/")) {
        intent = { kind: "prompt" };
        composer.replace("");
        schedule();
      } else if (nav.branch.status === "running" || nav.branch.status === "approval") {
        const branchId = nav.branch.id;
        command(async () => { await client.call("cancel", { branchId }); await reload(); });
      }
      return;
    }
    if (key === "PAGE_UP" || key === "CTRL_U" || key === "PAGE_DOWN" || key === "CTRL_D") {
      const upward = key === "PAGE_UP" || key === "CTRL_U";
      if (key === "CTRL_D" && !composer.text && lastTotal !== undefined && lastTop + visibleRows >= lastTotal) quit();
      else scroll((upward ? -1 : 1) * (key.startsWith("PAGE") ? visibleRows : Math.ceil(visibleRows / 2)));
      return;
    }
    switch (key) {
      case "ALT_UP": case "CTRL_UP": navigate(() => nav.z(-1)); return;
      case "ALT_DOWN": case "CTRL_DOWN": navigate(() => nav.z(1)); return;
      case "ALT_LEFT": case "CTRL_LEFT": navigate(() => nav.x(-1)); return;
      case "ALT_RIGHT": case "CTRL_RIGHT": navigate(() => nav.x(1)); return;
    }
    const waiting = approvalBranch();
    const permission = waiting?.live?.approval;
    const approvalKey = key.replace(/^ALT_/, "");
    if (permission && waiting && (!composer.text || key.startsWith("ALT_")) && ["1", "2", "3"].includes(approvalKey)) {
      if (approvalKey === "3") navigate(() => nav.selectBranch(waiting.id, true));
      else if (approvalKey === "2" || permission.canAllow) {
        command(async () => {
          await client.call("permission", { branchId: waiting.id, id: permission.id, allow: approvalKey === "1" });
          await reload();
        });
      }
      return;
    }
    const choices = slashChoices();
    if (choices.length && (key === "UP" || key === "DOWN")) {
      slashIndex = Math.max(0, Math.min(choices.length - 1, slashIndex + (key === "DOWN" ? 1 : -1)));
      schedule();
      return;
    }
    if (key === "ENTER" || key === "KP_ENTER") {
      const text = composer.text.trim();
      if (!text || busy) return;
      if (intent.kind !== "prompt") { submitIntent(text); return; }
      const parsed = /^\/([a-z-]+)(?:\s+([\s\S]*))?$/i.exec(text);
      if (choices.length) slash(choices[Math.min(slashIndex, choices.length - 1)].id as CommandName);
      else if (parsed && commands.some(([name]) => name === parsed[1].toLowerCase())) {
        slash(parsed[1].toLowerCase() as CommandName, parsed[2]);
      } else submitPrompt(text);
      return;
    }
    if (composer.edit(key, character, pasted)) {
      slashIndex = 0;
      schedule();
    }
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
    if (nav.turn.id === nav.branch.tipId && (nav.branch.status === "running" || nav.branch.status === "approval")) schedule();
  }, 34);
  try {
    await terminal.enter();
    discover();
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
