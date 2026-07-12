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
      const saveState = configs.effectiveUploadOnSave(profile)
        ? vscode.l10n.t('Upload on Save: on')
        : vscode.l10n.t('Upload on Save: off');
      const elevated = profile.config.sudo ? vscode.l10n.t(', sudo→{0}', profile.config.sudo.user) : '';
      return `${profile.displayName} – ${profile.config.username}@${profile.config.host} (${saveState}${elevated})`;
    });
    this.item.tooltip = vscode.l10n.t('SFTP profiles:\n{0}\n\nClick for quick menu', lines.join('\n'));
    this.item.show();
  }
}
