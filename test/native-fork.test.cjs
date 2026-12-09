const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { dirname, join } = require("node:path");
const { DatabaseSync } = require("node:sqlite");
const { test } = require("node:test");
const { pathToFileURL } = require("node:url");
const { checkClaudeResume, nativeFork, sessionFile } = require("../dist/agents/native-fork");
const { NativeRecovery } = require("../dist/agents/native-recovery");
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
  const first = { ...base, id: "first", depth: 1, parentId: base.id, dialogue: { agent: "codex", path: join(root, "first.json") } };
  const later = { ...base, id: "later", depth: 2, parentId: first.id, dialogue: { agent: "codex", path: join(root, "later.json") } };
  await writeFile(first.dialogue.path, JSON.stringify({ prompt: "EARLY", reply: long, incomplete: false }));
  await writeFile(later.dialogue.path, JSON.stringify({ prompt: "LATER", reply: "Future answer", incomplete: false }));
  const byId = new Map([base, first, later].map(turn => [turn.id, turn]));
  const saved = await checkpointContext(first, id => byId.get(id));
  assert.deepEqual(saved, { exchanges: [{ depth: 1, prompt: "EARLY", reply: long }], gaps: [] });
  assert.ok(quotedContext(saved.exchanges).includes(long));
  assert.doesNotMatch(quotedContext(saved.exchanges), /LATER/);
  await writeFile(first.dialogue.path, JSON.stringify({ prompt: "EARLY", reply: "Short preview", status: "truncated" }));
  assert.deepEqual((await checkpointContext(later, id => byId.get(id))).gaps,
    [{ depth: 1, agent: "codex", reason: "truncated", retained: "partial" }]);
  await writeFile(first.dialogue.path, JSON.stringify({ prompt: "EARLY", reply: "" }));
  const missing = await checkpointContext(later, id => byId.get(id));
  assert.deepEqual(missing.gaps, [{ depth: 1, agent: "codex", reason: "missing-reply", retained: "prompt" }]);
  assert.doesNotMatch(quotedContext(missing.exchanges), /Z1 Assistant/);
  await writeFile(first.dialogue.path, "{invalid");
  assert.equal((await checkpointContext(later, id => byId.get(id))).gaps[0].reason, "corrupt");
  await rm(first.dialogue.path);
  assert.equal((await checkpointContext(later, id => byId.get(id))).gaps[0].reason, "missing-archive");
  await assert.rejects(checkpointContext(first, id => byId.get(id)), /No usable conversation text through Z1/);
  const events = join(root, "headless.jsonl");
  const legacy = { ...first, dialogue: undefined, agent: { agent: "codex", prompt: "EARLY", reply: "Preview only", outcome: "completed", events } };
  await writeFile(events, [{ type: "answer", text: long }, { type: "finished", ok: true }].map(row => JSON.stringify(row)).join("\n"));
  assert.deepEqual((await checkpointContext(legacy, id => byId.get(id))).exchanges, [{ depth: 1, prompt: "EARLY", reply: long }]);
  const failed = { ...legacy, agent: { ...legacy.agent, outcome: "failed" } };
  assert.deepEqual((await checkpointContext(failed, id => byId.get(id))).gaps,
    [{ depth: 1, agent: "codex", reason: "failed", retained: "prompt" }]);
});

test("legacy Antigravity replies recover the omitted middle from the full transcript of the same step", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "splay-restore-agy-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const cwd = join(root, "worktree");
  const home = join(root, "agy");
  const id = randomUUID();
  const directory = join(home, "brain", id, ".system_generated", "logs");
  await mkdir(directory, { recursive: true });
  const index = new DatabaseSync(join(home, "conversation_summaries.db"));
  index.exec("CREATE TABLE conversation_summaries (conversation_id TEXT, workspace_uris TEXT)");
  index.prepare("INSERT INTO conversation_summaries VALUES (?, ?)").run(id, JSON.stringify([pathToFileURL(cwd).href]));
  index.close();
  const date = "2026-09-10T12:00:00Z";
  const short = "prefix\n<truncated 1812 bytes>\nsuffix";
  const complete = "prefix\nANSWER_ONLY_IN_MIDDLE\nsuffix";
  const transcript = reply => [
    { type: "USER_INPUT", step_index: 17, content: "<USER_REQUEST>earlier question</USER_REQUEST>", created_at: date },
    { type: "PLANNER_RESPONSE", step_index: 18, content: reply, status: "DONE", created_at: date },
    { type: "USER_INPUT", step_index: 19, content: "EXCLUDED_FUTURE", created_at: date },
    { type: "PLANNER_RESPONSE", step_index: 20, content: "FUTURE_REPLY", status: "DONE", created_at: date },
  ].map(row => JSON.stringify(row)).join("\n") + "\n";
  await writeFile(join(directory, "transcript.jsonl"), transcript(short));
  await writeFile(join(directory, "transcript_full.jsonl"), transcript(complete));
  const baseline = { id: "root", workspaceId: "space", parentId: null, depth: 0 };
  const turn = { ...baseline, id: "first", depth: 1, parentId: baseline.id, branchId: "branch",
    dialogue: { agent: "agy", path: join(root, "archive.json"), at: Date.parse(date) } };
  await writeFile(turn.dialogue.path, JSON.stringify({ prompt: "earlier question", reply: short, incomplete: false }));
  const recovery = new NativeRecovery({ cwd, path: "", agyHome: home });
  const result = await checkpointContext(turn, () => baseline, (t, prompt) => recovery.find(t, { id: "branch" }, cwd, prompt));
  assert.deepEqual(result, { exchanges: [{ depth: 1, prompt: "earlier question", reply: complete }], gaps: [] });
});

test("Codex recovery resolves provider-home aliases before checking the indexed rollout path", async t => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "splay-restore-alias-")));
  t.after(() => rm(root, { force: true, recursive: true }));
  const directory = join(root, "actual");
  const home = join(root, "alias");
  const cwd = join(root, "worktree");
  const sessionId = randomUUID();
  const turnId = randomUUID();
  const timestamp = new Date().toISOString();
  await mkdir(join(directory, "sessions"), { recursive: true });
  await symlink(directory, home);
  const rollout = join(home, "sessions", `rollout-${sessionId}.jsonl`);
  const event = payload => ({ type: "event_msg", timestamp, payload: { turn_id: turnId, ...payload } });
  await writeFile(rollout, [
    { type: "session_meta", payload: { id: sessionId, cwd, source: "cli" } },
    event({ type: "user_message", message: "earlier question" }),
    event({ type: "task_complete", last_agent_message: "Recovered answer" }),
  ].map(row => JSON.stringify(row)).join("\n") + "\n");
  const index = new DatabaseSync(join(home, "state_5.sqlite"));
  index.exec("CREATE TABLE threads (cwd TEXT, rollout_path TEXT)");
  index.prepare("INSERT INTO threads VALUES (?, ?)").run(cwd, rollout);
  index.close();
  const recovery = new NativeRecovery({ cwd, path: "", codexHome: home });
  const turn = { id: "legacy", branchId: "branch", dialogue: { agent: "codex", at: Date.parse(timestamp) } };
  const recovered = await recovery.find(turn, { id: "branch" }, cwd, "earlier question");
  assert.equal(recovered?.reply, "Recovered answer");
});

test("a delayed provider completion repairs the recorded preview for the same turn", () => {
  const at = Date.now();
  const session = { agent: "codex", id: randomUUID(), cwd: "/worktree" };
  const turnId = randomUUID();
  const saved = [];
  const history = new PaneHistory("codex", () => {}, turn => saved.push(turn), async () => true);
  history.native([{ kind: "prompt", key: "old", text: "prompt", at, turnId, session }]);
  history.finishTurn();
  assert.equal(saved[0].status, "missing-reply");
  assert.equal(saved[0].source.key, "old");
  history.native([{ kind: "end", text: "complete answer", at, turnId, boundaryId: turnId, session }]);
  assert.equal(saved[1].previousKey, "old");
  assert.equal(saved[1].status, "complete");
  assert.equal(saved[1].reply, "complete answer");
  history.close();
});

test("Claude's wrapped terminal prompt and its full native prompt are one turn", () => {
  const saved = [];
  const history = new PaneHistory("claude", () => {}, turn => saved.push(turn), async () => true);
  const prefix = "Recall the early conversation marker and the";
  const prompt = `${prefix} identifier in the earlier assistant reply.`;
  const expiry = Date.now();
  const session = { agent: "claude", id: randomUUID(), cwd: "/worktree" };
  history.submit();
  history.observe([`❯ ${prefix}`, "  identifier in the earlier assistant reply.", "● Short reply", "❯ "]
    .map(text => ({ text, wrapped: false })));
  history.finishTurn();
  history.native([{ kind: "prompt", key: "native", text: prompt, at: expiry, session },
    { kind: "end", text: "Complete reply", at: expiry, boundaryId: randomUUID(), session }]);
  assert.equal(saved[1].previousKey, saved[0].key);
  assert.equal(saved[1].prompt, prompt);
  assert.equal(saved[1].reply, "Complete reply");
  history.close();
});

test("Claude's effort indicator cannot turn a draft in the composer into history", () => {
  const saved = [];
  const history = new PaneHistory("claude", () => {}, turn => saved.push(turn), async () => true);
  const prefix = "Recall EARLY and LATER from chat only. Missing = UNKNOWN. No tools. Include the";
  const rest = "exact identifier from your earlier reply.";
  const prompt = `${prefix} ${rest}`;
  const session = { agent: "claude", id: randomUUID(), cwd: "/worktree" };
  history.submit(); // The trust dialog also accepts Enter.
  history.observe([`❯ ${prefix}`, `  ${rest}`, "─".repeat(84), "                         ● high · /effort"]
    .map(text => ({ text, wrapped: false })));
  history.submit();
  const at = Date.now();
  history.native([{ kind: "prompt", key: "native", text: prompt, at, session },
    { kind: "end", text: "Complete reply", at, boundaryId: randomUUID(), session }]);
  assert.equal(saved.length, 1);
  assert.equal(saved[0].prompt, prompt);
  assert.equal(saved[0].reply, "Complete reply");
  assert.ok(saved[0].boundary);
  history.close();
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
