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

const CONFIG_TEMPLATE = `{
  // SFTP-Konfiguration – IntelliSense zeigt alle Optionen (Strg+Leertaste).
  "name": "Mein Server",
  "host": "example.com",
  "port": 22,
  "username": "benutzer",
  // Authentifizierung: "password" weglassen → sichere Abfrage beim Verbinden.
  // Alternativ: "privateKeyPath": "~/.ssh/id_ed25519" oder "agent": true
  "remotePath": "/var/www/html",
  "uploadOnSave": true,
  // "useTempFile": true,                // atomar hochladen (Temp-Datei + Umbenennen)
  // Nach Login als normaler User auf root hochstufen (setzt sudo auf dem Server voraus):
  // "sudo": true,                       // NOPASSWD-sudo
  // "sudo": { "password": true },       // sudo-Passwort abfragen
  // "owner": "www-data", "group": "www-data",
  "ignore": [".git", ".vscode", "node_modules"]
}
`;

async function offerCreateConfig(): Promise<void> {
  const choice = await vscode.window.showWarningMessage(
    'Keine SFTP-Konfiguration gefunden.',
    'Konfiguration erstellen',
  );
  if (choice === 'Konfiguration erstellen') {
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
    void vscode.window.showWarningMessage('Keine lokale Datei ausgewählt.');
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
        label: '$(arrow-swap) Nur übertragen',
        detail: 'Neue und geänderte Dateien übertragen, nichts löschen.',
        mode: { mirror: false, preview: false },
      },
      {
        label: '$(eye) Vorschau, dann übertragen',
        detail: 'Erst anzeigen, was übertragen wird, dann bestätigen.',
        mode: { mirror: false, preview: true },
      },
      {
        label: '$(trash) Spiegeln (mit Vorschau)',
        detail: 'Zusätzlich Dateien auf der Zielseite löschen, die auf der Quellseite fehlen.',
        mode: { mirror: true, preview: true },
      },
    ],
    { placeHolder: 'Sync-Modus wählen' },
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
      void vscode.window.showWarningMessage('Bitte zuerst einen Ordner öffnen.');
      return;
    }
    let folder = folders[0];
    if (folders.length > 1) {
      const picked = await vscode.window.showQuickPick(
        folders.map((f) => ({ label: f.name, folder: f })),
        { placeHolder: 'Projektordner für die Konfiguration wählen' },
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
      await vscode.workspace.fs.writeFile(configUri, new TextEncoder().encode(CONFIG_TEMPLATE));
    }
    await vscode.window.showTextDocument(await vscode.workspace.openTextDocument(configUri));
  });

  register('sftp.testConnection', async () => {
    const profile = await pickProfile(configs, 'Profil zum Testen wählen');
    if (!profile) {
      return;
    }
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Teste Verbindung zu ${profile.config.host} …` },
      async () => {
        try {
          const sftp = await pool.sftp(profile);
          const stats = await ops.exists(sftp, profile.config.remotePath);
          const elevated = profile.config.sudo ? ` (hochgestuft auf ${profile.config.sudo.user})` : '';
          if (stats?.isDirectory()) {
            void vscode.window.showInformationMessage(
              `Verbindung OK${elevated}: ${profile.config.username}@${profile.config.host} – ${profile.config.remotePath} vorhanden.`,
            );
          } else {
            void vscode.window.showWarningMessage(
              `Verbindung OK, aber remotePath existiert nicht${stats ? ' als Verzeichnis' : ''}: ${profile.config.remotePath}`,
            );
          }
        } catch (err) {
          void showError(`Verbindung zu ${profile.config.host} fehlgeschlagen`, err);
        }
      },
    );
  });

  register('sftp.switchProfile', () => configs.switchProfile());

  register('sftp.disconnect', async () => {
    await pool.disconnectAll();
    void vscode.window.showInformationMessage('Alle SFTP-Verbindungen getrennt.');
  });

  register('sftp.cancelTransfers', () => transfer.cancelAll());

  register('sftp.clearPasswords', async () => {
    await creds.clearAll();
    void vscode.window.showInformationMessage('Gespeicherte SFTP-Passwörter gelöscht.');
  });

  register('sftp.showLog', () => log.show());

  register('sftp.toggleUploadOnSave', async () => {
    const profile = await pickProfile(configs, 'Profil wählen');
    if (!profile) {
      return;
    }
    const enabled = configs.toggleUploadOnSave(profile);
    void vscode.window.showInformationMessage(
      `Upload bei Speichern für „${profile.displayName}“: ${enabled ? 'aktiviert' : 'deaktiviert'} (für diese Sitzung).`,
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
    const choice = await vscode.window.showWarningMessage(
      `Remote-Gegenstück von „${rel}“ auf ${target.profile.config.host} löschen?`,
      { modal: true },
      'Löschen',
    );
    if (choice !== 'Löschen') {
      return;
    }
    await transfer.deleteRemoteForLocal(target.profile, target.fsPath, true);
    explorer.refresh();
  });

  // ---------- Sync ----------

  register('sftp.syncLocalToRemote', async () => {
    const profile = await pickProfile(configs, 'Profil für Sync Lokal → Remote');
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
    const profile = await pickProfile(configs, 'Profil für Sync Remote → Lokal');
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
    const profile = await pickProfile(configs, 'Profil für beidseitigen Sync');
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
        void vscode.window.showWarningMessage('Pfad liegt außerhalb des konfigurierten remotePath.');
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
        void vscode.window.showWarningMessage('Datei liegt außerhalb des SFTP-Kontexts.');
        return;
      }
      rel = localRel;
    }
    const remotePath = path.posix.join(profile.config.remotePath, rel);
    const localPath = path.join(profile.localRoot, ...rel.split('/'));
    try {
      const sftp = await pool.sftp(profile);
      if (!(await ops.exists(sftp, remotePath))) {
        void vscode.window.showWarningMessage(`Remote-Datei existiert nicht: ${remotePath}`);
        return;
      }
    } catch (err) {
      void showError('Diff fehlgeschlagen', err);
      return;
    }
    await vscode.commands.executeCommand(
      'vscode.diff',
      profile.remoteUri(remotePath),
      vscode.Uri.file(localPath),
      `${path.posix.basename(rel)}: Remote ↔ Lokal`,
    );
  });

  // ---------- Schnellmenü (Statusleiste) ----------

  register('sftp.showMenu', async () => {
    const items: Array<vscode.QuickPickItem & { command: string }> = [
      { label: '$(cloud-upload) Aktive Datei hochladen', command: 'sftp.uploadFile' },
      { label: '$(cloud-download) Aktive Datei herunterladen', command: 'sftp.downloadFile' },
      { label: '$(diff) Aktive Datei mit Remote vergleichen', command: 'sftp.diff' },
      { label: '$(arrow-right) Sync: Lokal → Remote', command: 'sftp.syncLocalToRemote' },
      { label: '$(arrow-left) Sync: Remote → Lokal', command: 'sftp.syncRemoteToLocal' },
      { label: '$(arrow-swap) Sync: Beide Richtungen', command: 'sftp.syncBoth' },
      { label: '$(save) Upload bei Speichern umschalten', command: 'sftp.toggleUploadOnSave' },
      { label: '$(plug) Verbindung testen', command: 'sftp.testConnection' },
      { label: '$(account) Profil wechseln', command: 'sftp.switchProfile' },
      { label: '$(stop-circle) Übertragungen abbrechen', command: 'sftp.cancelTransfers' },
      { label: '$(debug-disconnect) Verbindungen trennen', command: 'sftp.disconnect' },
      { label: '$(output) Log anzeigen', command: 'sftp.showLog' },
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
      void vscode.window.showWarningMessage('Pfad liegt außerhalb des konfigurierten remotePath.');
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
      openLabel: 'Hochladen',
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
    const choice = await vscode.window.showWarningMessage(
      `„${arg.path}“ auf ${arg.profile.config.host} löschen?`,
      { modal: true },
      'Löschen',
    );
    if (choice !== 'Löschen') {
      return;
    }
    try {
      const sftp = await pool.sftp(arg.profile);
      await ops.rmrf(sftp, arg.path);
      log.info(`Remote gelöscht: ${arg.path}`);
      explorer.refresh(arg.parent);
    } catch (err) {
      void showError(`Löschen fehlgeschlagen: ${arg.path}`, err);
    }
  });

  register('sftpExplorer.rename', async (arg) => {
    if (!isRemoteNode(arg)) {
      return;
    }
    const newName = await vscode.window.showInputBox({
      prompt: 'Neuer Name',
      value: arg.name,
      validateInput: (value) => (!value || value.includes('/') ? 'Ungültiger Name.' : undefined),
    });
    if (!newName || newName === arg.name) {
      return;
    }
    try {
      const sftp = await pool.sftp(arg.profile);
      await ops.rename(sftp, arg.path, path.posix.join(path.posix.dirname(arg.path), newName));
      explorer.refresh(arg.parent);
    } catch (err) {
      void showError(`Umbenennen fehlgeschlagen: ${arg.path}`, err);
    }
  });

  register('sftpExplorer.newFile', async (arg) => {
    if (!isRemoteNode(arg) || !arg.isDir) {
      return;
    }
    const name = await vscode.window.showInputBox({
      prompt: 'Name der neuen Datei',
      validateInput: (value) => (!value || value.includes('/') ? 'Ungültiger Name.' : undefined),
    });
    if (!name) {
      return;
    }
    const remotePath = path.posix.join(arg.path, name);
    try {
      const sftp = await pool.sftp(arg.profile);
      if (await ops.exists(sftp, remotePath)) {
        void vscode.window.showWarningMessage(`Existiert bereits: ${remotePath}`);
        return;
      }
      await ops.writeFile(sftp, remotePath, Buffer.alloc(0));
      await ownership.apply(sftp, arg.profile, remotePath);
      explorer.refresh(arg);
      await vscode.commands.executeCommand('vscode.open', arg.profile.remoteUri(remotePath));
    } catch (err) {
      void showError(`Datei konnte nicht erstellt werden: ${remotePath}`, err);
    }
  });

  register('sftpExplorer.newFolder', async (arg) => {
    if (!isRemoteNode(arg) || !arg.isDir) {
      return;
    }
    const name = await vscode.window.showInputBox({
      prompt: 'Name des neuen Ordners',
      validateInput: (value) => (!value || value.includes('/') ? 'Ungültiger Name.' : undefined),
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
      void showError('Ordner konnte nicht erstellt werden', err);
    }
  });

  register('sftpExplorer.chmod', async (arg) => {
    if (!isRemoteNode(arg)) {
      return;
    }
    const input = await vscode.window.showInputBox({
      prompt: `Neue Rechte für ${arg.path} (oktal, z. B. 644 oder 755)`,
      validateInput: (value) => (/^[0-7]{3,4}$/.test(value) ? undefined : 'Bitte oktal angeben, z. B. 644.'),
    });
    if (!input) {
      return;
    }
    try {
      const sftp = await pool.sftp(arg.profile);
      await ops.chmod(sftp, arg.path, parseInt(input, 8));
      void vscode.window.showInformationMessage(`Rechte gesetzt: ${input} für ${arg.path}`);
    } catch (err) {
      void showError(`chmod fehlgeschlagen: ${arg.path}`, err);
    }
  });

  register('sftpExplorer.copyPath', async (arg) => {
    if (!isRemoteNode(arg)) {
      return;
    }
    await vscode.env.clipboard.writeText(arg.path);
    vscode.window.setStatusBarMessage(`$(clippy) Remote-Pfad kopiert: ${arg.path}`, 3000);
  });
}
