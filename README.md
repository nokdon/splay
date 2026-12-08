# Splay

Worktrees and turn history for coding agents. Run Codex, Claude Code, or Antigravity in your terminal, fork from an earlier turn, and bring the diff you want back to your checkout.

[Install](#install) · [Quick start](#quick-start) · [Keys](#keys) · [Design notes](SPEC.md)

![Splay showing the retry-backoff worktree, two earlier turns, and a syntax-highlighted Git diff](docs/splay.png)

## Install

Linux and macOS (Apple Silicon and Intel). Requires Node.js 22.13+ and Git.

```sh
curl -fsSL https://raw.githubusercontent.com/nokdon/splay/main/install.sh | sh
```

<details>
<summary>PATH, updates, and build tools</summary>

The installer puts `splay` in `~/.local/bin`. If your shell can't find it, add the directory to your PATH.

```sh
export PATH="$HOME/.local/bin:$PATH"
```

For Fish, use `fish_add_path ~/.local/bin`. Rerun the install command to update. The package lives in `$XDG_DATA_HOME/splay` or `~/.local/share/splay` by default.

If `node-pty` needs to build from source, install Apple's Command Line Tools on macOS (`xcode-select --install`) or Python 3, make, and a C++ compiler on Linux.

</details>

## Quick start

```sh
cd path/to/your/repo
splay
```

Splay opens Codex when available and your shell otherwise. Use `splay --agent claude` or `splay --agent agy` to launch a different CLI with its existing login.

Press **Ctrl+B** and search for **Fork worktree** to try another approach in its own checkout. Press **b** in turn history to fork that checkpoint. Use **Ctrl+G** to review diffs. **Apply** checks for conflicts before updating your source checkout. **Export** puts the changes on a regular Git branch.

Agent forks open a new interactive session with the archived prompts and replies through the selected checkpoint, including turns with no file changes. The source session keeps running independently. The native CLI receives the archive as its first prompt. Choose **shell** for a Git-only fork. Splay reports an error if it cannot load the recorded history or fit it in the startup prompt.

Choose **Detach** in the palette to leave your agents running. Run `splay` again to reattach. `splay --task "Cache headers"` opens a separate chat in the same repo.

## Keys

| Key | Action |
| --- | --- |
| Alt+↑ / ↓ | Browse prompts, replies, and diffs by turn |
| Alt+← / → | Switch worktrees |
| Alt+1…9 | Jump to a space |
| Ctrl+G | Open the checkpoint drawer |
| Ctrl+B | Search commands and switch spaces |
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

`npm ci` builds the CLI. Run `npm run build` after editing and `node dist/splay.js /path/to/repo` to launch it. Terminal tests use Python 3 and tmux. [Architecture and verification](SPEC.md) · [MIT license](LICENSE)
