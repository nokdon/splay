# Splay — Terminal Multiplexer for Git Worktrees

## 1. Architecture

Splay is a macOS and Linux terminal multiplexer for local coding agents and shells. Each managed branch runs the real interactive `codex`, `agy`, `claude`, or attaching client's `$SHELL` in a PTY rooted in its isolated Git worktree. The CLI owns its screen, input, slash commands, authentication, and permission prompts.

The auto-started `splayd` owns the PTYs and their terminal buffers. It uses `node-pty` for the process and window size and headless xterm for terminal emulation. The thin compiled JavaScript client talks over the private Unix socket, sends input and viewport changes, and paints the terminal cells. Detaching, closing the outer terminal, or killing a client leaves the sessions and their screens in the daemon. An explicit daemon shutdown stops them. The out-of-process TTY guard restores the enclosing terminal even when the client receives SIGKILL.

Keep the SQLite WAL DAG, scratch indexes, private `refs/splay/*` checkpoint refs, same-filesystem worktrees, CoW hydration, crash journal, and conflict-checked Apply and Export. A dedicated SQLite lock protects each state directory from concurrent daemons. Socket paths fit within 90 bytes, with a private short directory for long default paths. Existing repository, branch, and checkpoint records remain usable. Existing clients of the headless agent RPCs can continue using them.

## 2. Layout

The outer UI uses the host terminal's default background for the canvas and espresso tints for panels, selections, and diffs. The command palette can save a solid espresso background preference, and `--opaque` selects solid backgrounds for a launch. Two-line space rows show the task name, repository, and worktree count. Worktree rows show agent activity and right-aligned nonzero diff stats. The warm taupe tree connectors span subtitles and spacer rows, with amber marking the active branch's lineage. The sidebar offers **new**, **menu**, collapse, and help controls. Right-clicking a row opens its anchored context menu. A new task has an independent root worktree and conversation.

A single top bar above the pane shows padded sibling branch tabs and **+** on the left. The active tab uses toasted-peach with dark text. Historical forks show the originating checkpoint's short hash when the tabs leave room. The live or Z/X coordinate and **Diffs** badge are pinned to the right. The PTY receives the terminal width minus the sidebar and divider, and the terminal height minus the top bar. Layout changes propagate new sizes to the running application.

PTY activity is inferred from output, idle time, and bells. The active branch can show its provider's own approval UI. Background attention never takes keyboard focus.

## 3. Worktrees and Checkpoints

Create a detached sibling worktree at the selected checkpoint and start the chosen interactive program. The new tab action uses the branch tip. A parallel race creates separate siblings at the same checkpoint and can give them the same initial prompt. Discovery uses the attaching client's PATH and standard user bin directories. Codex launches with workspace-write and inherits a source repo's verified trust grant for its managed worktree. Existing logins and native permission prompts remain in effect.

Agent forks seed the native interactive CLI with the archived user and assistant messages on the selected checkpoint's ancestry. This includes Q&A turns and carries across agents. Each child has its own native session. Splay leaves the source session intact and excludes subsequent turns from the handoff. It disables shared automatic memory for forked Codex and Claude panes. A race adds its initial request to the same startup prompt. The handoff itself adds no Splay turn. Shell forks carry the Git checkpoint only. An unreadable archive or a prompt larger than 120 KiB stops the launch with an error.

Each managed worktree is watched for edits. After changes settle, Splay records an immutable checkpoint when the content differs from its tip. Manual checkpoints are also available. Checkpoints include untracked, non-ignored files via a scratch Git index. Source HEAD, branches, and staging remain intact. Private refs keep checkpoints reachable through Git GC. Worktrees stay on the source filesystem to use APFS clones on macOS or reflinks on Linux. Full dependency copies are opt-in.

The daemon indexes prompts and replies from the managed Codex, Antigravity, and Claude sessions using their native local records and terminal output anchors. Each completed turn owns an immutable checkpoint even when the tree is identical to its parent. Live input and output remain in the native PTY. Historical turns occupy the main pane with stacked headers, an isolated formatted reply, and any inline diff. Scroll positions are independent per turn, and X navigation retains the requested Z depth across shorter branches.

The **Diffs** drawer opens over the PTY and takes keyboard focus. Browse the checkpoint list using arrows or j/k and inspect each parent-to-child diff. Fork from any checkpoint. Compare the active worktree with a sibling, or preview, confirm, and apply the branch's net changes to the source with its staging intact. Export creates a clean Git branch from the source baseline. Apply or Export can prune an unused clean worktree. A worktree with a live PTY stays available.

Space and branch renames retain their identities. Confirmed branch deletion stops its terminal and removes its managed worktree, with a fallback to an available parent or sibling. Confirmed space deletion stops its terminals, removes its managed worktrees, and clears its checkpoint refs and saved history. The daemon journals space cleanup so it can resume after an interruption.

## 4. Input

With the terminal focused, normal typing, arrows, slash commands, Escape, and Ctrl+C go to the CLI. Mouse events inside the pane use pane-relative coordinates. The wheel goes to the CLI when it requests mouse events, or to the terminal scrollback when available. With a Splay view focused, its own mouse and keyboard controls take effect.

| Input | Action |
| --- | --- |
| Ctrl+Left / Ctrl+Right or Alt+Left / Alt+Right | Switch sibling worktrees |
| Ctrl+Up / Ctrl+Down, Alt+Up / Alt+Down, or Alt+wheel | Review turns in the main pane |
| Shift+arrows in history or the drawer | Navigate turns and branches while Splay has focus |
| Ctrl+G or Diffs badge | Toggle the checkpoint drawer |
| Ctrl+B or menu | Open the fuzzy command palette |
| Switch space in the palette | Fuzzy-find a space, repository, or task |
| Right-click a sidebar row | Open its context menu |
| ? in the palette, history, or drawer | Show keyboard shortcuts |
| Ctrl+Shift+Up / Ctrl+Shift+Down or Alt+1…9 | Cycle through spaces or select a sidebar slot, restoring that space's branch, turn, and scroll position |
| Up / Down or j / k in drawer | Select a checkpoint |
| d / m / e in drawer | Compare siblings / preview Apply / Export |
| c / f in drawer | Record a checkpoint / fork selected checkpoint |
| d / b in turn history | Toggle the diff / fork from this turn |
| c in turn history | Toggle code-only scrub |
| y in turn history or the drawer | Copy code, the diff, or the reply using OSC 52 |
| Esc or past the newest turn | Return focus to the CLI |

The command palette groups actions into Branches, Spaces, Checkpoints & Diffs, and Session & View. The search field is focused when it opens. Arrow keys move the selection, Enter runs it, and Esc returns focus to the previous view.

## 5. Performance and Verification

- Emulate the full terminal stream in the daemon, preserving RGB, indexed colors, and attributes in managed panes and captured turn text. Batch screen updates to at most 60 Hz and paint changed cells with DEC 2026 synchronized output where supported. Render visible diff rows with line-number gutters and syntax highlighting prepared off the input loop.
- Verify typed input, raw terminal controls, truecolor, mouse and wheel, right-edge rendering after resize, exact reattach, and simultaneous worktrees against real PTYs on Linux and both macOS architectures. Check pure questions, editable turns, and historical forks for each supported native record format.
- Retain the Git isolation, APFS clone, Btrfs reflink, Git GC, journal recovery, Apply and Export, and SIGKILL TTY guard checks. Benchmark PTY navigation on the 600-turn and 50,000-line fixture. CI enforces p99 below 16 ms on Linux and both macOS architectures. Linux CI and the default local benchmark enforce the maximum below 16 ms. Report the maximum and sample counts on every runner.
