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
  log.info(vscode.l10n.t('known_hosts updated: {0} ({1})', token, keyTypeOf(keyBlob)));
}

async function decide(opts: HostKeyOptions, keyBlob: Buffer): Promise<boolean> {
  const token = hostToken(opts.host, opts.port);
  const entries = await readKnownHosts(opts.knownHostsFile);
  const status = classifyHostKey(entries, token, keyBlob);
  const fingerprint = sha256Fingerprint(keyBlob);

  if (status === 'match') {
    log.debug(vscode.l10n.t('Host key OK ({0}): {1}', opts.displayName, fingerprint));
    return true;
  }

  if (status === 'changed') {
    log.error(vscode.l10n.t('Host key CHANGED for {0}: {1}', token, fingerprint));
    if (opts.mode === 'strict' || opts.mode === 'accept-new') {
      void vscode.window.showErrorMessage(
        vscode.l10n.t(
          'SFTP: The host key for {0} has changed ({1})! Connection rejected (possible MITM). Check known_hosts.',
          token,
          fingerprint,
        ),
      );
      return false;
    }
    const trustAnywayLabel = vscode.l10n.t('Trust anyway and save');
    const choice = await vscode.window.showWarningMessage(
      vscode.l10n.t(
        'WARNING: The host key for {0} has changed!\nNew fingerprint: {1}\nThis could be an attack (MITM). Only continue if the change is expected.',
        token,
        fingerprint,
      ),
      { modal: true },
      trustAnywayLabel,
    );
    if (choice === trustAnywayLabel) {
      await appendKnownHost(opts.knownHostsFile, token, keyBlob);
      return true;
    }
    return false;
  }

  // status === 'unknown'
  if (opts.mode === 'strict') {
    void vscode.window.showErrorMessage(
      vscode.l10n.t(
        'SFTP: Unknown host key for {0} ({1}). Connection rejected (hostKeyChecking: strict).',
        token,
        fingerprint,
      ),
    );
    return false;
  }
  if (opts.mode === 'accept-new') {
    await appendKnownHost(opts.knownHostsFile, token, keyBlob);
    return true;
  }
  // mode === 'ask'
  const trustAndSaveLabel = vscode.l10n.t('Trust and save');
  const sessionOnlyLabel = vscode.l10n.t('This session only');
  const choice = await vscode.window.showWarningMessage(
    vscode.l10n.t('Unknown server: {0}\nFingerprint: {1}\nTrust this host key?', token, fingerprint),
    { modal: true },
    trustAndSaveLabel,
    sessionOnlyLabel,
  );
  if (choice === trustAndSaveLabel) {
    await appendKnownHost(opts.knownHostsFile, token, keyBlob);
    return true;
  }
  return choice === sessionOnlyLabel;
}

/** Erzeugt den hostVerifier für ssh2 (ohne hostHash → roher Key-Blob). */
export function makeHostVerifier(opts: HostKeyOptions): (key: Buffer, verify: (ok: boolean) => void) => void {
  return (key, verify) => {
    decide(opts, key)
      .then(verify)
      .catch((err) => {
        log.error(vscode.l10n.t('Host key verification failed ({0})', opts.displayName), err);
        verify(false);
      });
  };
}
