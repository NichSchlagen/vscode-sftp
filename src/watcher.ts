import * as fs from 'fs';
import * as vscode from 'vscode';
import { Profile } from './config';
import { TransferService } from './transfer';
import { log } from './logger';

/**
 * Überwacht per Konfiguration ("watcher") lokale Dateiänderungen – auch solche,
 * die außerhalb von VS Code entstehen (z. B. Build-Ausgaben) – und überträgt
 * sie automatisch.
 */
export class WatcherManager implements vscode.Disposable {
  private disposables: vscode.Disposable[] = [];

  constructor(private readonly transfer: TransferService) {}

  setup(profiles: Profile[]): void {
    this.dispose();
    for (const profile of profiles) {
      const config = profile.config.watcher;
      if (!config || (!config.autoUpload && !config.autoDelete)) {
        continue;
      }
      const watcher = vscode.workspace.createFileSystemWatcher(
        new vscode.RelativePattern(profile.localRoot, config.files),
      );
      this.disposables.push(watcher);

      const upload = (uri: vscode.Uri): void => {
        const rel = profile.relFromLocal(uri.fsPath);
        if (rel === undefined || rel === '' || profile.isIgnored(rel)) {
          return;
        }
        void fs.promises
          .stat(uri.fsPath)
          .then((stats) => {
            if (stats.isFile()) {
              this.transfer.debouncedUpload(profile, uri.fsPath);
            }
          })
          .catch(() => undefined);
      };

      if (config.autoUpload) {
        this.disposables.push(watcher.onDidCreate(upload), watcher.onDidChange(upload));
      }
      if (config.autoDelete) {
        this.disposables.push(
          watcher.onDidDelete((uri) => {
            const rel = profile.relFromLocal(uri.fsPath);
            if (rel === undefined || rel === '' || profile.isIgnored(rel)) {
              return;
            }
            void this.transfer.deleteRemoteForLocal(profile, uri.fsPath, false);
          }),
        );
      }
      log.info(vscode.l10n.t('Watcher active for {0}: {1}', profile.displayName, config.files));
    }
  }

  dispose(): void {
    for (const disposable of this.disposables) {
      disposable.dispose();
    }
    this.disposables = [];
  }
}
