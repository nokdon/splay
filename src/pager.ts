import { Worker } from "node:worker_threads";
import { join } from "node:path";
import type { Page, PageJob, PageResult, RenderLine } from "./page-worker";
import { pageSize, type PatchSource, type Turn } from "./types";
import type { Client } from "./wire";

const rowCacheSize = 10_240;

interface CachedPage {
  page: Page;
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
  private readonly totals = new Map<string, number>();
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
    this.worker.postMessage(this.active.map(({ source, start }) => ({ source, start })));
  }

  total(document: Document): number | undefined {
    return this.totals.get(document.key);
  }

  line(document: Document, index: number): RenderLine | undefined {
    const start = Math.floor(index / pageSize) * pageSize;
    let cached = this.readPage;
    if (cached?.key !== document.key || cached.start !== start) {
      cached = { key: document.key, start, page: this.pages.get(`${document.key}:${start}`)?.page };
      this.readPage = cached;
    }
    return cached.page?.rows[index - start];
  }

  beginFrame(): void {
    this.requiredPages.clear();
    this.wantedPages.clear();
    this.readPage = undefined;
  }

  source(document: Document): Promise<PatchSource> {
    const key = document.key;
    const cached = this.descriptors.get(key);
    if (cached) return cached;
    const source = document.kind === "compare"
      ? this.client.call("compare", { from: document.from, to: document.to })
      : document.kind === "diff"
        ? (document.path && !this.failures.has(key)
          ? Promise.resolve<PatchSource>({ path: document.path, kind: "diff" })
          : this.client.call("patch", { turnId: document.turnId }))
        : Promise.resolve<PatchSource>({ path: document.path, kind: document.format, width: document.width, snapshot: document.snapshot });
    this.descriptors.set(key, source);
    void source.catch(() => this.descriptors.delete(key));
    return source;
  }

  request(document: Document, offset: number, rows: number, { live = false, prefetch = false } = {}): void {
    const key = document.key;
    if (!key || this.closed || rows < 1) return;
    let source: Promise<PatchSource> | undefined;
    const total = this.totals.get(key);
    const from = Math.floor(offset / pageSize) * pageSize;
    for (let start = from; start < offset + rows; start += pageSize) {
      if (start > 0 && total !== undefined && start >= total && !live) break;
      const pageKey = `${key}:${start}`;
      this.wantedPages.add(pageKey);
      if (!prefetch) this.requiredPages.add(pageKey);
      const cached = this.pages.get(pageKey);
      if (cached && (!live || Date.now() - cached.at < 32)) {
        this.pages.delete(pageKey);
        this.pages.set(pageKey, cached);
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
              this.descriptors.delete(key);
              if (required) this.ready();
            } else if (required) {
              this.failures.add(pageKey);
              this.ready(error);
            }
            return;
          }
          const previous = this.pages.get(pageKey);
          this.totals.set(key, page.total);
          this.pages.delete(pageKey);
          // Short Q&A pages should not crowd out diffs. The minimum bounds per-page overhead.
          const cost = Math.max(16, page.rows.length);
          this.pages.set(pageKey, { page, at: Date.now(), cost });
          this.cachedRows += cost - (previous?.cost ?? 0);
          while (this.cachedRows > rowCacheSize) {
            const oldest = this.pages.keys().next().value!;
            this.cachedRows -= this.pages.get(oldest)!.cost;
            this.pages.delete(oldest);
          }
          if (required && (!previous || previous.page.size !== page.size)) this.ready();
        };
        this.waiting.push({ key: pageKey, source: descriptor, start, finish });
        this.queueDispatch();
      }).catch((error: Error) => {
        this.descriptors.delete(key);
        this.loading.delete(pageKey);
        if (this.requiredPages.has(pageKey)) {
          this.failures.add(pageKey);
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
