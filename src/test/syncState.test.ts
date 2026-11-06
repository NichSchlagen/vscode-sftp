import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import type { Memento } from 'vscode';
import { BaseEntry, LocalFiles, RemoteFiles, SyncState, conflictWinner, planBoth } from '../syncState';

const T = 1_700_000_000; // Basiszeit in Sekunden
const lf = (entries: Record<string, [size: number, mtimeSec: number]>): LocalFiles =>
  new Map(Object.entries(entries).map(([rel, [size, t]]) => [rel, { size, mtimeMs: t * 1000 + 500 }]));
const rf = (entries: Record<string, [size: number, mtimeSec: number]>): RemoteFiles =>
  new Map(Object.entries(entries).map(([rel, [size, mtime]]) => [rel, { size, mtime }]));
const base = (entries: Record<string, [size: number, l: number, r: number]>): Map<string, BaseEntry> =>
  new Map(Object.entries(entries).map(([rel, [s, l, r]]) => [rel, { s, l, r }]));

test('ohne Basis: neueste gewinnt, gleiche Dateien sind im Sync, nichts wird gelöscht', () => {
  const plan = planBoth(
    lf({ newer: [1, T + 100], same: [5, T], onlyLocal: [1, T] }),
    rf({ newer: [1, T], same: [5, T], onlyRemote: [1, T] }),
    new Map(),
  );
  assert.deepEqual(plan.upload.sort(), ['newer', 'onlyLocal']);
  assert.deepEqual(plan.download, ['onlyRemote']);
  assert.deepEqual(plan.inSync, ['same']);
  assert.deepEqual([...plan.deleteLocal, ...plan.deleteRemote, ...plan.conflicts], []);
});

test('ohne Basis: gleiche mtime, andere Größe ist ein Konflikt', () => {
  const plan = planBoth(lf({ f: [1, T] }), rf({ f: [2, T] }), new Map());
  assert.deepEqual(plan.conflicts, ['f']);
});

test('mit Basis: nur die geänderte Seite wird übertragen – auch wenn die andere "neuer" aussieht', () => {
  const b = base({ up: [1, T, T + 500], down: [1, T, T] });
  // up: lokal geändert (ältere Uhr), remote unverändert → Upload trotz höherer Remote-mtime
  const plan = planBoth(lf({ up: [2, T + 10], down: [1, T] }), rf({ up: [1, T + 500], down: [3, T + 20] }), b);
  assert.deepEqual(plan.upload, ['up']);
  assert.deepEqual(plan.download, ['down']);
});

test('mit Basis: beidseitig geändert ist ein Konflikt, beidseitig identisch nicht', () => {
  const b = base({ both: [1, T, T], same: [1, T, T] });
  const plan = planBoth(lf({ both: [2, T + 10], same: [9, T + 50] }), rf({ both: [3, T + 20], same: [9, T + 50] }), b);
  assert.deepEqual(plan.conflicts, ['both']);
  assert.deepEqual(plan.inSync, ['same']);
});

test('mit Basis: Löschungen werden weitergegeben, Änderung gegen Löschung ist ein Konflikt', () => {
  const b = base({ goneRemote: [1, T, T], goneLocal: [1, T, T], editedLocal: [1, T, T], editedRemote: [1, T, T], both: [1, T, T] });
  const plan = planBoth(
    lf({ goneRemote: [1, T], editedLocal: [2, T + 9] }),
    rf({ goneLocal: [1, T], editedRemote: [2, T + 9] }),
    b,
  );
  assert.deepEqual(plan.deleteLocal, ['goneRemote']);
  assert.deepEqual(plan.deleteRemote, ['goneLocal']);
  assert.deepEqual(plan.conflicts.sort(), ['editedLocal', 'editedRemote']);
  assert.deepEqual(plan.gone, ['both']);
});

test('1 s Toleranz bei mtimes', () => {
  const plan = planBoth(lf({ f: [1, T + 1] }), rf({ f: [1, T] }), base({ f: [1, T, T] }));
  assert.deepEqual(plan.inSync, ['f']);
});

test('conflictWinner: vorhandene bzw. neuere Seite', () => {
  const local = lf({ onlyLocal: [1, T], newerLocal: [1, T + 5], newerRemote: [1, T] });
  const remote = rf({ onlyRemote: [1, T], newerLocal: [1, T], newerRemote: [1, T + 5] });
  assert.equal(conflictWinner('onlyLocal', local, remote), 'upload');
  assert.equal(conflictWinner('onlyRemote', local, remote), 'download');
  assert.equal(conflictWinner('newerLocal', local, remote), 'upload');
  assert.equal(conflictWinner('newerRemote', local, remote), 'download');
});

class FakeMemento implements Memento {
  private data = new Map<string, unknown>();
  keys(): readonly string[] {
    return [...this.data.keys()];
  }
  get<T>(key: string, defaultValue?: T): T | undefined {
    return (this.data.has(key) ? this.data.get(key) : defaultValue) as T | undefined;
  }
  async update(key: string, value: unknown): Promise<void> {
    this.data.set(key, JSON.parse(JSON.stringify(value)));
  }
}

test('SyncState überlebt einen Neustart (neue Instanz, gleicher Speicher)', async () => {
  const memento = new FakeMemento();
  const first = new SyncState(memento);
  first.set('scope', 'a/x', { l: 1, r: 2, s: 3 });
  first.set('scope', 'a/y', { l: 1, r: 2, s: 3 });
  first.set('scope', 'b', { l: 1, r: 2, s: 3 });
  first.deleteTree('scope', 'a');
  await first.flush();

  const second = new SyncState(memento);
  assert.deepEqual([...second.entries('scope').keys()], ['b']);
  assert.deepEqual(second.get('scope', 'b'), { l: 1, r: 2, s: 3 });
  assert.equal(second.get('other', 'b'), undefined);
});
