import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import { IgnoreMatcher, tempNameFor } from '../ignore';

test('Muster ohne Slash gelten in jeder Tiefe', () => {
  const m = new IgnoreMatcher(['.DS_Store', '*.log']);
  assert.equal(m.isIgnored('.DS_Store'), true);
  assert.equal(m.isIgnored('a/b/.DS_Store'), true);
  assert.equal(m.isIgnored('x/debug.log'), true);
  assert.equal(m.isIgnored('x/debug.txt'), false);
});

test('führendes / verankert am Projektstamm', () => {
  const m = new IgnoreMatcher(['/build']);
  assert.equal(m.isIgnored('build/app.js'), true);
  assert.equal(m.isIgnored('src/build/app.js'), false);
});

test('Negation nimmt Dateien in "ordner/**" wieder auf, letzte Regel gewinnt', () => {
  const m = new IgnoreMatcher(['cache/**', '!cache/keep.php']);
  assert.equal(m.isIgnored('cache/tmp.bin'), true);
  assert.equal(m.isIgnored('cache/keep.php'), false);
  assert.equal(m.shouldPruneDir('cache'), false, 'Negation darunter → nicht abschneiden');
});

test('unter einem ignorierten Verzeichnis ist keine Wiederaufnahme möglich', () => {
  const m = new IgnoreMatcher(['cache', '!cache/keep.php']);
  assert.equal(m.isIgnored('cache/keep.php'), true);
  assert.equal(m.shouldPruneDir('cache'), true);
});

test('"ordner/**" ohne Negation schneidet den Ordner beim Walk ab', () => {
  const m = new IgnoreMatcher(['node_modules/**']);
  assert.equal(m.isIgnored('node_modules'), false);
  assert.equal(m.shouldPruneDir('node_modules'), true);
});

test('sftp.json wird immer ignoriert, die Wurzel nie', () => {
  const m = new IgnoreMatcher([]);
  assert.equal(m.isIgnored('.vscode/sftp.json'), true);
  assert.equal(m.isIgnored(''), false);
  assert.equal(m.shouldPruneDir(''), false);
});

test('a transfer temp file is always ignored, at any depth', () => {
  const m = new IgnoreMatcher([]);
  const name = tempNameFor('index.php');
  assert.match(name, /^\.index\.php\.[0-9a-f]{12}\.tmp$/);
  assert.equal(m.isIgnored(name), true);
  assert.equal(m.isIgnored(`src/${name}`), true);
  assert.equal(m.isIgnored('.index.php.tmp'), false);
  assert.equal(m.isIgnored('notes.tmp'), false);
});

test('the sftp.json of a project in a subfolder is ignored too, even taken back with !', () => {
  const m = new IgnoreMatcher(['!**/sftp.json']);
  assert.equal(m.isIgnored('sub/app/.vscode/sftp.json'), true);
  assert.equal(m.isIgnored('sftp.json'), false);
  assert.equal(m.isIgnored('my.vscode/sftp.json'), false);
});

test('a pattern with a slash applies from the root, to the folder walk as to the files', () => {
  const rooted = new IgnoreMatcher(['cache/**']);
  assert.equal(rooted.shouldPruneDir('cache'), true);
  assert.equal(rooted.isIgnored('src/cache/x'), false);
  assert.equal(rooted.shouldPruneDir('src/cache'), false);
  for (const pattern of ['cache', '**/cache/**']) {
    const anywhere = new IgnoreMatcher([pattern]);
    assert.equal(anywhere.isIgnored('src/cache/x'), true);
    assert.equal(anywhere.shouldPruneDir('src/cache'), true);
    assert.equal(anywhere.shouldPruneDir('cache'), true);
  }
});
