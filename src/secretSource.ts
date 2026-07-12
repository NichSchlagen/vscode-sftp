import { exec } from 'child_process';
import * as vscode from 'vscode';
import { log } from './logger';

/**
 * Löst einen Geheimnis-Wert aus der Konfiguration auf:
 * - "$NAME"          → Umgebungsvariable NAME
 * - "cmd:<befehl>"   → stdout des lokal ausgeführten Befehls (z. B. 1Password-CLI:
 *                      "cmd:op read op://Tresor/Server/password")
 * - sonst            → unveränderter Literalwert
 * Liefert undefined, wenn eine Quelle nichts ergibt.
 */
export async function resolveSecret(value: string): Promise<string | undefined> {
  if (value.startsWith('$')) {
    const name = value.slice(1);
    const env = process.env[name];
    if (env === undefined) {
      log.warn(vscode.l10n.t('Environment variable not set: {0}', name));
    }
    return env;
  }
  if (value.startsWith('cmd:')) {
    const command = value.slice(4).trim();
    return runCommand(command);
  }
  return value;
}

export function isSecretSource(value: string): boolean {
  return value.startsWith('$') || value.startsWith('cmd:');
}

function runCommand(command: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    exec(command, { timeout: 30000, windowsHide: true, maxBuffer: 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        log.error(vscode.l10n.t('Password command failed: {0}', command), stderr.trim() || err.message);
        resolve(undefined);
        return;
      }
      // Übliche Ausgabe endet mit Zeilenumbruch – nur diesen entfernen.
      resolve(stdout.replace(/\r?\n$/, ''));
    });
  });
}
