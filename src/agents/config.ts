import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, readdir, realpath, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, dirname, isAbsolute, join, relative, resolve } from "node:path";
import type { AgentEnvironment, AgentName } from "../types";
import { object } from "./events";

export const agentNames: readonly AgentName[] = ["codex", "claude", "agy"];

export function currentAgentEnvironment(): AgentEnvironment {
  return {
    path: process.env.PATH ?? "",
    cwd: process.cwd(),
    nvmDir: process.env.NVM_DIR,
    nvmBin: process.env.NVM_BIN,
    npmPrefix: process.env.npm_config_prefix || process.env.NPM_CONFIG_PREFIX,
    pnpmHome: process.env.PNPM_HOME,
    voltaHome: process.env.VOLTA_HOME,
    shell: process.env.SHELL,
    codexHome: process.env.CODEX_HOME,
    claudeHome: process.env.CLAUDE_CONFIG_DIR,
    agyHome: process.env.ANTIGRAVITY_CLI_HOME,
    locale: { LANG: process.env.LANG, LC_ALL: process.env.LC_ALL, LC_CTYPE: process.env.LC_CTYPE },
  };
}

export function agentHome(agent: AgentName, environment: AgentEnvironment): string {
  if (agent === "codex") return environment.codexHome || join(homedir(), ".codex");
  if (agent === "claude") return environment.claudeHome || join(homedir(), ".claude");
  return environment.agyHome || join(homedir(), ".gemini", "antigravity-cli");
}

export function readAgentEnvironment(value: unknown): AgentEnvironment {
  if (value === undefined) return currentAgentEnvironment();
  const environment = object(value);
  const { path, cwd } = environment;
  if (typeof path !== "string" || path.length > 65536 || path.includes("\0") ||
      typeof cwd !== "string" || cwd.length > 4096 || cwd.includes("\0") || !isAbsolute(cwd)) {
    throw new Error("Invalid client agent environment");
  }
  const result: AgentEnvironment = { path, cwd };
  for (const key of ["nvmDir", "nvmBin", "npmPrefix", "pnpmHome", "voltaHome", "shell", "codexHome", "claudeHome", "agyHome"] as const) {
    const option = environment[key];
    if (typeof option === "string" && option.length <= 4096 && !option.includes("\0") && isAbsolute(option)) {
      result[key] = option;
    }
  }
  if (environment.locale && typeof environment.locale === "object") {
    const locale = object(environment.locale);
    result.locale = {};
    for (const key of ["LANG", "LC_ALL", "LC_CTYPE"] as const) {
      const option = locale[key];
      if (typeof option === "string" && /^[\w.@-]{1,128}$/.test(option)) result.locale[key] = option;
    }
  }
  return result;
}

async function executableOn(search: string[], name: string): Promise<string | undefined> {
  for (const dir of search) {
    const path = join(dir, name);
    try {
      await access(path, constants.X_OK);
      if ((await stat(path)).isFile()) return path;
    } catch {
      // Try the next directory.
    }
  }
}

async function nvmBins(directory: string): Promise<string[]> {
  const versions = join(directory, "versions", "node");
  const entries = await readdir(versions).catch(() => []);
  return entries.filter(name => /^v\d+\.\d+\.\d+$/.test(name))
    .sort((a, b) => b.localeCompare(a, "en", { numeric: true }))
    .map(name => join(versions, name, "bin"));
}

async function configuredNpmBin(search: string[], home: string): Promise<string | undefined> {
  const npm = await executableOn(search, "npm");
  if (!npm) return;
  return new Promise(resolve => {
    execFile(npm, ["prefix", "-g"], {
      cwd: home, timeout: 1000, maxBuffer: 4096,
      env: { ...process.env, PATH: search.join(delimiter) },
    }, (error, stdout) => {
      const prefix = stdout.trim();
      resolve(!error && isAbsolute(prefix) && !/[\n\r\0]/.test(prefix) ? join(prefix, "bin") : undefined);
    });
  });
}

export async function resolveAgents(
  environment = currentAgentEnvironment(), names: readonly AgentName[] = agentNames, home = homedir(),
): Promise<{ binaries: Partial<Record<AgentName, string>>; path: string }> {
  const options = [
    environment.nvmBin, environment.npmPrefix && join(environment.npmPrefix, "bin"),
    environment.pnpmHome, join(environment.voltaHome ?? join(home, ".volta"), "bin"),
  ].filter((path): path is string => !!path);
  // Resolve relative PATH entries against the attaching shell, before changing to a worktree.
  const clientPath = environment.path ? environment.path.split(delimiter).map(dir => resolve(environment.cwd, dir)) : [];
  const search = [...new Set([
    ...clientPath, ...options, join(home, ".local", "bin"), join(home, "bin"),
    join(home, ".local", "npm", "bin"), join(home, ".npm-global", "bin"), join(home, ".npm-packages", "bin"),
    join(home, ".local", "share", "pnpm"), join(home, ".cargo", "bin"),
    ...await nvmBins(environment.nvmDir ?? join(home, ".nvm")),
    ...(process.platform === "darwin" ? ["/opt/homebrew/bin"] : []),
    "/usr/local/bin", "/usr/bin", "/bin",
  ])];
  const binaries: Partial<Record<AgentName, string>> = {};
  await Promise.all(names.map(async name => {
    binaries[name] = await executableOn(search, name);
  }));
  const missing = names.filter(name => !binaries[name]);
  if (missing.length) {
    const npmBin = await configuredNpmBin(search, home);
    if (npmBin && !search.includes(npmBin)) {
      search.push(npmBin);
      await Promise.all(missing.map(async name => {
        binaries[name] = await executableOn([npmBin], name);
      }));
    }
  }
  return { binaries, path: search.join(delimiter) };
}

export async function installedAgents(environment?: AgentEnvironment): Promise<AgentName[]> {
  const { binaries } = await resolveAgents(environment);
  return agentNames.filter(agent => !!binaries[agent]);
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

export async function codexTrustArgs(root: string, pool: string, cwd: string, home?: string): Promise<string[]> {
  if (!await inheritedTrust(root, pool, cwd, home && join(home, "config.toml"))) return [];
  // An inline table keeps dotted components such as .git in the project path literal.
  return ["-c", `projects={ ${JSON.stringify(cwd)} = { trust_level = "trusted" } }`];
}
