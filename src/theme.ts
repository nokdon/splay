export interface TerminalColors {
  foreground?: number;
  background?: number;
}

export const neutral = { background: 0x191b1e, foreground: 0xe6e8eb } as const;

export const ink = { accent: "36", muted: "90", success: "32", warning: "33", danger: "31" } as const;

export function rgbSgr(channel: 38 | 48 | 58, rgb: number): string {
  return `${channel};2;${(rgb >>> 16) & 255};${(rgb >>> 8) & 255};${rgb & 255}`;
}

export function parseColor(text: string): number | undefined {
  const match = /^rgb:([\da-f]{1,4})\/([\da-f]{1,4})\/([\da-f]{1,4})$/i.exec(text);
  if (match) return match.slice(1).reduce((value, part) =>
    value * 256 + Math.round(parseInt(part, 16) * 255 / (16 ** part.length - 1)), 0);
  if (/^#[\da-f]{6}$/i.test(text)) return parseInt(text.slice(1), 16);
  if (/^#[\da-f]{3}$/i.test(text)) return parseInt([...text.slice(1)].map(ch => ch + ch).join(""), 16);
}

function brightness(rgb: number): number {
  return Math.round((299 * (rgb >>> 16) + 587 * ((rgb >>> 8) & 255) + 114 * (rgb & 255)) / 1000);
}

export function solidBackground(background?: number): string {
  return rgbSgr(48, background === undefined ? neutral.background : brightness(background) * 0x010101);
}

export function panelBackground(colors: TerminalColors): string {
  const bg = colors.background;
  if (bg === undefined) return "49";
  const shade = brightness(bg) >= 128 ? 0 : 255;
  const lift = (shift: number) => Math.round(((bg >>> shift) & 255) * 0.92 + shade * 0.08);
  return rgbSgr(48, (lift(16) << 16) | (lift(8) << 8) | lift(0));
}

export function readTerminalColors(value: unknown): TerminalColors | undefined {
  if (!value || typeof value !== "object") return;
  const colors: TerminalColors = {};
  for (const key of ["foreground", "background"] as const) {
    const channel = (value as Record<string, unknown>)[key];
    if (typeof channel === "number" && Number.isInteger(channel) && channel >= 0 && channel <= 0xffffff) colors[key] = channel;
  }
  return colors;
}
