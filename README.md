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

| Input | Action |
|---|---|
| Type, then `Enter` | Send a prompt at the branch tip |
| `Shift+Enter` or `Alt+Enter` | Insert a newline. Bracketed paste also keeps multiline text intact |
| Wheel, `PgUp` / `PgDn`, `Ctrl+U` / `Ctrl+D` | Scroll the active turn |
| `Alt+↑↓` or `Ctrl+↑↓` | Move through checkpoints |
| `Alt+←→` or `Ctrl+←→` | Switch sibling worktrees at the requested depth |
| `Ctrl+P` or `/tasks` | Find a repository or task |
| `Esc` | Close a picker or cancel the current branch's run |
| `Ctrl+C`, `/quit` | Detach. `Ctrl+D` also detaches at the bottom with an empty composer |

Type `/` to open the command picker. Use `/agent` to choose a provider, `/fork` to branch from the checkpoint on screen, or `/race` to choose several agents and send one prompt to their sibling worktrees. `/code` shows diffs on their own, `/diff` compares a sibling checkpoint, and `/tree` shows the checkpoint graph. `/copy` uses OSC 52 to copy the reply or diff. `/log` opens the full tool log.

Use `/apply` to preview and confirm changes and `/export` to create a clean Git branch. `/checkpoint` records manual edits, `/delete` confirms worktree removal, and `/help` shows keyboard controls.

`splay --shutdown` explicitly shuts down the daemon. Closing or detaching the TUI leaves daemon-owned runs active.

Splay looks for `claude`, `codex`, and `agy` using each attaching shell's PATH and standard user bin directories. The adapters use their existing logins. Antigravity uses ACP when available. Its approval strip offers `1` to allow once, `2` to deny, and `3` to jump to the requesting worktree. Add `Alt` when you have a draft. Codex edits with its workspace-write sandbox. Splay passes Codex's trust flag only when it can verify that the source repo already has an explicit trust grant.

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
