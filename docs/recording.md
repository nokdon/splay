# Record the Splay demos

The launch recorder uses Python 3, Pillow, Git, FFmpeg with libx264 or libopenh264, and FFprobe. Install fontconfig, JetBrains Mono and Nimbus Sans (URW Base 35) to match the launch recording's typography.

## Show HN recording

The [launch recording](splay-workflow.gif) starts on a warehouse routing benchmark. X switches between replies to the same prompt on the Dijkstra and A* branches. Both find the same 51-move path. Dijkstra visits 652 cells and A* visits 96 on this map. The recorder computes the plots by running the solvers and reproduces the results in the corresponding Splay worktrees. Amber marks the path and teal marks visited cells. The count includes the goal and counts a cell once when it comes off the queue.

Z revisits the implementation turn. Y scrolls from the reply into Splay's inline Git diff of `priority.py`. W switches to a separate `map-fixtures` repository running a seeded regression suite in a shell. The suite compares both solvers with an independent breadth-first search oracle. The next W switch restores the exact diff viewport. Z and X return to the opening benchmark.

The terminal plays in one uncut take at 20 fps. The caption sits outside it. Codex and Claude Code replies are scripted and completed before filming. Splay creates the A* worktree from a shared checkpoint using **Claude Code with context**. The recorder verifies the shared context, the code in each worktree, the six regression cases per solver, the map cells Splay rendered, the advancing live test count and the restored diff in the decoded GIF. [Capture evidence](splay-workflow-evidence.json)

Run from the repository root. The recorder creates disposable Git repositories, provider profiles and a private daemon socket.

```sh
npm ci
python3 -B docs/route_demo.py
```

Keep the lossless take and export it again with these commands.

```sh
python3 -B docs/route_demo.py --takes /tmp/splay-workflow-takes --output /tmp/splay-workflow-cut
python3 -B docs/route_demo.py --from-takes /tmp/splay-workflow-takes --output /tmp/splay-workflow-recut
```

For playback at README and narrow widths, close the player with **q** between sizes.

```sh
ffplay -loglevel error -loop 0 -x 800 -y 440 docs/splay-workflow.gif
ffplay -loglevel error -loop 0 -x 480 -y 264 docs/splay-workflow.gif
```

### Launch copy

**Show HN: Splay – More degrees of freedom for agent conversations**

Splay is a terminal for Codex, Claude Code and Antigravity. Move within a reply, jump back to the turn that produced a result, or compare code and replies across branches at the same point. Switch repos midway through a diff and pick up at the same line when you return.

The social preview uses the recorded warehouse map and names the four directions. [GitHub social preview](splay-workflow-preview.png)

## Longer navigation demo and screenshots

Build Splay and run the recorder with Python 3, Pillow, Git, and FFmpeg with libx264 or libopenh264. JetBrains Mono and fontconfig are used when available.

```sh
npm ci
python3 docs/demo.py
python3 docs/demo.py --theme light --still-only
```

The recorder opens Splay in a real PTY. It sends keyboard and mouse input, captures its emitted terminal cells and colors, then encodes the recording with FFmpeg. The scripted agent fixture supplies the same answers on each run. Splay creates the checkpoints and worktrees, forks the fixture's native conversation, and restores the branch, turn, and viewport on return to a space. The recorder verifies the historical code and conversation boundary before exporting. It uses disposable Git repositories and a private daemon socket. The dark and light backgrounds come from the capture terminal. The captures use no desktop compositor.

Use `--frames DIRECTORY` to retain the scene frames for review. Set `SPLAY_TEST_CLI` to a different built `dist/splay.js` to compare a previous build. The before screenshot used `cc83766` with the same scripted session.

| File | Use |
| --- | --- |
| [splay-workflow.gif](splay-workflow.gif) | Inline Show HN recording |
| [splay-workflow.mp4](splay-workflow.mp4) | H.264 edition of the launch recording |
| [splay-workflow-preview.png](splay-workflow-preview.png) | Recommended GitHub social preview |
| [demo.gif](demo.gif) | Longer navigation recording |
| [demo.mp4](demo.mp4) | H.264 recording for sharing |
| [splay.png](splay.png) | Dark terminal screenshot |
| [splay-light.png](splay-light.png) | Light terminal screenshot |
| [splay-before.png](splay-before.png) | Previous theme |
| [social-preview.png](social-preview.png) | Preview for the original demo |
