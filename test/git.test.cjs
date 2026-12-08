const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { existsSync } = require("node:fs");
const { mkdir, mkdtemp, readFile, rm, stat, symlink, writeFile } = require("node:fs/promises");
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

  assert.equal(await gitOps.mountId(main.path), await gitOps.mountId(repo));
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
  assert.equal(await gitOps.mountId(left.path), await gitOps.mountId(repo));
  assert.equal(await gitOps.mountId(right.path), await gitOps.mountId(repo));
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
  if (await gitOps.mountId(repo) === await gitOps.mountId(external)) {
    t.skip("fixture needs a second mount");
    return;
  }
  const workspace = await engine.attach(repo);
  const worktree = engine.store.branch(workspace.mainBranchId).path;
  assert.equal(await gitOps.mountId(worktree), await gitOps.mountId(repo));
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
