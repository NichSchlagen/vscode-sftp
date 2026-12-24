import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import type { BaseEntry } from './syncState';

/** What is remembered for one local folder and its place on a server. */
export interface StoredState {
  files: Map<string, BaseEntry>;
  /** The whole project was compared with the server once (D11). */
  compared: boolean;
  /** Until then, the files changed here since. */
  changed: Set<string>;
}

/**
 * One file per scope, shared by every window and workspace on this machine (D14). Synchronous, so
 * that a read, a merge and a write follow each other with nothing in between in this window.
 */
export class StateStore {
  /** When each file was written that this window last wrote or read. */
  private readonly seen = new Map<string, number>();
  private watcher: fs.FSWatcher | undefined;

  constructor(private readonly dir: string) {}

  private file(scope: string): string {
    return path.join(this.dir, `${crypto.createHash('sha256').update(scope).digest('hex').slice(0, 32)}.json`);
  }

  /** Undefined if there is none, or none that can be read. */
  load(scope: string): StoredState | undefined {
    try {
      this.seen.set(scope, fs.statSync(this.file(scope)).mtimeMs);
      const raw = JSON.parse(fs.readFileSync(this.file(scope), 'utf8')) as {
        files: Array<[string, number, number, number]>;
        compared: boolean;
        changed: string[];
      };
      return {
        files: new Map(raw.files.map(([rel, l, r, s]) => [rel, { l, r, s }])),
        compared: raw.compared,
        changed: new Set(raw.changed),
      };
    } catch {
      return undefined;
    }
  }

  save(scope: string, state: StoredState): void {
    const file = this.file(scope);
    const temp = `${file}.${process.pid}.tmp`;
    fs.mkdirSync(this.dir, { recursive: true });
    const files = [...state.files].map(([rel, { l, r, s }]) => [rel, l, r, s]);
    fs.writeFileSync(temp, JSON.stringify({ scope, compared: state.compared, changed: [...state.changed], files }));
    fs.renameSync(temp, file);
    this.seen.set(scope, fs.statSync(file).mtimeMs);
  }

  /** Calls back when another window wrote. */
  watch(onChange: () => void): void {
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      this.watcher = fs.watch(this.dir, { persistent: false }, onChange);
      this.watcher.on('error', () => undefined);
    } catch {
      // Without it, the other window's changes are picked up with the next write.
    }
  }

  /** Whether the file is another than the one this window last wrote or read. */
  isForeign(scope: string): boolean {
    const stats = fs.statSync(this.file(scope), { throwIfNoEntry: false });
    return stats !== undefined && stats.mtimeMs !== this.seen.get(scope);
  }

  dispose(): void {
    this.watcher?.close();
  }
}
