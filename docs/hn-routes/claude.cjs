#!/usr/bin/env node
// Verify the context file passed to the actual fixture process.
const { readFileSync, writeFileSync } = require("node:fs");
const { join } = require("node:path");

const flag = process.argv.indexOf("--append-system-prompt-file", 2);
if (flag >= 0) {
  const context = readFileSync(process.argv[flag + 1], "utf8");
  if (!/^### Z\d+ User\n> .+/m.test(context)) throw new Error("Missing quoted user turn");
  writeFileSync(join(process.env.SPLAY_ROUTE_LAB, "received-context"), context);
}
require("./interactive-cli.cjs");
