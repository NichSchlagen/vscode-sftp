import * as vscode from 'vscode';
import { ConfigManager } from './config';

export class StatusBar {
  private readonly item: vscode.StatusBarItem;

  constructor(context: vscode.ExtensionContext) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 20);
    this.item.command = 'sftp.showMenu';
    context.subscriptions.push(this.item);
  }

  update(configs: ConfigManager, activeTransfers: number): void {
    if (!configs.hasAnyConfig) {
      this.item.hide();
      return;
    }
    this.item.text = activeTransfers > 0 ? `$(sync~spin) SFTP ${activeTransfers}` : '$(cloud) SFTP';
    const lines = configs.profiles.map((profile) => {
      const saveState = configs.effectiveUploadOnSave(profile) ? 'Upload bei Speichern: an' : 'Upload bei Speichern: aus';
      const elevated = profile.config.sudo ? `, sudo→${profile.config.sudo.user}` : '';
      return `${profile.displayName} – ${profile.config.username}@${profile.config.host} (${saveState}${elevated})`;
    });
    this.item.tooltip = `SFTP-Profile:\n${lines.join('\n')}\n\nKlicken für Schnellmenü`;
    this.item.show();
  }
}
