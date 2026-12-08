import type { replyLines } from "./dialogue";
import { cellWidth, clip, safeText } from "./text";

type ReplyLine = ReturnType<typeof replyLines>[number];
type Point = [number, number];
type Range = [number, number];
type Formula = (x: number) => number;

interface Plot {
  points: Point[];
  title?: string;
  bars?: boolean;
  labels?: string[];
  xRange?: Range;
  yRange?: Range;
}

const functions: Record<string, (value: number) => number> = {
  sin: Math.sin, cos: Math.cos, tan: Math.tan, sqrt: Math.sqrt, abs: Math.abs, exp: Math.exp,
  ln: Math.log, log: Math.log10, floor: Math.floor, ceil: Math.ceil,
};

function compileFormula(expression: string): Formula {
  const source = expression.replace(/^\s*y\s*=/, "").replace(/\s/g, "");
  const tokens = source.match(/(?:\d+(?:\.\d*)?|\.\d+)(?:e[+-]?\d+)?|[a-z]+|[+\-*/^()]/gi) ?? [];
  if (!tokens.length || tokens.length > 128 || tokens.join("") !== source) throw new SyntaxError("Invalid plot formula");
  let index = 0;

  function grouped(): Formula {
    if (tokens[index++] !== "(") throw new SyntaxError("Expected an opening parenthesis");
    const value = sum();
    if (tokens[index++] !== ")") throw new SyntaxError("Expected a closing parenthesis");
    return value;
  }

  function atom(): Formula {
    if (tokens[index] === "(") return grouped();
    const token = tokens[index++];
    if (token === "x") return x => x;
    if (token === "pi") return () => Math.PI;
    if (token === "e") return () => Math.E;
    if (Object.hasOwn(functions, token)) {
      const argument = grouped();
      return x => functions[token](argument(x));
    }
    const number = Number(token);
    if (Number.isFinite(number)) return () => number;
    throw new SyntaxError("Unknown plot operand");
  }

  function signed(): Formula {
    const sign = tokens[index];
    if (sign === "+" || sign === "-") {
      index++;
      const value = signed();
      return sign === "+" ? value : x => -value(x);
    }
    const base = atom();
    if (tokens[index] !== "^") return base;
    index++;
    const power = signed();
    return x => base(x) ** power(x);
  }

  function product(): Formula {
    let value = signed();
    while (tokens[index] === "*" || tokens[index] === "/") {
      const operator = tokens[index++];
      const left = value;
      const right = signed();
      value = operator === "*" ? x => left(x) * right(x) : x => left(x) / right(x);
    }
    return value;
  }

  function sum(): Formula {
    let value = product();
    while (tokens[index] === "+" || tokens[index] === "-") {
      const operator = tokens[index++];
      const left = value;
      const right = product();
      value = operator === "+" ? x => left(x) + right(x) : x => left(x) - right(x);
    }
    return value;
  }

  const formula = sum();
  if (index !== tokens.length) throw new SyntaxError("Unexpected plot token");
  return formula;
}

const displayNumber = (n: number) => String(Number(n.toPrecision(4)));
const isPoint = (value: unknown): value is Point => Array.isArray(value) && value.length === 2 && value.every(Number.isFinite);

function drawPlot(plot: Plot, width: number): string[] | undefined {
  const points = plot.points.filter(isPoint);
  if (!points.length || width < 24) return;
  const x = points.map(point => point[0]);
  const y = points.map(point => point[1]);
  const minX = plot.xRange?.[0] ?? Math.min(...x);
  const maxX = plot.xRange?.[1] ?? Math.max(...x);
  const minY = plot.yRange?.[0] ?? Math.min(...y, ...(plot.bars ? [0] : []));
  const maxY = plot.yRange?.[1] ?? Math.max(...y, ...(plot.bars ? [0] : []));
  const spacing = plot.bars ? (maxX - minX || 1) / Math.max(2, 2 * (points.length - 1)) : 0;
  const xRange = (maxX - minX || 1) + spacing * 2;
  const yRange = maxY - minY || 1;
  if (!Number.isFinite(xRange) || !Number.isFinite(yRange)) return;
  const top = displayNumber(maxY);
  const bottom = displayNumber(minY);
  const labelWidth = Math.max(top.length, bottom.length);
  const columns = Math.min(64, width - labelWidth - 2);
  if (columns < 10) return;
  const rows = 9;
  const pixels = new Uint8Array(columns * rows);
  const dots = [[1, 2, 4, 64], [8, 16, 32, 128]];
  const dot = (x: number, y: number) => { pixels[Math.floor(y / 4) * columns + Math.floor(x / 2)] |= dots[x % 2][y % 4]; };
  const lastX = columns * 2 - 1;
  const lastY = rows * 4 - 1;
  const abscissa = (x: number) => maxX === minX ? Math.round(lastX / 2)
    : Math.min(lastX, Math.max(0, Math.round((x - minX + spacing) / xRange * lastX)));
  const ordinate = (y: number) => maxY === minY ? Math.round(lastY / 2)
    : Math.min(lastY, Math.max(0, Math.round((maxY - y) / yRange * lastY)));
  const baseline = ordinate(0);
  let previous: Point | undefined;
  for (const [x, y] of plot.points) {
    if (!Number.isFinite(y)) { previous = undefined; continue; }
    const px = abscissa(x);
    const py = ordinate(y);
    if (plot.bars) {
      const radius = Math.max(0, Math.floor(columns / points.length) - 1);
      for (let column = Math.max(0, px - radius); column <= Math.min(lastX, px + radius); column++) {
        for (let row = Math.min(py, baseline); row <= Math.max(py, baseline); row++) dot(column, row);
      }
    } else if (previous) {
      const [oldX, oldY] = previous;
      const steps = Math.max(Math.abs(px - oldX), Math.abs(py - oldY), 1);
      for (let step = 0; step <= steps; step++) dot(Math.round(oldX + (px - oldX) * step / steps), Math.round(oldY + (py - oldY) * step / steps));
    } else dot(px, py);
    previous = [px, py];
  }
  const output = plot.title ? [clip(safeText(plot.title), width)] : [];
  for (let row = 0; row < rows; row++) {
    const label = row === 0 ? top : row === rows - 1 ? bottom : "";
    output.push(label.padStart(labelWidth) + " │" + Array.from(pixels.subarray(row * columns, (row + 1) * columns),
      value => value ? String.fromCodePoint(0x2800 + value) : " ").join("").trimEnd());
  }
  const edge = " ".repeat(labelWidth + 1);
  let axis = "";
  if (plot.labels?.length === points.length) {
    let at = 0;
    for (const [index, label] of plot.labels.entries()) {
      const text = clip(safeText(label), Math.max(1, Math.floor(columns / points.length) - 1));
      const size = cellWidth(text);
      const start = Math.min(columns - size, Math.max(0, Math.floor((abscissa(points[index][0]) - size) / 2)));
      if (start < at) continue;
      axis += " ".repeat(start - at) + text;
      at = start + size + 1;
      if (at < columns) axis += " ";
    }
  } else {
    const first = clip(displayNumber(minX), Math.floor(columns / 2));
    const last = clip(displayNumber(maxX), Math.floor(columns / 2));
    axis = first + " ".repeat(columns - cellWidth(first) - cellWidth(last)) + last;
  }
  output.push(edge + "└" + "─".repeat(columns), edge + " " + axis.trimEnd());
  return output;
}

function numericPlot(source: string, width: number): string[] | undefined {
  const plot = source.startsWith("{") ? JSON.parse(source) as { title?: string; points?: unknown; fn?: string; domain?: Range; bars?: boolean }
    : { fn: source };
  if (Array.isArray(plot.points) && plot.points.length <= 512 && plot.points.every(isPoint)) {
    return drawPlot({ points: plot.points, title: typeof plot.title === "string" ? plot.title : undefined, bars: plot.bars === true }, width);
  }
  if (typeof plot.fn !== "string") return;
  const domain = plot.domain ?? [-5, 5];
  if (!isPoint(domain) || domain[0] >= domain[1] || !Number.isFinite(domain[1] - domain[0])) return;
  const formula = compileFormula(plot.fn);
  const points: Point[] = Array.from({ length: 161 }, (_, index) => {
    const x = domain[0] + (domain[1] - domain[0]) * (index / 160);
    return [x, formula(x)];
  });
  return drawPlot({ points, xRange: domain, title: typeof plot.title === "string" ? plot.title : plot.fn }, width);
}

export function renderPlotRequest(prompt: string, width: number): string[] | undefined {
  const request = /^(?:please\s+)?(?:graph|plot|draw)\s+(?:(?:the\s+)?(?:graph|plot)\s+of\s+)?(.+)$/i.exec(safeText(prompt).trim());
  if (!request) return;
  const expression = request[1].trim().toLowerCase()
    .replace(/\\(?=sin|cos|tan|sqrt|ln|log|exp|pi)/g, "")
    .replace(/\b(sin|cos|tan|sqrt|abs|exp|ln|log)\s*x\b/g, "$1(x)");
  if (!/\bx\b/.test(expression)) return;
  try { return numericPlot(expression, width); } catch { /* The request may describe work instead of a function. */ }
}

const unquote = (text: string) => text.trim().replace(/^"(.*)"$/, "$1");

function xyChart(statements: string[], width: number): string[] | undefined {
  let title = "";
  let labels: string[] | undefined;
  let xRange: Range | undefined;
  let yRange: Range | undefined;
  const series: Plot[] = [];
  for (const statement of statements) {
    const name = /^title\s+(.+)$/.exec(statement);
    if (name) { title = unquote(name[1]); continue; }
    const categories = /^x-axis(?:\s+(?:"[^"]*"|\S+))?\s*\[([^\]]+)\]$/.exec(statement);
    if (categories) {
      const values = categories[1].match(/"[^"]*"|[^,]+/g) ?? [];
      labels = values.map(unquote);
      continue;
    }
    const axis = /^(x|y)-axis(?:\s+(?:"[^"]*"|\S+))?\s+([-+.\deE]+)\s*-->\s*([-+.\deE]+)$/.exec(statement);
    if (axis) {
      const range: Range = [Number(axis[2]), Number(axis[3])];
      if (!range.every(Number.isFinite) || range[0] >= range[1]) return;
      if (axis[1] === "x") xRange = range;
      else yRange = range;
      continue;
    }
    if (/^[xy]-axis\s+(?:"[^"]*"|\w+)$/.test(statement)) continue;
    const trace = /^(line|bar)(?:\s+"([^"]+)")?\s+\[([^\]]+)\]$/.exec(statement);
    if (!trace || series.length === 4) return;
    const values = trace[3].split(",").map(number => number.trim() ? Number(number) : NaN);
    if (values.length > 512 || !values.every(Number.isFinite)) return;
    series.push({ points: values.map((value, index) => [index, value]), title: trace[2], bars: trace[1] === "bar" });
  }
  if (!series.length) return;
  const output = title ? [clip(title, width)] : [];
  for (const plot of series) {
    const points = xRange ? plot.points.map(([index, value]): Point =>
      [xRange[0] + (xRange[1] - xRange[0]) * (index / Math.max(1, plot.points.length - 1)), value]) : plot.points;
    const rows = drawPlot({ ...plot, points, labels, xRange, yRange }, width);
    if (!rows) return;
    output.push(...rows);
  }
  return output;
}

function diagram(kind: string, statements: string[]): string[] | undefined {
  const names = new Map<string, string>();
  const edges: { from: string; to: string; label?: string; arrow: string }[] = [];
  for (const statement of statements) {
    if (kind === "sequenceDiagram") {
      const person = /^(?:participant|actor)\s+([\w-]+)(?:\s+as\s+(.+))?$/.exec(statement);
      if (person) { names.set(person[1], unquote(person[2] ?? person[1])); continue; }
      const message = /^(\w+(?:-\w+)*)\s*(--?(?:>{1,2}|x|\)))\s*(\w+(?:-\w+)*)\s*:\s*(.+)$/.exec(statement);
      if (!message) return;
      edges.push({ from: message[1], to: message[3], label: message[4], arrow: message[2].endsWith("x") ? "─✗" : message[2].startsWith("--") ? "┄▶" : "─▶" });
    } else {
      const node = /(\w+(?:-\w+)*)(?:\[([^\]]*)\]|\(([^)]*)\)|\{([^}]*)\})?/y;
      const nextNode = () => {
        const match = node.exec(statement);
        if (!match) return;
        const label = match[2] ?? match[3] ?? match[4];
        if (label !== undefined) names.set(match[1], unquote(label));
        return match[1];
      };
      let from = nextNode();
      if (!from) return;
      while (statement.slice(node.lastIndex).trim()) {
        const connector = /^\s*(-->|-.->|==>|---)\s*(?:\|([^|]+)\|\s*)?/.exec(statement.slice(node.lastIndex));
        if (!connector) return;
        node.lastIndex += connector[0].length;
        const to = nextNode();
        if (!to) return;
        edges.push({ from, to, label: connector[2], arrow: connector[1] === "---" ? "──" : connector[1] === "-.->" ? "┄▶" : "─▶" });
        from = to;
      }
    }
  }
  if (!edges.length) return;
  return edges.map(({ from, to, label, arrow }) => `${names.get(from) ?? from} ${arrow} ${names.get(to) ?? to}${label ? `   ${label}` : ""}`);
}

export function renderReplyGraphs(lines: ReplyLine[], width: number): { lines: ReplyLine[]; hasPlot: boolean } {
  const output: ReplyLine[] = [];
  let hasPlot = false;
  for (let index = 0; index < lines.length; index++) {
    const row = lines[index];
    if (row.language !== "plot" && row.language !== "mermaid") { output.push(row); continue; }
    let end = index + 1;
    while (end < lines.length && lines[end].language === row.language) end++;
    const raw = lines.slice(index, end);
    const source = raw.map(row => safeText(row.text)).join("\n").trim();
    let picture: string[] | undefined;
    if (source.length <= 8192) {
      try {
        if (row.language === "plot") {
          picture = numericPlot(source, width);
          hasPlot ||= !!picture;
        }
        else {
          const [kind, ...statements] = source.split("\n").map(line => line.trim().replace(/;$/, "")).filter(line => line && !line.startsWith("%%"));
          if (/^xychart(?:-beta)?$/.test(kind)) {
            picture = xyChart(statements, width);
            hasPlot ||= !!picture;
          }
          else if (kind === "sequenceDiagram" || /^(?:graph|flowchart)\s+(?:TB|TD|BT|LR|RL)$/.test(kind)) {
            picture = diagram(kind, statements);
          }
        }
      } catch { /* Leave invalid diagrams and plots as source. */ }
    }
    output.push(...(picture ? picture.map(text => ({ text, language: "" })) : raw));
    index = end - 1;
  }
  return { lines: output, hasPlot };
}
