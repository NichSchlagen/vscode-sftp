import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { SFTPWrapper } from 'ssh2';
import { Profile } from './config';
import { ConnectionPool } from './pool';
import { OwnershipService } from './ownership';
import { HookRunner } from './hooks';
import { tempNameFor } from './ignore';
import { createLimiter } from './limiter';
import { log, showError } from './logger';
import * as ops from './sftpOps';
import { SyncState, conflictWinner, dirKey, emptyAfter, knownBelow, localIsNewer, planBoth, planDirs, remoteIsNewer, sec } from './syncState';

// What the stored state holds for a folder: only that it was there on both sides.
const DIR_ENTRY = { l: 0, r: 0, s: 0 };

interface PlanSection {
  icon: string;
  label: string;
  items: string[];
  /** false: Einträge sind zunächst abgewählt (z. B. Konflikte). */
  preselect?: boolean;
}

type Where = 'both' | 'local' | 'remote';

interface LocalWalk {
  files: Map<string, { size: number; mtimeMs: number }>;
  dirs: Set<string>;
}

export class TransferService {
  private activeCount = 0;
  private readonly _onDidChangeActivity = new vscode.EventEmitter<number>();
  readonly onDidChangeActivity = this._onDidChangeActivity.event;
  private readonly cancelSources = new Set<vscode.CancellationTokenSource>();
  private readonly pendingUploads = new Map<string, NodeJS.Timeout>();

  constructor(
    private readonly pool: ConnectionPool,
    private readonly ownership: OwnershipService,
    private readonly hooks: HookRunner,
    private readonly syncState: SyncState,
  ) {}

  /** Schlüssel für den Sync-Stand: ändert sich Ziel oder Quelle, beginnt der Stand neu. */
  private scope(profile: Profile): string {
    const cfg = profile.config;
    return `${cfg.username}@${cfg.host}:${cfg.port}${cfg.remotePath}|${profile.localRoot}`;
  }

  private static where(rel: string, local: Map<string, unknown>, remote: Map<string, unknown>): Where {
    return !local.has(rel) ? 'remote' : remote.has(rel) ? 'both' : 'local';
  }

  /**
   * Zeigt einen Sync-Plan als Mehrfachauswahl: Einträge lassen sich abwählen und
   * per Button vergleichen. Liefert je Abschnitt die gewählten Pfade, oder
   * undefined bei Abbruch.
   */
  private async presentPlan(
    profile: Profile,
    title: string,
    sections: PlanSection[],
    where: (rel: string) => Where,
  ): Promise<string[][] | undefined> {
    const total = sections.reduce((n, s) => n + s.items.length, 0);
    if (total === 0) {
      void vscode.window.showInformationMessage(vscode.l10n.t('{0}: no changes.', title));
      return undefined;
    }
    type PlanItem = vscode.QuickPickItem & { rel?: string; section?: number };
    const diffButton = { iconPath: new vscode.ThemeIcon('diff'), tooltip: vscode.l10n.t('Compare with remote') };
    const openButton = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: vscode.l10n.t('Open') };
    const items: PlanItem[] = [];
    sections.forEach((section, index) => {
      if (section.items.length === 0) {
        return;
      }
      items.push({ label: `${section.label} (${section.items.length})`, kind: vscode.QuickPickItemKind.Separator });
      for (const rel of section.items) {
        const both = where(rel) === 'both';
        // A folder is listed by its path with a trailing slash, and has nothing to open.
        const folder = rel.endsWith('/');
        items.push({
          label: `$(${section.icon}) ${path.posix.basename(rel)}${folder ? '/' : ''}`,
          description: path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel),
          rel,
          section: index,
          buttons: folder ? [] : [both ? diffButton : openButton],
        });
      }
    });
    const selectable = items.filter((item) => item.rel !== undefined);

    const qp = vscode.window.createQuickPick<PlanItem>();
    qp.title = title;
    qp.placeholder = vscode.l10n.t('Uncheck files to skip them – Enter runs the selected changes');
    qp.canSelectMany = true;
    qp.matchOnDescription = true;
    qp.ignoreFocusOut = true;
    qp.items = items;
    qp.selectedItems = selectable.filter((item) => sections[item.section!].preselect !== false);
    const updateTitle = (): void => {
      qp.title = vscode.l10n.t('{0} – {1} of {2} selected', title, qp.selectedItems.length, selectable.length);
    };
    updateTitle();

    const picked = await new Promise<readonly PlanItem[] | undefined>((resolve) => {
      qp.onDidChangeSelection(updateTitle);
      qp.onDidTriggerItemButton(({ item }) => {
        const rel = item.rel!;
        const remoteUri = profile.remoteUri(this.remoteAbs(profile, rel));
        const localUri = vscode.Uri.file(this.localAbs(profile, rel));
        const options = { preview: true, preserveFocus: true };
        const side = where(rel);
        if (side === 'both') {
          void vscode.commands.executeCommand(
            'vscode.diff',
            remoteUri,
            localUri,
            vscode.l10n.t('{0}: Remote ↔ Local', path.posix.basename(rel)),
            options,
          );
        } else {
          void vscode.commands.executeCommand('vscode.open', side === 'remote' ? remoteUri : localUri, options);
        }
      });
      qp.onDidAccept(() => {
        resolve(qp.selectedItems);
        qp.hide();
      });
      qp.onDidHide(() => {
        resolve(undefined);
        qp.dispose();
      });
      qp.show();
    });
    if (!picked || picked.length === 0) {
      return undefined;
    }
    const result = sections.map(() => [] as string[]);
    for (const item of picked) {
      result[item.section!].push(item.rel!);
    }
    const deletes = sections.reduce((n, s, i) => n + (s.icon === 'trash' ? result[i].length : 0), 0);
    if (deletes > 0) {
      const confirmLabel = vscode.l10n.t('Run (incl. delete)');
      const choice = await vscode.window.showWarningMessage(
        vscode.l10n.t('{0}: {1} file(s) will be deleted. Run?', title, deletes),
        { modal: true },
        confirmLabel,
      );
      if (choice !== confirmLabel) {
        return undefined;
      }
    }
    return result;
  }

  /** Verzeichnisse, in denen noch abgewählte (also bleibende) Dateien liegen, nicht löschen. */
  private static keepDirsWith(dirs: string[], kept: string[]): string[] {
    return dirs.filter((dir) => !kept.some((rel) => rel.startsWith(dir + '/')));
  }

  cancelAll(): void {
    for (const source of this.cancelSources) {
      source.cancel();
    }
  }

  private setActive(delta: number): void {
    this.activeCount += delta;
    this._onDidChangeActivity.fire(this.activeCount);
  }

  /**
   * Führt eine Übertragung mit Abbruch-Unterstützung aus. Bei notify=true mit
   * Fortschritts-Notification, sonst still (nur Statusleiste/Log).
   */
  private async run<T>(
    title: string,
    notify: boolean,
    task: (
      progress: vscode.Progress<{ message?: string; increment?: number }> | undefined,
      token: vscode.CancellationToken,
    ) => Promise<T>,
  ): Promise<T | undefined> {
    const source = new vscode.CancellationTokenSource();
    this.cancelSources.add(source);
    this.setActive(1);
    try {
      if (notify) {
        return await vscode.window.withProgress(
          { location: vscode.ProgressLocation.Notification, title, cancellable: true },
          (progress, progressToken) => {
            progressToken.onCancellationRequested(() => source.cancel());
            return task(progress, source.token);
          },
        );
      }
      return await task(undefined, source.token);
    } catch (err) {
      if (source.token.isCancellationRequested) {
        log.warn(vscode.l10n.t('Canceled: {0}', title));
        return undefined;
      }
      void showError(vscode.l10n.t('{0} failed', title), err);
      return undefined;
    } finally {
      this.cancelSources.delete(source);
      source.dispose();
      this.setActive(-1);
    }
  }

  private static checkCancelled(token: vscode.CancellationToken): void {
    if (token.isCancellationRequested) {
      throw new vscode.CancellationError();
    }
  }

  private localAbs(profile: Profile, rel: string): string {
    return rel === '' ? profile.localRoot : path.join(profile.localRoot, ...rel.split('/'));
  }

  private remoteAbs(profile: Profile, rel: string): string {
    return path.posix.join(profile.config.remotePath, rel);
  }

  /** Verzeichnis anlegen und auf neu erstellte Ebenen owner/group anwenden. */
  private async ensureDir(sftp: SFTPWrapper, profile: Profile, remoteDir: string): Promise<void> {
    await ops.mkdirs(sftp, remoteDir, (created) => this.ownership.apply(sftp, profile, created));
  }

  /** Einzelne Datei hochladen, Remote-mtime angleichen und owner/group setzen. */
  private putFile(sftp: SFTPWrapper, profile: Profile, rel: string): Promise<void> {
    return this.put(sftp, profile, this.localAbs(profile, rel), this.remoteAbs(profile, rel), rel);
  }

  /** Any local file to any remote path; the sync state is kept only for a project file put at its own place (rel). */
  private async put(sftp: SFTPWrapper, profile: Profile, localPath: string, remotePath: string, rel?: string): Promise<void> {
    const dir = path.posix.dirname(remotePath);
    await this.ensureDir(sftp, profile, dir);
    const localStats = await fs.promises.stat(localPath);
    const mtime = sec(localStats.mtimeMs);
    const remember = async (timesSet: boolean): Promise<void> => {
      if (rel === undefined) {
        return;
      }
      const r = timesSet ? mtime : (await ops.stat(sftp, remotePath)).mtime;
      this.syncState.set(this.scope(profile), rel, { l: mtime, r, s: localStats.size });
    };

    if (!profile.config.useTempFile) {
      await ops.fastPut(sftp, localPath, remotePath);
      const timesSet = await ops.setTimes(sftp, remotePath, mtime);
      await this.ownership.apply(sftp, profile, remotePath);
      await remember(timesSet);
      return;
    }

    // In temporäre Datei im selben Verzeichnis laden, Attribute setzen, dann
    // atomar auf den Zielnamen umbenennen. So sieht ein Leser nie eine halb
    // geschriebene Datei, und ein Abbruch beschädigt das Original nicht.
    const tempPath = path.posix.join(dir, tempNameFor(path.posix.basename(remotePath)));
    try {
      const existing = await ops.exists(sftp, remotePath);
      await ops.fastPut(sftp, localPath, tempPath);
      const timesSet = await ops.setTimes(sftp, tempPath, mtime);
      if (existing && !(await ops.copyAttrs(sftp, existing, tempPath))) {
        log.warn(vscode.l10n.t('Permissions not kept: {0}', remotePath));
      }
      await this.ownership.apply(sftp, profile, tempPath);
      await ops.replaceRename(sftp, tempPath, remotePath);
      await remember(timesSet);
    } catch (err) {
      await ops.unlink(sftp, tempPath).catch(() => undefined);
      throw err;
    }
  }

  /** Einzelne Datei herunterladen und lokale mtime an die Remote-mtime angleichen. */
  private async getFile(sftp: SFTPWrapper, profile: Profile, rel: string): Promise<void> {
    const localPath = this.localAbs(profile, rel);
    const remotePath = this.remoteAbs(profile, rel);
    await fs.promises.mkdir(path.dirname(localPath), { recursive: true });
    // A cut-off download must not stand in for the file: it would look changed and be uploaded.
    const tempPath = path.join(path.dirname(localPath), tempNameFor(path.basename(localPath)));
    try {
      await ops.fastGet(sftp, remotePath, tempPath);
      await fs.promises.rename(tempPath, localPath);
    } catch (err) {
      await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
      throw err;
    }
    const stats = await ops.stat(sftp, remotePath);
    await fs.promises.utimes(localPath, stats.mtime, stats.mtime).catch(() => undefined);
    const localStats = await fs.promises.stat(localPath);
    this.syncState.set(this.scope(profile), rel, { l: sec(localStats.mtimeMs), r: stats.mtime, s: stats.size });
  }

  /**
   * Konflikterkennung: liefert die aktuelle Remote-mtime, wenn die Datei seit
   * dem letzten bekannten Abgleich fremdverändert wurde – sonst undefined.
   * Ohne Basiswert (nie herunter-/hochgeladen) wird nicht gewarnt.
   */
  private async detectConflict(sftp: SFTPWrapper, profile: Profile, rel: string): Promise<number | undefined> {
    const baseline = this.syncState.get(this.scope(profile), rel)?.r;
    if (baseline === undefined) {
      return undefined;
    }
    const stats = await ops.exists(sftp, this.remoteAbs(profile, rel));
    if (!stats || stats.isDirectory()) {
      return undefined;
    }
    return stats.mtime > baseline + 1 ? stats.mtime : undefined;
  }

  /** Optionen für den Remote-Scan: parallel, abbrechbar, mit Fortschrittsanzeige. */
  private walkOptions(
    profile: Profile,
    progress: vscode.Progress<{ message?: string; increment?: number }> | undefined,
    token: vscode.CancellationToken,
  ): ops.WalkOptions {
    return {
      concurrency: Math.max(profile.config.concurrency, 16),
      token,
      onDir: (scanned) =>
        progress?.report({ message: vscode.l10n.t('Analyzing files … {0} folders scanned', scanned) }),
    };
  }

  private async walkLocal(profile: Profile, startAbs: string): Promise<LocalWalk> {
    const files = new Map<string, { size: number; mtimeMs: number }>();
    const dirs = new Set<string>();

    const visit = async (abs: string, depth: number): Promise<void> => {
      if (depth > 64) {
        return;
      }
      const entries = await fs.promises.readdir(abs, { withFileTypes: true });
      for (const entry of entries) {
        const childAbs = path.join(abs, entry.name);
        const rel = profile.relFromLocal(childAbs);
        if (rel === undefined) {
          continue;
        }
        if (entry.isDirectory()) {
          if (profile.shouldPruneDir(rel)) {
            continue;
          }
          dirs.add(rel);
          await visit(childAbs, depth + 1);
        } else if (entry.isFile()) {
          if (profile.isIgnored(rel)) {
            continue;
          }
          const stats = await fs.promises.stat(childAbs);
          files.set(rel, { size: stats.size, mtimeMs: stats.mtimeMs });
        } else if (entry.isSymbolicLink()) {
          try {
            const stats = await fs.promises.stat(childAbs);
            if (stats.isDirectory()) {
              if (profile.shouldPruneDir(rel)) {
                continue;
              }
              dirs.add(rel);
              await visit(childAbs, depth + 1);
            } else if (stats.isFile() && !profile.isIgnored(rel)) {
              files.set(rel, { size: stats.size, mtimeMs: stats.mtimeMs });
            }
          } catch {
            // kaputter Symlink: überspringen
          }
        }
      }
    };

    await visit(startAbs, 0);
    return { files, dirs };
  }

  // ---------- Einzeldateien / Ordner ----------

  async uploadFile(profile: Profile, localPath: string, notify = true): Promise<void> {
    const rel = profile.relFromLocal(localPath);
    if (rel === undefined || rel === '') {
      void vscode.window.showWarningMessage(vscode.l10n.t('"{0}" is outside the SFTP context.', localPath));
      return;
    }
    if (profile.isIgnored(rel)) {
      log.info(vscode.l10n.t('Skipped (ignore): {0}', rel));
      return;
    }
    await this.run(vscode.l10n.t('Upload {0}', path.basename(localPath)), notify, async () => {
      const sftp = await this.pool.sftp(profile);
      if (profile.config.conflictCheck) {
        const conflictMtime = await this.detectConflict(sftp, profile, rel);
        if (conflictMtime !== undefined) {
          const when = new Date(conflictMtime * 1000).toLocaleString();
          const overwriteLabel = vscode.l10n.t('Overwrite');
          const compareLabel = vscode.l10n.t('Compare');
          const choice = await vscode.window.showWarningMessage(
            vscode.l10n.t(
              'Conflict: "{0}" was changed on the server since the last sync ({1}). How to proceed?',
              rel,
              when,
            ),
            { modal: true },
            overwriteLabel,
            compareLabel,
          );
          if (choice === compareLabel) {
            // Neither side is overwritten: the diff shows both, and the next save asks again.
            await vscode.commands.executeCommand('sftp.diff', vscode.Uri.file(localPath));
          }
          if (choice !== overwriteLabel) {
            log.info(vscode.l10n.t('Upload canceled (conflict): {0}', rel));
            return;
          }
        }
      }
      await this.hooks.run(profile, 'beforeUpload', { remotePath: this.remoteAbs(profile, rel), localPath });
      await this.putFile(sftp, profile, rel);
      log.info(vscode.l10n.t('Uploaded: {0} → {1}', rel, profile.displayName));
      vscode.window.setStatusBarMessage(`$(cloud-upload) ${vscode.l10n.t('{0} uploaded', rel)}`, 4000);
      this.hooks.runDebounced(profile, 'afterUpload', {
        remotePath: this.remoteAbs(profile, rel),
        localPath,
      });
    });
  }

  async downloadFile(profile: Profile, localPath: string, notify = true): Promise<void> {
    const rel = profile.relFromLocal(localPath);
    if (rel === undefined || rel === '') {
      void vscode.window.showWarningMessage(vscode.l10n.t('"{0}" is outside the SFTP context.', localPath));
      return;
    }
    await this.downloadFileRel(profile, rel, notify);
  }

  async downloadFileRel(profile: Profile, rel: string, notify = true): Promise<void> {
    await this.run(vscode.l10n.t('Download {0}', path.posix.basename(rel) || rel), notify, async () => {
      const sftp = await this.pool.sftp(profile);
      const remote = await ops.exists(sftp, this.remoteAbs(profile, rel));
      if (!remote) {
        void vscode.window.showWarningMessage(
          vscode.l10n.t('Remote file does not exist: {0}', this.remoteAbs(profile, rel)),
        );
        return;
      }
      await this.getFile(sftp, profile, rel);
      log.info(vscode.l10n.t('Downloaded: {0} ← {1}', rel, profile.displayName));
      vscode.window.setStatusBarMessage(`$(cloud-download) ${vscode.l10n.t('{0} downloaded', rel)}`, 4000);
    });
  }

  async uploadDir(profile: Profile, localDir: string, notify = true): Promise<void> {
    const baseRel = profile.relFromLocal(localDir);
    if (baseRel === undefined) {
      void vscode.window.showWarningMessage(vscode.l10n.t('"{0}" is outside the SFTP context.', localDir));
      return;
    }
    await this.run(
      vscode.l10n.t('Upload {0}', path.basename(localDir) || profile.displayName),
      notify,
      async (progress, token) => {
        const sftp = await this.pool.sftp(profile);
        await this.hooks.run(profile, 'beforeUpload', { remotePath: this.remoteAbs(profile, baseRel) });
        const { files, dirs } = await this.walkLocal(profile, localDir);
        await this.ensureDir(sftp, profile, this.remoteAbs(profile, baseRel));
        for (const dir of [...dirs].sort()) {
          await this.ensureDir(sftp, profile, this.remoteAbs(profile, dir));
        }
        await this.uploadMany(sftp, profile, [...files.keys()], progress, token);
        log.info(
          vscode.l10n.t('Folder uploaded: {0} ({1} files) → {2}', baseRel || '/', files.size, profile.displayName),
        );
        this.hooks.runDebounced(profile, 'afterUpload', { remotePath: this.remoteAbs(profile, baseRel) });
      },
    );
  }

  async downloadDirRel(profile: Profile, baseRel: string, notify = true): Promise<void> {
    await this.run(
      vscode.l10n.t('Download {0}', path.posix.basename(baseRel) || profile.displayName),
      notify,
      async (progress, token) => {
        const sftp = await this.pool.sftp(profile);
        const remoteBase = this.remoteAbs(profile, baseRel);
        const walked = await ops.walk(
          sftp,
          remoteBase,
          (rel, isDir) => {
            const full = baseRel ? `${baseRel}/${rel}` : rel;
            return isDir ? profile.shouldPruneDir(full) : profile.isIgnored(full);
          },
          this.walkOptions(profile, progress, token),
        );
        await fs.promises.mkdir(this.localAbs(profile, baseRel), { recursive: true });
        for (const dir of [...walked.dirs].sort()) {
          const rel = baseRel ? `${baseRel}/${dir}` : dir;
          await fs.promises.mkdir(this.localAbs(profile, rel), { recursive: true });
        }
        const rels = [...walked.files.keys()].map((rel) => (baseRel ? `${baseRel}/${rel}` : rel));
        await this.downloadMany(sftp, profile, rels, progress, token);
        log.info(
          vscode.l10n.t('Folder downloaded: {0} ({1} files) ← {2}', baseRel || '/', rels.length, profile.displayName),
        );
      },
    );
  }

  async downloadDir(profile: Profile, localDir: string, notify = true): Promise<void> {
    const baseRel = profile.relFromLocal(localDir);
    if (baseRel === undefined) {
      void vscode.window.showWarningMessage(vscode.l10n.t('"{0}" is outside the SFTP context.', localDir));
      return;
    }
    await this.downloadDirRel(profile, baseRel, notify);
  }

  private async uploadMany(
    sftp: SFTPWrapper,
    profile: Profile,
    rels: string[],
    progress: vscode.Progress<{ message?: string; increment?: number }> | undefined,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const limit = createLimiter(profile.config.concurrency);
    const total = Math.max(rels.length, 1);
    let done = 0;
    await Promise.all(
      rels.map((rel) =>
        limit(async () => {
          TransferService.checkCancelled(token);
          await this.putFile(sftp, profile, rel);
          done++;
          progress?.report({ message: `${done}/${rels.length} ${rel}`, increment: 100 / total });
        }),
      ),
    );
  }

  private async downloadMany(
    sftp: SFTPWrapper,
    profile: Profile,
    rels: string[],
    progress: vscode.Progress<{ message?: string; increment?: number }> | undefined,
    token: vscode.CancellationToken,
  ): Promise<void> {
    const limit = createLimiter(profile.config.concurrency);
    const total = Math.max(rels.length, 1);
    let done = 0;
    await Promise.all(
      rels.map((rel) =>
        limit(async () => {
          TransferService.checkCancelled(token);
          await this.getFile(sftp, profile, rel);
          done++;
          progress?.report({ message: `${done}/${rels.length} ${rel}`, increment: 100 / total });
        }),
      ),
    );
  }

  // ---------- Synchronisation ----------

  async syncLocalToRemote(profile: Profile, mirror: boolean, preview: boolean): Promise<void> {
    await this.run(vscode.l10n.t('Sync: Local → Remote ({0})', profile.displayName), true, async (progress, token) => {
      const sftp = await this.pool.sftp(profile);
      progress?.report({ message: vscode.l10n.t('Analyzing files …') });
      const [local, remote] = await Promise.all([
        this.walkLocal(profile, profile.localRoot),
        this.ensureDir(sftp, profile, profile.config.remotePath).then(() =>
          ops.walk(
            sftp,
            profile.config.remotePath,
            (rel, isDir) => (isDir ? profile.shouldPruneDir(rel) : profile.isIgnored(rel)),
            this.walkOptions(profile, progress, token),
          ),
        ),
      ]);

      let toUpload: string[] = [];
      for (const [rel, info] of local.files) {
        const remoteInfo = remote.files.get(rel);
        if (!remoteInfo || remoteInfo.size !== info.size || localIsNewer(info.mtimeMs, remoteInfo.mtime)) {
          toUpload.push(rel);
        }
      }
      let toDeleteFiles = mirror ? [...remote.files.keys()].filter((rel) => !local.files.has(rel)) : [];
      let obsoleteDirs = mirror
        ? [...remote.dirs].filter((d) => !local.dirs.has(d)).sort((a, b) => b.length - a.length)
        : [];

      if (preview || mirror) {
        const allDeletes = toDeleteFiles;
        const picked = await this.presentPlan(
          profile,
          vscode.l10n.t('Sync: Local → Remote ({0})', profile.displayName),
          [
            { icon: 'cloud-upload', label: vscode.l10n.t('upload'), items: toUpload.sort() },
            { icon: 'trash', label: vscode.l10n.t('delete remote'), items: [...toDeleteFiles].sort() },
          ],
          (rel) => TransferService.where(rel, local.files, remote.files),
        );
        if (!picked) {
          return;
        }
        [toUpload, toDeleteFiles] = picked;
        const chosen = new Set(toDeleteFiles);
        obsoleteDirs = TransferService.keepDirsWith(obsoleteDirs, allDeletes.filter((r) => !chosen.has(r)));
      }

      if (toUpload.length > 0) {
        await this.hooks.run(profile, 'beforeUpload');
      }
      for (const dir of [...local.dirs].filter((d) => !remote.dirs.has(d)).sort()) {
        await this.ensureDir(sftp, profile, this.remoteAbs(profile, dir));
      }
      await this.uploadMany(sftp, profile, toUpload, progress, token);

      if (mirror) {
        for (const rel of toDeleteFiles) {
          TransferService.checkCancelled(token);
          await ops.unlink(sftp, this.remoteAbs(profile, rel));
          this.syncState.delete(this.scope(profile), rel);
        }
        for (const dir of obsoleteDirs) {
          await ops.rmdir(sftp, this.remoteAbs(profile, dir)).catch((err) =>
            log.warn(vscode.l10n.t('Directory not deleted: {0}', dir), err),
          );
        }
      }
      const summary = mirror
        ? vscode.l10n.t('Sync: Local → Remote: {0} uploaded, {1} deleted', toUpload.length, toDeleteFiles.length)
        : vscode.l10n.t('Sync: Local → Remote: {0} uploaded', toUpload.length);
      log.info(summary);
      vscode.window.setStatusBarMessage(`$(check) ${summary}`, 6000);
      await this.hooks.run(profile, 'afterSync');
    });
  }

  async syncRemoteToLocal(profile: Profile, mirror: boolean, preview: boolean): Promise<void> {
    await this.run(vscode.l10n.t('Sync: Remote → Local ({0})', profile.displayName), true, async (progress, token) => {
      const sftp = await this.pool.sftp(profile);
      progress?.report({ message: vscode.l10n.t('Analyzing files …') });
      const [remote, local] = await Promise.all([
        ops.walk(
          sftp,
          profile.config.remotePath,
          (rel, isDir) => (isDir ? profile.shouldPruneDir(rel) : profile.isIgnored(rel)),
          this.walkOptions(profile, progress, token),
        ),
        this.walkLocal(profile, profile.localRoot),
      ]);

      let toDownload: string[] = [];
      for (const [rel, info] of remote.files) {
        const localInfo = local.files.get(rel);
        if (!localInfo || localInfo.size !== info.size || remoteIsNewer(localInfo.mtimeMs, info.mtime)) {
          toDownload.push(rel);
        }
      }
      let toDeleteFiles = mirror ? [...local.files.keys()].filter((rel) => !remote.files.has(rel)) : [];
      let obsoleteDirs = mirror
        ? [...local.dirs].filter((d) => !remote.dirs.has(d)).sort((a, b) => b.length - a.length)
        : [];

      if (preview || mirror) {
        const allDeletes = toDeleteFiles;
        const picked = await this.presentPlan(
          profile,
          vscode.l10n.t('Sync: Remote → Local ({0})', profile.displayName),
          [
            { icon: 'cloud-download', label: vscode.l10n.t('download'), items: toDownload.sort() },
            { icon: 'trash', label: vscode.l10n.t('delete local'), items: [...toDeleteFiles].sort() },
          ],
          (rel) => TransferService.where(rel, local.files, remote.files),
        );
        if (!picked) {
          return;
        }
        [toDownload, toDeleteFiles] = picked;
        const chosen = new Set(toDeleteFiles);
        obsoleteDirs = TransferService.keepDirsWith(obsoleteDirs, allDeletes.filter((r) => !chosen.has(r)));
      }

      for (const dir of [...remote.dirs].sort()) {
        await fs.promises.mkdir(this.localAbs(profile, dir), { recursive: true });
      }
      await this.downloadMany(sftp, profile, toDownload, progress, token);

      if (mirror) {
        for (const rel of toDeleteFiles) {
          TransferService.checkCancelled(token);
          await fs.promises.rm(this.localAbs(profile, rel), { force: true });
          this.syncState.delete(this.scope(profile), rel);
        }
        for (const dir of obsoleteDirs) {
          await fs.promises.rmdir(this.localAbs(profile, dir)).catch((err) =>
            log.warn(vscode.l10n.t('Directory not deleted: {0}', dir), err),
          );
        }
      }
      const summary = mirror
        ? vscode.l10n.t('Sync: Remote → Local: {0} downloaded, {1} deleted', toDownload.length, toDeleteFiles.length)
        : vscode.l10n.t('Sync: Remote → Local: {0} downloaded', toDownload.length);
      log.info(summary);
      vscode.window.setStatusBarMessage(`$(check) ${summary}`, 6000);
    });
  }

  /**
   * Beide Richtungen mit Drei-Wege-Vergleich gegen den Stand des letzten
   * Abgleichs: Änderungen und Löschungen werden zur anderen Seite übertragen,
   * beidseitige Änderungen als Konflikt gemeldet. Löschungen und Konflikte
   * werden immer zur Bestätigung angezeigt.
   */
  async syncBoth(profile: Profile, preview: boolean): Promise<void> {
    await this.run(vscode.l10n.t('Sync: Both directions ({0})', profile.displayName), true, async (progress, token) => {
      const sftp = await this.pool.sftp(profile);
      progress?.report({ message: vscode.l10n.t('Analyzing files …') });
      const [local, remote] = await Promise.all([
        this.walkLocal(profile, profile.localRoot),
        this.ensureDir(sftp, profile, profile.config.remotePath).then(() =>
          ops.walk(
            sftp,
            profile.config.remotePath,
            (rel, isDir) => (isDir ? profile.shouldPruneDir(rel) : profile.isIgnored(rel)),
            this.walkOptions(profile, progress, token),
          ),
        ),
      ]);

      const scope = this.scope(profile);
      const baseline = this.syncState.entries(scope);
      const plan = planBoth(local.files, remote.files, baseline);
      const dirPlan = planDirs(local.dirs, remote.dirs, baseline);
      for (const rel of plan.inSync) {
        const l = local.files.get(rel)!;
        this.syncState.set(scope, rel, { l: sec(l.mtimeMs), r: remote.files.get(rel)!.mtime, s: l.size });
      }
      for (const rel of plan.gone) {
        this.syncState.delete(scope, rel);
      }
      for (const dir of dirPlan.inSync) {
        this.syncState.set(scope, dirKey(dir), DIR_ENTRY);
      }
      for (const dir of dirPlan.gone) {
        this.syncState.delete(scope, dirKey(dir));
      }

      let { upload: toUpload, download: toDownload, conflicts, deleteRemote, deleteLocal } = plan;
      // Folders go among the deletions of their side, after the files, with a trailing slash.
      deleteRemote = [...deleteRemote.sort(), ...dirPlan.deleteRemote.map(dirKey)];
      deleteLocal = [...deleteLocal.sort(), ...dirPlan.deleteLocal.map(dirKey)];
      if (preview || conflicts.length > 0 || deleteRemote.length > 0 || deleteLocal.length > 0) {
        const picked = await this.presentPlan(
          profile,
          vscode.l10n.t('Sync: Both directions ({0})', profile.displayName),
          [
            { icon: 'cloud-upload', label: vscode.l10n.t('upload'), items: toUpload.sort() },
            { icon: 'cloud-download', label: vscode.l10n.t('download'), items: toDownload.sort() },
            {
              icon: 'warning',
              label: vscode.l10n.t('conflict – check to keep the newer or remaining version'),
              items: conflicts.sort(),
              preselect: false,
            },
            { icon: 'trash', label: vscode.l10n.t('delete remote (deleted locally)'), items: deleteRemote },
            { icon: 'trash', label: vscode.l10n.t('delete local (deleted on server)'), items: deleteLocal },
          ],
          (rel) => TransferService.where(rel, local.files, remote.files),
        );
        if (!picked) {
          return;
        }
        let chosenConflicts: string[];
        [toUpload, toDownload, chosenConflicts, deleteRemote, deleteLocal] = picked;
        for (const rel of chosenConflicts) {
          (conflictWinner(rel, local.files, remote.files) === 'upload' ? toUpload : toDownload).push(rel);
        }
        const chosen = new Set(chosenConflicts);
        for (const rel of conflicts.filter((r) => !chosen.has(r))) {
          log.warn(vscode.l10n.t('Conflict skipped: {0}', rel));
        }
      }

      const isDir = (rel: string): boolean => rel.endsWith('/');
      const chosenRemote = new Set(deleteRemote);
      const chosenLocal = new Set(deleteLocal);
      // A folder is deleted only if nothing stays in it on that side: no file or
      // folder that was unchecked, kept for a conflict, or new there.
      const deleteRemoteDirs = emptyAfter(
        deleteRemote.filter(isDir).map((d) => d.slice(0, -1)),
        [...remote.files.keys(), ...[...remote.dirs].map(dirKey)],
        chosenRemote,
      );
      const deleteLocalDirs = emptyAfter(
        deleteLocal.filter(isDir).map((d) => d.slice(0, -1)),
        [...local.files.keys(), ...[...local.dirs].map(dirKey)],
        chosenLocal,
      );
      deleteRemote = deleteRemote.filter((r) => !isDir(r));
      deleteLocal = deleteLocal.filter((r) => !isDir(r));

      if (toUpload.length > 0) {
        await this.hooks.run(profile, 'beforeUpload');
      }
      for (const dir of dirPlan.createRemote) {
        await this.ensureDir(sftp, profile, this.remoteAbs(profile, dir));
        this.syncState.set(scope, dirKey(dir), DIR_ENTRY);
      }
      for (const dir of dirPlan.createLocal) {
        await fs.promises.mkdir(this.localAbs(profile, dir), { recursive: true });
        this.syncState.set(scope, dirKey(dir), DIR_ENTRY);
      }
      await this.uploadMany(sftp, profile, toUpload, progress, token);
      await this.downloadMany(sftp, profile, toDownload, progress, token);
      for (const rel of deleteRemote) {
        TransferService.checkCancelled(token);
        await ops.unlink(sftp, this.remoteAbs(profile, rel));
        this.syncState.delete(scope, rel);
      }
      for (const rel of deleteLocal) {
        TransferService.checkCancelled(token);
        await fs.promises.rm(this.localAbs(profile, rel), { force: true });
        this.syncState.delete(scope, rel);
      }
      // rmdir, not a recursive delete: a folder still holding ignored files stays,
      // with a warning, rather than losing files the sync never looked at.
      let deletedDirs = 0;
      for (const dir of deleteRemoteDirs) {
        TransferService.checkCancelled(token);
        try {
          await ops.rmdir(sftp, this.remoteAbs(profile, dir));
          this.syncState.deleteTree(scope, dir);
          deletedDirs++;
        } catch (err) {
          log.warn(vscode.l10n.t('Directory not deleted: {0}', dir), err);
        }
      }
      for (const dir of deleteLocalDirs) {
        TransferService.checkCancelled(token);
        try {
          await fs.promises.rmdir(this.localAbs(profile, dir));
          this.syncState.deleteTree(scope, dir);
          deletedDirs++;
        } catch (err) {
          log.warn(vscode.l10n.t('Directory not deleted: {0}', dir), err);
        }
      }

      const summary = vscode.l10n.t(
        'Sync: Both directions: {0} uploaded, {1} downloaded, {2} deleted',
        toUpload.length,
        toDownload.length,
        deleteRemote.length + deleteLocal.length + deletedDirs,
      );
      log.info(summary);
      vscode.window.setStatusBarMessage(`$(check) ${summary}`, 6000);
      await this.hooks.run(profile, 'afterSync');
    });
  }

  // ---------- Automatik (Save/Watcher) ----------

  /** Entprellter, stiller Upload – für Upload-on-Save und den Datei-Watcher. */
  debouncedUpload(profile: Profile, localPath: string): void {
    const key = `${profile.id}|${localPath}`;
    const existing = this.pendingUploads.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    this.pendingUploads.set(
      key,
      setTimeout(() => {
        this.pendingUploads.delete(key);
        void this.uploadFile(profile, localPath, false);
      }, 250),
    );
  }

  async deleteRemoteForLocal(profile: Profile, localPath: string): Promise<void> {
    const rel = profile.relFromLocal(localPath);
    if (rel === undefined || rel === '') {
      return;
    }
    const remotePath = this.remoteAbs(profile, rel);
    await this.run(vscode.l10n.t('Deleting {0}', rel), true, async () => {
      const sftp = await this.pool.sftp(profile);
      const stats = await ops.exists(sftp, remotePath);
      if (!stats) {
        void vscode.window.showInformationMessage(vscode.l10n.t('Remote does not exist: {0}', remotePath));
        return;
      }
      await ops.rmrf(sftp, remotePath);
      this.syncState.deleteTree(this.scope(profile), rel);
      log.info(vscode.l10n.t('Remote deleted: {0} ({1})', remotePath, profile.displayName));
    });
  }

  /**
   * The watcher's autoDelete, with no one asked. Of a folder only the files the sync state
   * knows go, never one only the server has or the ignore list skips; folders go once empty.
   */
  async autoDeleteRemote(profile: Profile, localPath: string): Promise<void> {
    const rel = profile.relFromLocal(localPath);
    if (rel === undefined || rel === '') {
      return;
    }
    const scope = this.scope(profile);
    const remotePath = this.remoteAbs(profile, rel);
    await this.run(vscode.l10n.t('Deleting {0}', rel), false, async () => {
      const sftp = await this.pool.sftp(profile);
      const stats = await ops.lstat(sftp, remotePath).catch((err) => {
        if (ops.isNotFound(err)) return undefined;
        throw err;
      });
      if (!stats) {
        return;
      }
      if (!stats.isDirectory()) {
        await ops.unlink(sftp, remotePath);
      } else {
        const { files, dirs } = knownBelow(this.syncState.entries(scope), rel);
        for (const file of files) {
          await ops.unlink(sftp, this.remoteAbs(profile, file)).catch((err) => {
            if (!ops.isNotFound(err)) throw err;
          });
        }
        for (const dir of dirs) {
          await ops.rmdir(sftp, this.remoteAbs(profile, dir)).catch((err) =>
            log.warn(vscode.l10n.t('Directory not deleted: {0}', dir), err),
          );
        }
      }
      this.syncState.deleteTree(scope, rel);
      log.info(vscode.l10n.t('Remote deleted: {0} ({1})', remotePath, profile.displayName));
    });
  }

  /** Beliebige lokale Datei/Ordner in ein Remote-Verzeichnis laden (Drag & Drop, „Hierher hochladen“). */
  async uploadExternal(profile: Profile, localFsPath: string, remoteDir: string): Promise<void> {
    const name = path.basename(localFsPath);
    await this.run(vscode.l10n.t('Upload {0} → {1}', name, remoteDir), true, async (progress, token) => {
      const sftp = await this.pool.sftp(profile);
      await this.hooks.run(profile, 'beforeUpload', { remotePath: remoteDir, localPath: localFsPath });
      const stats = await fs.promises.stat(localFsPath);
      // A file of the project put at its own place is an ordinary upload, so the next sync knows it.
      const ownRel = (abs: string, target: string): string | undefined =>
        profile.localToRemote(abs) === target ? profile.relFromLocal(abs) : undefined;
      if (stats.isFile()) {
        const target = path.posix.join(remoteDir, name);
        await this.put(sftp, profile, localFsPath, target, ownRel(localFsPath, target));
        return;
      }
      // Ordner rekursiv einsammeln
      const files: Array<{ abs: string; rel: string }> = [];
      const visit = async (abs: string, relPrefix: string): Promise<void> => {
        for (const entry of await fs.promises.readdir(abs, { withFileTypes: true })) {
          const childAbs = path.join(abs, entry.name);
          const childRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
          if (entry.isDirectory()) {
            await visit(childAbs, childRel);
          } else if (entry.isFile()) {
            files.push({ abs: childAbs, rel: childRel });
          }
        }
      };
      await visit(localFsPath, '');
      const limit = createLimiter(profile.config.concurrency);
      const total = Math.max(files.length, 1);
      let done = 0;
      await Promise.all(
        files.map((file) =>
          limit(async () => {
            TransferService.checkCancelled(token);
            const target = path.posix.join(remoteDir, name, file.rel);
            await this.put(sftp, profile, file.abs, target, ownRel(file.abs, target));
            done++;
            progress?.report({ message: `${done}/${files.length} ${file.rel}`, increment: 100 / total });
          }),
        ),
      );
      log.info(vscode.l10n.t('Uploaded: {0} ({1} files) → {2}', name, files.length, remoteDir));
    });
  }
}
