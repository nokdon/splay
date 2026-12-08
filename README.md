# Splay

Splay is a Linux terminal cockpit for inspecting Git checkpoints and exploring sibling worktrees. Phase 1 runs a local Unix-socket daemon and a terminal client. Live coding-agent adapters are planned for Phase 2.

## Run

Requires Node.js 22.13 or later, Git, and the Linux `cp` and `stty` utilities.

```sh
npm ci --ignore-scripts
npm run build
npm link
cd /path/to/your/repo
splay
```

The client uses the current directory by default and starts `splayd` automatically. Pass a repo path to open it from elsewhere, or `--task NAME` to open a separate task. Run `splay --worktree` from the attached repo with the same task name to get the active managed worktree path.

| Key | Action |
|---|---|
| `j` / `k`, up / down, wheel | Scroll the active turn |
| `J` / `K`, `]` / `[` | Walk forward and backward through turns |
| `l` / `h`, right / left | Switch sibling worktrees at the requested depth |
| `Tab` / `Shift+Tab` | Switch tasks or repositories |
| `s` | Record the active worktree as a labeled checkpoint |
| `b` | Fork from the checkpoint on screen |
| `D` | Confirm deletion of the managed worktree |
| `v` | Toggle the current turn's tool log when available |
| `q` | Detach |

`splay --shutdown` explicitly shuts down the daemon. Closing or detaching the TUI leaves daemon-owned runs active.

Managed worktrees stay on the attached repository's mount. Splay tries copy-on-write hydration of portable dependencies and skips unsupported clones. Set `SPLAY_HYDRATE=copy` when starting the daemon to opt into independent copies. Create path-bound Python virtual environments in the managed worktree. Checkpoint refs live under `refs/splay/` and are visible in `git log --all`.

## Verify

```sh
npm test
npm run test:tty
npm run bench
```

Build first. The terminal suite requires Python 3, tmux, and permission to create local Unix sockets. It uses disposable repositories and an isolated tmux server. The benchmark drives the compiled client through a PTY at 112 × 36 and measures each keypress through the completed frame that contains the requested content.
