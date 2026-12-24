import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { SFTPWrapper } from 'ssh2';
import type { Profile } from './config';
import { createLimiter } from './limiter';
import { log } from './logger';
import * as ops from './sftpOps';
import { isSame } from './syncState';

const MB = 1024 * 1024;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const KEEP_FOR = 30 * DAY;
const KEEP_BYTES = 500 * MB;
/** From here on the user decides whether to wait for the backup. */
const ASK_FROM = 100 * MB;

/** One version of a server file from before it was overwritten or deleted. */
export interface Backup {
  id: string;
  /** user@host:port, so that every profile of the same server finds it. */
  server: string;
  path: string;
  time: number;
  reason: 'overwrite' | 'delete';
  size: number;
  mode: number;
}

export interface Endangered {
  path: string;
  /** A deleted folder stands for every file in it. */
  reason: 'overwrite' | 'delete';
  /** The file that goes up: if the server already has the same one, nothing is lost. */
  local?: { size: number; mtimeMs: number };
  /** Keep it even if this window uploaded it and kept a version within the hour. */
  always?: boolean;
}

/** The oldest go first: all that are too old, then as many as it takes to fit. */
export function expired(backups: Backup[], now: number, maxBytes = KEEP_BYTES): Backup[] {
  let total = backups.reduce((sum, backup) => sum + backup.size, 0);
  return [...backups]
    .sort((a, b) => a.time - b.time)
    .filter((backup) => {
      const drop = now - backup.time > KEEP_FOR || total > maxBytes;
      if (drop) {
        total -= backup.size;
      }
      return drop;
    });
}

/**
 * Keeps the server's version of a file on this machine before it is overwritten or deleted (D12).
 * Each one is a folder of its own, <id>/meta.json and <id>/data/<name>, so that several windows
 * can write at once. meta.json is written last: without it the backup is not complete.
 */
export class Backups {
  /** What this window knows of, for cleaning up without reading everything again. */
  private known: Promise<Map<string, Backup>> | undefined;
  /** Being put back right now: not to be cleaned up meanwhile. */
  inUse: string | undefined;
  /** The versions this window uploaded itself, by server and path. */
  private readonly own = new Map<string, { size: number; mtime: number }>();

  constructor(private readonly root: string) {}

  private static server(profile: Profile): string {
    const { username, host, port } = profile.config;
    return `${username}@${host}:${port}`;
  }

  private static key(server: string, remotePath: string): string {
    return `${server}|${remotePath}`;
  }

  /** Remembers a version as our own, once it is on the server. */
  wrote(profile: Profile, remotePath: string, stats: { size: number; mtime: number }): void {
    this.own.set(Backups.key(Backups.server(profile), remotePath), { size: stats.size, mtime: stats.mtime });
  }

  file(backup: Backup): string {
    // A name the server allows may not exist here: Windows forbids some characters.
    const name = path.posix.basename(backup.path).replace(/[<>:"/\\|?*\x00-\x1f]|[. ]$/g, '_');
    return path.join(this.root, backup.id, 'data', name);
  }

  private async read(): Promise<Map<string, Backup>> {
    const ids = await fs.promises.readdir(this.root).catch(() => [] as string[]);
    const limit = createLimiter(16);
    const read = await Promise.all(
      ids.map((id) =>
        limit(async () => {
          const dir = path.join(this.root, id);
          try {
            return { ...(JSON.parse(await fs.promises.readFile(path.join(dir, 'meta.json'), 'utf8')) as Backup), id };
          } catch {
            // Still being written by another window, or broken off: gone after a day.
            const stats = await fs.promises.stat(dir).catch(() => undefined);
            if (stats && Date.now() - stats.mtimeMs > DAY) {
              await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
            }
            return undefined;
          }
        }),
      ),
    );
    return new Map(read.flatMap((backup) => (backup ? [[backup.id, backup] as const] : [])));
  }

  /** The versions kept from this profile's server, newest first. */
  async list(profile: Profile): Promise<Backup[]> {
    this.known = this.read();
    const server = Backups.server(profile);
    return [...(await this.known).values()].filter((backup) => backup.server === server).sort((a, b) => b.time - a.time);
  }

  async prune(): Promise<void> {
    try {
      const known = await (this.known ??= this.read());
      for (const { id } of expired([...known.values()], Date.now())) {
        if (id !== this.inUse) {
          known.delete(id);
          await fs.promises.rm(path.join(this.root, id), { recursive: true, force: true });
        }
      }
    } catch (err) {
      log.warn(vscode.l10n.t('Old backups not removed'), err);
    }
  }

  /**
   * Call before anything on the server is overwritten or deleted. False: the user would rather
   * stop. Throws if a version could not be kept; then nothing may be changed either.
   */
  async keep(
    sftp: SFTPWrapper,
    profile: Profile,
    items: Endangered[],
    token?: vscode.CancellationToken,
  ): Promise<boolean> {
    if (!profile.config.backup || items.length === 0) {
      return true;
    }
    try {
      const todo = await this.atRisk(sftp, profile, items, token);
      const bytes = todo.reduce((sum, backup) => sum + backup.size, 0);
      if (bytes >= ASK_FROM) {
        const backUp = vscode.l10n.t('Back up first');
        const without = vscode.l10n.t('Continue without backup');
        const choice = await vscode.window.showWarningMessage(
          vscode.l10n.t(
            '{0} MB on {1} are about to be overwritten or deleted. Download them as a backup first?',
            Math.round(bytes / MB),
            profile.config.host,
          ),
          { modal: true },
          // More than fits would be cleaned up again at once.
          ...(bytes <= KEEP_BYTES ? [backUp] : []),
          without,
        );
        if (choice !== backUp) {
          return choice === without;
        }
      }
      const limit = createLimiter(profile.config.concurrency);
      await Promise.all(
        todo.map((backup) =>
          limit(async () => {
            if (token?.isCancellationRequested) {
              throw new vscode.CancellationError();
            }
            const file = this.file(backup);
            await fs.promises.mkdir(this.root, { recursive: true, mode: 0o700 });
            await fs.promises.mkdir(path.dirname(file), { recursive: true });
            await ops.fastGet(sftp, backup.path, file);
            await fs.promises.writeFile(path.join(this.root, backup.id, 'meta.json'), JSON.stringify(backup));
            (await (this.known ??= this.read())).set(backup.id, backup);
          }),
        ),
      );
      if (todo.length > 0) {
        log.info(vscode.l10n.t('Backed up: {0} file(s) from {1}', todo.length, profile.displayName));
        await this.prune();
      }
      return true;
    } catch (err) {
      if (err instanceof vscode.CancellationError) {
        throw err;
      }
      throw new Error(
        vscode.l10n.t(
          'The backup failed, so nothing was changed on the server ({0}). "backup": false in sftp.json turns backups off.',
          err instanceof Error ? err.message : String(err),
        ),
      );
    }
  }

  private async atRisk(
    sftp: SFTPWrapper,
    profile: Profile,
    items: Endangered[],
    token?: vscode.CancellationToken,
  ): Promise<Backup[]> {
    const server = Backups.server(profile);
    const known = await (this.known ??= this.read());
    const recent = new Set(
      [...known.values()].flatMap((b) => (Date.now() - b.time < HOUR ? [Backups.key(b.server, b.path)] : [])),
    );
    const found: Backup[] = [];
    const add = (remotePath: string, reason: Backup['reason'], stats: { size: number; mode: number }): void => {
      const id = `${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
      found.push({ id, server, path: remotePath, time: Date.now(), reason, size: stats.size, mode: stats.mode & 0o7777 });
    };
    const limit = createLimiter(Math.max(profile.config.concurrency, 16));
    const folder = async (dir: string): Promise<void> => {
      if (token?.isCancellationRequested) {
        throw new vscode.CancellationError();
      }
      const inside: Array<Promise<void>> = [];
      for (const { filename, attrs } of await limit(() => ops.readdir(sftp, dir))) {
        const child = path.posix.join(dir, filename);
        if (ops.isDirMode(attrs.mode)) {
          inside.push(folder(child));
        } else if (ops.isFileMode(attrs.mode)) {
          add(child, 'delete', attrs);
        }
      }
      await Promise.all(inside);
    };
    await Promise.all(
      items.map(async ({ path: remotePath, reason, local, always }) => {
        // Deleting a link leaves what it points to; writing through one does not.
        const look = reason === 'delete' ? ops.lstat : ops.stat;
        const stats = await limit(() =>
          look(sftp, remotePath).catch((err) => {
            if (ops.isNotFound(err)) return undefined;
            throw err;
          }),
        );
        if (stats?.isDirectory()) {
          return reason === 'delete' ? folder(remotePath) : undefined;
        }
        if (!stats || !ops.isFileMode(stats.mode) || (local && isSame(local, stats))) {
          return;
        }
        const key = Backups.key(server, remotePath);
        const own = this.own.get(key);
        const mine = own !== undefined && isSame({ size: own.size, mtimeMs: own.mtime * 1000 }, stats);
        if (reason === 'delete' || always || !mine || !recent.has(key)) {
          add(remotePath, reason, stats);
        }
      }),
    );
    return found;
  }
}
