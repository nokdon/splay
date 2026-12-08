import { createRequire } from "node:module";
import { palette, rgbSgr } from "./theme";
import type { CellRun, PatchSource } from "./types";

interface Pixels {
  get(x: number, y: number, channel: number): number;
}

type Decode = (bytes: Buffer, format: string, callback: (error: Error | null, pixels?: Pixels) => void) => void;
type Dimensions = { format: "png" | "jpeg"; width: number; height: number };

const maxBytes = 2 * 1024 * 1024;
const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
let parsePixels: Decode | undefined;

function dimensions(bytes: Buffer): Dimensions | undefined {
  if (bytes.length >= 24 && bytes.subarray(0, 8).equals(pngSignature) && bytes.toString("ascii", 12, 16) === "IHDR") {
    return { format: "png", width: bytes.readUInt32BE(16), height: bytes.readUInt32BE(20) };
  }
  if (bytes[0] !== 255 || bytes[1] !== 216) return;
  for (let offset = 2; offset + 3 < bytes.length;) {
    if (bytes[offset] !== 255) return;
    const marker = bytes[++offset];
    if (marker === 255) continue;
    if (marker === 218 || marker === 217) return;
    offset++;
    const length = bytes.readUInt16BE(offset);
    if (length < 2 || offset + length > bytes.length) return;
    if ([192, 193, 194].includes(marker) && length >= 8) {
      return { format: "jpeg", width: bytes.readUInt16BE(offset + 5), height: bytes.readUInt16BE(offset + 3) };
    }
    offset += length;
  }
}

async function imageBytes(target: string, snapshot?: PatchSource["snapshot"]): Promise<Buffer | undefined> {
  if (target.startsWith("data:")) {
    if (target.length > Math.ceil(maxBytes / 3) * 4 + 30) return;
    const encoded = /^data:image\/(?:png|jpeg);base64,([A-Za-z0-9+/]+={0,2})$/.exec(target);
    if (!encoded) return;
    const buffer = Buffer.from(encoded[1], "base64");
    return buffer.length <= maxBytes ? buffer : undefined;
  }
  if (!snapshot) return;
  const path = decodeURIComponent(target);
  if (/^[a-z][a-z\d+.-]*:|^\//i.test(path) || !/\.(?:png|jpe?g)$/i.test(path)) return;
  const { checkpointBlob } = require("./git") as typeof import("./git");
  return checkpointBlob(snapshot.root, snapshot.oid, path, maxBytes);
}

export async function renderReplyImage(target: string, width: number, snapshot?: PatchSource["snapshot"]): Promise<CellRun[][] | undefined> {
  try {
    const bytes = await imageBytes(target, snapshot);
    const size = bytes && dimensions(bytes);
    if (!bytes || !size || !size.width || !size.height || size.width * size.height > 4_000_000) return;
    // Use terminal-kit's installed image decoder without requiring a second decoder package.
    parsePixels ??= createRequire(require.resolve("terminal-kit"))("@cronvel/get-pixels") as Decode;
    const pixels = await new Promise<Pixels>((resolve, reject) => parsePixels!(bytes, size.format, (error, data) => {
      if (error || !data) reject(error ?? new Error("Missing image pixels"));
      else resolve(data);
    }));
    const scale = Math.min(1, width / size.width, 72 / size.width, 40 / size.height);
    const columns = Math.max(1, Math.floor(size.width * scale));
    const height = Math.max(1, Math.floor(size.height * scale));
    const background = [palette.canvas >> 16, (palette.canvas >> 8) & 255, palette.canvas & 255];
    const color = (x: number, y: number): number | undefined => {
      if (y >= height) return;
      const fromX = Math.floor(x * size.width / columns);
      const toX = Math.floor((x + 1) * size.width / columns);
      const fromY = Math.floor(y * size.height / height);
      const toY = Math.floor((y + 1) * size.height / height);
      const colors = [0, 0, 0];
      let opacity = 0;
      let count = 0;
      for (let py = fromY; py < toY; py++) {
        for (let px = fromX; px < toX; px++) {
          const alpha = pixels.get(px, py, 3) / 255;
          if (alpha) opacity += alpha;
          for (let channel = 0; channel < 3; channel++) colors[channel] += pixels.get(px, py, channel) * alpha + background[channel] * (1 - alpha);
          count++;
        }
      }
      if (!opacity) return;
      return colors.reduce((rgb, channel) => rgb * 256 + Math.round(channel / count), 0);
    };
    return Array.from({ length: Math.ceil(height / 2) }, (_, row) => Array.from({ length: columns }, (_, x): CellRun => {
      const upper = color(x, row * 2);
      const lower = color(x, row * 2 + 1);
      if (upper === undefined && lower === undefined) return [" ", 1];
      if (upper === undefined) return ["▄", 1, `${rgbSgr(38, lower!)};49`];
      return ["▀", 1, `${rgbSgr(38, upper)};${lower === undefined ? "49" : rgbSgr(48, lower)}`];
    }));
  } catch { /* Keep the Markdown link when the image cannot be previewed. */ }
}
