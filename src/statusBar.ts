import * as vscode from 'vscode';
import { ConfigManager, Profile } from './config';

const HOVER_COMMANDS = [
  'sftp.uploadFile',
  'sftp.diff',
  'sftp.syncLocalToRemote',
  'sftp.toggleUploadOnSave',
  'sftp.testConnection',
  'sftp.switchProfile',
  'sftp.cancelTransfers',
  'sftp.showLog',
  'sftp.openConfig',
];

export class StatusBar {
  private readonly item: vscode.StatusBarItem;

  constructor(context: vscode.ExtensionContext) {
    this.item = vscode.window.createStatusBarItem('sftp.status', vscode.StatusBarAlignment.Left, 20);
    this.item.name = 'SFTP';
    this.item.command = 'sftp.showMenu';
    context.subscriptions.push(this.item);
  }

  /** Profil der aktiven Datei, sonst das einzige Profil. */
  private static currentProfile(configs: ConfigManager): Profile | undefined {
    const uri = vscode.window.activeTextEditor?.document.uri;
    if (uri?.scheme === 'file') {
      const profile = configs.bestProfileForLocal(uri.fsPath);
      if (profile) {
        return profile;
      }
    }
    if (uri?.scheme === 'sftp') {
      return configs.getProfile(uri.authority);
    }
    return configs.profiles.length === 1 ? configs.profiles[0] : undefined;
  }

  update(configs: ConfigManager, activeTransfers: number): void {
    if (!configs.hasAnyConfig) {
      this.item.hide();
      return;
    }
    const current = StatusBar.currentProfile(configs);
    const uploadOnSave = current ? configs.effectiveUploadOnSave(current) : false;
    const icon = activeTransfers > 0 ? '$(sync~spin)' : uploadOnSave ? '$(cloud-upload)' : '$(cloud)';
    const label = current?.displayName ?? 'SFTP';
    this.item.text = activeTransfers > 0 ? `${icon} ${label} · ${activeTransfers}` : `${icon} ${label}`;

    const md = new vscode.MarkdownString(undefined, true);
    md.isTrusted = { enabledCommands: HOVER_COMMANDS };
    for (const profile of configs.profiles) {
      const save = configs.effectiveUploadOnSave(profile)
        ? vscode.l10n.t('Upload on Save: on')
        : vscode.l10n.t('Upload on Save: off');
      const elevated = profile.config.sudo ? vscode.l10n.t(', sudo→{0}', profile.config.sudo.user) : '';
      const marker = profile === current ? '$(arrow-right) ' : '';
      md.appendMarkdown(
        `${marker}**${profile.displayName}** — \`${profile.config.username}@${profile.config.host}:${profile.config.remotePath}\`  \n${save}${elevated}\n\n`,
      );
    }
    md.appendMarkdown('---\n\n');
    const link = (icon: string, title: string, command: string): string => `[$(${icon}) ${title}](command:${command})`;
    md.appendMarkdown(
      [
        link('cloud-upload', vscode.l10n.t('Upload'), 'sftp.uploadFile'),
        link('diff', vscode.l10n.t('Compare'), 'sftp.diff'),
        link('arrow-right', vscode.l10n.t('Sync'), 'sftp.syncLocalToRemote'),
        link('save', vscode.l10n.t('Upload on Save'), 'sftp.toggleUploadOnSave'),
      ].join(' &nbsp; ') + '\n\n',
    );
    md.appendMarkdown(
      [
        link('plug', vscode.l10n.t('Test'), 'sftp.testConnection'),
        link('gear', vscode.l10n.t('Configuration'), 'sftp.openConfig'),
        activeTransfers > 0 ? link('stop-circle', vscode.l10n.t('Cancel'), 'sftp.cancelTransfers') : '',
        link('output', vscode.l10n.t('Log'), 'sftp.showLog'),
      ]
        .filter(Boolean)
        .join(' &nbsp; '),
    );
    this.item.tooltip = md;
    this.item.show();
  }
}
