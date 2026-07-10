import * as fs from 'fs';
import * as vscode from 'vscode';
import type { Duplex } from 'stream';
import { Client, ConnectConfig, SFTPWrapper } from 'ssh2';
import { HopConfig, Profile } from './config';
import { Credentials } from './creds';
import { buildSudoCommand, openSudoSftp, probeSftpServer, validateSftpServerPath } from './elevate';
import { makeHostVerifier } from './hostkeys';
import { log } from './logger';

interface Live {
  client: Client;
  sftp: SFTPWrapper;
  jumpClients: Client[];
}

/**
 * Hält pro Profil eine SSH/SFTP-Verbindung offen (Keepalive) und baut sie bei
 * Bedarf automatisch neu auf. SFTP multiplext Anfragen über einen Kanal, daher
 * reicht eine Verbindung auch für parallele Übertragungen.
 */
export class ConnectionPool {
  private connections = new Map<string, Promise<Live>>();

  constructor(private readonly creds: Credentials) {}

  async sftp(profile: Profile): Promise<SFTPWrapper> {
    return (await this.getLive(profile)).sftp;
  }

  /** Führt einen Befehl über die SSH-Verbindung aus und liefert stdout (z. B. zur Namensauflösung). */
  async exec(profile: Profile, command: string): Promise<string> {
    const live = await this.getLive(profile);
    return new Promise((resolve, reject) => {
      live.client.exec(command, (err, stream) => {
        if (err) {
          reject(err);
          return;
        }
        let stdout = '';
        let stderr = '';
        stream.on('data', (chunk: Buffer) => {
          stdout += chunk.toString();
        });
        stream.stderr.on('data', (chunk: Buffer) => {
          stderr += chunk.toString();
        });
        stream.on('close', (code: number) => {
          if (code === 0) {
            resolve(stdout);
          } else {
            reject(new Error(stderr.trim() || `Befehl „${command}“ endete mit Code ${code}.`));
          }
        });
      });
    });
  }

  private getLive(profile: Profile): Promise<Live> {
    let pending = this.connections.get(profile.id);
    if (!pending) {
      const promise = this.connect(profile, 0, () => {
        if (this.connections.get(profile.id) === promise) {
          this.connections.delete(profile.id);
        }
      });
      pending = promise;
      this.connections.set(profile.id, promise);
      promise.catch(() => {
        if (this.connections.get(profile.id) === promise) {
          this.connections.delete(profile.id);
        }
      });
    }
    return pending;
  }

  private async connect(profile: Profile, attempt: number, onDrop: () => void): Promise<Live> {
    const cfg = profile.config;
    const connectConfig: ConnectConfig = {
      host: cfg.host,
      port: cfg.port,
      username: cfg.username,
      readyTimeout: cfg.connectTimeout,
      keepaliveInterval: cfg.keepaliveInterval,
      keepaliveCountMax: 3,
      tryKeyboard: cfg.interactiveAuth,
    };

    let promptedPassword: string | undefined;
    const passwordAuth = !cfg.privateKeyPath && !cfg.agent;

    if (cfg.privateKeyPath) {
      try {
        connectConfig.privateKey = await fs.promises.readFile(cfg.privateKeyPath);
      } catch (err) {
        throw new Error(`Privater Schlüssel konnte nicht gelesen werden (${cfg.privateKeyPath}): ${String(err)}`);
      }
      if (cfg.passphrase) {
        const passphrase = await this.creds.getPassphrase(profile);
        if (passphrase === undefined) {
          throw new Error('Anmeldung abgebrochen.');
        }
        connectConfig.passphrase = passphrase;
      }
    } else if (cfg.agent) {
      connectConfig.agent = cfg.agent;
    }

    if (passwordAuth) {
      const obtained = await this.creds.getPassword(profile, attempt > 0);
      if (!obtained) {
        throw new Error('Anmeldung abgebrochen.');
      }
      connectConfig.password = obtained.value;
      if (obtained.source === 'prompt') {
        promptedPassword = obtained.value;
      }
    } else if (cfg.password) {
      connectConfig.password = (await this.creds.resolveLiteral(cfg.password)) ?? cfg.password;
    }

    if (cfg.hostKeyChecking !== 'off') {
      connectConfig.hostVerifier = makeHostVerifier({
        mode: cfg.hostKeyChecking,
        knownHostsFile: cfg.knownHostsFile,
        host: cfg.host,
        port: cfg.port,
        displayName: profile.displayName,
      });
    }

    // Ggf. über Jump-Hosts verbinden: liefert den Socket zum Zielserver.
    let jumpClients: Client[] = [];
    try {
      const chain = await this.connectHopChain(profile, onDrop);
      jumpClients = chain.jumpClients;
      if (chain.sock) {
        connectConfig.sock = chain.sock;
      }
    } catch (err) {
      throw new Error(`Jump-Host-Verbindung fehlgeschlagen: ${err instanceof Error ? err.message : String(err)}`);
    }

    log.info(`Verbinde mit ${cfg.username}@${cfg.host}:${cfg.port} …`);
    let client: Client;
    try {
      client = await this.spawnClient(connectConfig, `${cfg.host}:${cfg.port}`, onDrop);
    } catch (err) {
      jumpClients.forEach((c) => c.end());
      const message = err instanceof Error ? err.message : String(err);
      if (attempt === 0 && passwordAuth && /authentication/i.test(message)) {
        log.warn(`Anmeldung fehlgeschlagen für ${profile.displayName}, frage Passwort erneut ab.`);
        this.creds.invalidate(profile);
        return this.connect(profile, attempt + 1, onDrop);
      }
      throw err;
    }

    if (promptedPassword !== undefined) {
      void this.creds.offerStore(profile, promptedPassword);
    }

    try {
      const sftp = cfg.sudo ? await this.openElevatedSftp(client, profile, 0) : await this.openPlainSftp(client);
      const suffix = cfg.sudo ? ` (hochgestuft auf ${cfg.sudo.user} via sudo)` : '';
      const via = jumpClients.length > 0 ? ` über ${jumpClients.length} Jump-Host(s)` : '';
      log.info(`Verbunden: ${profile.displayName}${via}${suffix}`);
      return { client, sftp, jumpClients };
    } catch (err) {
      client.end();
      jumpClients.forEach((c) => c.end());
      throw err;
    }
  }

  private openPlainSftp(client: Client): Promise<SFTPWrapper> {
    return new Promise((resolve, reject) => {
      client.sftp((err, sftp) => (err ? reject(err) : resolve(sftp)));
    });
  }

  /** Baut nacheinander die Jump-Host-Verbindungen auf und liefert den Socket zum Ziel. */
  private async connectHopChain(
    profile: Profile,
    onDrop: () => void,
  ): Promise<{ sock?: Duplex; jumpClients: Client[] }> {
    const hops = profile.config.hops;
    if (hops.length === 0) {
      return { jumpClients: [] };
    }
    const jumpClients: Client[] = [];
    let sock: Duplex | undefined;
    // Nach dem Verbinden von hop[i] wird zur Adresse targets[i] weitergeleitet.
    const targets = [
      ...hops.slice(1).map((h) => ({ host: h.host, port: h.port })),
      { host: profile.config.host, port: profile.config.port },
    ];
    try {
      for (let i = 0; i < hops.length; i++) {
        const hop = hops[i];
        const hopCfg = await this.buildHopConnectConfig(profile, hop, sock);
        log.info(`Jump-Host: verbinde ${hop.username}@${hop.host}:${hop.port} …`);
        const client = await this.spawnClient(hopCfg, `${hop.host}:${hop.port}`, onDrop);
        jumpClients.push(client);
        sock = await forwardOut(client, targets[i].host, targets[i].port);
      }
    } catch (err) {
      jumpClients.forEach((c) => c.end());
      throw err;
    }
    return { sock, jumpClients };
  }

  private async buildHopConnectConfig(profile: Profile, hop: HopConfig, sock?: Duplex): Promise<ConnectConfig> {
    const cfg: ConnectConfig = {
      host: hop.host,
      port: hop.port,
      username: hop.username,
      readyTimeout: profile.config.connectTimeout,
      tryKeyboard: profile.config.interactiveAuth,
      sock,
    };
    if (hop.privateKeyPath) {
      cfg.privateKey = await fs.promises.readFile(hop.privateKeyPath);
      if (hop.passphrase) {
        cfg.passphrase = await this.creds.getPassphrase(profile);
      }
    } else if (hop.agent) {
      cfg.agent = hop.agent;
    } else if (hop.password) {
      cfg.password = (await this.creds.resolveLiteral(hop.password)) ?? hop.password;
    }
    if (profile.config.hostKeyChecking !== 'off') {
      cfg.hostVerifier = makeHostVerifier({
        mode: profile.config.hostKeyChecking,
        knownHostsFile: profile.config.knownHostsFile,
        host: hop.host,
        port: hop.port,
        displayName: `${hop.host} (Jump-Host)`,
      });
    }
    return cfg;
  }

  private async openElevatedSftp(client: Client, profile: Profile, attempt: number): Promise<SFTPWrapper> {
    const sudo = profile.config.sudo!;

    let serverPath = sudo.sftpServerPath;
    if (serverPath) {
      validateSftpServerPath(serverPath);
    } else {
      serverPath = await probeSftpServer(client);
      if (!serverPath) {
        throw new Error(
          'sftp-server-Programm auf dem Server nicht gefunden. Bitte "sudo.sftpServerPath" in der sftp.json setzen.',
        );
      }
      log.info(`sftp-server erkannt: ${serverPath}`);
    }

    const needPassword = sudo.password !== undefined;
    let password: string | undefined;
    let prompted = false;
    if (needPassword) {
      const obtained = await this.creds.getSudoPassword(profile, attempt > 0);
      if (!obtained) {
        throw new Error('sudo-Passwort-Eingabe abgebrochen.');
      }
      password = obtained.value;
      prompted = obtained.source === 'prompt';
    }

    const command = buildSudoCommand(serverPath, sudo.user, needPassword);
    log.info(`Hochstufung: ${command}`);
    try {
      const sftp = await openSudoSftp(client, command, password);
      if (prompted && password !== undefined) {
        void this.creds.offerStoreSudo(profile, password);
      }
      return sftp;
    } catch (err) {
      const base = err instanceof Error ? err.message : String(err);
      if (needPassword && attempt === 0) {
        log.warn(`sudo-Hochstufung fehlgeschlagen (${profile.displayName}), frage Passwort erneut ab.`);
        this.creds.invalidateSudo(profile);
        return this.openElevatedSftp(client, profile, attempt + 1);
      }
      const hint = needPassword
        ? ''
        : ' Tipp: NOPASSWD in sudoers einrichten oder in der sftp.json "sudo": { "password": true } setzen.';
      throw new Error(`Root-Hochstufung fehlgeschlagen: ${base}.${hint}`);
    }
  }

  private spawnClient(config: ConnectConfig, label: string, onDrop: () => void): Promise<Client> {
    return new Promise((resolve, reject) => {
      const client = new Client();
      let settled = false;

      client.on('ready', () => {
        settled = true;
        resolve(client);
      });

      client.on('error', (err) => {
        if (!settled) {
          settled = true;
          reject(err);
        } else {
          log.warn(`Verbindungsfehler (${label})`, err);
        }
        onDrop();
      });

      client.on('close', () => {
        log.debug(`Verbindung geschlossen: ${label}`);
        onDrop();
      });

      client.on('keyboard-interactive', (_name, _instructions, _lang, prompts, finish) => {
        void (async () => {
          const answers: string[] = [];
          for (const prompt of prompts) {
            const answer = await vscode.window.showInputBox({
              prompt: `${label}: ${prompt.prompt}`,
              password: !prompt.echo,
              ignoreFocusOut: true,
            });
            answers.push(answer ?? '');
          }
          finish(answers);
        })();
      });

      client.connect(config);
    });
  }

  async disconnect(profileId: string): Promise<void> {
    const pending = this.connections.get(profileId);
    this.connections.delete(profileId);
    if (pending) {
      try {
        const live = await pending;
        live.client.end();
        live.jumpClients.forEach((c) => c.end());
      } catch {
        // Verbindung war bereits tot
      }
    }
  }

  async disconnectAll(): Promise<void> {
    const ids = [...this.connections.keys()];
    for (const id of ids) {
      await this.disconnect(id);
    }
    if (ids.length > 0) {
      log.info('Alle SFTP-Verbindungen getrennt.');
    }
  }
}

/** Öffnet einen direct-tcpip-Kanal (Port-Weiterleitung) zum Ziel über client. */
function forwardOut(client: Client, dstHost: string, dstPort: number): Promise<Duplex> {
  return new Promise((resolve, reject) => {
    client.forwardOut('127.0.0.1', 0, dstHost, dstPort, (err, stream) => {
      if (err) {
        reject(err);
      } else {
        resolve(stream as unknown as Duplex);
      }
    });
  });
}
