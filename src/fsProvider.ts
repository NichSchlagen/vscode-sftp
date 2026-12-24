import * as path from 'path';
import * as vscode from 'vscode';
import type { SFTPWrapper, Stats } from 'ssh2';
import { ConfigManager, Profile } from './config';
import { tempNameFor } from './ignore';
import { confirmGuarded } from './guard';
import { log } from './logger';
import { Backups } from './backup';
import { ConnectionPool } from './pool';
import { OwnershipService } from './ownership';
import * as ops from './sftpOps';

/**
 * Stellt Remote-Dateien unter sftp://<profil-id>/<pfad> bereit. Damit lassen
 * sich Dateien aus dem Remote-Explorer direkt öffnen, bearbeiten und speichern –
 * und Diffs gegen Remote kommen ohne temporäre Dateien aus.
 */
export class SftpFileSystemProvider implements vscode.FileSystemProvider {
  private readonly _onDidChangeFile = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this._onDidChangeFile.event;

  constructor(
    private readonly configs: ConfigManager,
    private readonly pool: ConnectionPool,
    private readonly ownership: OwnershipService,
    private readonly backups: Backups,
  ) {}

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => undefined);
  }

  private async resolve(uri: vscode.Uri): Promise<{ sftp: SFTPWrapper; remotePath: string; profile: Profile }> {
    const profile = this.configs.getProfile(uri.authority);
    if (!profile) {
      throw vscode.FileSystemError.Unavailable(vscode.l10n.t('Unknown SFTP profile: {0}', uri.authority));
    }
    return { sftp: await this.pool.sftp(profile), remotePath: uri.path || '/', profile };
  }

  /** A protected profile, or one on the wrong branch, asks first (D13). */
  private static async confirm(profile: Profile, action: string): Promise<void> {
    if (!(await confirmGuarded(profile, action))) {
      throw vscode.FileSystemError.Unavailable(vscode.l10n.t('Canceled: {0}', action));
    }
  }

  /** The version about to be lost, kept first (D12). */
  private async keep(sftp: SFTPWrapper, profile: Profile, remotePath: string, reason: 'overwrite' | 'delete'): Promise<void> {
    if (!(await this.backups.keep(sftp, profile, [{ path: remotePath, reason }]))) {
      throw vscode.FileSystemError.Unavailable(vscode.l10n.t('Canceled: {0}', remotePath));
    }
  }

  private static mapError(uri: vscode.Uri, err: unknown): Error {
    if (err instanceof vscode.FileSystemError) {
      return err;
    }
    if (ops.isNotFound(err)) {
      return vscode.FileSystemError.FileNotFound(uri);
    }
    if (ops.isPermissionDenied(err)) {
      return vscode.FileSystemError.NoPermissions(uri);
    }
    return err instanceof Error ? err : new Error(String(err));
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    try {
      const { sftp, remotePath } = await this.resolve(uri);
      const stats = await ops.stat(sftp, remotePath);
      return {
        type: stats.isDirectory() ? vscode.FileType.Directory : vscode.FileType.File,
        ctime: stats.mtime * 1000,
        mtime: stats.mtime * 1000,
        size: stats.size,
      };
    } catch (err) {
      throw SftpFileSystemProvider.mapError(uri, err);
    }
  }

  async readDirectory(uri: vscode.Uri): Promise<Array<[string, vscode.FileType]>> {
    try {
      const { sftp, remotePath } = await this.resolve(uri);
      const entries = await ops.listDir(sftp, remotePath);
      return entries.map((entry) => {
        let type = entry.isDir ? vscode.FileType.Directory : vscode.FileType.File;
        if (entry.isSymlink) {
          type |= vscode.FileType.SymbolicLink;
        }
        return [entry.name, type];
      });
    } catch (err) {
      throw SftpFileSystemProvider.mapError(uri, err);
    }
  }

  async readFile(uri: vscode.Uri): Promise<Uint8Array> {
    try {
      const { sftp, remotePath } = await this.resolve(uri);
      const buffer = await ops.readFile(sftp, remotePath);
      return new Uint8Array(buffer);
    } catch (err) {
      throw SftpFileSystemProvider.mapError(uri, err);
    }
  }

  async writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    try {
      const { sftp, remotePath, profile } = await this.resolve(uri);
      const existing = await ops.exists(sftp, remotePath);
      if (!existing && !options.create) {
        throw vscode.FileSystemError.FileNotFound(uri);
      }
      if (existing && options.create && !options.overwrite) {
        throw vscode.FileSystemError.FileExists(uri);
      }
      await SftpFileSystemProvider.confirm(profile, vscode.l10n.t('Save {0}', remotePath));
      if (existing) {
        await this.keep(sftp, profile, remotePath, 'overwrite');
      }
      await ops.mkdirs(sftp, path.posix.dirname(remotePath), (created) =>
        this.ownership.apply(sftp, profile, created),
      );
      if (profile.config.useTempFile) {
        await this.replace(sftp, profile, remotePath, Buffer.from(content), existing);
      } else {
        await ops.writeFile(sftp, remotePath, Buffer.from(content));
        if (!existing) {
          await this.ownership.apply(sftp, profile, remotePath);
        }
      }
      const written = await ops.exists(sftp, remotePath).catch(() => undefined);
      if (written) {
        this.backups.wrote(profile, remotePath, written);
      }
      this._onDidChangeFile.fire([
        { type: existing ? vscode.FileChangeType.Changed : vscode.FileChangeType.Created, uri },
      ]);
    } catch (err) {
      throw SftpFileSystemProvider.mapError(uri, err);
    }
  }

  /** Like an upload with useTempFile: a save cut off by the network leaves the file as it was. */
  private async replace(sftp: SFTPWrapper, profile: Profile, remotePath: string, data: Buffer, existing?: Stats): Promise<void> {
    const tempPath = path.posix.join(path.posix.dirname(remotePath), tempNameFor(path.posix.basename(remotePath)));
    try {
      await ops.writeFile(sftp, tempPath, data);
      if (!existing) {
        await this.ownership.apply(sftp, profile, tempPath);
      } else if (!(await ops.copyAttrs(sftp, existing, tempPath))) {
        log.warn(vscode.l10n.t('Permissions not kept: {0}', remotePath));
      }
      await ops.replaceRename(sftp, tempPath, remotePath);
    } catch (err) {
      await ops.unlink(sftp, tempPath).catch(() => undefined);
      throw err;
    }
  }

  async delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    try {
      const { sftp, remotePath, profile } = await this.resolve(uri);
      await SftpFileSystemProvider.confirm(profile, vscode.l10n.t('Delete {0}', remotePath));
      const stats = await ops.lstat(sftp, remotePath);
      if (stats.isDirectory() && !options.recursive) {
        await ops.rmdir(sftp, remotePath);
      } else {
        await this.keep(sftp, profile, remotePath, 'delete');
        await ops.rmrf(sftp, remotePath);
      }
      this._onDidChangeFile.fire([{ type: vscode.FileChangeType.Deleted, uri }]);
    } catch (err) {
      throw SftpFileSystemProvider.mapError(uri, err);
    }
  }

  async rename(oldUri: vscode.Uri, newUri: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    try {
      if (oldUri.authority !== newUri.authority) {
        throw vscode.FileSystemError.Unavailable(vscode.l10n.t('Renaming across profiles is not supported.'));
      }
      const { sftp, remotePath, profile } = await this.resolve(oldUri);
      const target = newUri.path;
      await SftpFileSystemProvider.confirm(profile, vscode.l10n.t('Rename {0}', remotePath));
      if (options.overwrite) {
        const existing = await ops.exists(sftp, target);
        if (existing) {
          await this.keep(sftp, profile, target, 'delete');
          await ops.rmrf(sftp, target);
        }
      }
      await ops.rename(sftp, remotePath, target);
      this._onDidChangeFile.fire([
        { type: vscode.FileChangeType.Deleted, uri: oldUri },
        { type: vscode.FileChangeType.Created, uri: newUri },
      ]);
    } catch (err) {
      throw SftpFileSystemProvider.mapError(oldUri, err);
    }
  }

  async createDirectory(uri: vscode.Uri): Promise<void> {
    try {
      const { sftp, remotePath, profile } = await this.resolve(uri);
      await SftpFileSystemProvider.confirm(profile, vscode.l10n.t('Create {0}', remotePath));
      await ops.mkdirs(sftp, remotePath, (created) => this.ownership.apply(sftp, profile, created));
      this._onDidChangeFile.fire([{ type: vscode.FileChangeType.Created, uri }]);
    } catch (err) {
      throw SftpFileSystemProvider.mapError(uri, err);
    }
  }
}
