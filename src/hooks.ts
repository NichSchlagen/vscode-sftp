import * as vscode from 'vscode';
import { Profile } from './config';
import { ConnectionPool } from './pool';
import { log, showError } from './logger';
import { substitute } from './shell';

export type HookEvent = 'beforeUpload' | 'afterUpload' | 'afterSync';

export interface HookContext {
  remotePath?: string; // betroffener Remote-Pfad (Datei oder Ordner)
  localPath?: string;
}

/**
 * Führt konfigurierte Remote-Befehle zu bestimmten Ereignissen aus
 * (z. B. Cache leeren, Dienst neu laden). Läuft über die SSH-Verbindung des
 * Profils (bei aktivem sudo als Login-Benutzer – für Root im Befehl selbst
 * "sudo" verwenden). afterUpload wird pro Profil kurz entprellt, damit
 * schnelle Speicher-Folgen nicht zu einer Befehlsflut führen.
 */
export class HookRunner {
  private pending = new Map<string, NodeJS.Timeout>();

  constructor(private readonly pool: ConnectionPool) {}

  private substitute(command: string, profile: Profile, ctx: HookContext): string {
    const remotePath = ctx.remotePath ?? profile.config.remotePath;
    return substitute(
      command,
      new Map([
        ['remoteRoot', profile.config.remotePath],
        ['remotePath', remotePath],
        ['remoteDir', remotePath.replace(/\/[^/]*$/, '') || '/'],
        ['localPath', ctx.localPath ?? ''],
        ['host', profile.config.host],
      ]),
    );
  }

  private async runCommands(profile: Profile, commands: string[], ctx: HookContext, event: HookEvent): Promise<void> {
    for (const raw of commands) {
      const command = this.substitute(raw, profile, ctx);
      log.info(vscode.l10n.t('Hook {0} ({1}): {2}', event, profile.displayName, command));
      try {
        const output = await this.pool.exec(profile, command);
        const trimmed = output.trim();
        if (trimmed) {
          log.info(vscode.l10n.t('Hook output: {0}', trimmed));
        }
      } catch (err) {
        void showError(vscode.l10n.t('Hook "{0}" failed: {1}', event, command), err);
        break; // bei Fehler die restlichen Befehle nicht ausführen
      }
    }
  }

  /** Wartet auf Abschluss (für afterSync / beforeUpload sinnvoll). */
  async run(profile: Profile, event: HookEvent, ctx: HookContext = {}): Promise<void> {
    const commands = profile.config.hooks?.[event];
    if (!commands || commands.length === 0) {
      return;
    }
    await this.runCommands(profile, commands, ctx, event);
  }

  /** Entprellte Variante für afterUpload (häufige, schnelle Auslöser). */
  runDebounced(profile: Profile, event: HookEvent, ctx: HookContext = {}): void {
    const commands = profile.config.hooks?.[event];
    if (!commands || commands.length === 0) {
      return;
    }
    const key = `${profile.id}|${event}`;
    const existing = this.pending.get(key);
    if (existing) {
      clearTimeout(existing);
    }
    this.pending.set(
      key,
      setTimeout(() => {
        this.pending.delete(key);
        void this.runCommands(profile, commands, ctx, event);
      }, 400),
    );
  }
}
