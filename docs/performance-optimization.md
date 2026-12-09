# History and navigation performance

On a 4,600-turn fixture with two other agents submitting turns, main-pane revisit latency through the terminal fell from **32.94 to 1.36 ms p99**. Client CPU time fell from **5.23 to 1.33 seconds** over the same 953 navigations. A single background checkpoint previously caused every connected TUI to receive and reindex the whole conversation database.

On the standard workload the largest improvement was in the checkpoint drawer. Main-pane Z remained fast on Linux, with slightly higher p99 on the final build. One local sample of startup on a warm daemon was essentially unchanged.

## Measurements

Fedora 41, Linux 6.16.7 x86-64, Ryzen 5 5600H (6 cores, 12 threads), 15 GiB usable RAM, Node 22.21.1, npm 10.9.4. The machine was shared and its page cache was left intact. Each end-to-end run used fresh Splay state, fixture provider homes, Git repositories and Unix sockets. All PTY clocks include synchronized terminal frame completion.

Baseline was `1c2913028bd34306eaa9472237954895b538a65a`. The main implementation is `a587727`. The final performance branch adds a guard for Y input while a restored diff is loading. The integration column is a local merge of `a587727` and notification commit `6c81471`. The concurrency comparison used `a587727`, before the Y guard. Neither the integration merge nor its test adjustment is part of the performance branch.

### Standard workload

600 turns across two spaces and six branches, 50,000 log lines, 112 × 36 terminal, input paced at 120 Hz. Each cell gives **p50 / p95 / p99 / max in ms**. Splay measures stdin delivery to the synchronous terminal write returning. PTY measures key injection to the reader receiving the completed matching frame.

| Workload | Clock | Keys | Baseline | Final | With notifications |
|---|---|---:|---|---|---|
| Z drawer navigation | Splay | 1266 | 0.54 / 1.17 / 1.79 / 4.66 | 0.42 / 0.93 / 1.59 / 2.77 | 0.41 / 0.90 / 1.48 / 4.50 |
| Z drawer navigation | PTY | 1266 | 0.68 / 1.47 / 2.30 / 4.93 | 0.54 / 1.17 / 1.96 / 3.09 | 0.52 / 1.17 / 1.76 / 9.78 |
| Main-pane Z navigation | Splay | 1190 | 0.44 / 0.89 / 1.21 / 6.14 | 0.41 / 0.85 / 1.32 / 7.44 | 0.41 / 0.83 / 1.51 / 6.93 |
| Main-pane Z navigation | PTY | 1190 | 0.54 / 1.12 / 1.50 / 6.23 | 0.52 / 1.13 / 1.70 / 7.54 | 0.52 / 1.04 / 1.79 / 7.04 |
| Live PTY branch switch | Splay | 120 | 0.37 / 0.91 / 1.20 / 1.35 | 0.36 / 0.93 / 1.41 / 1.59 | 0.30 / 0.65 / 0.77 / 0.85 |
| Live PTY branch switch | PTY | 120 | 0.50 / 1.21 / 1.70 / 2.25 | 0.50 / 1.14 / 1.67 / 1.93 | 0.43 / 0.84 / 1.04 / 1.06 |
| W space switch | Splay | 100 | 0.37 / 0.79 / 0.96 / 0.99 | 0.34 / 0.65 / 0.75 / 0.85 | 0.32 / 0.95 / 1.09 / 1.18 |
| W space switch | PTY | 100 | 0.50 / 1.06 / 1.23 / 1.36 | 0.45 / 0.87 / 1.07 / 1.24 | 0.45 / 1.24 / 1.37 / 1.47 |
| 50k log scroll | Splay | 400 | 0.35 / 0.74 / 1.03 / 1.52 | 0.35 / 0.72 / 0.96 / 1.32 | 0.33 / 0.68 / 0.95 / 1.28 |
| 50k log scroll | PTY | 400 | 0.46 / 0.94 / 1.21 / 2.41 | 0.48 / 0.99 / 1.24 / 1.75 | 0.45 / 0.90 / 1.26 / 1.48 |

All 3,076 samples on each clock passed the existing local maximum gate on each of these builds. Main-pane Z PTY p99 rose from 1.50 to 1.70 ms. The combined checkout reached 1.79 ms. These individual runs establish budget headroom on this host. Small differences between runs do not establish statistically repeatable improvements or equivalence.

| Resource for the standard workload | Baseline | Final | With notifications |
|---|---:|---:|---:|
| Client CPU, user + system seconds | 5.48 + 0.36 | 4.78 + 0.36 | 4.78 + 0.35 |
| Client peak RSS, MiB | 198.1 | 186.1 | 186.6 |
| Client RSS immediately before detach, MiB | 195.3 | 185.9 | 184.6 |
| Warm daemon to first native terminal, ms, one launch | 474.84 | 474.75 | 510.00 |

CPU and RSS include the client's page worker. Linux process accounting was sampled before detach. These columns exclude the daemon, provider processes and fixture generation. The earlier optimization build also passed the strict gate, with main-pane Z PTY p99 of 1.57 ms. The final local run followed the saved-offset fix.

### Multiple active agents and longer sessions

The supplementary workload adds 4,000 sequential metadata records to the 600-turn database. These records share immutable file content and Git OIDs. This isolates navigation and metadata scaling. Two additional clients run Codex fixtures in separate repositories. The foreground reader verifies the active depth and a rendered diff on every sample. The short run sends 25 prompts per writer at 320 ms intervals. The sustained run submits a file edit followed by a prompt 60 times per writer with 650 ms between pairs. The reader traverses 120 depths, then repeatedly reverses direction.

| Workload and clock | Keys | Baseline p50 / p95 / p99 / max, ms | Optimized p50 / p95 / p99 / max, ms |
|---|---:|---|---|
| First pass, Splay | 120 | 0.95 / 1.89 / 3.40 / 35.14 | 0.62 / 1.19 / 1.64 / 26.06 |
| First pass, PTY | 120 | 1.15 / 16.62 / 29.96 / 35.36 | 0.72 / 1.45 / 1.84 / 26.23 |
| Revisits, Splay | 833 | 0.64 / 1.38 / 1.77 / 4.15 | 0.38 / 0.80 / 1.02 / 1.49 |
| Revisits, PTY | 833 | 0.80 / 17.23 / 32.94 / 50.57 | 0.47 / 1.04 / 1.36 / 2.66 |
| Sustained first pass, Splay | 120 | 0.88 / 1.63 / 2.65 / 27.59 | 0.70 / 1.32 / 1.61 / 25.06 |
| Sustained first pass, PTY | 120 | 1.04 / 10.01 / 29.86 / 31.83 | 0.86 / 1.60 / 1.86 / 25.16 |
| Sustained revisits, Splay | 5,593 | 0.56 / 1.24 / 1.74 / 26.27 | 0.31 / 0.66 / 0.86 / 1.43 |
| Sustained revisits, PTY | 5,593 | 0.70 / 15.43 / 28.75 / 48.26 | 0.42 / 0.88 / 1.14 / 4.81 |

| Resource | Baseline | Optimized |
|---|---:|---:|
| Short run, client CPU seconds | 5.23 | 1.33 |
| Short run, client peak / final RSS, MiB | 255.3 / 181.9 | 126.6 / 98.3 |
| Short run, first native terminal, ms, one launch | 548.31 | 536.48 |
| Sustained run duration, seconds | 57.7 | 49.9 |
| Sustained run, client CPU seconds | 26.97 | 3.80 |
| Sustained run, client peak / final RSS, MiB | 285.9 / 219.7 | 129.3 / 112.6 |
| Sustained run, daemon CPU seconds | 48.40 | 9.05 |
| Sustained run, daemon peak / final RSS, MiB | 193.9 / 171.0 | 155.8 / 154.0 |

The optimized sustained run recorded all 120 distinct expected prompt labels exactly once. The baseline's snapshot at measurement end contained 228 matching records for 118 distinct labels. Two expected labels were absent at that instant. Its completeness assertion failed. This observation does not establish permanent data loss or its cause. The baseline daemon also performed additional checkpoint work, which matters when interpreting the CPU comparison. In the shorter run, the baseline recorded 51 matching checkpoints for 50 submitted prompts and the optimized build recorded exactly 50. Neither duration tests multi-day retention.

### Cold and warm pages

A standalone client requested 300 distinct reply and JavaScript diff pairs through the production Pager, then revisited the last 80 pairs in reverse. Each requested viewport was 20 rows. The cold series includes worker initialization. The fixture files had just been written, so these are application-cache misses with warm filesystem cache.

| Application pager | Requests | Baseline p50 / p95 / p99 / max, ms | Final p50 / p95 / p99 / max, ms |
|---|---:|---|---|
| First visit | 300 | 1.144 / 2.201 / 3.715 / 102.213 | 0.748 / 1.454 / 2.456 / 98.246 |
| Resident page lookup | 80 | 0.005 / 0.009 / 0.039 / 0.039 | 0.008 / 0.014 / 0.041 / 0.041 |

Warm lookup is measured inside the pager, before frame composition. The standard 50k scroll alternates nearby offsets in the PTY and includes rendering. Actual first traversal can hit prefetched pages.

In a separate instrumented pass, dispatch to worker receipt, worker service, and result delivery had baseline p99 of **1.03 / 1.88 / 1.01 ms** and optimized p99 of **0.81 / 1.33 / 0.93 ms**, respectively. Measured synchronous filesystem calls within worker service had p99 of 0.15 ms on both builds. Dispatch includes queue transit and startup. Return delivery includes cloning, IPC and main-thread scheduling. Percentiles of different stages cannot be added to reconstruct a frame. V8 CPU samples in the worker concentrated in the message handler, Prism tokenization, highlighting and GC. Client GC observation during the profiled page test recorded 14 collections with a 4.22 ms maximum before and 12 with a 4.57 ms maximum after. This test provides no evidence of a smaller maximum GC pause.

## Audit and implementation

- **Checkpoint propagation and storage.** Previously each revision caused a full SQLite JSON metadata scan, socket serialization, parse, and navigation index rebuild in every client. The daemon now retains up to 64 recent branch and appended-turn IDs. A client reports its revision, and the daemon reads current metadata for just the affected IDs. Topology changes, archive rewrites, deletions and expired cursors fall back to a complete snapshot. The undo journal, Git pinning, serialized mutations and commit ordering keep their original responsibilities. Daemon recovery now reads the branch rows it needs without materializing every archived turn.
- **Input and navigation.** Keyboard and mouse decoding feed the same Y/Z/X/W operations. Rendering remains coalesced with `setImmediate`. History navigation and viewport composition now seek by depth in a sorted lineage instead of scanning it for each input and frame. Staged metadata updates preserve unrelated trails. Sibling rails and space positions have indexes, and the client retains at most 16 materialized branch trails. At 2,000 sibling branches, 2,000 in-memory X operations had p50 / p95 / p99 / max of 68.05 / 110.20 / 135.75 / 544.13 µs before and 0.21 / 0.33 / 2.27 / 27.05 µs after. At 2,000 spaces the W figures were 5.21 / 5.96 / 15.24 / 148.68 µs and 0.47 / 0.92 / 2.79 / 21.58 µs. Full tab/sidebar layout has additional costs.
- **Socket decoding.** The previous receiver repeatedly searched and flattened the accumulated prefix of incomplete JSON lines. The new receiver scans each input chunk once and joins only the completed fragmented frame. At 0.5 / 2 / 6 MB of UTF-8 data, median decode time over 12 trials went from 1.18 / 14.36 / 121.24 ms to 0.54 / 1.69 / 5.75 ms. The 6 MB maximum fell from 156.50 to 8.89 ms. The existing message and backpressure limits still apply.
- **Historical replies and diffs.** The diff index records contiguous runs of gutter numbering and style, preserving random access to hunk, file and language boundaries. The pager sizes diff blocks to the viewport, rounds small resize differences into the same block size, and requests the displayed range. Readahead uses saved reading positions and known reply lengths. Required work retains priority over speculation. Totals expire with the last cached page, retry bookkeeping and remote descriptors are capped, and local file descriptors no longer occupy a promise cache. Formatting remains on the worker, including native styled text, Markdown, syntax, plots, images and math. A first-page request on a 100,000-line diff including worker startup took 146.44 ms before and 108.17 ms after (one sample). For 50 subsequent direct 48-row worker pages, median was 0.82 versus 1.00 ms and maximum was 2.63 versus 2.10 ms.
- **Long replies.** The old wrapper repeatedly measured the width of the entire remaining suffix. The new wrapper scans printable text by row, retaining terminal-kit width semantics and an escape-aware path for styled input. CPU profiles identified repeated printable-ASCII regex scans. For 16k / 64k / 128k printable characters wrapped at 80 columns, medians over 12 trials fell from 1.74 / 26.15 / 103.18 ms to 0.09 / 0.24 / 0.24 ms. The 128k maximum fell from 105.05 to 0.54 ms.
- **Terminal and agent output.** Normal frames now pass sidebar and body rows separately to the terminal painter. Shared sidebar rows and unchanged native row objects bypass cell-by-cell comparisons. Overlays still compose a full-width surface. The synchronized write, terminal color and cursor handling, Unicode clipping, mouse protocol and resize invalidation remain in the output path. Live pane updates already send changed rows to focused subscribers, wait for socket drain, and pause/resume PTY intake at queue watermarks. Native transcript discovery runs off the daemon thread. Worktree watches debounce capture and the engine defers overlapping automatic captures during active dialogue. The optimization removes history refresh work these background systems imposed on readers.

### Interpreting the macOS failure

The historical Apple Silicon job failed main-pane Z PTY p99 at 17.01 ms, with a Splay p99 of 14.13 ms. Its slowest Splay frame took 37.09 ms with 1.40 ms of client CPU, 0.12 ms of input delivery and 0.24 ms from write start to PTY read. Another frame took 43.14 ms through the PTY, with 14.71 ms before input delivery, 0.70 ms inside Splay and 27.78 ms from write start to PTY read. Both worker waits and process scheduling can contribute to wall time. The historical trace cannot apportion the 37.09 ms stall between them. The Linux results do not resolve that attribution. [Historical run](https://github.com/nokdon/splay/actions/runs/48365384389)

## Reproduction and limits

From each checkout, build with `npm ci`. Run the original workload with `npm run bench -- --latency-gate max --input-hz 120`. Hosted CI uses `--latency-gate hosted`. The Linux concurrency replay uses the same PTY screen reader and frame clock. Copy the script from this branch to run it against the baseline. Its fixture agents and sockets are disposable.

```sh
python3 test/concurrent-history.py
python3 test/concurrent-history.py --sustained
```

Local functional validation covered unit regressions, synchronized terminal smoke tests, full PTY navigation, reading positions, raw input and resize, forks, resumption, reattachment, recovery, permissions, Git conflict/Apply/Export behavior, and tmux. The standalone unit run passed 47 tests, with the APFS and second-mount cases skipped on this host. Provider behavior was exercised with fixture binaries. Authenticated provider checks and physical macOS measurements were outside the local environment.

Initial client synchronization still materializes all turn metadata and is subject to the 8 MiB wire limit. An unrelated structural change can still require a full refresh. A cold diff still scans newline offsets, and a cold rich reply can occupy the single worker while visible work waits. Page and source-count limits are not byte-exact heap limits. Disk-cold I/O, individual kernel scheduling delays and multi-day memory growth were not isolated. A first entry under background load still exceeded 25 ms in both stress runs.

## Integration handoff

The local combined checkout passed the original maximum-latency benchmark with a largest PTY frame of 9.78 ms. It passed 54 unit tests with the same two platform skips. The first combined full PTY run exposed a Claude fixture assertion that expected only the resume flag and session ID. The notification implementation also supplies a settings flag and a JSON hook. In the disposable checkout, the test now validates the hook, relay executable name, socket, branch, nonempty token, exact remaining resume arguments and memory setting. The combined full PTY suite then passed, including notifications, native forks and restart recovery. When integrating these commits, retain both the approval notice callback and the branch revision update in the engine, import both shared types, and carry the combined resume assertion. The notification branch was left intact.

The checked-in sustained reproducer also ran on the final performance code. It verified all 120 archived prompt/reply pairs, checked the file contents for checkpoints with native boundaries, and measured 1.25 ms PTY revisit p99 over 5,593 keys. Its first-pass maximum was 24.42 ms. This separate correctness run overlapped the combined checkout's PTY regression suite.
