const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const { setTimeout: delay } = require("node:timers/promises");
const { Engine } = require("../dist/engine");

function git(directory, ...args) {
  return execFileSync("git", ["-C", directory, "-c", "core.hooksPath=/dev/null", ...args],
    { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
}

function redact(message) {
  return (message || "").replace(/https?:\/\/\S+/g, "[url]").replace(/\b[a-f0-9-]{25,}\b/gi, "[id]").slice(0, 320);
}

async function finished(engine, branchId, agent, prompt) {
  const live = await engine.startAgent(branchId, agent, prompt);
  const deadline = Date.now() + 90000;
  while (Date.now() < deadline) {
    const snapshot = engine.snapshot();
    const branch = snapshot.branches.find(item => item.id === branchId);
    if (branch.live?.approval) {
      // The verification prompts need no permissions outside their disposable worktrees.
      engine.approve(branchId, branch.live.approval.id, false);
    }
    const turn = snapshot.turns.find(item => item.agent?.runId === live.id);
    if (turn) {
      git(snapshot.workspaces.find(item => item.id === turn.workspaceId).root, "cat-file", "-t", turn.oid);
      return turn;
    }
    if (branch.live?.id === live.id && branch.status === "error") throw new Error("Agent checkpoint could not be captured");
    await delay(120);
  }
  await engine.cancel(branchId);
  throw new Error("Live read-only smoke turn timed out");
}

async function exercise(engine, root, agent) {
  const repo = join(root, agent);
  await mkdir(repo);
  git(repo, "init", "-q");
  await writeFile(join(repo, "notes.txt"), "Disposable session verification\n");
  git(repo, "add", "notes.txt");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
    "-c", "commit.gpgSign=false", "commit", "-qm", "Smoke fixture");
  const workspace = await engine.attach(repo);
  const marker = `SPLAY_CONTEXT_${agent.toUpperCase()}_4827`;
  const first = await finished(engine, workspace.mainBranchId, agent,
    `Please remember the code ${marker} for the next turn. Reply only SPLAY_READY. Do not access files or run tools.`);
  if (first.agent.outcome !== "completed") {
    console.log(JSON.stringify({ agent, stage: "start", outcome: first.agent.outcome, error: redact(first.agent.error) }));
    return false;
  }
  assert.match(first.agent.reply, /SPLAY_READY/);
  const fork = await engine.fork(first.id, workspace.mainBranchId);
  const followup = await finished(engine, fork.id, agent, agent === "codex"
    ? "Create a file named splay-smoke.txt in the current worktree with the exact code I asked you to remember. Then reply with just that code. Do not access paths outside the current worktree."
    : "Reply with just the exact code I asked you to remember. Do not access files or use tools.");
  assert.equal(followup.agent.outcome, "completed", redact(followup.agent.error));
  assert.match(followup.agent.reply, new RegExp(marker));
  if (agent === "codex") {
    assert.match(await readFile(join(fork.path, "splay-smoke.txt"), "utf8"), new RegExp(marker));
    assert.equal(git(repo, "show", `${followup.oid}:splay-smoke.txt`).trim(), marker);
    assert.equal(git(repo, "status", "--short"), "");
  }
  const resumed = await finished(engine, fork.id, agent,
    "Repeat the code I asked you to remember, and nothing else. Do not access files or use tools.");
  assert.equal(resumed.agent.outcome, "completed", redact(resumed.agent.error));
  assert.match(resumed.agent.reply, new RegExp(marker));
  if (followup.agent.continuity === "forked") assert.notEqual(followup.agent.session.id, first.agent.session.id);
  if (resumed.agent.continuity === "resumed") assert.equal(resumed.agent.session.id, followup.agent.session.id);
  console.log(JSON.stringify({ agent, transport: followup.agent.transport,
    crossWorktree: followup.agent.continuity, continuation: resumed.agent.continuity,
    writableCheckpoint: agent === "codex", sourceCheckoutClean: !git(repo, "status", "--short") }));
  return true;
}

async function main() {
  const root = await mkdtemp(join(__dirname, "..", ".splay-test-live-"));
  const state = join(root, "state");
  await mkdir(state, { mode: 0o700 });
  const engine = new Engine(state);
  try {
    await engine.recover();
    const selected = process.argv.slice(2);
    const results = await Promise.allSettled((selected.length ? selected : await engine.agents())
      .map(agent => exercise(engine, root, agent)));
    for (const result of results) {
      if (result.status === "rejected") console.error(redact(result.reason.message));
      if (result.status === "rejected" || result.value !== true) process.exitCode = 1;
    }
  } finally {
    await engine.close();
    await rm(root, { force: true, recursive: true });
  }
}

main().catch(error => { console.error(redact(error.message)); process.exitCode = 1; });
