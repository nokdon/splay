# Splay

**More degrees of freedom for agent conversations.**

Most agent interfaces are one-dimensional. You have a conversation that you scroll up and down.

With Splay, you can jump between previous prompts, fork a conversation from an earlier turn, move between branches, and switch projects without losing your place.

Each branch has its own conversation and isolated Git worktree.

Works with **Codex, Claude Code, and Antigravity** directly in your terminal. Use your existing installations and logins.

[Install](#install) · [Watch the demo](docs/splay-workflow.mp4) · [Keybindings](#keybindings)

![Splay compares the same route benchmark on Dijkstra and A* branches. The route stays the same and fewer cells are visited. The user jumps to the implementation turn, scrolls into its diff, checks a running test suite in another repository and returns to the same line of code.](docs/splay-workflow.gif)

Recorded in the real Splay terminal with scripted Codex and Claude Code replies. The solvers and regression suite ran locally. [Longer navigation demo](docs/demo.mp4)

## Degrees of freedom

| Axis | Movement | Keys |
| --- | --- | --- |
| **Y — Content** | Scroll within a response | ↑ / ↓ |
| **Z — History** | Jump between prompts and responses | Alt + ↑ / ↓ |
| **X — Branches** | Switch between alternative conversations | Alt + ← / → |
| **W — Spaces** | Switch tasks or repositories | Alt + 1…9 |

Say you're ten prompts into a conversation and want to try a different approach from prompt four.

Go back to that prompt, fork it, and keep working. Your original conversation and code stay untouched.

Switch between both approaches, open another project, and come back. Splay remembers your branch, turn, and reading position.

## Install

Linux and macOS. Requires Node.js 22.13+, npm, Git, and an agent CLI.

```sh
curl -fsSL https://raw.githubusercontent.com/nokdon/splay/main/install.sh | sh
```

Open a Git repository:

```sh
cd your-project
splay
```

Choose your agent:

```sh
splay --agent codex
splay --agent claude
splay --agent agy
```

Send a few prompts. Press **Alt+↑** to go back through the conversation, **b** to fork, and **Esc** to return to the live agent.

<details>
<summary>Installation, updates, and troubleshooting</summary>

If your shell cannot find Splay:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

For Fish, use `fish_add_path ~/.local/bin`.

To update, rerun the installer. Once your agents have finished, run `splay --shutdown` and reopen Splay. Saved checkpoints, worktrees, and session records are retained.

To install a specific revision:

```sh
ref=YOUR_COMMIT_SHA
curl -fsSL "https://raw.githubusercontent.com/nokdon/splay/$ref/install.sh" | SPLAY_VERSION="$ref" sh
```

If native dependencies require compilation, install Xcode Command Line Tools on macOS, or Python 3, make, and a C++ compiler on Linux.

To remove the launcher, stop the daemon and unlink `~/.local/bin/splay`.

</details>

## Forking

Press **b** at an earlier turn. Splay restores its code in a separate worktree and lets you choose how to continue.

| Mode | What happens |
| --- | --- |
| **Continue with** | Fork the native conversation with the same provider. |
| **Fork with context** | Give another agent the conversation up to that turn. |
| **New session** | Start fresh with just the code. |

You can keep working on both branches independently.

<details>
<summary>Provider support</summary>

| Agent | Native fork | Context transfer |
| --- | --- | --- |
| Codex | Verified historical turns | Yes |
| Claude Code | Verified historical messages | Yes |
| Antigravity | Latest verified completed turn | Yes |

Native forks require compatible CLI versions and verified session boundaries.

Context transfer includes recorded prompts and replies. It does not submit a separate setup request, but the transferred history uses context tokens on subsequent requests.

If part of the history cannot be recovered, Splay asks before transferring incomplete context.

See [SPEC.md](SPEC.md#3-worktrees-and-checkpoints) for details.

</details>

## Notifications

Run several agents and work on something else. Splay plays a sound when an agent finishes or needs your input.

Completed branches are marked with `✓`. Requests are marked with `!`.

Sounds are on by default. You can mute or preview them through **Ctrl+B**.

<details>
<summary>Sound settings</summary>

Custom sounds and per-agent settings go in `~/.config/splay/config.json`.

```json
{
  "notifications": {
    "enabled": true,
    "donePath": "sounds/done.mp3",
    "requestPath": "sounds/request.mp3",
    "agents": {
      "claude": { "enabled": false }
    }
  }
}
```

Completion sounds are suppressed while you are watching the corresponding live agent. This requires terminal focus reporting. In tmux, enable `focus-events`.

On Linux, Splay uses available audio players. On macOS, it uses `afplay`.

The default sounds are from [herdr](https://github.com/herdrdev/herdr). See [sound attribution](assets/sounds/NOTICE.md).

</details>

## Other things you can do

- Inspect the code and diff associated with an earlier turn.
- Read formatted responses, code blocks, math, and plots.
- Compare branches and apply or export the changes you want.
- Close Splay without stopping your agents by choosing **Detach**.
- Exit an agent into its worktree shell and resume the conversation later.
- Use your terminal's own colors and transparency.

## Keybindings

| Key | Action |
| --- | --- |
| Alt + ↑ / ↓ | Previous / next turn |
| Alt + ← / → | Previous / next branch |
| Alt + 1…9 | Select a space |
| Ctrl + Shift + ↑ / ↓ | Cycle through spaces |
| Ctrl + B | Command palette |
| Ctrl + G | Checkpoints and diffs |
| Page Up / Down | Scroll |
| b | Fork |
| d | Diff view |
| c | Code-only view |
| y | Copy |
| Esc | Return to the live agent |

You can also use the mouse to switch branches and spaces.

## Development

```sh
git clone https://github.com/nokdon/splay.git
cd splay
npm ci
npm test
npm run test:smoke
```

[Architecture](SPEC.md) · [Development guidelines](AGENTS.md) · [Performance audit](docs/performance-optimization.md) · [Demo recording](docs/recording.md) · [MIT License](LICENSE)
