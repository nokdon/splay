const { chmodSync, statSync } = require("node:fs");
const { dirname, join } = require("node:path");

if (process.platform === "darwin") {
  // node-pty 1.1.0 publishes both macOS spawn helpers without execute bits.
  const packageDir = dirname(require.resolve("node-pty/package.json"));
  const helper = join(packageDir, "prebuilds", `darwin-${process.arch}`, "spawn-helper");
  const info = statSync(helper, { throwIfNoEntry: false });
  if (info) chmodSync(helper, (info.mode & 0o777) | 0o111);
}
