import * as vscode from 'vscode';
import type { SFTPWrapper } from 'ssh2';
import { Profile } from './config';
import { ConnectionPool } from './pool';
import { log } from './logger';
import * as ops from './sftpOps';

const NAME_PATTERN = /^[A-Za-z0-9._][A-Za-z0-9._-]*$/;

export interface Ownership {
  uid?: number;
  gid?: number;
}

/**
 * Setzt nach Uploads und beim Anlegen von Verzeichnissen den in der
 * Konfiguration gewünschten Besitzer ("owner"/"group"). Namen werden einmalig
 * pro Profil über die SSH-Verbindung aufgelöst (id/getent); numerische IDs
 * funktionieren auch auf Servern ohne exec-Erlaubnis. Fehler beim chown
 * brechen keine Übertragung ab, sondern werden geloggt und einmal gemeldet.
 */
export class OwnershipService {
  private cache = new Map<string, Promise<Ownership | undefined>>();
  private warned = new Set<string>();

  constructor(private readonly pool: ConnectionPool) {}

  /** Bei Konfigurationswechsel aufrufen, damit Namen neu aufgelöst werden. */
  clearCache(): void {
    this.cache.clear();
    this.warned.clear();
  }

  resolve(profile: Profile): Promise<Ownership | undefined> {
    if (profile.config.owner === undefined && profile.config.group === undefined) {
      return Promise.resolve(undefined);
    }
    let pending = this.cache.get(profile.id);
    if (!pending) {
      pending = this.doResolve(profile);
      this.cache.set(profile.id, pending);
      pending.catch(() => this.cache.delete(profile.id));
    }
    return pending;
  }

  private async lookupId(profile: Profile, kind: 'user' | 'group', value: string | number): Promise<number> {
    if (typeof value === 'number') {
      return value;
    }
    if (!NAME_PATTERN.test(value)) {
      throw new Error(
        kind === 'user'
          ? vscode.l10n.t('Invalid user name: "{0}"', value)
          : vscode.l10n.t('Invalid group name: "{0}"', value),
      );
    }
    const command = kind === 'user' ? `id -u ${value}` : `getent group ${value}`;
    const output = await this.pool.exec(profile, command);
    const field = kind === 'user' ? output.trim() : output.split(':')[2];
    const id = Number.parseInt(field ?? '', 10);
    if (!Number.isInteger(id) || id < 0) {
      throw new Error(
        kind === 'user'
          ? vscode.l10n.t('Could not resolve user "{0}".', value)
          : vscode.l10n.t('Could not resolve group "{0}".', value),
      );
    }
    return id;
  }

  private async doResolve(profile: Profile): Promise<Ownership> {
    const { owner, group } = profile.config;
    const result: Ownership = {};
    try {
      if (owner !== undefined) {
        result.uid = await this.lookupId(profile, 'user', owner);
      }
      if (group !== undefined) {
        result.gid = await this.lookupId(profile, 'group', group);
      }
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      throw new Error(
        vscode.l10n.t(
          '{0} Tip: use numeric IDs in "owner"/"group" if the server does not allow command execution.',
          detail,
        ),
      );
    }
    log.info(
      vscode.l10n.t('Owner resolved ({0}): uid={1} gid={2}', profile.displayName, result.uid ?? '–', result.gid ?? '–'),
    );
    return result;
  }

  /** Wendet owner/group auf einen frisch hochgeladenen/angelegten Pfad an. */
  async apply(sftp: SFTPWrapper, profile: Profile, remotePath: string): Promise<void> {
    let own: Ownership | undefined;
    try {
      own = await this.resolve(profile);
    } catch (err) {
      this.warnOnce(profile, err);
      return;
    }
    if (!own) {
      return;
    }
    try {
      await ops.chown(sftp, remotePath, own);
    } catch (err) {
      log.warn(vscode.l10n.t('chown failed: {0}', remotePath), err);
      this.warnOnce(
        profile,
        new Error(vscode.l10n.t('chown was rejected by the server – changing the owner usually requires root privileges.')),
      );
    }
  }

  private warnOnce(profile: Profile, err: unknown): void {
    const detail = err instanceof Error ? err.message : String(err);
    log.warn(`owner/group (${profile.displayName})`, err);
    if (this.warned.has(profile.id)) {
      return;
    }
    this.warned.add(profile.id);
    void vscode.window.showWarningMessage(
      vscode.l10n.t('SFTP: Could not set owner/group ({0}): {1}', profile.displayName, detail),
    );
  }
}
