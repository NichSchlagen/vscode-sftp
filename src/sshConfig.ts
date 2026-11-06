import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { log } from './logger';

export interface SshConfigHost {
  hostName?: string;
  user?: string;
  port?: number;
  identityFile?: string;
  proxyJump?: string;
}

function expandHome(p: string): string {
  if (p === '~') {
    return os.homedir();
  }
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

/** Einfacher glob-Vergleich (nur * und ?) für Host-Muster. */
function matchPattern(pattern: string, host: string): boolean {
  const negate = pattern.startsWith('!');
  const pat = negate ? pattern.slice(1) : pattern;
  const rx = new RegExp('^' + pat.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.') + '$');
  return rx.test(host) !== negate;
}

/**
 * Liest ~/.ssh/config und liefert die für `alias` zusammengeführten
 * Einstellungen (erste gefundene Direktive gewinnt, wie bei OpenSSH).
 * Bewusst pragmatisch: unterstützt HostName/User/Port/IdentityFile/ProxyJump,
 * kein Include, keine Match-Blöcke.
 */
export function readSshConfigHost(alias: string, configFile?: string): SshConfigHost | undefined {
  const file = configFile ? expandHome(configFile) : path.join(os.homedir(), '.ssh', 'config');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }

  const result: SshConfigHost = {};
  let applies = false;
  let matchedAny = false;

  const setOnce = (key: keyof SshConfigHost, value: string | number): void => {
    if (result[key] === undefined) {
      (result as Record<string, string | number>)[key] = value;
    }
  };

  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) {
      continue;
    }
    const eq = line.replace(/=/, ' ');
    const [keyword, ...rest] = eq.split(/\s+/);
    const key = keyword.toLowerCase();
    const value = rest.join(' ').trim();

    if (key === 'host') {
      applies = rest.some((pattern) => matchPattern(pattern, alias));
      if (applies) {
        matchedAny = true;
      }
      continue;
    }
    if (key === 'match') {
      applies = false; // Match-Blöcke ignorieren wir
      continue;
    }
    if (!applies) {
      continue;
    }
    switch (key) {
      case 'hostname':
        setOnce('hostName', value);
        break;
      case 'user':
        setOnce('user', value);
        break;
      case 'port': {
        const port = Number.parseInt(value, 10);
        if (Number.isInteger(port)) {
          setOnce('port', port);
        }
        break;
      }
      case 'identityfile':
        setOnce('identityFile', expandHome(value));
        break;
      case 'proxyjump':
        setOnce('proxyJump', value);
        break;
      default:
        break;
    }
  }

  if (!matchedAny) {
    return undefined;
  }
  log.debug(vscode.l10n.t('~/.ssh/config: host "{0}" → {1}', alias, JSON.stringify(result)));
  return result;
}

/** Konkrete Host-Aliase aus ~/.ssh/config (ohne Wildcard-Muster), für den Einrichtungsassistenten. */
export function listSshConfigHosts(configFile?: string): string[] {
  const file = configFile ? expandHome(configFile) : path.join(os.homedir(), '.ssh', 'config');
  let text: string;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch {
    return [];
  }
  const hosts = new Set<string>();
  for (const raw of text.split(/\r?\n/)) {
    const [keyword, ...rest] = raw.trim().replace(/=/, ' ').split(/\s+/);
    if (keyword?.toLowerCase() === 'host') {
      rest.filter((h) => h && !/[*?!]/.test(h)).forEach((h) => hosts.add(h));
    }
  }
  return [...hosts];
}
