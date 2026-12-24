import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigManager, Profile } from './config';
import { ConnectionPool } from './pool';
import { confirmGuarded } from './guard';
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
  entry?: ops.RemoteEntry;
}

function formatSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${unit === 0 ? value : value.toFixed(1)} ${units[unit]}`;
}

export class RemoteExplorer
  implements vscode.TreeDataProvider<RemoteNode>, vscode.TreeDragAndDropController<RemoteNode>
{
  readonly dropMimeTypes = ['text/uri-list'];
  readonly dragMimeTypes: string[] = [];

  private readonly _onDidChangeTreeData = new vscode.EventEmitter<RemoteNode | undefined>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  /** Wird in activate() gesetzt; für Auswahl bei Tastenkürzeln und das Transfer-Badge. */
  view?: vscode.TreeView<RemoteNode>;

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
    const entry = node.entry;
    if (entry) {
      const modified = new Date(entry.mtime * 1000).toLocaleString();
      if (!node.isDir) {
        item.description = formatSize(entry.size);
      }
      const tooltip = new vscode.MarkdownString();
      tooltip.appendMarkdown(`**${node.name}**${entry.isSymlink ? ' $(link)' : ''}\n\n`);
      tooltip.appendCodeblock(node.path, 'text');
      tooltip.appendMarkdown(
        [
          node.isDir ? '' : `${vscode.l10n.t('Size')}: ${formatSize(entry.size)}`,
          `${vscode.l10n.t('Modified')}: ${modified}`,
          `${vscode.l10n.t('Permissions')}: \`${entry.mode.toString(8).padStart(4, '0')}\``,
        ]
          .filter(Boolean)
          .join('  \n'),
      );
      tooltip.supportThemeIcons = true;
      item.tooltip = tooltip;
    } else {
      item.tooltip = node.path;
    }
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
      // Ladeindikator direkt im View (blaue Leiste), statt stiller Wartezeit beim Verbinden.
      const entries = await vscode.window.withProgress({ location: { viewId: 'sftpExplorer' } }, async () =>
        ops.listDir(await this.pool.sftp(node.profile), node.path),
      );
      entries.sort((a, b) => Number(b.isDir) - Number(a.isDir) || a.name.localeCompare(b.name));
      return entries.map((entry) => ({
        profile: node.profile,
        path: entry.path,
        name: entry.name,
        isDir: entry.isDir,
        isRoot: false,
        parent: node,
        entry,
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
    if (!(await confirmGuarded(target.profile, vscode.l10n.t('Upload to {0}', targetDir)))) {
      return;
    }
    for (const uri of uris) {
      await this.transfer.uploadExternal(target.profile, uri.fsPath, targetDir);
    }
    this.refresh(target.isDir ? target : target.parent);
  }
}
