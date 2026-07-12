import * as path from 'path';
import * as vscode from 'vscode';
import { ConfigManager, Profile, CONFIG_PATH } from './config';
import { Credentials } from './creds';
import { ConnectionPool } from './pool';
import { OwnershipService } from './ownership';
import { TransferService } from './transfer';
import { RemoteExplorer, RemoteNode } from './explorer';
import { log, showError } from './logger';
import * as ops from './sftpOps';

interface Deps {
  configs: ConfigManager;
  creds: Credentials;
  pool: ConnectionPool;
  transfer: TransferService;
  explorer: RemoteExplorer;
  ownership: OwnershipService;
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

async function offerCreateConfig(): Promise<void> {
  const createLabel = vscode.l10n.t('Create Configuration');
  const choice = await vscode.window.showWarningMessage(vscode.l10n.t('No SFTP configuration found.'), createLabel);
  if (choice === createLabel) {
    await vscode.commands.executeCommand('sftp.createConfig');
  }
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
  uri: vscode.Uri | undefined,
): Promise<{ profile: Profile; fsPath: string } | undefined> {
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

interface SyncMode {
  mirror: boolean;
  preview: boolean;
}

async function pickSyncMode(profile: Profile): Promise<SyncMode | undefined> {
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
    { placeHolder: vscode.l10n.t('Choose sync mode') },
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

export function registerCommands(context: vscode.ExtensionContext, deps: Deps): void {
  const { configs, creds, pool, transfer, explorer, ownership } = deps;

  const register = (command: string, handler: (...args: unknown[]) => unknown): void => {
    context.subscriptions.push(vscode.commands.registerCommand(command, handler));
  };

  // ---------- Konfiguration & Verbindung ----------

  register('sftp.createConfig', async () => {
    const folders = vscode.workspace.workspaceFolders ?? [];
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
      await vscode.workspace.fs.createDirectory(vscode.Uri.joinPath(folder.uri, '.vscode'));
      await vscode.workspace.fs.writeFile(configUri, new TextEncoder().encode(configTemplate()));
    }
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(configUri));
  });

  register('sftp.testConnection', async () => {
    const profile = await pickProfile(configs, vscode.l10n.t('Choose profile to test'));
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

  register('sftp.toggleUploadOnSave', async () => {
    const profile = await pickProfile(configs, vscode.l10n.t('Choose profile'));
    if (!profile) {
      return;
    }
    const enabled = configs.toggleUploadOnSave(profile);
    void vscode.window.showInformationMessage(
      enabled
        ? vscode.l10n.t('Upload on Save for "{0}": enabled (for this session).', profile.displayName)
        : vscode.l10n.t('Upload on Save for "{0}": disabled (for this session).', profile.displayName),
    );
  });

  // ---------- Übertragungen (lokale Dateien/Ordner) ----------

  register('sftp.uploadFile', async (arg) => {
    const target = await resolveLocalTarget(configs, arg instanceof vscode.Uri ? arg : undefined);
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
    const target = await resolveLocalTarget(configs, arg instanceof vscode.Uri ? arg : undefined);
    if (!target) {
      return;
    }
    await transfer.uploadDir(target.profile, target.fsPath);
  });

  register('sftp.downloadFile', async (arg) => {
    const target = await resolveLocalTarget(configs, arg instanceof vscode.Uri ? arg : undefined);
    if (!target) {
      return;
    }
    await transfer.downloadFile(target.profile, target.fsPath);
  });

  register('sftp.downloadFolder', async (arg) => {
    const target = await resolveLocalTarget(configs, arg instanceof vscode.Uri ? arg : undefined);
    if (!target) {
      return;
    }
    await transfer.downloadDir(target.profile, target.fsPath);
  });

  register('sftp.deleteRemote', async (arg) => {
    const target = await resolveLocalTarget(configs, arg instanceof vscode.Uri ? arg : undefined);
    if (!target) {
      return;
    }
    const rel = target.profile.relFromLocal(target.fsPath) ?? target.fsPath;
    const deleteLabel = vscode.l10n.t('Delete');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Delete the remote counterpart of "{0}" on {1}?', rel, target.profile.config.host),
      { modal: true },
      deleteLabel,
    );
    if (choice !== deleteLabel) {
      return;
    }
    await transfer.deleteRemoteForLocal(target.profile, target.fsPath, true);
    explorer.refresh();
  });

  // ---------- Sync ----------

  register('sftp.syncLocalToRemote', async () => {
    const profile = await pickProfile(configs, vscode.l10n.t('Profile for Sync: Local → Remote'));
    if (!profile) {
      return;
    }
    const mode = await pickSyncMode(profile);
    if (mode === undefined) {
      return;
    }
    await transfer.syncLocalToRemote(profile, mode.mirror, mode.preview);
    explorer.refresh();
  });

  register('sftp.syncRemoteToLocal', async () => {
    const profile = await pickProfile(configs, vscode.l10n.t('Profile for Sync: Remote → Local'));
    if (!profile) {
      return;
    }
    const mode = await pickSyncMode(profile);
    if (mode === undefined) {
      return;
    }
    await transfer.syncRemoteToLocal(profile, mode.mirror, mode.preview);
  });

  register('sftp.syncBoth', async () => {
    const profile = await pickProfile(configs, vscode.l10n.t('Profile for two-way sync'));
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
    } else {
      const target = await resolveLocalTarget(configs, arg instanceof vscode.Uri ? arg : undefined);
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
    const items: Array<vscode.QuickPickItem & { command: string }> = [
      { label: `$(cloud-upload) ${vscode.l10n.t('Upload active file')}`, command: 'sftp.uploadFile' },
      { label: `$(cloud-download) ${vscode.l10n.t('Download active file')}`, command: 'sftp.downloadFile' },
      { label: `$(diff) ${vscode.l10n.t('Compare active file with remote')}`, command: 'sftp.diff' },
      { label: `$(arrow-right) ${vscode.l10n.t('Sync: Local → Remote')}`, command: 'sftp.syncLocalToRemote' },
      { label: `$(arrow-left) ${vscode.l10n.t('Sync: Remote → Local')}`, command: 'sftp.syncRemoteToLocal' },
      { label: `$(arrow-swap) ${vscode.l10n.t('Sync: Both directions')}`, command: 'sftp.syncBoth' },
      { label: `$(save) ${vscode.l10n.t('Toggle upload on save')}`, command: 'sftp.toggleUploadOnSave' },
      { label: `$(plug) ${vscode.l10n.t('Test connection')}`, command: 'sftp.testConnection' },
      { label: `$(account) ${vscode.l10n.t('Switch profile')}`, command: 'sftp.switchProfile' },
      { label: `$(stop-circle) ${vscode.l10n.t('Cancel transfers')}`, command: 'sftp.cancelTransfers' },
      { label: `$(debug-disconnect) ${vscode.l10n.t('Disconnect')}`, command: 'sftp.disconnect' },
      { label: `$(output) ${vscode.l10n.t('Show Log')}`, command: 'sftp.showLog' },
    ];
    const picked = await vscode.window.showQuickPick(items, { placeHolder: 'SFTP' });
    if (picked) {
      await vscode.commands.executeCommand(picked.command);
    }
  });

  // ---------- Remote-Explorer ----------

  register('sftpExplorer.refresh', () => explorer.refresh());

  register('sftpExplorer.download', async (arg) => {
    if (!isRemoteNode(arg)) {
      return;
    }
    const rel = arg.profile.relFromRemote(arg.path);
    if (rel === undefined) {
      void vscode.window.showWarningMessage(vscode.l10n.t('Path is outside the configured remotePath.'));
      return;
    }
    if (arg.isDir) {
      await transfer.downloadDirRel(arg.profile, rel);
    } else {
      await transfer.downloadFileRel(arg.profile, rel);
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
    for (const uri of uris) {
      await transfer.uploadExternal(arg.profile, uri.fsPath, targetDir);
    }
    explorer.refresh(arg.isDir ? arg : arg.parent);
  });

  register('sftpExplorer.delete', async (arg) => {
    if (!isRemoteNode(arg)) {
      return;
    }
    const deleteLabel = vscode.l10n.t('Delete');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t('Delete "{0}" on {1}?', arg.path, arg.profile.config.host),
      { modal: true },
      deleteLabel,
    );
    if (choice !== deleteLabel) {
      return;
    }
    try {
      const sftp = await pool.sftp(arg.profile);
      await ops.rmrf(sftp, arg.path);
      log.info(vscode.l10n.t('Remote deleted: {0}', arg.path));
      explorer.refresh(arg.parent);
    } catch (err) {
      void showError(vscode.l10n.t('Delete failed: {0}', arg.path), err);
    }
  });

  register('sftpExplorer.rename', async (arg) => {
    if (!isRemoteNode(arg)) {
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
    try {
      const sftp = await pool.sftp(arg.profile);
      await ops.chmod(sftp, arg.path, parseInt(input, 8));
      void vscode.window.showInformationMessage(vscode.l10n.t('Permissions set: {0} for {1}', input, arg.path));
    } catch (err) {
      void showError(vscode.l10n.t('chmod failed: {0}', arg.path), err);
    }
  });

  register('sftpExplorer.copyPath', async (arg) => {
    if (!isRemoteNode(arg)) {
      return;
    }
    await vscode.env.clipboard.writeText(arg.path);
    vscode.window.setStatusBarMessage(`$(clippy) ${vscode.l10n.t('Remote path copied: {0}', arg.path)}`, 3000);
  });
}
