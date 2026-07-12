import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigManager, Profile } from './config';
import { ConnectionPool } from './pool';
import { TransferService } from './transfer';
import { showError } from './logger';
import * as ops from './sftpOps';

export interface RemoteNode {
  profile: Profile;
  path: string;
  name: string;
  isDir: boolean;
  isRoot: boolean;
  parent?: RemoteNode;
}

export class RemoteExplorer
  implements vscode.TreeDataProvider<RemoteNode>, vscode.TreeDragAndDropController<RemoteNode>
{
  readonly dropMimeTypes = ['text/uri-list'];
  readonly dragMimeTypes: string[] = [];

  private readonly _onDidChangeTreeData = new vscode.EventEmitter<RemoteNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

  constructor(
    private readonly configs: ConfigManager,
    private readonly pool: ConnectionPool,
    private readonly transfer: TransferService,
  ) {}

  refresh(node?: RemoteNode): void {
    this._onDidChangeTreeData.fire(node);
  }

  getTreeItem(node: RemoteNode): vscode.TreeItem {
    if (node.isRoot) {
      const item = new vscode.TreeItem(node.profile.displayName, vscode.TreeItemCollapsibleState.Collapsed);
      item.description = `${node.profile.config.username}@${node.profile.config.host} · ${node.path}`;
      item.iconPath = new vscode.ThemeIcon('server-environment');
      item.contextValue = 'sftpRoot';
      item.tooltip = `${node.profile.displayName}\n${node.profile.config.username}@${node.profile.config.host}:${node.profile.config.port}\n${node.path}`;
      return item;
    }
    const item = new vscode.TreeItem(
      node.name,
      node.isDir ? vscode.TreeItemCollapsibleState.Collapsed : vscode.TreeItemCollapsibleState.None,
    );
    item.resourceUri = node.profile.remoteUri(node.path);
    item.contextValue = node.isDir ? 'sftpDir' : 'sftpFile';
    item.tooltip = node.path;
    if (!node.isDir) {
      item.command = { command: 'vscode.open', title: vscode.l10n.t('Open'), arguments: [item.resourceUri] };
    }
    return item;
  }

  async getChildren(node?: RemoteNode): Promise<RemoteNode[]> {
    if (!node) {
      return this.configs.profiles.map((profile) => ({
        profile,
        path: profile.config.remotePath,
        name: profile.displayName,
        isDir: true,
        isRoot: true,
      }));
    }
    try {
      const sftp = await this.pool.sftp(node.profile);
      const entries = await ops.listDir(sftp, node.path);
      entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
      return entries.map((entry) => ({
        profile: node.profile,
        path: entry.path,
        name: entry.name,
        isDir: entry.isDir,
        isRoot: false,
        parent: node,
      }));
    } catch (err) {
      void showError(vscode.l10n.t('Could not read remote directory: {0}', node.path), err);
      return [];
    }
  }

  async handleDrop(
    target: RemoteNode | undefined,
    sources: vscode.DataTransfer,
    _token: vscode.CancellationToken,
  ): Promise<void> {
    if (!target) {
      return;
    }
    const item = sources.get('text/uri-list');
    if (!item) {
      return;
    }
    const uriList = await item.asString();
    const uris = uriList
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line && !line.startsWith('#'))
      .map((line) => vscode.Uri.parse(line))
      .filter((uri) => uri.scheme === 'file');
    if (uris.length === 0) {
      return;
    }
    const targetDir = target.isDir ? target.path : path.posix.dirname(target.path);
    for (const uri of uris) {
      await this.transfer.uploadExternal(target.profile, uri.fsPath, targetDir);
    }
    this.refresh(target.isDir ? target : target.parent);
  }
}
