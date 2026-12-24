import * as vscode from 'vscode';
import type { Client, SFTPWrapper } from 'ssh2';

const SAFE_PATH = /^\/[A-Za-z0-9._/-]+$/;
const SAFE_USER = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;

// Übliche Installationsorte des sftp-server-Hilfsprogramms je nach Distribution.
const CANDIDATE_PATHS = [
  '/usr/lib/openssh/sftp-server', // Debian/Ubuntu
  '/usr/libexec/openssh/sftp-server', // RHEL/Fedora, macOS
  '/usr/lib/ssh/sftp-server', // Alpine/Arch
  '/usr/libexec/sftp-server', // *BSD
  '/usr/lib/sftp-server',
];

export function validateSftpServerPath(path: string): void {
  if (!SAFE_PATH.test(path)) {
    throw new Error(vscode.l10n.t('Invalid sftpServerPath: "{0}"', path));
  }
}

export function validateSudoUser(user: string): void {
  if (!SAFE_USER.test(user)) {
    throw new Error(vscode.l10n.t('Invalid sudo user: "{0}"', user));
  }
}

/**
 * Baut den sudo-Aufruf, der auf dem Server den sftp-server-Prozess mit erhöhten
 * Rechten startet. Mit Passwort: `-S` (Passwort über stdin) und `-k` (immer
 * fragen, damit die erste stdin-Zeile deterministisch als Passwort gelesen
 * wird). Ohne Passwort: `-n` (nicht-interaktiv, für NOPASSWD-sudoers).
 */
export function buildSudoCommand(serverPath: string, user: string, withPassword: boolean): string {
  validateSftpServerPath(serverPath);
  validateSudoUser(user);
  const targetUser = user && user !== 'root' ? `-u ${user} ` : '';
  return withPassword
    ? `sudo -S -k -p '' ${targetUser}-- ${serverPath}`
    : `sudo -n ${targetUser}-- ${serverPath}`;
}

function execCapture(client: Client, command: string, input?: string): Promise<{ code: number; stdout: string }> {
  return new Promise((resolve, reject) => {
    client.exec(command, { pty: false }, (err, stream) => {
      if (err) {
        reject(err);
        return;
      }
      let stdout = '';
      stream.on('data', (chunk: Buffer) => {
        stdout += chunk.toString();
      });
      stream.stderr.on('data', () => undefined);
      stream.on('close', (code: number) => resolve({ code: code ?? 0, stdout }));
      if (input !== undefined) {
        stream.end(input);
      }
    });
  });
}

/**
 * Whether sudo takes the password, asked on a channel of its own: on the SFTP channel a wrong
 * one leaves sudo waiting for another try that never comes, and the connection hangs. Here
 * stdin closes after the password, so sudo gives up at once.
 */
export async function sudoAccepts(client: Client, password: string): Promise<boolean> {
  const { code } = await execCapture(client, "sudo -S -k -p '' -v", `${password}\n`);
  return code === 0;
}

/** Ermittelt den Pfad des sftp-server-Programms (sshd_config bzw. übliche Orte). */
export async function probeSftpServer(client: Client): Promise<string | undefined> {
  const script =
    'cfg=$(sed -n "s/^[[:space:]]*[Ss]ubsystem[[:space:]]\\{1,\\}sftp[[:space:]]\\{1,\\}//p" ' +
    '/etc/ssh/sshd_config 2>/dev/null | head -1); ' +
    `for p in "$cfg" ${CANDIDATE_PATHS.join(' ')}; do ` +
    'q=${p%% *}; [ -n "$q" ] && [ -x "$q" ] && { printf %s "$q"; exit 0; }; done; exit 1';
  try {
    const { code, stdout } = await execCapture(client, `sh -c '${script}'`);
    const found = stdout.trim();
    if (code === 0 && SAFE_PATH.test(found)) {
      return found;
    }
  } catch {
    // exec nicht erlaubt o. Ä. – Aufrufer meldet den Fehler
  }
  return undefined;
}

/**
 * Öffnet einen SFTP-Kanal, der mit erhöhten Rechten läuft. Dazu wird der
 * Subsystem-Request von `client.sftp()` einmalig durch einen exec-Request auf
 * den sudo-Aufruf ersetzt; das Passwort (falls nötig) wird als erste
 * Kanal-Eingabe vor dem SFTP-INIT geschrieben. Der Rest von `client.sftp()`
 * (Warten auf „ready“, `_init()`) bleibt unverändert, das Ergebnis ist ein
 * regulärer SFTPWrapper.
 */
export function openSudoSftp(client: Client, command: string, password?: string): Promise<SFTPWrapper> {
  return new Promise((resolve, reject) => {
    const protocol = (client as unknown as { _protocol?: Record<string, unknown> })._protocol;
    if (
      !protocol ||
      typeof protocol.subsystem !== 'function' ||
      typeof protocol.exec !== 'function' ||
      typeof protocol.channelData !== 'function'
    ) {
      reject(new Error(vscode.l10n.t('This ssh2 version does not support root elevation.')));
      return;
    }

    const originalSubsystem = protocol.subsystem as (...args: unknown[]) => void;
    let restored = false;
    const restore = (): void => {
      if (!restored) {
        protocol.subsystem = originalSubsystem;
        restored = true;
      }
    };

    protocol.subsystem = function patchedSubsystem(this: Record<string, unknown>, chanId: number): void {
      restore(); // Nur der erste Aufruf (unser SFTP-Kanal) wird umgeleitet.
      (this.exec as (id: number, cmd: string, wantReply: boolean) => void)(chanId, command, true);
      if (password !== undefined) {
        (this.channelData as (id: number, data: Buffer) => void)(chanId, Buffer.from(`${password}\n`));
      }
    };

    try {
      client.sftp((err, sftp) => {
        restore();
        if (err) {
          reject(err);
          return;
        }
        resolve(sftp);
      });
    } catch (err) {
      restore();
      reject(err instanceof Error ? err : new Error(String(err)));
    }
  });
}
