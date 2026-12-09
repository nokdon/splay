#!/usr/bin/env python3
import argparse
import base64
from bisect import bisect_left
import codecs
import fcntl
import json
import math
import os
from pathlib import Path
import re
import select
import shlex
import shutil
import signal
import socket
import sqlite3
import statistics
import struct
import subprocess
import sys
import tempfile
import termios
import threading
import time
from typing import NamedTuple
import unicodedata
from uuid import uuid4


ROOT = Path(__file__).resolve().parent.parent
SPLAY = Path(os.environ.get("SPLAY_TEST_CLI", ROOT / "dist/splay.js")).resolve()
ROWS, COLS = 36, 112
SIDEBAR = 28
RIGHT_WARNING = "▲ 1 warning · f2 to view"
ALT_UP, ALT_DOWN = b"\x1b[1;3A", b"\x1b[1;3B"
ALT_RIGHT, ALT_LEFT = b"\x1b[1;3C", b"\x1b[1;3D"
CTRL_UP, CTRL_DOWN = b"\x1b[1;5A", b"\x1b[1;5B"
CTRL_RIGHT, CTRL_LEFT = b"\x1b[1;5C", b"\x1b[1;5D"
SHIFT_UP, SHIFT_DOWN = b"\x1b[1;2A", b"\x1b[1;2B"
SHIFT_RIGHT, SHIFT_LEFT = b"\x1b[1;2C", b"\x1b[1;2D"
PAGE_UP, PAGE_DOWN = b"\x1b[5~", b"\x1b[6~"
SPACE_UP, SPACE_DOWN = b"\x1b[1;6A", b"\x1b[1;6B"
WHEEL_DOWN, WHEEL_UP = b"\x1b[<65;62;12M", b"\x1b[<64;62;12M"
ALT_WHEEL_DOWN, ALT_WHEEL_UP = b"\x1b[<73;62;12M", b"\x1b[<72;62;12M"
QUERY = b"\x1b[?2026$p"
SYNC_ON = b"\x1b[?2026h"
SYNC_OFF = b"\x1b[?2026l"
CSI = re.compile(r"\x1b\[([0-?]*)[ -/]*([@-~])")
FRAME_LIMIT_MS, HOSTED_P95_LIMIT_MS = 16, 10


class FrameSample(NamedTuple):
    keys: bytes
    number: int
    sent_at: int
    read_at: int


class Latency(NamedTuple):
    p50: float
    p95: float
    p99: float
    maximum: float


class Screen:
    def __init__(self, cols=COLS, rows=ROWS, track_colors=False):
        self.cols, self.rows = cols, rows
        self.cells = [[" "] * cols for _ in range(rows)]
        self.row = self.col = 0
        self.unparsed = ""
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.inside_frame = False
        self.completed_frames = 0
        self.style = ""
        self.styles = [[""] * cols for _ in range(rows)] if track_colors else None

    def feed(self, data):
        text = self.unparsed + self.decoder.decode(data)
        i = 0
        while i < len(text):
            char = text[i]
            if char == "\x1b":
                if i + 1 == len(text):
                    break
                if text[i + 1] == "]":
                    end = re.search(r"\x07|\x1b\\", text[i + 2:])
                    if not end:
                        break
                    i += 2 + end.end()
                    continue
                if text[i + 1] == "[":
                    match = CSI.match(text, i)
                    if not match:
                        break
                    parameters, code = match.groups()
                    if code in "Hf":
                        pos = [int(value or "1") for value in parameters.split(";")]
                        self.row = (pos[0] if pos else 1) - 1
                        self.col = (pos[1] if len(pos) > 1 else 1) - 1
                    elif code == "J" and parameters in ("2", "3"):
                        self.cells = [[" "] * self.cols for _ in range(self.rows)]
                        if self.styles is not None:
                            self.styles = [[""] * self.cols for _ in range(self.rows)]
                    elif code == "m" and self.styles is not None:
                        self.style = parameters
                    elif parameters == "?2026" and code == "h":
                        assert not self.inside_frame, "nested DEC 2026 begin"
                        self.inside_frame = True
                    elif parameters == "?2026" and code == "l" and self.inside_frame:
                        self.inside_frame = False
                        self.completed_frames += 1
                    i = match.end()
                    continue
                if text[i + 1] in "()":
                    if i + 2 == len(text):
                        break
                    i += 3
                    continue
                i += 2
                continue
            if char == "\r":
                self.col = 0
            elif char == "\n":
                self.row += 1
            elif char >= " " and char != "\x7f" and not unicodedata.combining(char):
                if self.col >= self.cols:
                    self.col = 0
                    self.row += 1
                if 0 <= self.row < self.rows and 0 <= self.col < self.cols:
                    self.cells[self.row][self.col] = char
                    if self.styles is not None:
                        self.styles[self.row][self.col] = self.style
                self.col += 2 if unicodedata.east_asian_width(char) in ("W", "F") else 1
            i += 1
        self.unparsed = text[i:]

    def text(self):
        return "\n".join("".join(row).rstrip() for row in self.cells)

    def style_at(self, text):
        for y, row in enumerate(self.cells):
            x = "".join(row).find(text)
            if x >= 0:
                return self.styles[y][x]
        raise AssertionError(f"Missing styled text {text!r}")


class Pty:
    def __init__(self, command, env, support_sync=True, decode_screen=True, track_colors=False,
                 colors=None, cols=COLS, rows=ROWS):
        self.master, self.slave = os.openpty()
        fcntl.ioctl(self.slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        self.original = termios.tcgetattr(self.slave)
        self.support_sync = support_sync
        self.decode_screen = decode_screen
        self.replied = False
        self.screen = Screen(cols, rows, track_colors=track_colors)
        self.colors = colors
        self.output = bytearray()
        self.unread = None
        self.input_interval_ns = 0
        self.last_input_ns = 0
        self.last_frame_ns = 0
        self.started = time.perf_counter_ns()
        self.process = subprocess.Popen(
            command, cwd=ROOT, env=env, stdin=self.slave, stdout=self.slave,
            stderr=self.slave, start_new_session=True,
        )

    def next_output(self, seconds):
        seconds = max(0, seconds)
        deadline = time.monotonic() + seconds
        if self.unread:
            data, timestamp = self.unread
            self.unread = None
        else:
            if not select.select([self.master], [], [], seconds)[0]:
                return None
            data = bytearray(os.read(self.master, 65536))
            timestamp = time.perf_counter_ns()
        prefix = self.screen.unparsed.encode() if self.decode_screen and self.screen.inside_frame else b""
        while True:
            if self.decode_screen:
                # Surface each completed frame at the time its last byte was read.
                # The next frame may already have started in the same PTY read.
                closing = data.find(SYNC_OFF)
                end = closing + len(SYNC_OFF) if closing >= 0 else None
                if prefix and SYNC_OFF.startswith(prefix) and data.startswith(SYNC_OFF[len(prefix):]):
                    end = len(SYNC_OFF) - len(prefix)
                if end is not None:
                    if end < len(data):
                        self.unread = data[end:], timestamp
                        del data[end:]
                    break
            if len(data) >= 65536:
                break
            partial = self.decode_screen and (self.screen.inside_frame or SYNC_ON in data)
            delay = max(0, deadline - time.monotonic()) if partial else 0
            if not select.select([self.master], [], [], delay)[0]:
                break
            chunk = os.read(self.master, 65536 - len(data))
            if not chunk:
                break
            timestamp = time.perf_counter_ns()
            data.extend(chunk)
        self.output.extend(data)
        if self.support_sync and not self.replied and QUERY in self.output:
            self.replied = True
            os.write(self.master, b"\x1b[?2026;2$y")
        if self.colors and b"\x1b]11;?\x07" in self.output:
            fg, bg = self.colors
            self.colors = None
            os.write(self.master, f"\x1b]10;{fg}\x1b\\\x1b]11;{bg}\x07".encode())
        if self.decode_screen:
            self.screen.feed(data)
        return timestamp

    def wait(self, predicate, timeout=None, *, after=None):
        if timeout is None:
            timeout = 5 if self.output else 15
        deadline = time.monotonic() + timeout
        timestamp = time.perf_counter_ns()
        while (after is not None and timestamp < after) or not predicate(self.screen.text()):
            if time.monotonic() >= deadline:
                details = bytes(self.output[-1200:])
                raise AssertionError(f"Terminal did not reach expected state (exit {self.process.poll()})."
                                     f"\n{self.screen.text()}\nLast bytes: {details!r}")
            timestamp = self.next_output(deadline - time.monotonic()) or timestamp
        return timestamp

    def press(self, keys, predicate, synchronized=True):
        if self.input_interval_ns:
            remaining = self.last_input_ns + self.input_interval_ns - time.perf_counter_ns()
            if remaining > 0:
                time.sleep(remaining / 1e9)
        baseline = self.screen.completed_frames
        start = time.perf_counter_ns()
        self.last_input_ns = start
        os.write(self.master, keys)
        end = self.wait(lambda text: predicate(text) and (
            not synchronized or self.screen.completed_frames > baseline
        ) and not self.screen.inside_frame, after=start)
        self.last_frame_ns = end
        return (end - start) / 1e6

    def resize(self, cols, rows):
        complete = self.screen.completed_frames
        self.screen = Screen(cols, rows, track_colors=self.screen.styles is not None)
        self.screen.completed_frames = complete
        fcntl.ioctl(self.slave, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))
        self.process.send_signal(signal.SIGWINCH)

    def recover(self, sig=None):
        if sig is None:
            os.write(self.master, b"\x02")
            self.wait(has("Type a command..."))
            os.write(self.master, b"detach\r")
        else:
            self.process.send_signal(sig)
        expected = 0 if sig is None else (-sig if sig == signal.SIGKILL else 128 + sig)
        if sig == signal.SIGUSR2:
            expected = 1
        deadline = time.monotonic() + 5
        while self.process.poll() is None and time.monotonic() < deadline:
            self.next_output(0.05)
        assert self.process.poll() == expected, f"Client exit after {sig}: {self.process.returncode}"
        reset = (b"\x1b[?1049l", b"\x1b[?25h", b"\x1b[?1006l", SYNC_OFF)
        while time.monotonic() < deadline:
            if termios.tcgetattr(self.slave) == self.original and all(sequence in self.output for sequence in reset):
                return
            self.next_output(0.05)
        missing = [sequence for sequence in reset if sequence not in self.output]
        actual = termios.tcgetattr(self.slave)
        raise AssertionError(f"TTY recovery after {sig}: missing {missing!r}, expected {self.original!r}, got {actual!r}")

    def close(self):
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=5)
        os.close(self.master)
        os.close(self.slave)


def command(env, *args, timeout=30):
    return subprocess.check_output(args, cwd=ROOT, env=env, text=True, timeout=timeout)


def rpc(env, method, params=None):
    path = env["SPLAY_SOCKET"]
    attach = None
    if method in ("forkNative", "forkWithContext"):
        build = SPLAY.with_name("build-id").read_text().strip()
        snapshot = rpc(env, "snapshot", {"metadata": True})
        branch = next(item for item in snapshot["branches"] if item["id"] == params["branchId"])
        space = next(item for item in snapshot["workspaces"] if item["id"] == branch["workspaceId"])
        attach = [{"id": 0, "method": "hello", "params": {"version": 2, "build": build}},
                  {"id": -1, "method": "attach", "params": {"directory": space["root"], "name": space["name"],
                   "environment": {"cwd": space["root"], "path": env["PATH"], "codexHome": env.get("CODEX_HOME"),
                                   "claudeHome": env.get("CLAUDE_CONFIG_DIR"), "agyHome": env.get("ANTIGRAVITY_CLI_HOME")}}}]
    with socket.socket(socket.AF_UNIX) as link:
        link.settimeout(8)
        link.connect(path)
        if attach:
            link.sendall("".join(json.dumps(message) + "\n" for message in attach).encode())
        link.sendall((json.dumps({"id": 1, "method": method, "params": params}) + "\n").encode())
        with link.makefile("rb") as stream:
            for line in stream:
                response = json.loads(line)
                if attach and response.get("id") in (0, -1) and "error" in response:
                    raise AssertionError(f"Fork client setup: {response['error']}")
                if response.get("id") != 1:
                    continue
                if "error" in response:
                    raise AssertionError(f"{method}: {response['error']}")
                return response["result"]
    raise AssertionError(f"{method}: daemon disconnected")


def ready(label):
    return lambda text: (text.splitlines()[1].rsplit("│", 1)[-1].strip() == label and
                         ("diff --git" in text or "source row" in text) and "Loading diff" not in text)


def has(text):
    return lambda screen: text in screen


def click(term, text, row=None, button=0, sidebar=False):
    rows = term.screen.text().splitlines()
    for y, line in enumerate(rows):
        if (row is None or row == y) and text in line:
            x = line.index(text)
            if not sidebar or x < SIDEBAR:
                return f"\x1b[<{button};{x + 1};{y + 1}M".encode()
    raise AssertionError(f"Missing mouse target {text!r}\n{term.screen.text()}")


def until(condition, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = condition()
        if result:
            return result
        time.sleep(0.015)
    raise AssertionError("Condition timed out")


def test_stale_daemon(env, folder):
    repo = make_repo(env, folder, "upgrade")
    path = str(Path(env["SPLAY_SOCKET"]).with_name("old.sock"))
    calls = []
    with socket.socket(socket.AF_UNIX) as server:
        server.bind(path)
        server.listen(1)
        server.settimeout(5)

        def old_protocol():
            link, _ = server.accept()
            with link, link.makefile("rb") as stream:
                for line in stream:
                    message = json.loads(line)
                    calls.append(message["method"])
                    link.sendall((json.dumps({"id": message["id"], "error": "Unknown daemon command"}) + "\n").encode())

        older = threading.Thread(target=old_protocol, daemon=True)
        older.start()
        result = subprocess.run(["node", str(SPLAY), "--worktree", str(repo)],
                                env=dict(env, SPLAY_SOCKET=path), cwd=ROOT, capture_output=True, text=True, timeout=8)
        older.join(timeout=3)
        assert result.returncode == 1 and "daemon belongs to a different build" in result.stderr
        assert calls == ["hello"], calls
        assert Path(path).exists()
    print("Upgrade handshake rejected an old daemon without attaching or sending shutdown")


def test_daemon_lock(env):
    state = str(Path(env["SPLAY_STATE_DIR"], "é" * 45))
    default = dict(env, SPLAY_STATE_DIR=state)
    del default["SPLAY_SOCKET"]
    paths = json.loads(command(default, "node", "-e", 'require("./dist/runtime").prepareRuntime()'
                               '.then(paths => console.log(JSON.stringify(paths)))'))
    path = Path(paths["socket"])
    assert len(os.fsencode(path)) < 90 and path.parent.stat().st_mode & 0o777 == 0o700
    primary = dict(default, SPLAY_SOCKET=str(path))
    alternate = dict(default, SPLAY_SOCKET=str(path.with_name("alternate.sock")))
    daemon_command = ["node", str(SPLAY.with_name("splayd.js"))]

    def running():
        try:
            return rpc(primary, "snapshot")
        except (FileNotFoundError, ConnectionRefusedError):
            return None

    daemon = subprocess.Popen(daemon_command, env=default, cwd=ROOT, stderr=subprocess.PIPE)
    try:
        until(running)
        command(alternate, *daemon_command)
        assert not Path(alternate["SPLAY_SOCKET"]).exists()
        command(dict(primary, SPLAY_STATE_DIR=str(Path(state, "other"))), *daemon_command)
        assert running()
        daemon.kill()
        assert daemon.wait(timeout=5) == -signal.SIGKILL and path.exists()
        daemon.stderr.close()
        daemon = subprocess.Popen(daemon_command, env=default, cwd=ROOT, stderr=subprocess.PIPE)
        until(running)
        rpc(primary, "shutdown")
        assert daemon.wait(timeout=5) == 0 and not path.exists()
    finally:
        if daemon.poll() is None:
            daemon.terminate()
        _, diagnostics = daemon.communicate(timeout=5)
        if daemon.returncode and diagnostics:
            print(diagnostics.decode(), file=sys.stderr)
        shutil.rmtree(path.parent)
    print("Short private Unix socket, singleton daemon, and stale socket recovery after SIGKILL passed")


def test_daemon_startup(env, folder):
    repo = make_repo(env, folder, "startup-race")
    state = Path(env["SPLAY_STATE_DIR"], "startup-race")
    path = Path(env["SPLAY_SOCKET"]).with_name("startup.sock")
    runtime = dict(env, SPLAY_STATE_DIR=str(state), SPLAY_SOCKET=str(path))
    cli = ["node", str(SPLAY)]
    assert command(runtime, *cli, "--shutdown") == ""
    with sqlite3.connect(state / "daemon-lock.sqlite", isolation_level=None) as lock:
        lock.execute("BEGIN IMMEDIATE")
        with subprocess.Popen([*cli, "--worktree", str(repo)], env=runtime, cwd=ROOT, text=True,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as starting:
            try:
                log = state / "daemon.log"
                until(lambda: log.exists() and log.stat().st_size)
                time.sleep(0.35)
                assert starting.poll() is None and not path.exists()
            finally:
                lock.rollback()
            worktree, error = starting.communicate(timeout=9)
            assert starting.returncode == 0, error
            assert Path(worktree.strip()).is_dir() and path.is_socket()
    command(runtime, *cli, "--shutdown")
    until(lambda: not path.exists())
    bad_state = Path(env["SPLAY_STATE_DIR"], "failed-startup")
    (bad_state / "splay.sqlite").mkdir(mode=0o700, parents=True)
    bad_state.chmod(0o700)
    broken = dict(runtime, SPLAY_STATE_DIR=str(bad_state))
    with subprocess.Popen([*cli, "--worktree", str(repo)], env=broken, cwd=ROOT, text=True,
                          stdout=subprocess.PIPE, stderr=subprocess.PIPE) as starting:
        _, error = starting.communicate(timeout=9)
        assert starting.returncode == 1 and "daemon exited during startup" in error, error
    print("Daemon startup survived a draining lock, reported failed launches, and treated a missing shutdown socket as already stopped")


def make_repo(env, folder, name):
    repo = Path(folder, name)
    command(env, "git", "init", "-q", str(repo))
    command(env, "git", "-C", str(repo), "config", "user.name", "Fixture")
    command(env, "git", "-C", str(repo), "config", "user.email", "fixture@localhost")
    (repo / "base.txt").write_text("baseline\n")
    (repo / "staging.txt").write_text("staging\n")
    command(env, "git", "-C", str(repo), "add", ".")
    command(env, "git", "-C", str(repo), "-c", "commit.gpgSign=false", "commit", "-qm", "Start")
    return repo


def terminal(env, repo, *args, **presentation):
    linked = shutil.which("splay", path=env["PATH"])
    launcher = [linked] if linked and Path(linked).resolve() == SPLAY.resolve() else ["node", str(SPLAY)]
    return Pty([*launcher, *map(str, args), str(repo)], env, **presentation)


def task_tip(env, repo, name="main", branch=None):
    state = rpc(env, "snapshot", {"metadata": True})
    workspace = next(item for item in state["workspaces"] if item["root"] == str(repo) and item["name"] == name)
    selected = next(item for item in state["branches"] if item["id"] == (branch or workspace["mainBranchId"]))
    return next(turn for turn in state["turns"] if turn["id"] == selected["tipId"])


def store_fixture_turn(env, turn):
    with sqlite3.connect(Path(env["SPLAY_STATE_DIR"], "splay.sqlite")) as database:
        assert database.execute("UPDATE turns SET data = ? WHERE id = ?", (json.dumps(turn), turn["id"])).rowcount == 1


def legacy_failure(env, turn):
    failure = dict(agent="claude", outcome="failed", prompt="Earlier question that never reached the model", reply="Authentication required",
                   transport="print", runId=str(uuid4()), continuity="new", stdout="", stderr="", events="")
    store_fixture_turn(env, dict(turn, agent=failure))


def legacy_preview(env, turn):
    path = Path(turn["dialogue"]["path"])
    saved = json.loads(path.read_text())
    path.write_text(json.dumps({"prompt": saved["prompt"], "reply": "Preview\n[Splay display archive truncated.]"}))
    legacy = dict(turn, dialogue={key: value for key, value in turn["dialogue"].items() if key != "source"})
    legacy.pop("native", None)
    store_fixture_turn(env, legacy)


def test_input_and_resize(env, info):
    repo = info["repos"][0]["directory"]
    term = terminal(env, repo)
    try:
        term.wait(has(f"Native codex {COLS - SIDEBAR}x35"))
        assert b"38;2;13;42;75;48;2;49;27;11m" in term.output
        assert "界" in term.screen.text()
        for key, text in ((b"jkaq\r", "Input jkaq"), (b"/model\r", "Input /model"),
                          (b"\x1b[A", "Arrow Up"), (SHIFT_UP, "Shift Arrow Up"),
                          (b"\x1b", "Native Escape"), (b"\x03", "Native Ctrl+C"),
                          (PAGE_UP, "Native Page Up"), (PAGE_DOWN, "Native Page Down")):
            term.press(key, has(text))
        term.press(b"\x1b[200~alpha\nbeta\x1b[201~", has("Paste alpha|beta"))
        for key, text in ((f"\x1b[<0;{SIDEBAR + 4};4M".encode(), "Mouse 0·4·3"),
                          (WHEEL_UP, f"Mouse 64·{62 - SIDEBAR}·11")):
            term.press(key, has(text))
        term.resize(98, 29)
        term.wait(has(f"Native codex {98 - SIDEBAR}x28"))
        term.press(b"edge\r", has(RIGHT_WARNING))
        assert "".join(term.screen.cells[16][-9:]) == "visualize"
        assert "".join(term.screen.cells[-1][-len(RIGHT_WARNING):]) == RIGHT_WARNING
        term.press(click(term, "«", row=28), has("Native codex 98x28"))
        assert "".join(term.screen.cells[16][-9:]) == "visualize"
        assert "".join(term.screen.cells[-1][-len(RIGHT_WARNING):]) == RIGHT_WARNING
        term.press(click(term, "»", row=0), has(f"Native codex {98 - SIDEBAR}x28"))
        term.resize(54, 27)
        term.wait(has("Native codex 54x26"))
        assert term.screen.text().splitlines()[0].endswith("[Diffs]")
        assert "".join(term.screen.cells[-1][-len(RIGHT_WARNING):]) == RIGHT_WARNING
        term.resize(COLS, ROWS)
        term.wait(has(f"Native codex {COLS - SIDEBAR}x35"))
        term.press(click(term, "Diffs", row=0), ready("Z5  R1B0T005"))
        term.press(WHEEL_DOWN, has("source row 17"))
        term.press(b"k", ready("Z4  R1B0T004"))
        term.press(b"j", ready("Z5  R1B0T005"))
        term.press(ALT_RIGHT, ready("Z3  R1B1T003"))
        term.press(b"\x1b[1;5D", ready("Z5  R1B0T005"))
        term.press(b"\x1b2", has("Native codex"))
        term.press(b"\x07", ready("Z5  R2B0T005"))
        term.press(SPACE_UP, ready("Z5  R1B0T005"))
        term.press(b"\x1b", has("Input /model"))
        assert term.screen.completed_frames >= 16
        term.recover()
    finally:
        term.close()
    print("PTY passed raw keys, mouse coordinates, paste, exact RGB, Unicode, SIGWINCH, X/Z/W and DEC 2026")

    reattached = terminal(env, repo)
    try:
        reattached.wait(has("Input /model"))
        match = re.search(rf"Native codex {COLS - SIDEBAR}x35 pid=(\d+)", reattached.screen.text())
        assert match
        reattached.press(b"tick\r", has("Input tick"))
        reattached.recover()
    finally:
        reattached.close()
    later = terminal(env, repo)
    try:
        later.wait(has("Tick after detach"))
        assert f"pid={match[1]}" in later.screen.text()
        later.recover()
    finally:
        later.close()
    print("Detach kept the native process and its screen alive, including output produced with no client")


def test_synchronized_frame_boundary(env):
    first = SYNC_ON + b"\x1b[1;1Hfirst frame" + SYNC_OFF + SYNC_ON
    second = b"\x1b[1;1Hnext frame " + SYNC_OFF
    writer = f"import os, tty; tty.setraw(0); os.write(1, {first!r}); os.read(0, 1); os.write(1, {second!r})"
    term = Pty([sys.executable, "-c", writer], env, support_sync=False)
    try:
        term.next_output(2)
        assert "first frame" in term.screen.text()
        assert term.screen.completed_frames == 1 and not term.screen.inside_frame
        os.write(term.master, b"x")
        term.wait(has("next frame"))
        assert term.screen.completed_frames == 2 and not term.screen.inside_frame
    finally:
        term.close()
    print("PTY timing observes the first complete frame while the next frame is still streaming")


def test_synchronized_editing(env, folder):
    repo = make_repo(env, folder, "typing")
    term = terminal(env, repo, "--agent", "codex")
    try:
        term.wait(has("Native codex"))
        term.press(b"editor sync\r", has("Editor: []"))
        def edit(key, count):
            time.sleep(.025)
            return term.press(key, has(f"Editor: [{'a' * count}]"))

        added = [edit(b"a", count) for count in range(1, 9)]
        removed = [edit(b"\x7f", count) for count in range(7, -1, -1)]
        # The fixture closes each redraw after 25 ms. A stuck sync watchdog delays it to 100 ms.
        assert statistics.median(added) < 70 and statistics.median(removed) < 70, (added, removed)
        assert b"SPLAY_PARTIAL_FRAME" not in term.output
        term.press(b"a" * 32, has(f"Editor: [{'a' * 32}]"))
        term.press(b"\x7f" * 32, has("Editor: []"))
        term.recover()
    finally:
        term.close()
    print("Repeated typing and Backspace follow completed native synchronized redraws promptly")


def test_notification_states(env, folder):
    repo = make_repo(env, folder, "notification-repo")
    other = make_repo(env, folder, "other-notification-space")
    state = Path(folder, "notification-state")
    state.mkdir(mode=0o700)
    audio = state / "audio"
    audio.mkdir()
    for player in ("afplay", "pw-play", "paplay", "ffplay", "mpg123", "mpv"):
        script = audio / player
        script.write_text('#!/bin/sh\nprintf "%s\\n" "${1##*/}" >> "$SPLAY_SOUND_LOG"\n')
        script.chmod(0o755)
    log = state / "sounds-played"
    release = state / "release-response"
    cli = ("node", str(SPLAY))

    def sounds():
        return log.read_text().splitlines() if log.exists() else []

    with tempfile.TemporaryDirectory(prefix="splay-notify-", dir="/tmp") as socket_directory:
        local = dict(env, SPLAY_STATE_DIR=str(state), SPLAY_SOCKET=str(Path(socket_directory, "splay.sock")),
                     XDG_CONFIG_HOME=str(state / "config"), CODEX_HOME=str(state / "codex"),
                     SPLAY_NO_SOUND="0", SPLAY_SOUND_LOG=str(log), SPLAY_MOCK_NOTICE_RELEASE=str(release), PATH=f"{audio}:{env['PATH']}")
        term = terminal(local, repo, "--agent", "codex")
        try:
            term.wait(has("Native codex"))
            term.press(b"ask focused response\r", has("Live reply focused response"))
            until(lambda: task_tip(local, repo)["label"] == "focused response")
            assert sounds() == []

            term.press(b"\x1b[Oscreen-only response without native events\r", has("Screen reply response without native events"))
            until(lambda: task_tip(local, repo)["label"] == "response without native events")
            assert sounds() == []
            term.press(b"ask unfocused response\r", has("Live reply unfocused response"))
            until(lambda: sounds() == ["done.mp3"])
            term.wait(has("✓ main"))
            term.press(b"\x1b[I", lambda screen: "✓ main" not in screen)
            assert rpc(local, "notifications")["branches"] == []

            tip = task_tip(local, repo)
            branch = rpc(local, "fork", {"turnId": tip["id"], "branchId": tip["branchId"], "name": "notification-fork"})
            term.wait(has(branch["name"]))
            term.press(b"notify-later background branch\r", has("Waiting to answer background branch"))
            term.press(CTRL_RIGHT, has("Native codex"))
            release.touch()
            until(lambda: sounds() == ["done.mp3"] * 2)
            term.wait(has("✓ main"))
            term.press(CTRL_LEFT, has("Live reply background branch"))

            command(local, *cli, "--worktree", str(other))
            term.press(b"notify-later background space\r", has("Waiting to answer background space"))
            term.press(b"\x1b2", has("Native codex"))
            release.touch()
            until(lambda: sounds() == ["done.mp3"] * 3)
            term.wait(has("✓ main"))
            term.press(b"\x1b1", has("Live reply background space"))

            term.press(b"notify-later while reading history\r", has("Waiting to answer while reading history"))
            term.press(CTRL_UP, has("[Z"))
            release.touch()
            until(lambda: sounds() == ["done.mp3"] * 4)
            term.press(b"\x1b", has("Live reply while reading history"))

            term.press(b"ask notification approval\r", has("Approve the fixture command?"))
            until(lambda: sounds() == ["done.mp3"] * 4 + ["request.mp3"])
            term.wait(has("! main"))
            term.recover()
            term.close()
            term = terminal(local, repo)
            term.wait(has("Approve the fixture command?"))
            assert sounds() == ["done.mp3"] * 4 + ["request.mp3"]

            term.press(b"\x02", has("Type a command..."))
            term.press(b"preview completion sound\r", has("Played completion sound"))
            assert sounds() == ["done.mp3"] * 4 + ["request.mp3", "done.mp3"]
            term.press(b"\x02", has("Type a command..."))
            term.press(b"toggle notification sounds\r", has("Notification sounds off"))
            assert rpc(local, "notifications")["enabled"] is False
            term.recover()
        finally:
            term.close()
            if Path(local["SPLAY_SOCKET"]).exists():
                rpc(local, "shutdown")
    print("Sound notifications follow terminal focus across branches and spaces, survive detach, and respect the palette")


def test_live_paging(env, folder):
    repo = make_repo(env, folder, "live-scroll")
    term = terminal(env, repo, "--agent", "shell")
    try:
        term.wait(lambda text: re.search(r"[#$] *$", text, re.MULTILINE) is not None)
        term.press(b"printf '\\x53croll row %03d\\n' {1..120}\r", has("Scroll row 120"))
        earlier = lambda text: "Scroll row 067" in text and "Scroll row 120" not in text
        term.press(PAGE_UP, earlier)
        term.press(PAGE_DOWN, has("Scroll row 120"))
        term.press(PAGE_UP, earlier)
        term.press(b"p", lambda text: "Scroll row 120" in text and re.search(r"[#$] p$", text, re.MULTILINE))
        term.recover()
    finally:
        term.close()
    print("Page Up and Page Down scroll the live terminal. Typing returns to the prompt.")


def test_worktree_wheel(env, folder):
    repo = make_repo(env, folder, "worktree-wheel")
    command(env, "node", str(SPLAY), "--worktree", str(repo))
    state = rpc(env, "snapshot", {"metadata": True})
    space = next(item for item in state["workspaces"] if item["root"] == str(repo))
    for i in range(1, 11):
        rpc(env, "fork", {"branchId": space["mainBranchId"], "turnId": space["rootTurnId"], "name": f"wheel-{i:02}"})
    term = terminal(env, repo, "--agent", "codex", rows=24)

    def sidebar_has(branch):
        return lambda text: any(branch in line[:SIDEBAR] for line in text.splitlines()[1:])

    try:
        term.wait(has("Native codex"))
        active = re.search(r"Native codex [^\n]+ pid=(\d+)", term.screen.text())
        assert active and not sidebar_has("wheel-10")(term.screen.text())
        term.press(click(term, "worktrees", sidebar=True, button=65) * 10, sidebar_has("wheel-10"))
        assert f"pid={active[1]}" in term.screen.text()
        term.press(click(term, "worktrees", sidebar=True, button=64) * 10, sidebar_has("wheel-01"))
        assert not sidebar_has("wheel-10")(term.screen.text()) and f"pid={active[1]}" in term.screen.text()
        term.press(click(term, "worktrees", sidebar=True, button=65) * 10, sidebar_has("wheel-10"))
        term.press(click(term, "wheel-10", sidebar=True), lambda text: any("Native codex" in row and f"pid={active[1]}" not in row
                                                                           for row in text.splitlines()))
        term.recover()
    finally:
        term.close()
    print("The worktree sidebar scrolls independently while preserving the active pane and click targets")


def test_recovery(env, info):
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGKILL, signal.SIGUSR2):
        preload = ["--require", str(ROOT / "test/crash-client.cjs")] if sig == signal.SIGUSR2 else []
        term = Pty(["node", *preload, str(SPLAY), info["repos"][0]["directory"]], env)
        try:
            term.wait(has("Native codex"))
            assert term.original != termios.tcgetattr(term.slave), "TTY never entered raw mode"
            term.recover(sig)
        finally:
            term.close()
        name = "Uncaught exception" if sig == signal.SIGUSR2 else sig.name
        print(f"{name} restored exact termios, alternate screen, cursor, mouse, and sync modes")


def tmux(env, *args):
    return command(env, "tmux", "-S", str(Path(env["SPLAY_SOCKET"]).with_name("tmux.sock")), "-f", "/dev/null", *args)


def test_tmux(env, info):
    repo = info["repos"][0]["directory"]
    target = "splay:0.0"
    tmux(env, "new-session", "-d", "-x", str(COLS), "-y", str(ROWS), "-s", "splay", "sleep", "60")
    attached = None
    try:
        tmux(env, "set-option", "-g", "default-terminal", "tmux-256color")
        tmux(env, "set-option", "-g", "mouse", "on")
        attached = Pty(["tmux", "-T", "sync", "-S", str(Path(env["SPLAY_SOCKET"]).with_name("tmux.sock")),
                        "attach-session", "-t", "splay"], env, decode_screen=False)
        until(lambda: tmux(env, "list-clients").strip())
        tmux(env, "respawn-pane", "-k", "-t", target, "node", str(SPLAY), repo)

        def screen():
            while attached.next_output(0):
                pass
            return tmux(env, "capture-pane", "-p", "-t", target)

        until(lambda: "Native codex" in screen())
        tmux(env, "send-keys", "-t", target, "C-g")
        until(lambda: ready("Z5  R1B0T005")(screen()))
        tmux(env, "send-keys", "-t", target, "Up")
        until(lambda: ready("Z4  R1B0T004")(screen()))
        tmux(env, "send-keys", "-t", target, "C-Right")
        until(lambda: ready("Z3  R1B1T003")(screen()))
        tmux(env, "send-keys", "-t", target, "C-g")
        until(lambda: "Native codex" in screen())
        screen()
        before_wheel = len(attached.output)
        os.write(attached.master, WHEEL_DOWN)
        until(lambda: f"Mouse 65·{62 - SIDEBAR}·11" in screen())

        def synchronized():
            screen()
            output = attached.output[before_wheel:]
            begin = output.find(SYNC_ON)
            # tmux can emit a standalone mode reset as it attaches to the client.
            # Inspect the redraw after wheel input, with its own start and end.
            return begin >= 0 and output.rfind(SYNC_OFF) > output.rfind(SYNC_ON)

        try:
            until(synchronized)
        except AssertionError as error:
            output = attached.output[before_wheel:]
            version = command(env, "tmux", "-V").strip()
            raise AssertionError(f"{version} sent {output.count(SYNC_ON)} sync starts and {output.count(SYNC_OFF)} ends after wheel input") from error
        tmux(env, "kill-pane", "-t", target)
        assert any(pane["activity"] != "exited" for pane in rpc(env, "panes"))
    finally:
        subprocess.run(["tmux", "-S", str(Path(env["SPLAY_SOCKET"]).with_name("tmux.sock")), "kill-server"],
                       env=env, capture_output=True, check=False)
        if attached:
            attached.close()
    print("tmux passed nested mouse, branch keys, DEC 2026 pairing, and live PTY ownership after pane close")


def test_git_drawer(env, folder):
    repo = make_repo(env, folder, "drawer")
    term = terminal(env, repo)
    try:
        term.wait(has("Native codex"))
        term.press(b"edit first\r", has("Input edit first"))
        until(lambda: task_tip(env, repo)["depth"] == 1)
        term.press(b"edit second\r", has("Input edit second"))
        term.press(b"\x07", has("checkpoints"))
        term.press(b"c", lambda text: "Manual checkpoint" in text and "+second" in text)
        term.press(b"k", lambda text: "Z1  Worktree edits" in text and "+first" in text)
        term.press(b"f", has("Start a fork at Z1"))
        term.press(click(term, "New Antigravity session"), has("Native agy"))
        state = rpc(env, "snapshot")
        workspace = next(w for w in state["workspaces"] if w["root"] == str(repo))
        branch = next(b for b in state["branches"] if b["name"] == "fork-1" and b["workspaceId"] == workspace["id"])
        worktree = Path(branch["path"])
        assert (worktree / "agent-output.txt").read_text() == "first\n"
        assert not (repo / "agent-output.txt").exists()
        term.press(b"edit fork-result\r", has("Input edit fork-result"))
        term.press(b"\x07", has("checkpoints"))
        term.press(b"d", has("Compare worktree with"))
        term.press(click(term, "main", row=next(i for i, line in enumerate(term.screen.text().splitlines())
                                                if "Compare worktree with" in line) + 1),
                   lambda text: "main → fork-1" in text and "+fork-result" in text and "-second" in text)
        (repo / "staging.txt").write_text("staged in source\n")
        command(env, "git", "-C", str(repo), "add", "staging.txt")
        stage = command(env, "git", "-C", str(repo), "write-tree")
        head = command(env, "git", "-C", str(repo), "rev-parse", "HEAD")
        (repo / "agent-output.txt").write_text("source conflict\n")
        term.press(b"m", lambda text: "1 conflicting paths" in text and "agent-output.txt" in text)
        assert (repo / "agent-output.txt").read_text() == "source conflict\n"
        (repo / "agent-output.txt").unlink()
        term.press(b"m", lambda text: "Apply fork-1 to main" in text and "+fork-result" in text)
        assert not (repo / "agent-output.txt").exists()
        term.press(b"\r", has("Keep reviewing"))
        assert "╭" in term.screen.text() and not (repo / "agent-output.txt").exists()
        term.press(click(term, "Apply 1 path"), has("Applied 1 paths"))
        assert (repo / "agent-output.txt").read_text() == "fork-result\n"
        assert command(env, "git", "-C", str(repo), "write-tree") == stage
        assert command(env, "git", "-C", str(repo), "rev-parse", "HEAD") == head
        assert worktree.exists()
        term.press(b"e", lambda text: "Export fork-1" in text and "+fork-result" in text)
        term.press(b"\r", has("Export as Git branch"))
        term.press(b"\r", has("Exported splay/fork-1"))
        assert command(env, "git", "-C", str(repo), "show", "splay/fork-1:agent-output.txt") == "fork-result\n"
        assert command(env, "git", "-C", str(repo), "show", "splay/fork-1:staging.txt") == "staging\n"
        term.press(b"\x1b", has("Native agy"))
        term.recover()
    finally:
        term.close()
    print("Automatic/manual checkpoints, historical isolated fork, cross-branch diff, conflict preview, Apply and Export passed")


def test_race_and_shell(env, folder):
    repo = make_repo(env, folder, "race")
    term = terminal(env, repo)
    try:
        term.wait(has("Native codex"))
        term.press(click(term, "menu", sidebar=True), has("Parallel Agent Race"))
        term.press(click(term, "Parallel Agent Race"), has("Space or click select"))
        term.press(b" \x1b[B \r", has("Initial prompt for the race"))
        term.press(b"same instructions\r", has("Race prompt: same instructions"))
        assert sum(pane["program"] in ("claude", "codex") for pane in rpc(env, "panes")) >= 3
        term.press(b"bell\r", has("Input bell"))
        term.press(ALT_RIGHT, lambda text: "Native claude" in text and "Race prompt: same instructions" in text)
        until(lambda: any(pane["program"] == "codex" and pane["activity"] == "attention" for pane in rpc(env, "panes")))
        active = next(pane for pane in rpc(env, "panes") if pane["program"] == "claude")
        term.press(b"permission\r", has("Do you want to proceed?"))
        term.press(ALT_LEFT, has("Native codex"))
        until(lambda: any(pane["branchId"] == active["branchId"] and pane["activity"] == "attention"
                          for pane in rpc(env, "panes")))
        term.recover()
    finally:
        term.close()

    shell = terminal(env, repo, "--task", "shell", "--agent", "shell")
    pid_file = Path(env["SPLAY_STATE_DIR"], "job.pid")
    try:
        shell.wait(lambda text: re.search(r"[#$] *$", text, re.MULTILINE) is not None)
        shell.press(b"printf '\\x53PLAY_REAL_SHELL\\n'\r", has("│SPLAY_REAL_SHELL"))
        shell.press(b"sleep 30\r", has("sleep 30"))
        shell.press(b"\x03", has("^C"))
        job = "process.on('SIGHUP',()=>{}); require('fs').writeFileSync(process.argv[1],String(process.pid)); setInterval(()=>{},1000);"
        os.write(shell.master, (shlex.join(["node", "-e", job, str(pid_file)]) + " &\r").encode())
        job_pid = until(lambda: pid_file.exists() and int(pid_file.read_text() or "0"))
        assert os.getpgid(job_pid) == job_pid, "Bash did not put the background job in a separate process group"
        shell.recover()
    finally:
        shell.close()
    print("Parallel interactive race, background bell and permission dialog, and actual Bash input and interrupt passed")
    return job_pid


def test_live_turns(env, folder):
    repo = make_repo(env, folder, "live-turns")
    term = terminal(env, repo, "--agent", "codex")
    try:
        term.wait(has("Native codex"))
        assert "? help" in term.screen.text()
        for expected, prompt in enumerate(("hello there", "long proof", "add fib"), start=1):
            term.press(f"ask {prompt}\r".encode(), has(f"Live reply {prompt}"))
            until(lambda: task_tip(env, repo)["depth"] == expected)
        term.press(ALT_UP, lambda text: "[Z3: add fib" in text and "Archived codex answer to add fib with code" in text
                   and "+export const fib" in text)
        term.press(b"d", lambda text: "+export const fib" in text and "Archived codex answer" not in text)
        term.press(b"d", has("Archived codex answer"))
        term.press(ALT_WHEEL_UP, lambda text: "[Z2: long proof]" in text and "Archived codex answer to long proof" in text
                   and "hello there" in text and "add fib" not in text)
        term.press(b"\x1b[6~", has("Proof row 52"))
        top = next(line.rsplit("│", 1)[-1].strip() for line in term.screen.text().splitlines() if "Proof row " in line)
        term.press(PAGE_UP, lambda text: "Proof row 1\n" in text and "Proof row 52" not in text)
        term.press(PAGE_DOWN, lambda text: top in text and "Proof row 52" in text)
        term.press(SHIFT_UP, has("Archived codex answer to hello there"))
        term.press(SHIFT_DOWN, lambda text: "[Z2: long proof]" in text and top in text and "Proof row 52" in text)
        term.press(ALT_WHEEL_DOWN, has("Archived codex answer to add fib"))
        term.press(ALT_DOWN, has("Live reply add fib"))
        os.write(term.master, b"\x1b\x1b")
        term.press(b"OA", has("[Z3: add fib"))
        term.press(CTRL_UP, has("[Z2: long proof]"))
        term.press(CTRL_UP, has("[Z1: hello there]"))
        term.press(b"b", has("Start a fork at Z1"))
        term.press(click(term, "New Antigravity session"), has("Native agy"))
        snapshot = rpc(env, "snapshot")
        workspace = next(item for item in snapshot["workspaces"] if item["root"] == str(repo))
        fork = next(branch for branch in snapshot["branches"] if branch["workspaceId"] == workspace["id"] and branch["name"] == "fork-1")
        assert not Path(fork["path"], "fib.js").exists()
        term.press(CTRL_LEFT, has("Live reply add fib"))
        term.press(CTRL_UP, has("[Z3: add fib"))
        term.press(SHIFT_RIGHT, has("[Z1: hello there]"))
        term.press(SHIFT_LEFT, has("[Z3: add fib"))
        term.press(b"\x1b", has("Live reply add fib"))
        term.press(CTRL_RIGHT, has("Native agy"))
        term.press(b"ask convergence theorem\r", has("Live reply convergence theorem"))
        until(lambda: task_tip(env, repo, branch=fork["id"])["depth"] == 2)
        term.press(CTRL_UP, has("Archived agy answer to convergence theorem"))
        term.press(b"\x1b", has("Live reply convergence theorem"))
        term.recover()
    finally:
        term.close()

    claude = terminal(env, repo, "--task", "claude", "--agent", "claude")
    try:
        claude.wait(has("Native claude"))
        claude.press(b"ask second provider\r", has("Live reply second provider"))
        until(lambda: task_tip(env, repo, "claude")["depth"] == 1)
        claude.press(CTRL_UP, has("Archived claude answer to second provider"))
        claude.press(b"\x1b", has("Live reply second provider"))
        claude.press(b"screen-only terminal anchor\r", has("Screen reply terminal anchor"))
        until(lambda: task_tip(env, repo, "claude")["depth"] == 2)
        claude.press(ALT_WHEEL_UP, lambda text: "[Z2: terminal anchor]" in text and "Screen reply terminal anchor" in text)
        claude.press(b"\x1b", has("Native claude"))
        claude.recover()
    finally:
        claude.close()
    print("Main-pane Z passed native Codex, agy, Claude, Option/Shift keys, Alt+wheel, exact Y and X depth, and a historical fork")


def test_historical_fork_context(env, folder):
    for agent in ("codex", "claude", "agy"):
        repo = make_repo(env, folder, f"fork-context-{agent}")
        term = terminal(env, repo, "--agent", agent)
        try:
            native = re.compile(rf"Native {agent} \d+x\d+ pid=(\d+)")
            term.wait(has(f"Native {agent}"))
            source_pid = native.search(term.screen.text())[1]
            recorded = []
            for prompt in ("add fib", "remember early answer", "replace fib"):
                term.press(f"ask {prompt}\r".encode(), has(f"Live reply {prompt}"))
                recorded.append(until(lambda: turn if (turn := task_tip(env, repo))["label"] == prompt else None))
            first, selected, future = recorded
            assert selected["changes"]["files"] == 0
            native_fork = agent != "agy"
            assert selected.get("native"), selected
            term.wait(lambda text: "+2" in text.splitlines()[0])
            snapshot = rpc(env, "snapshot")
            space = next(item for item in snapshot["workspaces"] if item["root"] == str(repo))
            main = next(branch for branch in snapshot["branches"] if branch["id"] == space["mainBranchId"])
            term.press(CTRL_UP, has(f"[Z{future['depth']}: replace fib]"))
            term.press(CTRL_UP, has(f"[Z{selected['depth']}: remember early answer]"))
            term.press(b"b", has(f"Start a fork at Z{selected['depth']}"))
            action = {"codex": "Continue with Codex", "claude": "Continue with Claude Code", "agy": "New Antigravity session"}[agent]
            if not native_fork:
                assert "Antigravity CLI has no historical cutoff" in term.screen.text()
            term.press(click(term, action), has("Native conversation loaded" if native_fork else "Native agy"))
            assert native.search(term.screen.text())[1] != source_pid
            fork = next(branch for branch in rpc(env, "snapshot")["branches"] if branch["workspaceId"] == space["id"]
                        and branch["id"] != main["id"])
            assert fork["forkTurnId"] == selected["id"] == fork["tipId"]
            assert Path(fork["path"], "fib.js").read_text().startswith("export const fib")
            assert Path(main["path"], "fib.js").read_text() == "future file state\nsecond line\n"

            launch_path = Path(env["SPLAY_STATE_DIR"], "native-resumes", fork["id"] + ".json")
            if native_fork:
                launch = json.loads(launch_path.read_text())
                session = fork["session"]
                assert session["id"] == launch["sessionId"] != selected["native"]["session"]["id"]
                assert session["cwd"] == fork["path"]
                archive = Path(session["path"]).read_text()
                assert "remember early answer" in archive and "add fib" in archive
                assert "replace fib" not in archive and "Splay fork context" not in archive
                if agent == "codex":
                    assert launch["args"][-2:] == ["resume", session["id"]]
                    assert "features.memories=false" in launch["args"]
                else:
                    settings, payload, *resume = launch["args"]
                    assert settings == "--settings" and resume == ["--resume", session["id"]]
                    assert launch["memory"] == "1"
                    notice, = json.loads(payload)["hooks"]["Notification"]
                    assert "permission_prompt" in notice["matcher"].split("|")
                    hook, = notice["hooks"]
                    assert hook["type"] == "command" and hook["async"]
                    _, relay, socket_path, branch_id, token = shlex.split(hook["command"])
                    assert Path(relay).name == "notification-hook.js"
                    assert Path(socket_path).resolve(strict=True) == Path(env["SPLAY_SOCKET"]).resolve(strict=True)
                    assert branch_id == fork["id"] and token
            else:
                assert "session" not in fork and not launch_path.exists()

            term.press(b"ask child continuation\r", has("Live reply child continuation"))
            until(lambda: task_tip(env, repo, branch=fork["id"])["label"] == "child continuation")
            child = task_tip(env, repo, branch=fork["id"])
            assert child["parentId"] == selected["id"] and child["depth"] == selected["depth"] + 1
            if native_fork:
                assert child.get("native"), (agent, child)
                assert child["native"]["session"]["id"] == fork["session"]["id"]
            assert task_tip(env, repo)["label"] == "replace fib"
            term.press(CTRL_LEFT, has("Live reply replace fib"))
            assert native.search(term.screen.text())[1] == source_pid
            term.press(b"ask source continuation\r", has("Live reply source continuation"))
            until(lambda: task_tip(env, repo)["label"] == "source continuation")
            assert task_tip(env, repo)["depth"] == future["depth"] + 1
            assert task_tip(env, repo, branch=fork["id"])["id"] == child["id"]
            if native_fork:
                sibling = rpc(env, "forkNative", {"branchId": main["id"], "turnId": selected["id"]})
                assert sibling["session"]["id"] != fork["session"]["id"]
                assert "source continuation" not in Path(sibling["session"]["path"]).read_text()
                Path(fork["path"], "child.txt").write_text("independent worktree\n")
                manual = rpc(env, "checkpoint", {"branchId": fork["id"], "label": "Manual child checkpoint"})
                assert manual["native"]["id"] == child["native"]["id"], manual
                nested = rpc(env, "forkNative", {"branchId": fork["id"], "turnId": manual["id"]})
                assert nested["session"]["id"] != fork["session"]["id"]
                assert Path(nested["path"], "child.txt").read_text() == "independent worktree\n"
                assert not Path(main["path"], "child.txt").exists()
                archive = Path(nested["session"]["path"]).read_text()
                assert "child continuation" in archive and "source continuation" not in archive
            term.recover()
        finally:
            term.close()
    print("Codex and Claude native historical forks, Antigravity code-only forks, and independent follow-up passed")


def test_agent_exit(env, folder):
    for agent, name in (("codex", "Codex"), ("claude", "Claude Code"), ("agy", "Antigravity")):
        repo = make_repo(env, folder, f"exit-{agent}")
        term = terminal(env, repo, "--agent", agent)
        try:
            term.wait(has(f"Native {agent}"))
            term.press(b"ask save before exit\r", has("Live reply save before exit"))
            turn = until(lambda: found if (found := task_tip(env, repo))["label"] == "save before exit" else None)
            branch_id = turn["branchId"]
            def branch():
                return next(item for item in rpc(env, "snapshot")["branches"] if item["id"] == branch_id)
            saved = branch()["session"]["id"]
            term.press(b"\x03", has("Native Ctrl+C"))
            assert branch()["program"] == agent
            term.press(b"/exit\r", has("shell"))
            until(lambda: branch()["program"] == "shell")
            term.press(b"printf 'shell lives\\n' > shell-test.txt && printf 'SHELL_%s\\n' READY\r", has("SHELL_READY"))
            assert Path(branch()["path"], "shell-test.txt").read_text() == "shell lives\n"
            mock_codex = shlex.quote(shutil.which("codex", path=env["PATH"]))
            term.press((mock_codex + " -s workspace-write\r").encode(), has("Native codex"))
            term.press(b"ask manual shell session\r", has("Live reply manual shell session"))
            term.press(b"/exit\r", lambda text: "Native codex" not in text and "shell" in text)
            assert branch()["session"]["id"] == saved and branch()["program"] == "shell"
            assert not any(item["label"] == "manual shell session" for item in rpc(env, "snapshot")["turns"])
            term.press(b"\x02", has(f"Resume {name}"))
            term.press(click(term, f"Resume {name}"), has("Ends the current terminal session"))
            term.press(b"\x1b[B\r", has("Native conversation loaded"))
            assert branch()["session"]["id"] == saved
            term.recover()
        finally:
            term.close()
    print("Agent exits returned to the worktree shell and preserved each provider's saved conversation", flush=True)


def test_fork_with_context(env, folder):
    repo = make_repo(env, folder, "context-forks")
    term = terminal(env, repo, "--agent", "codex")
    try:
        term.wait(has("Native codex"))
        turns = []
        for prompt in ("add fib", "early identifier", "replace fib"):
            term.press(f"ask {prompt}\r".encode(), has(f"Live reply {prompt}"))
            turns.append(until(lambda: found if (found := task_tip(env, repo))["label"] == prompt else None))
        _, selected, later = turns
        source = selected["branchId"]
        term.press(CTRL_UP, has(f"[Z{later['depth']}: replace fib]"))
        term.press(CTRL_UP, has(f"[Z{selected['depth']}: early identifier]"))
        term.press(b"b", lambda text: all(label in text for label in (
            "Continue conversation", "Fork with context", "New session")))
        term.press(click(term, "Antigravity with context"), has("Native conversation loaded"))
        snapshot = rpc(env, "snapshot")
        child = next(branch for branch in snapshot["branches"] if branch["fromBranchId"] == source)
        assert child["tipId"] == child["forkTurnId"] == selected["id"]
        assert sum(turn["workspaceId"] == selected["workspaceId"] for turn in snapshot["turns"]) == later["depth"] + 1
        for target in ("agy", "claude", "codex"):
            branch = child if target == "agy" else rpc(env, "forkWithContext", {
                "branchId": child["id"], "turnId": selected["id"], "agent": target,
            })
            if target == "agy":
                home = Path(env["ANTIGRAVITY_CLI_HOME"], "conversations")
                text = (home / (branch["session"]["id"] + ".db")).read_text()
            else:
                text = Path(branch["contextFile"] if target == "claude" else branch["session"]["path"]).read_text()
            assert "add fib" in text and "early identifier" in text and "replace fib" not in text
            assert text.count("early identifier") == 2  # Prompt and its recorded answer.
            assert Path(branch["path"], "fib.js").read_text().startswith("export const fib")
            assert branch["tipId"] == selected["id"]
        term.press(b"ask continue Antigravity\r", has("Live reply continue Antigravity"))
        tip = until(lambda: found if (found := task_tip(env, repo, branch=child["id"])).get("native")
                    and found["label"] == "continue Antigravity" else None)
        assert tip["parentId"] == selected["id"]
        latest = rpc(env, "forkNative", {"branchId": child["id"], "turnId": tip["id"]})
        assert latest["session"]["id"] != child["session"]["id"] and latest["tipId"] == tip["id"]
        assert task_tip(env, repo, branch=source)["id"] == later["id"]
        term.recover()
    finally:
        term.close()
    print("The three fork choices preserve exact Git and Q&A ancestry, including a latest native Antigravity fork", flush=True)


def test_legacy_context(env, folder):
    repo = make_repo(env, folder, "legacy-context")
    term = terminal(env, repo, "--agent", "codex")
    try:
        term.wait(has("Native codex"))
        source = task_tip(env, repo)["branchId"]
        failure = rpc(env, "checkpoint", {"branchId": source, "label": "Older failed invocation"})
        term.press(b"ask add fib\r", has("Live reply add fib"))
        early = until(lambda: found if (found := task_tip(env, repo))["label"] == "add fib" else None)
        term.press(b"ask replace fib\r", has("Live reply replace fib"))
        future = until(lambda: found if (found := task_tip(env, repo))["label"] == "replace fib" else None)
        legacy_failure(env, failure)
        legacy_preview(env, early)
        term.press(CTRL_UP, has(f"[Z{future['depth']}: replace fib]"))
        term.press(CTRL_UP, has(f"[Z{early['depth']}: add fib]"))
        term.press(b"b", has(f"Start a fork at Z{early['depth']}"))
        details = has("Agent request failed")
        term.press(click(term, "Antigravity with context"), details)
        assert "Review partial context" in term.screen.text() and "Prompt only" in term.screen.text()
        assert not any(b["fromBranchId"] == source for b in rpc(env, "snapshot")["branches"])
        term.press(click(term, "Transfer partial context to Antigravity"), has("Native conversation loaded"))
        snapshot = rpc(env, "snapshot")
        fork = next(b for b in snapshot["branches"] if b["fromBranchId"] == source)
        saved = Path(env["ANTIGRAVITY_CLI_HOME"], "conversations", fork["session"]["id"] + ".db").read_text()
        assert "Archived codex answer" in saved and "Earlier question that never reached the model" in saved
        assert not any(text in saved for text in ("replace fib", "Authentication required", "Preview"))
        assert fork["tipId"] == early["id"] and Path(fork["path"], "fib.js").read_text().startswith("export const fib")
        assert task_tip(env, repo)["id"] == future["id"]
        term.recover()
    finally:
        term.close()

    repo = make_repo(env, folder, "unrecoverable-context")
    term = terminal(env, repo, "--agent", "codex")
    try:
        term.wait(has("Native codex"))
        term.press(b"ask no archive\r", has("Live reply no archive"))
        turn = until(lambda: found if (found := task_tip(env, repo)).get("native") else None)
        Path(turn["dialogue"]["path"]).write_text("{invalid JSON")
        Path(turn["native"]["session"]["path"]).unlink()
        term.press(CTRL_UP, has(f"[Z{turn['depth']}: no archive]"))
        term.press(b"b", has("Start a fork"))
        term.press(click(term, "Antigravity with context"), has("Could not fork at Z1"))
        end = time.monotonic() + 4.4
        while time.monotonic() < end:
            term.next_output(0.1)
        message = term.screen.text()
        assert "Could not fork at Z1" in message and "Corrupted" in message and "Choose an earlier checkpoint" in message
        term.press(click(term, "Back to fork options"), has("New Antigravity session"))
        term.recover()
    finally:
        term.close()
    print("Legacy context fork recovered the original answer, required partial consent, and persisted actionable errors", flush=True)


def test_color_and_spaces(env, folder):
    repo = make_repo(env, folder, "studio")
    term = terminal(env, repo, track_colors=True)
    try:
        term.wait(has("Native codex"))
        term.press(b"ask color reply\r", has("Exact RGB and modifiers"))
        expected = "0;38;2;17;83;149;48;2;23;31;47;1;2;3;7;9;4:3;58;2;113;91;77"
        indexed = "0;38;5;112;48;5;234"
        assert term.screen.style_at("Exact RGB and modifiers") == expected
        assert term.screen.style_at("Indexed colors") == indexed
        until(lambda: task_tip(env, repo)["depth"] == 1)
        term.press(CTRL_UP, lambda text: "[Z1: color reply]" in text and "Indexed colors" in text)
        assert term.screen.style_at("Exact RGB and modifiers") == expected
        assert term.screen.style_at("Indexed colors") == indexed
        term.press(b"y", has("Copied reply"))
        assert base64.b64decode(re.findall(rb"\x1b\]52;c;([A-Za-z0-9+/=]+)\x07", term.output)[-1]) == (
            b"Exact RGB and modifiers\nIndexed colors")
        term.press(click(term, " + ", row=0), has("fresh space in this repo"))
        term.press(click(term, "Fork Branch"), has("Start a fork at Z1"))
        term.press(b"\r", has("Native codex"))
        state = rpc(env, "snapshot", {"metadata": True})
        fork = next(branch for branch in state["branches"] if branch["workspaceId"] == task_tip(env, repo)["workspaceId"]
                    and branch["name"] == "fork-1")
        assert "└─" in term.screen.text() and "+0 -0" not in term.screen.text()
        term.press(b"ask sample code\r", has("Live reply sample code"))
        until(lambda: task_tip(env, repo, branch=fork["id"])["depth"] == 2)
        assert any(branch["id"] == fork["id"] and branch["name"] == "sample-code" for branch in rpc(env, "snapshot")["branches"])
        term.press(CTRL_UP, lambda text: "Archived codex answer to sample code" in text and "const evidence = 42;" in text)
        term.press(b"c", lambda text: "const evidence = 42;" in text and "Archived codex answer" not in text)
        term.press(b"y", has("Copied code"))
        assert base64.b64decode(re.findall(rb"\x1b\]52;c;([A-Za-z0-9+/=]+)\x07", term.output)[-1]) == b"const evidence = 42;"
        term.press(b"c", has("Archived codex answer to sample code"))
        term.press(b"\x02", has("Rename branch"))
        term.press(click(term, "Rename branch"), has("Rename sample-code"))
        term.press(b"\x7f" * len("sample-code") + b"Proof experiment\r", has("Renamed to Proof experiment"))
        term.press(b"\x1b", has("Live reply sample code"))
        term.press(b"ask long proof\r", has("Live reply long proof"))
        until(lambda: task_tip(env, repo, branch=fork["id"])["depth"] == 3)
        term.press(CTRL_UP, has("Archived codex answer to long proof"))
        term.press(b"\x1b[6~", has("Proof row 52"))
        first = next(line.rsplit("│", 1)[-1].strip() for line in term.screen.text().splitlines() if "Proof row " in line)
        term.press(click(term, " + ", row=0), has("New Chat / Task"))
        term.press(click(term, "New Chat / Task"), has("next chat name"))
        term.press(b"Side scratch\r", lambda text: "● LIVE" in text and "Native codex" in text and "Side scratch" in text)
        assert task_tip(env, repo, "Side scratch")["depth"] == 0
        assert task_tip(env, repo, "Side scratch")["workspaceId"] != task_tip(env, repo)["workspaceId"]
        term.press(SPACE_UP, lambda text: "[Z3: long proof]" in text and first in text and "Proof experiment" in text)
        term.press(SPACE_DOWN, lambda text: "● LIVE" in text and "Native codex" in text and first not in text)
        term.press(b"\x02switch space\r", has("Type to filter"))
        term.press(b"sdscr", lambda text: "Side scratch" in text and "▏" in text)
        term.press(b"\r", lambda text: "● LIVE" in text and "Type to filter" not in text)
        task = next(item for item in rpc(env, "snapshot")["workspaces"] if item["name"] == "Side scratch")
        idle = rpc(env, "fork", {"branchId": task["mainBranchId"], "turnId": task["rootTurnId"]})
        term.press(b"\x02", has("Prune unused branches & checkpoints"))
        term.press(click(term, "Prune unused branches & checkpoints"), has("Prune this space"))
        assert Path(idle["path"]).is_dir()
        term.press(b"\x1b[B\r", has("Pruned 1 worktrees and 0 checkpoints"))
        assert not Path(idle["path"]).exists()
        term.recover()
    finally:
        term.close()
    print("Truecolor and attributes survived live PTY and history. OSC 52, code-only scrub, branch naming and W restoration passed.")


def test_management(env, folder):
    primary = make_repo(env, folder, "ops")
    secondary = make_repo(env, folder, "another repo")
    env = dict(env, SPLAY_STATE_DIR=str(Path(env["SPLAY_STATE_DIR"], "management")),
               SPLAY_SOCKET=str(Path(env["SPLAY_SOCKET"]).with_name("management.sock")))
    term = terminal(env, primary, track_colors=True)

    def run_command(query, expected):
        term.press(b"\x02", has("Type a command..."))
        term.press(query.encode() + b"\r", lambda text: expected in text and "Command Palette" not in text)

    def snapshot():
        return rpc(env, "snapshot", {"metadata": True})

    try:
        term.wait(has("Native codex"))
        assert term.screen.style_at("main") == "0;39;49;1;4"
        term.press(click(term, "? help"), lambda text: "Keyboard shortcuts" in text and "Right-click a row" in text)
        term.press(b"\x1b", has("Native codex"))
        task = snapshot()["workspaces"][0]
        root = next(branch for branch in snapshot()["branches"] if branch["id"] == task["mainBranchId"])

        term.press(click(term, "ops · 1 branch", button=2, sidebar=True),
                   lambda text: all(label in text for label in ("Rename", "New Branch", "Delete Space")))
        term.press(click(term, "Rename"), has("main▏"))
        term.press(b"\x7f" * 4 + b"Release notes\r", has("Renamed to Release notes"))
        assert snapshot()["workspaces"][0]["id"] == task["id"]
        assert snapshot()["workspaces"][0]["name"] == "Release notes"

        term.press(b"\x02", lambda text: all(title in text for title in (
            "Type a command...", "Branches (X)", "Spaces (W)", "Checkpoints & Diffs (Z)", "Session & View")))
        term.press(b"fork work\r", has("Start a fork at Z0"))
        term.press(click(term, "New Antigravity session"), has("Native agy"))
        fork = next(branch for branch in snapshot()["branches"] if branch["fromBranchId"] == root["id"])
        term.press(click(term, "fork-1", button=2, sidebar=True), has("Diff / Apply"))
        term.press(click(term, "Rename"), has("fork-1▏"))
        term.press(b"\x7f" * 6 + b"Preview\r", has("Renamed to Preview"))

        run_command("switch branch ag", "Switch branch agent")
        term.press(click(term, "New Claude Code session"), has("Ends the current terminal session"))
        term.press(b"\x1b[B\r", has("Native claude"))
        term.press(b"edit draft\r", has("Input edit draft"))
        assert Path(fork["path"], "agent-output.txt").read_text() == "draft\n"
        term.wait(lambda text: any("Preview" in line[:SIDEBAR] and line[:SIDEBAR].endswith("+1  │")
                                   for line in text.splitlines()[1:]))

        term.press(click(term, "Preview", button=2, sidebar=True), has("Delete branch"))
        term.press(click(term, "Delete branch"), has("Keep branch"))
        term.press(b"\r", has("Native claude"))
        assert Path(fork["path"]).exists()
        run_command("delete branch", "Keep branch")
        term.press(b"\x1b[B\r", lambda text: "Deleted branch Preview" in text and "Native codex" in text)
        assert not Path(fork["path"]).exists() and Path(root["path"]).exists()
        assert all(pane["branchId"] != fork["id"] for pane in rpc(env, "panes"))

        native_codex = re.compile(r"Native codex \d+x\d+ pid=\d+")
        current_pane = native_codex.search(term.screen.text()).group()
        run_command("attach another", "Repository path")
        term.press(str(secondary).encode() + b"\r", lambda text: "another repo · 1 branch" in text and
                   (pane := native_codex.search(text)) and pane.group() != current_pane)
        term.press(click(term, "ops · 1 branch", button=2, sidebar=True), has("Delete Space"))
        term.press(click(term, "Delete Space"), has("Keep space"))
        term.press(b"\x1b[B\r", lambda text: "Deleted space Release notes" in text and "Native codex" in text)
        assert not Path(root["path"]).exists()
        assert all(pane["branchId"] != root["id"] for pane in rpc(env, "panes"))
        assert len(snapshot()["workspaces"]) == 1
        assert not (primary / "agent-output.txt").exists()

        run_command("delete space", "Keep space")
        term.press(b"\x1b[B\r", has("Attach a repository to start a space"))
        assert snapshot()["workspaces"] == []
        term.recover()
    finally:
        term.close()
        if Path(env["SPLAY_SOCKET"]).exists():
            rpc(env, "shutdown")
    print("Command palette, sidebar context menus, rename, agent switch, deletion, and empty space recovery passed")


def test_tree_and_background(env, folder):
    repo = make_repo(env, folder, "lineage")
    state = Path(env["SPLAY_STATE_DIR"], "lineage")
    config = state / "config" / "splay" / "config.json"
    env = dict(env, SPLAY_STATE_DIR=str(state), XDG_CONFIG_HOME=str(state / "config"),
               SPLAY_SOCKET=str(Path(env["SPLAY_SOCKET"]).with_name("lineage.sock")))
    command(env, "node", str(SPLAY), "--worktree", str(repo))
    workspace = rpc(env, "snapshot", {"metadata": True})["workspaces"][0]

    def fork(branch, turn, name):
        return rpc(env, "fork", {"branchId": branch, "turnId": turn, "name": name})["id"]

    def checkpoint(branch, label):
        return rpc(env, "checkpoint", {"branchId": branch, "label": label})

    def launch(*args, colors=None):
        return terminal(env, repo, *args, track_colors=True, colors=colors)

    def background(term, text):
        style = term.screen.style_at(text)
        color = re.search(r";48;2;(\d+);(\d+);(\d+)(?:;|$)", style)
        assert color, style
        return tuple(map(int, color.groups()))

    try:
        root = workspace["mainBranchId"]
        parent = fork(root, workspace["rootTurnId"], "parent")
        fork(root, workspace["rootTurnId"], "side")
        parent_tip = checkpoint(parent, "Parent checkpoint")["id"]
        fork(parent, parent_tip, "other-child")
        middle = fork(parent, parent_tip, "ddd")
        origin = checkpoint(middle, "Fork origin")
        leaf = fork(middle, origin["id"], "fork-3")
        leaf_tip = checkpoint(leaf, "Leaf checkpoint")["id"]
        deep = fork(leaf, leaf_tip, "deep-branch")
        deep_tip = checkpoint(deep, "Deep checkpoint")["id"]
        fork(deep, deep_tip, "deep-final")
        worktree = next(branch["path"] for branch in rpc(env, "snapshot", {"metadata": True})["branches"]
                        if branch["id"] == middle)
        Path(worktree, "base.txt").write_text("bounded cache\n")
        # Reuse the edit checkpoint if the worktree watcher already created it.
        edited = rpc(env, "capture", {"branchId": middle})
        assert edited["id"] != origin["id"] and edited["changes"]["files"] == 1

        term = launch()
        try:
            term.wait(has("Ready"))
            assert term.screen.style_at("Ready") == "0;39;49"
            assert not config.exists()

            def branch_row(name):
                return next(y for y, line in enumerate(term.screen.text().splitlines()) if name in line[:SIDEBAR])

            term.press(click(term, "deep-final", sidebar=True), has("deep-final"))
            y = branch_row("deep-branch")
            assert [term.screen.cells[r][8] for r in range(y, y + 4)] == ["├", "│", "│", "└"], term.screen.text()
            assert all(term.screen.styles[r][8] == "0;33;49" for r in range(y, y + 4))
            term.wait(has("Ready"))

            term.resize(COLS, 18)
            term.wait(has("worktrees"))
            term.press(b"\x1b[<65;10;12M" * 3, lambda text: any("deep-final" in row[:SIDEBAR]
                       for row in text.splitlines()[1:]))
            y = branch_row("deep-branch")
            assert [term.screen.cells[r][8] for r in range(y, y + 3)] == ["├", "│", "└"], term.screen.text()
            term.resize(COLS, ROWS)
            term.wait(lambda text: any("fork-3" in row[:SIDEBAR] for row in text.splitlines()[1:]))

            term.press(click(term, "fork-3", sidebar=True), has("from " + origin["oid"][:6]))
            term.wait(has("Ready"))
            amber = "0;33;49"
            normal = "0;39;49"

            def stroke(y, x, glyph, color):
                assert term.screen.cells[y][x] == glyph, term.screen.text()
                assert term.screen.styles[y][x] == color, term.screen.styles[y][x]

            p = branch_row("parent")
            sibling = branch_row("other-child")
            ddd = branch_row("ddd")
            leaf = branch_row("fork-3")
            stroke(p - 1, 2, "│", amber)
            stroke(p, 2, "├", amber)
            stroke(sibling, 4, "├", amber)
            stroke(sibling, 5, "─", normal)
            for y in (p + 1, p + 2, sibling + 1, sibling + 2):
                stroke(y, 4, "│", amber)
                stroke(y, 2, "│", normal)
            stroke(ddd, 4, "└", amber)
            stroke(ddd + 1, 6, "│", amber)
            stroke(ddd + 2, 6, "│", amber)
            stroke(leaf, 6, "└", amber)
            for y in (leaf, leaf + 1, leaf + 2):
                stroke(y, 2, "│", normal)
                assert not any(char in ".…" for char in term.screen.cells[y][:8])

            term.press(b"\x02", has("Type a command..."))
            term.press(b"background", has("Toggle transparent background"))
            term.press(b"\r", has("Solid background"))
            assert term.screen.style_at("Ready").endswith(";48;2;25;27;30")
            assert term.screen.style_at("Native codex").endswith(";48;2;49;27;11")
            assert json.loads(config.read_text())["background"] == "opaque"
            term.recover()
        finally:
            term.close()

        term = launch()
        try:
            term.wait(has("Ready"))
            assert term.screen.style_at("Ready").endswith(";48;2;25;27;30")
            term.press(b"\x02", has("Type a command..."))
            term.press(b"background\r", has("Transparent background"))
            assert term.screen.style_at("Ready").endswith(";49")
            assert json.loads(config.read_text())["background"] == "transparent"
            term.recover()
        finally:
            term.close()

        term = launch(colors=("#dedbd6", "#151719"))
        try:
            term.wait(lambda text: "Ready" in text and term.screen.style_at("spaces").startswith("0;38;2;"))
            assert term.screen.style_at("Ready") == "0;39;49"
            assert term.screen.style_at("spaces").endswith(";49;1")
            assert term.screen.style_at("Native codex").endswith(";48;2;49;27;11")
            red, green, blue = background(term, "[Diffs]")
            assert red > green > blue
            term.press(click(term, "ddd", sidebar=True), has("Ready"))
            term.press(b"\x07", lambda text: "+bounded cache" in text and "-baseline" in text)
            assert term.screen.style_at("checkpoints") == "0;39;49"
            red, green, blue = background(term, "+bounded cache")
            assert green > max(red, blue)
            red, green, blue = background(term, "-baseline")
            assert red > max(green, blue)
            term.press(b"\x07", has("Ready"))
            term.recover()
        finally:
            term.close()

        term = launch("--opaque", colors=("rgb:2727/2929/2b2b", "#fafafa"))
        try:
            term.wait(has("Ready"))
            assert term.screen.style_at("Ready") == "0;39;48;2;250;250;250"
            term.press(b"theme\r", has("Native theme #27292b #fafafa"))
            term.press(b"\x02", has("Command Palette"))
            panel = background(term, "Command Palette")
            composer = background(term, "Type a command...")
            assert 250 > panel[0] > panel[1] > panel[2]
            assert all(fill < backdrop for fill, backdrop in zip(composer, panel))
            assert background(term, "Fork worktree") == composer
            term.press(b"\x1b", lambda screen: "Command Palette" not in screen)
            assert json.loads(config.read_text())["background"] == "transparent"
            term.recover()
        finally:
            term.close()
    finally:
        rpc(env, "shutdown")
    print("Worktree lineage, historical origin, native transparency, and persisted background controls passed")


def test_activation(env, folder, shell_job):
    repo = make_repo(env, folder, "activation")
    term = terminal(env, repo, "--agent", "codex")
    try:
        term.wait(has("Native codex"))
        term.press(b"seed-old-log\r", has("Seeded native history"))
        term.recover()
    finally:
        term.close()
    native_repo = make_repo(env, folder, "native-restart")
    native = terminal(env, native_repo, "--agent", "codex")
    try:
        native.wait(has("Native codex"))
        native.press(b"ask save native session\r", has("Live reply save native session"))
        saved = until(lambda: turn if (turn := task_tip(env, native_repo)).get("native") else None)
        native.recover()
    finally:
        native.close()
    linked = shutil.which("splay", path=env["PATH"])
    launcher = [linked] if linked and Path(linked).resolve() == SPLAY.resolve() else ["node", str(SPLAY)]
    command(env, *launcher, "--shutdown")

    def job_stopped():
        result = subprocess.run(["ps", "-p", str(shell_job), "-o", "state="], capture_output=True, text=True, check=False)
        return result.returncode != 0 or result.stdout.lstrip().startswith("Z")

    until(job_stopped)
    reopened = terminal(env, repo)
    try:
        reopened.wait(lambda text: "Native codex" in text and "● LIVE" in text)
        until(lambda: task_tip(env, repo)["depth"] == 1, timeout=15)
        reopened.press(CTRL_UP, has("Archived codex answer to earlier question"))
        reopened.recover()
    finally:
        reopened.close()
    restarted = terminal(env, native_repo)
    try:
        restarted.wait(has("Native conversation loaded"))
        assert task_tip(env, native_repo)["id"] == saved["id"]
        restarted.press(b"ask after restart\r", has("Live reply after restart"))
        continued = until(lambda: turn if (turn := task_tip(env, native_repo))["label"] == "after restart" else None)
        assert continued["parentId"] == saved["id"] and continued["native"]["session"]["id"] == saved["native"]["session"]["id"]
        restarted.recover()
    finally:
        restarted.close()
    print("Shutdown reaped a detached job group, and restart recovered both a legacy Q&A and an identified native session")


def frame_latency(sample, inputs, frames):
    assert 0 < sample.number <= len(frames), f"Missing trace for frame {sample.number} after {sample.keys!r}"
    inputs_seen, started, flushed, cpu_us = frames[sample.number - 1]
    assert 0 < inputs_seen <= len(inputs), f"Invalid input count for frame {sample.number}"
    # One escape sequence can span multiple stdin chunks. Start at its first byte.
    index = bisect_left(inputs, sample.sent_at, hi=inputs_seen)
    assert index < inputs_seen, f"Frame {sample.number} has no input after {sample.keys!r} was sent"
    received = inputs[index]
    assert sample.sent_at <= received <= started <= min(flushed, sample.read_at), (
        f"Inconsistent timestamps for frame {sample.number} after {sample.keys!r}"
    )
    # The PTY reader can wake before the writer samples the return of write().
    return ((received - sample.sent_at) / 1e6, (flushed - received) / 1e6,
            (sample.read_at - sample.sent_at) / 1e6, (sample.read_at - started) / 1e6, cpu_us / 1000)


def summarize_latency(values):
    ordered = sorted(values)
    return Latency(*(ordered[math.ceil(len(ordered) * percentile) - 1] for percentile in (0.50, 0.95, 0.99, 1)))


def latency_failures(internal, wall, gate):
    failures = []
    if gate == "hosted":
        if internal.p99 >= FRAME_LIMIT_MS:
            failures.append(f"Splay p99 {internal.p99:.2f} ms (requires < {FRAME_LIMIT_MS} ms)")
    elif internal.maximum >= FRAME_LIMIT_MS:
        failures.append(f"Splay max {internal.maximum:.2f} ms (requires < {FRAME_LIMIT_MS} ms)")
    if gate == "max" and wall.maximum >= FRAME_LIMIT_MS:
        failures.append(f"PTY max {wall.maximum:.2f} ms (requires < {FRAME_LIMIT_MS} ms)")
    if gate in ("p99", "hosted") and wall.p99 >= FRAME_LIMIT_MS:
        failures.append(f"PTY p99 {wall.p99:.2f} ms (requires < {FRAME_LIMIT_MS} ms)")
    if gate == "hosted" and wall.p95 >= HOSTED_P95_LIMIT_MS:
        failures.append(f"PTY p95 {wall.p95:.2f} ms (requires < {HOSTED_P95_LIMIT_MS} ms)")
    return failures


def test_benchmark_gates():
    fast = summarize_latency([1] * 100)
    one_slow = summarize_latency([1] * 99 + [16])
    several_slow = summarize_latency([1] * 98 + [16] * 2)
    assert not latency_failures(one_slow, one_slow, "hosted")
    assert latency_failures(one_slow, fast, "max") == ["Splay max 16.00 ms (requires < 16 ms)"]
    assert latency_failures(several_slow, fast, "hosted") == ["Splay p99 16.00 ms (requires < 16 ms)"]
    assert latency_failures(fast, one_slow, "max") == ["PTY max 16.00 ms (requires < 16 ms)"]
    assert latency_failures(fast, summarize_latency([1] * 94 + [10] * 6), "hosted") == [
        "PTY p95 10.00 ms (requires < 10 ms)"
    ]
    assert latency_failures(fast, several_slow, "hosted") == ["PTY p99 16.00 ms (requires < 16 ms)"]
    event = FrameSample(b"\x1b[A", 1, 0, 7_000_000)
    # An earlier unrelated input and a later chunk of the same key cannot move its start.
    assert frame_latency(event, [-1, 1_000_000, 2_000_000], [[3, 5_000_000, 8_000_000, 1000]]) == (1, 7, 7, 2, 1)


def benchmark(env, info, gate, input_hz):
    assert info["turns"] == 600 and info["lines"] == 50000
    trace = Path(env["SPLAY_STATE_DIR"], "benchmark-frames.json")
    preload = "--require=" + json.dumps(str(ROOT / "test/benchmark-clock.cjs"))
    options = f"{env.get('NODE_OPTIONS', '')} {preload}".strip()
    term = terminal(dict(env, NODE_OPTIONS=options, SPLAY_BENCHMARK_TRACE=str(trace)), info["repos"][0]["directory"])
    term.input_interval_ns = 1_000_000_000 // input_hz if input_hz else 0

    def sample(keys, predicate):
        term.press(keys, predicate)
        return FrameSample(keys, term.screen.completed_frames, term.last_input_ns, term.last_frame_ns)

    try:
        started = term.wait(has("Native codex"))
        term.press(b"\x07", ready("Z119  R1B0T119"))
        term.press(b"l", has("fixture tool output line 00001"))
        log_samples = [
            sample(WHEEL_DOWN if i % 2 == 0 else WHEEL_UP,
                   lambda text, expected=4 if i % 2 == 0 else 1: any(
                       line.rsplit("│", 1)[-1].strip().startswith(f"fixture tool output line {expected:05}")
                       for line in text.splitlines()[2:4]))
            for i in range(400)
        ]
        term.press(b"\x07", has("Native codex"))
        term.press(b"\x07", ready("Z119  R1B0T119"))
        samples = []
        for repo in range(1, 3):
            if repo == 2:
                term.press(b"\x1b2", has("● LIVE"))
                term.press(b"\x07", ready("Z119  R2B0T119"))
            for branch, depth_count in enumerate(info["repos"][repo - 1]["depths"]):
                if branch:
                    samples.append(sample(ALT_RIGHT, ready(f"Z{depth_count}  R{repo}B{branch}T{depth_count:03}")))
                for depth in range(depth_count - 1, 0, -1):
                    samples.append(sample(b"k", ready(f"Z{depth}  R{repo}B{branch}T{depth:03}")))
                for depth in range(2, depth_count + 1):
                    samples.append(sample(b"j", ready(f"Z{depth}  R{repo}B{branch}T{depth:03}")))
            term.press(ALT_LEFT * 2, ready(f"Z80  R{repo}B0T080"))
            for depth in range(81, 120):
                samples.append(sample(b"j", ready(f"Z{depth}  R{repo}B0T{depth:03}")))
        term.press(b"\x07", has("Native codex"))
        states = [term.screen.text().split("pid=", 1)[1].split()[0]]
        for _ in range(2):
            term.press(ALT_RIGHT, lambda text: "Native codex" in text and not any("pid=" + pid in text for pid in states))
            states.append(term.screen.text().split("pid=", 1)[1].split()[0])
        inputs = [(ALT_LEFT, 1), (ALT_LEFT, 0), (ALT_RIGHT, 1), (ALT_RIGHT, 2)] * 30
        panes = [sample(key, has(f"pid={states[index]}")) for key, index in inputs]
        main_z = []
        for repo, fixture in enumerate(info["repos"], start=1):
            if repo == 1:
                term.press(b"\x1b1", ready("Z119  R1B0T119"))
                term.press(b"\x07", lambda text: "● LIVE" in text and "Native codex" in text)
            else:
                term.press(b"\x1b2", has(f"pid={states[2]}"))
                term.press(click(term, "main", row=0), has(f"pid={states[0]}"))
            for branch, count in enumerate(fixture["depths"]):
                def active(depth):
                    label = f"R{repo}B{branch}T{depth:03}"
                    return lambda text: all(marker in text for marker in (f"[Z{depth}: {label}", f"Response for {label}", "diff --git"))
                main_z.append(sample(CTRL_RIGHT if branch else CTRL_UP, active(count)))
                for depth in range(count - 1, 0, -1):
                    main_z.append(sample(CTRL_UP, active(depth)))
                for depth in range(2, count + 1):
                    main_z.append(sample(CTRL_DOWN, active(depth)))
        for repo in (1, 2):
            term.press(f"\x1b{repo}".encode(), has(f"Response for R{repo}B2T080"))
        # Use 100 samples so p99 can distinguish one tail frame from a repeated miss.
        spaces = [sample(f"\x1b{repo}".encode(), has(f"Response for R{repo}B2T080")) for repo in (1, 2) * 50]
        term.press(b"\x1b", has("Native codex"))
        term.recover()
        assert trace.is_file(), "The benchmark client did not write its frame timing trace"
        timings = json.loads(trace.read_text())
        failures = []
        slow_frames = []
        cadence = f"{input_hz} Hz input" if input_hz else "unrestricted input"
        wall_gate = f"{gate} < {FRAME_LIMIT_MS} ms" if gate != "hosted" else (
            f"p95 < {HOSTED_P95_LIMIT_MS} ms and p99 < {FRAME_LIMIT_MS} ms"
        )
        internal_gate = "p99" if gate == "hosted" else "max"
        print(f"Navigation gates at {cadence}. Splay key-to-flush {internal_gate} < {FRAME_LIMIT_MS} ms. "
              f"PTY wall clock {wall_gate}.", flush=True)
        for title, values in (("Z drawer navigation", samples), ("Main-pane Z navigation", main_z),
                              ("Live PTY branch switch", panes), ("W space switch", spaces), ("50k log scroll", log_samples)):
            internal_ms, wall_ms = [], []
            for value in values:
                delivery, internal, wall, output, cpu = frame_latency(value, timings["inputs"], timings["frames"])
                internal_ms.append(internal)
                wall_ms.append(wall)
                if max(internal, wall) >= FRAME_LIMIT_MS:
                    slow_frames.append((max(internal, wall), title, value.keys, delivery, internal, wall, output, cpu))
            summaries = [summarize_latency(durations) for durations in (internal_ms, wall_ms)]
            for kind, durations, summary in zip(("Splay key to flush", "PTY wall clock"), (internal_ms, wall_ms), summaries):
                print(f"{title} · {kind} ({len(durations)} samples) p50={summary.p50:.2f} ms "
                      f"p95={summary.p95:.2f} ms p99={summary.p99:.2f} ms max={summary.maximum:.2f} ms "
                      f"under16={sum(value < FRAME_LIMIT_MS for value in durations)}/{len(durations)}", flush=True)
                if gate == "hosted" and summary.maximum >= FRAME_LIMIT_MS:
                    warning = "::warning::" if env.get("GITHUB_ACTIONS") == "true" else "Warning: "
                    print(f"{warning}{title} · {kind} max {summary.maximum:.2f} ms misses the "
                          f"< {FRAME_LIMIT_MS} ms navigation target", flush=True)
            failures.extend(f"{title}: {failure}" for failure in latency_failures(*summaries, gate))
        for _, title, keys, delivery, internal, wall, output, cpu in sorted(slow_frames, reverse=True)[:12]:
            print(f"Slow {title} {keys!r} · PTY {wall:.2f} ms, input delivery {delivery:.2f} ms, "
                  f"Splay key to flush {internal:.2f} ms ({cpu:.2f} ms CPU), "
                  f"write start to PTY read {output:.2f} ms", flush=True)
        assert not failures, "\n".join(failures)
        print(f"Warm daemon to first native terminal: {(started - term.started) / 1e6:.2f} ms")
    finally:
        term.close()


def live(env, folder, providers):
    for provider in providers:
        repo = make_repo(env, folder, "live-" + provider)
        term = terminal(env, repo, "--agent", provider, track_colors=True)
        marks = {
            "codex": re.compile(r"Codex|Trust this|trust the"),
            "agy": re.compile(r"Antigravity|Trust this|trust the"),
            "claude": re.compile(r"Claude Code|Welcome to Claude|Claude account"),
        }[provider]

        def native(text):
            return any(marks.search(line[SIDEBAR:]) for line in text.splitlines()[1:])

        try:
            term.wait(native, timeout=15)
            foreground = re.compile(r"(?:^|;)(38;2;\d+;\d+;\d+|38;5;\d+|9[0-7]|3[0-7])(?:;|$)")
            def native_palette():
                return {match[1] for y, row in enumerate(term.screen.styles[1:-1], start=1)
                        for x, style in enumerate(row[SIDEBAR:], start=SIDEBAR) if term.screen.cells[y][x].strip()
                        for match in [foreground.search(style)] if match}
            colors = until(native_palette, timeout=6)
            term.resize(97, 30)
            term.wait(native, timeout=12)
            panes = rpc(env, "panes")
            assert any(p["program"] == provider and p["activity"] != "exited" for p in panes)
            term.recover()
            print(f"Live {provider} rendered {len(colors)} non-default foreground colors "
                  f"({sum(color.startswith('38;2;') for color in colors)} RGB) and resized cleanly", flush=True)
        finally:
            term.close()


def live_fork(env, folder, provider, inference_count=None, context_target=None, legacy=False):
    repo = make_repo(env, folder, "native-" + provider)
    term = terminal(env, repo, "--agent", provider)
    early = "SPLAY_EARLY_" + uuid4().hex[:12]
    later = "SPLAY_LATER_" + uuid4().hex[:12]
    target = context_target or provider
    names = {"codex": "Codex", "agy": "Antigravity", "claude": "Claude Code"}

    def drain_ready_frames(seconds=1):
        end = time.monotonic() + seconds
        while time.monotonic() < end:
            term.next_output(0.1)

    def assert_conversation_parent(turn, ancestor):
        turns = {item["id"]: item for item in rpc(env, "snapshot", {"metadata": True})["turns"]}
        intermediate = []
        while turn["parentId"] and turn["parentId"] != ancestor["id"]:
            turn = turns[turn["parentId"]]
            intermediate.append(turn)
        assert turn["parentId"] == ancestor["id"] and not any(item.get("dialogue") for item in intermediate), intermediate

    def wait_for_input(agent=provider):
        trust = r"trust and continue|yes, i trust|yes, proceed"
        def ready(text):
            body = "\n".join(line[SIDEBAR:] for line in text.splitlines()[1:])
            if agent == "codex":
                return "› Ask Codex" in body
            return re.search(r"(?m)^\s*[›❯>]\s(?!\d+[.)])", body) and "Resume Session" not in body
        term.wait(lambda text: ready(text) or re.search(trust, text, re.IGNORECASE), timeout=30)
        drain_ready_frames()
        if re.search(trust, term.screen.text(), re.IGNORECASE):
            os.write(term.master, b"\r")
            term.wait(lambda text: ready(text) and not re.search(trust, text, re.IGNORECASE), timeout=30)
        drain_ready_frames()

    def ask(branch, prompt, agent=provider):
        previous = task_tip(env, repo, branch=branch)["id"]
        os.write(term.master, b"\x1b[200~" + prompt.encode() + b"\x1b[201~")
        term.wait(has(prompt[:30]), timeout=15)
        # Drain the external PTY and let the native input settle before Enter.
        drain_ready_frames()
        os.write(term.master, b"\r")

        def recorded():
            term.next_output(0.1)
            turn = task_tip(env, repo, branch=branch)
            if turn["id"] != previous and turn.get("dialogue"):
                archive = json.loads(Path(turn["dialogue"]["path"]).read_text())
                if archive["prompt"] == prompt and turn.get("native"):
                    return turn, archive["reply"]
            return None

        try:
            return until(recorded, timeout=90)
        except AssertionError as error:
            tip = task_tip(env, repo, branch=branch)
            screen = "\n".join(line for line in term.screen.text().splitlines() if "│" in line and line.split("│", 1)[1].strip())
            raise AssertionError(f"{agent} did not verify the submitted prompt at Z{tip['depth']}: {tip['label']}\n{screen[-2200:]}") from error

    def exit_and_resume(expected):
        branch_id = expected["id"]
        def branch():
            return next(item for item in rpc(env, "snapshot", {"metadata": True})["branches"] if item["id"] == branch_id)
        session_id = branch()["session"]["id"]
        before = inference_count() if inference_count else None
        # Codex treats a rapid burst as pasted text and skips its slash command picker.
        for key in b"/exit":
            os.write(term.master, bytes([key]))
            drain_ready_frames(0.08)
        term.press(b"\r", lambda text: any("shell · " in row[:SIDEBAR] for row in text.splitlines()))
        until(lambda: branch()["program"] == "shell")
        assert branch()["session"]["id"] == session_id
        command = f"test \"$PWD\" = {shlex.quote(expected['path'])} && printf 'SPLAY_SHELL_%s\\n' OK\r"
        term.press(command.encode(), has("SPLAY_SHELL_OK"))
        term.press(b"\x02", has(f"Resume {names[provider]}"))
        term.press(click(term, f"Resume {names[provider]}"), has("Ends the current terminal session"))
        os.write(term.master, b"\x1b[B\r")
        wait_for_input()
        until(lambda: branch()["program"] == provider)
        assert branch()["session"]["id"] == session_id
        if inference_count:
            assert inference_count() == before, "Exiting and resuming sent a model request"
        print(f"Live {provider}: shell commands ran in the worktree and Resume reopened the saved conversation", flush=True)

    try:
        wait_for_input()
        snap = rpc(env, "snapshot")
        workspace = next(item for item in snap["workspaces"] if item["root"] == str(repo))
        source = next(item for item in snap["branches"] if item["id"] == workspace["mainBranchId"])
        path = Path(source["path"], "fixture.txt")
        path.write_text("early\n")
        predecessor = rpc(env, "checkpoint", {"branchId": source["id"], "label": "Early file state"})
        prompt = f"Remember EARLY={early}. Reply RECORDED-EARLY. No tools."
        if legacy:
            prompt += " Also make up a random identifier that starts with SPLAY_REPLY_ followed by exactly 12 lowercase hexadecimal characters."
        first, original_answer = ask(source["id"], prompt)
        answer_only = re.search(r"SPLAY_REPLY_[a-f0-9]{12}\b", original_answer) if legacy else None
        if legacy:
            assert answer_only and answer_only[0] not in prompt, original_answer
        path.write_text("later\n")
        rpc(env, "checkpoint", {"branchId": source["id"], "label": "Later file state"})
        future, _ = ask(source["id"], f"Remember LATER={later}. Reply RECORDED-LATER. No tools.")
        if legacy:
            legacy_failure(env, predecessor)
            legacy_preview(env, first)
        term.press(CTRL_UP, has(f"[Z{future['depth']}: Remember"))
        term.press(CTRL_UP, has(f"[Z{first['depth']}: Remember"))
        term.press(b"b", has(f"Start a fork at Z{first['depth']}"))
        action = f"{names[target]} with context" if context_target else (
            "New Antigravity session" if provider == "agy" else f"Continue with {names[provider]}")
        before_fork = inference_count() if inference_count else None
        os.write(term.master, click(term, action))
        if legacy:
            term.wait(has("Agent request failed"), timeout=30)
            assert not any(b["fromBranchId"] == source["id"] for b in rpc(env, "snapshot")["branches"])
            os.write(term.master, click(term, f"Transfer partial context to {names[target]}"))

        def child_branch():
            term.next_output(0.1)
            return next((item for item in rpc(env, "snapshot")["branches"] if item["workspaceId"] == workspace["id"]
                         and item["id"] != source["id"]), None)

        branch = until(child_branch, timeout=30)
        term.wait(lambda text: "Start a fork" not in text and "● LIVE" in text, timeout=20)
        wait_for_input(target)
        assert branch["forkTurnId"] == first["id"] and Path(branch["path"], "fixture.txt").read_text() == "early\n"
        assert path.read_text() == "later\n" and task_tip(env, repo, branch=branch["id"])["id"] == first["id"]
        if not context_target and provider != "agy":
            assert branch["session"]["id"] != first["native"]["session"]["id"]
        if inference_count:
            assert inference_count() == before_fork, "Fork launch sent a model request"
        recall = "Recall EARLY and LATER from chat only. Missing = UNKNOWN. No tools."
        if legacy:
            recall += " Include the exact SPLAY_REPLY_ identifier from your earlier reply."
        child, reply = ask(branch["id"], recall, target)
        assert later not in reply, reply
        assert (early in reply) == (context_target is not None or provider != "agy"), reply
        if answer_only:
            assert answer_only[0] in reply, reply
        assert_conversation_parent(child, first)
        term.press(CTRL_LEFT, has("RECORDED-LATER"))
        original, reply = ask(source["id"], recall)
        assert early in reply and later in reply, reply
        if answer_only:
            assert answer_only[0] in reply, reply
        assert_conversation_parent(original, future)
        assert task_tip(env, repo, branch=branch["id"])["id"] == child["id"]
        exit_branch = source
        if not context_target and provider != "agy":
            before_forks = inference_count() if inference_count else None
            native_ids = {source_turn["native"]["session"]["id"] for source_turn in (first, child)}
            for name, parent, turn, code in (
                ("Sibling fork", source, first, "early\n"),
                ("Middle fork", source, future, "later\n"),
                ("Latest fork", source, original, "later\n"),
                ("Nested fork", branch, child, "early\n"),
            ):
                extra = rpc(env, "forkNative", {"branchId": parent["id"], "turnId": turn["id"], "name": name})
                assert extra["forkTurnId"] == turn["id"] and extra["session"]["id"] not in native_ids, extra
                native_ids.add(extra["session"]["id"])
                assert Path(extra["path"], "fixture.txt").read_text() == code
            assert task_tip(env, repo, branch=source["id"])["id"] == original["id"]
            assert task_tip(env, repo, branch=branch["id"])["id"] == child["id"]
            if inference_count:
                assert inference_count() == before_forks, "Native fork creation sent a model request"
        if not context_target and provider == "agy":
            existing = {item["id"] for item in rpc(env, "snapshot")["branches"]}
            term.press(CTRL_UP, has(f"[Z{original['depth']}: Recall"))
            term.press(b"b", has("Continue with Antigravity"))
            os.write(term.master, click(term, "Continue with Antigravity"))
            def latest_child():
                term.next_output(0.1)
                return next((item for item in rpc(env, "snapshot")["branches"] if item["id"] not in existing), None)
            sibling = until(latest_child, timeout=35)
            term.wait(lambda text: "Start a fork" not in text and "● LIVE" in text, timeout=20)
            wait_for_input()
            assert sibling["forkTurnId"] == original["id"] and sibling["session"]["id"] != original["native"]["session"]["id"]
            assert Path(sibling["path"], "fixture.txt").read_text() == "later\n"
            latest, answer = ask(sibling["id"], recall)
            assert early in answer and later in answer, answer
            assert_conversation_parent(latest, original)
            assert task_tip(env, repo, branch=source["id"])["id"] == original["id"]
            exit_branch = sibling
        if not context_target:
            exit_and_resume(exit_branch)
        term.recover()
        mode = f"{provider} → {target} with context" if context_target else provider
        print(f"Live {mode}: exact historical Git state, expected identifier isolation, and independent follow-ups", flush=True)
        if legacy:
            print(f"Live {mode}: recovered the answer-only identifier from a legacy reply and confirmed partial transfer", flush=True)
    finally:
        term.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--smoke", action="store_true", help="Run the targeted PTY regressions with a disposable daemon")
    parser.add_argument("--benchmark", action="store_true")
    parser.add_argument("--latency-gate", choices=("max", "p99", "hosted"), default="max",
                        help="Hosted gates Splay p99 and PTY p99 < 16 ms, plus PTY p95 < 10 ms. Local gates use Splay max < 16 ms.")
    parser.add_argument("--input-hz", type=int, help="Pace benchmark input at this rate while measuring complete frame latency")
    parser.add_argument("--live", choices=("codex", "agy", "claude"), nargs="+")
    parser.add_argument("--live-fork", choices=("codex", "agy", "claude"))
    parser.add_argument("--live-context", choices=("codex", "agy", "claude"), nargs=2)
    parser.add_argument("--legacy", action="store_true", help="Exercise context recovery from legacy archives in the disposable workspace")
    args = parser.parse_args()
    if args.smoke and (args.benchmark or args.live or args.live_fork or args.live_context):
        parser.error("--smoke is a separate test mode")
    if args.input_hz is not None and (not args.benchmark or args.input_hz < 1):
        parser.error("--input-hz requires --benchmark and a positive rate")
    if args.legacy and not args.live_context:
        parser.error("--legacy requires --live-context")
    mode = "benchmark" if args.benchmark else "test"
    with (tempfile.TemporaryDirectory(prefix=".splay-test-", dir=ROOT) as folder,
          tempfile.TemporaryDirectory(prefix="splay-") as state,
          tempfile.TemporaryDirectory(prefix="splay-test-", dir="/tmp") as sockets):
        env = dict(os.environ, SPLAY_STATE_DIR=state, SPLAY_SOCKET=str(Path(sockets, "splay.sock")),
                   XDG_CONFIG_HOME=str(Path(state, "config")), SPLAY_NO_SOUND="1", TERM="xterm-256color")
        env.pop("TMUX", None)
        if not args.live and not args.live_fork and not args.live_context:
            bins = Path(state, "bin")
            bins.mkdir()
            for name in ("codex", "claude", "agy"):
                shutil.copyfile(ROOT / "test/interactive-cli.cjs", bins / name)
                (bins / name).chmod(0o755)
            (bins / "splay-path-check").write_text("#!/bin/sh\nexit 0\n")
            (bins / "splay-path-check").chmod(0o755)
            env.update(PATH=f"{bins}:{env['PATH']}", SPLAY_MOCK_CHECK_PATH="1", SHELL="/bin/bash",
                       CODEX_HOME=str(Path(state, "codex")), CLAUDE_CONFIG_DIR=str(Path(state, "claude")),
                       ANTIGRAVITY_CLI_HOME=str(Path(state, "agy")))
        try:
            if args.smoke:
                test_benchmark_gates()
                test_synchronized_frame_boundary(env)
                test_synchronized_editing(env, folder)
            elif args.live:
                live(env, folder, args.live)
            elif args.live_fork:
                live_fork(env, folder, args.live_fork)
            elif args.live_context:
                source, target = args.live_context
                live_fork(env, folder, source, context_target=target, legacy=args.legacy)
            else:
                info = json.loads(command(env, "node", str(ROOT / "test/fixture.cjs"), folder, state, mode,
                                          timeout=90 if args.benchmark else 30))
                command(dict(env, PATH="/usr/bin:/bin", NO_COLOR="1", FORCE_COLOR="0", LC_ALL="C"),
                        shutil.which("node"), str(SPLAY), "--worktree", info["repos"][0]["directory"])
                if args.benchmark:
                    benchmark(env, info, args.latency_gate, args.input_hz)
                else:
                    test_benchmark_gates()
                    test_daemon_lock(env)
                    test_daemon_startup(env, folder)
                    test_stale_daemon(env, folder)
                    test_input_and_resize(env, info)
                    test_synchronized_frame_boundary(env)
                    test_synchronized_editing(env, folder)
                    test_notification_states(env, folder)
                    test_live_paging(env, folder)
                    test_worktree_wheel(env, folder)
                    test_recovery(env, info)
                    test_tmux(env, info)
                    test_git_drawer(env, folder)
                    shell_job = test_race_and_shell(env, folder)
                    test_live_turns(env, folder)
                    test_historical_fork_context(env, folder)
                    test_fork_with_context(env, folder)
                    test_legacy_context(env, folder)
                    test_agent_exit(env, folder)
                    test_color_and_spaces(env, folder)
                    test_management(env, folder)
                    test_tree_and_background(env, folder)
                    test_activation(env, folder, shell_job)
        finally:
            if Path(env["SPLAY_SOCKET"]).exists():
                rpc(env, "shutdown")
                until(lambda: not Path(env["SPLAY_SOCKET"]).exists())


if __name__ == "__main__":
    main()
