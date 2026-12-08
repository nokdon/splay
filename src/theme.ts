export const palette = {
  canvas: 0x161311,
  sidebar: 0x1c1714,
  raised: 0x29221d,
  selection: 0x3c2d25,
  tab: 0x30271f,
  activeTab: 0xd8a17b,
  tabInk: 0x241811,
  hairline: 0x332a23,
  connector: 0x6e5e52,
  foreground: 0xded3ca,
  muted: 0xb5a89d,
  dim: 0x938376,
  peach: 0xe8b797,
  amber: 0xe0b17d,
  emerald: 0x97be9e,
  terracotta: 0xd49b7d,
  periwinkle: 0xa2b9d7,
  stone: 0xb4a597,
  rose: 0xd6a09a,
  added: 0x202820,
  removed: 0x302320,
} as const;

export function rgbSgr(channel: 38 | 48 | 58, rgb: number): string {
  return `${channel};2;${(rgb >>> 16) & 255};${(rgb >>> 8) & 255};${rgb & 255}`;
}
