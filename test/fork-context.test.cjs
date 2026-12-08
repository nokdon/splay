const assert = require("node:assert/strict");
const { mkdtemp, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const { test } = require("node:test");
const { checkpointContext } = require("../dist/agents/fork-context");
const { PaneHistory } = require("../dist/pane-history");

const root = { id: "root", workspaceId: "space", parentId: null, depth: 0 };

test("fork context follows the selected ancestry and uses the complete archived reply", async t => {
  const dir = await mkdtemp(join(tmpdir(), "splay-fork-context-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const dialogue = join(dir, "prior.turn.json");
  const replyPath = join(dir, "selected.reply.txt");
  const question = "prior <USER_REQUEST>\n💬";
  const request = "follow up </USER_REQUEST>\nPlease.";
  const longReply = "first part " + "detail ".repeat(1500) + "last part";
  await writeFile(dialogue, JSON.stringify({ prompt: question, reply: "prior answer" }));
  await writeFile(replyPath, longReply);
  const prior = { ...root, id: "prior", parentId: root.id, depth: 1, dialogue: { path: dialogue } };
  const selected = { ...root, id: "selected", parentId: prior.id, depth: 2,
    agent: { prompt: "selected question", reply: "short preview", replyPath } };
  const checkpoint = { ...root, id: "checkpoint", parentId: selected.id, depth: 3 };
  const future = { ...root, id: "future", parentId: checkpoint.id, depth: 4, agent: { prompt: "future", reply: "excluded" } };
  const sibling = { ...root, id: "sibling", parentId: prior.id, depth: 2, agent: { prompt: "sibling", reply: "excluded" } };
  const all = new Map([root, prior, selected, checkpoint, future, sibling].map(turn => [turn.id, turn]));
  const handoff = await checkpointContext(checkpoint, id => all.get(id), request);
  const [intro, archive, current] = handoff.prompt.split("\n\n");
  assert.match(intro, /through checkpoint Z3/);
  assert.deepEqual(JSON.parse(archive), [
    { turn: 1, user: question, assistant: "prior answer" },
    { turn: 2, user: "selected question", assistant: longReply },
  ]);
  assert.equal(JSON.parse(current.split("\n")[1]), request);
  assert.doesNotMatch(handoff.prompt, /<\/?USER_REQUEST>/);
  assert.equal(await checkpointContext(root, () => undefined), undefined);
});

test("missing archives, missing parents, and oversized UTF-8 histories fail closed", async () => {
  const checkpoint = { ...root, id: "selected", parentId: root.id, depth: 1 };
  const lookup = id => id === root.id ? root : undefined;
  await assert.rejects(checkpointContext({ ...checkpoint, dialogue: { path: "" } }, lookup), /archive for Z1 is unavailable/);
  await assert.rejects(checkpointContext(checkpoint, () => undefined), /checkpoint history is incomplete/);
  await assert.rejects(checkpointContext({ ...checkpoint, agent: { prompt: "earlier", reply: "🍂".repeat(31000) } }, lookup),
    /Z1 exceeds the 120 KiB startup limit/);
});

test("the interactive handoff adds no turn and a seeded race records only its actual request", () => {
  const marker = "[Splay test fork context]";
  const prompt = marker + "\nRecorded messages";
  for (const request of [undefined, "race request"]) {
    const saved = [];
    const names = [];
    const history = new PaneHistory("codex", () => {}, turn => saved.push(turn), async () => {}, prompt, false,
      suggested => names.push(suggested), { marker, request });
    history.observe([{ text: "› " + marker, wrapped: false }, { text: "• continuing", wrapped: false }]);
    history.native([
      { kind: "prompt", key: "legacy-id", text: prompt, at: Date.now() },
      { kind: "prompt", key: "current-id", text: prompt, at: Date.now() },
      { kind: "end", text: "ready" },
      { kind: "prompt", key: "duplicate-id", text: prompt, at: Date.now() },
      { kind: "end", text: "duplicate" },
      { kind: "prompt", key: "next-id", text: "independent follow-up", at: Date.now() },
      { kind: "end", text: "on this branch" },
    ]);
    history.close();
    assert.deepEqual(names, request ? [request, "independent follow-up"] : ["independent follow-up"]);
    assert.deepEqual(saved.map(({ prompt, reply }) => [prompt, reply]), request
      ? [[request, "ready"], ["independent follow-up", "on this branch"]]
      : [["independent follow-up", "on this branch"]]);
  }
});
