import { Worker } from "node:worker_threads";
import { join } from "node:path";
import type { Page, PageJob, PageResult, RenderLine } from "./page-worker";
import { pageSize, type PatchSource, type Turn } from "./types";
import type { Client } from "./wire";

const rowCacheSize = 10_240;
const documentLimit = 1024;

function trimOldest<K, V>(cache: Map<K, V> | Set<K>): void {
  if (cache.size > documentLimit) cache.delete(cache.keys().next().value!);
}

interface CachedPage {
  page: Page;
  documentKey: string;
  at: number;
  cost: number;
}

interface PageRequest extends PageJob {
  key: string;
  finish: (page?: Page, error?: string) => void;
}

export type Document =
  | { kind: "diff"; key: string; turnId: string; path?: string }
  | { kind: "compare"; key: string; from: string; to: string }
  | { kind: "file"; key: string; path: string; format: PatchSource["kind"]; width?: number; snapshot?: PatchSource["snapshot"] };

export function diffDocument(turn: Turn): Document {
  return { kind: "diff", key: turn.id, turnId: turn.id, path: turn.diffPath };
}

export function fileDocument(path: string, format: PatchSource["kind"], width?: number, snapshot?: PatchSource["snapshot"]): Document {
  return { kind: "file", key: `${format}:${path}:${width ?? ""}:${snapshot?.oid ?? ""}`, path, format, width, snapshot };
}

export class Pager {
  private readonly worker = new Worker(join(__dirname, "page-worker.js"));
  private readonly descriptors = new Map<string, Promise<PatchSource>>();
  private readonly pages = new Map<string, CachedPage>();
  private cachedRows = 0;
  private diffRows = 32;
  private readonly totals = new Map<string, { rows: number; pages: number }>();
  private readonly requiredPages = new Set<string>();
  private readonly wantedPages = new Set<string>();
  private readonly loading = new Set<string>();
  private readonly failures = new Set<string>();
  private readonly waiting: PageRequest[] = [];
  private active: PageRequest[] = [];
  private dispatchQueued = false;
  private readPage?: { key: string; start: number; page?: Page };
  private closed = false;

  constructor(private readonly client: Client, private readonly ready: (error?: string) => void) {
    this.worker.on("message", (results: PageResult[]) => {
      const active = this.active;
      this.active = [];
      for (const [index, result] of results.entries()) active[index].finish(result.page, result.error);
      this.dispatch();
    });
    this.worker.on("error", error => this.ready(error.message));
  }

  private queueDispatch(): void {
    if (this.closed || this.active.length || this.dispatchQueued) return;
    this.dispatchQueued = true;
    queueMicrotask(() => {
      this.dispatchQueued = false;
      this.dispatch();
    });
  }

  private dispatch(): void {
    if (this.closed || this.active.length || !this.waiting.length) return;
    for (let index = this.waiting.length - 1; index >= 0; index--) {
      const { key } = this.waiting[index];
      if (this.wantedPages.has(key)) continue;
      this.waiting.splice(index, 1);
      this.loading.delete(key);
    }
    if (!this.waiting.length) return;
    // A reply and its inline diff can share a worker round trip. Keep visible work
    // ahead of readahead, and bound a speculative batch to two pages.
    const required = (request: PageRequest) => this.requiredPages.has(request.key);
    const first = this.waiting.findIndex(required);
    this.active = this.waiting.splice(Math.max(0, first), 1);
    const second = first < 0 ? 0 : this.waiting.findIndex(required);
    if (second >= 0) this.active.push(...this.waiting.splice(second, 1));
    this.worker.postMessage(this.active.map(({ source, start, rows }) => ({ source, start, rows })));
  }

  total(document: Document): number | undefined {
    return this.totals.get(document.key)?.rows;
  }

  private blockSize(document: Document): number {
    return document.kind === "file" && document.format !== "diff" ? pageSize : this.diffRows;
  }

  line(document: Document, index: number): RenderLine | undefined {
    const size = this.blockSize(document);
    const start = Math.floor(index / size) * size;
    let cached = this.readPage;
    if (cached?.key !== document.key || cached.start !== start) {
      cached = { key: document.key, start, page: this.pages.get(`${document.key}:${size}:${start}`)?.page };
      this.readPage = cached;
    }
    return cached.page?.rows[index - start];
  }

  beginFrame(height = 32): void {
    // Limit cold highlighting and worker transfer to a viewport-sized block.
    // Quantizing the height also reuses pages across small terminal resizes.
    this.diffRows = Math.max(16, Math.min(pageSize, 8 * Math.ceil(height / 8)));
    this.requiredPages.clear();
    this.wantedPages.clear();
    this.readPage = undefined;
  }

  source(document: Document): Promise<PatchSource> {
    const key = document.key;
    if (document.kind === "file") return Promise.resolve({
      path: document.path, kind: document.format, width: document.width, snapshot: document.snapshot,
    });
    if (document.kind === "diff" && document.path && !this.failures.has(key)) {
      return Promise.resolve({ path: document.path, kind: "diff" });
    }
    const cached = this.descriptors.get(key);
    if (cached) return cached;
    const source = document.kind === "compare"
      ? this.client.call("compare", { from: document.from, to: document.to })
      : this.client.call("patch", { turnId: document.turnId });
    this.descriptors.set(key, source);
    trimOldest(this.descriptors);
    void source.catch(() => {
      if (this.descriptors.get(key) === source) this.descriptors.delete(key);
    });
    return source;
  }

  request(document: Document, offset: number, rows: number, { live = false, prefetch = false } = {}): void {
    const key = document.key;
    if (!key || this.closed || rows < 1) return;
    let source: Promise<PatchSource> | undefined;
    const total = this.totals.get(key)?.rows;
    const size = this.blockSize(document);
    const from = Math.floor(offset / size) * size;
    for (let start = from; start < offset + rows; start += size) {
      if (start > 0 && total !== undefined && start >= total && !live) break;
      const pageKey = `${key}:${size}:${start}`;
      this.wantedPages.add(pageKey);
      if (!prefetch) this.requiredPages.add(pageKey);
      const cached = this.pages.get(pageKey);
      if (cached && (!live || Date.now() - cached.at < 32)) {
        if (!prefetch) {
          this.pages.delete(pageKey);
          this.pages.set(pageKey, cached);
        }
        continue;
      }
      if (this.loading.has(pageKey) || this.failures.has(pageKey)) continue;
      this.loading.add(pageKey);
      source ??= this.source(document);
      void source.then(descriptor => {
        if (this.closed) return;
        if (!this.wantedPages.has(pageKey)) {
          this.loading.delete(pageKey);
          return;
        }
        const finish: PageRequest["finish"] = (page, error) => {
          this.loading.delete(pageKey);
          const required = this.requiredPages.has(pageKey);
          if (!page) {
            if (document.kind === "diff" && document.path && !this.failures.has(key)) {
              this.failures.add(key);
              trimOldest(this.failures);
              this.descriptors.delete(key);
              if (required) this.ready();
            } else if (required) {
              this.failures.add(pageKey);
              trimOldest(this.failures);
              this.ready(error);
            }
            return;
          }
          const previous = this.pages.get(pageKey);
          const totals = this.totals.get(key) ?? { rows: 0, pages: 0 };
          totals.rows = page.total;
          if (!previous) totals.pages++;
          this.totals.set(key, totals);
          this.pages.delete(pageKey);
          // Short Q&A pages should not crowd out diffs. The minimum bounds per-page overhead.
          const cost = Math.max(16, page.rows.length);
          this.pages.set(pageKey, { page, documentKey: key, at: Date.now(), cost });
          this.cachedRows += cost - (previous?.cost ?? 0);
          while (this.cachedRows > rowCacheSize) {
            const oldest = this.pages.keys().next().value!;
            const evicted = this.pages.get(oldest)!;
            this.cachedRows -= evicted.cost;
            if (--this.totals.get(evicted.documentKey)!.pages === 0) this.totals.delete(evicted.documentKey);
            this.pages.delete(oldest);
          }
          if (required && (!previous || previous.page.size !== page.size)) this.ready();
        };
        this.waiting.push({ key: pageKey, source: descriptor, start, rows: size, finish });
        this.queueDispatch();
      }).catch((error: Error) => {
        this.descriptors.delete(key);
        this.loading.delete(pageKey);
        if (this.requiredPages.has(pageKey)) {
          this.failures.add(pageKey);
          trimOldest(this.failures);
          this.ready(error.message);
        }
      });
    }
  }

  close(): void {
    this.closed = true;
    this.waiting.length = 0;
    void this.worker.terminate();
  }
}
