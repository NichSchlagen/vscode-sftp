import * as vscode from 'vscode';
import type { ClientChannel } from 'ssh2';
import { Profile } from './config';
import { ConnectionPool } from './pool';

/** Öffnet ein VS-Code-Terminal mit einer SSH-Shell im Remote-Verzeichnis cwd. */
export function openSshTerminal(pool: ConnectionPool, profile: Profile, cwd: string): void {
  const writeEmitter = new vscode.EventEmitter<string>();
  const closeEmitter = new vscode.EventEmitter<number | void>();
  let channel: ClientChannel | undefined;
  let size = { rows: 24, cols: 80 };

  const pty: vscode.Pseudoterminal = {
    onDidWrite: writeEmitter.event,
    onDidClose: closeEmitter.event,
    open: (initial) => {
      if (initial) {
        size = { rows: initial.rows, cols: initial.columns };
      }
      writeEmitter.fire(vscode.l10n.t('Connecting to {0} …', profile.displayName) + '\r\n');
      pool.shell(profile, cwd, size).then(
        (stream) => {
          channel = stream;
          stream.on('data', (data: Buffer) => writeEmitter.fire(data.toString()));
          stream.stderr.on('data', (data: Buffer) => writeEmitter.fire(data.toString()));
          stream.on('close', (code: number | undefined) => closeEmitter.fire(code ?? 0));
        },
        (err: unknown) => {
          const message = err instanceof Error ? err.message : String(err);
          // Terminal offen lassen, damit die Meldung lesbar bleibt.
          writeEmitter.fire(`\r\n${vscode.l10n.t('Connection failed: {0}', message)}\r\n`);
        },
      );
    },
    handleInput: (data) => channel?.write(data),
    setDimensions: (dims) => {
      size = { rows: dims.rows, cols: dims.columns };
      channel?.setWindow(dims.rows, dims.columns, 0, 0);
    },
    close: () => channel?.end(),
  };

  vscode.window
    .createTerminal({ name: `SSH: ${profile.displayName}`, pty, iconPath: new vscode.ThemeIcon('remote') })
    .show();
}
