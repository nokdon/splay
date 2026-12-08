const { execFileSync } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const { mkdir, readFile, writeFile } = require("node:fs/promises");
const { join } = require("node:path");
const { Engine } = require("../dist/engine");

function git(directory, args, input) {
  return execFileSync("git", ["-C", directory, "-c", "core.hooksPath=/dev/null", ...args], {
    input, encoding: "utf8", stdio: ["pipe", "pipe", "pipe"],
  }).trim();
}

async function seed(engine, directory, lengths, number, dialogueDirectory) {
  await mkdir(directory);
  git(directory, ["init", "-q"]);
  await writeFile(join(directory, "code.js"), "// fixture\n");
  git(directory, ["add", "code.js"]);
  git(directory, ["-c", "user.name=Fixture", "-c", "user.email=fixture@localhost",
    "-c", "commit.gpgSign=false", "commit", "-qm", "Fixture base"]);
  const workspace = await engine.attach(directory);
  const root = engine.store.turn(workspace.rootTurnId);
  const main = engine.store.branch(workspace.mainBranchId);
  const branches = [main];
  for (let i = 1; i < lengths.length; i++) branches.push(await engine.fork(root.id, main.id));
  const importScript = [];
  const histories = [];
  const refs = [];
  const replies = [];
  let mark = 0;
  for (let index = 0; index < branches.length; index++) {
    const branch = { ...branches[index], name: ["main", "short", "shortest"][index] };
    const history = [];
    let parent = root.oid;
    for (let depth = 1; depth <= lengths[index]; depth++) {
      const label = `R${number}B${index}T${String(depth).padStart(3, "0")}`;
      const source = Array.from({ length: 96 }, (_, line) =>
        `const value${line + 1} = "${label} source row ${line + 1}";\n`).join("");
      const id = randomUUID();
      const blob = ++mark;
      const commit = ++mark;
      const ref = `refs/splay/${workspace.id}/${id}`;
      importScript.push(
        `blob\nmark :${blob}\ndata ${Buffer.byteLength(source)}\n${source}\n` +
        `commit ${ref}\nmark :${commit}\ncommitter Fixture <fixture@localhost> 1700000000 +0000\n` +
        `data ${label.length}\n${label}\nfrom ${parent}\nM 100644 :${blob} code.js\n\n`,
      );
      const turn = { id, workspaceId: workspace.id, branchId: branch.id,
        parentId: history.at(-1)?.id ?? root.id, depth, label, logPath: null };
      if (dialogueDirectory) {
        const path = join(dialogueDirectory, id + ".turn.json");
        turn.dialogue = { agent: "codex", path, at: 1700000000000 + depth };
        turn.changes = { added: 96, deleted: depth === 1 ? 1 : 96, files: 1 };
        replies.push({ path, data: JSON.stringify({ prompt: label, reply: `Response for **${label}**` }) });
      }
      refs.push({ ref, turn });
      history.push(refs.at(-1).turn);
      parent = ":" + commit;
    }
    histories.push(history);
    branches[index] = {
      ...branch,
      tipId: history.at(-1)?.id ?? root.id,
      changes: history.length ? { added: 96, deleted: 1, files: 1 } : branch.changes,
      ...(dialogueDirectory ? { program: "codex" } : {}),
    };
  }
  git(directory, ["fast-import", "--quiet"], importScript.join(""));
  const objects = new Map(git(directory, ["for-each-ref", "--format=%(refname) %(objectname)", `refs/splay/${workspace.id}`])
    .split("\n").map(line => line.split(" ")));
  engine.store.transaction(() => {
    for (const { ref, turn } of refs) engine.store.putTurn({ ...turn, oid: objects.get(ref) });
    for (const branch of branches) engine.store.putBranch(branch);
  });
  for (let cursor = 0; cursor < replies.length; cursor += 16) {
    await Promise.all(replies.slice(cursor, cursor + 16).map(reply => writeFile(reply.path, reply.data)));
  }
  for (const branch of branches) {
    const tip = engine.store.turn(branch.tipId);
    git(branch.path, ["reset", "--hard", tip.oid]);
  }
  return { directory, workspaceId: workspace.id, mainId: main.id,
    tip: histories[0].at(-1).id, depths: lengths };
}

async function main() {
  const [folder, state, mode] = process.argv.slice(2);
  const engine = new Engine(state);
  await engine.recover();
  try {
    const large = mode === "benchmark";
    const lengths = large ? [119, 100, 80] : [5, 3, 2];
    const repos = [];
    const dialogueDirectory = large ? join(state, "logs") : undefined;
    for (let i = 1; i <= 2; i++) repos.push(await seed(engine, join(folder, `repo-${i}`), lengths, i, dialogueDirectory));
    const turns = engine.snapshot().turns;
    for (let cursor = 0; cursor < turns.length; cursor += 6) {
      const current = turns.slice(cursor, cursor + 6);
      const patches = await Promise.all(current.map(turn => engine.patch(turn.id)));
      engine.store.transaction(() => {
        for (const [index, turn] of current.entries()) {
          engine.store.putTurn({ ...turn, diffPath: patches[index].path });
        }
      });
    }
    const tip = engine.store.turn(repos[0].tip);
    const logPath = join(state, "fixture-50000.log");
    const output = Array.from({ length: 50000 }, (_, i) =>
      `fixture tool output line ${String(i + 1).padStart(5, "0")} from the spooled worker\n`).join("");
    await writeFile(logPath, output);
    engine.store.putTurn({ ...tip, logPath });
    const patch = await engine.patch(tip.id);
    if (!(await readFile(patch.path, "utf8")).includes("source row 96")) throw new Error("Missing Git fixture diff");
    console.log(JSON.stringify({ repos, turns: engine.snapshot().turns.length, lines: 50000 }));
  } finally {
    await engine.close();
  }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
