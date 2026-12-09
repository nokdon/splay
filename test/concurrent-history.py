"""Replay the Linux concurrency workload from docs/performance-optimization.md.

Run from a built checkout, including when this script is copied to the baseline.
"""
import argparse
from concurrent.futures import ThreadPoolExecutor
import importlib.util
import json
import os
from pathlib import Path
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import time

root = Path.cwd()
spec = importlib.util.spec_from_file_location("splay_pty", root / "test/pty.py")
pty = importlib.util.module_from_spec(spec)
sys.modules[spec.name] = pty
spec.loader.exec_module(pty)


def extend_history(state, repo):
    # Share immutable content while growing the metadata and the navigable lineage.
    with sqlite3.connect(state / "splay.sqlite") as db:
        tip = json.loads(db.execute("SELECT data FROM turns WHERE id = ?", (repo["tip"],)).fetchone()[0])
        branch = json.loads(db.execute("SELECT data FROM branches WHERE id = ?", (repo["mainId"],)).fetchone()[0])
        parent = tip["id"]
        for depth in range(120, 4120):
            turn = dict(tip, id=f"stress-{depth}", parentId=parent, depth=depth, label=f"Scale{depth}")
            db.execute("INSERT INTO turns VALUES (?, ?)", (turn["id"], json.dumps(turn)))
            parent = turn["id"]
        branch["tipId"] = parent
        db.execute("UPDATE branches SET data = ? WHERE id = ?", (json.dumps(branch), branch["id"]))


def activity(term, agent, sustained):
    for index in range(60 if sustained else 25):
        prompt = f"stream-{agent}-{index}"
        if sustained:
            term.press(f"edit {index}\r".encode(), pty.has(f"Input edit {index}"))
            term.press(f"ask {prompt}\r".encode(), pty.has(f"Live reply {prompt}"))
            time.sleep(.65)
        else:
            os.write(term.master, f"ask {prompt}\r".encode())
            time.sleep(.32)


def resources(pid):
    process = Path("/proc") / str(pid)
    memory = [line for line in (process / "status").read_text().splitlines() if line.startswith(("VmHWM:", "VmRSS:"))]
    user, system = (process / "stat").read_text().split()[13:15]
    print(memory, "CPU seconds", (int(user) + int(system)) / os.sysconf("SC_CLK_TCK"), flush=True)


def exercise(env, folder, state, repo, sustained):
    terms = []
    trace = state / "stress-frames.json"
    try:
        for i in range(2):
            background = pty.make_repo(env, folder, f"background-{i}")
            terms.append(pty.terminal(env, background))
            terms[-1].wait(pty.has("Native codex"))
        client_env = dict(env, NODE_OPTIONS=f'--require={json.dumps(str(root / "test/benchmark-clock.cjs"))}',
                          SPLAY_BENCHMARK_TRACE=str(trace))
        reader = pty.terminal(client_env, repo["directory"])
        terms.append(reader)
        print("Startup ms", (reader.wait(pty.has("Native codex")) - reader.started) / 1e6)
        reader.input_interval_ns = 1_000_000_000 // 120
        groups = {"first pass": [], "revisit": []}
        with ThreadPoolExecutor(max_workers=2) as pool:
            writers = [pool.submit(activity, t, i, sustained) for i, t in enumerate(terms[:2])]
            for lap in range(24 if sustained else 4):
                if lap % 6 == 0:
                    resources(reader.process.pid)
                for key, depths in [(pty.CTRL_UP, range(4119 if lap == 0 else 4118, 3999, -1)),
                                    (pty.CTRL_DOWN, range(4001, 4120))]:
                    samples = groups["first pass" if lap == 0 and key == pty.CTRL_UP else "revisit"]
                    for depth in depths:
                        reader.press(key, lambda screen: f"[Z{depth}: Scale{depth}" in screen and "diff --git" in screen)
                        samples.append(pty.FrameSample(key, reader.screen.completed_frames,
                                                       reader.last_input_ns, reader.last_frame_ns))
            for writer in writers:
                writer.result()
        resources(reader.process.pid)
        reader.recover()
        timing = json.loads(trace.read_text())
        for label, samples in groups.items():
            timings = [pty.frame_latency(sample, timing["inputs"], timing["frames"]) for sample in samples]
            print(label, len(samples), *[pty.summarize_latency([row[i] for row in timings]) for i in (1, 2)])
        expected = {f"stream-{i}-{j}" for i in range(2) for j in range(60 if sustained else 25)}

        def recorded():
            snapshot = pty.rpc(env, "snapshot", {"metadata": True})
            captured = [turn for turn in snapshot["turns"] if turn["label"] in expected]
            return captured if expected.issubset(turn["label"] for turn in captured) else None

        # A synchronized output frame can precede its Git transaction.
        turns = pty.until(recorded, timeout=20)
        labels = [turn["label"] for turn in turns]
        print("Recorded", len(labels), "distinct", len(set(labels)))
        assert sorted(labels) == sorted(expected), "Duplicate checkpoint labels"
        for turn in turns:
            archive = json.loads(Path(turn["dialogue"]["path"]).read_text())
            assert archive["prompt"] == turn["label"] and turn["label"] in archive["reply"]
            if sustained and turn.get("native"):
                agent, index = turn["label"].split("-")[1:]
                code = subprocess.check_output(["git", "-C", str(Path(folder) / f"background-{agent}"),
                                                "show", turn["oid"] + ":agent-output.txt"], env=env, text=True)
                assert code.strip() == index, (turn["label"], code)
    finally:
        for term in terms:
            term.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--sustained", action="store_true")
    args = parser.parse_args()
    with (tempfile.TemporaryDirectory(prefix=".splay-test-", dir=root) as folder,
          tempfile.TemporaryDirectory(prefix="splay-history-") as directory):
        state = Path(directory)
        bins = state / "bin"
        bins.mkdir()
        for name in ("codex", "claude", "agy"):
            shutil.copyfile(root / "test/interactive-cli.cjs", bins / name)
            (bins / name).chmod(0o755)
        (bins / "splay-path-check").write_text("#!/bin/sh\nexit 0\n")
        (bins / "splay-path-check").chmod(0o755)
        env = dict(os.environ, SPLAY_STATE_DIR=directory, SPLAY_SOCKET=str(state / "splay.sock"),
                   PATH=f"{bins}:{os.environ['PATH']}", SHELL="/bin/bash", TERM="xterm-256color",
                   SPLAY_MOCK_CHECK_PATH="1", XDG_CONFIG_HOME=str(state / "config"), CODEX_HOME=str(state / "codex"),
                   CLAUDE_CONFIG_DIR=str(state / "claude"), ANTIGRAVITY_CLI_HOME=str(state / "agy"))
        env.pop("TMUX", None)
        try:
            info = json.loads(pty.command(env, "node", str(root / "test/fixture.cjs"), folder, directory, "benchmark",
                                          timeout=90))
            repo = info["repos"][0]
            extend_history(state, repo)
            pty.command(dict(env, PATH="/usr/bin:/bin", NO_COLOR="1", FORCE_COLOR="0", LC_ALL="C"),
                        shutil.which("node"), str(pty.SPLAY), "--worktree", repo["directory"])
            exercise(env, folder, state, repo, args.sustained)
        finally:
            if Path(env["SPLAY_SOCKET"]).exists():
                pty.rpc(env, "shutdown")
                pty.until(lambda: not Path(env["SPLAY_SOCKET"]).exists())


if __name__ == "__main__":
    main()
