const assert = require("node:assert/strict");
const { test } = require("node:test");
const { Navigation } = require("../dist/navigation");
const { Store } = require("../dist/store");

test("Y, Z, X and W round trips preserve offsets and requested depth", () => {
  const workspace = id => ({ id, mainBranchId: id + "a", rootTurnId: id + "0", name: id });
  const branch = (workspaceId, id, forkTurnId, tipId, fromBranchId = null) =>
    ({ id, workspaceId, forkTurnId, tipId, fromBranchId, path: "/fixture/" + id });
  const turn = (workspaceId, id, depth, branchId, parentId) =>
    ({ id, workspaceId, depth, branchId, parentId });
  const nav = new Navigation({
    revision: 1, view: null,
    workspaces: [workspace("r"), workspace("s")],
    branches: [branch("r", "ra", "r0", "r2"), branch("r", "rb", "r0", "rb1", "ra"), branch("s", "sa", "s0", "s0")],
    turns: [
      turn("r", "r0", 0, "ra", null), turn("r", "r1", 1, "ra", "r0"),
      turn("r", "r2", 2, "ra", "r1"), turn("r", "rb1", 1, "rb", "r0"),
      turn("s", "s0", 0, "sa", null),
    ],
  }, "r");
  nav.scroll(55);
  nav.z(-1);
  assert.equal(nav.offset, 0);
  nav.scroll(12);
  nav.z(1);
  assert.equal(nav.offset, 55);
  assert.equal(nav.state.lastChild.r1, "r2");
  nav.x(1);
  assert.equal(nav.turn.id, "rb1");
  assert.equal(nav.position.depth, 2);
  nav.scroll(9);
  nav.shiftWorkspace(1);
  assert.equal(nav.turn.id, "s0");
  nav.shiftWorkspace(1);
  assert.equal(nav.turn.id, "rb1");
  assert.equal(nav.offset, 9);
  nav.x(-1);
  assert.equal(nav.turn.id, "r2");
  assert.equal(nav.offset, 55);
  nav.state.positions.r.turnId = "rb1";
  nav.selectWorkspace("r");
  assert.equal(nav.turn.id, "r2");
});

test("a detached client preserves reading positions changed by another client", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const initial = { workspaceId: "r", positions: {}, offsets: { r1: 20, s1: 21 }, lastChild: {} };
  store.saveView(initial);
  store.saveView({ ...initial, workspaceId: "s", offsets: { r1: 20, s1: 70 }, spaceViews: { s: { screen: "history", mode: "diff" } } }, initial);
  store.saveView({ ...initial, offsets: { r1: 81, s1: 21 } }, initial);
  const saved = store.view();
  assert.equal(saved.workspaceId, "s");
  assert.deepEqual(saved.offsets, { r1: 81, s1: 70 });
  assert.deepEqual(saved.spaceViews, { s: { screen: "history", mode: "diff" } });
});
