# Developing Splay

## Validation levels

Use the smallest level that covers the change. Preserve existing tests and assertions. Add a focused regression test for behavior that the existing suite misses.

1. **Fast CI.** Build with `npm ci`, run `npm test`, and run `npm run test:smoke`. The smoke suite checks benchmark policy and synchronized terminal updates using a disposable daemon and fixture agent. Development pushes and fork pull requests get fast feedback. Docs-only edits call for checking the affected text, examples, and links.
2. **Integration CI.** Require a successful run on the merge candidate before merging runtime, test, installer, or workflow changes. Review-ready pull requests run `npm test`, verify the Git installer, and exercise the installed CLI with the full PTY suite on Linux and Apple Silicon macOS. Run `npm run test:tty` locally when the change warrants full terminal coverage. Dispatch Integration CI explicitly for merge candidates prepared outside a pull request.
3. **Performance CI.** Run the 600-turn and 50,000-line benchmark for changes to navigation, rendering, PTYs, or the benchmark itself. The dedicated workflow runs for relevant review-ready pull requests, on a weekly schedule, and on manual dispatch. Linux and Apple Silicon jobs use `npm run bench -- --latency-gate hosted --input-hz 120`.
4. **Release validation.** Verify the exact release commit before publishing. Reuse successful Integration and Performance runs on that commit. Run any missing cross-platform checks, including installation and terminal coverage on each advertised platform and architecture. Exercise the authenticated Codex, Claude Code, and Antigravity integrations in disposable workspaces and record the CLI versions, platforms, and outcomes.

### Performance decisions

Keep the navigation target below 16 ms. Report p50, p95, p99, and max for Splay key-to-flush latency and PTY wall-clock latency at 120 Hz. Hosted performance jobs require Splay p99 below 16 ms and PTY p95 below 10 ms and p99 below 16 ms for each workload. An isolated maximum miss stays visible in the logs and warnings. The local `max` gate checks the worst case on a controlled host.

Keep correctness checks as merge gates. Base performance blocking decisions on repeatable percentile regressions on comparable hardware with a consistent fixture. Investigate hosted percentile failures and retain the original timing reports.

### Release provider checks

Run the existing live checks on authenticated release machines with approval for provider requests. Cover each release-supported CLI, including native fork and resume where supported, and recorded-context transfers for the supported source and target providers. Use `--legacy` to validate recovery of older archives.

```sh
npm run test:live -- codex claude agy
npm run test:live:pty -- codex claude agy
npm run test:live:fork -- codex
npm run test:live:fork -- claude
npm run test:live:fork -- agy
npm run test:live:context -- codex agy --legacy
```

Use the provider capabilities in [SPEC.md](SPEC.md) when recording coverage and release claims. Publish only with explicit approval.

## CI and local sessions

- Reuse successful validation for the same commit, platform, and test scope. Trigger missing coverage and cancel superseded work instead of duplicating expensive runs.
- Check GitHub Actions status once when reporting work. If a run is queued or running, give its status and URL and finish the task. Investigate actual failures when logs are available.
- Build and test with disposable repositories, state directories, and sockets. Reinstall the user's Splay or restart its daemon only when explicitly requested. Before an approved restart, check for active work and preserve running sessions and drafts.
