# Splay

Splay is a Linux terminal multiplexer for coding agents and Git worktrees. It runs the real interactive Codex, Antigravity, Claude Code, or shell in each managed worktree. The daemon keeps terminals and Git checkpoints available when you detach.

## Run

Requires Node.js 22.13 or later, Git, and the Linux `cp` and `stty` utilities. Building the native PTY module on Linux also needs Python, make, and a C++ compiler.

```sh
npm ci
npm run build
npm link
cd /path/to/your/repo
splay
```

Splay uses the current directory and starts `splayd` automatically. Pass a repository path, use `--task NAME` for a separate task, or choose the initial terminal with `--agent codex|agy|claude|shell`. The usual default is Codex when available and your shell otherwise. `splay --worktree` prints the active managed worktree path for the requested task.

| Input | Action |
| --- | --- |
| Ctrl+B | Open the Splay action menu. Press q here to detach |
| Ctrl+G | Toggle the diff and checkpoint drawer |
| Ctrl+Left / Ctrl+Right or Alt+Left / Alt+Right | Switch sibling worktrees |
| Click a space, branch row, or tab | Switch to that repository, task, or worktree |
| Click + | Fork a worktree and choose its terminal |
| Up / Down or j / k in the drawer | Move through checkpoints |
| Mouse wheel or PgUp / PgDn in the drawer | Scroll the diff |
| d / m / e in the drawer | Compare with a sibling / preview Apply / Export |
| c / f in the drawer | Record a checkpoint / fork from the selected checkpoint |
| Esc in the drawer | Return focus to the interactive CLI |

In the main pane, typing, Escape, Ctrl+C, and slash commands go to the running program. Mouse reports use the pane's own coordinates. Opening the drawer or detaching keeps all PTYs alive. Reattach with `splay` to see the same sessions. When multiple clients view one pane, the most recently focused client sets the PTY size. Use `splay --shutdown` or the explicit menu action to end all daemon-owned sessions.

Splay looks for agents using the attaching shell's PATH and standard user bin directories. The programs use their existing logins and native permission prompts. Codex launches with workspace-write and inherits a trust grant only when the attached source repo has a verified grant.

## Worktrees and checkpoints

Splay records checkpoints after edits settle and supports a manual capture in the drawer. It stages into a scratch index and keeps snapshots under `refs/splay/`. Historical checkpoints open as diffs and can seed new detached worktrees. A parallel race can give the same initial prompt to two or more real interactive agents in separate worktrees.

Managed worktrees stay on the attached repository's mount. Splay tries copy-on-write hydration of portable dependencies and skips unsupported clones. Set `SPLAY_HYDRATE=copy` when starting the daemon to opt into independent copies. Create path-bound Python virtual environments in the managed worktree.

Apply previews the net changes, rechecks touched paths against the source baseline, and preserves source staging. Export produces a regular Git commit with the branch's net changes. A successful operation can prune an unused clean worktree. Live panes keep their worktrees.

## Verify

```sh
npm run build
npm test
npm run test:tty
npm run bench
npm run test:live:pty -- codex agy claude
```

The terminal suite uses disposable Git repositories, private Unix sockets, Python 3, and an isolated tmux server. The benchmark drives the compiled client through a 112×36 PTY and measures input through the completed frame with the requested content. The live smoke test launches the installed interactive CLIs and exercises redraw and resize with their native screens. It does not submit model prompts. The older headless adapter smoke test remains available as `npm run test:live -- codex agy`.
