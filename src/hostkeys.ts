import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import * as crypto from 'crypto';
import * as vscode from 'vscode';
import { log } from './logger';

export type HostKeyChecking = 'ask' | 'strict' | 'accept-new' | 'off';

export interface HostKeyOptions {
  mode: HostKeyChecking;
  knownHostsFile: string;
  host: string;
  port: number;
  displayName: string;
}

interface KnownEntry {
  hostField: string;
  keyType: string;
  keyBase64: string;
}

export function defaultKnownHostsFile(): string {
  return path.join(os.homedir(), '.ssh', 'known_hosts');
}

/** OpenSSH-Host-Feld: „host“ bzw. „[host]:port“ bei Nicht-Standard-Port. */
function hostToken(host: string, port: number): string {
  return port && port !== 22 ? `[${host}]:${port}` : host;
}

/** Key-Typ aus dem SSH-Public-Key-Blob lesen (erstes SSH-String-Feld). */
function keyTypeOf(keyBlob: Buffer): string {
  if (keyBlob.length < 4) {
    return '';
  }
  const len = keyBlob.readUInt32BE(0);
  if (keyBlob.length < 4 + len) {
    return '';
  }
  return keyBlob.subarray(4, 4 + len).toString('ascii');
}

export function sha256Fingerprint(keyBlob: Buffer): string {
  const digest = crypto.createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '');
  return `SHA256:${digest}`;
}

function parseKnownHosts(text: string): KnownEntry[] {
  const entries: KnownEntry[] = [];
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    // Optionale Markierungen wie @cert-authority / @revoked überspringen wir bewusst.
    if (line.startsWith('@')) {
      continue;
    }
    const parts = line.split(/\s+/);
    if (parts.length < 3) {
      continue;
    }
    entries.push({ hostField: parts[0], keyType: parts[1], keyBase64: parts[2] });
  }
  return entries;
}

/** Prüft, ob ein known_hosts-Host-Feld den gesuchten Token enthält (inkl. Hash-Form |1|salt|hash). */
function hostFieldMatches(hostField: string, token: string): boolean {
  if (hostField.startsWith('|1|')) {
    const [, , salt, hash] = hostField.split('|');
    if (!salt || !hash) {
      return false;
    }
    try {
      const mac = crypto.createHmac('sha1', Buffer.from(salt, 'base64')).update(token).digest('base64');
      return mac === hash;
    } catch {
      return false;
    }
  }
  return hostField.split(',').some((h) => h === token);
}

export type VerifyStatus = 'match' | 'unknown' | 'changed';

export function classifyHostKey(entries: KnownEntry[], token: string, keyBlob: Buffer): VerifyStatus {
  const keyType = keyTypeOf(keyBlob);
  const keyBase64 = keyBlob.toString('base64');
  const matchingHost = entries.filter((e) => hostFieldMatches(e.hostField, token));
  if (matchingHost.some((e) => e.keyBase64 === keyBase64)) {
    return 'match';
  }
  if (matchingHost.some((e) => e.keyType === keyType)) {
    return 'changed';
  }
  return 'unknown';
}

async function readKnownHosts(file: string): Promise<KnownEntry[]> {
  try {
    return parseKnownHosts(await fs.promises.readFile(file, 'utf8'));
  } catch {
    return [];
  }
}

async function appendKnownHost(file: string, token: string, keyBlob: Buffer): Promise<void> {
  const line = `${token} ${keyTypeOf(keyBlob)} ${keyBlob.toString('base64')}\n`;
  await fs.promises.mkdir(path.dirname(file), { recursive: true, mode: 0o700 }).catch(() => undefined);
  await fs.promises.appendFile(file, line, { mode: 0o600 });
  log.info(`known_hosts ergänzt: ${token} (${keyTypeOf(keyBlob)})`);
}

async function decide(opts: HostKeyOptions, keyBlob: Buffer): Promise<boolean> {
  const token = hostToken(opts.host, opts.port);
  const entries = await readKnownHosts(opts.knownHostsFile);
  const status = classifyHostKey(entries, token, keyBlob);
  const fingerprint = sha256Fingerprint(keyBlob);

  if (status === 'match') {
    log.debug(`Host-Key OK (${opts.displayName}): ${fingerprint}`);
    return true;
  }

  if (status === 'changed') {
    log.error(`Host-Key GEÄNDERT für ${token}: ${fingerprint}`);
    if (opts.mode === 'strict' || opts.mode === 'accept-new') {
      void vscode.window.showErrorMessage(
        `SFTP: Host-Key von ${token} hat sich geändert (${fingerprint})! Verbindung abgelehnt (möglicher MITM). Prüfe known_hosts.`,
      );
      return false;
    }
    const choice = await vscode.window.showWarningMessage(
      `WARNUNG: Der Host-Key von ${token} hat sich geändert!\nNeuer Fingerprint: ${fingerprint}\nDas kann ein Angriff (MITM) sein. Nur fortfahren, wenn die Änderung erwartet ist.`,
      { modal: true },
      'Trotzdem vertrauen und speichern',
    );
    if (choice === 'Trotzdem vertrauen und speichern') {
      await appendKnownHost(opts.knownHostsFile, token, keyBlob);
      return true;
    }
    return false;
  }

  // status === 'unknown'
  if (opts.mode === 'strict') {
    void vscode.window.showErrorMessage(
      `SFTP: Unbekannter Host-Key für ${token} (${fingerprint}). Verbindung abgelehnt (hostKeyChecking: strict).`,
    );
    return false;
  }
  if (opts.mode === 'accept-new') {
    await appendKnownHost(opts.knownHostsFile, token, keyBlob);
    return true;
  }
  // mode === 'ask'
  const choice = await vscode.window.showWarningMessage(
    `Unbekannter Server: ${token}\nFingerprint: ${fingerprint}\nDiesem Host-Key vertrauen?`,
    { modal: true },
    'Vertrauen und speichern',
    'Nur diese Sitzung',
  );
  if (choice === 'Vertrauen und speichern') {
    await appendKnownHost(opts.knownHostsFile, token, keyBlob);
    return true;
  }
  return choice === 'Nur diese Sitzung';
}

/** Erzeugt den hostVerifier für ssh2 (ohne hostHash → roher Key-Blob). */
export function makeHostVerifier(opts: HostKeyOptions): (key: Buffer, verify: (ok: boolean) => void) => void {
  return (key, verify) => {
    decide(opts, key)
      .then(verify)
      .catch((err) => {
        log.error(`Host-Key-Prüfung fehlgeschlagen (${opts.displayName})`, err);
        verify(false);
      });
  };
}
