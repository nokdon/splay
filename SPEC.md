# Splay — Multidimensional Terminal Interface

## 1. Architecture

Splay is a macOS and Linux terminal multiplexer for local coding agents and shells. Each managed branch runs the real interactive `codex`, `agy`, `claude`, or attaching client's `$SHELL` in a PTY rooted in its isolated Git worktree. The CLI owns its screen, input, slash commands, authentication, and permission prompts.

The auto-started `splayd` owns the PTYs and their terminal buffers. It uses `node-pty` for the process and window size and headless xterm for terminal emulation. The thin compiled JavaScript client talks over the private Unix socket, sends input and viewport changes, and paints the terminal cells. Detaching, closing the outer terminal, or killing a client leaves the sessions and their screens in the daemon. An explicit daemon shutdown stops them. The out-of-process TTY guard restores the enclosing terminal even when the client receives SIGKILL.

Keep the SQLite WAL DAG, scratch indexes, private `refs/splay/*` checkpoint refs, same-filesystem worktrees, CoW hydration, crash journal, and conflict-checked Apply and Export. A dedicated SQLite lock protects each state directory from concurrent daemons. Socket paths fit within 90 bytes, with a private short directory for long default paths. Existing repository, branch, and checkpoint records remain usable. Existing clients of the headless agent RPCs can continue using them.

## 2. Layout

The canvas, sidebar, reply history, and checkpoint drawer inherit the terminal defaults through SGR 39 and 49. The client queries the outer terminal's foreground and background with OSC 10 and 11. When available, those colors guide secondary text, tinted tabs and floating panels, diff backgrounds, and color replies to the native CLI. Terminals that skip the color replies use ANSI accents and dim secondary text. The terminal controls window opacity. **Toggle transparent background** in `Ctrl+B` saves the preference, and `--opaque` uses a neutral solid background for one launch. Explicit colors and attributes from the native CLI still render through headless xterm.

Two-line space rows show the task name, repository, and worktree count. Worktree rows show the provider, activity, and nonzero diff stats. Tree connectors carry the active lineage in amber through subtitles and spacer rows. Deeply nested branches share the last indentation column when the sidebar runs out of room. The sidebar offers **new**, **menu**, collapse, and help controls. Right-clicking a row opens its anchored context menu. Each task has an independent root worktree and conversation.

A single top bar shows sibling tabs and **+** on the left. The active tab is bold and underlined. Historical forks show their originating checkpoint's short hash when the tabs leave room. The live or Z/X coordinate and **Diffs** badge stay pinned to the right. The PTY receives the terminal width minus the sidebar and divider, and the terminal height minus the top bar. Layout changes propagate new sizes to the native application.

PTY activity is inferred from output, idle time, and bells. The active branch can show its provider's own approval UI. Background attention never takes keyboard focus.

## 3. Worktrees and Checkpoints

Create a detached sibling worktree at the selected checkpoint and start the chosen interactive program. The new tab action uses the branch tip. A parallel race creates separate siblings at the same checkpoint and can give them the same initial prompt. Discovery uses the attaching client's PATH and standard user bin directories. Codex launches with workspace-write and inherits a source repo's verified trust grant for its managed worktree. Existing logins and native permission prompts remain in effect.

The fork menu offers **Continue with** for a supported native boundary, **Fork with context** for recorded text, and **New session** for a fresh agent or shell. All three share the selected checkpoint and its ancestry. Parallel races start fresh conversations and can use the user-supplied initial prompt. Failures surface in the menu and the user chooses the next action.

Codex forks through App Server `thread/fork` with `lastTurnId`, the destination worktree, and a persisted child thread. Splay checks the binary's schema, verifies the returned thread's identity and final turn, and launches `codex resume` with the child ID. Claude forks through the Agent SDK `forkSession` with `upToMessageId`. Splay moves the child into the destination project's native storage, resumes its UUID, and records the SDK's remapped message ID. Claude Code 2.1.120 crashes on interactive resume. Version 2.1.121 passed the local-endpoint test. Claude's file-undo snapshots start at the fork. Splay rejects Claude worktree paths whose project storage naming it cannot resolve reliably.

Antigravity 1.5.27 supports ACP `session/fork` at the latest step. Its CLI and installed ACP server expose no verified earlier cutoff. Splay enables native Antigravity continuation only at a worktree's verified latest completed native step. It checks the source transcript, replays the child through ACP to verify its prompt sequence and final reply, and verifies that the source remained at the same boundary. The child opens in the isolated worktree with its own conversation ID.

For **Fork with context**, Splay reads recorded prompts and replies from the selected checkpoint's ancestry in chronological order. It recovers older headless replies from the run's event stream and consults worktree-scoped provider transcripts for incomplete interactive records. An exact native identity or a unique prompt and timestamp match ties the reply to its checkpoint. Antigravity's full transcript can supply the middle omitted from its live mirror. When gaps remain, the client displays what each affected turn can supply and asks for explicit approval of that exact partial context before creating a worktree. Fork errors stay visible until dismissed.

Codex loads the messages with `thread/inject_items` in a fresh persisted thread. Claude loads quoted history through `--append-system-prompt-file` from private Splay storage. Antigravity creates a new ACP session with its advertised append-context capability, then opens the saved ID in the CLI. Setup submits no prompt. The text uses the receiving model's context window when the user sends a request. Splay's history graph keeps one copy of each original turn.

Creating a fork persists a native child session without submitting a prompt or invoking the model. Codex and Claude panes on forked worktrees disable shared automatic memory. SQLite records each verified boundary's provider, session ID, native turn or message ID, profile location, and associated Git checkpoint. Native files remain under the user's provider profile. The Git journal rolls back a failed worktree creation and can finish registering a verified child after interruption. If a provider writes a child before it returns the child's ID and the operation crashes, the provider may retain an unopened session while Splay rolls back its worktree.

Each managed worktree is watched for edits. After changes settle, Splay records an immutable checkpoint when the content differs from its tip. Manual checkpoints are also available. Checkpoints include untracked, non-ignored files via a scratch Git index. Source HEAD, branches, and staging remain intact. Private refs keep checkpoints reachable through Git GC. Worktrees stay on the source filesystem to use APFS clones on macOS or reflinks on Linux. Full dependency copies are opt-in.

The daemon indexes prompts and replies from the managed Codex, Antigravity, and Claude sessions using their native local records and terminal output anchors. Each completed turn owns an immutable checkpoint even when the tree is identical to its parent. A native boundary requires an observed completion and a second transcript check after Git capture. An overlapping submission or a gap in the provider records prevents the daemon from presenting the code as verified for that reply. Manual checkpoints can inherit the last verified boundary when the pane stays idle throughout capture. Splay's display archives are separate from native session storage and mark incomplete previews caused by missing records or the size cap. Live input and output remain in the native PTY. Historical turns occupy the main pane with stacked headers, an isolated formatted reply, and any inline diff. Scroll positions are independent per turn, and X navigation retains the requested Z depth across shorter branches.

Detaching preserves live PTYs. After an agent process exits, its pane opens the user's shell in the same worktree and keeps the last managed session identity for explicit resumption. Shell commands and manually launched agents use the ordinary terminal path. After a daemon restart, Splay can resume identified sessions through their original provider profiles. It skips inherited transcript records when indexing new Splay turns. Provider turns written while Splay was offline can still be read in the native session. They need a separately verified Git checkpoint to be used as Splay fork points.

The client and daemon verify the wire version and the compiled build ID before attaching. Old daemons stay running until the user explicitly shuts them down. The installer activates a new release through the launcher symlink and retains prior release files for running processes.

The **Diffs** drawer opens over the PTY and takes keyboard focus. Browse the checkpoint list using arrows or j/k and inspect each parent-to-child diff. Fork from a checkpoint with verified Git state. Compare the active worktree with a sibling, or preview, confirm, and apply the branch's net changes to the source with its staging intact. Export creates a clean Git branch from the source baseline. Apply or Export can prune an unused clean worktree. A worktree with a live PTY stays available.

Space and branch renames retain their identities. Confirmed branch deletion stops its terminal and removes its managed worktree, with a fallback to an available parent or sibling. Confirmed space deletion stops its terminals, removes its managed worktrees, and clears its checkpoint refs and saved history. The daemon journals space cleanup so it can resume after an interruption.

## 4. Input

With the terminal focused, normal typing, arrows, slash commands, Escape, and Ctrl+C go to the CLI. Page Up and Page Down use the normal terminal buffer's scrollback when available. Full-screen CLI panes receive their own page keys. Mouse events inside the pane use pane-relative coordinates. The wheel goes to the CLI when it requests mouse events, or to the terminal scrollback when available. The wheel over the worktree list browses the sidebar while the active worktree retains focus.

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

- Emulate the full terminal stream in the daemon, preserving RGB, indexed colors, and attributes in managed panes and captured turn text. Batch screen updates to at most 60 Hz and paint changed cells with DEC 2026 synchronized output where supported. Prepare highlighted reply and diff pages off the input loop. The visible reply and inline diff can share a worker round trip. Visible pages take precedence over bounded readahead batches.
- Verify typed input, raw terminal controls, truecolor, mouse and wheel, right-edge rendering after resize, exact reattach, and simultaneous worktrees against real PTYs on Linux and Apple Silicon macOS. Check pure questions, editable turns, and historical forks for each supported native record format.
- Retain the Git isolation, APFS clone, Btrfs reflink, Git GC, journal recovery, Apply and Export, and SIGKILL TTY guard checks. Benchmark the 600-turn and 50,000-line fixture at 120 Hz in the dedicated Performance CI workflow. Measure Splay from key receipt through the matching synchronized frame write and PTY wall time from key dispatch through reading that frame. Keep the 16 ms target and report p50, p95, p99, maximum, and sample counts for both. Hosted performance jobs gate Splay p99 and PTY p99 below 16 ms, plus PTY p95 below 10 ms. Isolated maximum misses are reported as warnings. Local `max` mode gates both maxima below 16 ms. [Validation levels](AGENTS.md#validation-levels)
