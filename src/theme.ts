export interface TerminalColors {
  foreground?: number;
  background?: number;
}

export const neutral = { background: 0x191b1e, foreground: 0xe6e8eb } as const;

export const ink = { accent: "36", success: "32", warning: "33", danger: "31" } as const;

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

function mix(from: number, to: number, amount: number): number {
  const channel = (shift: number) => Math.round(((from >>> shift) & 255) * (1 - amount) + ((to >>> shift) & 255) * amount);
  return (channel(16) << 16) | (channel(8) << 8) | channel(0);
}

export function terminalPalette({ foreground, background }: TerminalColors) {
  const light = background !== undefined && brightness(background) >= 128;
  const warmth = light ? 0x775331 : 0xf3bd81;
  const tint = (color: number, amount: number) => background === undefined ? "49" : rgbSgr(48, mix(background, color, amount));
  const secondary = foreground !== undefined && background !== undefined
    ? rgbSgr(38, mix(foreground, background, 0.2)) : undefined;
  return {
    lineage: background === undefined ? ink.warning : rgbSgr(38, light ? 0x945312 : 0xefb46e),
    pill: tint(warmth, 0.18),
    panel: tint(warmth, 0.09),
    addition: tint(0x529060, 0.16),
    deletion: tint(0xb06465, 0.16),
    secondary: (surface: string) => secondary ? `${secondary};${surface}` : `39;${surface};2`,
  };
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
