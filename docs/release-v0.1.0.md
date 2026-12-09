# Splay v0.1.0

**AI conversations are a space, not a stream.**

Read a reply, move backward through turns, branch off another approach, and switch tasks. Splay brings back your position when you return. Run Codex, Claude Code, or Antigravity in the terminal with your existing login.

- Every recorded reply can carry a Git checkpoint. Fork its code with native conversation state, pass recorded context to another agent, or open a fresh session.
- Keep agents running after you detach. If an agent exits, its shell stays available in the worktree and **Resume** reopens the saved conversation.
- Review code, diffs, and supported math and plots in history. Apply changes with a conflict check or export a regular Git branch.
- Follow your terminal's colors and window transparency, with a solid background option.

## Compatibility

Requires Node.js 22.13 or later, npm, and Git on Linux or macOS (Apple Silicon and Intel). Native historical forks require a verified turn in Codex or a verified message UUID and a compatible resume build in Claude Code. Antigravity 1.5.27 exposes native forks at the latest verified turn. Recorded-context transfers include the text up to the selected checkpoint, use the receiving model's context window, and ask before transferring incomplete history. [Provider requirements](../SPEC.md#3-worktrees-and-checkpoints)

See the README for installation, fixed revisions, updates, and how to remove the launcher while retaining saved sessions. [Installation](../README.md#install)
