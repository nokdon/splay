import { readFileSync } from "node:fs";
import { join } from "node:path";

export const wireVersion = 2;

let build: string | undefined;
export function buildId(): string {
  return build ??= readFileSync(join(__dirname, "build-id"), "utf8").trim();
}

export const upgradeMessage = "The running Splay daemon belongs to a different build. Finish or save its active work before running splay --shutdown and reopening Splay.";
