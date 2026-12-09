const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { Engine } = require("../dist/engine");
const gitOps = require("../dist/git");

function git(directory, ...args) {
  return execFileSync("git", ["-C", directory, "-c", "core.hooksPath=/dev/null", ...args], {
    env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

async function fresh(t, separateGitDir) {
  const project = await mkdtemp(join(__dirname, "..", ".splay-test-"));
  const repo = join(project, "source");
  const state = join(project, "state");
  await Promise.all([mkdir(repo), mkdir(state)]);
  git(repo, "init", "--quiet", ...(separateGitDir ? ["--separate-git-dir", separateGitDir] : []));
  git(repo, "config", "user.name", "Fixture");
  git(repo, "config", "user.email", "fixture@localhost");
  await writeFile(join(repo, ".gitignore"), "node_modules/\nforced.txt\nignored.txt\n");
  await writeFile(join(repo, "code.js"), "const value = 'original';\n");
  await writeFile(join(repo, "old.txt"), "old\n");
  git(repo, "add", "--", ".");
  git(repo, "-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
    "-c", "commit.gpgSign=false", "commit", "-qm", "Initial fixture");

  const fixture = { repo, state, engine: new Engine(state) };
  await fixture.engine.recover();
  t.after(async () => {
    await fixture.engine.close();
    await rm(project, { recursive: true, force: true });
  });
  return fixture;
}

test("rejects an accidental home repository before creating a checkpoint", async t => {
  const { repo: home, state, engine } = await fresh(t);
  const originalHome = process.env.HOME;
  process.env.HOME = home;
  t.after(() => {
    if (originalHome === undefined) delete process.env.HOME;
    else process.env.HOME = originalHome;
  });
  const outsideProject = join(home, "Downloads");
  await mkdir(outsideProject);
  await writeFile(join(outsideProject, "private.txt"), "fixture data\n");

  await assert.rejects(engine.attach(outsideProject), /home directory/);
  await assert.rejects(gitOps.workingTree(home, join(state, "scratch")), /home directory/);
  assert.deepEqual(engine.store.journalEntries(), []);
  assert.equal(git(home, "for-each-ref", "refs/splay"), "");
  assert.equal(git(home, "ls-files", "--", "Downloads"), "");

  const project = join(home, "project");
  await mkdir(project);
  git(project, "init", "--quiet");
  assert.equal((await engine.attach(project)).root, await realpath(project));
});

test("reopens a saved workspace while a checkpoint is waiting on Git", async t => {
  const { repo, engine } = await fresh(t);
  const workspace = await engine.attach(repo);
  const started = Promise.withResolvers();
  const released = Promise.withResolvers();
  const workingTree = gitOps.workingTree;
  t.mock.method(gitOps, "workingTree", async (...args) => {
    started.resolve();
    await released.promise;
    return workingTree(...args);
  });
  const capturing = engine.capture(workspace.mainBranchId);
  await started.promise;
  let deadline;
  try {
    const timeout = new Promise((_, reject) => {
      deadline = setTimeout(() => reject(new Error("Reattach is waiting for the Git checkpoint")), 1500);
    });
    assert.deepEqual(await Promise.race([engine.attach(repo), timeout]), workspace);
  } finally {
    clearTimeout(deadline);
    released.resolve();
    await capturing;
  }
});

test("captures the dirty checkout without changing its HEAD or index, and forks immutable checkpoints", async t => {
  const { repo, engine } = await fresh(t);
  const path = name => join(repo, name);
  await writeFile(path("code.js"), "const value = 'staged';\n");
  await writeFile(path("forced.txt"), "forced and tracked\n");
  git(repo, "add", "-f", "--", "code.js", "forced.txt");
  await writeFile(path("code.js"), "const value = 'working';\n");
  await writeFile(path("new.txt"), "untracked\n");
  await writeFile(path("ignored.txt"), "ignored\n");
  await rm(path("old.txt"));
  await mkdir(path("node_modules"));
  await writeFile(path("node_modules/data"), "source dependency");

  const head = git(repo, "rev-parse", "HEAD");
  const before = git(repo, "status", "--porcelain=v2");
  const index = await readFile(path(".git/index"));
  const workspace = await engine.attach(repo);
  const main = engine.store.branch(workspace.mainBranchId);
  const initial = engine.store.turn(workspace.rootTurnId);
  assert.equal(git(repo, "show", `${initial.oid}:code.js`), "const value = 'working';");
  assert.equal(git(repo, "show", `${initial.oid}:new.txt`), "untracked");
  assert.equal(git(repo, "show", `${initial.oid}:forced.txt`), "forced and tracked");
  assert.equal(git(repo, "ls-tree", initial.oid, "--", "old.txt", "ignored.txt", "node_modules"), "");
  const firstPatch = await engine.patch(initial.id);
  assert.match(await readFile(firstPatch.path, "utf8"), /\+const value = 'working';/);

  assert.equal(await gitOps.deviceId(main.path), await gitOps.deviceId(repo));
  assert.ok(main.path.startsWith(path(".git/splay-worktrees/")));
  const hydrated = join(main.path, "node_modules", "data");
  if (existsSync(hydrated)) {
    assert.notEqual((await stat(hydrated)).ino, (await stat(path("node_modules/data"))).ino);
    await writeFile(hydrated, "managed dependency");
    assert.equal(await readFile(path("node_modules/data"), "utf8"), "source dependency");
  }
  await writeFile(join(main.path, "code.js"), "const value = 'next';\n");
  const next = await engine.checkpoint(main.id, "Second turn");
  assert.equal(next.parentId, initial.id);
  assert.equal(next.depth, 1);
  assert.match(await readFile((await engine.patch(next.id)).path, "utf8"), /\+const value = 'next';/);

  const [left, right] = await Promise.all([engine.fork(initial.id, main.id), engine.fork(initial.id, main.id)]);
  assert.notEqual(left.path, right.path);
  assert.equal(await gitOps.deviceId(left.path), await gitOps.deviceId(repo));
  assert.equal(await gitOps.deviceId(right.path), await gitOps.deviceId(repo));
  assert.equal(git(left.path, "rev-parse", "HEAD"), initial.oid);
  assert.equal(git(right.path, "rev-parse", "HEAD"), initial.oid);
  await Promise.all([
    writeFile(join(left.path, "code.js"), "left\n"),
    writeFile(join(right.path, "code.js"), "right\n"),
  ]);
  const [leftTurn, rightTurn] = await Promise.all([
    engine.checkpoint(left.id, "Left"), engine.checkpoint(right.id, "Right"),
  ]);
  assert.equal(git(repo, "show", `${leftTurn.oid}:code.js`), "left");
  assert.equal(git(repo, "show", `${rightTurn.oid}:code.js`), "right");
  assert.equal(engine.snapshot().turns.length, 4);
  assert.equal(git(repo, "rev-parse", "HEAD"), head);
  assert.equal(git(repo, "status", "--porcelain=v2"), before);
  assert.deepEqual(await readFile(path(".git/index")), index);

  await engine.deleteBranch(left.id);
  assert.ok(!existsSync(left.path));
  assert.ok(existsSync(right.path));
  git(repo, "gc", "--prune=now");
  for (const turn of [initial, next, leftTurn, rightTurn]) {
    assert.equal(git(repo, "cat-file", "-t", turn.oid), "commit");
  }
});

test("an unsupported historical Antigravity fork leaves its source worktree in place", async t => {
  const { repo, engine } = await fresh(t);
  const workspace = await engine.attach(repo);
  const original = engine.store.branch(workspace.mainBranchId);
  const current = engine.store.turn(original.tipId);
  engine.store.putTurn({ ...current, native: { id: "1", session: { agent: "agy", id: randomUUID(), cwd: original.path } } });
  await engine.checkpoint(original.id, "A later checkpoint");
  const before = git(repo, "worktree", "list", "--porcelain");
  await assert.rejects(engine.fork(current.id, original.id, undefined,
    { kind: "native", client: { cwd: repo, path: process.env.PATH } }), /no historical cutoff/);
  assert.equal(git(repo, "worktree", "list", "--porcelain"), before);
  assert.equal(engine.snapshot().branches.length, 1);
  assert.deepEqual(engine.store.journalEntries(), []);
});

test("binds late native completion to an existing terminal checkpoint without adding a turn", async t => {
  const { repo, engine } = await fresh(t);
  const workspace = await engine.attach(repo);
  const branch = engine.store.branch(workspace.mainBranchId);
  const dialogue = { agent: "codex", key: "terminal", prompt: "earlier question", reply: "answer", at: Date.now() };
  const before = await engine.recordDialogue(branch.id, dialogue);
  const session = { agent: "codex", id: randomUUID(), cwd: branch.path };
  const boundary = { session, id: randomUUID() };
  const revised = await engine.recordDialogue(branch.id, { ...dialogue, previousKey: dialogue.key, key: "persisted",
    session, boundary, verifyBoundary: async () => true });
  assert.equal(revised.id, before.id);
  assert.equal(revised.oid, before.oid);
  assert.deepEqual(revised.native, boundary);
  assert.equal(engine.snapshot().turns.length, 2);
});

test("a worktree snapshot cannot inherit a conversation boundary across pane activity", async t => {
  const { repo, engine } = await fresh(t);
  const workspace = await engine.attach(repo);
  const branch = engine.store.branch(workspace.mainBranchId);
  const session = { agent: "codex", id: randomUUID(), cwd: branch.path };
  const boundary = { session, id: randomUUID() };
  await engine.recordDialogue(branch.id, { agent: "codex", key: "known", prompt: "question", reply: "answer",
    at: Date.now(), session, boundary, verifyBoundary: async () => true });
  assert.deepEqual((await engine.checkpoint(branch.id, "Idle checkpoint")).native, boundary);

  const original = gitOps.workingTree;
  let submit = false;
  gitOps.workingTree = async (...args) => {
    if (submit) engine.paneTurnActivity(branch.id, true);
    await writeFile(join(branch.path, "code.js"), submit ? "changed during the turn\n" : "idle edit\n");
    engine.paneTurnActivity(branch.id, false);
    return original(...args);
  };
  try {
    assert.deepEqual((await engine.capture(branch.id)).native, boundary);
    submit = true;
    const captured = await engine.capture(branch.id);
    assert.equal(captured.native, undefined);
    assert.equal(git(repo, "show", `${captured.oid}:code.js`), "changed during the turn");
  } finally { gitOps.workingTree = original; }
});

test("an automatic Git snapshot leaves a new turn's edits to its dialogue checkpoint", async t => {
  for (const timing of ["active", "completed"]) {
    await t.test(`turn ${timing} during the snapshot`, async t => {
      const { repo, engine } = await fresh(t);
      const workspace = await engine.attach(repo);
      const branch = engine.store.branch(workspace.mainBranchId);
      const reading = Promise.withResolvers();
      const resume = Promise.withResolvers();
      const original = gitOps.workingTree;
      t.mock.method(gitOps, "workingTree", async (...args) => {
        reading.resolve();
        await resume.promise;
        return original(...args);
      });

      const pending = engine.capture(branch.id, false);
      await reading.promise;
      const finish = () => {
        const saved = engine.recordDialogue(branch.id, { agent: "codex", key: "prompt", prompt: "Add the function",
          reply: "Added the function", at: Date.now(), status: "complete" });
        engine.paneTurnActivity(branch.id, false);
        return saved;
      };
      let completed;
      try {
        engine.paneTurnActivity(branch.id, true);
        await writeFile(join(branch.path, "code.js"), "export const value = 42;\n");
        if (timing === "completed") completed = finish();
      } finally { resume.resolve(); }
      const captured = await pending;
      const turn = await (completed ?? finish());
      assert.equal(captured.id, workspace.rootTurnId);
      assert.equal(turn.parentId, workspace.rootTurnId);
      assert.deepEqual(turn.changes, { files: 1, added: 1, deleted: 1 });
      assert.equal((await engine.capture(branch.id, false)).id, turn.id);
    });
  }
});

test("startup completes a journaled native fork whose child and detached checkpoint exist", async t => {
  const fixture = await fresh(t);
  const { repo, state, engine } = fixture;
  const workspace = await engine.attach(repo);
  const fork = await engine.fork(workspace.rootTurnId, workspace.mainBranchId);
  const home = join(state, "claude");
  const id = randomUUID();
  const directory = join(home, "projects", "fixture");
  const path = join(directory, id + ".jsonl");
  await mkdir(directory, { recursive: true });
  await writeFile(path, JSON.stringify({ type: "user", sessionId: id }) + "\n", { mode: 0o600 });
  const staged = { ...fork, program: "claude", session: { agent: "claude", id, path, home, cwd: fork.path } };
  engine.store.removePruned([fork.id], []);
  engine.store.begin({ id: randomUUID(), mode: "create", repo: workspace, path: fork.path, forked: staged });
  await engine.close();
  fixture.engine = new Engine(state);
  await fixture.engine.recover();
  assert.deepEqual(fixture.engine.store.branch(fork.id), staged);
  assert.ok(existsSync(fork.path));
  assert.deepEqual(fixture.engine.store.journalEntries(), []);
});

test("replays interrupted worktree creation and deletion without pruning other worktrees", async t => {
  const fixture = await fresh(t);
  const { repo, state } = fixture;
  const workspace = await fixture.engine.attach(repo);
  const root = fixture.engine.store.turn(workspace.rootTurnId);
  const branch = await fixture.engine.fork(root.id, workspace.mainBranchId);
  const scratch = join(workspace.pool, randomUUID());
  const temporaryRef = gitOps.turnRef(workspace.id, randomUUID());
  fixture.engine.store.begin({
    id: randomUUID(), mode: "create", repo: workspace, path: scratch, ref: temporaryRef,
  });
  await gitOps.pin(workspace, temporaryRef, root.oid);
  await gitOps.addWorktree(workspace, scratch, root.oid);
  fixture.engine.store.begin({
    id: randomUUID(), mode: "delete", repo: workspace, path: branch.path, branchId: branch.id,
  });
  await gitOps.removeWorktree(workspace, branch.path);
  await fixture.engine.close();
  fixture.engine = new Engine(state);
  await fixture.engine.recover();
  assert.ok(!existsSync(scratch));
  assert.equal(git(repo, "for-each-ref", "--format=%(refname)", temporaryRef), "");
  assert.equal(fixture.engine.store.branch(branch.id).status, "removed");
  assert.ok(existsSync(fixture.engine.store.branch(workspace.mainBranchId).path));
  assert.deepEqual(fixture.engine.store.journalEntries(), []);
});

test("finds a same-mount pool with cross-mount Git metadata and skips cross-mount hydration", async t => {
  const external = await mkdtemp(join(tmpdir(), "splay-git-"));
  const { repo, engine } = await fresh(t, join(external, "git"));
  t.after(() => rm(external, { force: true, recursive: true }));
  if (await gitOps.deviceId(repo) === await gitOps.deviceId(external)) {
    t.skip("fixture needs a second mount");
    return;
  }
  const workspace = await engine.attach(repo);
  const worktree = engine.store.branch(workspace.mainBranchId).path;
  assert.equal(await gitOps.deviceId(worktree), await gitOps.deviceId(repo));
  assert.ok(!worktree.startsWith(external));
  await mkdir(join(repo, "node_modules"));
  await writeFile(join(repo, "node_modules", "data"), "original");
  await gitOps.hydrate(repo, external);
  assert.ok(!existsSync(join(external, "node_modules")));
  await symlink(join(repo, "node_modules", "data"), join(repo, "node_modules", "external"));
  await gitOps.hydrate(repo, external, true);
  assert.ok(!existsSync(join(external, "node_modules")), "copy must not install a writable link to the source");
  await rm(join(repo, "node_modules", "external"));
  await gitOps.hydrate(repo, external, true);
  await writeFile(join(external, "node_modules", "data"), "edited");
  assert.equal(await readFile(join(repo, "node_modules", "data"), "utf8"), "original");
});

test("hydrates an independent same-volume APFS clone by default", { skip: process.platform !== "darwin" }, async t => {
  const { repo, engine } = await fresh(t);
  const dependencies = join(repo, "node_modules");
  await mkdir(join(dependencies, ".bin"), { recursive: true });
  await writeFile(join(dependencies, "data"), "original", { mode: 0o755 });
  await symlink("../data", join(dependencies, ".bin", "fixture"));
  const workspace = await engine.attach(repo);
  const worktree = engine.store.branch(workspace.mainBranchId).path;
  const clone = join(worktree, "node_modules", ".bin", "fixture");
  assert.equal(await gitOps.deviceId(repo), await gitOps.deviceId(worktree));
  assert.equal(await readFile(clone, "utf8"), "original");
  assert.equal((await stat(clone)).mode & 0o777, 0o755);
  await writeFile(clone, "edited");
  assert.equal(await readFile(join(dependencies, "data"), "utf8"), "original");
});

test("applies binary files, deletions and mode changes while preserving the original index", async t => {
  const { repo, engine } = await fresh(t);
  const workspace = await engine.attach(repo);
  const branch = engine.store.branch(workspace.mainBranchId);
  await writeFile(join(branch.path, "code.js"), "const value = 'applied';\n");
  await chmod(join(branch.path, "code.js"), 0o755);
  const binary = Buffer.from([0, 5, 200, 15, 0, 250]);
  await writeFile(join(branch.path, "logo.bin"), binary);
  await rm(join(branch.path, "old.txt"));
  const checkpoint = await engine.checkpoint(branch.id, "Winning edits");
  const originalHead = git(repo, "rev-parse", "HEAD");
  await writeFile(join(repo, "local.txt"), "staged data\n");
  git(repo, "add", "local.txt");
  await writeFile(join(repo, "local.txt"), "unstaged data\n");
  const index = await readFile(join(repo, ".git/index"));
  const preview = await engine.previewApply(branch.id);
  assert.equal(preview.turnId, checkpoint.id);
  assert.deepEqual(preview.conflicts, []);
  assert.deepEqual(preview.paths, ["code.js", "logo.bin", "old.txt"]);
  const result = await engine.apply(branch.id, preview.turnId);
  assert.equal(result.pruned, true);
  assert.equal(await readFile(join(repo, "code.js"), "utf8"), "const value = 'applied';\n");
  assert.equal((await stat(join(repo, "code.js"))).mode & 0o111, 0o111);
  assert.deepEqual(await readFile(join(repo, "logo.bin")), binary);
  assert.ok(!existsSync(join(repo, "old.txt")));
  assert.ok(!existsSync(branch.path));
  assert.equal(await readFile(join(repo, "local.txt"), "utf8"), "unstaged data\n");
  assert.deepEqual(await readFile(join(repo, ".git/index")), index);
  assert.equal(git(repo, "rev-parse", "HEAD"), originalHead);
});

test("rechecks a preview and refuses any write when a touched source path changed", async t => {
  const { repo, engine } = await fresh(t);
  const workspace = await engine.attach(repo);
  const branch = engine.store.branch(workspace.mainBranchId);
  await writeFile(join(branch.path, "code.js"), "branch version\n");
  await rm(join(branch.path, "old.txt"));
  await engine.checkpoint(branch.id, "Two paths");
  const preview = await engine.previewApply(branch.id);
  assert.deepEqual(preview.conflicts, []);
  await writeFile(join(repo, "code.js"), "local version\n");
  assert.deepEqual((await engine.previewApply(branch.id)).conflicts, ["code.js"]);
  await assert.rejects(engine.apply(branch.id, preview.turnId), /source checkout changed on: code\.js/);
  assert.equal(await readFile(join(repo, "code.js"), "utf8"), "local version\n");
  assert.equal(await readFile(join(repo, "old.txt"), "utf8"), "old\n");
  assert.ok(existsSync(branch.path));
});

test("exports one ordinary commit without including the user's dirty baseline", async t => {
  const { repo, engine } = await fresh(t);
  const base = Array.from({ length: 16 }, (_, line) => `line ${line + 1}`).join("\n") + "\n";
  await writeFile(join(repo, "code.js"), base);
  git(repo, "add", "code.js");
  git(repo, "commit", "-qm", "Common export base");
  const sourceHead = git(repo, "rev-parse", "HEAD");
  const dirty = base.replace("line 8\n", "my private local edit\n");
  await writeFile(join(repo, "code.js"), dirty);
  await writeFile(join(repo, "local-notes.txt"), "local notes\n");
  const workspace = await engine.attach(repo);
  const branch = engine.store.branch(workspace.mainBranchId);
  await writeFile(join(branch.path, "code.js"), dirty.replace("line 10\n", "winning edit\n"));
  const tip = await engine.checkpoint(branch.id, "Export one change");
  const exported = await engine.exportBranch(branch.id, tip.id, "splay/winner");
  assert.equal(exported.ref, "refs/heads/splay/winner");
  assert.equal(git(repo, "rev-parse", "splay/winner^"), sourceHead);
  assert.equal(git(repo, "show", "splay/winner:code.js"), base.replace("line 10\n", "winning edit\n").trim());
  assert.equal(git(repo, "ls-tree", "splay/winner", "--", "local-notes.txt"), "");
  assert.equal(await readFile(join(repo, "code.js"), "utf8"), dirty);
  assert.equal(exported.pruned, true);
  assert.equal(git(repo, "rev-parse", "HEAD"), sourceHead);
  await assert.rejects(engine.exportBranch(branch.id, tip.id, "splay/winner"));
  assert.equal(git(repo, "rev-parse", "splay/winner"), exported.oid);
});

test("keeps a winning worktree that has unrecorded edits after an apply", async t => {
  const { repo, engine } = await fresh(t);
  const workspace = await engine.attach(repo);
  const branch = engine.store.branch(workspace.mainBranchId);
  await writeFile(join(branch.path, "code.js"), "winning edit\n");
  const tip = await engine.checkpoint(branch.id, "Winner");
  await writeFile(join(branch.path, "keep.txt"), "new unrecorded data\n");
  const applied = await engine.apply(branch.id, tip.id);
  assert.equal(applied.pruned, false);
  assert.match(applied.warning, /unrecorded edits/);
  assert.equal(await readFile(join(repo, "code.js"), "utf8"), "winning edit\n");
  assert.equal(await readFile(join(branch.path, "keep.txt"), "utf8"), "new unrecorded data\n");
});

test("starts unrelated chats and names forks from the first prompt while preserving manual names", async t => {
  const { repo, engine } = await fresh(t);
  const main = await engine.attach(repo);
  const another = await engine.attach(repo, undefined, true);
  assert.notEqual(another.id, main.id);
  assert.notEqual(another.rootTurnId, main.rootTurnId);
  assert.notEqual(engine.store.branch(another.mainBranchId).path, engine.store.branch(main.mainBranchId).path);
  await assert.rejects(engine.attach(repo, another.name, true), /unique chat name/);

  const first = await engine.fork(main.rootTurnId, main.mainBranchId);
  const second = await engine.fork(main.rootTurnId, main.mainBranchId);
  await engine.nameFromPrompt(first.id, "Can you please explain numerical convergence?");
  await engine.nameFromPrompt(second.id, "Explain numerical convergence.");
  assert.equal(engine.store.branch(first.id).name, "explain-numerical-convergence");
  assert.match(engine.store.branch(second.id).name, /^explain-numerical-convergence-[a-f0-9]{4}$/);
  await engine.rename(first.id, "Proof review");
  await engine.nameFromPrompt(first.id, "A later prompt");
  assert.equal(engine.store.branch(first.id).name, "Proof review");
  await assert.rejects(engine.rename(second.id, "Proof review"), /unique branch name/);
});

test("resumes closing a space without changing its source or sibling spaces", async t => {
  const fixture = await fresh(t);
  const { repo, state } = fixture;
  const original = await fixture.engine.attach(repo);
  const space = await fixture.engine.renameSpace(original.id, "Review notes");
  assert.equal((await fixture.engine.attach(repo)).id, space.id);
  assert.equal((await fixture.engine.attach(repo, "Review notes")).id, space.id);
  const sibling = await fixture.engine.attach(repo, "Other task", true);
  await assert.rejects(fixture.engine.renameSpace(space.id, sibling.name), /unique space name/);
  const root = fixture.engine.store.branch(space.mainBranchId);
  const fork = await fixture.engine.fork(space.rootTurnId, root.id);
  await writeFile(join(fork.path, "code.js"), "fork draft\n");
  await fixture.engine.checkpoint(fork.id, "Draft");
  const dependent = await fixture.engine.attach(fork.path, "Dependent");
  await assert.rejects(fixture.engine.deleteBranch(fork.id), /Dependent uses this worktree/);
  await assert.rejects(fixture.engine.deleteSpace(space.id), /Dependent uses this worktree/);
  await fixture.engine.deleteSpace(dependent.id);
  await writeFile(join(repo, "source.txt"), "staged source\n");
  git(repo, "add", "source.txt");
  const source = git(repo, "write-tree");
  const head = git(repo, "rev-parse", "HEAD");
  const ordinary = join(repo, "..", "ordinary");
  git(repo, "worktree", "add", "--detach", ordinary);

  fixture.engine.store.begin({ id: randomUUID(), mode: "close-space", repo: space, workspaceId: space.id });
  await gitOps.removeWorktree(space, root.path);
  await fixture.engine.close();
  fixture.engine = new Engine(state);
  await fixture.engine.recover();

  const snapshot = fixture.engine.snapshot();
  assert.deepEqual(snapshot.workspaces.map(item => item.id), [sibling.id]);
  assert.ok(snapshot.branches.every(branch => branch.workspaceId === sibling.id));
  assert.ok(snapshot.turns.every(turn => turn.workspaceId === sibling.id));
  assert.ok(existsSync(fixture.engine.store.branch(sibling.mainBranchId).path));
  assert.ok(!existsSync(fork.path));
  assert.ok(existsSync(ordinary));
  assert.equal(git(repo, "for-each-ref", "--format=%(refname)", `refs/splay/${space.id}/`), "");
  assert.equal(git(repo, "rev-parse", gitOps.turnRef(sibling.id, sibling.rootTurnId)), fixture.engine.store.turn(sibling.rootTurnId).oid);
  assert.equal(git(repo, "write-tree"), source);
  assert.equal(git(repo, "rev-parse", "HEAD"), head);
  assert.deepEqual(fixture.engine.store.journalEntries(), []);
});

test("prunes empty forks and orphaned checkpoint refs without removing shared history or local work", async t => {
  const { repo, engine } = await fresh(t);
  const task = await engine.attach(repo);
  const create = () => engine.fork(task.rootTurnId, task.mainBranchId);
  const unused = await create();
  const staged = await create();
  await writeFile(join(staged.path, "code.js"), "staged content\n");
  git(staged.path, "add", "code.js");
  await writeFile(join(staged.path, "code.js"), "const value = 'original';\n");
  const ignored = await create();
  await writeFile(join(ignored.path, "ignored.txt"), "keep ignored notes\n");
  const live = await create();
  await engine.startPane(live.id, async () => ({ program: "shell", pane: null }));
  const orphan = await create();
  await writeFile(join(orphan.path, "code.js"), "archived content\n");
  const orphanTip = await engine.checkpoint(orphan.id, "Archive");
  await engine.deleteBranch(orphan.id);
  const parent = await create();
  await writeFile(join(parent.path, "code.js"), "shared content\n");
  const shared = await engine.checkpoint(parent.id, "Shared");
  const surviving = await engine.fork(shared.id, parent.id);
  await engine.rename(surviving.id, "Shared live worktree");
  await engine.deleteBranch(parent.id);
  const orphanRef = gitOps.turnRef(task.id, orphanTip.id);
  const sharedRef = gitOps.turnRef(task.id, shared.id);

  engine.saveView({ workspaceId: task.id, positions: {
    [task.id]: { branchId: surviving.id, turnId: shared.id, depth: shared.depth, forkTurnId: shared.id },
  }, offsets: { ["reply:" + orphanTip.id]: 8, [shared.id]: 3 }, lastChild: {} });
  const preview = await engine.previewPrune(task.id, task.mainBranchId);
  assert.deepEqual(preview.branches.map(branch => branch.id), [unused.id]);
  assert.equal(preview.checkpoints, 1);
  await writeFile(join(unused.path, "new.txt"), "changed after preview\n");
  await assert.rejects(engine.pruneUnused(task.id, task.mainBranchId, preview.token), /changed/);
  assert.equal(git(repo, "rev-parse", orphanRef), orphanTip.oid);
  await rm(join(unused.path, "new.txt"));
  const next = await engine.previewPrune(task.id, task.mainBranchId);
  assert.deepEqual(await engine.pruneUnused(task.id, task.mainBranchId, next.token), { worktrees: 1, checkpoints: 1 });
  assert.equal(engine.store.turn(orphanTip.id), undefined);
  assert.equal(engine.store.branch(orphan.id), undefined);
  assert.equal(git(repo, "rev-parse", sharedRef), shared.oid);
  assert.throws(() => git(repo, "show-ref", "--verify", orphanRef));
  assert.equal(engine.snapshot().view.offsets["reply:" + orphanTip.id], undefined);
  assert.equal(engine.snapshot().view.offsets[shared.id], 3);
  assert.equal(git(staged.path, "show", ":code.js"), "staged content");
  assert.equal(await readFile(join(ignored.path, "ignored.txt"), "utf8"), "keep ignored notes\n");
  assert.equal(existsSync(unused.path), false);
  assert.equal(existsSync(live.path), true);
  assert.equal(existsSync(surviving.path), true);
  engine.endPane(live.id);
});

test("incremental snapshots preserve a reader across background checkpoints and structural changes", async t => {
  const { Navigation } = require("../dist/navigation");
  const { repo, engine } = await fresh(t);
  const space = await engine.attach(repo);
  const main = space.mainBranchId;
  const root = space.rootTurnId;
  const peer = await engine.fork(root, main, "peer");
  const before = engine.snapshot(true);
  const nav = new Navigation(before, space.id);
  const trail = nav.trail();
  nav.scroll(23);

  const first = await engine.checkpoint(peer.id, "First");
  const second = await engine.checkpoint(peer.id, "Second");
  await engine.rename(peer.id, "renamed");
  const changes = engine.snapshotUpdates(before.revision);
  assert.deepEqual(changes.turns.map(turn => turn.id), [first.id, second.id]);
  assert.deepEqual(changes.branches.map(branch => branch.name), ["renamed"]);
  nav.update(changes);
  assert.equal(nav.trail(), trail);
  assert.equal(nav.turn.id, root);
  assert.equal(nav.offset, 23);
  nav.x(1);
  assert.equal(nav.branch.name, "renamed");
  nav.z(1);
  assert.equal(nav.turn.id, first.id);
  assert.deepEqual(nav.trail().map(turn => turn.id), [root, first.id, second.id]);
  assert.equal(engine.snapshotUpdates(changes.revision), null);

  await engine.fork(second.id, peer.id, "nested");
  assert.deepEqual(engine.snapshotUpdates(changes.revision), engine.snapshot(true));
  const revision = engine.snapshot(true).revision;
  for (let i = 0; i < 65; i++) await engine.rename(peer.id, "peer-" + i);
  assert.deepEqual(engine.snapshotUpdates(revision), engine.snapshot(true));
});
