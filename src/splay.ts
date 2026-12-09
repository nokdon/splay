#!/usr/bin/env node
import { parseArgs } from "node:util";
import { currentAgentEnvironment } from "./agents/config";
import { Client, connectOrStart, daemonSocketUnavailable } from "./wire";
import { prepareRuntime } from "./runtime";
import { errorMessage, type PaneProgram } from "./types";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
      task: { type: "string" },
      agent: { type: "string" },
      opaque: { type: "boolean" },
      worktree: { type: "boolean" },
      shutdown: { type: "boolean" },
    },
  });
  if (values.version) {
    process.stdout.write(`splay ${require("../package.json").version}\n`);
    return;
  }
  if (values.help) {
    process.stdout.write(`Usage: splay [--task NAME] [--agent codex|agy|claude|shell] [--opaque] [REPOSITORY]
       splay --worktree [--task NAME] [REPOSITORY]
       splay --shutdown | --version

Open or reattach to interactive worktree terminals. The current directory
is used when no repository is given.
--opaque uses a solid neutral background for this launch.
Ctrl+B opens the command palette, including Detach and keyboard shortcuts.
Ctrl+G opens Diffs.
Ctrl+Up/Down, Alt+Up/Down, or Alt+wheel visits turns. Esc returns to Live.
Ctrl+Left/Right or Alt+Left/Right switches between worktrees.
Ctrl+Shift+Up/Down cycles spaces. Alt+1 through Alt+9 selects a space.
`);
    return;
  }
  if (positionals.length > 1) throw new Error("Pass at most one repository path");
  if (values.agent && !["codex", "agy", "claude", "shell"].includes(values.agent)) throw new Error("Unknown pane program");
  if (values.shutdown) {
    const { socket } = await prepareRuntime();
    const daemon = await Client.connect(socket).catch(error => {
      if (!daemonSocketUnavailable(error)) throw error;
      return undefined;
    });
    if (!daemon) return;
    try { await daemon.call("shutdown", null); } finally { daemon.close(); }
    return;
  }
  if (!values.worktree && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error("Splay's interactive mode needs a terminal. See splay --help.");
  }
  const daemon = await connectOrStart();
  try {
    const environment = currentAgentEnvironment();
    const workspace = await daemon.call("attach", { directory: positionals[0] ?? environment.cwd, name: values.task, environment });
    const snapshot = await daemon.call("snapshot", { metadata: true });
    if (values.worktree) {
      const selected = snapshot.view?.positions[workspace.id]?.branchId;
      const path = snapshot.branches.find(branch => branch.id === selected)?.path ??
        snapshot.branches.find(branch => branch.id === workspace.mainBranchId)?.path ??
        snapshot.branches.find(branch => branch.workspaceId === workspace.id && branch.path)?.path;
      if (!path) throw new Error("No managed worktree is available in this task");
      process.stdout.write(path + "\n");
      return;
    }
    const { runTui } = await import("./tui.js");
    await runTui(daemon, snapshot, workspace.id, values.agent as PaneProgram | undefined, values.opaque);
  } finally {
    daemon.close();
  }
}

main().catch(error => {
  process.stderr.write(`splay: ${errorMessage(error)}\n`);
  process.exitCode = 1;
});
