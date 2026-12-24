import * as vscode from 'vscode';
import { HopConfig, Profile } from './config';
import { resolveSecret, isSecretSource } from './secretSource';

const SECRET_INDEX_KEY = 'sftp.secretKeys';

export interface ObtainedPassword {
  value: string;
  source: 'config' | 'cache' | 'secret' | 'prompt';
}

/**
 * Verwaltet Passwörter und Passphrasen: Konfigurationswert → Sitzungs-Cache →
 * VS-Code-Schlüsselspeicher (SecretStorage) → interaktive Abfrage.
 */
export class Credentials {
  private cache = new Map<string, string>();

  constructor(private readonly context: vscode.ExtensionContext) {}

  private key(profile: Profile): string {
    return `sftp:${profile.config.username}@${profile.config.host}:${profile.config.port}`;
  }

  /** Löst einen Konfig-Wert auf ($ENV / cmd:befehl / Literal). */
  async resolveLiteral(value: string): Promise<string | undefined> {
    return resolveSecret(value);
  }

  async getPassword(profile: Profile, forcePrompt = false): Promise<ObtainedPassword | undefined> {
    const key = this.key(profile);
    if (!forcePrompt) {
      if (profile.config.password) {
        const resolved = await resolveSecret(profile.config.password);
        if (resolved) {
          return { value: resolved, source: 'config' };
        }
      }
      const cached = this.cache.get(key);
      if (cached !== undefined) {
        return { value: cached, source: 'cache' };
      }
      const stored = await this.context.secrets.get(key);
      if (stored !== undefined) {
        return { value: stored, source: 'secret' };
      }
    }
    const entered = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('Password for {0}@{1}', profile.config.username, profile.config.host),
      password: true,
      ignoreFocusOut: true,
    });
    if (entered === undefined) {
      return undefined;
    }
    this.cache.set(key, entered);
    return { value: entered, source: 'prompt' };
  }

  /**
   * sudo-Passwort für die Root-Hochstufung. Reihenfolge wie beim Login-Passwort:
   * Konfiguration → Sitzungs-Cache → Schlüsselspeicher → Abfrage.
   */
  async getSudoPassword(profile: Profile, forcePrompt = false): Promise<ObtainedPassword | undefined> {
    const literal = profile.config.sudo?.password;
    const key = `${this.key(profile)}:sudo`;
    if (!forcePrompt) {
      if (typeof literal === 'string') {
        const resolved = await resolveSecret(literal);
        if (resolved) {
          return { value: resolved, source: 'config' };
        }
      }
      const cached = this.cache.get(key);
      if (cached !== undefined) {
        return { value: cached, source: 'cache' };
      }
      const stored = await this.context.secrets.get(key);
      if (stored !== undefined) {
        return { value: stored, source: 'secret' };
      }
    }
    const entered = await vscode.window.showInputBox({
      prompt: vscode.l10n.t('sudo password for {0}@{1}', profile.config.username, profile.config.host),
      password: true,
      ignoreFocusOut: true,
    });
    if (entered === undefined) {
      return undefined;
    }
    this.cache.set(key, entered);
    return { value: entered, source: 'prompt' };
  }

  async offerStoreSudo(profile: Profile, password: string): Promise<void> {
    const saveLabel = vscode.l10n.t('Save');
    const choice = await vscode.window.showInformationMessage(
      vscode.l10n.t('Store the sudo password for {0} securely in the VS Code secret storage?', profile.config.host),
      saveLabel,
      vscode.l10n.t('This session only'),
    );
    if (choice !== saveLabel) {
      return;
    }
    const key = `${this.key(profile)}:sudo`;
    await this.context.secrets.store(key, password);
    const index = this.context.globalState.get<string[]>(SECRET_INDEX_KEY, []);
    if (!index.includes(key)) {
      await this.context.globalState.update(SECRET_INDEX_KEY, [...index, key]);
    }
  }

  invalidateSudo(profile: Profile): void {
    const key = `${this.key(profile)}:sudo`;
    this.cache.delete(key);
    void this.context.secrets.delete(key);
  }

  /** The passphrase of the profile's key, or of a jump host's key when hop is given. */
  async getPassphrase(profile: Profile, hop?: HopConfig): Promise<string | undefined> {
    const value = hop ? hop.passphrase : profile.config.passphrase;
    if (typeof value === 'string') {
      return isSecretSource(value) ? resolveSecret(value) : value;
    }
    const key = `${this.key(profile)}:passphrase${hop ? `:${hop.username}@${hop.host}:${hop.port}` : ''}`;
    const cached = this.cache.get(key);
    if (cached !== undefined) {
      return cached;
    }
    const entered = await vscode.window.showInputBox({
      prompt: vscode.l10n.t(
        'Passphrase for the private key ({0})',
        hop ? vscode.l10n.t('{0} (jump host)', hop.host) : profile.displayName,
      ),
      password: true,
      ignoreFocusOut: true,
    });
    if (entered !== undefined) {
      this.cache.set(key, entered);
    }
    return entered;
  }

  async offerStore(profile: Profile, password: string): Promise<void> {
    const saveLabel = vscode.l10n.t('Save');
    const choice = await vscode.window.showInformationMessage(
      vscode.l10n.t('Store the password for {0} securely in the VS Code secret storage?', profile.config.host),
      saveLabel,
      vscode.l10n.t('This session only'),
    );
    if (choice !== saveLabel) {
      return;
    }
    const key = this.key(profile);
    await this.context.secrets.store(key, password);
    const index = this.context.globalState.get<string[]>(SECRET_INDEX_KEY, []);
    if (!index.includes(key)) {
      await this.context.globalState.update(SECRET_INDEX_KEY, [...index, key]);
    }
  }

  /** Nach fehlgeschlagener Anmeldung: zwischengespeichertes Passwort verwerfen. */
  invalidate(profile: Profile): void {
    const key = this.key(profile);
    this.cache.delete(key);
    void this.context.secrets.delete(key);
  }

  async clearAll(): Promise<void> {
    this.cache.clear();
    const index = this.context.globalState.get<string[]>(SECRET_INDEX_KEY, []);
    for (const key of index) {
      await this.context.secrets.delete(key);
    }
    await this.context.globalState.update(SECRET_INDEX_KEY, []);
  }
}
