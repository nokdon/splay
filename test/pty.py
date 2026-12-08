#!/usr/bin/env python3
import argparse
import codecs
import fcntl
import json
import os
from pathlib import Path
import re
import select
import shutil
import signal
import socket
import struct
import subprocess
import tempfile
import termios
import time
import unicodedata


ROOT = Path(__file__).resolve().parent.parent
SPLAY = ROOT / "dist/splay.js"
ROWS, COLS = 36, 112
ALT_UP, ALT_DOWN = b"\x1b[1;3A", b"\x1b[1;3B"
ALT_RIGHT, ALT_LEFT = b"\x1b[1;3C", b"\x1b[1;3D"
WHEEL_DOWN, WHEEL_UP = b"\x1b[<65;10;12M", b"\x1b[<64;10;12M"
QUERY = b"\x1b[?2026$p"
SYNC_ON = b"\x1b[?2026h"
SYNC_OFF = b"\x1b[?2026l"
CSI = re.compile(r"\x1b\[([0-?]*)[ -/]*([@-~])")


class Screen:
    def __init__(self):
        self.cells = [[" "] * COLS for _ in range(ROWS)]
        self.row = self.col = 0
        self.unparsed = ""
        self.decoder = codecs.getincrementaldecoder("utf-8")("replace")
        self.inside_frame = False
        self.completed_frames = 0

    def feed(self, data):
        text = self.unparsed + self.decoder.decode(data)
        i = 0
        while i < len(text):
            char = text[i]
            if char == "\x1b":
                if i + 1 == len(text):
                    break
                if text[i + 1] == "]":
                    end = text.find("\x07", i + 2)
                    if end == -1:
                        break
                    i = end + 1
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
                        self.cells = [[" "] * COLS for _ in range(ROWS)]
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
                if self.col >= COLS:
                    self.col = 0
                    self.row += 1
                if 0 <= self.row < ROWS and 0 <= self.col < COLS:
                    self.cells[self.row][self.col] = char
                self.col += 2 if unicodedata.east_asian_width(char) in ("W", "F") else 1
            i += 1
        self.unparsed = text[i:]

    def text(self):
        return "\n".join("".join(row).rstrip() for row in self.cells)


class Pty:
    def __init__(self, command, env, support_sync=True, decode_screen=True):
        self.master, self.slave = os.openpty()
        fcntl.ioctl(self.slave, termios.TIOCSWINSZ, struct.pack("HHHH", ROWS, COLS, 0, 0))
        self.original = termios.tcgetattr(self.slave)
        self.support_sync = support_sync
        self.decode_screen = decode_screen
        self.replied = False
        self.screen = Screen()
        self.output = bytearray()
        self.started = time.perf_counter_ns()
        self.process = subprocess.Popen(
            command, cwd=ROOT, env=env, stdin=self.slave, stdout=self.slave,
            stderr=self.slave, start_new_session=True,
        )

    def next_output(self, seconds):
        if not select.select([self.master], [], [], max(0, seconds))[0]:
            return None
        data = os.read(self.master, 65536)
        timestamp = time.perf_counter_ns()
        self.output.extend(data)
        if self.support_sync and not self.replied and QUERY in self.output:
            self.replied = True
            os.write(self.master, b"\x1b[?2026;2$y")
        if self.decode_screen:
            self.screen.feed(data)
        return timestamp

    def wait(self, predicate, timeout=5):
        deadline = time.monotonic() + timeout
        timestamp = time.perf_counter_ns()
        while not predicate(self.screen.text()):
            if time.monotonic() >= deadline:
                details = bytes(self.output[-1200:])
                raise AssertionError(f"Terminal did not reach expected state.\n{self.screen.text()}\nLast bytes: {details!r}")
            timestamp = self.next_output(deadline - time.monotonic()) or timestamp
        return timestamp

    def press(self, keys, predicate, synchronized=True):
        baseline = self.screen.completed_frames
        start = time.perf_counter_ns()
        os.write(self.master, keys)
        end = self.wait(lambda text: predicate(text) and (
            not synchronized or self.screen.completed_frames > baseline
        ) and not self.screen.inside_frame)
        return (end - start) / 1e6

    def recover(self, sig=None):
        if sig is None:
            os.write(self.master, b"\x03")
        else:
            self.process.send_signal(sig)
        expected = 0 if sig is None else (-sig if sig == signal.SIGKILL else 128 + sig)
        if sig == signal.SIGUSR2:
            expected = 1
        assert self.process.wait(timeout=5) == expected
        deadline = time.monotonic() + 5
        reset = (b"\x1b[?1049l", b"\x1b[?25h", b"\x1b[?1006l", SYNC_OFF)
        while time.monotonic() < deadline:
            if termios.tcgetattr(self.slave) == self.original and all(sequence in self.output for sequence in reset):
                return
            self.next_output(0.05)
        raise AssertionError("TTY guard did not restore the original mode, cursor, or screen")

    def close(self):
        if self.process.poll() is None:
            self.process.kill()
            self.process.wait(timeout=5)
        os.close(self.master)
        os.close(self.slave)


def command(env, *args):
    return subprocess.check_output(args, cwd=ROOT, env=env, text=True, timeout=30)


def rpc(env, method, params=None):
    path = Path(env["SPLAY_STATE_DIR"], "splay.sock")
    with socket.socket(socket.AF_UNIX) as link:
        link.settimeout(8)
        link.connect(str(path))
        link.sendall((json.dumps({"id": 1, "method": method, "params": params}) + "\n").encode())
        with link.makefile("rb") as stream:
            for line in stream:
                response = json.loads(line)
                if response.get("id") != 1:
                    continue
                if "error" in response:
                    raise AssertionError(f"{method}: {response['error']}")
                return response["result"]
    raise AssertionError(f"{method}: daemon disconnected")


def ready(label):
    return lambda text: (f"[{label.replace('  ', ' ', 1)}]" in text
                         and ("diff --git" in text or "source row" in text)
                         and "Loading…" not in text)


def test_inputs(env, info):
    repo = info["repos"][0]["directory"]
    terminal = Pty(["node", str(SPLAY), repo], env)
    try:
        terminal.wait(ready("Z5  R1B0T005"))
        terminal.press(b"jkaq", lambda text: "› jkaq" in text and "[Z5 R1B0T005]" in text)
        terminal.press(b"\x7f" * 4, lambda text: "› jkaq" not in text)
        terminal.press(WHEEL_DOWN, lambda text: "Y 2/" in text and "[Z5 R1B0T005]" in text)
        terminal.press(WHEEL_UP, lambda text: "Y 1/" in text)
        terminal.press(b"\x1b[6~", lambda text: "Y 1/" not in text and "[Z5 R1B0T005]" in text)
        terminal.press(b"\x1b[5~", lambda text: "Y 1/" in text)
        for expected in (2, 3, 4):
            terminal.press(WHEEL_DOWN, lambda text, expected=expected: f"Y {expected}/" in text)
        terminal.press(ALT_UP, ready("Z4  R1B0T004"))
        terminal.press(b"\x1b[1;5B", lambda text: "[Z5 R1B0T005]" in text and "Y 4/" in text)
        terminal.press(ALT_RIGHT, ready("Z3  R1B1T003"))
        terminal.press(ALT_LEFT, lambda text: "[Z5 R1B0T005]" in text and "Y 4/" in text)
        terminal.press(b"\x10", lambda text: "Tasks" in text and "repo-2" in text)
        terminal.press(b"repo2\r", ready("Z5  R2B0T005"))
        terminal.press(b"/tasks\rrepo1\r", lambda text: "[Z5 R1B0T005]" in text and "Y 4/" in text)
        terminal.press(b"/help\r", lambda text: "Splay shortcuts" in text)
        terminal.press(b"\x1b", lambda text: "Splay shortcuts" not in text)
        terminal.press(b"/fork\r", lambda text: "○ fork " in text)
        snapshot = rpc(env, "snapshot")
        fork = next(branch for branch in snapshot["branches"] if branch["name"].startswith("fork "))
        worktree = Path(fork["path"])
        assert worktree.is_dir()
        (worktree / "code.js").write_text("const manualCheckpoint = true;\n")
        terminal.press(b"/checkpoint\r", lambda text: "Label this checkpoint" in text)
        terminal.press(b"Manual checkpoint\r", lambda text: ready("Z6  Manual checkpoint")(text))
        terminal.press(b"/delete\r", lambda text: "Remove the fork" in text)
        terminal.press(b"y", lambda text: ready("Z5  R1B0T005")(text) and "Y 4/" in text)
        assert not worktree.exists()
        assert terminal.screen.completed_frames >= 16
        terminal.recover()
    finally:
        terminal.close()
    print("PTY input, X/Z/W round trips, prompt focus, DEC 2026 frame pairing, and normal TTY restoration passed")


def test_recovery(env, info):
    for sig in (signal.SIGINT, signal.SIGTERM, signal.SIGKILL, signal.SIGUSR2):
        preload = ["--require", str(ROOT / "test/crash-client.cjs")] if sig == signal.SIGUSR2 else []
        terminal = Pty(["node", *preload, str(SPLAY), info["repos"][0]["directory"]], env)
        try:
            terminal.wait(ready("Z5  R1B0T005"))
            assert terminal.original != termios.tcgetattr(terminal.slave), "TTY never entered raw mode"
            terminal.recover(sig)
        finally:
            terminal.close()
        name = "Uncaught exception" if sig == signal.SIGUSR2 else sig.name
        print(f"{name} restored exact termios, alternate screen, cursor, mouse, and sync modes")


def tmux(env, *args):
    return command(env, "tmux", "-S", str(Path(env["SPLAY_STATE_DIR"], "tmux.sock")), "-f", "/dev/null", *args)


def until(condition, timeout=5):
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        result = condition()
        if result:
            return result
        time.sleep(0.015)
    raise AssertionError("Condition timed out")


def test_tmux(env, info):
    fixture = info["repos"][0]
    rpc(env, "fixture", {"branchId": fixture["mainId"], "lines": 50000, "delay": 10})
    target = "splay:0.0"
    tmux(env, "new-session", "-d", "-x", str(COLS), "-y", str(ROWS), "-s", "splay", "sleep", "60")
    attached = None
    try:
        tmux(env, "set-option", "-g", "default-terminal", "tmux-256color")
        tmux(env, "set-option", "-g", "mouse", "on")
        attached = Pty(["tmux", "-T", "sync", "-S", str(Path(env["SPLAY_STATE_DIR"], "tmux.sock")),
                        "attach-session", "-t", "splay"], env, decode_screen=False)
        until(lambda: tmux(env, "list-clients").strip())
        tmux(env, "respawn-pane", "-k", "-t", target, "node", str(SPLAY), fixture["directory"])

        def screen():
            while attached.next_output(0):
                pass
            return tmux(env, "capture-pane", "-p", "-t", target)

        until(lambda: ready("Z5  R1B0T005")(screen()))
        tmux(env, "send-keys", "-t", target, "C-u")
        until(lambda: "Y 1/" in screen())
        os.write(attached.master, b"\x1b[<65;10;12M")
        until(lambda: "Y 2/" in screen())
        os.write(attached.master, b"\x1b[<64;10;12M")
        until(lambda: "Y 1/" in screen())
        for key, label in (("M-Up", "Z4  R1B0T004"), ("M-Down", "Z5  R1B0T005"),
                           ("M-Right", "Z3  R1B1T003"), ("M-Left", "Z5  R1B0T005")):
            tmux(env, "send-keys", "-t", target, key)
            until(lambda: ready(label)(screen()))
        until(lambda: attached.output.count(SYNC_ON) > 0 and
              attached.output.count(SYNC_ON) == attached.output.count(SYNC_OFF) and screen())
        print("tmux forwarded wheel input and flushed paired DEC 2026 frames to its sync-capable client")
        tmux(env, "kill-pane", "-t", target)
    finally:
        subprocess.run(["tmux", "-S", str(Path(env["SPLAY_STATE_DIR"], "tmux.sock")), "kill-server"],
                       env=env, capture_output=True, check=False)
        if attached:
            attached.close()

    snapshot = rpc(env, "snapshot")
    assert next(branch for branch in snapshot["branches"] if branch["id"] == fixture["mainId"])["status"] == "running"
    log_path = Path(next(turn for turn in snapshot["turns"] if turn["id"] == fixture["tip"])["logPath"])
    live = Pty(["node", str(SPLAY), fixture["directory"]], env)
    try:
        live.wait(ready("Z5  R1B0T005"))
        assert "● main" in live.screen.text()
        live.press(b"/log\r", lambda text: "live fixture line" in text)
        live.recover()
    finally:
        live.close()
    until(lambda: "fixture finished writing" in log_path.read_text(), timeout=12)
    parent, child = map(int, re.search(r"parent=(\d+) child=(\d+)", log_path.read_text()).groups())
    rpc(env, "cancel", {"branchId": fixture["mainId"]})
    for pid in (parent, child):
        proc = Path("/proc", str(pid), "stat")
        until(lambda: not proc.exists() or proc.read_text().split(") ", 1)[1][0] == "Z")
    print("tmux pane close and reattach preserved the 50,000-line live run. Explicit cancel stopped parent and child.")


def test_prompt_apply_and_export(env, folder):
    repo = Path(folder, "phase-two")
    repo.mkdir()
    command(env, "git", "init", "-q", str(repo))
    command(env, "git", "-C", str(repo), "config", "user.name", "Fixture")
    command(env, "git", "-C", str(repo), "config", "user.email", "fixture@localhost")
    (repo / "baseline.txt").write_text("baseline\n")
    command(env, "git", "-C", str(repo), "add", "baseline.txt")
    command(env, "git", "-C", str(repo), "-c", "commit.gpgSign=false", "commit", "-qm", "Start")
    linked = shutil.which("splay", path=env["PATH"])
    launcher = [linked] if linked and Path(linked).resolve() == SPLAY.resolve() else ["node", str(SPLAY)]
    terminal = Pty([*launcher, str(repo)], env)
    try:
        terminal.wait(lambda text: "› Ask codex…" in text and "Alt+↑↓ turns" in text)
        assert b"\x1b[48;5;234m" in terminal.output or b";48;5;234m" in terminal.output
        terminal.press(b"\x1b[200~Give me CONTEXT_PTY\nwith a pasted second line\x1b[201~",
                       lambda text: "› Give me CONTEXT_PTY" in text and "with a pasted second line" in text)
        terminal.press(b"\r", lambda text: "[Z1 Give me CONTEXT_PTY" in text and
                       "• CONTEXT_PTY" in text and "agent-output.txt" in text)
        assert not (repo / "agent-output.txt").exists()
        terminal.press(b"fixture q&a\r", lambda text: "[Z2 fixture q&a]" in text and
                       "A readable reply with inline code" in text)
        assert "**A readable reply**" not in terminal.screen.text()
        terminal.press(b"/copy\r", lambda text: "Copy to clipboard" in text)
        terminal.press(b"\r", lambda text: "Sent reply to the clipboard" in text)
        assert b"\x1b]52;c;" in terminal.output
        terminal.press(ALT_UP, lambda text: "[Z1 Give me CONTEXT_PTY" in text)
        terminal.press(b"/log\r", lambda text: "[assistant] CONTEXT_PTY" in text)
        terminal.press(ALT_DOWN, lambda text: "[Z2 fixture q&a]" in text)
        terminal.press(b"/code\r", lambda text: "No file changes" in text and "A readable reply" not in text)
        terminal.press(b"/code\r", lambda text: "A readable reply" in text)
        terminal.press(b"/apply\r", lambda text: "Apply 1 paths?" in text)
        assert not (repo / "agent-output.txt").exists()
        terminal.press(b"y", lambda text: "Applied 1 paths" in text)
        assert (repo / "agent-output.txt").read_text() == "written by fixture\n"
        terminal.press(b"/export\r", lambda text: "Name the Git branch" in text)
        terminal.press(b"splay/fixture\r", lambda text: "Exported refs/heads/splay/fixture" in text)
        assert command(env, "git", "-C", str(repo), "show", "splay/fixture:agent-output.txt") == "written by fixture\n"
        terminal.recover()
    finally:
        terminal.close()
    print("TUI prompt paste, tool log, Apply confirmation, and clean branch export passed")


def test_race_and_background_approval(env, folder):
    repo = Path(folder, "race")
    repo.mkdir()
    command(env, "git", "init", "-q", str(repo))
    terminal = Pty(["node", str(SPLAY), str(repo)], env)
    try:
        terminal.wait(lambda text: "› Ask codex…" in text)
        terminal.press(b"/agent\r", lambda text: "Select an agent" in text and "agy" in text)
        terminal.press(b"\x1b[B\x1b[B\r", lambda text: "› Ask agy…" in text)
        terminal.press(b"/race\r", lambda text: "Choose agents" in text)
        terminal.press(b"\x1b[B \x1b[B \r", lambda text: "› Ask codex + agy…" in text)
        terminal.press(b"CONTEXT_RACE\r", lambda text: "Write fixture file" in text and
                       "1 Allow" in text and "Started 2 sibling runs" in text)
        assert "› Ask codex…" in terminal.screen.text(), "background approval changed the selected branch"
        terminal.press(b"3", lambda text: "› Ask agy…" in text and "1 Allow" in text)
        terminal.press(b"1", lambda text: "[Z1 CONTEXT_RACE]" in text and "• CONTEXT_RACE" in text)
        terminal.press(b"/diff\r", lambda text: " → fork " in text)
        terminal.press(b"/tree\r", lambda text: "Checkpoint graph" in text)
        terminal.press(b"/tree\r", lambda text: "Checkpoint graph" not in text)
        terminal.recover()
    finally:
        terminal.close()
    print("Agent picker, two-worktree race, background approval, sibling diff, and checkpoint graph passed")


def benchmark(env, info):
    assert info["turns"] == 600 and info["lines"] == 50000
    terminal = Pty(["node", str(SPLAY), info["repos"][0]["directory"]], env)
    try:
        warm_start = (terminal.wait(ready("Z119  R1B0T119")) - terminal.started) / 1e6
        terminal.press(b"/log\r", lambda text: "Y 1/50000" in text and "fixture tool output line 00001" in text)
        terminal.press(b"\x1b[1;5F", lambda text: "fixture tool output line 50000" in text)
        last = int(re.search(r"Y (\d+)/50000", terminal.screen.text())[1])
        log_samples = [
            terminal.press(WHEEL_UP if i % 2 == 0 else WHEEL_DOWN,
                           lambda text, expected=last - 1 + i % 2: f"Y {expected}/50000" in text)
            for i in range(40)
        ]
        terminal.press(b"/log\r", ready("Z119  R1B0T119"))
        samples = []
        for repo in range(1, 3):
            if repo == 2:
                samples.append(terminal.press(b"\x10repo2\r", ready("Z119  R2B0T119")))
            for branch, depth_count in enumerate(info["repos"][repo - 1]["depths"]):
                if branch:
                    samples.append(terminal.press(ALT_RIGHT, ready(f"Z{depth_count}  R{repo}B{branch}T{depth_count:03}")))
                for depth in range(depth_count - 1, 0, -1):
                    samples.append(terminal.press(ALT_UP, ready(f"Z{depth}  R{repo}B{branch}T{depth:03}")))
                for depth in range(2, depth_count + 1):
                    samples.append(terminal.press(ALT_DOWN, ready(f"Z{depth}  R{repo}B{branch}T{depth:03}")))
            terminal.press(ALT_LEFT * 2, ready(f"Z80  R{repo}B0T080"))
            for depth in range(81, 120):
                samples.append(terminal.press(ALT_DOWN, ready(f"Z{depth}  R{repo}B0T{depth:03}")))
        terminal.recover()
        for title, values in (("Navigation", samples), ("50k log scroll", log_samples)):
            ordered = sorted(values)
            count = len(ordered)
            print(f"{title} ({count} PTY samples) p50={ordered[count//2]:.2f} ms "
                  f"p95={ordered[int(count*.95)]:.2f} ms p99={ordered[int(count*.99)]:.2f} ms "
                  f"max={ordered[-1]:.2f} ms under16={sum(value < 16 for value in values)}/{count}")
        print(f"Warm daemon to first full highlighted diff: {warm_start:.2f} ms")
    finally:
        terminal.close()


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("--benchmark", action="store_true")
    args = parser.parse_args()
    mode = "benchmark" if args.benchmark else "test"
    with tempfile.TemporaryDirectory(prefix=".splay-bench-" if args.benchmark else ".splay-test-", dir=ROOT) as folder, \
            tempfile.TemporaryDirectory(prefix="splay-") as state:
        env = dict(os.environ, SPLAY_STATE_DIR=state, TERM="xterm-256color",
                   SPLAY_FIXTURE_JOB=str(ROOT / "test/job.cjs"))
        env.pop("SPLAY_SOCKET", None)
        env.pop("TMUX", None)
        if not args.benchmark:
            bins, sessions = Path(state, "bin"), Path(state, "sessions")
            bins.mkdir()
            sessions.mkdir()
            for name in ("codex", "claude", "agy"):
                shutil.copyfile(ROOT / "test/agent-cli.cjs", bins / name)
                (bins / name).chmod(0o755)
            (bins / "splay-path-check").write_text("#!/bin/sh\nexit 0\n")
            (bins / "splay-path-check").chmod(0o755)
            env.update(PATH=f"{bins}:{env['PATH']}", SPLAY_MOCK_SESSIONS=str(sessions), SPLAY_MOCK_CHECK_PATH="1")
        info = json.loads(command(env, "node", str(ROOT / "test/fixture.cjs"), folder, state, mode))
        command(dict(env, PATH="/usr/bin:/bin"), "node", str(SPLAY), "--worktree", info["repos"][0]["directory"])
        try:
            if args.benchmark:
                benchmark(env, info)
            else:
                test_inputs(env, info)
                test_recovery(env, info)
                test_tmux(env, info)
                test_prompt_apply_and_export(env, folder)
                test_race_and_background_approval(env, folder)
        finally:
            rpc(env, "shutdown")
            until(lambda: not Path(state, "splay.sock").exists())


if __name__ == "__main__":
    main()
