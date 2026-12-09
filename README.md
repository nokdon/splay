# Splay

**AI conversations are a space, not a stream.**

Move through your coding conversations in four directions. Revisit an earlier prompt, fork another approach, switch tasks, and return exactly where you left off.

Run the native **Codex**, **Claude Code**, and **Antigravity** CLIs inside your terminal with your existing logins.

[Install](#install) · [Watch the MP4](docs/demo.mp4) · [Keys](#keys)

![Splay in action. Revisit a cache implementation, fork it, and switch tasks without losing your place.](docs/demo.gif)

Splay runs on Linux and macOS (Apple Silicon and Intel). The demo uses scripted agent replies in the real application, including real checkpoints and isolated worktrees.

## Four directions

| Axis | Where you go | Key |
| --- | --- | --- |
| **Y · Content** | Scroll within one reply | ↑ / ↓, Page Up / Down, or mouse wheel in history |
| **Z · History** | Step through prompts, replies, and their code checkpoints | Alt+↑ / ↓ |
| **X · Alternatives** | Move between different approaches to the same task | Alt+← / → |
| **W · Spaces** | Switch tasks or repositories | Alt+1…9, or Ctrl+B → **Switch space** |

Each turn remembers its own reading position, including questions that changed no files. If a branch has fewer turns, Splay brings back your requested depth when you return to a branch that has it. Switching spaces restores the branch, turn, and reading position you left behind.

## Install

You need Node.js 22.13 or later, npm, Git, and a signed-in agent CLI.

```sh
curl -fsSL https://raw.githubusercontent.com/nokdon/splay/main/install.sh | sh
cd path/to/your/repo
splay
```

Splay opens Codex when available and your shell otherwise. Use `splay --agent claude` or `splay --agent agy` to choose another agent. Try two prompts, press **Alt+↑** to revisit a reply, then **b** to fork. **Esc** returns you to the live agent.

<details>
<summary>PATH, pinned installs, and updates</summary>

The installer links `splay` into `~/.local/bin`. Add that directory to your shell's PATH if needed. In Fish, use `fish_add_path ~/.local/bin`. The installer needs no `sudo`.

```sh
export PATH="$HOME/.local/bin:$PATH"
```

To pin an install, set `SPLAY_VERSION` to a Git tag or full commit SHA. You can also fetch the installer from that same revision.

```sh
ref=YOUR_COMMIT_SHA
curl -fsSL "https://raw.githubusercontent.com/nokdon/splay/$ref/install.sh" | SPLAY_VERSION="$ref" sh
splay --version
```

Rerun the installer to update. The new client keeps running sessions in the old daemon until you explicitly stop it. When you are ready to close those terminals, run `splay --shutdown`, then `splay`. Saved worktrees, checkpoints, and provider session IDs stay available. To uninstall the command, stop the daemon when ready and unlink the installer-created `~/.local/bin/splay` symlink. Installed builds are kept under `$XDG_DATA_HOME/splay` (default `~/.local/share/splay`) and session data under `$XDG_STATE_HOME/splay` (default `~/.local/state/splay`). Git worktrees and native provider records have their own storage.

If `node-pty` needs to build from source, install Apple's Command Line Tools on macOS (`xcode-select --install`) or Python 3, make, and a C++ compiler on Linux.

</details>

## Three ways to fork

Press **b** in history to restore that turn's code in a new Git worktree. The menu lets you choose how the agent starts.

| Mode | What the agent gets |
| --- | --- |
| **Continue with** | An independent native session through the selected verified turn, using the original provider. |
| **Fork with context** | A fresh session with the recorded prompts and replies through that turn. Choose any supported receiving agent. |
| **New session** | A fresh agent or shell at the selected code checkpoint. |

Native forks support historical boundaries in Codex and Claude Code when Splay can verify them. Antigravity 1.5.27 exposes native forking at the latest verified turn. Claude Code 2.1.120 crashes on interactive resume. Version 2.1.121 passed local-endpoint integration tests. [Provider requirements and verification](SPEC.md#3-worktrees-and-checkpoints)

Context forks submit no setup request. The recorded text uses the receiving model's context window on the next request. Splay can recover incomplete older replies from provider transcripts and event logs. If a gap remains, the fork menu shows the affected turns and asks you to approve the available partial context.

## Stay in the session

- **Review:** Read formatted replies, fenced code, supported math, and rendered plots. Press **c** for code only or **d** for the selected turn's syntax-highlighted diff.
- **Keep an approach:** Open **Ctrl+G** to compare branches, conflict-check and apply changes to the source checkout, or export a regular Git branch.
- **Leave and return:** Detach to keep native agents running. When an agent exits, its worktree drops to your shell. Choose **Ctrl+B → Resume** to reopen its saved conversation.
- **Start a new task:** Use **Ctrl+B → New chat / task in repo** for an independent space, or **Attach another repo**.

## Agent sounds

Splay chimes when an agent finishes in another branch or space, while you read history, or when your terminal loses focus. A request alert also plays in the live pane. The sidebar and branch tabs show `✓` for a completion you haven't seen and `!` for a request. Return to the live pane to acknowledge a completion, or respond to the agent to clear a request. Your view stays where you left it.

Use **Ctrl+B → Toggle notification sounds**, **Preview completion sound**, or **Preview attention sound**. Sounds are on by default. In tmux, set `focus-events on` so Splay can tell when you leave the terminal. Background branches and spaces can still notify in terminals without focus reporting.

Splay uses native completed-turn records from Codex, Claude Code, and Antigravity. Codex reports approvals and supported questions through its terminal notifications. Claude Code reports permission and form prompts through a session-scoped notification hook when workspace policy permits hooks. These alerts can arrive after Claude Code's own notification delay. Antigravity reports tool confirmations, including questions issued as tools, through its terminal notifications. The Antigravity ACP adapter also reports its permission requests. Audible alerts depend on the events the installed CLI exposes. Terminal inactivity and a generic bell do not trigger sounds.

macOS uses `afplay`. Linux tries `pw-play`, `paplay`, `ffplay`, `mpg123`, then `mpv`. Playback uses the daemon's local audio session, even while the client is detached. The indicators remain available when audio is muted or no player is installed.

<details>
<summary>Custom sounds and per-agent settings</summary>

Add `notifications` to `~/.config/splay/config.json` or `$XDG_CONFIG_HOME/splay/config.json`. Paths can be absolute, start with `~/`, or be relative to the config file. Agent keys are `codex`, `claude`, and `agy`.

```json
{
  "notifications": {
    "enabled": true,
    "donePath": "sounds/done.mp3",
    "requestPath": "sounds/request.mp3",
    "agents": {
      "claude": { "enabled": false },
      "agy": { "requestPath": "sounds/agy-request.mp3" }
    }
  }
}
```

The daemon reads custom paths when it starts. The palette toggle applies immediately and saves the preference. Set `SPLAY_NO_SOUND=1` in the daemon's environment to mute playback, including previews, during automated tests.

</details>

The bundled chimes come from Herdr and retain their Apache 2.0 license. [Sound attribution](assets/sounds/NOTICE.md)

## Keys

| Key | Action |
| --- | --- |
| Ctrl+B | Search commands and spaces |
| Ctrl+G | Open the checkpoint drawer |
| Page Up / Down | Page through a reply, diff, or live terminal scrollback |
| Alt+wheel | Step through turns |
| Ctrl+Shift+↑ / ↓ | Cycle through spaces |
| b in history | Fork at the selected turn |
| d / c in history | Toggle diff-only / code-only view |
| y in history or the drawer | Copy with OSC 52 |
| Esc | Return to the live agent |

Scroll over the worktree list to browse it while the active branch stays open. Click a sidebar row or tab to switch. Right-click for space and branch actions. The sidebar's **? help** lists the rest of the keys.

In Tilix, open **Preferences → Shortcuts** if W-axis keys scroll the terminal or select a Tilix pane. Disable or reassign **Scroll up** and **Scroll down** to let Splay receive Ctrl+Shift+↑ / ↓. To select a space directly with Alt+1…9, clear the matching numbered terminal shortcuts. You can also use Ctrl+B → **Switch space** with the Tilix bindings in place. [Tilix default shortcuts](https://github.com/gnunn1/tilix/blob/master/data/gsettings/com.gexperts.Tilix.gschema.xml)

On macOS, use Option+arrows. In Ghostty set `macos-option-as-alt = left`. In iTerm2 set the Left Option Key to **+Esc** under **Profiles → Keys**. Ctrl+arrows also work when the desktop delivers them. [Ghostty settings](https://ghostty.org/docs/config/reference#macos-option-as-alt) · [iTerm2 keys](https://iterm2.com/documentation-preferences-profiles-keys.html)

Splay inherits your terminal background by default. The sidebar traces the active worktree's ancestry in amber. When the terminal reports its colors, active tabs and menus get a light tint and diff lines get green and red shading. Open `Ctrl+B` and choose **Toggle transparent background** to save a preference. `splay --opaque` uses a solid neutral background for one launch.

## Development

[![Fast CI](https://github.com/nokdon/splay/actions/workflows/test.yml/badge.svg)](https://github.com/nokdon/splay/actions/workflows/test.yml) [![MIT license](https://img.shields.io/badge/license-MIT-666666)](LICENSE)

```sh
git clone https://github.com/nokdon/splay.git
cd splay
npm ci
npm test
npm run test:smoke
```

`npm ci` builds the CLI. After editing, run `npm run build`, then `node dist/splay.js /path/to/repo`. PTY smoke tests use Python 3. Full terminal integration also uses tmux.

[Validation levels](AGENTS.md#validation-levels) · [Architecture and verification](SPEC.md) · [Rebuild the demo](docs/recording.md) · [MIT license](LICENSE)
