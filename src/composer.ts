import { safeText, wrapLine } from "./text";

const limit = 24000;
const cursorMarker = "▏";

export class Composer {
  text = "";
  private cursor = 0;
  private previous?: { width: number; height: number; text: string; cursor: number; rows: string[] };

  replace(text: string): void {
    this.text = text.slice(0, limit);
    this.cursor = this.text.length;
  }

  private insert(text: string): void {
    const value = text.slice(0, limit - this.text.length);
    this.text = this.text.slice(0, this.cursor) + value + this.text.slice(this.cursor);
    this.cursor += value.length;
  }

  private prev(): number {
    const point = this.text.charCodeAt(this.cursor - 1);
    return Math.max(0, this.cursor - (point >= 0xdc00 && point <= 0xdfff ? 2 : 1));
  }

  private next(): number {
    const point = this.text.codePointAt(this.cursor) ?? 0;
    return Math.min(this.text.length, this.cursor + (point > 0xffff ? 2 : 1));
  }

  edit(key: string, character: boolean, pasted?: string): boolean {
    switch (key) {
      case "LEFT": this.cursor = this.prev(); return true;
      case "RIGHT": this.cursor = this.next(); return true;
      case "HOME": case "CTRL_A":
        this.cursor = this.cursor > 0 ? this.text.lastIndexOf("\n", this.cursor - 1) + 1 : 0;
        return true;
      case "END": case "CTRL_E": {
        const end = this.text.indexOf("\n", this.cursor);
        this.cursor = end < 0 ? this.text.length : end;
        return true;
      }
      case "UP": case "DOWN": {
        const above = this.cursor > 0 ? this.text.lastIndexOf("\n", this.cursor - 1) + 1 : 0;
        const below = this.text.indexOf("\n", this.cursor);
        const column = this.cursor - above;
        if (key === "UP" && above > 0) {
          const start = above > 1 ? this.text.lastIndexOf("\n", above - 2) + 1 : 0;
          this.cursor = Math.min(above - 1, start + column);
        } else if (key === "DOWN" && below >= 0) {
          const end = this.text.indexOf("\n", below + 1);
          this.cursor = Math.min(end < 0 ? this.text.length : end, below + 1 + column);
        }
        return true;
      }
      case "BACKSPACE": case "CTRL_H": {
        const start = this.prev();
        this.text = this.text.slice(0, start) + this.text.slice(this.cursor);
        this.cursor = start;
        return true;
      }
      case "DELETE": this.text = this.text.slice(0, this.cursor) + this.text.slice(this.next()); return true;
      case "SHIFT_ENTER": case "ALT_ENTER": case "CTRL_J": this.insert("\n"); return true;
      default:
        if (!character && pasted === undefined) return false;
        this.insert(pasted ?? key);
        return true;
    }
  }

  visible(width: number, height: number): string[] {
    const previous = this.previous;
    if (previous?.width === width && previous.height === height &&
        previous.text === this.text && previous.cursor === this.cursor) return previous.rows;
    const marker = "\u2063";
    const draft = this.text.slice(0, this.cursor) + marker + this.text.slice(this.cursor);
    const rows = draft.split("\n").flatMap(line => wrapLine(safeText(line), Math.max(2, width)));
    const active = rows.findIndex(row => row.includes(marker));
    const from = Math.max(0, active - height + 1);
    const visible = rows.slice(from, from + height).map(row => row.replace(marker, cursorMarker));
    this.previous = { width, height, text: this.text, cursor: this.cursor, rows: visible };
    return visible;
  }
}
