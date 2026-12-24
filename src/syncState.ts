import type { Memento } from 'vscode';

/** Stand einer Datei nach dem letzten Abgleich: lokale/Remote-mtime (Sekunden) und Größe. */
export interface BaseEntry {
  l: number;
  r: number;
  s: number;
}

export type LocalFiles = Map<string, { size: number; mtimeMs: number }>;
export type RemoteFiles = Map<string, { size: number; mtime: number }>;

export const sec = (ms: number): number => Math.floor(ms / 1000);

/** SFTP kennt nur Sekunden, daher 1 s Toleranz bei allen mtime-Vergleichen. */
const differs = (a: number, b: number): boolean => Math.abs(a - b) > 1;

export function localIsNewer(localMtimeMs: number, remoteMtimeSec: number): boolean {
  return sec(localMtimeMs) > remoteMtimeSec + 1;
}

export function remoteIsNewer(localMtimeMs: number, remoteMtimeSec: number): boolean {
  return remoteMtimeSec > sec(localMtimeMs) + 1;
}

/** Size and time agree: the same file, as far as a listing can tell. */
export function isSame(l: { size: number; mtimeMs: number }, r: { size: number; mtime: number }): boolean {
  return l.size === r.size && !differs(sec(l.mtimeMs), r.mtime);
}

/**
 * Whether copying rel to one side would overwrite a change made there that the other side has
 * never had (D10). Never synced, the newer file may overwrite the older one, as in planBoth.
 */
export function overwritesChange(
  rel: string,
  to: 'local' | 'remote',
  local: LocalFiles,
  remote: RemoteFiles,
  base: Map<string, BaseEntry>,
): boolean {
  const l = local.get(rel);
  const r = remote.get(rel);
  if (!l || !r || isSame(l, r)) return false;
  const b = base.get(rel);
  if (to === 'remote') {
    return b ? r.size !== b.s || differs(r.mtime, b.r) : !localIsNewer(l.mtimeMs, r.mtime);
  }
  return b ? l.size !== b.s || differs(sec(l.mtimeMs), b.l) : !remoteIsNewer(l.mtimeMs, r.mtime);
}

/**
 * Whether the local version of a file is still to be uploaded, as far as this side can tell (D11).
 * A file with no stored state may well be on the server: it counts only if `newHere` says it does.
 */
export function needsUpload(l: { size: number; mtimeMs: number }, b: BaseEntry | undefined, newHere: boolean): boolean {
  return b ? l.size !== b.s || differs(sec(l.mtimeMs), b.l) : newHere;
}

export interface BothPlan {
  upload: string[];
  download: string[];
  /** Remote seit dem letzten Abgleich gelöscht, lokal unverändert. */
  deleteLocal: string[];
  /** Lokal seit dem letzten Abgleich gelöscht, remote unverändert. */
  deleteRemote: string[];
  /** Beide Seiten geändert (oder geändert gegen gelöscht). */
  conflicts: string[];
  /** Auf beiden Seiten gleich – Basis wird aufgefrischt. */
  inSync: string[];
  /** Basiseinträge ohne Datei auf einer der Seiten. */
  gone: string[];
}

/**
 * Drei-Wege-Vergleich gegen den Stand des letzten Abgleichs. Ohne Basis
 * (Datei nie abgeglichen) gilt wie bisher: neueste gewinnt, nichts wird gelöscht.
 */
export function planBoth(local: LocalFiles, remote: RemoteFiles, base: Map<string, BaseEntry>): BothPlan {
  const plan: BothPlan = { upload: [], download: [], deleteLocal: [], deleteRemote: [], conflicts: [], inSync: [], gone: [] };
  for (const rel of new Set([...local.keys(), ...remote.keys(), ...base.keys()])) {
    if (isDirKey(rel)) continue;
    const l = local.get(rel);
    const r = remote.get(rel);
    const b = base.get(rel);
    const localChanged = l && b ? l.size !== b.s || differs(sec(l.mtimeMs), b.l) : true;
    const remoteChanged = r && b ? r.size !== b.s || differs(r.mtime, b.r) : true;
    if (l && r) {
      const same = isSame(l, r);
      if (b && localChanged && !remoteChanged) {
        plan.upload.push(rel);
      } else if (b && remoteChanged && !localChanged) {
        plan.download.push(rel);
      } else if (same || (b && !localChanged && !remoteChanged)) {
        plan.inSync.push(rel);
      } else if (!b && localIsNewer(l.mtimeMs, r.mtime)) {
        plan.upload.push(rel);
      } else if (!b && remoteIsNewer(l.mtimeMs, r.mtime)) {
        plan.download.push(rel);
      } else {
        plan.conflicts.push(rel);
      }
    } else if (l) {
      (b ? (localChanged ? plan.conflicts : plan.deleteLocal) : plan.upload).push(rel);
    } else if (r) {
      (b ? (remoteChanged ? plan.conflicts : plan.deleteRemote) : plan.download).push(rel);
    } else {
      plan.gone.push(rel);
    }
  }
  return plan;
}

/**
 * A folder is remembered in the same map as the files, under its path with a
 * trailing slash, so deleteTree() drops it together with what was below it.
 */
export const dirKey = (dir: string): string => `${dir}/`;
const isDirKey = (key: string): boolean => key.endsWith('/');
const deepestFirst = (a: string, b: string): number => b.split('/').length - a.split('/').length || a.localeCompare(b);

export interface DirPlan {
  /** Only here and never synced: new, so the other side gets it. */
  createRemote: string[];
  createLocal: string[];
  /** Only on the other side, but synced before: deleted here, so delete it there. */
  deleteRemote: string[];
  deleteLocal: string[];
  inSync: string[];
  /** Remembered, but on neither side any more. */
  gone: string[];
}

/** The three-way comparison of planBoth, for folders. Deletions come deepest first. */
export function planDirs(local: Set<string>, remote: Set<string>, base: Map<string, BaseEntry>): DirPlan {
  const plan: DirPlan = { createRemote: [], createLocal: [], deleteRemote: [], deleteLocal: [], inSync: [], gone: [] };
  const baseDirs = [...base.keys()].filter(isDirKey).map((key) => key.slice(0, -1));
  for (const dir of new Set([...local, ...remote, ...baseDirs])) {
    const synced = base.has(dirKey(dir));
    if (local.has(dir) && remote.has(dir)) {
      plan.inSync.push(dir);
    } else if (local.has(dir)) {
      (synced ? plan.deleteLocal : plan.createRemote).push(dir);
    } else if (remote.has(dir)) {
      (synced ? plan.deleteRemote : plan.createLocal).push(dir);
    } else {
      plan.gone.push(dir);
    }
  }
  plan.deleteRemote.sort(deepestFirst);
  plan.deleteLocal.sort(deepestFirst);
  plan.createRemote.sort();
  plan.createLocal.sort();
  return plan;
}

/**
 * Of the folders chosen for deletion, those nothing stays in: `present` is every
 * file and dirKey() on that side, `chosen` the deletions picked there. Deepest
 * first, whatever order the picks came back in, so rmdir empties a parent last.
 */
export function emptyAfter(dirs: string[], present: string[], chosen: Set<string>): string[] {
  const kept = present.filter((rel) => !chosen.has(rel));
  return dirs.filter((dir) => !kept.some((rel) => rel.startsWith(dirKey(dir)))).sort(deepestFirst);
}

/**
 * What the stored state knows below a folder: its files, and the folder with every folder
 * between, deepest first. A file only the server has, or one the ignore list skips, is not in it.
 */
export function knownBelow(base: Map<string, BaseEntry>, dir: string): { files: string[]; dirs: string[] } {
  const files: string[] = [];
  const dirs = new Set([dir]);
  for (const key of base.keys()) {
    if (!key.startsWith(dirKey(dir))) continue;
    if (!isDirKey(key)) files.push(key);
    for (let at = key.lastIndexOf('/'); at > dir.length; at = key.lastIndexOf('/', at - 1)) {
      dirs.add(key.slice(0, at));
    }
  }
  return { files: files.sort(), dirs: [...dirs].sort(deepestFirst) };
}

/** Ausgewählter Konflikt: die vorhandene bzw. neuere Seite gewinnt. */
export function conflictWinner(rel: string, local: LocalFiles, remote: RemoteFiles): 'upload' | 'download' {
  const l = local.get(rel);
  const r = remote.get(rel);
  if (!l) return 'download';
  if (!r) return 'upload';
  return sec(l.mtimeMs) >= r.mtime ? 'upload' : 'download';
}

/** What is known about files with no stored state (D11). */
interface Unsent {
  /** The whole project was compared with the server once: a file with no state is not up there. */
  compared: boolean;
  /** Until then, the files changed here since. */
  changed: Set<string>;
}

/**
 * Merkt sich je Zuordnung (Host + Remote-Pfad + lokale Wurzel) den Stand des
 * letzten Abgleichs im Workspace-Speicher, damit Konflikterkennung und
 * Lösch-Weitergabe einen VS-Code-Neustart überleben. Schreibt entprellt.
 */
export class SyncState {
  private readonly maps = new Map<string, Map<string, BaseEntry>>();
  private readonly unsent = new Map<string, Unsent>();
  /** Told what changed: a file, a folder, or with no rel the scope as a whole. */
  onDidChange: ((scope: string, rel?: string) => void) | undefined;
  private readonly dirty = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly memento: Memento) {}

  private static key(scope: string): string {
    return `sftp.syncState:${scope}`;
  }

  private static unsentKey(scope: string): string {
    return `sftp.unsent:${scope}`;
  }

  private unsentOf(scope: string): Unsent {
    let unsent = this.unsent.get(scope);
    if (!unsent) {
      const stored = this.memento.get<{ compared: boolean; changed: string[] }>(SyncState.unsentKey(scope));
      unsent = { compared: stored?.compared ?? false, changed: new Set(stored?.changed) };
      this.unsent.set(scope, unsent);
    }
    return unsent;
  }

  /** The files whose local version is still to be uploaded. */
  pending(scope: string, local: LocalFiles): string[] {
    const base = this.entries(scope);
    const { compared, changed } = this.unsentOf(scope);
    return [...local].flatMap(([rel, l]) => (needsUpload(l, base.get(rel), compared || changed.has(rel)) ? [rel] : []));
  }

  /** Both sides were listed in full: from now on a file with no stored state is known to be new here. */
  setCompared(scope: string): void {
    this.unsent.set(scope, { compared: true, changed: new Set() });
    this.touch(scope);
  }

  /** A file changed here. Remembered only while nothing else says it is not on the server. */
  markChanged(scope: string, rel: string): void {
    const { compared, changed } = this.unsentOf(scope);
    if (!compared && !changed.has(rel) && !this.entries(scope).has(rel)) {
      changed.add(rel);
      this.touch(scope, rel);
    }
  }

  /** A file or folder that is gone here: nothing of it is left to upload. */
  unmarkChanged(scope: string, rel: string): void {
    const { changed } = this.unsentOf(scope);
    for (const key of changed) {
      if (key === rel || key.startsWith(dirKey(rel))) {
        changed.delete(key);
        this.touch(scope, key);
      }
    }
  }

  entries(scope: string): Map<string, BaseEntry> {
    let map = this.maps.get(scope);
    if (!map) {
      map = new Map(Object.entries(this.memento.get<Record<string, BaseEntry>>(SyncState.key(scope)) ?? {}));
      this.maps.set(scope, map);
    }
    return map;
  }

  get(scope: string, rel: string): BaseEntry | undefined {
    return this.entries(scope).get(rel);
  }

  set(scope: string, rel: string, entry: BaseEntry): void {
    this.entries(scope).set(rel, entry);
    this.unsentOf(scope).changed.delete(rel);
    this.touch(scope, rel);
  }

  delete(scope: string, rel: string): void {
    if (this.entries(scope).delete(rel)) {
      this.touch(scope, rel);
    }
  }

  /** Entfernt rel und alles darunter (für gelöschte Ordner). */
  deleteTree(scope: string, rel: string): void {
    const map = this.entries(scope);
    for (const key of map.keys()) {
      if (key === rel || key.startsWith(rel + '/')) {
        map.delete(key);
      }
    }
    this.touch(scope, rel);
  }

  private touch(scope: string, rel?: string): void {
    this.dirty.add(scope);
    this.onDidChange?.(scope, rel);
    this.timer ??= setTimeout(() => void this.flush(), 1000);
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const scopes = [...this.dirty];
    this.dirty.clear();
    for (const scope of scopes) {
      await this.memento.update(SyncState.key(scope), Object.fromEntries(this.entries(scope)));
      const { compared, changed } = this.unsentOf(scope);
      await this.memento.update(SyncState.unsentKey(scope), { compared, changed: [...changed] });
    }
  }
}
