type WidthTools = { stringWidth(text: string): number; truncateString(text: string, width: number): string };
let widthTools: WidthTools | undefined;

function tools(): WidthTools {
  return widthTools ??= require("terminal-kit/lib/misc.js") as WidthTools;
}

export function cellWidth(text: string): number {
  return /^[\x20-\x7e]*$/.test(text) ? text.length : tools().stringWidth(text);
}

export function clip(text: string, width: number): string {
  if (width <= 0) return "";
  return /^[\x20-\x7e]*$/.test(text) ? text.slice(0, width) : tools().truncateString(text, width);
}

export function ellipsis(text: string, width: number): string {
  if (cellWidth(text) <= width) return text;
  return width >= 2 ? clip(text, width - 1) + "…" : clip(text, width);
}

export function wrapLine(text: string, width: number): string[] {
  const rows: string[] = [];
  let rest = text;
  while (cellWidth(rest) > width && width > 1) {
    let prefix = clip(rest, width);
    const space = prefix.lastIndexOf(" ");
    if (space > Math.floor(prefix.length / 2)) prefix = prefix.slice(0, space);
    if (!prefix) break;
    rows.push(prefix);
    rest = rest.slice(prefix.length).replace(/^ /, "");
  }
  rows.push(rest);
  return rows;
}

export function safeText(text: string): string {
  if (!/[\x00-\x1f\x7f-\x9f]/.test(text)) return text;
  return text.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\|$)/g, "")
    .replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
    .replace(/\t/g, "    ").replace(/[\x00-\x1f\x7f-\x9f]/g, "");
}
