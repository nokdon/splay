import { Worker } from "node:worker_threads";
import { join } from "node:path";
import type { Page, Span } from "./page-worker";
import type { PatchSource, Turn } from "./types";
import type { Client } from "./wire";

export const pageSize = 64;

interface CachedPage {
  page: Page;
  at: number;
}

export class Pager {
  private readonly worker = new Worker(join(__dirname, "page-worker.js"));
  private readonly descriptors = new Map<string, Promise<PatchSource>>();
  private readonly pages = new Map<string, CachedPage>();
  private readonly totals = new Map<string, number>();
  private readonly loading = new Set<string>();
  private readonly failures = new Set<string>();
  private readonly callbacks = new Map<number, (page?: Page, error?: string) => void>();
  private nextId = 0;
  private closed = false;

  constructor(private readonly client: Client, private readonly ready: (error?: string) => void) {
    this.worker.on("message", ({ id, page, error }: { id: number; page?: Page; error?: string }) => {
      const finish = this.callbacks.get(id);
      this.callbacks.delete(id);
      finish?.(page, error);
    });
    this.worker.on("error", error => this.ready(error.message));
  }

  key(turn: Turn, log: boolean): string {
    return log ? turn.logPath ?? "" : turn.id;
  }

  total(turn: Turn, log: boolean): number | undefined {
    return this.totals.get(this.key(turn, log));
  }

  line(turn: Turn, log: boolean, index: number): Span[] | undefined {
    const start = Math.floor(index / pageSize) * pageSize;
    return this.pages.get(`${this.key(turn, log)}:${start}`)?.page.rows[index - start];
  }

  request(turn: Turn, log: boolean, offset: number, rows: number, live = false): void {
    const key = this.key(turn, log);
    if (!key || this.closed) return;
    const source = this.descriptors.get(key) ?? (log
      ? Promise.resolve<PatchSource>({ path: key, kind: "log" })
      : turn.diffPath && !this.failures.has(key)
        ? Promise.resolve<PatchSource>({ path: turn.diffPath, kind: "diff" })
        : this.client.call("patch", { turnId: turn.id }));
    this.descriptors.set(key, source);
    const total = this.totals.get(key);
    const from = Math.floor(offset / pageSize) * pageSize;
    for (let start = from; start < offset + rows; start += pageSize) {
      if (start > 0 && total !== undefined && start >= total && !live) break;
      const pageKey = `${key}:${start}`;
      const cached = this.pages.get(pageKey);
      if (this.loading.has(pageKey) || this.failures.has(pageKey) ||
          (cached && (!live || Date.now() - cached.at < 125))) continue;
      this.loading.add(pageKey);
      void source.then(descriptor => {
        if (this.closed) return;
        const id = ++this.nextId;
        this.callbacks.set(id, (page, error) => {
          this.loading.delete(pageKey);
          if (!page) {
            if (!log && turn.diffPath && !this.failures.has(key)) {
              this.failures.add(key);
              this.descriptors.delete(key);
              this.ready();
            } else {
              this.failures.add(pageKey);
              this.ready(error);
            }
            return;
          }
          const previous = this.pages.get(pageKey)?.page;
          this.totals.set(key, page.total);
          this.pages.delete(pageKey);
          this.pages.set(pageKey, { page, at: Date.now() });
          if (this.pages.size > 80) this.pages.delete(this.pages.keys().next().value!);
          if (!previous || previous.size !== page.size) this.ready();
        });
        this.worker.postMessage({ id, source: descriptor, start });
      }).catch((error: Error) => {
        this.descriptors.delete(key);
        this.loading.delete(pageKey);
        this.failures.add(pageKey);
        this.ready(error.message);
      });
    }
  }

  close(): void {
    this.closed = true;
    void this.worker.terminate();
  }
}
