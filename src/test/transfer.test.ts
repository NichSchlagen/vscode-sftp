import { resetUi, ui } from './vscodeStub';
import { TestContext, test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Memento, WorkspaceFolder } from 'vscode';
import { Profile, ResolvedConfig } from '../config';
import { Backup, Backups, expired } from '../backup';
import { SftpFileSystemProvider } from '../fsProvider';
import { currentBranch } from '../guard';
import { PendingUploads } from '../pending';
import { SyncState } from '../syncState';
import { TransferService } from '../transfer';

const T = 1_700_000_000;

type Done = (err: Error | null, value?: unknown) => void;

/** The part of an SFTP session a transfer uses, on a local folder. Times are seconds, as SFTP has them. */
function folderAsServer(): Record<string, unknown> {
  const reply = (work: Promise<unknown>, done: Done): void => {
    work.then(
      (value) => done(null, value),
      (err: NodeJS.ErrnoException) => done(Object.assign(err, { code: err.code === 'ENOENT' ? 2 : 4 })),
    );
  };
  const attrs = (s: fs.Stats) => ({
    size: s.size,
    mode: s.mode,
    uid: s.uid,
    gid: s.gid,
    mtime: Math.floor(s.mtimeMs / 1000),
    isDirectory: () => s.isDirectory(),
  });
  const p = fs.promises;
  return {
    stat: (at: string, done: Done) => reply(p.stat(at).then(attrs), done),
    lstat: (at: string, done: Done) => reply(p.lstat(at).then(attrs), done),
    readdir: (at: string, done: Done) =>
      reply(
        p.readdir(at).then((names) =>
          Promise.all(names.map(async (filename) => ({ filename, attrs: attrs(await p.lstat(path.join(at, filename))) }))),
        ),
        done,
      ),
    mkdir: (at: string, done: Done) => reply(p.mkdir(at), done),
    rmdir: (at: string, done: Done) => reply(p.rmdir(at), done),
    unlink: (at: string, done: Done) => reply(p.unlink(at), done),
    rename: (from: string, to: string, done: Done) => reply(p.rename(from, to), done),
    chmod: (at: string, mode: number, done: Done) => reply(p.chmod(at, mode), done),
    setstat: (at: string, a: { atime?: number; mtime?: number }, done: Done) =>
      reply(a.mtime === undefined ? Promise.resolve() : p.utimes(at, a.atime!, a.mtime), done),
    fastPut: (from: string, to: string, done: Done) => reply(p.copyFile(from, to), done),
    fastGet: (from: string, to: string, done: Done) => reply(p.copyFile(from, to), done),
  };
}

function setup(t: TestContext, config: Partial<ResolvedConfig> = {}) {
  resetUi();
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'pendel-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const side = (name: string) => {
    const base = path.join(root, name);
    fs.mkdirSync(base);
    return {
      base,
      write: (rel: string, text: string, time: number) => {
        const at = path.join(base, rel);
        fs.mkdirSync(path.dirname(at), { recursive: true });
        fs.writeFileSync(at, text);
        fs.utimesSync(at, time, time);
      },
      read: (rel: string) => fs.readFileSync(path.join(base, rel), 'utf8'),
    };
  };
  const here = side('here');
  const server = side('server');
  const profile = new Profile('p', { uri: { fsPath: here.base } } as unknown as WorkspaceFolder, {
    name: 'p',
    host: 'h',
    port: 22,
    username: 'u',
    remotePath: server.base,
    ignore: [],
    concurrency: 4,
    useTempFile: false,
    conflictCheck: true,
    confirmSync: false,
    ...config,
  } as ResolvedConfig);
  const hooks: string[] = [];
  const hook = async (_: unknown, event: string): Promise<void> => void hooks.push(event);
  const memento = { get: () => undefined, update: async () => undefined, keys: () => [] } as unknown as Memento;
  const state = new SyncState(memento);
  t.after(() => state.flush());
  const sftp = folderAsServer();
  const backups = new Backups(path.join(root, 'backups'));
  const service = new TransferService(
    { sftp: async () => sftp } as never,
    { apply: async () => undefined } as never,
    { run: hook, runDebounced: hook } as never,
    state,
    backups,
  );
  return { here, server, profile, service, state, backups, hooks, sftp, at: (rel: string) => path.join(here.base, rel) };
}

/** a.txt synced once, then changed on the server and, later, here. */
async function changedOnBothSides(t: TestContext, config?: Partial<ResolvedConfig>) {
  const s = setup(t, config);
  s.here.write('a.txt', 'v1', T);
  await s.service.uploadFile(s.profile, s.at('a.txt'));
  assert.equal(s.server.read('a.txt'), 'v1');
  s.server.write('a.txt', 'theirs', T + 100);
  s.here.write('a.txt', 'mine!', T + 200);
  s.hooks.length = 0;
  return s;
}

test('an upload asks before it overwrites a change on the server, and Compare overwrites nothing', async (t) => {
  const s = await changedOnBothSides(t);
  ui.answer = 'Compare';
  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  assert.equal(ui.asked.length, 1);
  assert.deepEqual(ui.commands, ['sftp.diff']);
  assert.equal(s.server.read('a.txt'), 'theirs');
  assert.deepEqual(s.hooks, []);

  ui.answer = 'Overwrite';
  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  assert.equal(s.server.read('a.txt'), 'mine!');
});

test('an ordinary save is not asked about', async (t) => {
  const s = setup(t);
  for (const [text, time] of [['v1', T], ['v2 longer', T + 10], ['v3', T + 20]] as const) {
    s.here.write('a.txt', text, time);
    await s.service.uploadFile(s.profile, s.at('a.txt'), false);
    assert.equal(s.server.read('a.txt'), text);
  }
  assert.deepEqual(ui.asked, []);
  assert.deepEqual(ui.errors, []);
});

test('conflictCheck: false uploads without asking', async (t) => {
  const s = await changedOnBothSides(t, { conflictCheck: false });
  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  await s.service.syncLocalToRemote(s.profile, false, false);
  assert.deepEqual([ui.asked, ui.previews], [[], []]);
  assert.equal(s.server.read('a.txt'), 'mine!');
});

test('an upload that broke off is not mistaken for a change by someone else', async (t) => {
  const s = setup(t);
  s.here.write('a.txt', 'v1', T);
  await s.service.uploadFile(s.profile, s.at('a.txt'));
  s.here.write('a.txt', 'version two', T + 10);
  const fastPut = s.sftp.fastPut;
  s.sftp.fastPut = (_: string, to: string, done: Done) => {
    fs.writeFileSync(to, 'ver');
    done(new Error('connection lost'));
  };
  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  assert.equal(ui.errors.length, 1);
  s.sftp.fastPut = fastPut;
  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  assert.deepEqual(ui.asked, []);
  assert.equal(s.server.read('a.txt'), 'version two');
});

test('a download asks before it overwrites a local change; one nobody asked for gives way', async (t) => {
  const s = await changedOnBothSides(t);
  await s.service.downloadFile(s.profile, s.at('a.txt'), false);
  assert.deepEqual(ui.asked, []);
  assert.equal(s.here.read('a.txt'), 'mine!');

  await s.service.downloadFile(s.profile, s.at('a.txt'));
  assert.equal(ui.asked.length, 1);
  assert.equal(s.here.read('a.txt'), 'mine!');

  ui.answer = 'Overwrite';
  await s.service.downloadFile(s.profile, s.at('a.txt'));
  assert.equal(s.here.read('a.txt'), 'theirs');
});

for (const [name, run, kept, lost] of [
  ['sync local → remote', 'syncLocalToRemote', 'server', 'theirs'],
  ['sync remote → local', 'syncRemoteToLocal', 'here', 'mine!'],
  ['folder upload', 'uploadDir', 'server', 'theirs'],
  ['folder download', 'downloadDir', 'here', 'mine!'],
] as const) {
  test(`${name}: "transfer only" shows a file it would overwrite, unchecked, and moves the rest`, async (t) => {
    const s = await changedOnBothSides(t);
    const from = kept === 'server' ? s.here : s.server;
    from.write('sub/new.txt', 'new', T);
    const go = () =>
      run === 'uploadDir' || run === 'downloadDir'
        ? s.service[run](s.profile, s.here.base)
        : s.service[run](s.profile, false, false);
    await go();
    assert.deepEqual(ui.previews, [{ all: ['sub/new.txt', 'a.txt'], preselected: ['sub/new.txt'] }]);
    assert.equal(s[kept].read('a.txt'), lost);
    assert.equal(s[kept].read('sub/new.txt'), 'new');

    ui.pick = () => ['a.txt'];
    await go();
    assert.equal(s.here.read('a.txt'), s.server.read('a.txt'));
    assert.deepEqual(ui.errors, []);
  });
}

test('a one-way sync with nothing at risk shows no preview', async (t) => {
  const s = setup(t);
  s.here.write('a.txt', 'a', T);
  s.here.write('b/c.txt', 'c', T);
  await s.service.syncLocalToRemote(s.profile, false, false);
  s.here.write('a.txt', 'a2', T + 10);
  await s.service.syncLocalToRemote(s.profile, false, false);
  assert.deepEqual(ui.previews, []);
  assert.equal(s.server.read('a.txt'), 'a2');
  assert.equal(s.server.read('b/c.txt'), 'c');
});

test('a one-way sync learns files already alike, so a later change on the server is noticed', async (t) => {
  const s = setup(t);
  s.here.write('a.txt', 'same', T);
  s.server.write('a.txt', 'same', T);
  await s.service.syncLocalToRemote(s.profile, false, false);
  s.server.write('a.txt', 'theirs', T + 100);
  s.here.write('a.txt', 'mine!', T + 200);
  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  assert.equal(ui.asked.length, 1);
  assert.equal(s.server.read('a.txt'), 'theirs');
});

test('a mirror deletes what was left checked, and keeps a conflict', async (t) => {
  const s = await changedOnBothSides(t);
  s.server.write('old/gone.txt', 'x', T);
  s.server.write('kept/stay.txt', 'x', T);
  ui.pick = (preselected) => preselected.filter((rel) => rel !== 'kept/stay.txt');
  ui.answer = 'Run (incl. delete)';
  await s.service.syncLocalToRemote(s.profile, true, true);
  assert.deepEqual(ui.previews[0].all, ['a.txt', 'kept/stay.txt', 'old/gone.txt']);
  assert.equal(s.server.read('a.txt'), 'theirs');
  assert.equal(fs.existsSync(path.join(s.server.base, 'old')), false);
  assert.equal(s.server.read('kept/stay.txt'), 'x');
});

test('upload here asks before it replaces a different file, and can skip only those', async (t) => {
  const s = setup(t);
  s.server.write('in/drop/a.txt', 'theirs', T);
  s.here.write('drop/a.txt', 'mine!', T + 50);
  s.here.write('drop/b.txt', 'b', T);
  const target = path.join(s.server.base, 'in');
  await s.service.uploadExternal(s.profile, s.at('drop'), target);
  assert.equal(fs.existsSync(path.join(target, 'drop/b.txt')), false, 'canceled: nothing is uploaded');

  ui.answer = 'Skip these';
  await s.service.uploadExternal(s.profile, s.at('drop'), target);
  assert.equal(s.server.read('in/drop/a.txt'), 'theirs');
  assert.equal(s.server.read('in/drop/b.txt'), 'b');

  ui.answer = 'Overwrite';
  await s.service.uploadExternal(s.profile, s.at('drop/a.txt'), path.join(target, 'drop'));
  assert.equal(s.server.read('in/drop/a.txt'), 'mine!');
});

test('upload here never uploads .vscode/sftp.json, by folder or on its own', async (t) => {
  const s = setup(t, { conflictCheck: false });
  s.here.write('app/.vscode/sftp.json', 'secret', T);
  s.here.write('app/a.txt', 'a', T);
  for (const dropped of ['app', 'app/.vscode', 'app/.vscode/sftp.json']) {
    await s.service.uploadExternal(s.profile, s.at(dropped), s.server.base);
  }
  assert.equal(s.server.read('app/a.txt'), 'a');
  assert.deepEqual(fs.readdirSync(s.server.base, { recursive: true }).sort(), ['app', path.join('app', 'a.txt')]);
  assert.equal(ui.asked.length, 3);
  assert.deepEqual(s.hooks, ['beforeUpload'], 'no hook where nothing is uploaded');
});

test('upload here follows the ignore list, by the path in the project or else by the place on the server', async (t) => {
  const s = setup(t, { ignore: ['.git', '/build', 'logs/**', '!logs/keep.log'] });
  for (const rel of ['a.txt', '.git/config', 'build/out.js', 'sub/build/out.js', 'logs/x.log', 'logs/keep.log']) {
    s.here.write(rel, rel, T);
  }
  // Not in the project, so only the place on the server can match.
  const outside = path.join(path.dirname(s.here.base), 'build');
  fs.mkdirSync(outside);
  fs.writeFileSync(path.join(outside, 'x.js'), 'x');

  await s.service.uploadExternal(s.profile, s.here.base, s.server.base);
  const uploaded = fs.readdirSync(s.server.base, { recursive: true, withFileTypes: true });
  assert.deepEqual(
    uploaded.filter((e) => e.isFile()).map((e) => path.relative(s.server.base, path.join(e.parentPath, e.name))).sort(),
    ['here/a.txt', 'here/logs/keep.log', 'here/sub/build/out.js'],
  );
  assert.deepEqual(ui.asked, []);

  s.hooks.length = 0;
  await s.service.uploadExternal(s.profile, outside, s.server.base);
  await s.service.uploadExternal(s.profile, s.at('.git/config'), s.server.base);
  assert.equal(ui.asked.length, 2);
  assert.match(ui.asked[0], /ignore list/);
  assert.deepEqual(fs.readdirSync(s.server.base), ['here']);
  assert.deepEqual(s.hooks, []);
});

test('upload changed files offers what is not on the server, and leaves a change made there unchecked', async (t) => {
  const s = await changedOnBothSides(t);
  s.here.write('same.txt', 'v1', T);
  await s.service.uploadFile(s.profile, s.at('same.txt'));
  s.here.write('b.txt', 'v1', T);
  await s.service.uploadFile(s.profile, s.at('b.txt'));
  s.here.write('b.txt', 'v2', T + 100);
  s.here.write('unknown.txt', 'never transferred', T);

  await s.service.uploadChanged(s.profile);
  assert.deepEqual(ui.previews, [{ all: ['b.txt', 'a.txt'], preselected: ['b.txt'] }]);
  assert.equal(s.server.read('b.txt'), 'v2');
  assert.equal(s.server.read('a.txt'), 'theirs');
  assert.deepEqual(ui.errors, []);
});

test('upload changed files with nothing to upload does not connect', async (t) => {
  const s = setup(t);
  (s.service as unknown as { pool: { sftp: () => never } }).pool.sftp = () => assert.fail('connected');
  s.here.write('unknown.txt', 'x', T);
  await s.service.uploadChanged(s.profile);
  assert.deepEqual(ui.errors, []);
  assert.deepEqual(ui.previews, []);
});

test('after one full comparison a file new here counts as not uploaded', async (t) => {
  const s = setup(t);
  s.here.write('both.txt', 'x', T);
  s.server.write('both.txt', 'x', T);
  s.here.write('new.txt', 'x', T);
  ui.pick = () => undefined;
  await s.service.syncLocalToRemote(s.profile, false, true);
  const { files } = await s.service.walkLocal(s.profile, s.profile.localRoot);
  assert.deepEqual(s.state.pending(s.service.scope(s.profile), files), ['new.txt']);
});

test('the explorer marks a changed file, a folder moved here and a failed upload until they are uploaded', async (t) => {
  const s = setup(t, { ignore: ['*.log'] });
  s.here.write('a.txt', 'v1', T);
  s.here.write('unknown.txt', 'x', T);
  await s.service.uploadFile(s.profile, s.at('a.txt'));
  s.here.write('a.txt', 'v2', T + 100);

  const pending = new PendingUploads({ bestProfileForLocal: () => s.profile } as never, s.service, s.state);
  t.after(() => pending.dispose());
  const marked = (rel: string): boolean =>
    pending.provideFileDecoration({ scheme: 'file', fsPath: s.at(rel) } as never) !== undefined;
  const until = async (what: () => boolean): Promise<void> => {
    for (let i = 0; i < 100 && !what(); i++) await new Promise((done) => setTimeout(done, 50));
    assert.ok(what());
  };

  pending.setup([s.profile]);
  await until(() => marked('a.txt'));
  assert.equal(marked('unknown.txt'), false);

  const put = s.sftp.fastPut;
  s.sftp.fastPut = (_from: string, _to: string, done: Done) => done(new Error('offline'));
  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  s.sftp.fastPut = put;
  s.here.write('moved/in.txt', 'x', T);
  s.here.write('moved/in.log', 'x', T);
  ui.fileEvent(s.at('moved'));
  await until(() => marked('moved/in.txt'));
  assert.equal(marked('moved/in.log'), false);
  assert.equal(marked('a.txt'), true);
  assert.equal(pending.count(s.profile), 2);

  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  fs.rmSync(s.at('moved'), { recursive: true });
  ui.fileEvent(s.at('moved'));
  await until(() => pending.count(s.profile) === 0);
});

/** The kept versions as path: content, oldest first. */
async function kept(s: ReturnType<typeof setup>): Promise<string[]> {
  const list = (await s.backups.list(s.profile)).reverse();
  return list.map((b) => `${path.relative(s.server.base, b.path)}: ${fs.readFileSync(s.backups.file(b), 'utf8')}`);
}

test('an upload keeps the version it replaces: a foreign one always, its own once an hour', async (t) => {
  const s = setup(t, { backup: true, conflictCheck: false });
  s.server.write('a.txt', 'theirs', T);
  const upload = async (text: string, time: number): Promise<void> => {
    s.here.write('a.txt', text, time);
    await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  };
  await upload('mine 1', T + 10);
  assert.deepEqual(await kept(s), ['a.txt: theirs']);
  await upload('mine 2', T + 20);
  assert.deepEqual(await kept(s), ['a.txt: theirs']);
  s.server.write('a.txt', 'theirs again', T + 30);
  await upload('mine 3', T + 40);
  assert.deepEqual((await kept(s)).sort(), ['a.txt: theirs', 'a.txt: theirs again']);
  assert.deepEqual(ui.errors, []);
});

test('without a backup nothing is overwritten or deleted', async (t) => {
  const s = setup(t, { backup: true, conflictCheck: false });
  s.server.write('a.txt', 'theirs', T);
  s.here.write('a.txt', 'mine', T + 10);
  s.sftp.fastGet = (_from: string, _to: string, done: Done) => done(new Error('no space left'));
  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  await s.service.deleteRemoteForLocal(s.profile, s.at('a.txt'));
  assert.equal(s.server.read('a.txt'), 'theirs');
  assert.equal(ui.errors.length, 2);
  assert.match(ui.errors[0], /no space left/);
  assert.deepEqual(s.hooks, []);
  assert.deepEqual(await kept(s), []);
});

test('deleting a folder keeps every file in it, ignored ones too, but not what a link points to', async (t) => {
  const s = setup(t, { backup: true, ignore: ['*.log'] });
  s.server.write('d/a.txt', 'a', T);
  s.server.write('d/sub/b.log', 'b', T);
  s.server.write('outside.txt', 'still there', T);
  fs.symlinkSync(path.join(s.server.base, 'outside.txt'), path.join(s.server.base, 'd/link'));
  await s.service.deleteRemoteForLocal(s.profile, s.at('d'));
  assert.equal(fs.existsSync(path.join(s.server.base, 'd')), false);
  assert.deepEqual((await kept(s)).sort(), ['d/a.txt: a', 'd/sub/b.log: b']);
  assert.equal(s.server.read('outside.txt'), 'still there');
});

test('a mirror keeps what it overwrites and what it deletes', async (t) => {
  const s = setup(t, { backup: true });
  s.server.write('gone.txt', 'g', T);
  s.server.write('old.txt', 'old', T);
  s.here.write('old.txt', 'newer', T + 100);
  ui.answer = 'Run (incl. delete)';
  await s.service.syncLocalToRemote(s.profile, true, true);
  assert.deepEqual((await kept(s)).sort(), ['gone.txt: g', 'old.txt: old']);
  assert.equal(s.server.read('old.txt'), 'newer');
});

test('restore puts a version back, keeps the one it replaces, and the next upload asks', async (t) => {
  const s = setup(t, { backup: true });
  s.server.write('a.txt', 'v1', T);
  s.here.write('a.txt', 'v2 bad', T + 100);
  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  await s.service.restore(s.profile, (await s.backups.list(s.profile))[0]);
  assert.equal(s.server.read('a.txt'), 'v1');
  assert.equal(s.here.read('a.txt'), 'v2 bad');
  assert.deepEqual((await kept(s)).sort(), ['a.txt: v1', 'a.txt: v2 bad']);
  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  assert.equal(ui.asked.length, 1);
  assert.equal(s.server.read('a.txt'), 'v1');

  await s.service.deleteRemoteForLocal(s.profile, s.at('a.txt'));
  const newest = (await s.backups.list(s.profile))[0];
  assert.equal(newest.reason, 'delete');
  await s.service.restore(s.profile, newest);
  assert.equal(s.server.read('a.txt'), 'v1');
  assert.deepEqual(ui.errors, []);
});

test('a big backup is asked about first', async (t) => {
  const s = setup(t, { backup: true });
  s.server.write('big.bin', '', T);
  fs.truncateSync(path.join(s.server.base, 'big.bin'), 101 * 1024 * 1024);
  await s.service.deleteRemoteForLocal(s.profile, s.at('big.bin'));
  assert.equal(ui.asked.length, 1);
  assert.equal(fs.existsSync(path.join(s.server.base, 'big.bin')), true);
  ui.answer = 'Continue without backup';
  await s.service.deleteRemoteForLocal(s.profile, s.at('big.bin'));
  assert.equal(fs.existsSync(path.join(s.server.base, 'big.bin')), false);
  assert.deepEqual(await s.backups.list(s.profile), []);
});

test('backups go after 30 days, and the oldest first once they take too much room', () => {
  const day = 86_400_000;
  const b = (id: string, daysAgo: number, size: number) => ({ id, time: 100 * day - daysAgo * day, size }) as Backup;
  const ids = (list: Backup[]): string[] => list.map((x) => x.id);
  assert.deepEqual(ids(expired([b('new', 1, 5), b('old', 31, 5)], 100 * day, 100)), ['old']);
  assert.deepEqual(ids(expired([b('c', 1, 40), b('a', 3, 40), b('b', 2, 40)], 100 * day, 80)), ['a']);
});

test('a file saved through sftp:// keeps the version it replaces, and a deletion does too', async (t) => {
  const s = setup(t, { backup: true });
  s.server.write('a.txt', 'v1', T);
  const provider = new SftpFileSystemProvider(
    { getProfile: () => s.profile } as never,
    { sftp: async () => s.sftp } as never,
    { apply: async () => undefined } as never,
    s.backups,
  );
  s.sftp.writeFile = (at: string, data: Buffer, done: Done) => fs.writeFile(at, data, (err) => done(err));
  const uri = { authority: 'p', path: path.join(s.server.base, 'a.txt') } as never;
  await provider.writeFile(uri, Buffer.from('v2'), { create: true, overwrite: true });
  assert.deepEqual(await kept(s), ['a.txt: v1']);
  await provider.delete(uri, { recursive: true });
  assert.deepEqual((await kept(s)).sort(), ['a.txt: v1', 'a.txt: v2']);
});

test('a protected profile uploads nothing by itself and asks once for what the user starts', async (t) => {
  const s = setup(t, { protected: true });
  s.here.write('a.txt', 'v1', T);
  s.here.write('b.txt', 'v1', T);
  s.server.write('keep.txt', 'x', T);
  const there = (rel: string): boolean => fs.existsSync(path.join(s.server.base, rel));

  await s.service.uploadFile(s.profile, s.at('a.txt'), false);
  await s.service.autoDeleteRemote(s.profile, s.at('keep.txt'));
  assert.deepEqual(ui.asked, []);
  assert.equal(there('a.txt'), false);
  assert.equal(there('keep.txt'), true);

  await s.service.uploadDir(s.profile, s.here.base);
  assert.equal(ui.asked.length, 1);
  assert.match(ui.asked[0], /protected/);
  assert.equal(there('a.txt'), false);

  ui.answer = 'Continue';
  await s.service.syncBoth(s.profile, false);
  assert.equal(ui.asked.length, 2);
  assert.equal(there('a.txt') && there('b.txt'), true);
  await s.service.syncBoth(s.profile, false);
  assert.equal(ui.asked.length, 2, 'nothing to change, nothing to ask');
});

test('branches: only the ones listed upload by themselves; another, or none, asks', async (t) => {
  const s = setup(t, { branches: ['main'] });
  s.here.write('a.txt', 'v1', T);
  const auto = async (): Promise<boolean> => {
    await s.service.uploadFile(s.profile, s.at('a.txt'), false);
    return fs.existsSync(path.join(s.server.base, 'a.txt'));
  };
  assert.equal(await auto(), false, 'no repository');
  s.here.write('.git/HEAD', 'ref: refs/heads/feature/x\n', T);
  assert.equal(await auto(), false);
  await s.service.uploadFile(s.profile, s.at('a.txt'));
  assert.match(ui.asked[0], /"feature\/x".*"main"/);
  s.here.write('.git/HEAD', 'ref: refs/heads/main\n', T);
  assert.equal(await auto(), true);
});

test('currentBranch waits for a checkout to finish, and reads worktrees and a detached HEAD', async (t) => {
  const s = setup(t);
  s.here.write('.git/HEAD', 'ref: refs/heads/main\n', T);
  s.here.write('.git/index.lock', '', T);
  const during = currentBranch(s.here.base);
  setTimeout(() => {
    fs.rmSync(s.at('.git/index.lock'));
    s.here.write('.git/HEAD', 'ref: refs/heads/feature\n', T);
  }, 500);
  assert.equal(await during, 'feature');

  s.here.write('.git/worktrees/w/HEAD', 'ref: refs/heads/side\n', T);
  s.here.write('w/.git', 'gitdir: ../.git/worktrees/w\n', T);
  s.here.write('w/sub/x', '', T);
  s.here.write('.git/HEAD', 'f1d536d0000000000000000000000000000000000\n', T);
  assert.equal(await currentBranch(s.at('w/sub')), 'side');
  assert.equal(await currentBranch(s.here.base), undefined);
});
