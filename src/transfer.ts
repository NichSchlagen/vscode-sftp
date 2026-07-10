import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { SFTPWrapper } from 'ssh2';
import { Profile } from './config';
import { ConnectionPool } from './pool';
import { OwnershipService } from './ownership';
import { HookRunner } from './hooks';
import { createLimiter } from './limiter';
import { log, showError } from './logger';
import * as ops from './sftpOps';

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
  // Zuletzt bekannte Remote-mtime (Sekunden) je Datei, für die Konflikterkennung.
  private readonly knownRemoteMtime = new Map<string, number>();

  constructor(
    private readonly pool: ConnectionPool,
    private readonly ownership: OwnershipService,
    private readonly hooks: HookRunner,
  ) {}

  private mtimeKey(profile: Profile, rel: string): string {
    return `${profile.id}|${rel}`;
  }

  /**
   * Zeigt einen Sync-Plan zur Bestätigung: öffnet einen Bericht im Editor und
   * fragt modal nach. Liefert true, wenn ausgeführt werden soll.
   */
  private async presentPlan(
    title: string,
    sections: Array<{ icon: string; label: string; items: string[] }>,
  ): Promise<boolean> {
    const total = sections.reduce((n, s) => n + s.items.length, 0);
    if (total === 0) {
      void vscode.window.showInformationMessage(`${title}: keine Änderungen.`);
      return false;
    }
    const lines = [`# ${title}`, ''];
    for (const section of sections) {
      if (section.items.length === 0) {
        continue;
      }
      lines.push(`## ${section.label} (${section.items.length})`, '');
      for (const item of section.items.slice(0, 1000)) {
        lines.push(`${section.icon} ${item}`);
      }
      if (section.items.length > 1000) {
        lines.push(`… und ${section.items.length - 1000} weitere`);
      }
      lines.push('');
    }
    const doc = await vscode.workspace.openTextDocument({ content: lines.join('\n'), language: 'markdown' });
    await vscode.window.showTextDocument(doc, { preview: true });
    const summary = sections
      .filter((s) => s.items.length > 0)
      .map((s) => `${s.items.length} ${s.label}`)
      .join(', ');
    const hasDeletes = sections.some((s) => s.icon === '🗑' && s.items.length > 0);
    const confirmLabel = hasDeletes ? 'Ausführen (inkl. Löschen)' : 'Ausführen';
    const choice = await vscode.window.showWarningMessage(
      `${title}: ${summary}. Ausführen?`,
      { modal: true },
      confirmLabel,
    );
    return choice === confirmLabel;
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
        log.warn(`Abgebrochen: ${title}`);
        return undefined;
      }
      void showError(`${title} fehlgeschlagen`, err);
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
  private async putFile(sftp: SFTPWrapper, profile: Profile, rel: string): Promise<void> {
    const localPath = this.localAbs(profile, rel);
    const remotePath = this.remoteAbs(profile, rel);
    const dir = path.posix.dirname(remotePath);
    await this.ensureDir(sftp, profile, dir);
    const mtime = Math.floor((await fs.promises.stat(localPath)).mtimeMs / 1000);

    if (!profile.config.useTempFile) {
      await ops.fastPut(sftp, localPath, remotePath);
      await ops.setTimes(sftp, remotePath, mtime);
      await this.ownership.apply(sftp, profile, remotePath);
      this.knownRemoteMtime.set(this.mtimeKey(profile, rel), mtime);
      return;
    }

    // In temporäre Datei im selben Verzeichnis laden, Attribute setzen, dann
    // atomar auf den Zielnamen umbenennen. So sieht ein Leser nie eine halb
    // geschriebene Datei, und ein Abbruch beschädigt das Original nicht.
    const tempPath = path.posix.join(dir, `.${path.posix.basename(remotePath)}.${crypto.randomBytes(6).toString('hex')}.tmp`);
    try {
      await ops.fastPut(sftp, localPath, tempPath);
      await ops.setTimes(sftp, tempPath, mtime);
      await this.ownership.apply(sftp, profile, tempPath);
      await ops.replaceRename(sftp, tempPath, remotePath);
      this.knownRemoteMtime.set(this.mtimeKey(profile, rel), mtime);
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
    await ops.fastGet(sftp, remotePath, localPath);
    const stats = await ops.stat(sftp, remotePath);
    await fs.promises.utimes(localPath, stats.mtime, stats.mtime).catch(() => undefined);
    this.knownRemoteMtime.set(this.mtimeKey(profile, rel), stats.mtime);
  }

  /**
   * Konflikterkennung: liefert die aktuelle Remote-mtime, wenn die Datei seit
   * dem letzten bekannten Abgleich fremdverändert wurde – sonst undefined.
   * Ohne Basiswert (nie herunter-/hochgeladen) wird nicht gewarnt.
   */
  private async detectConflict(sftp: SFTPWrapper, profile: Profile, rel: string): Promise<number | undefined> {
    const baseline = this.knownRemoteMtime.get(this.mtimeKey(profile, rel));
    if (baseline === undefined) {
      return undefined;
    }
    const stats = await ops.exists(sftp, this.remoteAbs(profile, rel));
    if (!stats || stats.isDirectory()) {
      return undefined;
    }
    return stats.mtime > baseline + 1 ? stats.mtime : undefined;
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
        if (rel === undefined || profile.isIgnored(rel)) {
          continue;
        }
        if (entry.isDirectory()) {
          dirs.add(rel);
          await visit(childAbs, depth + 1);
        } else if (entry.isFile()) {
          const stats = await fs.promises.stat(childAbs);
          files.set(rel, { size: stats.size, mtimeMs: stats.mtimeMs });
        } else if (entry.isSymbolicLink()) {
          try {
            const stats = await fs.promises.stat(childAbs);
            if (stats.isDirectory()) {
              dirs.add(rel);
              await visit(childAbs, depth + 1);
            } else if (stats.isFile()) {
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
      void vscode.window.showWarningMessage(`„${localPath}“ liegt außerhalb des SFTP-Kontexts.`);
      return;
    }
    if (profile.isIgnored(rel)) {
      log.info(`Übersprungen (ignore): ${rel}`);
      return;
    }
    await this.run(`Upload ${path.basename(localPath)}`, notify, async () => {
      const sftp = await this.pool.sftp(profile);
      if (profile.config.conflictCheck) {
        const conflictMtime = await this.detectConflict(sftp, profile, rel);
        if (conflictMtime !== undefined) {
          const when = new Date(conflictMtime * 1000).toLocaleString('de-DE');
          const choice = await vscode.window.showWarningMessage(
            `Konflikt: „${rel}“ wurde auf dem Server seit dem letzten Abgleich geändert (${when}). Wie fortfahren?`,
            { modal: true },
            'Überschreiben',
            'Erst herunterladen',
          );
          if (choice === 'Erst herunterladen') {
            await this.getFile(sftp, profile, rel);
            vscode.window.setStatusBarMessage(`$(cloud-download) ${rel} heruntergeladen (Konflikt)`, 5000);
            return;
          }
          if (choice !== 'Überschreiben') {
            log.info(`Upload abgebrochen (Konflikt): ${rel}`);
            return;
          }
        }
      }
      await this.putFile(sftp, profile, rel);
      log.info(`Hochgeladen: ${rel} → ${profile.displayName}`);
      vscode.window.setStatusBarMessage(`$(cloud-upload) ${rel} hochgeladen`, 4000);
      this.hooks.runDebounced(profile, 'afterUpload', {
        remotePath: this.remoteAbs(profile, rel),
        localPath,
      });
    });
  }

  async downloadFile(profile: Profile, localPath: string, notify = true): Promise<void> {
    const rel = profile.relFromLocal(localPath);
    if (rel === undefined || rel === '') {
      void vscode.window.showWarningMessage(`„${localPath}“ liegt außerhalb des SFTP-Kontexts.`);
      return;
    }
    await this.downloadFileRel(profile, rel, notify);
  }

  async downloadFileRel(profile: Profile, rel: string, notify = true): Promise<void> {
    await this.run(`Download ${path.posix.basename(rel) || rel}`, notify, async () => {
      const sftp = await this.pool.sftp(profile);
      const remote = await ops.exists(sftp, this.remoteAbs(profile, rel));
      if (!remote) {
        void vscode.window.showWarningMessage(`Remote-Datei existiert nicht: ${this.remoteAbs(profile, rel)}`);
        return;
      }
      await this.getFile(sftp, profile, rel);
      log.info(`Heruntergeladen: ${rel} ← ${profile.displayName}`);
      vscode.window.setStatusBarMessage(`$(cloud-download) ${rel} heruntergeladen`, 4000);
    });
  }

  async uploadDir(profile: Profile, localDir: string, notify = true): Promise<void> {
    const baseRel = profile.relFromLocal(localDir);
    if (baseRel === undefined) {
      void vscode.window.showWarningMessage(`„${localDir}“ liegt außerhalb des SFTP-Kontexts.`);
      return;
    }
    await this.run(`Upload ${path.basename(localDir) || profile.displayName}`, notify, async (progress, token) => {
      const sftp = await this.pool.sftp(profile);
      await this.hooks.run(profile, 'beforeUpload', { remotePath: this.remoteAbs(profile, baseRel) });
      const { files, dirs } = await this.walkLocal(profile, localDir);
      await this.ensureDir(sftp, profile, this.remoteAbs(profile, baseRel));
      for (const dir of [...dirs].sort()) {
        await this.ensureDir(sftp, profile, this.remoteAbs(profile, dir));
      }
      await this.uploadMany(sftp, profile, [...files.keys()], progress, token);
      log.info(`Ordner hochgeladen: ${baseRel || '/'} (${files.size} Dateien) → ${profile.displayName}`);
      this.hooks.runDebounced(profile, 'afterUpload', { remotePath: this.remoteAbs(profile, baseRel) });
    });
  }

  async downloadDirRel(profile: Profile, baseRel: string, notify = true): Promise<void> {
    await this.run(`Download ${path.posix.basename(baseRel) || profile.displayName}`, notify, async (progress, token) => {
      const sftp = await this.pool.sftp(profile);
      const remoteBase = this.remoteAbs(profile, baseRel);
      const walked = await ops.walk(sftp, remoteBase, (rel) =>
        profile.isIgnored(baseRel ? `${baseRel}/${rel}` : rel),
      );
      await fs.promises.mkdir(this.localAbs(profile, baseRel), { recursive: true });
      for (const dir of [...walked.dirs].sort()) {
        const rel = baseRel ? `${baseRel}/${dir}` : dir;
        await fs.promises.mkdir(this.localAbs(profile, rel), { recursive: true });
      }
      const rels = [...walked.files.keys()].map((rel) => (baseRel ? `${baseRel}/${rel}` : rel));
      await this.downloadMany(sftp, profile, rels, progress, token);
      log.info(`Ordner heruntergeladen: ${baseRel || '/'} (${rels.length} Dateien) ← ${profile.displayName}`);
    });
  }

  async downloadDir(profile: Profile, localDir: string, notify = true): Promise<void> {
    const baseRel = profile.relFromLocal(localDir);
    if (baseRel === undefined) {
      void vscode.window.showWarningMessage(`„${localDir}“ liegt außerhalb des SFTP-Kontexts.`);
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

  /** Lokal ist neuer, wenn mtime > Remote-mtime + 1 s (Toleranz für Sekunden-Auflösung). */
  private static localIsNewer(localMtimeMs: number, remoteMtimeSec: number): boolean {
    return Math.floor(localMtimeMs / 1000) > remoteMtimeSec + 1;
  }

  private static remoteIsNewer(localMtimeMs: number, remoteMtimeSec: number): boolean {
    return remoteMtimeSec > Math.floor(localMtimeMs / 1000) + 1;
  }

  async syncLocalToRemote(profile: Profile, mirror: boolean, preview: boolean): Promise<void> {
    await this.run(`Sync Lokal → Remote (${profile.displayName})`, true, async (progress, token) => {
      const sftp = await this.pool.sftp(profile);
      progress?.report({ message: 'Analysiere Dateibestand …' });
      const local = await this.walkLocal(profile, profile.localRoot);
      await this.ensureDir(sftp, profile, profile.config.remotePath);
      const remote = await ops.walk(sftp, profile.config.remotePath, (rel) => profile.isIgnored(rel));

      const toUpload: string[] = [];
      for (const [rel, info] of local.files) {
        const remoteInfo = remote.files.get(rel);
        if (!remoteInfo || remoteInfo.size !== info.size || TransferService.localIsNewer(info.mtimeMs, remoteInfo.mtime)) {
          toUpload.push(rel);
        }
      }
      const toDeleteFiles = mirror ? [...remote.files.keys()].filter((rel) => !local.files.has(rel)) : [];
      const obsoleteDirs = mirror
        ? [...remote.dirs].filter((d) => !local.dirs.has(d)).sort((a, b) => b.length - a.length)
        : [];

      if (preview || mirror) {
        const ok = await this.presentPlan(`Sync Lokal → Remote (${profile.displayName})`, [
          { icon: '⬆', label: 'hochladen', items: toUpload.sort() },
          { icon: '🗑', label: 'remote löschen', items: [...toDeleteFiles].sort() },
        ]);
        if (!ok) {
          return;
        }
      }

      for (const dir of [...local.dirs].filter((d) => !remote.dirs.has(d)).sort()) {
        await this.ensureDir(sftp, profile, this.remoteAbs(profile, dir));
      }
      await this.uploadMany(sftp, profile, toUpload, progress, token);

      if (mirror) {
        for (const rel of toDeleteFiles) {
          TransferService.checkCancelled(token);
          await ops.unlink(sftp, this.remoteAbs(profile, rel));
        }
        for (const dir of obsoleteDirs) {
          await ops.rmdir(sftp, this.remoteAbs(profile, dir)).catch((err) =>
            log.warn(`Verzeichnis nicht gelöscht: ${dir}`, err),
          );
        }
      }
      const summary = `Sync Lokal → Remote: ${toUpload.length} hochgeladen${mirror ? `, ${toDeleteFiles.length} gelöscht` : ''}`;
      log.info(summary);
      vscode.window.setStatusBarMessage(`$(check) ${summary}`, 6000);
      await this.hooks.run(profile, 'afterSync');
    });
  }

  async syncRemoteToLocal(profile: Profile, mirror: boolean, preview: boolean): Promise<void> {
    await this.run(`Sync Remote → Lokal (${profile.displayName})`, true, async (progress, token) => {
      const sftp = await this.pool.sftp(profile);
      progress?.report({ message: 'Analysiere Dateibestand …' });
      const remote = await ops.walk(sftp, profile.config.remotePath, (rel) => profile.isIgnored(rel));
      const local = await this.walkLocal(profile, profile.localRoot);

      const toDownload: string[] = [];
      for (const [rel, info] of remote.files) {
        const localInfo = local.files.get(rel);
        if (!localInfo || localInfo.size !== info.size || TransferService.remoteIsNewer(localInfo.mtimeMs, info.mtime)) {
          toDownload.push(rel);
        }
      }
      const toDeleteFiles = mirror ? [...local.files.keys()].filter((rel) => !remote.files.has(rel)) : [];
      const obsoleteDirs = mirror
        ? [...local.dirs].filter((d) => !remote.dirs.has(d)).sort((a, b) => b.length - a.length)
        : [];

      if (preview || mirror) {
        const ok = await this.presentPlan(`Sync Remote → Lokal (${profile.displayName})`, [
          { icon: '⬇', label: 'herunterladen', items: toDownload.sort() },
          { icon: '🗑', label: 'lokal löschen', items: [...toDeleteFiles].sort() },
        ]);
        if (!ok) {
          return;
        }
      }

      for (const dir of [...remote.dirs].sort()) {
        await fs.promises.mkdir(this.localAbs(profile, dir), { recursive: true });
      }
      await this.downloadMany(sftp, profile, toDownload, progress, token);

      if (mirror) {
        for (const rel of toDeleteFiles) {
          TransferService.checkCancelled(token);
          await fs.promises.rm(this.localAbs(profile, rel), { force: true });
        }
        for (const dir of obsoleteDirs) {
          await fs.promises.rm(this.localAbs(profile, dir), { recursive: true, force: true }).catch(() => undefined);
        }
      }
      const summary = `Sync Remote → Lokal: ${toDownload.length} heruntergeladen${mirror ? `, ${toDeleteFiles.length} gelöscht` : ''}`;
      log.info(summary);
      vscode.window.setStatusBarMessage(`$(check) ${summary}`, 6000);
    });
  }

  /** Beide Richtungen, neueste Version gewinnt; es wird nichts gelöscht. */
  async syncBoth(profile: Profile, preview: boolean): Promise<void> {
    await this.run(`Sync beide Richtungen (${profile.displayName})`, true, async (progress, token) => {
      const sftp = await this.pool.sftp(profile);
      progress?.report({ message: 'Analysiere Dateibestand …' });
      const local = await this.walkLocal(profile, profile.localRoot);
      await this.ensureDir(sftp, profile, profile.config.remotePath);
      const remote = await ops.walk(sftp, profile.config.remotePath, (rel) => profile.isIgnored(rel));

      const toUpload: string[] = [];
      const toDownload: string[] = [];
      const allRels = new Set([...local.files.keys(), ...remote.files.keys()]);
      for (const rel of allRels) {
        const localInfo = local.files.get(rel);
        const remoteInfo = remote.files.get(rel);
        if (localInfo && !remoteInfo) {
          toUpload.push(rel);
        } else if (!localInfo && remoteInfo) {
          toDownload.push(rel);
        } else if (localInfo && remoteInfo) {
          if (TransferService.localIsNewer(localInfo.mtimeMs, remoteInfo.mtime)) {
            toUpload.push(rel);
          } else if (TransferService.remoteIsNewer(localInfo.mtimeMs, remoteInfo.mtime)) {
            toDownload.push(rel);
          }
        }
      }

      if (preview) {
        const ok = await this.presentPlan(`Sync beide Richtungen (${profile.displayName})`, [
          { icon: '⬆', label: 'hochladen', items: toUpload.sort() },
          { icon: '⬇', label: 'herunterladen', items: toDownload.sort() },
        ]);
        if (!ok) {
          return;
        }
      }

      for (const dir of [...local.dirs].filter((d) => !remote.dirs.has(d)).sort()) {
        await this.ensureDir(sftp, profile, this.remoteAbs(profile, dir));
      }
      for (const dir of [...remote.dirs].filter((d) => !local.dirs.has(d)).sort()) {
        await fs.promises.mkdir(this.localAbs(profile, dir), { recursive: true });
      }
      await this.uploadMany(sftp, profile, toUpload, progress, token);
      await this.downloadMany(sftp, profile, toDownload, progress, token);

      const summary = `Sync beide Richtungen: ${toUpload.length} hochgeladen, ${toDownload.length} heruntergeladen`;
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

  async deleteRemoteForLocal(profile: Profile, localPath: string, notify = true): Promise<void> {
    const rel = profile.relFromLocal(localPath);
    if (rel === undefined || rel === '') {
      return;
    }
    const remotePath = this.remoteAbs(profile, rel);
    await this.run(`Lösche ${rel}`, notify, async () => {
      const sftp = await this.pool.sftp(profile);
      const stats = await ops.exists(sftp, remotePath);
      if (!stats) {
        if (notify) {
          void vscode.window.showInformationMessage(`Remote existiert nicht: ${remotePath}`);
        }
        return;
      }
      await ops.rmrf(sftp, remotePath);
      log.info(`Remote gelöscht: ${remotePath} (${profile.displayName})`);
    });
  }

  /** Beliebige lokale Datei/Ordner in ein Remote-Verzeichnis laden (Drag & Drop, „Hierher hochladen“). */
  async uploadExternal(profile: Profile, localFsPath: string, remoteDir: string): Promise<void> {
    const name = path.basename(localFsPath);
    await this.run(`Upload ${name} → ${remoteDir}`, true, async (progress, token) => {
      const sftp = await this.pool.sftp(profile);
      const stats = await fs.promises.stat(localFsPath);
      if (stats.isFile()) {
        await this.ensureDir(sftp, profile, remoteDir);
        const target = path.posix.join(remoteDir, name);
        await ops.fastPut(sftp, localFsPath, target);
        await this.ownership.apply(sftp, profile, target);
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
            await this.ensureDir(sftp, profile, path.posix.dirname(target));
            await ops.fastPut(sftp, file.abs, target);
            await this.ownership.apply(sftp, profile, target);
            done++;
            progress?.report({ message: `${done}/${files.length} ${file.rel}`, increment: 100 / total });
          }),
        ),
      );
      log.info(`Hochgeladen: ${name} (${files.length} Dateien) → ${remoteDir}`);
    });
  }
}
