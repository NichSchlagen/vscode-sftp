import './vscodeStub';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { profileOfEditor } from '../commands';
import { ConfigManager, Profile, ResolvedConfig } from '../config';
import { PendingView } from '../pendingView';

test('an sftp.json in a server folder of the workspace is not read: it could run commands here', async () => {
  const folder = (scheme: string, name: string) => ({
    name,
    uri: {
      scheme,
      fsPath: `/${name}`,
      text: JSON.stringify({ name, host: 'h', username: 'u', remotePath: '/srv', password: 'cmd:touch /tmp/x' }),
    },
  });
  (vscode.workspace as { workspaceFolders: unknown }).workspaceFolders = [folder('file', 'mine'), folder('sftp', 'theirs')];
  const configs = new ConfigManager({ workspaceState: { get: () => undefined } } as never);
  await configs.reload();
  assert.deepEqual(configs.profiles.map((profile) => profile.displayName), ['mine']);
});

const profile = (name: string, root: string, config: Partial<ResolvedConfig> = {}): Profile =>
  new Profile(name, { name: 'folder', uri: { fsPath: root } } as never, { name, host: 'h', ignore: [], ...config } as never);

test('the open file decides the profile, unless two have the same folder', () => {
  const open = (fsPath?: string): void => {
    (vscode.window as { activeTextEditor: unknown }).activeTextEditor =
      fsPath && { document: { uri: { scheme: 'file', fsPath } } };
  };
  const configs = new ConfigManager({} as never);
  const [shop, api, dev, prod] = [profile('shop', '/w/shop'), profile('api', '/w/shop/api'), profile('dev', '/w/blog'), profile('prod', '/w/blog')];
  Object.defineProperty(configs, 'profiles', { value: [shop, api, dev, prod] });
  open('/w/shop/a.txt');
  assert.equal(profileOfEditor(configs), shop);
  open('/w/shop/api/a.txt');
  assert.equal(profileOfEditor(configs), api);
  open('/w/blog/a.txt');
  assert.equal(profileOfEditor(configs), undefined);
  open('/elsewhere/a.txt');
  assert.equal(profileOfEditor(configs), undefined);
  open(undefined);
  assert.equal(profileOfEditor(configs), undefined);
});

test('the overview lists every profile with its files, and says when it is locked', async () => {
  const shop = profile('shop', '/nowhere/shop', { protected: true });
  const pending = { list: () => ['a.txt', 'src/b.txt'], count: () => 2 };
  const view = new PendingView({ profiles: [shop] } as never, pending as never);
  const [root] = view.getChildren();
  assert.equal((await view.getTreeItem(root)).description, 'folder · locked · ↑2');
  const files = view.getChildren(root);
  assert.deepEqual(files.map((node) => node.rel), ['a.txt', 'src/b.txt']);
  const item = await view.getTreeItem(files[1]);
  assert.deepEqual([item.label, item.description], ['b.txt', 'src']);
});
