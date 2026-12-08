import { constants } from "node:fs";
import { access, readFile, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AgentName } from "../types";
import { object } from "./events";

export const agentNames: AgentName[] = ["codex", "claude", "agy"];

export async function installedAgents(): Promise<AgentName[]> {
  const search = (process.env.PATH ?? "").split(":");
  const found = await Promise.all(agentNames.map(async agent => {
    for (const dir of search) {
      try {
        const path = join(dir, agent);
        await access(path, constants.X_OK);
        if ((await stat(path)).isFile()) return agent;
      } catch {
        // Continue through the user's PATH.
      }
    }
  }));
  return found.filter((agent): agent is AgentName => !!agent);
}

export async function inheritedTrust(root: string, pool: string, cwd: string, configFile?: string): Promise<boolean> {
  if (dirname(cwd) !== pool || await realpath(cwd) !== cwd) return false;
  const codexDirectory = process.env.CODEX_HOME || join(homedir(), ".codex");
  let projects: Record<string, unknown>;
  try {
    const { parse } = await import("smol-toml");
    projects = object(parse(await readFile(configFile ?? join(codexDirectory, "config.toml"), "utf8")).projects);
  } catch {
    // Let Codex enforce its normal policy when Splay cannot verify an explicit grant.
    return false;
  }
  let trusted = false;
  for (const [path, config] of Object.entries(projects)) {
    if (!isAbsolute(path)) continue;
    const canonical = await realpath(path).catch(() => resolve(path));
    const relation = relative(canonical, cwd);
    if (object(config).trust_level === "untrusted" &&
        (canonical === root || (relation !== ".." && !relation.startsWith("../") && !isAbsolute(relation)))) {
      return false;
    }
    if (canonical === root && object(config).trust_level === "trusted") trusted = true;
  }
  return trusted;
}
