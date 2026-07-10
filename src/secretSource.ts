import { exec } from 'child_process';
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
      log.warn(`Umgebungsvariable nicht gesetzt: ${name}`);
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
        log.error(`Passwort-Befehl fehlgeschlagen: ${command}`, stderr.trim() || err.message);
        resolve(undefined);
        return;
      }
      // Übliche Ausgabe endet mit Zeilenumbruch – nur diesen entfernen.
      resolve(stdout.replace(/\r?\n$/, ''));
    });
  });
}
