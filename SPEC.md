# SPEC: Splay — 4D Spatial TUI for Local Coding Agents

## 1. Core Thesis
Linear terminal scrollback is broken for coding agents: it buries code diffs inside thousands of lines of noisy tool output, forces endless scrolling to review earlier steps, and causes parallel forked sessions to collide on the same files on disk.

**Goal:** Build **`splay`**, a **100% pure native Terminal UI (TUI)**—no web browser, no Electron, no GUI bloat—that orchestrates local coding agents across four orthogonal axes inside your terminal with `lazygit` / `yazi`-level speed and clarity.

> **Autonomy Note:** Inspect the host's installed toolchains (e.g., Rust, Go, Node/Bun) and pick the sharpest stack for a blazing-fast, zero-flicker native TUI (strongly prefer compiled native TUI stacks like Rust `ratatui` or Go `bubbletea` if installed, or ultra-lean Node/TS if not). Optimize ruthlessly for startup speed, `< 16ms` render latency, and rock-solid terminal/process hygiene.

## 2. The 4-Axis Spatial Invariant (Pure Terminal Edition)
Decouple reading, checkpoint history, parallel agent branches, and workspaces across four clean axes:

| Axis | Terminal Visual | Responsibility |
| :--- | :--- | :--- |
| **Y (Up / Down)** | Main full-height viewport | Scroll inside the **active turn** (syntax-highlighted diffs, structured reasoning, collapsible tool pills). Every turn independently preserves its exact Y-scroll line offset. |
| **Z (In / Out Depth)** | **Stacked receding header cards** above the active border (`Z-2`, `Z-1` dimmed above; `Z+1` peek line below) | Time-travel backward and forward through agent turns/checkpoints in the active branch. Scrubbing Z scrubs live repo diffs step-by-step. |
| **X (Left / Right)** | **Crisp branch rail / edge indicators** showing sibling branches + live status icons (`⠋` running, `●` done, `!` approval, `✗` err) | Switch between **sibling branches** running in isolated Git worktrees from a common fork point. Retain the user's requested Z-depth when crossing shorter branches so returning restores their exact depth. |
| **W (4th Dimension)** | Instant fuzzy-finder modal (`Ctrl+P` / `Ctrl+K`) + quick slots | Zero-latency switching across separate repositories and top-level tasks, restoring each task's last active branch and turn. |

## 3. Non-Negotiable Performance & TUI Craft Constraints ("Speed of Light")
1. **100% Pure Terminal:** Never open a browser or spawn web views. Launch instantly via `splay` inside any Git repo.
2. **Sub-Frame Rendering (< 16ms) & Zero Flicker:** Use diff-based screen rendering and synchronized output (`DEC mode 2026` where supported) so scrubbing Z and X at 60–120Hz never tears or flickers.
3. **Viewport-Only Virtualization:** Never render full diffs or 50,000-line tool logs into cell buffers at once—only lay out visible rows + tiny overscan.
4. **Off-Thread Heavy Work:** Syntax highlighting, Git diffing, and fuzzy search must run off the render/input loop so keystrokes never stutter.
5. **Streaming Backpressure:** Spool raw agent stdout/tool logs to disk, coalesce rapid updates to display refresh ticks, and cap inline tool previews with lazy expansion.
6. **Panic-Safe Terminal Hygiene:** Guarantee restoration of terminal state (leave alternate screen, disable raw mode & mouse reporting, restore cursor) on exit, `SIGINT`, `SIGTERM`, or panic—never leave the user's terminal broken.

## 4. Core Architectural Pillars

### A. Transparent Local Daemon + Thin TUI Client
* Run a lightweight local background daemon (`splayd`, auto-started transparently on `splay`, talking over a **Unix Domain Socket**) with local SQLite (WAL mode) persistence.
* **Critical Lifecycle Rule:** Detaching or closing the terminal (`q` or closing a tmux pane) must **NOT** kill active agent runs. Re-running `splay` reattaches instantly to live streams. Only explicit Cancel, Branch Delete, or explicit Daemon Shutdown terminates agent process trees.
* Model tasks as a **DAG / Tree** of turns: forking is O(1) with zero history duplication, and each parent remembers its last visited child ID.

### B. Zero-Collision Git Isolation Engine
* **Invisible Z-Checkpoints:** At turn boundaries, stage into a scratch `GIT_INDEX_FILE` (including untracked non-ignored files), create a snapshot via `git write-tree` + `git commit-tree`, and pin under private `refs/splay/*` refs so `git gc` never prunes them while keeping real branches, `HEAD`, and the user's staging area completely untouched.
* **Isolated X-Worktrees:** Forking spawns a detached Git worktree at the selected checkpoint with a durable operation journal for crash recovery and clean pruning.
* **Fast Linux Worktree Hydration:** Try instant copy-on-write (`--reflink=always`) first. On filesystems without reflinks (e.g., `ext4`), do **NOT** silently deep-copy huge folders like `node_modules`/`.venv`—default to fast symlinking or skipping, keeping full copy / per-worktree install strictly opt-in so X-forking stays instantaneous.
* **Clean Apply / Export:** Safely apply a winning branch's net diff back to the main workspace (checking touched paths for conflicts first) or export it as a clean Git branch, then prune temporary worktrees.

### C. Pluggable Coding Agent Runtime Layer (`claude`, `codex`, `agy`)
Auto-detect locally installed binaries via `PATH` and reuse existing local CLI authentication (no extra API keys):
1. **Claude Code (`claude`):** Headless NDJSON streaming (`-p --output-format stream-json`, plus `--input-format stream-json` for persistent streaming) and `--resume <id>` / `--fork-session`. *Worktree Gotcha:* Claude scopes sessions by working directory path—verify whether cross-worktree `--fork-session` resolves, and fall back to clean compact transcript handoff through the selected checkpoint if not.
2. **OpenAI Codex CLI (`codex`):** Headless NDJSON (`codex exec --json`), `codex exec resume`, and `codex exec fork`. *Two Worktree Gotchas:* (1) `codex exec` defaults to read-only sandbox—explicitly enable writable workspace sandboxing (`-s workspace-write` or user policy) on managed worktrees; (2) handle inherited trust for managed worktrees derived from a trusted repo so `AGENTS.md` / `.codex/config.toml` / MCPs load properly.
3. **Google Antigravity CLI (`agy`):** Prefer native ACP server (`agy acp`) for structured streaming and interactive permission gates; fall back cleanly to headless print mode (`agy -p --output-format stream-json`).
* **Verification Rule:** Inspect live `--help` / versions on the host before hardcoding CLI flags or JSON event schemas.

## 5. Pure Terminal Ergonomics ("Pure Signal")
* **Diff-First Default:** Completed turns open straight to crisp syntax-highlighted diffs (`Z-1 → Z`). Toggle cleanly between Diff-Only (Code Scrub), Diff + Trace, and Cross-Branch Diff (`X` vs `X±1`).
* **Conflict-Free Keyboard + Mouse Controls:**
  * **Y (Read active turn):** `j / k`, `↓ / ↑`, `Ctrl+d / Ctrl+u`, `g / G`, and native mouse wheel.
  * **Z (Scrub turns in depth):** `J / K` (Shift+j/k) or `[ / ]` (plus `Alt+Scroll` where terminal supports it).
  * **X (Switch sibling worktrees):** `h / l` or `← / →` (instant horizontal branch hop).
  * **Actions:** `i` / `Enter` = prompt input bar (all navigation keys cleanly yield while typing); `b` = fork worktree here; `B` = parallel Agent Race (prompt once → run 2+ agents side-by-side on sibling worktrees); `c` = Code-Only scrub mode; `d` = Cross-Branch diff (`X` vs `X±1`); `m` = Apply/Merge winning branch; `y` = Yank diff/code block to system clipboard via OSC 52; `t` = toggle compact Unicode DAG minimap; `Ctrl+P` = W-axis fuzzy switcher.
* **Non-Blocking Background Approvals:** If an agent on another X-branch pauses waiting for permission, show a crisp 1-line bottom banner (`[X+1 agy] Run: npm test  [y] Allow  [n] Deny  [x] Jump`) without stealing your active viewport.

## 6. Phased Delivery & Verification Bar
* **Phase 1 — Spatial TUI Engine & Git Backbone:** Build `splayd` (Unix socket + SQLite WAL + Git shadow checkpoints + worktree pool + crash journal) and the `splay` TUI client (stacked Z-headers, X-branch rail, virtualized syntax-highlighted diff viewer). Test on disposable repos (avoid mutating any parent Git repo). Benchmark a 600-turn multi-repo/multi-branch fixture: verify `< 16ms` render frames, exact Y-scroll restoration, zero terminal corruption on `SIGKILL`/`SIGINT`, and zero-collision worktree isolation.
* **Phase 2 — Live Agents & Apply:** Wire `claude`, `codex`, and `agy` adapters with disk-spooled output, refresh-coalesced streaming, worktree fork/resume verification, and conflict-checked Apply/Export.
* **Phase 3 — Racing & Polish:** Add parallel Agent Race (`B`), Cross-Branch Diff (`d`), Code-Only scrub (`c`), background approval bar, OSC 52 yank, DAG minimap, and W-axis fuzzy switcher.
