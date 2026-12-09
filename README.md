# Splay

**Move through prompts, branches, and spaces. Keep your place.**

Splay is a terminal workspace for coding agents. Jump to an earlier prompt, fork an alternative in its own worktree, and switch tasks without losing where you were reading.

Run **Codex, Claude Code, or Antigravity** through their native CLIs, with your existing logins.

[Install](#install) · [Try the navigation](#try-the-navigation) · [Conversation forks](#conversation-forks) · [Keys](#keys)

![Splay showing the retry-backoff worktree, two earlier turns, and a syntax-highlighted Git diff](docs/splay.png)

## Four ways to move

| Direction | What you explore | Controls |
| --- | --- | --- |
| **Content · Y** | Read within the selected reply | ↑ / ↓, Page Up / Down, or the mouse wheel in history |
| **History · Z** | Jump between prompts, replies, and their code changes | Alt+↑ / ↓ |
| **Branches · X** | Move between related approaches | Alt+← / → |
| **Spaces · W** | Switch between tasks or repositories | Alt+1…9, or Ctrl+B → **Switch space** |

A turn in conversation history contains a prompt, its reply, and a code checkpoint. A space groups a task's branches. You can have several spaces in the same repository.

Splay remembers your reading position in each turn. A shorter branch opens at its latest available turn, and returning restores the deeper position. Switching spaces restores the branch, turn, and view you left behind.

## Install

Linux and macOS (Apple Silicon and Intel). Requires Node.js 22.13+, npm, and Git. Install and sign in to the agent CLI you want to use.

```sh
curl -fsSL https://raw.githubusercontent.com/nokdon/splay/main/install.sh | sh
```

```sh
cd path/to/your/repo
splay
```

Splay opens Codex when available and your shell otherwise. Use `splay --agent claude` for Claude Code or `splay --agent agy` for Antigravity.

<details>
<summary>PATH, updates, and build tools</summary>

The installer puts `splay` in `~/.local/bin`. If your shell can't find it, add the directory to your PATH.

```sh
export PATH="$HOME/.local/bin:$PATH"
```

For Fish, use `fish_add_path ~/.local/bin`. Rerun the install command to update. The package lives in `$XDG_DATA_HOME/splay` or `~/.local/share/splay` by default.

The installer keeps the running daemon's files available during an update. A new client checks the daemon's build before attaching. When you're ready to stop the old terminals, run `splay --shutdown`, then reopen Splay. Detaching normally leaves your terminals running.

If `node-pty` needs to build from source, install Apple's Command Line Tools on macOS (`xcode-select --install`) or Python 3, make, and a C++ compiler on Linux.

</details>

## Try the navigation

Start with two completed prompts in a coding session. For example, ask the agent to make a small code change, then ask for a refinement.

1. **Go back.** Press **Alt+↑** to open the latest completed turn. Press it again to visit an earlier prompt.
2. **Fork here.** Press **b**. Choose **Continue with** for a native fork, **Fork with context** to carry recorded text to any supported agent, or **New session** to start with the code alone.
3. **Move across.** Press **Alt+↑** to enter history on the new branch, then **Alt+← / →** to move between related branches. Stop partway through a reply.
4. **Change spaces.** Open **Ctrl+B → New chat / task in repo**. Use the sidebar or **Alt+1…9** to return to the previous space.
5. **Pick up where you left off.** Your selected branch, turn, and reading position are restored. Press **Esc** to return to the live agent.

## Conversation forks

Every fork restores the selected code checkpoint in its own worktree. The menu controls what the agent receives.

- **Continue with** creates an independent native conversation with the original provider through the selected supported turn.
- **Fork with context** starts a new conversation with the recorded prompts and replies through that turn, including Q&A. Choose any supported installed agent. The transferred text uses context tokens on your next request and is subject to the receiving model's limits.
- **New session** starts a fresh agent or shell with the selected code.

| Provider | Continue natively | Transfer recorded text |
| --- | --- | --- |
| Codex | Historical turns with a verified native boundary | App Server with `thread/inject_items` |
| Claude Code | Historical turns with a verified message UUID. Interactive resume requires a version without the 2.1.120 crash | Quoted history through `--append-system-prompt-file` |
| Antigravity | Latest verified completed turn only on the tested 1.5.27 CLI | Quoted history through ACP with context append support |

Splay looks for full replies in the original event streams and provider transcripts when an older archive is incomplete. If gaps remain, the fork menu shows the affected turns and the text it can carry. Choose **Transfer partial context** to proceed. Fork errors stay open until dismissed. Splay resumes identified native sessions through the same provider profile when their files are available. Claude's file-undo history starts at the fork.

## Keep the result you want

Use **Ctrl+G** to review diffs. **Apply** checks for conflicts before updating your source checkout. **Export** puts the changes on a regular Git branch.

Choose **Detach** in the palette to leave sessions running. Run `splay` again to reattach. `splay --task "Cache headers"` opens a separate chat in the same repo.

When a managed agent exits, Splay opens your shell in the same worktree. Run commands there or choose **Ctrl+B → Resume** to reopen the saved conversation. Agents you launch from that shell run as ordinary shell commands.

## Keys

| Key | Action |
| --- | --- |
| Ctrl+G | Open the checkpoint drawer |
| Ctrl+B | Search commands and switch spaces |
| b in history | Fork from the selected turn |
| d / c in history | Toggle diff-only / code-only view |
| Ctrl+Shift+↑ / ↓ | Cycle through spaces |
| Esc | Return to the live agent from history |

Click sidebar rows or tabs to switch. Right-click a space or worktree for its actions. The sidebar's **? help** button lists the rest of the keys.

<details>
<summary>macOS keys and appearance</summary>

On macOS, use Option+arrows. In Ghostty set `macos-option-as-alt = left`. In iTerm2 set the Left Option Key to **+Esc** under **Profiles → Keys**. Ctrl+arrows also work when the desktop delivers them. [Ghostty settings](https://ghostty.org/docs/config/reference#macos-option-as-alt) · [iTerm2 keys](https://iterm2.com/documentation-preferences-profiles-keys.html)

Splay inherits your terminal's window translucency. Use **Toggle Transparent / Solid Background** in the palette to save a preference, or `splay --opaque` for one launch with a solid espresso background.

</details>

## Development

```sh
git clone https://github.com/nokdon/splay.git
cd splay
npm ci
npm test
npm run test:tty
npm run bench
```

`npm ci` builds the CLI. Run `npm run build` after editing and `node dist/splay.js /path/to/repo` to launch it. Terminal tests use Python 3 and tmux. `npm run test:live:fork -- codex` exercises a signed-in Codex CLI in disposable worktrees. `npm run test:claude:offline` exercises the installed Claude CLI with a local test endpoint. [Architecture and verification](SPEC.md) · [MIT license](LICENSE)
