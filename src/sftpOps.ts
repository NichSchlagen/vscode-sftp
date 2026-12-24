import * as path from 'path';
import * as vscode from 'vscode';
import type { SFTPWrapper } from 'ssh2';
import type { Stats, FileEntry, InputAttributes } from 'ssh2';
import { createLimiter } from './limiter';

const S_IFMT = 0o170000;
const S_IFDIR = 0o040000;
const S_IFREG = 0o100000;
const S_IFLNK = 0o120000;
const MAX_WALK_DEPTH = 64;

export const isDirMode = (mode: number): boolean => (mode & S_IFMT) === S_IFDIR;
export const isFileMode = (mode: number): boolean => (mode & S_IFMT) === S_IFREG;
export const isLinkMode = (mode: number): boolean => (mode & S_IFMT) === S_IFLNK;

export interface RemoteEntry {
  name: string;
  path: string;
  isDir: boolean;
  isSymlink: boolean;
  size: number;
  mtime: number; // Sekunden seit Epoch
  mode: number;
}

export interface RemoteWalk {
  files: Map<string, { size: number; mtime: number }>;
  dirs: Set<string>;
}

export function isNotFound(err: unknown): boolean {
  const anyErr = err as { code?: unknown; message?: unknown } | undefined;
  return anyErr?.code === 2 || /no such file/i.test(String(anyErr?.message ?? ''));
}

export function isPermissionDenied(err: unknown): boolean {
  return (err as { code?: unknown } | undefined)?.code === 3;
}

export function stat(sftp: SFTPWrapper, remotePath: string): Promise<Stats> {
  return new Promise((resolve, reject) => sftp.stat(remotePath, (err, stats) => (err ? reject(err) : resolve(stats))));
}

export function lstat(sftp: SFTPWrapper, remotePath: string): Promise<Stats> {
  return new Promise((resolve, reject) => sftp.lstat(remotePath, (err, stats) => (err ? reject(err) : resolve(stats))));
}

export function readdir(sftp: SFTPWrapper, remotePath: string): Promise<FileEntry[]> {
  return new Promise((resolve, reject) => sftp.readdir(remotePath, (err, list) => (err ? reject(err) : resolve(list))));
}

export function mkdir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => sftp.mkdir(remotePath, (err) => (err ? reject(err) : resolve())));
}

export function rmdir(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => sftp.rmdir(remotePath, (err) => (err ? reject(err) : resolve())));
}

export function unlink(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => sftp.unlink(remotePath, (err) => (err ? reject(err) : resolve())));
}

export function rename(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  return new Promise((resolve, reject) => sftp.rename(from, to, (err) => (err ? reject(err) : resolve())));
}

function supportsPosixRename(sftp: SFTPWrapper): boolean {
  const ext = (sftp as unknown as { _extensions?: Record<string, string> })._extensions;
  return ext?.['posix-rename@openssh.com'] === '1';
}

/**
 * Benennt from → to um und ersetzt dabei ein vorhandenes Ziel. Bevorzugt die
 * OpenSSH-Erweiterung posix-rename (atomar). Fehlt sie, wird das Ziel zuvor
 * entfernt (kurzes Zeitfenster, nicht atomar), da SSH_FXP_RENAME bei vielen
 * Servern fehlschlägt, wenn das Ziel bereits existiert.
 */
export async function replaceRename(sftp: SFTPWrapper, from: string, to: string): Promise<void> {
  if (supportsPosixRename(sftp)) {
    await new Promise<void>((resolve, reject) =>
      sftp.ext_openssh_rename(from, to, (err) => (err ? reject(err) : resolve())),
    );
    return;
  }
  if (await exists(sftp, to)) {
    await unlink(sftp, to);
  }
  await rename(sftp, from, to);
}

export function chmod(sftp: SFTPWrapper, remotePath: string, mode: number): Promise<void> {
  return new Promise((resolve, reject) => sftp.chmod(remotePath, mode, (err) => (err ? reject(err) : resolve())));
}

export function setstat(sftp: SFTPWrapper, remotePath: string, attrs: InputAttributes): Promise<void> {
  return new Promise((resolve, reject) => sftp.setstat(remotePath, attrs, (err) => (err ? reject(err) : resolve())));
}

/**
 * Gives a file that is about to replace another the mode and owner of the one it replaces, so a
 * 0600 file does not turn 0644. False if the mode could not be set; the owner is best effort,
 * as only root may give a file away.
 */
export async function copyAttrs(sftp: SFTPWrapper, from: Stats, to: string): Promise<boolean> {
  try {
    await chmod(sftp, to, from.mode & 0o7777);
  } catch {
    return false;
  }
  await setstat(sftp, to, { uid: from.uid, gid: from.gid }).catch(() => undefined);
  return true;
}

/** Setzt atime/mtime; liefert false statt Fehler (nicht jeder Server erlaubt das). */
export async function setTimes(sftp: SFTPWrapper, remotePath: string, mtimeSeconds: number): Promise<boolean> {
  try {
    await setstat(sftp, remotePath, { atime: mtimeSeconds, mtime: mtimeSeconds });
    return true;
  } catch {
    return false; // best effort
  }
}

export function readFile(sftp: SFTPWrapper, remotePath: string): Promise<Buffer> {
  return new Promise((resolve, reject) => sftp.readFile(remotePath, (err, data) => (err ? reject(err) : resolve(data))));
}

export function writeFile(sftp: SFTPWrapper, remotePath: string, data: Buffer): Promise<void> {
  return new Promise((resolve, reject) => sftp.writeFile(remotePath, data, (err) => (err ? reject(err) : resolve())));
}

export function fastGet(sftp: SFTPWrapper, remotePath: string, localPath: string): Promise<void> {
  return new Promise((resolve, reject) => sftp.fastGet(remotePath, localPath, (err) => (err ? reject(err) : resolve())));
}

export function fastPut(sftp: SFTPWrapper, localPath: string, remotePath: string): Promise<void> {
  return new Promise((resolve, reject) => sftp.fastPut(localPath, remotePath, (err) => (err ? reject(err) : resolve())));
}

export async function exists(sftp: SFTPWrapper, remotePath: string): Promise<Stats | undefined> {
  try {
    return await stat(sftp, remotePath);
  } catch (err) {
    if (isNotFound(err)) {
      return undefined;
    }
    throw err;
  }
}

export async function mkdirs(
  sftp: SFTPWrapper,
  dir: string,
  onCreated?: (createdPath: string) => Promise<void>,
): Promise<void> {
  const norm = path.posix.normalize(dir);
  if (norm === '/' || norm === '.' || norm === '') {
    return;
  }
  const existing = await exists(sftp, norm);
  if (existing) {
    if (!existing.isDirectory()) {
      throw new Error(vscode.l10n.t('{0} already exists but is not a directory.', norm));
    }
    return;
  }
  await mkdirs(sftp, path.posix.dirname(norm), onCreated);
  try {
    await mkdir(sftp, norm);
  } catch (err) {
    // Wettlauf mit parallelem mkdir: nachprüfen, ob es inzwischen existiert
    const check = await exists(sftp, norm).catch(() => undefined);
    if (!check?.isDirectory()) {
      throw err;
    }
    return;
  }
  await onCreated?.(norm);
}

/** Setzt Besitzer/Gruppe; fehlt eine Angabe, wird der aktuelle Wert beibehalten. */
export async function chown(
  sftp: SFTPWrapper,
  remotePath: string,
  own: { uid?: number; gid?: number },
): Promise<void> {
  let { uid, gid } = own;
  if (uid === undefined && gid === undefined) {
    return;
  }
  if (uid === undefined || gid === undefined) {
    // Das SFTP-Protokoll überträgt uid und gid nur gemeinsam
    const current = await stat(sftp, remotePath);
    uid = uid ?? current.uid;
    gid = gid ?? current.gid;
  }
  await setstat(sftp, remotePath, { uid, gid });
}

/** Löscht Datei oder Verzeichnis rekursiv. Symlinks werden entfernt, nicht verfolgt. */
export async function rmrf(sftp: SFTPWrapper, remotePath: string): Promise<void> {
  const stats = await lstat(sftp, remotePath);
  if (stats.isDirectory()) {
    for (const entry of await readdir(sftp, remotePath)) {
      await rmrf(sftp, path.posix.join(remotePath, entry.filename));
    }
    await rmdir(sftp, remotePath);
  } else {
    await unlink(sftp, remotePath);
  }
}

/** Verzeichnisinhalt mit aufgelösten Symlink-Typen. */
export async function listDir(sftp: SFTPWrapper, dir: string): Promise<RemoteEntry[]> {
  // A name is the server's word; one with a separator or ".." would put a download outside the project.
  const entries = (await readdir(sftp, dir)).filter(
    (entry) => entry.filename !== '.' && entry.filename !== '..' && !/[/\\]/.test(entry.filename),
  );
  return Promise.all(
    entries.map(async (entry): Promise<RemoteEntry> => {
      const fullPath = path.posix.join(dir, entry.filename);
      const mode = entry.attrs.mode ?? 0;
      let isDir = isDirMode(mode);
      const isSymlink = isLinkMode(mode);
      let size = entry.attrs.size ?? 0;
      let mtime = entry.attrs.mtime ?? 0;
      if (isSymlink) {
        try {
          const target = await stat(sftp, fullPath);
          isDir = target.isDirectory();
          size = target.size;
          mtime = target.mtime;
        } catch {
          // kaputter Symlink: als Datei anzeigen
        }
      }
      return { name: entry.filename, path: fullPath, isDir, isSymlink, size, mtime, mode: mode & 0o7777 };
    }),
  );
}

export interface WalkOptions {
  /** Maximal gleichzeitig laufende Verzeichnis-Listings (Standard 16). */
  concurrency?: number;
  token?: vscode.CancellationToken;
  /** Wird nach jedem gelisteten Verzeichnis mit der Gesamtzahl aufgerufen. */
  onDir?: (scanned: number) => void;
}

/** Rekursive Dateiliste unterhalb von base (relative Posix-Pfade). */
export async function walk(
  sftp: SFTPWrapper,
  base: string,
  isIgnored: (rel: string, isDir: boolean) => boolean,
  options?: WalkOptions,
): Promise<RemoteWalk> {
  const files = new Map<string, { size: number; mtime: number }>();
  const dirs = new Set<string>();
  const limit = createLimiter(options?.concurrency ?? 16);
  let scanned = 0;

  const visit = async (dir: string, prefix: string, depth: number): Promise<void> => {
    if (depth > MAX_WALK_DEPTH) {
      return; // Schutz vor Symlink-Zyklen
    }
    if (options?.token?.isCancellationRequested) {
      throw new vscode.CancellationError();
    }
    // Nur das Listing selbst belegt einen Slot; auf die Kinder wird außerhalb
    // gewartet, sonst blockieren wartende Eltern alle Slots (Deadlock).
    const entries = await limit(() => listDir(sftp, dir));
    options?.onDir?.(++scanned);
    const children: Array<Promise<void>> = [];
    for (const entry of entries) {
      const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (isIgnored(rel, entry.isDir)) {
        continue;
      }
      if (entry.isDir) {
        dirs.add(rel);
        children.push(visit(entry.path, rel, depth + 1));
      } else {
        files.set(rel, { size: entry.size, mtime: entry.mtime });
      }
    }
    await Promise.all(children);
  };

  await visit(base, '', 0);
  return { files, dirs };
}
