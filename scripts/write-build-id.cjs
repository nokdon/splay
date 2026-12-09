const { createHash } = require("node:crypto");
const { chmodSync, readdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const manifest = readFileSync("package.json");
const hash = createHash("sha256").update(manifest);
const sources = readdirSync("src", { recursive: true }).filter(file => file.endsWith(".ts")).sort();
for (const source of sources) {
  const file = source.replace(/\.ts$/, ".js");
  hash.update(file).update("\0").update(readFileSync(join("dist", file))).update("\0");
}
for (const entry of Object.values(JSON.parse(manifest).bin)) chmodSync(entry, 0o755);
writeFileSync(join("dist", "build-id"), hash.digest("hex") + "\n");
