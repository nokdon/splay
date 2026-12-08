# Splay

<!-- Hero screenshot or GIF goes here. -->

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

If `npm link` needs elevated permissions or its bin directory is off your PATH, run this from the Splay checkout.

```sh
install -d "$HOME/.local/bin"
chmod +x dist/splay.js
ln -s "$PWD/dist/splay.js" "$HOME/.local/bin/splay"
export PATH="$HOME/.local/bin:$PATH"
```

Splay uses the current directory and starts `splayd` automatically. Pass a repository path, use `--task NAME` for a separate task, or choose the initial terminal with `--agent codex|agy|claude|shell`. The usual default is Codex when available and your shell otherwise. `splay --worktree` prints the active managed worktree path for the requested task.

| Input | Action |
| --- | --- |
| Ctrl+B | Open the action menu for new chats, forks, renaming, and pruning. Press q here to detach |
| Ctrl+B, then w | Fuzzy-find a space, repository, or chat |
| Ctrl+Shift+Up / Ctrl+Shift+Down | Cycle through spaces |
| Alt+1 through Alt+9 | Jump to a space in sidebar order |
| Ctrl+G | Toggle the diff and checkpoint drawer |
| Ctrl+Up / Ctrl+Down or Alt+wheel | Review one completed turn at a time in the main pane |
| Ctrl+Left / Ctrl+Right or Alt+Left / Alt+Right | Switch sibling worktrees |
| Click a space, branch row, or tab | Switch to that repository, task, or worktree |
| Click + | Start a new chat in this repo or fork an isolated sibling branch |
| Up / Down or j / k in the drawer | Move through checkpoints |
| Mouse wheel or PgUp / PgDn in the drawer | Scroll the diff |
| d / m / e in the drawer | Compare with a sibling / preview Apply / Export |
| c / f in the drawer | Record a checkpoint / fork from the selected checkpoint |
| d / b in turn history | Toggle the inline diff view / fork from the displayed turn |
| c in turn history | Toggle code-only scrub across turns and branches |
| y in turn history or the drawer | Copy code, the diff, or the reply using OSC 52 |
| Esc in history or the drawer | Return focus to the interactive CLI |

In the main pane, typing, Escape, Ctrl+C, and slash commands go to the running program. Mouse reports use the pane's own coordinates. Opening the drawer or detaching keeps all PTYs alive. Reattach with `splay` to see the same sessions. When multiple clients view one pane, the most recently focused client sets the PTY size. Use `splay --shutdown` or the explicit menu action to end all daemon-owned sessions.

Splay looks for agents using the attaching shell's PATH and standard user bin directories. The programs use their existing logins and native permission prompts. Codex launches with workspace-write and inherits a trust grant only when the attached source repo has a verified grant.

Each managed PTY advertises truecolor and uses a UTF-8 locale. Native RGB, palette indices, and text attributes survive the PTY renderer and are reused where captured lines match the archived reply. OSC 52 copying requires clipboard support in the host terminal.

## Worktrees and checkpoints

Splay indexes completed questions from each managed CLI's local session records and uses terminal output anchors when needed. A prompt and reply get their own Z turn even when the worktree has zero changes. In the main pane, move through those turns with Ctrl+Up and Ctrl+Down. Each turn keeps its scroll position independently. Moving forward past the newest turn also returns to the live CLI.

Splay stages into a scratch index and keeps each turn's snapshot under `refs/splay/`. Edits outside an agent turn also get debounced checkpoints, and the drawer supports manual capture. Historical snapshots can seed new detached worktrees. Earlier native transcripts can be recovered when a managed branch still points to its original fork checkpoint. A parallel race can give the same initial prompt to multiple agents in separate worktrees.

Managed worktrees stay on the attached repository's mount. Splay tries copy-on-write hydration of portable dependencies and skips unsupported clones. Set `SPLAY_HYDRATE=copy` when starting the daemon to opt into independent copies. Create path-bound Python virtual environments in the managed worktree.

Apply previews the net changes, rechecks touched paths against the source baseline, and preserves source staging. Export produces a regular Git commit with the branch's net changes. A successful operation can prune an unused clean worktree. Live panes keep their worktrees.

Spaces keep their own branch, checkpoint, and scroll position. A new chat gets a separate root worktree. Forks start from the selected checkpoint and take a name from their first prompt. Rename a branch in the action menu to set its display name.

**Prune unused branches & checkpoints** previews cleanup in the current space. It removes empty, inactive forks and private checkpoint refs no longer reached by a retained branch. It preserves live panes, checked-out work, and checkpoints shared by surviving forks.

## Verify

```sh
npm run build
npm test
npm run test:tty
npm run bench
npm run test:live:pty -- codex agy claude
```

The terminal suite uses disposable Git repositories, private Unix sockets, Python 3, and an isolated tmux server. The benchmark drives the compiled client through a 112×36 PTY and measures input through the completed frame with the requested content. The live smoke test launches the installed interactive CLIs and exercises redraw and resize with their native screens. It does not submit model prompts. The older headless adapter smoke test remains available as `npm run test:live -- codex agy`.
