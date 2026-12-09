import { execFile, spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import { lstat, mkdir, mkdtemp, opendir, readlink, realpath, rename, rm, rmdir, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { pipeline } from "node:stream/promises";
import type { DiffStat, Repository } from "./types";

const gitArgs = ["-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false"];

function gitEnv(extra?: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = { ...process.env };
  for (const key of ["GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR",
    "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_PREFIX"]) {
    delete env[key];
  }
  return { ...env, ...extra, GIT_OPTIONAL_LOCKS: "0" };
}

function execute(file: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, stdin?: Buffer): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const child = execFile(file, args, { cwd, env, encoding: "buffer", maxBuffer: 64 * 1024 * 1024 },
      (error, stdout, stderr) => {
        if (error) {
          error.message = stderr.toString().trim() || error.message;
          reject(error);
        } else {
          resolve(stdout);
        }
      });
    child.stdin!.on("error", () => {});
    child.stdin!.end(stdin);
  });
}

function git(root: string, args: string[], env?: NodeJS.ProcessEnv, input?: Buffer): Promise<Buffer> {
  return execute("git", [...gitArgs, ...args], root, gitEnv(env), input);
}

export async function deviceId(path: string): Promise<bigint> {
  return (await stat(path, { bigint: true })).dev;
}

async function checkCheckpointRoot(root: string): Promise<void> {
  if (root === await realpath(homedir()).catch(() => undefined)) {
    throw new Error("Splay cannot snapshot your home directory. Open a dedicated Git checkout.");
  }
}

export async function inspectRepository(directory: string): Promise<Repository> {
  const root = await realpath((await git(directory, ["rev-parse", "--show-toplevel"])).toString().replace(/\n$/, ""));
  await checkCheckpointRoot(root);
  const gitDir = await realpath((await git(root, ["rev-parse", "--absolute-git-dir"])).toString().replace(/\n$/, ""));
  const sourceDevice = await deviceId(root);
  if (sourceDevice === await deviceId(gitDir) && (gitDir === join(root, ".git") || !gitDir.startsWith(root + "/"))) {
    return { root, gitDir, pool: join(gitDir, "splay-worktrees") };
  }
  if (sourceDevice === await deviceId(dirname(root)) && dirname(root) !== root) {
    const name = ".splay-worktrees-" + createHash("sha256").update(root).digest("hex").slice(0, 12);
    return { root, gitDir, pool: join(dirname(root), name) };
  }
  throw new Error(`No managed worktree location is available on the mount containing ${root}`);
}

export async function head(repo: Repository): Promise<string | null> {
  try {
    return (await git(repo.root, ["rev-parse", "--verify", "-q", "HEAD"])).toString().trim();
  } catch (error) {
    if ((error as { code?: string | number }).code === 1) return null;
    throw error;
  }
}

export async function checkpointBlob(root: string, commit: string, name: string, limit: number): Promise<Buffer | undefined> {
  if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit) || /[\0\r\n\\]/.test(name)) return;
  const file = posix.normalize(name);
  if (file === "." || file === ".." || file.startsWith("../") || file.startsWith("/")) return;
  const object = `${commit}:${file}`;
  try {
    const size = Number((await git(root, ["cat-file", "-s", object])).toString().trim());
    if (Number.isSafeInteger(size) && size > 0 && size <= limit) return await git(root, ["cat-file", "blob", object]);
  } catch { /* The referenced file may not be present in this checkpoint. */ }
}

async function scratchIndex<T>(
  scratchRoot: string, callback: (env: NodeJS.ProcessEnv, scratch: string) => Promise<T>,
): Promise<T> {
  const scratch = await mkdtemp(join(scratchRoot, "index-"));
  try {
    return await callback({ GIT_INDEX_FILE: join(scratch, "index") }, scratch);
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
}

export async function workingTree(directory: string, scratchRoot: string): Promise<string> {
  const root = await realpath(directory);
  await checkCheckpointRoot(root);
  return scratchIndex(scratchRoot, async env => {
    const tracked = await git(root, ["ls-files", "--stage", "-z"]);
    await git(root, ["read-tree", "--empty"], env);
    if (tracked.length) await git(root, ["update-index", "-z", "--index-info"], env, tracked);
    await git(root, ["add", "-A", "--", "."], env);
    return (await git(root, ["write-tree"], env)).toString().trim();
  });
}

export async function checkpoint(directory: string, scratchRoot: string, parent: string | null): Promise<string> {
  const tree = await workingTree(directory, scratchRoot);
  return commitTree(directory, tree, parent);
}

export async function commitTree(directory: string, tree: string, parent: string | null): Promise<string> {
  return (await git(directory, [
    "-c", "user.name=Splay", "-c", "user.email=splay@localhost",
    "commit-tree", tree, ...(parent ? ["-p", parent] : []), "-m", "Splay checkpoint",
  ])).toString().trim();
}

export async function diffStat(repo: Repository, from: string, to: string): Promise<DiffStat> {
  const output = (await git(repo.root, ["diff", "--numstat", "-z", "--no-renames", "--no-ext-diff",
    "--no-textconv", from, to, "--"])).toString();
  const stat: DiffStat = { added: 0, deleted: 0, files: 0 };
  for (const entry of output.split("\0")) {
    if (!entry) continue;
    const [added, deleted] = entry.split("\t", 2);
    stat.added += Number(added) || 0;
    stat.deleted += Number(deleted) || 0;
    stat.files++;
  }
  return stat;
}

export async function ignoredDirectories(directory: string): Promise<string[]> {
  const entries = (await git(directory, [
    "ls-files", "-z", "--others", "--ignored", "--exclude-standard", "--directory",
  ])).toString().split("\0");
  return entries.filter(path => path.endsWith("/")).map(path => join(directory, path.slice(0, -1)));
}

export async function treeOf(repo: Repository, oid: string): Promise<string> {
  return (await git(repo.root, ["rev-parse", "--verify", `${oid}^{tree}`])).toString().trim();
}

async function sourceParent(repo: Repository, baseline: string): Promise<string | null> {
  const chain = (await git(repo.root, ["rev-list", "--parents", "-1", baseline])).toString().trim().split(" ");
  return chain[1] || null;
}

async function diffPaths(repo: Repository, from: string, to: string): Promise<string[]> {
  return (await git(repo.root, ["diff", "--name-only", "--no-renames", "-z", from, to, "--"]))
    .toString().split("\0").filter(Boolean);
}

function parentPaths(path: string): string[] {
  const parents: string[] = [];
  let end = path.lastIndexOf("/");
  while (end !== -1) {
    parents.push(path.slice(0, end));
    end = path.lastIndexOf("/", end - 1);
  }
  return parents;
}

async function conflictsWith(repo: Repository, baseline: string, paths: string[], scratchRoot: string): Promise<string[]> {
  if (!paths.length) return [];
  const current = await workingTree(repo.root, scratchRoot);
  const changed = await diffPaths(repo, baseline, current);
  const files = new Set(changed);
  const directories = new Set(changed.flatMap(parentPaths));
  return paths.filter(path => files.has(path) || directories.has(path) ||
    parentPaths(path).some(parent => files.has(parent)));
}

export async function previewApply(repo: Repository, baseline: string, winner: string, scratchRoot: string) {
  const paths = await diffPaths(repo, baseline, winner);
  const conflicts = await conflictsWith(repo, baseline, paths, scratchRoot);
  return { paths, conflicts };
}

export async function applyChanges(repo: Repository, baseline: string, winner: string, scratchRoot: string): Promise<string[]> {
  return scratchIndex(scratchRoot, async (_env, scratch) => {
    const patch = join(scratch, "apply.patch");
    const paths = await diffPaths(repo, baseline, winner);
    if (!paths.length) return paths;
    await writePatch(repo, baseline, winner, patch, true);
    const conflicts = await conflictsWith(repo, baseline, paths, scratchRoot);
    if (conflicts.length) throw new Error(`The source checkout changed on: ${conflicts.slice(0, 5).join(", ")}`);
    const diff = (await git(repo.root, ["diff", "--raw", "--no-renames", "--no-abbrev", baseline, winner, "--"])).toString();
    if (/^:(?:160000 \d{6}|\d{6} 160000) /m.test(diff)) {
      throw new Error("The changes include a submodule pointer. Export a Git branch to carry the pointer.");
    }
    await git(repo.root, ["apply", "--check", "--whitespace=nowarn", "--", patch]);
    // Git performs its applicability checks again during the working-tree-only application.
    await git(repo.root, ["apply", "--whitespace=nowarn", "--", patch]);
    return paths;
  });
}

export async function exportChanges(
  repo: Repository, baseline: string, winner: string, scratchRoot: string, name: string,
): Promise<{ ref: string; oid: string }> {
  if (!name || name.startsWith("-") || name === "HEAD") throw new Error("Enter a valid Git branch name");
  const ref = `refs/heads/${name}`;
  await git(repo.root, ["check-ref-format", ref]);
  return scratchIndex(scratchRoot, async (env, scratch) => {
    const clean = await sourceParent(repo, baseline);
    const patch = join(scratch, "export.patch");
    await writePatch(repo, baseline, winner, patch, true);
    await git(repo.root, ["read-tree", ...(clean ? [clean] : ["--empty"])], env);
    const before = (await git(repo.root, ["write-tree"], env)).toString().trim();
    try {
      await git(repo.root, ["apply", "--cached", "--3way", "--whitespace=nowarn", "--", patch], env);
    } catch (error) {
      throw new Error(`The net changes cannot be applied to the clean export base. ${(error as Error).message}`);
    }
    const tree = (await git(repo.root, ["write-tree"], env)).toString().trim();
    if (tree === before) throw new Error("There are no branch changes to export");
    const oid = (await git(repo.root, [
      "commit-tree", tree, ...(clean ? ["-p", clean] : []), "-m", `Apply Splay changes for ${name}`,
    ])).toString().trim();
    await git(repo.root, ["update-ref", ref, oid, "0".repeat(oid.length)]);
    return { ref, oid };
  });
}

export function turnRef(workspaceId: string, turnId: string): string {
  return `refs/splay/${workspaceId}/${turnId}`;
}

export async function pin(repo: Repository, ref: string, oid: string): Promise<void> {
  await git(repo.root, ["update-ref", ref, oid, "0".repeat(oid.length)]);
}

export async function unpin(repo: Repository, ref: string): Promise<void> {
  await git(repo.root, ["update-ref", "-d", ref]);
}

export async function unpinCheckpoints(repo: Repository, workspaceId: string, turns: { id: string; oid: string }[]): Promise<void> {
  if (!turns.length) return;
  const refs = (await git(repo.root, ["for-each-ref", "--format=%(refname) %(objectname)", `refs/splay/${workspaceId}/`])).toString().trim();
  const current = new Map(refs.split("\n").filter(Boolean).map(line => line.split(" ", 2) as [string, string]));
  const commands: string[] = [];
  for (const turn of turns) {
    const ref = turnRef(workspaceId, turn.id);
    const oid = current.get(ref);
    if (!oid) continue;
    if (oid !== turn.oid) throw new Error("A checkpoint ref changed since it was recorded");
    commands.push(`delete ${ref} ${oid}\n`);
  }
  if (commands.length) await git(repo.root, ["update-ref", "--stdin"], undefined, Buffer.from(commands.join("")));
}

export async function unusedFork(directory: string, oid: string): Promise<boolean> {
  const head = await git(directory, ["rev-parse", "--verify", "HEAD"]);
  if (head.toString().trim() !== oid) return false;
  const status = await git(directory, ["status", "--porcelain=v1", "--untracked-files=all", "--ignored=matching", "-z"]);
  return status.toString().split("\0").every(item => !item || item === "!! node_modules/" || item === "!! .venv/");
}

async function checkedPool(repo: Repository, create: boolean): Promise<boolean> {
  if (create) await mkdir(repo.pool, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "EEXIST") throw error;
  });
  const pool = await lstat(repo.pool).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (!pool) return false;
  if (!pool.isDirectory() || repo.pool !== await realpath(repo.pool) ||
      await deviceId(repo.pool) !== await deviceId(repo.root)) {
    throw new Error(`Managed worktree pool must be a directory on the repository mount: ${repo.pool}`);
  }
  return true;
}

function managedPath(repo: Repository, path: string): void {
  if (dirname(path) !== repo.pool || !/\/[0-9a-f-]{36}$/.test(path)) {
    throw new Error(`Path is outside the managed worktree pool: ${path}`);
  }
}

export async function addWorktree(repo: Repository, path: string, oid: string): Promise<void> {
  managedPath(repo, path);
  await checkedPool(repo, true);
  await git(repo.root, ["worktree", "add", "--detach", "--", path, oid]);
  if (await deviceId(path) !== await deviceId(repo.root)) {
    throw new Error(`Managed worktree is on a different mount: ${path}`);
  }
}

export async function removeWorktree(repo: Repository, path: string): Promise<void> {
  managedPath(repo, path);
  if (!await checkedPool(repo, false)) return;
  const entry = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return null;
  });
  if (entry && (!entry.isDirectory() || await deviceId(path) !== await deviceId(repo.root))) {
    throw new Error(`Refusing to remove a changed managed worktree path: ${path}`);
  }
  const registered = (await git(repo.root, ["worktree", "list", "--porcelain", "-z"]))
    .toString().split("\0").includes(`worktree ${path}`);
  if (registered) {
    await git(repo.root, ["worktree", "remove", "--force", "--", path]);
  } else if (entry) {
    await rm(path, { recursive: true });
  }
  await rmdir(repo.pool).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOTEMPTY" && error.code !== "ENOENT") throw error;
  });
}

const cannotReflink = /Operation not supported|Invalid cross-device link|Function not implemented|Inappropriate ioctl|Invalid argument/;

async function apfsVolume(worktree: string, device: bigint): Promise<{ root: string; mounts: string[] } | undefined> {
  const output = await execute("/sbin/mount", [], worktree, { ...process.env, LC_ALL: "C" }).catch(() => undefined);
  if (!output) return;
  const mounts = [...output.toString().matchAll(/^.+? on (.+) \(([^,)]+)[,)].*$/gm)];
  for (const [, path, filesystem] of mounts) {
    if (filesystem === "apfs" && await deviceId(path).catch(() => undefined) === device) {
      return { root: path, mounts: mounts.map(([, mount]) => mount) };
    }
  }
}

async function relocatable(copy: string, target: string, worktree: string): Promise<boolean> {
  for await (const entry of await opendir(copy, { recursive: true })) {
    if (!entry.isSymbolicLink()) continue;
    const link = await readlink(join(entry.parentPath, entry.name));
    const destination = resolve(target, relative(copy, entry.parentPath), link);
    if (isAbsolute(link) || (destination !== worktree && !destination.startsWith(worktree + "/"))) return false;
  }
  return true;
}

export async function hydrate(source: string, worktree: string, allowFullCopy = false): Promise<void> {
  const darwin = process.platform === "darwin";
  const device = await deviceId(worktree);
  const env = { ...process.env, LC_ALL: "C" };
  let volume: ReturnType<typeof apfsVolume> | undefined;
  for (const name of ["node_modules", ".venv"]) {
    const origin = join(source, name);
    const target = join(worktree, name);
    const sourceInfo = await lstat(origin, { bigint: true }).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return null;
    });
    if (!sourceInfo?.isDirectory()) continue;
    if (await lstat(target).then(() => true, (error: NodeJS.ErrnoException) => {
      if (error.code !== "ENOENT") throw error;
      return false;
    })) continue;
    if (name === ".venv" && await lstat(join(origin, "pyvenv.cfg")).then(() => true, error => {
      if (error.code !== "ENOENT") throw error;
      return false;
    })) continue;
    let clone = sourceInfo.dev === device;
    if (darwin && clone) {
      // BSD cp -c can fall back to a full copy. Limit automatic clones to one APFS volume.
      const apfs = await (volume ??= apfsVolume(worktree, device));
      clone = !!apfs && !apfs.mounts.some(path =>
        path.startsWith(origin + "/") || path.startsWith(join(apfs.root, origin) + "/"));
    }
    if (!clone && !allowFullCopy) continue;
    const staging = await mkdtemp(join(worktree, ".splay-hydration-"));
    try {
      const copy = join(staging, name);
      if (darwin) {
        await execute("/bin/cp", [clone ? "-cRpPx" : "-RpP", origin, copy], worktree, env);
      } else {
        const copyWith = (policy: "always" | "never") => execute("cp", [
          "-a", `--reflink=${policy}`, "--", origin, copy,
        ], worktree, env);
        try {
          await copyWith(clone ? "always" : "never");
        } catch (error) {
          if (!clone || !cannotReflink.test((error as Error).message)) throw error;
          if (!allowFullCopy) continue;
          await rm(copy, { recursive: true, force: true });
          await copyWith("never");
        }
      }
      if (await relocatable(copy, target, worktree)) await rename(copy, target);
    } finally {
      await rm(staging, { recursive: true, force: true });
    }
  }
}

export async function writePatch(
  repo: Repository, from: string | null, to: string, destination: string, binary = false,
): Promise<void> {
  const temporary = `${destination}.${randomUUID()}`;
  const args = ["--no-ext-diff", "--no-textconv", "--no-color", "--no-renames", "--no-relative",
    ...(binary ? ["--binary", "--full-index"] : [])];
  const command = from
    ? ["diff", ...args, from, to, "--"]
    : ["diff-tree", "--root", "--no-commit-id", "-r", "-p", ...args, to, "--"];
  const child = spawn("git", [...gitArgs, ...command], {
    cwd: repo.root, env: gitEnv(), stdio: ["ignore", "pipe", "pipe"],
  });
  let diagnostics = "";
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => {
    if (diagnostics.length < 4096) diagnostics += chunk.slice(0, 4096 - diagnostics.length);
  });
  const finished = new Promise<void>((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(diagnostics.trim() || `git diff exited with status ${code}`));
    });
  });
  try {
    await Promise.all([finished, pipeline(child.stdout, createWriteStream(temporary, { flags: "wx" }))]);
    await rename(temporary, destination);
  } finally {
    await rm(temporary, { force: true });
  }
}
