import * as vscode from 'vscode';

export type LogLevel = 'debug' | 'info' | 'warn' | 'error';

const LEVEL_ORDER: Record<LogLevel, number> = { debug: 0, info: 1, warn: 2, error: 3 };

let channel: vscode.OutputChannel | undefined;

export function initLogger(context: vscode.ExtensionContext): void {
  channel = vscode.window.createOutputChannel('SFTP');
  context.subscriptions.push(channel);
}

function configuredLevel(): LogLevel {
  return vscode.workspace.getConfiguration('sftp').get<LogLevel>('logLevel', 'info');
}

function write(level: LogLevel, message: string, detail?: unknown): void {
  if (!channel || LEVEL_ORDER[level] < LEVEL_ORDER[configuredLevel()]) {
    return;
  }
  const time = new Date().toLocaleTimeString(undefined, { hour12: false });
  let text = `[${time}] [${level.toUpperCase().padEnd(5)}] ${message}`;
  if (detail !== undefined) {
    const rendered =
      detail instanceof Error ? detail.message : typeof detail === 'string' ? detail : JSON.stringify(detail);
    text += ` – ${rendered}`;
  }
  channel.appendLine(text);
}

export const log = {
  debug: (message: string, detail?: unknown) => write('debug', message, detail),
  info: (message: string, detail?: unknown) => write('info', message, detail),
  warn: (message: string, detail?: unknown) => write('warn', message, detail),
  error: (message: string, detail?: unknown) => write('error', message, detail),
  show: () => channel?.show(true),
};

export async function showError(message: string, err?: unknown): Promise<void> {
  log.error(message, err);
  const detail = err instanceof Error ? err.message : err !== undefined ? String(err) : '';
  const full = detail ? `${message}: ${detail}` : message;
  const showLogLabel = vscode.l10n.t('Show Log');
  const choice = await vscode.window.showErrorMessage(full, showLogLabel);
  if (choice === showLogLabel) {
    log.show();
  }
}
