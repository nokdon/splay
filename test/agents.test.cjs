const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { existsSync } = require("node:fs");
const { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const { test } = require("node:test");
const { setTimeout: delay } = require("node:timers/promises");
const { Engine } = require("../dist/engine");
const { inheritedTrust, resolveAgents } = require("../dist/agents/config");

async function fixture(t) {
  const root = await mkdtemp(join(__dirname, "..", ".splay-test-agents-"));
  const repo = join(root, "repo");
  const state = join(root, "state");
  const bins = join(root, "bin");
  const sessions = join(root, "sessions");
  const original = process.env.PATH;
  let engine;
  t.after(async () => {
    await engine?.close();
    process.env.PATH = original;
    delete process.env.SPLAY_MOCK_SESSIONS;
    delete process.env.SPLAY_MOCK_NO_ACP;
    await rm(root, { force: true, recursive: true });
  });
  await Promise.all([repo, state, bins, sessions].map(path => mkdir(path)));
  execFileSync("git", ["init", "-q", repo], { stdio: ["ignore", "pipe", "pipe"] });
  await writeFile(join(repo, "baseline.txt"), "fixture\n");
  for (const agent of ["claude", "codex", "agy"]) {
    await copyFile(join(__dirname, "agent-cli.cjs"), join(bins, agent));
    await chmod(join(bins, agent), 0o755);
  }
  process.env.PATH = `${bins}:${original}`;
  process.env.SPLAY_MOCK_SESSIONS = sessions;
  engine = new Engine(state);
  await engine.recover();
  return { repo, engine, workspace: await engine.attach(repo) };
}

async function settled(engine, job, permission) {
  const deadline = Date.now() + 7000;
  while (Date.now() < deadline) {
    const snapshot = engine.snapshot();
    const running = snapshot.branches.find(branch => branch.live?.id === job.id);
    if (running?.live?.approval && permission) permission(running);
    const turn = snapshot.turns.find(turn => turn.agent?.runId === job.id);
    if (turn) return turn;
    await delay(15);
  }
  assert.fail("Agent turn did not settle");
}

test("spools a complete tool stream and pins the writable Codex turn", async t => {
  const { engine, workspace, repo } = await fixture(t);
  const job = await engine.startAgent(workspace.mainBranchId, "codex", "large fixture CONTEXT_FIRST");
  const turn = await settled(engine, job);
  assert.equal(turn.agent.outcome, "completed", turn.agent.error);
  assert.equal(turn.agent.continuity, "new");
  assert.equal(turn.parentId, workspace.rootTurnId);
  assert.ok(!existsSync(join(repo, "agent-output.txt")));
  const git = (...args) => execFileSync("git", ["-C", repo, ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  assert.equal(git("rev-parse", `refs/splay/${workspace.id}/${turn.id}`), turn.oid);
  assert.equal(git("show", `${turn.oid}:agent-output.txt`), "written by fixture");
  assert.match(await readFile(turn.logPath, "utf8"), /tool row 50000/);
  assert.match(await readFile(turn.agent.stdout, "utf8"), /tool row 50000/);
  assert.match(await readFile(turn.agent.events, "utf8"), /"type":"edit","path":"agent-output.txt"/);
  const resumed = await settled(engine, await engine.startAgent(workspace.mainBranchId, "codex", "CONTEXT_LATER"));
  assert.equal(resumed.agent.continuity, "resumed");
  assert.equal(resumed.agent.session.id, turn.agent.session.id);
  const sibling = await engine.fork(turn.id, workspace.mainBranchId);
  const historical = await settled(engine, await engine.startAgent(sibling.id, "codex", "Check prior context"));
  assert.equal(historical.agent.continuity, "transcript");
  assert.match(historical.agent.reply, /CONTEXT_FIRST/);
  assert.doesNotMatch(historical.agent.reply, /CONTEXT_LATER/);
});

test("uses a compact transcript after a native Claude cross-directory lookup fails", async t => {
  const { engine, workspace } = await fixture(t);
  const original = await settled(engine, await engine.startAgent(workspace.mainBranchId, "claude", "Remember CONTEXT_CLAUDE"));
  const sibling = await engine.fork(original.id, workspace.mainBranchId);
  const copy = await settled(engine, await engine.startAgent(sibling.id, "claude", "Repeat the context value"));
  assert.equal(copy.agent.outcome, "completed", copy.agent.error);
  assert.equal(copy.agent.continuity, "transcript");
  assert.equal(copy.agent.reply.trim(), "CONTEXT_CLAUDE");
  assert.notEqual(copy.agent.session.id, original.agent.session.id);
  assert.match(await readFile(copy.agent.stdout, "utf8"), /No conversation found with session ID/);
});

test("Antigravity ACP pauses for an explicit approval and falls back only before submission", async t => {
  const { engine, workspace } = await fixture(t);
  const branch = engine.store.branch(workspace.mainBranchId);
  const job = await engine.startAgent(branch.id, "agy", "CONTEXT_ACP");
  const first = await settled(engine, job, waiting => {
    assert.ok(!existsSync(join(branch.path, "agent-output.txt")));
    assert.equal(waiting.status, "approval");
    engine.approve(branch.id, waiting.live.approval.id, true);
  });
  assert.equal(first.agent.transport, "acp");
  assert.equal(await readFile(join(branch.path, "agent-output.txt"), "utf8"), "approved\n");
  process.env.SPLAY_MOCK_NO_ACP = "1";
  const fallback = await settled(engine, await engine.startAgent(branch.id, "agy", "Continue this context"));
  assert.equal(fallback.agent.transport, "jsonl");
  assert.equal(fallback.agent.continuity, "transcript");
  assert.equal(fallback.agent.reply, "CONTEXT_ACP");
});

test("Codex worktree trust requires a source grant and respects an explicit denial", async t => {
  const { engine, workspace } = await fixture(t);
  const branch = engine.store.branch(workspace.mainBranchId);
  const path = join(workspace.gitDir, "test-config.toml");
  await writeFile(path, '[other]\nkey = "present"\n');
  assert.equal(await inheritedTrust(workspace.root, workspace.pool, branch.path, path), false);
  const source = `[projects.${JSON.stringify(workspace.root)}]\ntrust_level = "trusted"\n`;
  await writeFile(path, source);
  assert.equal(await inheritedTrust(workspace.root, workspace.pool, branch.path, path), true);
  assert.equal(await inheritedTrust(workspace.root, workspace.pool, workspace.root, path), false);
  await writeFile(path, source + `[projects.${JSON.stringify(branch.path)}]\ntrust_level = "untrusted"\n`);
  assert.equal(await inheritedTrust(workspace.root, workspace.pool, branch.path, path), false);
});

test("resolves attached-shell PATH first and finds user, NVM, and npm global bins", async t => {
  const root = await mkdtemp(join(__dirname, "..", ".splay-test-path-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const home = join(root, "home");
  const client = join(root, "client");
  const path = join(client, "bin");
  const nvm = join(home, ".nvm", "versions", "node");
  const npmGlobal = join(home, "custom-npm");
  async function executable(file, contents = "#!/bin/sh\nexit 0\n") {
    await mkdir(require("node:path").dirname(file), { recursive: true });
    await writeFile(file, contents, { mode: 0o700 });
    return file;
  }
  const clientCodex = await executable(join(path, "codex"));
  const homeCodex = await executable(join(home, ".local", "bin", "codex"));
  const claude = await executable(join(nvm, "v22.10.0", "bin", "claude"));
  await executable(join(nvm, "v22.2.0", "bin", "claude"));
  const agy = await executable(join(npmGlobal, "bin", "agy"));
  await executable(join(path, "npm"), `#!/bin/sh\nprintf '%s\\n' '${npmGlobal}'\n`);

  const found = await resolveAgents({ cwd: client, path: "bin" }, undefined, home);
  assert.deepEqual(found.binaries, { codex: clientCodex, claude, agy });
  assert.equal(found.path.split(":")[0], path);
  assert.ok(found.path.split(":").includes(join(npmGlobal, "bin")));
  assert.ok(found.path.split(":").includes("/usr/local/bin"));
  if (process.platform === "darwin") assert.ok(found.path.split(":").includes("/opt/homebrew/bin"));
  const second = await resolveAgents({ cwd: client, path: "/usr/bin" }, ["codex"], home);
  assert.equal(second.binaries.codex, homeCodex);
});
