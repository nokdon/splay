#!/usr/bin/env node
import { parseArgs } from "node:util";
import { Client, connectOrStart } from "./wire";
import { runtime } from "./runtime";
import { errorMessage } from "./types";

async function main(): Promise<void> {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      help: { type: "boolean", short: "h" },
      task: { type: "string" },
      worktree: { type: "boolean" },
      shutdown: { type: "boolean" },
    },
  });
  if (values.help) {
    process.stdout.write(`Usage: splay [--task NAME] [REPOSITORY]
       splay --worktree [--task NAME] [REPOSITORY]
       splay --shutdown

Open the Splay terminal UI. REPOSITORY defaults to the current directory.
Press i to prompt a local agent, a to choose the agent, b to fork,
m to preview Apply, or q to detach. Press s to record manual edits.
`);
    return;
  }
  if (positionals.length > 1) throw new Error("Pass at most one repository path");
  if (values.shutdown) {
    const daemon = await Client.connect(runtime().socket);
    try { await daemon.call("shutdown", null); } finally { daemon.close(); }
    return;
  }
  if (!values.worktree && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    throw new Error("Splay's interactive mode needs a terminal. See splay --help.");
  }
  const daemon = await connectOrStart();
  try {
    const workspace = await daemon.call("attach", { directory: positionals[0] ?? process.cwd(), name: values.task });
    const snapshot = await daemon.call("snapshot", null);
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
    await runTui(daemon, snapshot, workspace.id);
  } finally {
    daemon.close();
  }
}

main().catch(error => {
  process.stderr.write(`splay: ${errorMessage(error)}\n`);
  process.exitCode = 1;
});
