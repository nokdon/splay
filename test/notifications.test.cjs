const assert = require("node:assert/strict");
const { mkdtemp, mkdir, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { PaneHistory } = require("../dist/pane-history");
const { nativeEvents } = require("../dist/native-turns");
const { Notifications, SoundPlayer } = require("../dist/notifications");

const sounds = join(__dirname, "..", "assets", "sounds");

function nativeTurn(agent, state, time, turnId = "one") {
  const timestamp = new Date(time).toISOString();
  if (agent === "codex") {
    const event = payload => ({ type: "event_msg", timestamp, payload: { ...payload, turn_id: turnId } });
    return [event({ type: "user_message", message: "A question" }), event({ type: "agent_message", message: "A reply" }),
      event({ type: state === "interrupted" ? "turn_aborted" : state === "failed" ? "turn_failed" : "task_complete" })];
  }
  if (agent === "claude") {
    return [{ type: "user", timestamp, uuid: turnId, message: { role: "user", content: "A question" } },
      { type: "assistant", timestamp, uuid: turnId + "-answer", isApiErrorMessage: state === "failed",
        message: { role: "assistant", content: "A reply", stop_reason: state === "interrupted" ? null : "end_turn" } }];
  }
  return [{ type: "USER_INPUT", status: "DONE", step_index: 0, created_at: timestamp, content: "A question" },
    { type: state === "failed" ? "ERROR" : "PLANNER_RESPONSE", step_index: 1, created_at: timestamp,
      status: state === "interrupted" ? "CANCELLED" : "DONE", content: "A reply", tool_calls: [] }];
}

function conversation(agent, recover = false) {
  const notices = [];
  const session = { agent, id: "session-with-native-cwd", cwd: "/worktree" };
  const history = new PaneHistory(agent, () => {}, () => {}, async () => false, undefined, recover, undefined,
    notice => notices.push(notice));
  function feed(rows) {
    history.native(rows.flatMap((row, i) => nativeEvents(agent, row, i, session.cwd))
      .map(event => ({ ...event, session })));
  }
  return { history, notices, feed, session };
}

for (const agent of ["codex", "claude", "agy"]) {
  test(`${agent} emits a completion only for a newly submitted successful native response`, () => {
    for (const state of ["complete", "failed", "interrupted"]) {
      const { history, notices, feed } = conversation(agent);
      history.submit();
      const rows = nativeTurn(agent, state, Date.now());
      feed(rows);
      feed(rows);
      history.close();
      assert.deepEqual(notices.map(notice => notice.kind), state === "complete" ? ["done"] : []);
    }
    const { history, notices, feed } = conversation(agent, true);
    feed(nativeTurn(agent, "complete", Date.now() - 10_000));
    feed(nativeTurn(agent, "complete", Date.now()));
    history.close();
    assert.deepEqual(notices, [], "loading archived replies must stay silent even with current timestamps");
  });
}

test("screen-only turns, tool steps, generic interruptions and a different Claude session stay silent", () => {
  const { history, notices, feed, session } = conversation("claude");
  history.submit();
  history.observe([{ text: "› A screen-only question", wrapped: false }, { text: "• A reply", wrapped: false },
    { text: "› ", wrapped: false }]);
  const [prompt, reply] = nativeTurn("claude", "complete", Date.now());
  history.request("permission", "different-session");
  feed([prompt, { ...reply, message: { ...reply.message, stop_reason: "tool_use" } }]);
  assert.deepEqual(notices, []);
  history.request("permission", session.id);
  assert.deepEqual(notices.map(notice => notice.kind), ["request"]);
  history.close();
  assert.deepEqual(notices.map(notice => notice.kind), ["request"]);
});

async function mockPlayers(t) {
  const dir = await mkdtemp(join(tmpdir(), "splay-notification-test-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const log = join(dir, "played");
  const bin = join(dir, "bin");
  await mkdir(bin);
  const environment = { PATH: bin, SPLAY_SOUND_LOG: log };
  await writeFile(join(bin, "pw-play"), "#!/bin/sh\n" +
    'printf "start %s\\n" "${1##*/}" >> "$SPLAY_SOUND_LOG"\n' +
    '/bin/sleep 0.04\nprintf "end %s\\n" "${1##*/}" >> "$SPLAY_SOUND_LOG"\n', { mode: 0o755 });
  const player = new SoundPlayer(environment, "linux");
  return { dir, player, environment, log: async () => (await readFile(log, "utf8").catch(() => "")).trim().split("\n").filter(Boolean) };
}

test("a daemon plays one background completion and one foreground request and keeps their indicators", async t => {
  const { player, log } = await mockPlayers(t);
  const updates = [];
  const notices = new Notifications(state => updates.push(state), player);
  const done = { agent: "codex", kind: "done", sessionId: "same-session", turnId: "completed-turn" };
  notices.report("focused-branch", { ...done, turnId: "watched-turn" }, true);
  notices.report("other-space", done, false);
  notices.report("other-space", done, false);
  notices.report("other-client", done, false);
  const request = { ...done, kind: "request", turnId: "next-turn", requestId: "approval" };
  notices.report("focused-branch", request, true);
  notices.report("focused-branch", request, true);
  await player.play(join(sounds, "request.mp3"));
  assert.deepEqual(await log(), ["start done.mp3", "end done.mp3", "start request.mp3", "end request.mp3"]);
  assert.deepEqual(notices.list(), [{ branchId: "other-space", kind: "done" }, { branchId: "focused-branch", kind: "request" }]);
  notices.acknowledge("other-space", "done");
  notices.acknowledge("focused-branch", "request");
  assert.deepEqual(notices.list(), []);
  assert.deepEqual(updates.slice(-2), [{ branchId: "other-space", kind: null }, { branchId: "focused-branch", kind: null }]);
});

test("sound preferences share the appearance file and disabled playback keeps completion badges", async t => {
  const { dir, player, environment, log } = await mockPlayers(t);
  const previous = process.env.XDG_CONFIG_HOME;
  process.env.XDG_CONFIG_HOME = dir;
  t.after(() => { if (previous === undefined) delete process.env.XDG_CONFIG_HOME; else process.env.XDG_CONFIG_HOME = previous; });
  const config = join(dir, "splay", "config.json");
  await mkdir(join(dir, "splay"));
  await writeFile(join(dir, "splay", "personal.mp3"), "mock sound");
  await writeFile(config, JSON.stringify({ background: "opaque", notifications: { agents: { agy: { enabled: false },
    claude: { donePath: "personal.mp3" } } } }));
  const notices = new Notifications(() => {}, player);
  await notices.load();
  assert.equal(notices.enabled, true);
  notices.report("muted", { agent: "agy", kind: "done", sessionId: "agy", turnId: "one" });
  await notices.preview("done", "claude");
  assert.deepEqual(await log(), ["start personal.mp3", "end personal.mp3"]);
  assert.equal(await notices.toggle(), false);
  const stored = JSON.parse(await readFile(config, "utf8"));
  assert.equal(stored.background, "opaque");
  assert.equal(stored.notifications.enabled, false);
  assert.equal(stored.notifications.agents.claude.donePath, "personal.mp3");
  const disabled = new Notifications(() => {}, new SoundPlayer({ ...environment, SPLAY_NO_SOUND: "1" }, "linux"));
  disabled.report("test", { agent: "codex", kind: "done", sessionId: "different-session", turnId: "one" });
  assert.deepEqual(disabled.list(), [{ branchId: "test", kind: "done" }]);
  await assert.rejects(disabled.preview("done"), /SPLAY_NO_SOUND/);
  assert.deepEqual(await log(), ["start personal.mp3", "end personal.mp3"]);
});

test("missing audio players return a useful error to a preview", async () => {
  const player = new SoundPlayer({ PATH: "/nonexistent-splay-audio-players" }, "linux");
  await assert.rejects(player.play(join(sounds, "done.mp3")), /No notification audio player found/);
});
