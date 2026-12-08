import type { replyLines } from "./dialogue";
import { cellWidth, safeText } from "./text";

type ReplyLine = ReturnType<typeof replyLines>[number];
type Face = "plain" | "double" | "script";

interface Layout {
  rows: string[];
  width: number;
  baseline: number;
}

const maxSource = 2048;
const symbols: Record<string, string> = {
  alpha: "α", beta: "β", gamma: "γ", delta: "δ", epsilon: "ϵ", varepsilon: "ε", zeta: "ζ", eta: "η",
  theta: "θ", vartheta: "ϑ", iota: "ι", kappa: "κ", lambda: "λ", mu: "μ", nu: "ν", xi: "ξ", pi: "π", rho: "ρ",
  sigma: "σ", tau: "τ", upsilon: "υ", phi: "ϕ", varphi: "φ", chi: "χ", psi: "ψ", omega: "ω",
  Gamma: "Γ", Delta: "Δ", Theta: "Θ", Lambda: "Λ", Xi: "Ξ", Pi: "Π", Sigma: "Σ", Phi: "Φ", Psi: "Ψ", Omega: "Ω",
  infty: "∞", partial: "∂", nabla: "∇", sum: "∑", prod: "∏", int: "∫", iint: "∬", oint: "∮", ell: "ℓ",
  forall: "∀", exists: "∃", emptyset: "∅", dots: "…", ldots: "…", cdots: "⋯", prime: "′",
  mid: " ∣ ", le: " ≤ ", leq: " ≤ ", ge: " ≥ ", geq: " ≥ ", neq: " ≠ ", ne: " ≠ ", approx: " ≈ ", equiv: " ≡ ",
  in: " ∈ ", notin: " ∉ ", subset: " ⊂ ", subseteq: " ⊆ ", supset: " ⊃ ", supseteq: " ⊇ ", cup: " ∪ ", cap: " ∩ ",
  times: " × ", cdot: " · ", pm: " ± ", mp: " ∓ ", div: " ÷ ", sim: " ∼ ", propto: " ∝ ",
  to: " → ", rightarrow: " → ", leftarrow: " ← ", leftrightarrow: " ↔ ", mapsto: " ↦ ", Rightarrow: " ⇒ ",
  lvert: "|", rvert: "|", vert: "|", lVert: "‖", rVert: "‖", Vert: "‖", langle: "⟨", rangle: "⟩", lbrace: "{", rbrace: "}",
  sin: "sin ", cos: "cos ", tan: "tan ", log: "log ", ln: "ln ", exp: "exp ", lim: "lim", min: "min", max: "max",
  quad: "  ", qquad: "    ", enspace: " ", thinspace: " ", " ": " ", ",": " ", ";": " ", ":": " ", "!": "",
  "{": "{", "}": "}", "%": "%", "_": "_", "#": "#", "&": "&", "$": "$", "|": "‖", "\\": " ",
};
const operators: Record<string, string> = { "=": " = ", "+": " + ", "-": " − ", "<": " < ", ">": " > " };
const superGlyphs: Record<string, string> = { i: "ⁱ", n: "ⁿ", a: "ᵃ", b: "ᵇ", k: "ᵏ", m: "ᵐ", x: "ˣ", y: "ʸ",
  "+": "⁺", "−": "⁻", "=": "⁼", "(": "⁽", ")": "⁾" };
const subGlyphs: Record<string, string> = { a: "ₐ", e: "ₑ", h: "ₕ", i: "ᵢ", j: "ⱼ", k: "ₖ", l: "ₗ", m: "ₘ", n: "ₙ", o: "ₒ",
  p: "ₚ", r: "ᵣ", s: "ₛ", t: "ₜ", u: "ᵤ", v: "ᵥ", x: "ₓ", "+": "₊", "−": "₋", "=": "₌", "(": "₍", ")": "₎" };
const fractions: Record<string, string> = {
  "1/2": "½", "1/3": "⅓", "2/3": "⅔", "1/4": "¼", "3/4": "¾", "1/5": "⅕", "1/6": "⅙", "1/8": "⅛",
};
const faces = {
  double: { upper: 0x1d538, lower: 0x1d552, exceptions: { C: "ℂ", H: "ℍ", N: "ℕ", P: "ℙ", Q: "ℚ", R: "ℝ", Z: "ℤ" } },
  script: { upper: 0x1d49c, lower: 0x1d4b6, exceptions: { B: "ℬ", E: "ℰ", F: "ℱ", H: "ℋ", I: "ℐ", L: "ℒ", M: "ℳ", R: "ℛ",
    e: "ℯ", g: "ℊ", o: "ℴ" } },
} satisfies Record<Exclude<Face, "plain">, { upper: number; lower: number; exceptions: Record<string, string> }>;

function letter(character: string, face: Face): string {
  if (face === "plain") return character;
  const { upper, lower, exceptions } = faces[face];
  const replacement = (exceptions as Record<string, string>)[character];
  if (replacement) return replacement;
  const code = character.charCodeAt(0);
  if (code >= 65 && code <= 90) return String.fromCodePoint(upper + code - 65);
  if (code >= 97 && code <= 122) return String.fromCodePoint(lower + code - 97);
  if (face === "double" && code >= 48 && code <= 57) return String.fromCodePoint(0x1d7d8 + code - 48);
  return character;
}

function line(text: string): Layout {
  return { rows: [text], width: cellWidth(text), baseline: 0 };
}

function join(parts: Layout[]): Layout {
  const baseline = Math.max(0, ...parts.map(part => part.baseline));
  const below = Math.max(0, ...parts.map(part => part.rows.length - part.baseline - 1));
  const width = parts.reduce((total, part) => total + part.width, 0);
  if (baseline + below >= 32 || width > maxSource) throw new RangeError("Formula is too large");
  const rows = Array.from({ length: baseline + below + 1 }, (_, row) => parts.map(part =>
    part.rows[row - baseline + part.baseline] ?? " ".repeat(part.width)).join(""));
  return { rows, width, baseline };
}

function fraction(top: Layout, bottom: Layout, style: "compact" | "auto" | "stacked"): Layout {
  if (style !== "stacked" && top.rows.length === 1 && bottom.rows.length === 1) {
    const numerator = top.rows[0].trim();
    const denominator = bottom.rows[0].trim();
    const shortNumbers = /^\d{1,3}$/.test(numerator) && /^\d{1,3}$/.test(denominator);
    if (shortNumbers) {
      return line(fractions[`${numerator}/${denominator}`] ?? `${script("^", numerator)}⁄${script("_", denominator)}`);
    }
    if (style === "compact") {
      const group = (value: string) => /^[\p{L}\p{N}]+$/u.test(value) ? value : `(${value})`;
      return line(`${group(numerator)}⁄${group(denominator)}`);
    }
  }
  const width = Math.max(top.width, bottom.width);
  const center = (part: Layout) => {
    const left = Math.floor((width - part.width) / 2);
    return part.rows.map(row => " ".repeat(left) + row + " ".repeat(width - left - part.width));
  };
  return { width, rows: [...center(top), "─".repeat(width), ...center(bottom)], baseline: top.rows.length };
}

function script(mark: "^" | "_", text: string): string {
  const glyphs = mark === "^" ? superGlyphs : subGlyphs;
  const digits = mark === "^" ? "⁰¹²³⁴⁵⁶⁷⁸⁹" : "₀₁₂₃₄₅₆₇₈₉";
  const characters = [...text.replace(/\s/g, "")].map(char => glyphs[char] ?? (/^[0-9]$/.test(char) ? digits[Number(char)] : undefined));
  return characters.length && characters.every(Boolean) ? characters.join("") : `${mark}(${text.trim()})`;
}

function typeset(source: string, display: boolean): Layout | undefined {
  if (source.length > maxSource || !source.trim()) return;
  const input = safeText(source.replace(/\r?\n/g, " "));
  let position = 0;
  const space = () => { while (/\s/.test(input[position] ?? "")) position++; };

  function atom(depth: number, face: Face): Layout {
    if (depth > 20) throw new RangeError("Formula is too deeply nested");
    space();
    const point = input.codePointAt(position);
    if (point === undefined) throw new SyntaxError("Missing math argument");
    const character = String.fromCodePoint(point);
    position += character.length;
    if (character === "{") return expression(depth + 1, face, "}");
    if (character === "}" || character === "^" || character === "_" || character === "$") throw new SyntaxError("Unexpected math delimiter");
    if (character !== "\\") return line(operators[character] ?? letter(character, face));

    const command = /^(?:[a-zA-Z]+|.)/u.exec(input.slice(position))?.[0];
    if (!command) throw new SyntaxError("Incomplete math command");
    position += command.length;
    if (Object.hasOwn(symbols, command)) return line(symbols[command]);
    if (["mathbb", "mathcal", "mathscr"].includes(command)) return atom(depth + 1, command === "mathbb" ? "double" : "script");
    if (["mathbf", "mathrm", "mathit", "boldsymbol"].includes(command)) return atom(depth + 1, face);
    if (["left", "right", "big", "Big", "bigl", "bigr", "Bigl", "Bigr"].includes(command)) {
      space();
      if (input[position] === ".") { position++; return line(""); }
      return atom(depth + 1, face);
    }
    if (["frac", "dfrac", "tfrac"].includes(command)) {
      const style = !display || command === "tfrac" ? "compact" : command === "dfrac" ? "stacked" : "auto";
      return fraction(atom(depth + 1, face), atom(depth + 1, face), style);
    }
    if (command === "boxed") {
      const body = atom(depth + 1, face);
      if (!display) return body;
      const border = "─".repeat(body.width + 2);
      return {
        rows: [`┌${border}┐`, ...body.rows.map(row => `│ ${row} │`), `└${border}┘`],
        width: body.width + 4,
        baseline: body.baseline + 1,
      };
    }
    if (command === "sqrt") {
      space();
      let prefix = "";
      if (input[position] === "[") {
        position++;
        prefix = script("^", expression(depth + 1, face, "]").rows[0]);
      }
      return join([line(`${prefix}√(`), atom(depth + 1, face), line(")")]);
    }
    if (command === "text" || command === "operatorname") {
      space();
      const group = /^\{([^{}\\]*)\}/.exec(input.slice(position));
      if (!group) throw new SyntaxError("Expected a plain-text group");
      position += group[0].length;
      return line(group[1] + (command === "operatorname" ? " " : ""));
    }
    throw new SyntaxError(`Unsupported math command ${command}`);
  }

  function expression(depth: number, face: Face, end?: string): Layout {
    const parts: Layout[] = [];
    while (true) {
      space();
      const character = input[position];
      if (end && character === end) { position++; break; }
      if (character === undefined) {
        if (end) throw new SyntaxError("Unclosed math group");
        break;
      }
      if (character === "^" || character === "_") {
        if (parts.length === 0) throw new SyntaxError("Missing script base");
        position++;
        const argument = atom(depth + 1, face);
        if (argument.rows.length !== 1) throw new SyntaxError("Unsupported multiline script");
        parts.push(line(script(character, argument.rows[0])));
      } else parts.push(atom(depth, face));
    }
    return join(parts);
  }

  try { return expression(0, "plain"); } catch { return undefined; }
}

function inlineMath(text: string): string {
  if ((!text.includes("$") && !text.includes("\\(")) || text.length > 16384) return text;
  const tokens = /`+|\\[()\\$]|\$+/g;
  let rendered = "";
  let from = 0;
  for (let match: RegExpExecArray | null; (match = tokens.exec(text));) {
    const marker = match[0];
    if (marker.startsWith("`")) {
      const ticks = /`+/g;
      ticks.lastIndex = tokens.lastIndex;
      for (let end: RegExpExecArray | null; (end = ticks.exec(text));) {
        if (end[0] === marker) { tokens.lastIndex = ticks.lastIndex; break; }
      }
      continue;
    }
    if (marker !== "$" && marker !== "\\(") continue;
    const tail = text.slice(match.index, match.index + maxSource + 4);
    const math = marker === "$" ? /^\$(?!\s)((?:\\.|[^$\\])+?)(?<!\s)\$(?![\d$])/u.exec(tail)
      : /^\\\(((?:\\(?!\)).|[^\\])*)\\\)/u.exec(tail);
    if (!math) continue;
    tokens.lastIndex = match.index + math[0].length;
    const result = typeset(math[1], false);
    if (!result) continue;
    rendered += text.slice(from, match.index) + result.rows[0].trim();
    from = tokens.lastIndex;
  }
  return rendered + text.slice(from);
}

function displayMath(lines: ReplyLine[], start: number): { source: string; end: number } | undefined {
  const line = lines[start];
  if (line.language !== undefined && line.language !== "math") return;
  const fence = line.language === "math";
  if (!fence && !line.text.includes("$$") && !line.text.includes("\\[")) return;
  const match = fence ? undefined : /^\s*(\$\$|\\\[)(.*)$/u.exec(safeText(line.text));
  if (!fence && !match) return;
  const closer = match?.[1] === "$$" ? "$$" : "\\]";
  let source = "";
  for (let index = start; index < lines.length; index++) {
    const candidate = lines[index];
    if (candidate.language !== line.language) break;
    const text = (index === start && match ? match[2] : safeText(candidate.text)).trim();
    if (!fence && text.endsWith(closer)) return { source: source + text.slice(0, -closer.length), end: index + 1 };
    source += text + " ";
    if (source.length > maxSource) break;
    if (fence && lines[index + 1]?.language !== "math") return { source, end: index + 1 };
  }
}

export function renderReplyMath(lines: ReplyLine[], width: number): ReplyLine[] {
  const rendered: ReplyLine[] = [];
  for (let index = 0; index < lines.length; index++) {
    const row = lines[index];
    const block = displayMath(lines, index);
    if (block) {
      const layout = typeset(block.source, true);
      if (layout && layout.width <= width) {
        const padding = " ".repeat(Math.floor((width - layout.width) / 2));
        rendered.push(...layout.rows.map(text => ({ text: padding + text.trimEnd() })));
      } else rendered.push(...lines.slice(index, block.end));
      index = block.end - 1;
    } else rendered.push(row.language === undefined ? { text: inlineMath(row.text) } : row);
  }
  return rendered;
}
