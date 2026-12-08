import { basename } from "node:path";
import type { FSWatcher } from "chokidar" with { "resolution-mode": "import" };
import { ignoredDirectories } from "./git";

interface Watch {
  directory: string;
  startup: Promise<void>;
  watcher?: FSWatcher;
  debounce?: NodeJS.Timeout;
  fallback?: NodeJS.Timeout;
}

export class WorktreeWatch {
  private readonly watches = new Map<string, Watch>();

  constructor(private readonly capture: (id: string) => Promise<unknown>) {}

  add(id: string, directory: string): void {
    if (this.closed || this.watches.has(id)) return;
    const entry: Watch = { directory, startup: Promise.resolve() };
    this.watches.set(id, entry);
    entry.startup = this.start(id, entry);
  }

  private schedule(id: string, entry: Watch): void {
    clearTimeout(entry.debounce);
    entry.debounce = setTimeout(() => {
      if (this.watches.get(id) !== entry) return;
      void this.capture(id).catch(error => {
        if (this.watches.get(id) === entry) process.stderr.write(`splayd: checkpoint: ${error.message}\n`);
      });
    }, 650).unref();
  }

  private async start(id: string, entry: Watch): Promise<void> {
    const schedule = () => this.schedule(id, entry);
    const fallback = () => {
      if (this.watches.get(id) !== entry || entry.fallback) return;
      entry.fallback = setInterval(schedule, 4000).unref();
      schedule();
    };
    try {
      const [{ watch }, ignored] = await Promise.all([
        import("chokidar"), ignoredDirectories(entry.directory),
      ]);
      if (this.watches.get(id) !== entry) return;
      const ignoredPaths = new Set(ignored);
      entry.watcher = watch(entry.directory, {
        ignoreInitial: true,
        followSymlinks: false,
        ignored: path => basename(path) === ".git" || ignoredPaths.has(path),
      });
      entry.watcher.on("all", (_event, path) => {
        schedule();
        if (basename(path) === ".gitignore") {
          entry.startup = entry.startup.then(async () => {
            if (this.watches.get(id) !== entry) return;
            await entry.watcher?.close();
            if (this.watches.get(id) === entry) await this.start(id, entry);
          });
        }
      }).on("ready", schedule).on("error", fallback);
    } catch {
      fallback();
    }
  }

  private closed = false;

  async remove(id: string): Promise<void> {
    const entry = this.watches.get(id);
    if (!entry) return;
    this.watches.delete(id);
    clearTimeout(entry.debounce);
    clearInterval(entry.fallback);
    await entry.startup;
    await entry.watcher?.close();
  }

  async close(): Promise<void> {
    this.closed = true;
    await Promise.all([...this.watches.keys()].map(id => this.remove(id)));
  }
}
