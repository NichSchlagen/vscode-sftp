import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigManager } from './config';
import { Credentials } from './creds';
import { ConnectionPool } from './pool';
import { OwnershipService } from './ownership';
import { HookRunner } from './hooks';
import { TransferService } from './transfer';
import { StateStore } from './stateStore';
import { SyncState } from './syncState';
import { WatcherManager } from './watcher';
import { PendingUploads } from './pending';
import { Backups } from './backup';
import { PendingView } from './pendingView';
import { StatusBar } from './statusBar';
import { RemoteExplorer } from './explorer';
import { SftpFileSystemProvider } from './fsProvider';
import { registerCommands } from './commands';
import { initLogger, log } from './logger';
import * as ops from './sftpOps';

let pool: ConnectionPool | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
  initLogger(context);

  const configs = new ConfigManager(context);
  const creds = new Credentials(context);
  pool = new ConnectionPool(creds);
  const ownership = new OwnershipService(pool);
  const hooks = new HookRunner(pool);
  const stateStore = new StateStore(path.join(context.globalStorageUri.fsPath, 'syncState'));
  const syncState = new SyncState(stateStore, context.workspaceState);
  syncState.onError = (err) => log.warn(vscode.l10n.t('Sync state not saved'), err);
  const backups = new Backups(path.join(context.globalStorageUri.fsPath, 'backups'));
  void backups.prune();
  const transfer = new TransferService(pool, ownership, hooks, syncState, backups);
  const watchers = new WatcherManager(transfer);
  const pending = new PendingUploads(configs, transfer, syncState);
  const pendingView = new PendingView(configs, pending);
  const statusBar = new StatusBar(context, pending);
  const explorer = new RemoteExplorer(configs, pool, transfer);
  const fsProvider = new SftpFileSystemProvider(configs, pool, ownership, backups);

  let activeTransfers = 0;
  explorer.view = vscode.window.createTreeView('sftpExplorer', {
    treeDataProvider: explorer,
    dragAndDropController: explorer,
    showCollapseAll: true,
    canSelectMany: true,
  });
  context.subscriptions.push(
    syncState,
    watchers,
    pending,
    vscode.window.registerFileDecorationProvider(pending),
    pendingView,
    vscode.window.registerTreeDataProvider('sftpPending', pendingView),
    pending.onDidChange(() => {
      statusBar.update(configs, activeTransfers);
      pendingView.refresh();
    }),
    vscode.workspace.registerFileSystemProvider('sftp', fsProvider, { isCaseSensitive: true }),
    explorer.view,
  );

  registerCommands(context, {
    configs,
    creds,
    pool,
    transfer,
    explorer,
    ownership,
    pending,
    backups,
    refreshStatus: () => statusBar.update(configs, activeTransfers),
  });

  context.subscriptions.push(
    transfer.onDidChangeActivity((count) => {
      activeTransfers = count;
      statusBar.update(configs, count);
      explorer.view!.badge =
        count > 0 ? { value: count, tooltip: vscode.l10n.t('{0} active transfer(s)', count) } : undefined;
    }),
    configs.onDidChange(() => {
      ownership.clearCache();
      watchers.setup(configs.profiles);
      pending.setup(configs.profiles);
      void pendingView.setup(configs.profiles);
      statusBar.update(configs, activeTransfers);
      explorer.refresh();
    }),
    vscode.window.onDidChangeActiveTextEditor(() => statusBar.update(configs, activeTransfers)),
  );

  // Konfigurationsdatei beobachten und bei Änderungen neu laden
  const reload = (): void => {
    void pool?.disconnectAll().then(() => configs.reload());
  };
  const configWatcher = vscode.workspace.createFileSystemWatcher('**/.vscode/sftp.json');
  context.subscriptions.push(
    configWatcher,
    configWatcher.onDidCreate(reload),
    configWatcher.onDidChange(reload),
    configWatcher.onDidDelete(reload),
    vscode.workspace.onDidChangeWorkspaceFolders(reload),
  );

  // Upload bei Speichern
  context.subscriptions.push(
    vscode.workspace.onDidSaveTextDocument((document) => {
      if (document.uri.scheme !== 'file') {
        return;
      }
      pending.saved(document.uri.fsPath);
      const profile = configs.bestProfileForLocal(document.uri.fsPath);
      if (!profile || !configs.effectiveUploadOnSave(profile)) {
        return;
      }
      const rel = profile.relFromLocal(document.uri.fsPath);
      if (rel === undefined || rel === '' || profile.isIgnored(rel)) {
        return;
      }
      transfer.debouncedUpload(profile, document.uri.fsPath);
    }),
  );

  // Optional: beim Öffnen die neuere Remote-Version holen
  context.subscriptions.push(
    vscode.workspace.onDidOpenTextDocument((document) => {
      if (document.uri.scheme !== 'file' || document.isDirty) {
        return;
      }
      const profile = configs.bestProfileForLocal(document.uri.fsPath);
      if (!profile || !profile.config.downloadOnOpen) {
        return;
      }
      const rel = profile.relFromLocal(document.uri.fsPath);
      if (rel === undefined || rel === '' || profile.isIgnored(rel)) {
        return;
      }
      void (async () => {
        try {
          const sftp = await pool!.sftp(profile);
          const remotePath = profile.localToRemote(document.uri.fsPath)!;
          const remoteStats = await ops.exists(sftp, remotePath);
          if (!remoteStats || remoteStats.isDirectory()) {
            return;
          }
          const localStats = await fs.promises.stat(document.uri.fsPath);
          if (remoteStats.mtime * 1000 > localStats.mtimeMs + 1000) {
            log.info(vscode.l10n.t('Remote is newer, downloading: {0}', rel));
            await transfer.downloadFile(profile, document.uri.fsPath, false);
          }
        } catch (err) {
          log.warn(vscode.l10n.t('downloadOnOpen failed: {0}', rel), err);
        }
      })();
    }),
  );

  await configs.reload();
  log.info(vscode.l10n.t('SFTP extension activated.'));
}

export function deactivate(): void {
  void pool?.disconnectAll();
}
