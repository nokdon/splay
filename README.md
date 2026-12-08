# Splay

**Move through prompts, branches, and spaces. Keep your place.**

Splay is a terminal workspace for coding agents. Jump to an earlier prompt, fork another approach from its code checkpoint, move across branches, and switch tasks without losing where you were reading.

Run **Codex, Claude Code, or Antigravity** through their native CLIs, with your existing logins.

[Install](#install) · [Try the navigation](#try-the-navigation) · [Keys](#keys) · [Architecture](SPEC.md)

![Splay showing turn history, a branch tree, and a syntax-highlighted Git diff](docs/splay.png)

## Four ways to move

| Direction | What you explore | Controls |
| --- | --- | --- |
| **Content · Y** | Read within the selected reply | ↑ / ↓, Page Up / Down, or the mouse wheel in history |
| **History · Z** | Jump between prompts, replies, and their code changes | Alt+↑ / ↓ |
| **Branches · X** | Move between related approaches | Alt+← / → |
| **Spaces · W** | Switch between tasks or repositories | Alt+1…9, or Ctrl+B → **Switch space** |

A **turn** in conversation history contains a prompt, its reply, and a code checkpoint. A **space** groups a task's branches; you can have several spaces in the same repository.

Splay remembers your reading position in each turn. Changing branches in history keeps you at the same depth where possible. A shorter branch opens at its latest available turn, and returning restores the deeper position. Switching spaces restores the branch, turn, and view you left behind.

## Install

Linux and macOS (Apple Silicon and Intel). Requires **Node.js 22.13+**, **npm**, and **Git**. Install and sign in to the agent CLI you want to use.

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

The installer puts `splay` in `~/.local/bin`. If your shell cannot find it, add the directory to your PATH:

```sh
export PATH="$HOME/.local/bin:$PATH"
```

For Fish, use `fish_add_path ~/.local/bin`. Rerun the install command to update. The package lives in `$XDG_DATA_HOME/splay` or `~/.local/share/splay` by default.

If `node-pty` needs to build from source, install Apple's Command Line Tools on macOS (`xcode-select --install`) or Python 3, make, and a C++ compiler on Linux.

</details>

## Try the navigation

Start with two completed prompts in a coding session. For example, ask the agent to make a small code change, then ask for a refinement.

1. **Go back.** Press **Alt+↑** to open the latest completed turn; press it again to visit an earlier prompt. Use **↑ / ↓** or **Page Up / Down** to read within its reply.
2. **Fork here.** Press **b** in history and choose an agent. Splay opens a separate worktree at that turn's code checkpoint. Give the new agent a self-contained task to try another approach and wait for its reply.
3. **Move across.** Press **Alt+↑** to enter history on the new branch, then **Alt+← / →** to move between related branches. Stop partway through a reply.
4. **Change spaces.** Open **Ctrl+B → New chat / task in repo** to create another space. Use the sidebar or **Alt+1…9** to return to the previous one.
5. **Pick up where you left off.** Your selected branch, turn, and reading position are restored. Press **Esc** when you want to return to the live agent.

**Current fork behavior:** forks preserve the code checkpoint and browsable history, and launch a fresh interactive agent conversation.

## Keep the result you want

Each branch runs in an isolated Git worktree. Open **Ctrl+G** to inspect checkpoints and diffs, or use the command palette to compare branches.

**Apply** previews the branch's changes and checks for conflicts before updating your source checkout. **Export** puts those changes on a regular Git branch.

Choose **Detach** in the palette to leave sessions running in the local daemon, then run `splay` again to reattach while that daemon is still running. Use `splay --task "Cache headers"` to open a separate task in the same repository.

## Keys

Alongside the four navigation directions above:

| Key | Action |
| --- | --- |
| Ctrl+B | Search commands and switch spaces |
| Ctrl+G | Open the checkpoint drawer |
| b in history | Fork from the selected turn |
| d / c in history | Toggle diff-only / code-only view |
| Ctrl+Shift+↑ / ↓ | Cycle through spaces |
| Esc in history | Return to the live agent |

Click sidebar rows or tabs to switch. Right-click a space or worktree for its actions. The sidebar's **? help** button lists the rest of the keys.

<details>
<summary>macOS keys and terminal appearance</summary>

On macOS, use Option+arrows. In Ghostty set `macos-option-as-alt = left`. In iTerm2 set the Left Option Key to **+Esc** under **Profiles → Keys**. Ctrl+arrows also work when the desktop delivers them. [Ghostty settings](https://ghostty.org/docs/config/reference#macos-option-as-alt) · [iTerm2 keys](https://iterm2.com/documentation-preferences-profiles-keys.html)

Splay inherits your terminal's window translucency. Use **Toggle Transparent / Solid Background** in the palette to save a preference, or `splay --opaque` for one launch with a solid espresso background.

</details>

<details>
<summary>Development</summary>

```sh
git clone https://github.com/nokdon/splay.git
cd splay
npm ci
npm test
npm run test:tty
npm run bench
```

`npm ci` builds the CLI. Run `npm run build` after editing and `node dist/splay.js /path/to/repo` to launch it. Terminal tests use Python 3 and tmux.

</details>

[Architecture and verification](SPEC.md) · [MIT license](LICENSE)
