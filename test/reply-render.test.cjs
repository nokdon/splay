const assert = require("node:assert/strict");
const { execFileSync } = require("node:child_process");
const { once } = require("node:events");
const { mkdtemp, readFile, rm, writeFile } = require("node:fs/promises");
const { tmpdir } = require("node:os");
const { join } = require("node:path");
const test = require("node:test");
const { Worker } = require("node:worker_threads");

const png = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGklEQVR4nGN8r+Dwn4GBgYFRI+DBfwYGBgYAMWkEqKk4WWMAAAAASUVORK5CYII=";
const updated = "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAYAAABytg0kAAAAGklEQVR4nGPkNvL8z8DAwMDC0aTOwMDAwAAAGxQCPLV/OpsAAAAASUVORK5CYII=";

async function fixture(t, reply, prompt = "Explain this") {
  const root = await mkdtemp(join(tmpdir(), "splay-reply-"));
  const path = join(root, "demo.turn.json");
  const source = JSON.stringify({ prompt, reply });
  await writeFile(path, source);
  const worker = new Worker(join(__dirname, "..", "dist", "page-worker.js"));
  t.after(async () => {
    await worker.terminate();
    await rm(root, { recursive: true, force: true });
  });
  const render = async (options = {}) => {
    const result = once(worker, "message");
    worker.postMessage([{ source: { path, kind: "reply", width: 72, ...options }, start: 0 }]);
    const [[message]] = await result;
    assert.ok(message.page, message.error);
    return message.page.rows;
  };
  return { root, path, source, render };
}

function text(rows) {
  return rows.map(row => (row.spans ?? []).map(span => span.text).join("")).join("\n");
}

test("renders legacy replies with the terminal defaults while keeping explicit native colors", async t => {
  const { path, render } = await fixture(t, "Plain reply\nStyled reply");
  const source = JSON.stringify({ reply: "Plain reply\nStyled reply", rendered: [
    { text: "Plain reply", cells: [["Plain reply", 11, "38;2;222;211;202;49;1"]] },
    { text: "Styled reply", cells: [["Styled reply", 12, "38;2;15;130;190;48;2;2;8;12;3"]] },
  ] });
  await writeFile(path, source);
  assert.deepEqual((await render()).flatMap(row => row.cells ?? []), [
    ["Plain reply", 11, "39;49;1"],
    ["Styled reply", 12, "38;2;15;130;190;48;2;2;8;12;3"],
  ]);
  assert.equal(await readFile(path, "utf8"), source);
});

test("renders tower-property display math, stacked fractions and inline formulas while preserving source", async t => {
  const reply = [String.raw`The tower property says:
\[
\boxed{\mathbb E\!\left[\mathbb E[X\mid Y]\right]=\mathbb E[X].}
\]
For \(\mathcal F\subseteq\mathcal G\) and $x^2$:
\[
\mathbb E\!\left[\mathbb E[X\mid\mathcal G]\mid\mathcal F\right]
=\mathbb E[X\mid\mathcal F].
\]
\[
\mathbb E[X]=\frac{2}{6}(1.5)+\frac{4}{6}(4.5)=3.5.
\]
$$\frac{x^2+1}{2}$$
$$\dfrac{2}{6}$$
The prices are $5 and $7.`, "Use `$x^2$` as markup.",
    "```math", String.raw`\sqrt{x}`, "```", "```js", 'console.log("$x^2$")', "```",
    String.raw`$$\input{other-file}$$`].join("\n");
  const { path, source, render } = await fixture(t, reply);
  const output = text(await render());
  assert.match(output, /┌─+┐\n\s*│ 𝔼\[𝔼\[X ∣ Y\]\] = 𝔼\[X\]\. │\n\s*└─+┘/u);
  assert.ok(output.includes("ℱ ⊆ 𝒢 and x²"));
  assert.ok(output.includes("𝔼[𝔼[X ∣ 𝒢] ∣ ℱ] = 𝔼[X ∣ ℱ]."));
  assert.ok(output.includes("𝔼[X] = ²⁄₆(1.5) + ⁴⁄₆(4.5) = 3.5."));
  assert.match(output, /x² \+ 1\n\s*──────\n\s*2/);
  assert.match(output, /\n\s*2\n\s*─\n\s*6\n/);
  assert.ok(output.includes("√(x)"));
  assert.ok(output.includes("The prices are $5 and $7."));
  assert.ok(output.includes("Use $x^2$ as markup."));
  assert.ok(output.includes('console.log("$x^2$")'));
  assert.ok(output.includes(String.raw`$$\input{other-file}$$`));
  assert.equal(await readFile(path, "utf8"), source);
  assert.ok(text(await render({ kind: "code" })).includes(String.raw`\sqrt{x}`));
});

test("draws an explicit function request when the agent supplies only an HTML artifact", async t => {
  const { render } = await fixture(t, "Visualization unavailable on this device.\n\nCreated `plot.html`.", "graph sinx");
  const output = text(await render());
  assert.match(output, /sin\(x\)\n[\s\S]*[\u2801-\u28ff][\s\S]*Created plot\.html/u);
  assert.doesNotMatch(text(await render({ kind: "code" })), /[\u2801-\u28ff]/u);
});

test("keeps the graph from the reply when the agent already supplied one", async t => {
  const { render } = await fixture(t, ["```plot", "sin(x)", "```"].join("\n"), "graph sinx");
  const output = text(await render());
  assert.equal((output.match(/^sin\(x\)$/gm) ?? []).length, 1);
});

test("previews Mermaid flowcharts, sequence messages, charts and function plots in the reply worker", async t => {
  const reply = [
    "```mermaid", "flowchart TD", "A[Fetch]-->|200|B[Cache]", "B --> C[Serve]", "```",
    "```mermaid", "sequenceDiagram", "participant A as Client", "A->>Server: Request", "Server-->>A: Response", "```",
    "```mermaid", "xychart-beta", 'title "Revenue"', "x-axis [Jan, Feb, Mar]", "y-axis 0 --> 20", "bar [10, 4, 17]", "```",
    "```plot", '{"title":"Cosine","fn":"cos(x)","domain":[-3,3]}', "```",
    "```plot", '{"title":"Measured data","points":[[0,0],[1,3],[2,2]]}', "```",
    "```plot", "process.exit(1)", "```",
  ].join("\n");
  const { render } = await fixture(t, reply);
  const output = text(await render());
  assert.ok(output.includes("Fetch ─▶ Cache   200"));
  assert.ok(output.includes("Cache ─▶ Serve"));
  assert.ok(output.includes("Client ─▶ Server   Request"));
  assert.ok(output.includes("Server ┄▶ Client   Response"));
  assert.match(output, /Revenue\n[\s\S]*Jan +Feb +Mar/u);
  assert.match(output, /Cosine\n[\s\S]*[\u2801-\u28ff]/u);
  assert.match(output, /Measured data\n[\s\S]*[\u2801-\u28ff]/u);
  assert.ok(output.includes("process.exit(1)"));
});

test("previews embedded PNGs and reads linked images from the selected Git checkpoint", async t => {
  const { root, render } = await fixture(t, [
    "![Chart from this turn](chart.png)", `![Embedded plot](data:image/png;base64,${png})`,
    "![External plot](https://example.test/chart.png)",
  ].join("\n"));
  const git = (...args) => execFileSync("git", ["-C", root, "-c", "core.hooksPath=/dev/null", "-c", "commit.gpgSign=false",
    "-c", "user.name=Splay fixture", "-c", "user.email=fixture@localhost", ...args], {
    encoding: "utf8", stdio: ["ignore", "pipe", "pipe"],
  }).trim();
  git("init", "-q");
  await writeFile(join(root, "chart.png"), Buffer.from(png, "base64"));
  git("add", "--", "chart.png");
  git("commit", "-qm", "First chart");
  const before = git("rev-parse", "HEAD");
  await writeFile(join(root, "chart.png"), Buffer.from(updated, "base64"));
  git("add", "--", "chart.png");
  git("commit", "-qm", "Second chart");

  const old = await render({ snapshot: { root, oid: before } });
  const next = await render({ snapshot: { root, oid: git("rev-parse", "HEAD") } });
  const colors = rows => rows.flatMap(row => row.cells ?? []).map(([, , sgr]) => sgr);
  assert.deepEqual(colors(old), Array(4).fill("38;2;239;32;64;48;2;40;80;224"));
  assert.deepEqual(colors(next), [
    ...Array(2).fill("38;2;11;50;73;48;2;19;180;112"), ...Array(2).fill("38;2;239;32;64;48;2;40;80;224"),
  ]);
  assert.ok(text(old).includes("Chart from this turn"));
  assert.ok(text(old).includes("https://example.test/chart.png"));
});

test("diff pages resume gutter numbering across blocks, context runs, files and hunks", async t => {
  const { root } = await fixture(t, "");
  const path = join(root, "large.diff");
  const lines = ["diff --git a/a.js b/a.js", "+++ b/a.js", "@@ -8,3 +14,107 @@"];
  for (let i = 0; i < 105; i++) lines.push("+const value = " + i);
  lines.push("-removed", " shared", " last", "diff --git a/b.txt b/b.txt", "+++ b/b.txt",
    "@@ -200,0 +300,2 @@", "+hello", "+world");
  await writeFile(path, lines.join("\n") + "\n");
  const worker = new Worker(join(__dirname, "..", "dist", "page-worker.js"));
  t.after(() => worker.terminate());
  for (const start of [96, 17]) {
    const ready = once(worker, "message");
    worker.postMessage([{ source: { path, kind: "diff" }, start }]);
    const [[{page}]] = await ready;
    assert.equal(page.rows[0].tone, "addition");
    assert.equal(page.rows[0].next, 14 + start - 3);
    if (start === 96) {
      assert.deepEqual(page.rows.slice(12).map(row => [row.tone, row.old, row.next]), [
        ["deletion", 8, undefined], ["gutter", 9, 119], ["gutter", 10, 120],
        ["file", undefined, undefined], [undefined, undefined, undefined], ["hunk", undefined, undefined],
        ["addition", undefined, 300], ["addition", undefined, 301],
      ]);
    }
  }
});

test("word wrapping preserves Unicode widths, word boundaries and ANSI sequences", () => {
  const { cellWidth, clip, wrapLine } = require("../dist/text");
  for (const text of ["", "many   small words ", "😀x 界  abc界".repeat(90), "a\u0301👨‍👧‍👦".repeat(20),
    "prefix \x1b[34mblue\x1b[0m tail".repeat(20)]) {
    for (const width of [1, 2, 7, 24, 80]) {
      const expected = [];
      let rest = text;
      while (width > 1 && cellWidth(rest) > width) {
        let prefix = clip(rest, width);
        const space = prefix.lastIndexOf(" ");
        if (space > Math.floor(prefix.length / 2)) prefix = prefix.slice(0, space);
        if (!prefix) break;
        expected.push(prefix);
        rest = rest.slice(prefix.length).replace(/^ /, "");
      }
      assert.deepEqual(wrapLine(text, width), [...expected, rest]);
    }
  }
});
