import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigManager, Profile } from './config';
import { gitDir, guardState } from './guard';
import { PendingUploads } from './pending';

/** A profile, or with rel one of its files. */
export interface PendingNode {
  profile: Profile;
  rel?: string;
}

/** The files not uploaded yet, by profile: the arrows of the explorer (D11) as a list. */
export class PendingView implements vscode.TreeDataProvider<PendingNode>, vscode.Disposable {
  private readonly _onDidChangeTreeData = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this._onDidChangeTreeData.event;
  private heads: vscode.Disposable[] = [];
  private generation = 0;

  constructor(
    private readonly configs: ConfigManager,
    private readonly pending: PendingUploads,
  ) {}

  refresh(): void {
    this._onDidChangeTreeData.fire();
  }

  /** Follows the branch of every profile's repository. */
  async setup(profiles: Profile[]): Promise<void> {
    this.dispose();
    const generation = this.generation;
    this.refresh();
    const dirs = new Set(await Promise.all(profiles.map((profile) => gitDir(profile.localRoot))));
    if (generation !== this.generation) {
      return; // configured again meanwhile
    }
    for (const dir of dirs) {
      if (dir) {
        const head = vscode.workspace.createFileSystemWatcher(new vscode.RelativePattern(vscode.Uri.file(dir), 'HEAD'));
        head.onDidCreate(() => this.refresh());
        head.onDidChange(() => this.refresh());
        this.heads.push(head);
      }
    }
  }

  getChildren(node?: PendingNode): PendingNode[] {
    if (!node) {
      return this.configs.profiles.map((profile) => ({ profile }));
    }
    return node.rel === undefined ? this.pending.list(node.profile).map((rel) => ({ profile: node.profile, rel })) : [];
  }

  async getTreeItem({ profile, rel }: PendingNode): Promise<vscode.TreeItem> {
    if (rel !== undefined) {
      const uri = vscode.Uri.file(path.join(profile.localRoot, ...rel.split('/')));
      const item = new vscode.TreeItem(path.posix.basename(rel));
      item.id = `${profile.id}|${rel}`;
      item.resourceUri = uri;
      item.description = path.posix.dirname(rel) === '.' ? '' : path.posix.dirname(rel);
      item.contextValue = 'pendingFile';
      item.command = { command: 'vscode.open', title: vscode.l10n.t('Open'), arguments: [uri] };
      return item;
    }
    const { branch, guarded } = await guardState(profile);
    const count = this.pending.count(profile);
    const item = new vscode.TreeItem(
      profile.displayName,
      count > 0 ? vscode.TreeItemCollapsibleState.Expanded : vscode.TreeItemCollapsibleState.None,
    );
    item.id = profile.id;
    item.description = [
      profile.folder.name !== profile.displayName ? profile.folder.name : '',
      branch,
      guarded ? vscode.l10n.t('locked') : '',
      count > 0 ? `↑${count}` : '',
    ]
      .filter(Boolean)
      .join(' · ');
    item.tooltip = `${profile.localRoot} → ${profile.config.username}@${profile.config.host}:${profile.config.remotePath}`;
    item.iconPath = new vscode.ThemeIcon(guarded ? 'lock' : 'server-environment');
    item.contextValue = count > 0 ? 'pendingRoot' : 'pendingNone';
    return item;
  }

  dispose(): void {
    this.generation++;
    for (const head of this.heads) {
      head.dispose();
    }
    this.heads = [];
  }
}
