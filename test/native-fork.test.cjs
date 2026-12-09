const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { test } = require("node:test");
const { checkClaudeResume, nativeFork, sessionFile } = require("../dist/agents/native-fork");
const { checkpointContext, quotedContext } = require("../dist/agents/recorded-context");
const { NativeTurnWatch, PaneHistory } = require("../dist/pane-history");

test("the official Claude SDK forks a long native session including its tool history", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "splay-native-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const home = join(root, "claude-home");
  const cwd = join(root, "source");
  const child = join(root, "target");
  const id = randomUUID();
  const path = join(home, "projects", cwd.replace(/[^a-zA-Z0-9-]/g, "-"), id + ".jsonl");
  const bin = join(root, "bin");
  await Promise.all([mkdir(dirname(path), { recursive: true }), mkdir(cwd), mkdir(child), mkdir(bin)]);
  await writeFile(join(bin, "claude"), "#!/bin/sh\nprintf '%s\\n' '2.1.121 (Claude Code)'\n", { mode: 0o700 });
  const broken = join(bin, "broken-claude");
  await writeFile(broken, "#!/bin/sh\nprintf '%s\\n' '2.1.120 (Claude Code)'\n", { mode: 0o700 });
  await assert.rejects(checkClaudeResume(broken, process.env, cwd), /2.1.120 has a resume bug/);
  const rows = [];
  const add = (role, content, stop_reason) => {
    const uuid = randomUUID();
    const message = { role, content };
    if (role === "assistant") Object.assign(message, { id: "msg_" + uuid, stop_reason });
    rows.push({ uuid, parentUuid: rows.at(-1)?.uuid ?? null, type: role, message, cwd, sessionId: id,
      timestamp: new Date().toISOString(), isSidechain: false, userType: "external", version: "2.1.120" });
    return uuid;
  };
  const early = "before-" + randomUUID();
  const late = "after-" + randomUUID();
  const chunk = "large archived answer ".repeat(9000);
  add("user", [{ type: "text", text: early }]);
  add("assistant", [{ type: "tool_use", id: "toolu_test", name: "Read", input: { file_path: "example.txt" } }], "tool_use");
  add("user", [{ type: "tool_result", tool_use_id: "toolu_test", content: "tool evidence" }]);
  const cut = add("assistant", [{ type: "text", text: chunk }], "end_turn");
  add("user", [{ type: "text", text: late }]);
  add("assistant", [{ type: "text", text: "later answer" }], "end_turn");
  const source = rows.map(row => JSON.stringify(row)).join("\n") + "\n";
  await writeFile(path, source, { mode: 0o600 });
  const session = { agent: "claude", id, cwd, home, path };
  const client = { cwd, path: bin, claudeHome: home };
  const [fork, sibling] = await Promise.all([nativeFork({ session, id: cut }, child, client), nativeFork({ session, id: cut }, child, client)]);
  assert.notEqual(fork.id, id);
  assert.notEqual(fork.id, sibling.id);
  assert.equal(fork.cwd, child);
  assert.equal(fork.inherited.source, cut);
  assert.notEqual(fork.inherited.local, cut);
  const copied = await readFile(fork.path, "utf8");
  assert.ok(copied.includes(early) && copied.includes(chunk) && copied.includes("tool evidence"));
  assert.ok(!copied.includes(late));
  assert.equal(await readFile(path, "utf8"), source);
  await assert.rejects(nativeFork({ session, id: randomUUID() }, child, client), /Claude could not fork this message/);
  await assert.rejects(nativeFork({ session, id: "invalid" }, child, client), /invalid native session or turn ID/);
  await assert.rejects(nativeFork({ session: { ...session, agent: "agy" }, id: cut }, child, client), /invalid native session or turn ID/);
  const outside = join(root, "outside.jsonl");
  await writeFile(outside, "fixture");
  const alias = join(dirname(path), randomUUID() + ".jsonl");
  await symlink(outside, alias);
  await assert.rejects(sessionFile({ ...session, path: alias }), /outside its provider/);
  await assert.rejects(sessionFile({ ...session, id: randomUUID() }), /does not match the recorded session ID/);
});

test("context transfer reads complete recorded Q&A through its selected checkpoint", async t => {
  const root = await mkdtemp(join(tmpdir(), "splay-context-"));
  t.after(() => rm(root, { force: true, recursive: true }));
  const base = { id: "root", workspaceId: "space", parentId: null, depth: 0 };
  const long = "Long earlier answer. ".repeat(9000);
  const first = { ...base, id: "first", depth: 1, parentId: base.id, dialogue: { path: join(root, "first.json") } };
  const later = { ...base, id: "later", depth: 2, parentId: first.id, dialogue: { path: join(root, "later.json") } };
  await writeFile(first.dialogue.path, JSON.stringify({ prompt: "EARLY", reply: long }));
  await writeFile(later.dialogue.path, JSON.stringify({ prompt: "LATER", reply: "Future answer" }));
  const byId = new Map([base, first, later].map(turn => [turn.id, turn]));
  const saved = await checkpointContext(first, id => byId.get(id));
  assert.deepEqual(saved, [{ depth: 1, prompt: "EARLY", reply: long }]);
  assert.ok(quotedContext(saved).includes(long));
  assert.doesNotMatch(quotedContext(saved), /LATER/);
  await writeFile(first.dialogue.path, JSON.stringify({ prompt: "EARLY", reply: "Short preview", incomplete: true }));
  await assert.rejects(checkpointContext(later, id => byId.get(id)), /Z1.*reply is incomplete/);
  await rm(first.dialogue.path);
  await assert.rejects(checkpointContext(later, id => byId.get(id)), /Z1.*archive is unavailable/);
  const legacy = { ...first, dialogue: undefined, agent: { prompt: "EARLY", reply: "Preview only", outcome: "completed" } };
  await assert.rejects(checkpointContext(legacy, id => byId.get(id)), /Z1.*full recorded prompt or reply is missing/);
});

test("native cutoff evidence survives a quiet checkpoint and fails closed on a later prompt", async () => {
  const at = Date.now();
  const session = { agent: "codex", id: randomUUID(), cwd: "/worktree" };
  const first = randomUUID(), second = randomUUID();
  const saved = [];
  const history = new PaneHistory("codex", () => {}, turn => saved.push(turn), async () => true);
  history.native([
    { kind: "prompt", key: "early", text: "early", at, turnId: first, session },
    { kind: "reply", text: "early answer" },
    { kind: "end", at, boundaryId: first, session },
  ]);
  assert.equal(saved[0].boundary.id, first);
  assert.equal(await saved[0].verifyBoundary(), true);
  history.native([
    { kind: "prompt", key: "later", text: "later", at, turnId: second, session },
    { kind: "end", text: "duplicate completion", at, turnId: first, boundaryId: first, session },
  ]);
  assert.equal(await saved[0].verifyBoundary(), false);
  assert.equal(saved.length, 1);
  history.native([{ kind: "end", text: "later answer", at, turnId: second, boundaryId: second, session }]);
  assert.equal(saved[1].boundary.id, second);
  assert.equal(saved[1].reply, "later answer");
  history.close();
});

test("Antigravity's rounded timestamp allows its own submission and rejects a second one", t => {
  const at = 1765272000000;
  let now = at + 400;
  t.mock.method(Date, "now", () => now);
  const session = { agent: "agy", id: randomUUID() };
  const saved = [];
  const history = new PaneHistory("agy", () => {}, turn => saved.push(turn), async () => true);
  const respond = (key, second) => history.native([
    { kind: "prompt", key, text: key, at: second, session },
    { kind: "end", text: "answer", at: second, timePrecision: 1000, boundaryId: key, transcriptDigest: "digest", session },
  ]);
  history.submit();
  respond("1", at);
  assert.equal(saved[0].boundary.transcriptDigest, "digest");
  now += 1000;
  history.submit();
  now += 250;
  history.submit();
  respond("3", at + 1000);
  assert.equal(saved[1].codeUnverified, true);
  assert.equal(saved[1].boundary, undefined);
  history.close();
});

test("a superseded prompt does not get the next turn's code state", () => {
  const at = Date.now();
  const saved = [];
  const history = new PaneHistory("codex", () => {}, turn => saved.push(turn), async () => true);
  history.native([
    { kind: "prompt", key: "first", text: "first", at, turnId: randomUUID() },
    { kind: "prompt", key: "second", text: "second", at, turnId: randomUUID() },
  ]);
  assert.equal(saved[0].prompt, "first");
  assert.equal(saved[0].codeUnverified, true);
  history.close();
});

test("an oversized provider record marks its turn incomplete and keeps later turns readable", async t => {
  const home = await mkdtemp(join(tmpdir(), "splay-native-watch-"));
  const watcher = new NativeTurnWatch();
  t.after(async () => { await watcher.close(); await rm(home, { recursive: true, force: true }); });
  const cwd = join(home, "worktree");
  const id = randomUUID(), first = randomUUID(), second = randomUUID();
  const stamp = new Date().toISOString();
  const path = join(home, "sessions", `rollout-${id}.jsonl`);
  const event = payload => ({ type: "event_msg", timestamp: stamp, payload });
  await mkdir(dirname(path));
  await writeFile(path, [
    { type: "session_meta", payload: { id, cwd, source: "cli", timestamp: stamp } },
    event({ type: "user_message", message: "large tool result", turn_id: first }),
    { type: "response_item", payload: { type: "tool_output", body: "x".repeat(4 * 1024 * 1024) } },
    event({ type: "task_complete", last_agent_message: "result", turn_id: first }),
    event({ type: "user_message", message: "follow-up", turn_id: second }),
    event({ type: "task_complete", last_agent_message: "follow-up answer", turn_id: second }),
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const session = { agent: "codex", id, cwd, path, home };
  const saved = [];
  const { promise, resolve } = Promise.withResolvers();
  const history = new PaneHistory("codex", () => {}, turn => { if (saved.push(turn) === 2) resolve(); }, async () => true);
  t.after(() => history.close());
  const timeout = setTimeout(() => resolve(), 4000);
  try {
    watcher.track({ id, program: "codex", cwd, codexHome: home, session, openedAt: history.since }, events => history.native(events));
    await promise;
    assert.equal(saved.length, 2);
    assert.equal(saved[0].codeUnverified, true);
    assert.equal(saved[0].boundary, undefined);
    assert.match(saved[0].reply, /display archive incomplete/);
    assert.equal(saved[1].reply, "follow-up answer");
    assert.equal(saved[1].boundary.id, second);
  } finally { clearTimeout(timeout); }
});
