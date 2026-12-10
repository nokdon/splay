#!/usr/bin/env python3
"""Record a route-planning investigation in a disposable Splay PTY."""
import argparse
import base64
from dataclasses import dataclass
import hashlib
from io import BytesIO
import json
import os
from pathlib import Path
import re
import runpy
import shutil
import subprocess
import tempfile
from textwrap import dedent
import time

from PIL import Image, ImageDraw

from demo import DOCS, ROOT, THEMES, cell_style, exchange
from route_edit import COLS, FPS, ROWS, export, half_colors, raster

pty = runpy.run_path(str(ROOT / "test/pty.py"))
SIDEBAR = pty["SIDEBAR"]
FIXTURE = DOCS / "hn-routes"
GRID, CASES = FIXTURE / "grid.py", FIXTURE / "cases.py"
APP, TESTS = "Route planner", "Map tests"
DIJKSTRA, ASTAR = "Dijkstra", "A*"
CONTRACT = "Freeze the queue priority interface."
BASELINE = "Use Dijkstra as the baseline."
CANDIDATE = "Use A* for a single destination."
PROFILE = "Profile the warehouse route."
EDGE = "Box in the goal and test it."
MAP_COUNT = re.compile(r"\b([\d,]+) maps checked\b")
UP, DOWN = b"\x1b[A", b"\x1b[B"
PREV, NEXT, LEFT, RIGHT = (pty[key] for key in ("ALT_UP", "ALT_DOWN", "ALT_LEFT", "ALT_RIGHT"))
RETURN_LINE = "return cost + dx + dy"
POLICIES = {
    DIJKSTRA: "def priority(cost, cell, goal):\n    return cost\n",
    ASTAR: dedent("""\
        def priority(cost, cell, goal):
            dy = abs(cell[0] - goal[0])
            dx = abs(cell[1] - goal[1])
            return cost + dx + dy
    """),
}
BOXED_GOAL = dedent("""\
    from search import shortest_path
    from warehouse import profile

    sample = profile()
    board = [list(row) for row in sample["board"]]
    start, goal = (tuple(sample["path"][i]) for i in (0, -1))
    r, c = goal
    for row, col in ((r - 1, c), (r + 1, c), (r, c - 1), (r, c + 1)):
        board[row][col] = "#"
    assert shortest_path(board, start, goal) == []
""")
COMMON = dict([
    exchange("Lock down the unit-cost grid.", "Four unit-cost moves.", """
        A cell is a row and column. Move one cell per step.
        Shelves are blocked. A missing route is an empty list.
    """),
    exchange("Add the route regressions.", "Five cases cover the route contract.", """
        The suite checks legal moves, walls and optimal lengths.
        It covers detours, ties, isolation, a corridor and a zero-step route.
    """, "cases.py", CASES.read_text()),
    exchange("Measure cells visited by the search.", "Instrumented the shared search loop.", """
        Count each cell settled on pop, including the goal.
        Stale queue entries do not count.
        Keep the route itself as a list of cells.
    """, "search.py", (FIXTURE / "search.py").read_text()),
    exchange(CONTRACT, "Both policies will use this queue interface.", """
        Both implementations can share the same search loop.
        The priority function sees cost, cell and destination.
        Start by ordering the queue by cost alone.
    """, "priority.py", POLICIES[DIJKSTRA]),
])


def map_image(result):
    board = result["board"]
    path = {tuple(p) for p in result["path"]}
    visited = {tuple(p) for p in result["visited"]}
    im = Image.new("RGB", (len(board[0]), len(board)))
    draw = ImageDraw.Draw(im)
    colors = {
        "wall": ("#3a4850", "#414e55"),
        "path": ("#ffc776", "#ffc776"),
        "visited": ("#266c72", "#2a767b"),
        "floor": ("#172328", "#1a282d"),
    }
    for r, line in enumerate(board):
        for c, tile in enumerate(line):
            kind = "wall" if tile == "#" else "floor"
            draw.point((c, r), fill=colors[kind][(r + c) % 2])
    for kind, points in (("visited", visited), ("path", path)):
        for r, c in points:
            draw.point((c, r), fill=colors[kind][(r + c) % 2])
    return im


def profile_reply(result, image):
    data = BytesIO()
    image.save(data, format="PNG")
    png = base64.b64encode(data.getvalue()).decode()
    summary = f"{len(result['path']) - 1} moves  ·  {len(result['visited'])} cells visited"
    return dict(live=summary, reply=f"**{summary}**\n\n![](data:image/png;base64,{png})\n\nAmber path  ·  Teal visited")


def conversations(profiles):
    dijkstra = dict([exchange(BASELINE, "The queue ranks by cost so far.", """
        **Dijkstra** visits the nearest reachable cell first.
        Each queue entry is ordered by the number of moves.
        Stop once the destination comes off the queue.
    """)])
    astar = dict([exchange(CANDIDATE, "The queue uses cost plus Manhattan distance.", """
        **Change the queue, keep the solver**
        Rank by cost so far plus Manhattan distance to the goal.
        The search still stops when the goal comes off the queue.

        **Correctness**
        On this four-way grid, each step costs one.
        Shelves can make the path longer, never shorter.

        **Regression checks**
        Detours and ties still give a shortest route.
        An isolated goal gives an empty path.
        Starting at the goal takes zero moves.

        The change is in `priority.py`.
    """, "priority.py", POLICIES[ASTAR])])
    for name, script in ((DIJKSTRA, dijkstra), (ASTAR, astar)):
        script[PROFILE] = profile_reply(profiles[name], map_image(profiles[name]))
        script[EDGE] = dict(live="Boxed goal regression.", reply="Boxed in the destination on the warehouse map "
                            "and added a regression for the empty route.", file="test_boxed.py", contents=BOXED_GOAL)
    return COMMON | dijkstra, astar


def configure(folder):
    home, bins = folder / "home", folder / "bin"
    home.mkdir()
    bins.mkdir()
    (home / ".bashrc").write_text("PS1='maps $ '\nunset PROMPT_COMMAND\n")
    fixture = ROOT / "test/interactive-cli.cjs"
    shutil.copyfile(fixture, bins / "interactive-cli.cjs")
    shutil.copyfile(fixture, bins / "codex")
    shutil.copyfile(FIXTURE / "claude.cjs", bins / "claude")
    for program in ("codex", "claude"):
        (bins / program).chmod(0o755)
    return dict(PATH=f"{bins}:{Path(shutil.which('node')).parent}:{os.defpath}", HOME=str(home), TERM="xterm-256color",
                LANG="en_US.UTF-8", SHELL="/bin/bash", SPLAY_STATE_DIR=str(folder / "state"), SPLAY_NO_SOUND="1",
                SPLAY_SOCKET=str(folder / "s.sock"), XDG_CONFIG_HOME=str(home / ".config"),
                CODEX_HOME=str(home / ".codex"), CLAUDE_CONFIG_DIR=str(home / ".claude"),
                SPLAY_DEMO_SCENARIO=str(folder / "conversation.json"), SPLAY_ROUTE_LAB=str(folder),
                GIT_CONFIG_GLOBAL=os.devnull, GIT_CONFIG_NOSYSTEM="1", NODE_NO_WARNINGS="1")


@dataclass
class Screen:
    cells: list
    styles: list
    cols: int
    rows: int

    @classmethod
    def read(cls, client):
        screen = client.screen
        assert not screen.inside_frame
        return cls([row[:] for row in screen.cells], [row[:] for row in screen.styles], screen.cols, screen.rows)

    def text(self):
        return "\n".join("".join(row).rstrip() for row in self.cells)


def sha(data):
    return hashlib.sha256(data).hexdigest()


def reply_hash(shot):
    # Native tab and sidebar activity can change independently of the reply.
    rows = [r[SIDEBAR:] for r in shot.cells[1:-1]]
    styles = [r[SIDEBAR:] for r in shot.styles[1:-1]]
    return sha(json.dumps([rows, styles], ensure_ascii=False).encode())


def active(shot, project, branch):
    tab = "".join(shot.cells[0][SIDEBAR:]).find(branch)
    if tab < 0 or not cell_style(shot.styles[0][SIDEBAR + tab], "dark")[4]:
        return False
    return any("".join(row[:SIDEBAR]).startswith("┃ ● " + project) for row in shot.cells)


def pump(client, until):
    while (remaining := until - time.monotonic()) > 0:
        client.next_output(remaining)
    if client.screen.inside_frame:
        client.wait(lambda _: not client.screen.inside_frame)


class Lab:
    def __init__(self, folder, env):
        self.folder = folder
        self.env = env
        self.repo = self.repository("planner", GRID, FIXTURE / "warehouse.py")
        self.maps = self.repository("map-fixtures", FIXTURE / "check_maps.py")
        self.client = self.attach(self.repo, APP, "codex")
        self.setup = []
        self.places = {}
        self.signatures = {}

    def git(self, root, *args):
        return pty["command"](self.env, "git", "-C", str(root), *args)

    def repository(self, name, *files):
        root = self.folder / name
        root.mkdir()
        self.git(root, "init", "-q")
        self.git(root, "config", "user.name", "Fixture")
        self.git(root, "config", "user.email", "fixture@localhost")
        for file in files:
            shutil.copyfile(file, root / file.name)
        self.git(root, "add", ".")
        self.git(root, "commit", "-qm", "Start " + name)
        return root

    def attach(self, root, project, program):
        return pty["terminal"](self.env, root, "--task", project, "--agent", program, cols=COLS, rows=ROWS,
                               track_colors=True, colors=THEMES["dark"][:2])

    def rpc(self, method, **params):
        return pty["rpc"](self.env, method, params)

    def snapshot(self):
        return self.rpc("snapshot", metadata=True)

    def find(self, table, **fields):
        return next(v for v in self.snapshot()[table] if all(v.get(k) == val for k, val in fields.items()))

    def press(self, keys, check):
        self.client.press(keys, pty["has"](check) if isinstance(check, str) else check)
        self.setup.append(dict(input=keys.decode(), synchronizedFrame=self.client.screen.completed_frames))

    def submit(self, branch, prompt, scene):
        self.press(prompt.encode() + b"\r", scene["live"])

        def completed():
            turn = pty["task_tip"](self.env, self.repo, APP, branch["id"])
            return turn if turn["label"] == prompt and turn.get("native") else None
        turn = pty["until"](completed, timeout=12)
        assert not turn.get("codeUnverified")
        dialogue = json.loads(Path(turn["dialogue"]["path"]).read_text())
        assert dialogue["prompt"].strip() == prompt and dialogue["reply"].strip() == scene["reply"]
        if "file" in scene:
            assert self.git(self.repo, "show", turn["oid"] + ":" + scene["file"]) == scene["contents"]
        return turn

    def profile(self, root):
        return json.loads(pty["command"](self.env, "python3", "-B", str(root / "warehouse.py")))

    def test_solver(self, root):
        result = subprocess.run(["python3", "-B", "cases.py"], cwd=root, env=self.env, stdout=subprocess.PIPE,
                                stderr=subprocess.STDOUT, text=True, timeout=10, check=True)
        assert "Ran 5 tests" in result.stdout, result.stdout

    def history(self, keys, turn, extra=""):
        self.press(keys, lambda s: heading(turn) in s and extra in s)

    def position(self, branch, turn, offset=0):
        def saved():
            view = self.snapshot()["view"] or {}
            w = branch["workspaceId"]
            place = view.get("positions", {}).get(w, {})
            return (view.get("workspaceId") == w and place.get("branchId") == branch["id"]
                    and place.get("turnId") == turn["id"] and view.get("spaceViews", {}).get(w, {}).get("screen") == "history"
                    and view.get("offsets", {}).get("reply:" + turn["id"], 0) == offset)
        try:
            pty["until"](saved)
        except AssertionError as error:
            view = self.snapshot()["view"]
            raise AssertionError((branch["name"], turn["depth"], turn["id"], offset, view,
                                  self.client.screen.text())) from error

    def remember(self, label, branch, turn, offset=0):
        self.position(branch, turn, offset)
        frame = Screen.read(self.client)
        assert active(frame, APP, branch["name"]), frame.text()
        signature = reply_hash(frame)
        assert signature not in self.signatures
        self.signatures[signature] = label
        self.places[label] = dict(branch=branch["name"], branchId=branch["id"], workspaceId=branch["workspaceId"],
                                  turn=turn["depth"], turnId=turn["id"], prompt=turn["label"], offset=offset,
                                  viewportSha256=signature)
        return frame

    def scroll(self, key):
        previous = reply_hash(Screen.read(self.client))
        self.press(key, lambda _: not self.client.screen.inside_frame and reply_hash(Screen.read(self.client)) != previous)

    def start_regressions(self, roots):
        (self.folder / "solvers.json").write_text(json.dumps(list(map(str, roots))))
        companion = self.attach(self.maps, TESTS, "shell")
        try:
            companion.wait(pty["has"]("maps $"))
            project = self.find("workspaces", root=str(self.maps))
            self.rpc("rename", branchId=project["mainBranchId"], name="Regression")
            run = b'echo $$ > "$SPLAY_ROUTE_LAB/check.pid" && exec python3 -B check_maps.py "$SPLAY_ROUTE_LAB/solvers.json"\r'
            companion.press(run, lambda s: MAP_COUNT.search(s) and "0 mismatches" in s)
            pid = int((self.folder / "check.pid").read_text())
            companion.recover()
            return self.find("branches", id=project["mainBranchId"]), pid
        finally:
            companion.close()

    def close(self):
        self.client.close()
        if Path(self.env["SPLAY_SOCKET"]).exists():
            self.rpc("shutdown")
            pty["until"](lambda: not Path(self.env["SPLAY_SOCKET"]).exists())


def heading(turn):
    return f"[Z{turn['depth']}: {turn['label']}]"


def observed_map(frame, image):
    """Compare the RGB half blocks sent by Splay to the computed footprint."""
    data = []
    for chars, styles in zip(frame.cells, frame.styles):
        start = "".join(chars).find("▀" * image.width)
        if start >= 0:
            layers = zip(*(half_colors(s) for s in styles[start:start + image.width]))
            for pixels in layers:
                data.extend(pixels)
    assert data == list(image.getdata()), frame.text()


def record(folder, takes):
    # Generate the scripted reports from the real solvers, then reproduce both
    # measurements inside the worktrees created by Splay.
    scenario = folder / "conversation.json"
    env = configure(folder)
    preflight = folder / "preflight"
    preflight.mkdir()
    for file in (GRID, CASES, FIXTURE / "search.py", FIXTURE / "warehouse.py"):
        shutil.copyfile(file, preflight / file.name)
    profiles = {}
    for name, policy in POLICIES.items():
        (preflight / "priority.py").write_text(policy)
        profiles[name] = json.loads(pty["command"](env, "python3", "-B", str(preflight / "warehouse.py")))
    d, a = profiles[DIJKSTRA], profiles[ASTAR]
    assert d["board"] == a["board"] and d["path"] == a["path"] and len(d["path"]) == 52
    assert len(a["visited"]) * 5 < len(d["visited"])
    source, alternative = conversations(profiles)
    scenario.write_text(json.dumps(source))
    lab = Lab(folder, env)
    try:
        lab.client.wait(pty["has"]("Codex demo fixture"))
        start = lab.find("workspaces", root=str(lab.repo))
        lab.rpc("rename", branchId=start["mainBranchId"], name=DIJKSTRA)
        baseline = lab.find("branches", id=start["mainBranchId"])
        base_root = Path(baseline["path"])
        shared_turns = [lab.submit(baseline, p, source[p]) for p in COMMON]
        shared = shared_turns[-1]
        old_policy = lab.submit(baseline, BASELINE, source[BASELINE])
        assert lab.profile(base_root) == profiles[DIJKSTRA]
        lab.test_solver(base_root)
        old_report = lab.submit(baseline, PROFILE, source[PROFILE])
        old_tip = lab.submit(baseline, EDGE, source[EDGE])
        old_session = old_tip["native"]["session"]
        archive = Path(old_session["path"]).read_bytes()
        for turn in (old_tip, old_report, old_policy, shared):
            lab.history(PREV, turn)
        scenario.write_text(json.dumps(alternative))
        lab.press(b"b", "Claude Code with context")
        lab.press(pty["click"](lab.client, "Name the worktree"), "Worktree name")
        lab.press(ASTAR.encode() + b"\r", "Start a fork at")
        receipt = folder / "received-context"
        lab.press(pty["click"](lab.client, "Claude Code with context"), lambda s: "Ready" in s and receipt.is_file())
        candidate = lab.find("branches", name=ASTAR)
        alt_root = Path(candidate["path"])
        assert alt_root != base_root and candidate["fromBranchId"] == baseline["id"]
        assert candidate["forkTurnId"] == shared["id"] == candidate["tipId"]
        assert lab.git(alt_root, "rev-parse", "HEAD").strip() == shared["oid"] != old_tip["oid"]
        assert (alt_root / "priority.py").read_text() == COMMON[CONTRACT]["contents"]
        assert (base_root / "test_boxed.py").is_file() and not (alt_root / "test_boxed.py").exists()
        context = Path(candidate["contextFile"]).read_text()
        assert receipt.read_text() == context
        quoted = "\n\n".join(f"### Z{t['depth']} {side}\n" + "\n".join("> " + line for line in message.split("\n"))
                             for t in shared_turns for side, message in
                             (("User", t["label"]), ("Assistant", source[t["label"]]["reply"])))
        assert context[context.index("### Z"):] == quoted and PROFILE not in context
        new_policy = lab.submit(candidate, CANDIDATE, alternative[CANDIDATE])
        assert new_policy["parentId"] == old_policy["parentId"] == shared["id"]
        assert lab.profile(alt_root) == profiles[ASTAR]
        lab.test_solver(alt_root)
        new_report = lab.submit(candidate, PROFILE, alternative[PROFILE])
        new_tip = lab.submit(candidate, EDGE, alternative[EDGE])
        assert new_report["depth"] == old_report["depth"]
        assert new_report["label"] == old_report["label"] == PROFILE
        session = new_tip["native"]["session"]
        assert session["agent"] == "claude" and session["id"] != old_session["id"]
        for root in (base_root, alt_root):
            pty["command"](lab.env, "python3", "-B", str(root / "test_boxed.py"))
        map_branch, pid = lab.start_regressions((base_root, alt_root))
        lab.press(b"\x1b2", "Shortest-path regression suite")
        # Let the filming client save that it switched projects before it returns.
        pump(lab.client, time.monotonic() + 0.3)
        lab.press(b"\x1b1", alternative[EDGE]["live"])
        lab.history(PREV, new_tip)
        lab.history(PREV, new_report, alternative[PROFILE]["live"])
        observed_map(lab.remember("astar", candidate, new_report), map_image(profiles[ASTAR]))
        lab.history(LEFT, old_report, source[PROFILE]["live"])
        observed_map(lab.remember("dijkstra", baseline, old_report), map_image(profiles[DIJKSTRA]))
        lab.history(RIGHT, new_report, alternative[PROFILE]["live"])
        lab.history(PREV, new_policy, "Correctness")
        lab.remember("policy", candidate, new_policy)
        assert RETURN_LINE not in lab.client.screen.text()
        offset = 0
        while RETURN_LINE not in lab.client.screen.text():
            assert offset < 22, lab.client.screen.text()
            lab.scroll(DOWN)
            offset += 1
            lab.remember(f"patch-{offset}", candidate, new_policy, offset)
        patch = f"patch-{offset}"
        assert "Changes in this turn" in lab.client.screen.text()
        assert "diff --git a/priority.py b/priority.py" in lab.client.screen.text()
        lab.press(b"\x1b2", "Shortest-path regression suite")
        lab.press(b"\x1b1", RETURN_LINE)
        lab.position(candidate, new_policy, offset)
        assert lab.signatures[reply_hash(Screen.read(lab.client))] == patch
        for _ in range(offset):
            lab.scroll(UP)
        lab.position(candidate, new_policy)
        assert lab.signatures[reply_hash(Screen.read(lab.client))] == "policy"
        lab.history(NEXT, new_report, alternative[PROFILE]["live"])
        lab.history(LEFT, old_report, source[PROFILE]["live"])
        print(f"Rehearsed the route with scroll offset {offset}, recording now.", flush=True)

        shots, evidence = film(lab, offset, map_branch)
        os.kill(pid, 0)
        assert Path(old_session["path"]).read_bytes() == archive
        assert (base_root / "priority.py").read_text() == POLICIES[DIJKSTRA]
        assert (alt_root / "priority.py").read_text() == POLICIES[ASTAR]
        evidence.update(
            buildId=(pty["SPLAY"].parent / "build-id").read_text().strip(),
            profiles={name: dict(steps=len(result["path"]) - 1, visited=len(result["visited"]),
                                 mapSha256=sha(map_image(result).tobytes()))
                      for name, result in profiles.items()},
            sameRouteSha256=sha(json.dumps(d["path"]).encode()), policyTestsPerBranch=6,
            sharedCheckpoint=shared["oid"], contextSha256=sha(context.encode()),
            sessionIds=[old_session["id"], session["id"]],
            setupInputs=lab.setup, patch=patch, places=lab.places,
            checkpoints={name: dict(id=t["id"], tree=lab.git(lab.repo, "rev-parse", t["oid"] + "^{tree}").strip())
                         for name, t in (("fork", shared), ("dijkstra", old_report), ("astar", new_report))},
        )
        lab.client.recover()
    finally:
        lab.close()
    save_take(takes, shots, evidence)


def film(lab, offset, map_branch):
    schedule = {31: (RIGHT, "astar"), 103: (PREV, "policy")}
    for i in range(offset):
        schedule[153 + i * 2] = (DOWN, f"patch-{i + 1}")
    away = 153 + (offset - 1) * 2 + 47
    schedule.update({away: (b"\x1b2", "maps"), away + 62: (b"\x1b1", f"patch-{offset}"),
                     away + 123: (NEXT, "astar"), away + 150: (LEFT, "dijkstra")})
    count = away + 180
    count += count % 2
    shots, route, inputs, checks = [], [], [], []
    late = 0.0
    start = time.monotonic()
    for frame in range(count):
        if frame in schedule:
            key, destination = schedule[frame]
            os.write(lab.client.master, key)
            inputs.append(dict(frame=frame, input=key.decode(), destination=destination))
        due = start + (frame + 1) / FPS
        pump(lab.client, due)
        late = max(late, time.monotonic() - due)
        shot = Screen.read(lab.client)
        text = shot.text()
        counter = MAP_COUNT.search(text)
        if counter:
            where = "maps"
            assert active(shot, TESTS, map_branch["name"]) and "0 mismatches" in text, text
            checks.append(int(counter[1].replace(",", "")))
        else:
            where = lab.signatures.get(reply_hash(shot))
            assert where and active(shot, APP, lab.places[where]["branch"]), (frame, text)
            assert all(name in "".join(shot.cells[0][SIDEBAR:]) for name in POLICIES), text
        assert not any(token in text for token in ("/tmp/", "/home/", "/Users/", "@localhost",
                       "demo fixture", "Resizing terminal", "Loading ", "Type a command")), text
        if not route or route[-1]["place"] != where:
            route.append(dict(frame=frame, place=where))
        shots.append(shot)
    assert [leg["place"] for leg in route] == ["dijkstra", *(a["destination"] for a in inputs)], route
    assert all(0 <= leg["frame"] - cue["frame"] <= 1 for leg, cue in zip(route[1:], inputs)), (route, inputs)
    assert checks == sorted(checks) and len(set(checks)) >= 5 and late < 1 / FPS, (checks, late)
    return shots, dict(fps=FPS, frames=count, route=route, inputs=inputs, maxSampleLatenessMs=round(late * 1000, 3),
                       liveRegressions=dict(workspaceId=map_branch["workspaceId"], branch=map_branch["name"],
                                            first=checks[0], last=checks[-1], updates=len(set(checks))))


def save_take(takes, shots, evidence):
    frames = takes / "screens"
    frames.mkdir(parents=True, exist_ok=True)
    sequence, unique = [], {}
    for index, shot in enumerate(shots):
        identity = sha(json.dumps([shot.cells, shot.styles], ensure_ascii=False).encode())
        if identity not in unique:
            name = f"{index:04}.png"
            raster(shot).save(frames / name)
            unique[identity] = name
        sequence.append(unique[identity])
    for leg in evidence["route"]:
        (takes / f"{leg['frame']:04}-{leg['place']}.txt").write_text(shots[leg["frame"]].text() + "\n")
    evidence["terminalSequenceSha256"] = sha(json.dumps(sequence).encode() + b"".join(bytes.fromhex(h) for h in unique))
    (takes / "sequence.json").write_text(json.dumps(sequence))
    (takes / "capture.json").write_text(json.dumps(evidence, indent=2) + "\n")


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--output", type=Path, default=DOCS)
    group = parser.add_mutually_exclusive_group()
    group.add_argument("--takes", type=Path, help="retain the lossless take")
    group.add_argument("--from-takes", type=Path, help="export a previously recorded take")
    options = parser.parse_args()
    with tempfile.TemporaryDirectory(prefix="splay-routes-", dir="/tmp") as temp:
        folder = Path(temp)
        takes = options.from_takes or options.takes or folder / "takes"
        if not options.from_takes:
            record(folder, takes)
        export(takes, folder, options.output)


if __name__ == "__main__":
    main()
