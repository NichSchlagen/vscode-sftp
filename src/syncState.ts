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
    const l = local.get(rel);
    const r = remote.get(rel);
    const b = base.get(rel);
    const localChanged = l && b ? l.size !== b.s || differs(sec(l.mtimeMs), b.l) : true;
    const remoteChanged = r && b ? r.size !== b.s || differs(r.mtime, b.r) : true;
    if (l && r) {
      const same = l.size === r.size && !differs(sec(l.mtimeMs), r.mtime);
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

/** Ausgewählter Konflikt: die vorhandene bzw. neuere Seite gewinnt. */
export function conflictWinner(rel: string, local: LocalFiles, remote: RemoteFiles): 'upload' | 'download' {
  const l = local.get(rel);
  const r = remote.get(rel);
  if (!l) return 'download';
  if (!r) return 'upload';
  return sec(l.mtimeMs) >= r.mtime ? 'upload' : 'download';
}

/**
 * Merkt sich je Zuordnung (Host + Remote-Pfad + lokale Wurzel) den Stand des
 * letzten Abgleichs im Workspace-Speicher, damit Konflikterkennung und
 * Lösch-Weitergabe einen VS-Code-Neustart überleben. Schreibt entprellt.
 */
export class SyncState {
  private readonly maps = new Map<string, Map<string, BaseEntry>>();
  private readonly dirty = new Set<string>();
  private timer: NodeJS.Timeout | undefined;

  constructor(private readonly memento: Memento) {}

  private static key(scope: string): string {
    return `sftp.syncState:${scope}`;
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
    this.touch(scope);
  }

  delete(scope: string, rel: string): void {
    if (this.entries(scope).delete(rel)) {
      this.touch(scope);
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
    this.touch(scope);
  }

  private touch(scope: string): void {
    this.dirty.add(scope);
    this.timer ??= setTimeout(() => void this.flush(), 1000);
  }

  async flush(): Promise<void> {
    clearTimeout(this.timer);
    this.timer = undefined;
    const scopes = [...this.dirty];
    this.dirty.clear();
    for (const scope of scopes) {
      await this.memento.update(SyncState.key(scope), Object.fromEntries(this.entries(scope)));
    }
  }
}
