import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";

function configPath(): string {
  const directory = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
  return resolve(directory, "splay", "config.json");
}

async function readConfig(path: string): Promise<Record<string, unknown>> {
  const text = await readFile(path, "utf8").catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") return undefined;
    throw error;
  });
  if (text === undefined) return {};
  const config: unknown = JSON.parse(text);
  if (!config || typeof config !== "object" || Array.isArray(config)) {
    throw new Error(`Expected a JSON object in ${path}`);
  }
  return config as Record<string, unknown>;
}

export async function loadOpaqueBackground(): Promise<boolean> {
  return (await readConfig(configPath())).background === "opaque";
}

export async function saveOpaqueBackground(opaque: boolean): Promise<void> {
  const path = configPath();
  const config = await readConfig(path);
  config.background = opaque ? "opaque" : "transparent";
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await writeFile(temporary, JSON.stringify(config, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    await rename(temporary, path);
  } finally {
    await rm(temporary, { force: true }).catch(() => {});
  }
}
