const { writeFileSync } = require("node:fs");
const { basename } = require("node:path");

const path = process.env.SPLAY_BENCHMARK_TRACE;
if (path && ["splay", "splay.js"].includes(basename(process.argv[1] ?? ""))) {
  const now = () => Number(process.hrtime.bigint());
  const cpuUsage = process.threadCpuUsage ?? process.cpuUsage;
  const frames = [];
  let inputAt;
  let inputCpu;

  const emit = process.stdin.emit;
  process.stdin.emit = function (event, ...args) {
    if (event === "data") {
      inputAt = now();
      inputCpu = cpuUsage();
    }
    return emit.call(this, event, ...args);
  };

  const write = process.stdout.write;
  process.stdout.write = function (chunk, ...args) {
    if (typeof chunk === "string" && chunk.startsWith("\x1b[?2026h")) {
      const { user, system } = inputCpu ? cpuUsage(inputCpu) : { user: 0, system: 0 };
      frames.push([inputAt, now(), user + system]);
    }
    return write.call(this, chunk, ...args);
  };

  process.once("exit", () => writeFileSync(path, JSON.stringify(frames), { mode: 0o600 }));
}
