const { createHash } = require("node:crypto");
const { readdirSync, readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const hash = createHash("sha256").update(readFileSync("package.json"));
const sources = readdirSync("src", { recursive: true }).filter(file => file.endsWith(".ts")).sort();
for (const source of sources) {
  const file = source.replace(/\.ts$/, ".js");
  hash.update(file).update("\0").update(readFileSync(join("dist", file))).update("\0");
}
writeFileSync(join("dist", "build-id"), hash.digest("hex") + "\n");
