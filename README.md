# Splay

<!-- Hero screenshot or GIF goes here. -->

Splay is a terminal multiplexer for coding agents and Git worktrees on macOS (Apple Silicon and Intel) and Linux. It runs the real interactive Codex, Antigravity, Claude Code, or shell in each managed worktree. The daemon keeps terminals and Git checkpoints available when you detach.

## Run

Requires Node.js 22.13 or later and Git. On macOS, use a Node build for your Mac's architecture. Apple's Command Line Tools (`xcode-select --install`) provide Git and the compiler used if the native PTY module needs to build from source. On Linux, building the native module needs Python, make, and a C++ compiler.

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

### macOS keyboard setup

Use **Option+↑/↓** to browse turns and **Option+←/→** to switch branches when Mission Control captures Ctrl+arrows. You can also use Ctrl+arrows if you free those shortcuts in System Settings. In Ghostty, set `macos-option-as-alt = left`. In iTerm2, set **Profiles → Keys → Left Option Key** to **+Esc**. [Ghostty settings](https://ghostty.org/docs/config/reference#macos-option-as-alt) · [iTerm2 settings](https://iterm2.com/documentation-preferences-profiles-keys.html)

If the terminal maps Option+arrows to word movement, configure the four directions to send `ESC [1;3A`, `ESC [1;3B`, `ESC [1;3D`, and `ESC [1;3C` respectively. Use `csi:1;3A` (and the corresponding endings) in Ghostty or **Send Escape Sequence** with `[1;3A` in iTerm2. [Ghostty keybindings](https://ghostty.org/docs/config/keybind/reference#csi) · [iTerm2 key mappings](https://iterm2.com/documentation-preferences-profiles-keys.html)

| Input | Action |
| --- | --- |
| Ctrl+B or click menu | Open the command palette. Type to filter, use ↑/↓ to select, and press Enter to run |
| Switch space in the palette | Fuzzy-find a space, repository, or chat |
| Ctrl+Shift+Up / Ctrl+Shift+Down | Cycle through spaces |
| Alt+1 through Alt+9 | Jump to a space in sidebar order |
| Ctrl+G | Toggle the diff and checkpoint drawer |
| Ctrl+Up / Ctrl+Down, Alt+Up / Alt+Down, or Alt+wheel | Review one completed turn at a time in the main pane |
| Ctrl+Left / Ctrl+Right or Alt+Left / Alt+Right | Switch sibling worktrees |
| Shift+arrows in turn history or the drawer | Move through turns or sibling worktrees. In Live, the CLI receives Shift+arrows for selection |
| Click a space, branch row, or tab | Switch to that repository, task, or worktree |
| Right-click a space or worktree row | Open its context menu |
| Click new or + | Create a chat, attach a repository, or fork an isolated worktree |
| Click « or » | Collapse or expand the sidebar |
| ? in the palette, history, or drawer | Show keyboard shortcuts. The sidebar also has a ? help button |
| Up / Down or j / k in the drawer | Move through checkpoints |
| Mouse wheel or PgUp / PgDn in the drawer | Scroll the diff |
| d / m / e in the drawer | Compare with a sibling / preview Apply / Export |
| c / f in the drawer | Record a checkpoint / fork from the selected checkpoint |
| d / b in turn history | Toggle the inline diff view / fork from the displayed turn |
| c in turn history | Toggle code-only scrub across turns and branches |
| y in turn history or the drawer | Copy code, the diff, or the reply using OSC 52 |
| Esc in history or the drawer | Return focus to the interactive CLI |

In the main pane, typing, Escape, Ctrl+C, and slash commands go to the running program. Mouse reports use the pane's own coordinates. Opening the drawer or detaching keeps all PTYs alive. Reattach with `splay` to see the same sessions. When multiple clients view one pane, the most recently focused client sets the PTY size. Use `splay --shutdown` or the explicit menu action to end all daemon-owned sessions.

Splay looks for agents using the attaching shell's PATH and standard bin directories, including `~/.local/bin`, `/opt/homebrew/bin` on macOS, and `/usr/local/bin`. The programs use their existing logins and native permission prompts. Codex launches with workspace-write and inherits a trust grant only when the attached source repo has a verified grant.

Each managed PTY advertises truecolor and uses a UTF-8 locale. Native RGB, palette indices, and text attributes survive the PTY renderer and are reused where captured lines match the archived reply. OSC 52 copying requires clipboard support in the host terminal.

The canvas uses your terminal's default background, including any translucency set in the terminal profile. Tabs, selections, diff highlights, and menus retain their espresso tints. Use **Toggle Transparent / Solid Background** in the command palette to save your choice in `~/.config/splay/config.json` or `$XDG_CONFIG_HOME/splay/config.json` if set. `splay --opaque` uses solid espresso for the current launch.

## Worktrees and checkpoints

Splay indexes completed questions from each managed CLI's local session records and uses terminal output anchors when needed. A prompt and reply get their own Z turn even when the worktree has zero changes. Each turn keeps its scroll position independently. Moving forward past the newest turn returns to the live CLI.

Splay stages into a scratch index and keeps each turn's snapshot under `refs/splay/`. Edits outside an agent turn also get debounced checkpoints, and the drawer supports manual capture. Historical snapshots can seed new detached worktrees. Earlier native transcripts can be recovered when a managed branch still points to its original fork checkpoint. A parallel race can give the same initial prompt to multiple agents in separate worktrees.

Managed worktrees stay on the attached repository's filesystem. Splay uses APFS clones on macOS and reflinks on compatible Linux filesystems for copy-on-write hydration of portable dependencies. Set `SPLAY_HYDRATE=copy` when starting the daemon to opt into independent copies where clones are unavailable. Create path-bound Python virtual environments in the managed worktree.

Apply previews the net changes, rechecks touched paths against the source baseline, and preserves source staging. Export produces a regular Git commit with the branch's net changes. A successful operation can prune an unused clean worktree. Live panes keep their worktrees.

Spaces keep their own branch, checkpoint, and scroll position. A new chat gets a separate root worktree. Forks start from the selected checkpoint and take a name from their first prompt. The sidebar lights the active branch's lineage, and the top bar shows the originating checkpoint's short hash for historical forks when space permits. Rename actions in the palette and sidebar context menus open a field prefilled with the current name.

**Delete branch** stops that terminal and removes its managed worktree, including unmerged edits. Splay selects a surviving parent or sibling when the active branch is deleted. **Delete space** stops all of its terminals and removes its managed worktrees, saved history, and private checkpoint refs. Each action asks for confirmation. The source checkout, staging area, Git branches, and other spaces are preserved. **Switch branch agent** asks before replacing a live terminal in the same worktree.

**Prune unused branches & checkpoints** previews cleanup in the current space. It removes empty, inactive forks and private checkpoint refs no longer reached by a retained branch. It preserves live panes, checked-out work, and checkpoints shared by surviving forks.

## Verify

```sh
npm run build
npm test
npm run test:tty
npm run bench
npm run test:live:pty -- codex agy claude
```

The terminal suite uses disposable Git repositories, private Unix sockets, Python 3, and an isolated tmux server. The benchmark drives the compiled client through a 112×36 PTY and measures input through the completed frame with the requested content. It reports p99, maximum latency, and the count of samples under 16 ms. CI requires p99 under 16 ms on Linux, Apple Silicon, and Intel macOS, with a strict maximum under 16 ms on Linux and Apple Silicon. Local runs use the strict maximum by default.

The live smoke test launches installed interactive CLIs and exercises redraw and resize without submitting model prompts. The headless adapter smoke test is available as `npm run test:live -- codex agy`.
