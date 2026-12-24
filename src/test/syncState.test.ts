import { TestContext, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Memento } from 'vscode';
import { StateStore } from '../stateStore';
import { BaseEntry, LocalFiles, RemoteFiles, SyncState, conflictWinner, dirKey, emptyAfter, knownBelow, needsUpload, overwritesChange, planBoth, planDirs } from '../syncState';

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
    if (value === undefined) this.data.delete(key);
    else this.data.set(key, JSON.parse(JSON.stringify(value)));
  }
}

/** Opens the same storage as often as asked, like windows do. */
function windows(t: TestContext): (old?: Memento) => SyncState {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pendel-state-'));
  const open: SyncState[] = [];
  t.after(() => {
    open.forEach((state) => state.dispose());
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return (old) => {
    open.push(new SyncState(new StateStore(dir), old));
    return open[open.length - 1];
  };
}

test('SyncState überlebt einen Neustart (neue Instanz, gleicher Speicher)', (t) => {
  const window = windows(t);
  const first = window();
  first.set('scope', 'a/x', { l: 1, r: 2, s: 3 });
  first.set('scope', 'a/y', { l: 1, r: 2, s: 3 });
  first.set('scope', 'b', { l: 1, r: 2, s: 3 });
  first.deleteTree('scope', 'a');
  first.flush();

  const second = window();
  assert.deepEqual([...second.entries('scope').keys()], ['b']);
  assert.deepEqual(second.get('scope', 'b'), { l: 1, r: 2, s: 3 });
  assert.equal(second.get('other', 'b'), undefined);
});

const dirBase = (...dirs: string[]): Map<string, BaseEntry> =>
  new Map(dirs.map((dir) => [dirKey(dir), { l: 0, r: 0, s: 0 }]));

test('folders: one side only and never synced is new, and is created on the other side', () => {
  const plan = planDirs(new Set(['a', 'both']), new Set(['b', 'both']), new Map());
  assert.deepEqual(plan.createRemote, ['a']);
  assert.deepEqual(plan.createLocal, ['b']);
  assert.deepEqual(plan.inSync, ['both']);
  assert.deepEqual([...plan.deleteLocal, ...plan.deleteRemote], []);
});

test('folders: synced before and now gone on one side is deleted on the other', () => {
  const plan = planDirs(new Set(['goneRemote']), new Set(['goneLocal']), dirBase('goneRemote', 'goneLocal'));
  assert.deepEqual(plan.deleteLocal, ['goneRemote']);
  assert.deepEqual(plan.deleteRemote, ['goneLocal']);
  assert.deepEqual([...plan.createLocal, ...plan.createRemote], []);
});

test('folders: deletions come deepest first, so a parent is emptied before it is removed', () => {
  const plan = planDirs(new Set(), new Set(['a', 'a/b', 'a/b/c']), dirBase('a', 'a/b', 'a/b/c'));
  assert.deepEqual(plan.deleteRemote, ['a/b/c', 'a/b', 'a']);
});

test('folders: synced before and gone on both sides only leaves the stored state', () => {
  const plan = planDirs(new Set(), new Set(), dirBase('x'));
  assert.deepEqual(plan.gone, ['x']);
});

test('planBoth leaves folder entries of the stored state alone', () => {
  const b = new Map([...base({ f: [1, T, T] }), ...dirBase('d')]);
  const plan = planBoth(lf({ f: [1, T] }), rf({ f: [1, T] }), b);
  assert.deepEqual(plan.inSync, ['f']);
  assert.deepEqual(plan.gone, []);
});

test('deleteTree removes a folder entry together with the files below it', (t) => {
  const state = windows(t)();
  state.set('scope', 'a/x', { l: 1, r: 2, s: 3 });
  state.set('scope', dirKey('a'), { l: 0, r: 0, s: 0 });
  state.set('scope', dirKey('a/b'), { l: 0, r: 0, s: 0 });
  state.deleteTree('scope', 'a');
  assert.deepEqual([...state.entries('scope').keys()], []);
});

test('a folder is deleted only if nothing stays in it', () => {
  const present = ['a/x', 'a/', 'a/keep/', 'b/y', 'b/', 'ab/', 'c/'];
  // a: its subfolder was unchecked. b: its file was unchecked. c: empty. ab: only shares a prefix with a.
  const chosen = new Set(['a/x', 'a/', 'b/', 'c/']);
  assert.deepEqual(emptyAfter(['a', 'b', 'c'], present, chosen), ['c']);
  assert.deepEqual(emptyAfter(['a', 'a/keep'], present, new Set([...chosen, 'a/keep/'])), ['a/keep', 'a']);
});

test('knownBelow lists only the files the state knows, and every folder down to them', () => {
  const b = base({ 'a/x.txt': [1, T, T], 'a/b/c/y.txt': [1, T, T], 'a/d/': [0, 0, 0], 'ab/z.txt': [1, T, T], 'a': [1, T, T] });
  assert.deepEqual(knownBelow(b, 'a'), { files: ['a/b/c/y.txt', 'a/x.txt'], dirs: ['a/b/c', 'a/b', 'a/d', 'a'] });
  assert.deepEqual(knownBelow(b, 'nothing'), { files: [], dirs: ['nothing'] });
});

test('overwritesChange: with a stored state, only a change on the side written to counts', () => {
  const b = base({ f: [1, T, T + 500] });
  // Changed here only: the server's higher time is its own from the last sync, not a change.
  assert.equal(overwritesChange('f', 'remote', lf({ f: [2, T + 10] }), rf({ f: [1, T + 500] }), b), false);
  assert.equal(overwritesChange('f', 'local', lf({ f: [2, T + 10] }), rf({ f: [1, T + 500] }), b), true);
  // Changed there to an older time, as a restored backup has.
  assert.equal(overwritesChange('f', 'remote', lf({ f: [2, T + 10] }), rf({ f: [3, T - 900] }), b), true);
  // Changed on both sides, to the same thing.
  assert.equal(overwritesChange('f', 'remote', lf({ f: [2, T + 10] }), rf({ f: [2, T + 10] }), b), false);
});

test('overwritesChange: never synced, only the newer file may overwrite the other', () => {
  const none = new Map<string, BaseEntry>();
  const at = (l: number, r: number) => [lf({ f: [1, l] }), rf({ f: [2, r] }), none] as const;
  assert.equal(overwritesChange('f', 'remote', ...at(T + 9, T)), false);
  assert.equal(overwritesChange('f', 'remote', ...at(T, T + 9)), true);
  assert.equal(overwritesChange('f', 'local', ...at(T, T + 9)), false);
  assert.equal(overwritesChange('f', 'local', ...at(T, T)), true);
  assert.equal(overwritesChange('f', 'remote', lf({ f: [1, T] }), rf({}), none), false);
});

test('needsUpload: a stored state decides, and without one only a file known to be new here counts', () => {
  const b = { l: T, r: T, s: 1 };
  const at = (size: number, t: number) => ({ size, mtimeMs: t * 1000 });
  assert.equal(needsUpload(at(1, T), b, true), false);
  assert.equal(needsUpload(at(1, T + 1), b, false), false);
  assert.equal(needsUpload(at(1, T + 2), b, false), true);
  assert.equal(needsUpload(at(2, T), b, false), true);
  assert.equal(needsUpload(at(1, T), undefined, false), false);
  assert.equal(needsUpload(at(1, T), undefined, true), true);
});

test('a changed file never transferred stays pending over a restart, until it is uploaded or gone', (t) => {
  const window = windows(t);
  const first = window();
  const local = lf({ 'a/x': [1, T], b: [1, T], c: [1, T] });
  first.markChanged('scope', 'a/x');
  first.markChanged('scope', 'b');
  first.flush();

  const second = window();
  assert.deepEqual(second.pending('scope', local), ['a/x', 'b']);
  second.set('scope', 'b', { l: T, r: T, s: 1 });
  second.unmarkChanged('scope', 'a');
  assert.deepEqual(second.pending('scope', local), []);
  second.setCompared('scope');
  second.flush();
  assert.deepEqual(window().pending('scope', local), ['a/x', 'c']);
});

test('two windows on the same folder keep each other\'s changes, and see them', async (t) => {
  const window = windows(t);
  const a = window();
  const b = window();
  const entry = { l: T, r: T, s: 1 };
  a.set('scope', 'gone', entry);
  a.flush();
  assert.deepEqual([...b.entries('scope').keys()], ['gone']);
  const told = new Promise<void>((resolve) => (b.onDidChange = () => resolve()));
  a.set('scope', 'from a', entry);
  a.delete('scope', 'gone');
  a.flush();
  await told;
  assert.deepEqual([...b.entries('scope').keys()], ['from a']);

  a.set('scope', 'again a', entry);
  b.set('scope', 'from b', entry);
  b.markChanged('scope', 'new');
  a.flush();
  b.flush();
  assert.deepEqual([...window().entries('scope').keys()].sort(), ['again a', 'from a', 'from b']);
  assert.deepEqual(window().pending('scope', lf({ new: [1, T] })), ['new']);
});

test('what the workspace remembered before is taken over once, and never over what is shared', (t) => {
  const window = windows(t);
  const old = new FakeMemento();
  const entry = (r: number) => ({ l: T, r, s: 1 });
  const first = window();
  first.set('scope', 'both', entry(T + 9));
  first.flush();
  void old.update('sftp.syncState:scope', { both: entry(T), only: entry(T) });
  void old.update('sftp.unsent:scope', { compared: false, changed: ['new', 'both'] });

  const second = window(old);
  assert.deepEqual(second.get('scope', 'both'), entry(T + 9));
  assert.deepEqual(second.get('scope', 'only'), entry(T));
  assert.deepEqual(second.pending('scope', lf({ new: [1, T], other: [1, T] })), ['new']);
  second.flush();
  assert.deepEqual(old.keys(), []);
  assert.deepEqual(window().get('scope', 'only'), entry(T));
});
