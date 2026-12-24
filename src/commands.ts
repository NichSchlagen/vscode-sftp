import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigManager, Profile, CONFIG_PATH, localFolders } from './config';
import { Credentials } from './creds';
import { ConnectionPool } from './pool';
import { OwnershipService } from './ownership';
import { TransferService } from './transfer';
import { PendingUploads } from './pending';
import { PendingNode } from './pendingView';
import { Backup, Backups } from './backup';
import { RemoteExplorer, RemoteNode } from './explorer';
import { confirmGuarded, guardReason } from './guard';
import { log, showError } from './logger';
import * as ops from './sftpOps';
import { listSshConfigHosts } from './sshConfig';
import { openSshTerminal } from './terminal';

interface Deps {
  configs: ConfigManager;
  creds: Credentials;
  pool: ConnectionPool;
  transfer: TransferService;
  explorer: RemoteExplorer;
  ownership: OwnershipService;
  pending: PendingUploads;
  backups: Backups;
  refreshStatus: () => void;
}

function configTemplate(): string {
  return vscode.l10n.t(`{
  // SFTP configuration – IntelliSense shows all options (Ctrl+Space).
  "name": "My Server",
  "host": "example.com",
  "port": 22,
  "username": "user",
  // Authentication: omit "password" → securely prompted on connect.
  // Alternative: "privateKeyPath": "~/.ssh/id_ed25519" or "agent": true
  "remotePath": "/var/www/html",
  "uploadOnSave": true,
  // "useTempFile": true,                // upload atomically (temp file + rename)
  // Elevate to root after login as a regular user (requires sudo on the server):
  // "sudo": true,                       // NOPASSWD sudo
  // "sudo": { "password": true },       // prompt for the sudo password
  // "owner": "www-data", "group": "www-data",
  "ignore": [".git", ".vscode", "node_modules"]
}
`);
}

/** Fragt nach Host (aus ~/.ssh/config oder manuell) und Remote-Pfad; undefined = abgebrochen. */
async function configWizard(): Promise<string | undefined> {
  const hosts = listSshConfigHosts();
  type HostItem = vscode.QuickPickItem & { alias?: string };
  const items: HostItem[] = [
    { label: `$(file-code) ${vscode.l10n.t('Empty template')}`, detail: vscode.l10n.t('Fill in host, user and path yourself.') },
  ];
  if (hosts.length > 0) {
    items.push({ label: '~/.ssh/config', kind: vscode.QuickPickItemKind.Separator });
    items.push(...hosts.map((alias) => ({ label: `$(server) ${alias}`, alias })));
  }
  const picked =
    hosts.length > 0
      ? await vscode.window.showQuickPick(items, {
          title: vscode.l10n.t('New SFTP configuration (1/2)'),
          placeHolder: vscode.l10n.t('Choose a host from ~/.ssh/config or start with a template'),
        })
      : items[0];
  if (!picked) {
    return undefined;
  }
  if (!picked.alias) {
    return configTemplate();
  }
  const remotePath = await vscode.window.showInputBox({
    title: vscode.l10n.t('New SFTP configuration (2/2)'),
    prompt: vscode.l10n.t('Remote directory on {0}', picked.alias),
    value: '/var/www/html',
    validateInput: (value) => (value.startsWith('/') ? undefined : vscode.l10n.t('Please enter an absolute path.')),
  });
  if (!remotePath) {
    return undefined;
  }
  const config = {
    name: picked.alias,
    sshConfigHost: picked.alias,
    remotePath,
    uploadOnSave: true,
    ignore: ['.git', '.vscode', 'node_modules'],
  };
  return JSON.stringify(config, null, 2) + '\n';
}

async function offerCreateConfig(): Promise<void> {
  const createLabel = vscode.l10n.t('Create Configuration');
  const choice = await vscode.window.showWarningMessage(vscode.l10n.t('No SFTP configuration found.'), createLabel);
  if (choice === createLabel) {
    await vscode.commands.executeCommand('sftp.createConfig');
  }
}

/** The profile the open file belongs to; undefined if it belongs to none, or to several alike. */
export function profileOfEditor(configs: ConfigManager): Profile | undefined {
  const uri = vscode.window.activeTextEditor?.document.uri;
  if (uri?.scheme === 'sftp') {
    return configs.getProfile(uri.authority);
  }
  const best = uri?.scheme === 'file' ? configs.bestProfileForLocal(uri.fsPath) : undefined;
  return configs.profiles.some((profile) => profile !== best && profile.localRoot === best?.localRoot) ? undefined : best;
}

/** The profile a view's entry belongs to, else that of the open file, else the user is asked. */
async function chooseProfile(configs: ConfigManager, arg: unknown, placeHolder: string): Promise<Profile | undefined> {
  const profile = (arg as { profile?: unknown } | undefined)?.profile;
  return profile instanceof Profile ? profile : (profileOfEditor(configs) ?? pickProfile(configs, placeHolder));
}

async function pickProfile(configs: ConfigManager, placeHolder: string): Promise<Profile | undefined> {
  const profiles = configs.profiles;
  if (profiles.length === 0) {
    void offerCreateConfig();
    return undefined;
  }
  if (profiles.length === 1) {
    return profiles[0];
  }
  const picked = await vscode.window.showQuickPick(
    profiles.map((profile) => ({
      label: profile.displayName,
      description: `${profile.config.username}@${profile.config.host} · ${profile.config.remotePath}`,
      profile,
    })),
    { placeHolder },
  );
  return picked?.profile;
}

async function resolveLocalTarget(
  configs: ConfigManager,
  arg: unknown,
): Promise<{ profile: Profile; fsPath: string } | undefined> {
  const { profile: owner, rel } = (arg ?? {}) as Partial<PendingNode>;
  if (owner instanceof Profile && rel !== undefined) {
    return { profile: owner, fsPath: path.join(owner.localRoot, ...rel.split('/')) };
  }
  const uri = arg instanceof vscode.Uri ? arg : undefined;
  const target = uri ?? vscode.window.activeTextEditor?.document.uri;
  if (!target || target.scheme !== 'file') {
    void vscode.window.showWarningMessage(vscode.l10n.t('No local file selected.'));
    return undefined;
  }
  const profile = configs.bestProfileForLocal(target.fsPath);
  if (!profile) {
    void offerCreateConfig();
    return undefined;
  }
  return { profile, fsPath: target.fsPath };
}

/** Lists the kept versions; the button compares with the server, or opens a deleted file. */
async function pickBackup(profile: Profile, backups: Backups): Promise<Backup | undefined> {
  const list = await backups.list(profile);
  if (list.length === 0) {
    void vscode.window.showInformationMessage(vscode.l10n.t('No backups of files on {0} yet.', profile.config.host));
    return undefined;
  }
  type BackupItem = vscode.QuickPickItem & { backup: Backup };
  const compare = { iconPath: new vscode.ThemeIcon('diff'), tooltip: vscode.l10n.t('Compare with remote') };
  const open = { iconPath: new vscode.ThemeIcon('go-to-file'), tooltip: vscode.l10n.t('Open') };
  const qp = vscode.window.createQuickPick<BackupItem>();
  qp.title = vscode.l10n.t('Restore a backup on {0}', profile.displayName);
  qp.placeholder = vscode.l10n.t('Choose the version to put back on the server');
  qp.matchOnDescription = true;
  qp.ignoreFocusOut = true;
  qp.items = list.map((backup) => {
    const what = backup.reason === 'delete' ? vscode.l10n.t('deleted') : vscode.l10n.t('overwritten');
    return {
      label: path.posix.basename(backup.path),
      description: `${path.posix.dirname(backup.path)} · ${new Date(backup.time).toLocaleString()} · ${what}`,
      backup,
      buttons: [backup.reason === 'delete' ? open : compare],
    };
  });
  return new Promise((resolve) => {
    qp.onDidTriggerItemButton(({ item: { backup } }) => {
      const kept = vscode.Uri.file(backups.file(backup));
      const options = { preview: true, preserveFocus: true };
      if (backup.reason === 'delete') {
        void vscode.commands.executeCommand('vscode.open', kept, options);
      } else {
        const title = vscode.l10n.t('{0}: Backup ↔ Remote', path.posix.basename(backup.path));
        void vscode.commands.executeCommand('vscode.diff', kept, profile.remoteUri(backup.path), title, options);
      }
    });
    qp.onDidAccept(() => {
      resolve(qp.selectedItems[0]?.backup);
      qp.hide();
    });
    qp.onDidHide(() => {
      resolve(undefined);
      qp.dispose();
    });
    qp.show();
  });
}

interface SyncMode {
  mirror: boolean;
  preview: boolean;
}

async function pickSyncMode(profile: Profile, title: string): Promise<SyncMode | undefined> {
  const picked = await vscode.window.showQuickPick(
    [
      {
        label: `$(arrow-swap) ${vscode.l10n.t('Transfer only')}`,
        detail: vscode.l10n.t('Transfer new and changed files, delete nothing.'),
        mode: { mirror: false, preview: false },
      },
      {
        label: `$(eye) ${vscode.l10n.t('Preview, then transfer')}`,
        detail: vscode.l10n.t('Show what will be transferred first, then confirm.'),
        mode: { mirror: false, preview: true },
      },
      {
        label: `$(trash) ${vscode.l10n.t('Mirror (with preview)')}`,
        detail: vscode.l10n.t('Also delete files on the target side that are missing on the source side.'),
        mode: { mirror: true, preview: true },
      },
    ],
    { title, placeHolder: vscode.l10n.t('Choose sync mode') },
  );
  if (!picked) {
    return undefined;
  }
  // Bei aktivem confirmSync immer Vorschau erzwingen.
  return { mirror: picked.mode.mirror, preview: picked.mode.preview || profile.config.confirmSync };
}

function isRemoteNode(arg: unknown): arg is RemoteNode {
  return (
    typeof arg === 'object' &&
    arg !== null &&
    'profile' in arg &&
    'path' in arg &&
    typeof (arg as RemoteNode).path === 'string'
  );
}

/** Bei Mehrfachauswahl übergibt VS Code (geklicktes Element, alle gewählten); per Tastenkürzel kommt nichts. */
function nodesOf(arg: unknown, all: unknown, explorer: RemoteExplorer): RemoteNode[] {
  if (Array.isArray(all) && all.length > 0) {
    return all.filter(isRemoteNode);
  }
  if (isRemoteNode(arg)) {
    return [arg];
  }
  return [...(explorer.view?.selection ?? [])];
}

export function registerCommands(context: vscode.ExtensionContext, deps: Deps): void {
  const { configs, creds, pool, transfer, explorer, ownership, pending, backups, refreshStatus } = deps;

  const register = (command: string, handler: (...args: unknown[]) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(command, handler));
  };

  // ---------- Konfiguration & Verbindung ----------

  register('sftp.createConfig', async () => {
    const folders = localFolders();
    if (folders.length === 0) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Please open a folder first.'));
      return;
    }
    let folder = folders[0];
    if (folders.length > 1) {
      const picked = await vscode.window.showQuickPick(
        folders.map((f) => ({ label: f.name, folder: f })),
        { placeHolder: vscode.l10n.t('Choose the project folder for the configuration') },
      );
      if (!picked) {
        return;
      }
      folder = picked.folder;
    }
    const configUri = vscode.Uri.joinPath(folder.uri, CONFIG_PATH);
    try {
      await vscode.workspace.fs.stat(configUri);
    } catch {
      const content = await configWizard();
      if (content === undefined) {
        return;
      }
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folder.uri, '.vscode'));
      await vscode.workspace.fs.writeFile(configUri, new TextEncoder().encode(content));
    }
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(configUri));
  });

  register('sftp.testConnection', async (arg) => {
    const profile = await chooseProfile(configs, arg, vscode.l10n.t('Choose profile to test'));
    if (!profile) {
      return;
    }
    await vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: vscode.l10n.t('Testing connection to {0} …', profile.config.host),
      },
      async () => {
        try {
          const sftp = await pool.sftp(profile);
          const stats = await ops.exists(sftp, profile.config.remotePath);
          const elevated = profile.config.sudo
            ? vscode.l10n.t(' (elevated to {0})', profile.config.sudo.user)
            : '';
          if (stats?.isDirectory()) {
            void vscode.window.showInformationMessage(
              vscode.l10n.t(
                'Connection OK{0}: {1}@{2} – {3} exists.',
                elevated,
                profile.config.username,
                profile.config.host,
                profile.config.remotePath,
              ),
            );
          } else {
            void vscode.window.showWarningMessage(
              stats
                ? vscode.l10n.t(
                    'Connection OK, but remotePath does not exist as a directory: {0}',
                    profile.config.remotePath,
                  )
                : vscode.l10n.t('Connection OK, but remotePath does not exist: {0}', profile.config.remotePath),
            );
          }
        } catch (err) {
          void showError(vscode.l10n.t('Connection to {0} failed', profile.config.host), err);
        }
      },
    );
  });

  register('sftp.switchProfile', () => configs.switchProfile());

  register('sftp.disconnect', async () => {
    await pool.disconnectAll();
    void vscode.window.showInformationMessage(vscode.l10n.t('All SFTP connections closed.'));
  });

  register('sftp.cancelTransfers', () => transfer.cancelAll());

  register('sftp.clearPasswords', async () => {
    await creds.clearAll();
    void vscode.window.showInformationMessage(vscode.l10n.t('Saved SFTP passwords cleared.'));
  });

  register('sftp.showLog', () => log.show());

  register('sftp.openTerminal', async (arg) => {
    const profile = await chooseProfile(configs, arg, vscode.l10n.t('Choose profile'));
    if (!profile) {
      return;
    }
    const cwd = isRemoteNode(arg) ? (arg.isDir ? arg.path : path.posix.dirname(arg.path)) : profile.config.remotePath;
    openSshTerminal(pool, profile, cwd);
  });

  register('sftp.toggleUploadOnSave', async (arg) => {
    const profile = await chooseProfile(configs, arg, vscode.l10n.t('Choose profile'));
    if (!profile) {
      return;
    }
    if (profile.config.protected) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('"{0}" is protected: nothing is uploaded on save.', profile.displayName),
      );
      return;
    }
    const enabled = configs.toggleUploadOnSave(profile);
    refreshStatus();
    void vscode.window.showInformationMessage(
      enabled
        ? vscode.l10n.t('Upload on Save for "{0}": enabled (for this session).', profile.displayName)
        : vscode.l10n.t('Upload on Save for "{0}": disabled (for this session).', profile.displayName),
    );
  });

  // ---------- Übertragungen (lokale Dateien/Ordner) ----------

  register('sftp.uploadFile', async (arg) => {
    const target = await resolveLocalTarget(configs, arg);
    if (!target) {
      return;
    }
    const stats = await vscode.workspace.fs.stat(vscode.Uri.file(target.fsPath));
    if (stats.type === vscode.FileType.Directory) {
      await transfer.uploadDir(target.profile, target.fsPath);
    } else {
      await transfer.uploadFile(target.profile, target.fsPath);
    }
  });

  register('sftp.uploadFolder', async (arg) => {
    const target = await resolveLocalTarget(configs, arg);
    if (!target) {
      return;
    }
    await transfer.uploadDir(target.profile, target.fsPath);
  });

  register('sftp.downloadFile', async (arg) => {
    const target = await resolveLocalTarget(configs, arg);
    if (!target) {
      return;
    }
    await transfer.downloadFile(target.profile, target.fsPath);
  });

  register('sftp.downloadFolder', async (arg) => {
    const target = await resolveLocalTarget(configs, arg);
    if (!target) {
      return;
    }
    await transfer.downloadDir(target.profile, target.fsPath);
  });

  register('sftp.deleteRemote', async (arg) => {
    const target = await resolveLocalTarget(configs, arg);
    if (!target) {
      return;
    }
    const rel = target.profile.relFromLocal(target.fsPath) ?? target.fsPath;
    const deleteLabel = vscode.l10n.t('Delete');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Delete the remote counterpart of "{0}" on {1}?', rel, target.profile.config.host),
      { modal: true, detail: await guardReason(target.profile) },
      deleteLabel,
    );
    if (choice !== deleteLabel) {
      return;
    }
    await transfer.deleteRemoteForLocal(target.profile, target.fsPath);
    explorer.refresh();
  });

  // ---------- Sync ----------

  register('sftp.uploadChanged', async (arg) => {
    const profile = await chooseProfile(configs, arg, vscode.l10n.t('Choose profile'));
    if (!profile) {
      return;
    }
    await transfer.uploadChanged(profile);
    explorer.refresh();
  });

  register('sftp.restoreBackup', async (arg) => {
    const profile = await chooseProfile(configs, arg, vscode.l10n.t('Choose profile'));
    const backup = profile && (await pickBackup(profile, backups));
    if (!profile || !backup) {
      return;
    }
    await transfer.restore(profile, backup);
    explorer.refresh();
  });

  register('sftp.syncLocalToRemote', async (arg) => {
    const profile = await chooseProfile(configs, arg, vscode.l10n.t('Profile for Sync: Local → Remote'));
    if (!profile) {
      return;
    }
    const mode = await pickSyncMode(profile, vscode.l10n.t('Sync: Local → Remote ({0})', profile.displayName));
    if (mode === undefined) {
      return;
    }
    await transfer.syncLocalToRemote(profile, mode.mirror, mode.preview);
    explorer.refresh();
  });

  register('sftp.syncRemoteToLocal', async (arg) => {
    const profile = await chooseProfile(configs, arg, vscode.l10n.t('Profile for Sync: Remote → Local'));
    if (!profile) {
      return;
    }
    const mode = await pickSyncMode(profile, vscode.l10n.t('Sync: Remote → Local ({0})', profile.displayName));
    if (mode === undefined) {
      return;
    }
    await transfer.syncRemoteToLocal(profile, mode.mirror, mode.preview);
  });

  register('sftp.syncBoth', async (arg) => {
    const profile = isRemoteNode(arg) ? arg.profile : await pickProfile(configs, vscode.l10n.t('Profile for two-way sync'));
    if (!profile) {
      return;
    }
    await transfer.syncBoth(profile, profile.config.confirmSync);
    explorer.refresh();
  });

  // ---------- Diff ----------

  register('sftp.diff', async (arg) => {
    let profile: Profile;
    let rel: string;
    if (isRemoteNode(arg)) {
      profile = arg.profile;
      const remoteRel = profile.relFromRemote(arg.path);
      if (remoteRel === undefined) {
        void vscode.window.showWarningMessage(vscode.l10n.t('Path is outside the configured remotePath.'));
        return;
      }
      rel = remoteRel;
    } else if (
      (arg instanceof vscode.Uri ? arg : arg ? undefined : vscode.window.activeTextEditor?.document.uri)?.scheme === 'sftp'
    ) {
      const uri = arg instanceof vscode.Uri ? arg : vscode.window.activeTextEditor!.document.uri;
      const owner = configs.getProfile(uri.authority);
      const remoteRel = owner?.relFromRemote(uri.path);
      if (!owner || remoteRel === undefined) {
        void vscode.window.showWarningMessage(vscode.l10n.t('Path is outside the configured remotePath.'));
        return;
      }
      profile = owner;
      rel = remoteRel;
    } else {
      const target = await resolveLocalTarget(configs, arg);
      if (!target) {
        return;
      }
      profile = target.profile;
      const localRel = profile.relFromLocal(target.fsPath);
      if (localRel === undefined || localRel === '') {
        void vscode.window.showWarningMessage(vscode.l10n.t('File is outside the SFTP context.'));
        return;
      }
      rel = localRel;
    }
    const remotePath = path.posix.join(profile.config.remotePath, rel);
    const localPath = path.join(profile.localRoot, ...rel.split('/'));
    try {
      const sftp = await pool.sftp(profile);
      if (!(await ops.exists(sftp, remotePath))) {
        void vscode.window.showWarningMessage(vscode.l10n.t('Remote file does not exist: {0}', remotePath));
        return;
      }
    } catch (err) {
      void showError(vscode.l10n.t('Diff failed'), err);
      return;
    }
    await vscode.commands.executeCommand(
      'vscode.diff',
      profile.remoteUri(remotePath),
      vscode.Uri.file(localPath),
      vscode.l10n.t('{0}: Remote ↔ Local', path.posix.basename(rel)),
    );
  });

  // ---------- Schnellmenü (Statusleiste) ----------

  register('sftp.showMenu', async () => {
    type MenuItem = vscode.QuickPickItem & { command?: string };
    const sep = (label: string): MenuItem => ({ label, kind: vscode.QuickPickItemKind.Separator });
    const uri = vscode.window.activeTextEditor?.document.uri;
    const fileProfile = uri?.scheme === 'file' ? configs.bestProfileForLocal(uri.fsPath) : undefined;
    const saveProfile = fileProfile ?? (configs.profiles.length === 1 ? configs.profiles[0] : undefined);
    const target = profileOfEditor(configs);
    const waiting = (target ? [target] : configs.profiles).reduce((n, profile) => n + pending.count(profile), 0);
    const items: MenuItem[] = [];
    if (fileProfile && uri) {
      items.push(
        sep(path.basename(uri.fsPath)),
        { label: `$(cloud-upload) ${vscode.l10n.t('Upload active file')}`, command: 'sftp.uploadFile' },
        { label: `$(cloud-download) ${vscode.l10n.t('Download active file')}`, command: 'sftp.downloadFile' },
        { label: `$(diff) ${vscode.l10n.t('Compare active file with remote')}`, command: 'sftp.diff' },
      );
    } else if (uri?.scheme === 'sftp') {
      items.push(sep(path.posix.basename(uri.path)), {
        label: `$(diff) ${vscode.l10n.t('Compare with local')}`,
        command: 'sftp.diff',
      });
    }
    items.push(
      sep(vscode.l10n.t('Sync')),
      {
        label: `$(arrow-up) ${vscode.l10n.t('Upload changed files')}`,
        description: waiting > 0 ? vscode.l10n.t('{0} file(s) not uploaded yet', waiting) : undefined,
        command: 'sftp.uploadChanged',
      },
      { label: `$(arrow-right) ${vscode.l10n.t('Sync: Local → Remote')}`, command: 'sftp.syncLocalToRemote' },
      { label: `$(arrow-left) ${vscode.l10n.t('Sync: Remote → Local')}`, command: 'sftp.syncRemoteToLocal' },
      { label: `$(arrow-swap) ${vscode.l10n.t('Sync: Both directions')}`, command: 'sftp.syncBoth' },
      { label: `$(history) ${vscode.l10n.t('Restore a backup')}`, command: 'sftp.restoreBackup' },
      sep(vscode.l10n.t('Connection')),
      {
        label: `$(save) ${vscode.l10n.t('Toggle upload on save')}`,
        description: saveProfile
          ? configs.effectiveUploadOnSave(saveProfile)
            ? vscode.l10n.t('Upload on Save: on')
            : vscode.l10n.t('Upload on Save: off')
          : undefined,
        command: 'sftp.toggleUploadOnSave',
      },
      { label: `$(plug) ${vscode.l10n.t('Test connection')}`, command: 'sftp.testConnection' },
      { label: `$(terminal) ${vscode.l10n.t('Open SSH terminal')}`, command: 'sftp.openTerminal' },
      { label: `$(account) ${vscode.l10n.t('Switch profile')}`, command: 'sftp.switchProfile' },
      { label: `$(gear) ${vscode.l10n.t('Open configuration')}`, command: 'sftp.openConfig' },
      { label: `$(debug-disconnect) ${vscode.l10n.t('Disconnect')}`, command: 'sftp.disconnect' },
      sep(''),
      { label: `$(stop-circle) ${vscode.l10n.t('Cancel transfers')}`, command: 'sftp.cancelTransfers' },
      { label: `$(output) ${vscode.l10n.t('Show Log')}`, command: 'sftp.showLog' },
    );
    const picked = await vscode.window.showQuickPick(items, { title: 'SFTP', placeHolder: vscode.l10n.t('What do you want to do?') });
    if (picked?.command) {
      await vscode.commands.executeCommand(picked.command);
    }
  });

  // ---------- Remote-Explorer ----------

  register('sftpExplorer.refresh', () => explorer.refresh());

  register('sftpExplorer.download', async (arg, all) => {
    for (const node of nodesOf(arg, all, explorer)) {
      const rel = node.profile.relFromRemote(node.path);
      if (rel === undefined) {
        void vscode.window.showWarningMessage(vscode.l10n.t('Path is outside the configured remotePath.'));
        continue;
      }
      if (node.isDir) {
        await transfer.downloadDirRel(node.profile, rel);
      } else {
        await transfer.downloadFileRel(node.profile, rel);
      }
    }
  });

  register('sftpExplorer.uploadHere', async (arg) => {
    if (!isRemoteNode(arg)) {
      return;
    }
    const uris = await vscode.window.showOpenDialog({
      canSelectMany: true,
      canSelectFolders: true,
      canSelectFiles: true,
      openLabel: vscode.l10n.t('Upload'),
    });
    if (!uris || uris.length === 0) {
      return;
    }
    const targetDir = arg.isDir ? arg.path : path.posix.dirname(arg.path);
    if (!(await confirmGuarded(arg.profile, vscode.l10n.t('Upload to {0}', targetDir)))) {
      return;
    }
    for (const uri of uris) {
      await transfer.uploadExternal(arg.profile, uri.fsPath, targetDir);
    }
    explorer.refresh(arg.isDir ? arg : arg.parent);
  });

  register('sftpExplorer.delete', async (arg, all) => {
    const nodes = nodesOf(arg, all, explorer).filter((node) => !node.isRoot);
    if (nodes.length === 0) {
      return;
    }
    const reasons = await Promise.all([...new Set(nodes.map((node) => node.profile))].map(guardReason));
    const listed = nodes.length > 1 ? nodes.map((node) => node.path) : [];
    const deleteLabel = vscode.l10n.t('Delete');
    const choice = await vscode.window.showWarningMessage(
      nodes.length === 1
        ? vscode.l10n.t('Delete "{0}" on {1}?', nodes[0].path, nodes[0].profile.config.host)
        : vscode.l10n.t('Delete {0} items on the server?', nodes.length),
      { modal: true, detail: [...reasons, ...listed].filter(Boolean).join('\n') || undefined },
      deleteLabel,
    );
    if (choice !== deleteLabel) {
      return;
    }
    for (const node of nodes) {
      try {
        const sftp = await pool.sftp(node.profile);
        if (!(await backups.keep(sftp, node.profile, [{ path: node.path, reason: 'delete' }]))) {
          continue;
        }
        await ops.rmrf(sftp, node.path);
        log.info(vscode.l10n.t('Remote deleted: {0}', node.path));
      } catch (err) {
        void showError(vscode.l10n.t('Delete failed: {0}', node.path), err);
      }
    }
    // Eltern einzeln aktualisieren wäre feiner; bei Mehrfachauswahl über Ebenen hinweg ist der Gesamt-Refresh korrekt.
    explorer.refresh(nodes.length === 1 ? nodes[0].parent : undefined);
  });

  register('sftpExplorer.rename', async (arg0) => {
    const arg = nodesOf(arg0, undefined, explorer)[0];
    if (!arg || arg.isRoot) {
      return;
    }
    const newName = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('New name'),
      value: arg.name,
      validateInput: (value) => (!value || value.includes('/') ? vscode.l10n.t('Invalid name.') : undefined),
    });
    if (!newName || newName === arg.name) {
      return;
    }
    if (!(await confirmGuarded(arg.profile, vscode.l10n.t('Rename {0}', arg.path)))) {
      return;
    }
    try {
      const sftp = await pool.sftp(arg.profile);
      await ops.rename(sftp, arg.path, path.posix.join(path.posix.dirname(arg.path), newName));
      explorer.refresh(arg.parent);
    } catch (err) {
      void showError(vscode.l10n.t('Rename failed: {0}', arg.path), err);
    }
  });

  register('sftpExplorer.newFile', async (arg) => {
    if (!isRemoteNode(arg) || !arg.isDir) {
      return;
    }
    const name = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('Name of the new file'),
      validateInput: (value) => (!value || value.includes('/') ? vscode.l10n.t('Invalid name.') : undefined),
    });
    if (!name) {
      return;
    }
    const remotePath = path.posix.join(arg.path, name);
    if (!(await confirmGuarded(arg.profile, vscode.l10n.t('Create {0}', remotePath)))) {
      return;
    }
    try {
      const sftp = await pool.sftp(arg.profile);
      if (await ops.exists(sftp, remotePath)) {
        void vscode.window.showWarningMessage(vscode.l10n.t('Already exists: {0}', remotePath));
        return;
      }
      await ops.writeFile(sftp, remotePath, Buffer.alloc(0));
      await ownership.apply(sftp, arg.profile, remotePath);
      explorer.refresh(arg);
      await vscode.commands.executeCommand('vscode.open', arg.profile.remoteUri(remotePath));
    } catch (err) {
      void showError(vscode.l10n.t('Could not create file: {0}', remotePath), err);
    }
  });

  register('sftpExplorer.newFolder', async (arg) => {
    if (!isRemoteNode(arg) || !arg.isDir) {
      return;
    }
    const name = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('Name of the new folder'),
      validateInput: (value) => (!value || value.includes('/') ? vscode.l10n.t('Invalid name.') : undefined),
    });
    if (!name) {
      return;
    }
    if (!(await confirmGuarded(arg.profile, vscode.l10n.t('Create {0}', path.posix.join(arg.path, name))))) {
      return;
    }
    try {
      const sftp = await pool.sftp(arg.profile);
      await ops.mkdirs(sftp, path.posix.join(arg.path, name), (created) =>
        ownership.apply(sftp, arg.profile, created),
      );
      explorer.refresh(arg);
    } catch (err) {
      void showError(vscode.l10n.t('Could not create folder'), err);
    }
  });

  register('sftpExplorer.chmod', async (arg) => {
    if (!isRemoteNode(arg)) {
      return;
    }
    const input = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('New permissions for {0} (octal, e.g. 644 or 755)', arg.path),
      validateInput: (value) => (/^[0-7]{3,4}$/.test(value) ? undefined : vscode.l10n.t('Please enter octal, e.g. 644.')),
    });
    if (!input) {
      return;
    }
    if (!(await confirmGuarded(arg.profile, vscode.l10n.t('Change permissions of {0}', arg.path)))) {
      return;
    }
    try {
      const sftp = await pool.sftp(arg.profile);
      await ops.chmod(sftp, arg.path, parseInt(input, 8));
      void vscode.window.showInformationMessage(vscode.l10n.t('Permissions set: {0} for {1}', input, arg.path));
    } catch (err) {
      void showError(vscode.l10n.t('chmod failed: {0}', arg.path), err);
    }
  });

  register('sftp.openConfig', () => vscode.commands.executeCommand('sftp.createConfig'));

  register('sftpExplorer.openInWorkspace', (arg) => {
    if (!isRemoteNode(arg) || !arg.isDir) {
      return;
    }
    const folders = vscode.workspace.workspaceFolders ?? [];
    vscode.workspace.updateWorkspaceFolders(folders.length, 0, {
      uri: arg.profile.remoteUri(arg.path),
      name: `${arg.profile.displayName}: ${arg.path}`,
    });
  });

  register('sftpExplorer.revealLocal', async (arg) => {
    if (!isRemoteNode(arg)) {
      return;
    }
    const localPath = arg.profile.remoteToLocal(arg.path);
    if (!localPath) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Path is outside the configured remotePath.'));
      return;
    }
    try {
      await vscode.workspace.fs.stat(vscode.Uri.file(localPath));
    } catch {
      void vscode.window.showInformationMessage(vscode.l10n.t('No local copy yet: {0}', localPath));
      return;
    }
    await vscode.commands.executeCommand('revealInExplorer', vscode.Uri.file(localPath));
  });

  register('sftpExplorer.copyPath', async (arg) => {
    if (!isRemoteNode(arg)) {
      return;
    }
    await vscode.env.clipboard.writeText(arg.path);
    vscode.window.setStatusBarMessage(`$(clippy) ${vscode.l10n.t('Remote path copied: {0}', arg.path)}`, 3000);
  });
}
