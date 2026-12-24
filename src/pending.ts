import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigManager, Profile } from './config';
import { TransferService } from './transfer';
import { LocalFiles, SyncState } from './syncState';
import { log } from './logger';

// Long enough for an ordinary upload on save to finish, so that a save does not flash an arrow.
const DELAY = 1000;

/** The local files of one profile, kept up to date, and which of them are still to be uploaded. */
class Tracker {
  files: LocalFiles = new Map();
  pending = new Set<string>();
  watcher: vscode.Disposable | undefined;
  /** Files to look at again; true: changed by someone, not only by a transfer. */
  readonly queue = new Map<string, boolean>();
  rescan = true;
  timer: NodeJS.Timeout | undefined;
  /** One look at the disk at a time, so that an older one never replaces a newer. */
  work: Promise<void> = Promise.resolve();
  disposed = false;

  constructor(
    readonly profile: Profile,
    readonly scope: string,
  ) {}

  dispose(): void {
    this.disposed = true;
    clearTimeout(this.timer);
    this.watcher?.dispose();
  }
}

/**
 * Marks the files whose local version is not on the server yet, in the explorer and as a count
 * for the status bar. It asks the stored state only, never the server (D11).
 */
export class PendingUploads implements vscode.FileDecorationProvider, vscode.Disposable {
  private trackers: Tracker[] = [];
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;
  private readonly _onDidChangeFileDecorations = new vscode.EventEmitter<undefined>();
  readonly onDidChangeFileDecorations = this._onDidChangeFileDecorations.event;

  constructor(
    private readonly configs: ConfigManager,
    private readonly transfer: TransferService,
    private readonly syncState: SyncState,
  ) {
    syncState.onDidChange = (scope, rel) => {
      for (const tracker of this.trackers) {
        if (tracker.scope === scope) {
          this.look(tracker, rel, false);
        }
      }
    };
  }

  setup(profiles: Profile[]): void {
    this.dispose();
    this.trackers = profiles.map((profile) => {
      const tracker = new Tracker(profile, this.transfer.scope(profile));
      const watcher = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(profile.localRoot, '**'));
      const changed = (uri: vscode.Uri): void => this.changed(tracker, uri.fsPath);
      watcher.onDidCreate(changed);
      watcher.onDidChange(changed);
      watcher.onDidDelete(changed);
      tracker.watcher = watcher;
      this.look(tracker, undefined, false);
      return tracker;
    });
    this.fire();
  }

  /** A save, for files VS Code is told not to watch (files.watcherExclude). */
  saved(fsPath: string): void {
    const profile = this.configs.bestProfileForLocal(fsPath);
    const tracker = this.trackers.find((t) => t.profile === profile);
    if (tracker) {
      this.changed(tracker, fsPath);
    }
  }

  /** Relative paths, sorted. */
  list(profile: Profile): string[] {
    return [...(this.trackers.find((tracker) => tracker.profile === profile)?.pending ?? [])].sort();
  }

  count(profile: Profile): number {
    return this.trackers.find((tracker) => tracker.profile === profile)?.pending.size ?? 0;
  }

  provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
    if (uri.scheme !== 'file') {
      return undefined;
    }
    const profile = this.configs.bestProfileForLocal(uri.fsPath);
    const tracker = this.trackers.find((t) => t.profile === profile);
    if (!profile || !tracker?.pending.has(profile.relFromLocal(uri.fsPath)!)) {
      return undefined;
    }
    // No colour: that one belongs to Git.
    return { badge: '↑', tooltip: vscode.l10n.t('Not uploaded yet ({0})', profile.displayName), propagate: true };
  }

  private changed(tracker: Tracker, fsPath: string): void {
    const rel = tracker.profile.relFromLocal(fsPath);
    if (rel && !tracker.profile.isIgnored(rel)) {
      this.look(tracker, rel, true);
    }
  }

  private look(tracker: Tracker, rel: string | undefined, changed: boolean): void {
    if (rel !== undefined && !rel.endsWith('/')) {
      tracker.queue.set(rel, changed || tracker.queue.get(rel) === true);
    }
    tracker.timer ??= setTimeout(() => {
      tracker.timer = undefined;
      tracker.work = tracker.work
        .then(() => this.update(tracker))
        .catch((err) => log.warn(vscode.l10n.t('Changed files not determined: {0}', tracker.profile.displayName), err));
    }, DELAY);
  }

  private async update(tracker: Tracker): Promise<void> {
    if (tracker.disposed) {
      return;
    }
    const { profile, scope, queue } = tracker;
    const rels = [...queue];
    queue.clear();
    for (const [rel, changed] of rels) {
      const abs = path.join(profile.localRoot, ...rel.split('/'));
      const stats = await fs.promises.stat(abs).catch(() => undefined);
      if (stats?.isFile()) {
        tracker.files.set(rel, { size: stats.size, mtimeMs: stats.mtimeMs });
        if (changed) {
          this.syncState.markChanged(scope, rel);
        }
      } else if (stats?.isDirectory()) {
        // A folder moved here is reported once, without the files in it.
        if (changed && ![...tracker.files.keys()].some((key) => key.startsWith(`${rel}/`))) {
          const { files } = await this.transfer.walkLocal(profile, abs);
          for (const [file, info] of files) {
            tracker.files.set(file, info);
            this.syncState.markChanged(scope, file);
          }
        }
      } else if (!stats) {
        if (!tracker.files.delete(rel)) {
          for (const key of tracker.files.keys()) {
            if (key.startsWith(`${rel}/`)) {
              tracker.files.delete(key);
            }
          }
        }
        this.syncState.unmarkChanged(scope, rel);
      }
    }
    if (tracker.rescan) {
      tracker.files = (await this.transfer.walkLocal(profile, profile.localRoot)).files;
      tracker.rescan = false;
    }
    if (tracker.disposed) {
      return;
    }
    const pending = new Set(this.syncState.pending(scope, tracker.files));
    const same = pending.size === tracker.pending.size && [...pending].every((rel) => tracker.pending.has(rel));
    tracker.pending = pending;
    if (!same) {
      this.fire();
    }
  }

  private fire(): void {
    this._onDidChange.fire();
    this._onDidChangeFileDecorations.fire(undefined);
  }

  dispose(): void {
    for (const tracker of this.trackers) {
      tracker.dispose();
    }
    this.trackers = [];
  }
}
