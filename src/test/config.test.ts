import './vscodeStub';
import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as vscode from 'vscode';
import { ConfigManager } from '../config';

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
