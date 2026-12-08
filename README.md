# Splay

Splay is a Linux terminal cockpit for driving local coding agents, inspecting Git checkpoints, and exploring sibling worktrees.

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
| `a` | Cycle the installed coding agents |
| `i` / `Enter` | Prompt the selected agent at the branch tip |
| `s` | Record the active worktree as a labeled checkpoint |
| `b` | Fork from the checkpoint on screen |
| `m` | Preview the branch's net changes and confirm Apply |
| `e` | Export a clean Git branch with the net changes |
| `D` | Confirm deletion of the managed worktree |
| `v` | Toggle the current turn's tool log when available |
| `Ctrl+X` | Cancel the active run |
| `q` | Detach |

`splay --shutdown` explicitly shuts down the daemon. Closing or detaching the TUI leaves daemon-owned runs active.
If you are upgrading an already running Phase 1 daemon, use `splay --shutdown` after its runs finish so the next launch starts the updated daemon.

Splay detects `claude`, `codex`, and `agy` on PATH and uses their existing logins. Antigravity uses ACP when available. Choose `y` or `n` on its permission line to allow the current request once or deny it. Codex edits with its workspace-write sandbox. Splay passes Codex's trust flag only when it can verify that the source repo already has an explicit trust grant.

Each agent turn writes raw stdout, stderr, and normalized events under the daemon's state directory. The TUI displays output from disk and creates a Git checkpoint when the turn ends. Native continuation and forks are used when the saved provider session still matches the selected checkpoint. If a native session is unavailable, the new session receives a bounded transcript through that checkpoint.

Apply checks the source checkout against the original task snapshot and writes the branch delta into the working tree. Export makes a regular Git commit on the original source HEAD with only the net changes. A successful operation prunes the managed worktree when it has no unrecorded edits.

Managed worktrees stay on the attached repository's mount. Splay tries copy-on-write hydration of portable dependencies and skips unsupported clones. Set `SPLAY_HYDRATE=copy` when starting the daemon to opt into independent copies. Create path-bound Python virtual environments in the managed worktree. Checkpoint refs live under `refs/splay/` and are visible in `git log --all`.

## Verify

```sh
npm test
npm run test:tty
npm run bench
npm run test:live -- codex agy
```

Build first. The terminal suite requires Python 3, tmux, and permission to create local Unix sockets. It uses disposable repositories and an isolated tmux server. The benchmark drives the compiled client through a PTY at 112 × 36 and measures each keypress through the completed frame that contains the requested content.

The live smoke test uses existing provider logins and disposable worktrees. Run `npm run test:live -- claude` to verify Claude after signing in.
