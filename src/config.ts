import * as vscode from 'vscode';
import * as path from 'path';
import * as os from 'os';
import { parse as parseJsonc, ParseError } from 'jsonc-parser';
import { Minimatch } from 'minimatch';
import { HostKeyChecking, defaultKnownHostsFile } from './hostkeys';
import { readSshConfigHost } from './sshConfig';
import { log, showError } from './logger';

export const CONFIG_PATH = '.vscode/sftp.json';
const DEFAULT_IGNORE = ['.git', '.vscode', '.DS_Store'];

export interface WatcherConfig {
  files: string;
  autoUpload: boolean;
  autoDelete: boolean;
}

export interface SudoConfig {
  user: string;
  password?: string | true;
  sftpServerPath?: string;
}

export interface HopConfig {
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string | true;
  agent?: string;
}

export interface HooksConfig {
  beforeUpload?: string[];
  afterUpload?: string[];
  afterSync?: string[];
}

export interface ResolvedConfig {
  name: string;
  host: string;
  port: number;
  username: string;
  password?: string;
  privateKeyPath?: string;
  passphrase?: string | true;
  agent?: string;
  interactiveAuth: boolean;
  remotePath: string;
  context?: string;
  owner?: string | number;
  group?: string | number;
  sudo?: SudoConfig;
  hops: HopConfig[];
  hostKeyChecking: HostKeyChecking;
  knownHostsFile: string;
  hooks?: HooksConfig;
  useTempFile: boolean;
  uploadOnSave: boolean;
  downloadOnOpen: boolean;
  conflictCheck: boolean;
  confirmSync: boolean;
  ignore: string[];
  watcher?: WatcherConfig;
  concurrency: number;
  connectTimeout: number;
  keepaliveInterval: number;
}

type RawConfig = Record<string, unknown>;

/** Kompilierte Ignore-Regel (gitignore-ähnliche Semantik). */
interface IgnoreRule {
  /** true bei "!muster" – nimmt zuvor ignorierte Pfade wieder auf. */
  negated: boolean;
  /** Matcher für den Pfad selbst (inkl. Inhalte gematchter Verzeichnisse). */
  matchers: Minimatch[];
  /** Matcher für Verzeichnisse, deren gesamter Inhalt vom Muster erfasst wird (z. B. Basis von "foo/**"). */
  dirMatchers: Minimatch[];
}

const MM_OPTS = { dot: true } as const;

/**
 * Übersetzt Ignore-Muster in Regeln:
 * - "!muster" negiert (Datei wird wieder aufgenommen, sofern kein Elternordner ignoriert ist),
 * - Muster ohne "/" gelten in jeder Tiefe (wie .gitignore),
 * - führendes "/" verankert am Projektstamm,
 * - Muster, die ein Verzeichnis treffen, erfassen auch dessen Inhalt.
 */
function compileIgnore(patterns: string[]): IgnoreRule[] {
  const rules: IgnoreRule[] = [];
  for (const raw of patterns) {
    let p = raw.trim();
    let negated = false;
    if (p.startsWith('!')) {
      negated = true;
      p = p.slice(1);
    }
    const anchored = p.startsWith('/');
    p = p.replace(/^\/+/, '').replace(/\/+$/, '');
    if (!p) {
      continue;
    }
    const variants = new Set<string>([p, `${p}/**`]);
    if (!anchored && !p.includes('/')) {
      // ohne Slash: in jeder Tiefe gültig (gitignore-Verhalten)
      variants.add(`**/${p}`);
      variants.add(`**/${p}/**`);
    }
    const matchers = [...variants].map((v) => new Minimatch(v, MM_OPTS));
    const dirMatchers: Minimatch[] = [];
    if (p.endsWith('/**')) {
      // "foo/**": Verzeichnis foo selbst bleibt, Inhalt ist komplett erfasst
      const base = p.slice(0, -3);
      if (base) {
        dirMatchers.push(new Minimatch(base, MM_OPTS));
        if (!anchored && !base.includes('/')) {
          dirMatchers.push(new Minimatch(`**/${base}`, MM_OPTS));
        }
      }
    }
    rules.push({ negated, matchers, dirMatchers });
  }
  return rules;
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

function defaultAgent(): string | undefined {
  if (process.platform === 'win32') {
    return '\\\\.\\pipe\\openssh-ssh-agent';
  }
  return process.env.SSH_AUTH_SOCK;
}

function slug(value: string): string {
  const cleaned = value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
  return cleaned || 'profil';
}

function parseHop(raw: RawConfig): HopConfig | undefined {
  const host = typeof raw.host === 'string' ? raw.host.trim() : '';
  const username = typeof raw.username === 'string' ? raw.username.trim() : '';
  if (!host || !username) {
    return undefined;
  }
  let agent: string | undefined;
  if (raw.agent === true) {
    agent = defaultAgent();
  } else if (typeof raw.agent === 'string' && raw.agent) {
    agent = raw.agent.startsWith('$') ? process.env[raw.agent.slice(1)] : raw.agent;
  }
  return {
    host,
    port: typeof raw.port === 'number' ? raw.port : 22,
    username,
    password: typeof raw.password === 'string' && raw.password ? raw.password : undefined,
    privateKeyPath:
      typeof raw.privateKeyPath === 'string' && raw.privateKeyPath ? expandHome(raw.privateKeyPath) : undefined,
    passphrase: raw.passphrase === true ? true : typeof raw.passphrase === 'string' ? raw.passphrase : undefined,
    agent,
  };
}

/** OpenSSH-ProxyJump „user@host:port,user2@host2" → Hop-Kette. */
function parseProxyJump(spec: string, fallbackUser: string): HopConfig[] {
  const hops: HopConfig[] = [];
  for (const part of spec.split(',').map((s) => s.trim()).filter(Boolean)) {
    const at = part.lastIndexOf('@');
    const user = at >= 0 ? part.slice(0, at) : fallbackUser;
    const hostPort = at >= 0 ? part.slice(at + 1) : part;
    const colon = hostPort.lastIndexOf(':');
    const host = colon >= 0 ? hostPort.slice(0, colon) : hostPort;
    const port = colon >= 0 ? Number.parseInt(hostPort.slice(colon + 1), 10) || 22 : 22;
    if (host) {
      hops.push({ host, port, username: user });
    }
  }
  return hops;
}

function toStringList(value: unknown): string[] | undefined {
  if (typeof value === 'string' && value.trim()) {
    return [value];
  }
  if (Array.isArray(value)) {
    const list = value.filter((v): v is string => typeof v === 'string' && v.trim().length > 0);
    return list.length > 0 ? list : undefined;
  }
  return undefined;
}

function resolveRaw(raw: RawConfig, errors: string[]): ResolvedConfig | undefined {
  // ~/.ssh/config-Alias auflösen und als Vorgaben einmischen (explizite Werte gewinnen).
  let sshHops: HopConfig[] = [];
  if (typeof raw.sshConfigHost === 'string' && raw.sshConfigHost.trim()) {
    const alias = raw.sshConfigHost.trim();
    const cfgFile = typeof raw.sshConfigFile === 'string' ? raw.sshConfigFile : undefined;
    const sshCfg = readSshConfigHost(alias, cfgFile);
    if (!sshCfg) {
      log.warn(vscode.l10n.t('~/.ssh/config: no matching host entry found for "{0}".', alias));
    } else {
      raw = {
        host: sshCfg.hostName ?? alias,
        username: sshCfg.user,
        port: sshCfg.port,
        privateKeyPath: sshCfg.identityFile,
        ...raw, // Werte aus sftp.json haben Vorrang
      };
      if (sshCfg.proxyJump && raw.hop === undefined) {
        sshHops = parseProxyJump(sshCfg.proxyJump, (raw.username as string) ?? '');
      }
    }
  }

  const host = typeof raw.host === 'string' ? raw.host.trim() : '';
  const username = typeof raw.username === 'string' ? raw.username.trim() : '';
  let remotePath = typeof raw.remotePath === 'string' ? raw.remotePath.trim() : '';

  if (!host) errors.push(vscode.l10n.t('"host" is missing or empty.'));
  if (!username) errors.push(vscode.l10n.t('"username" is missing or empty.'));
  if (!remotePath) {
    errors.push(vscode.l10n.t('"remotePath" is missing or empty.'));
  } else if (!remotePath.startsWith('/')) {
    errors.push(vscode.l10n.t('"remotePath" must be an absolute path (starting with "/"): {0}', remotePath));
  }
  if (errors.length > 0) {
    return undefined;
  }
  remotePath = path.posix.normalize(remotePath);
  if (remotePath !== '/' ) {
    remotePath = remotePath.replace(/\/+$/, '');
  }

  // Jump-Hosts: explizite "hop"-Angabe hat Vorrang vor ProxyJump aus ssh_config.
  let hops: HopConfig[] = sshHops;
  if (raw.hop !== undefined) {
    const rawHops = Array.isArray(raw.hop) ? raw.hop : [raw.hop];
    hops = rawHops
      .filter((h): h is RawConfig => Boolean(h) && typeof h === 'object')
      .map((h) => parseHop(h))
      .filter((h): h is HopConfig => h !== undefined);
  }

  const hostKeyRaw = typeof raw.hostKeyChecking === 'string' ? raw.hostKeyChecking : 'ask';
  const hostKeyChecking: HostKeyChecking = (['ask', 'strict', 'accept-new', 'off'] as const).includes(
    hostKeyRaw as HostKeyChecking,
  )
    ? (hostKeyRaw as HostKeyChecking)
    : 'ask';

  let hooks: HooksConfig | undefined;
  const rawHooks = raw.hooks as RawConfig | undefined;
  if (rawHooks && typeof rawHooks === 'object' && !Array.isArray(rawHooks)) {
    const beforeUpload = toStringList(rawHooks.beforeUpload);
    const afterUpload = toStringList(rawHooks.afterUpload);
    const afterSync = toStringList(rawHooks.afterSync);
    if (beforeUpload || afterUpload || afterSync) {
      hooks = { beforeUpload, afterUpload, afterSync };
    }
  }

  let agent: string | undefined;
  if (raw.agent === true) {
    agent = defaultAgent();
  } else if (typeof raw.agent === 'string' && raw.agent) {
    agent = raw.agent.startsWith('$') ? process.env[raw.agent.slice(1)] : raw.agent;
  }

  let sudo: SudoConfig | undefined;
  if (raw.sudo === true) {
    sudo = { user: 'root' };
  } else if (raw.sudo && typeof raw.sudo === 'object' && !Array.isArray(raw.sudo)) {
    const rawSudo = raw.sudo as RawConfig;
    if (rawSudo.enabled !== false) {
      sudo = {
        user: typeof rawSudo.user === 'string' && rawSudo.user.trim() ? rawSudo.user.trim() : 'root',
        password:
          rawSudo.password === true ? true : typeof rawSudo.password === 'string' ? rawSudo.password : undefined,
        sftpServerPath:
          typeof rawSudo.sftpServerPath === 'string' && rawSudo.sftpServerPath.trim()
            ? rawSudo.sftpServerPath.trim()
            : undefined,
      };
    }
  }

  let watcher: WatcherConfig | undefined;
  const rawWatcher = raw.watcher as RawConfig | undefined;
  if (rawWatcher && typeof rawWatcher.files === 'string' && rawWatcher.files) {
    watcher = {
      files: rawWatcher.files,
      autoUpload: rawWatcher.autoUpload !== false,
      autoDelete: rawWatcher.autoDelete === true,
    };
  }

  const parseIdOrName = (value: unknown): string | number | undefined => {
    if (typeof value === 'number' && Number.isInteger(value) && value >= 0) {
      return value;
    }
    if (typeof value === 'string' && value.trim()) {
      return value.trim();
    }
    return undefined;
  };

  return {
    name: typeof raw.name === 'string' && raw.name ? raw.name : host,
    host,
    port: typeof raw.port === 'number' ? raw.port : 22,
    username,
    password: typeof raw.password === 'string' && raw.password ? raw.password : undefined,
    privateKeyPath:
      typeof raw.privateKeyPath === 'string' && raw.privateKeyPath ? expandHome(raw.privateKeyPath) : undefined,
    passphrase: raw.passphrase === true ? true : typeof raw.passphrase === 'string' ? raw.passphrase : undefined,
    agent,
    interactiveAuth: raw.interactiveAuth !== false,
    remotePath,
    context: typeof raw.context === 'string' && raw.context ? raw.context : undefined,
    owner: parseIdOrName(raw.owner),
    group: parseIdOrName(raw.group),
    sudo,
    hops,
    hostKeyChecking,
    knownHostsFile:
      typeof raw.knownHostsFile === 'string' && raw.knownHostsFile
        ? expandHome(raw.knownHostsFile)
        : defaultKnownHostsFile(),
    hooks,
    useTempFile: raw.useTempFile === true,
    uploadOnSave: raw.uploadOnSave === true,
    downloadOnOpen: raw.downloadOnOpen === true,
    conflictCheck: raw.conflictCheck === true,
    confirmSync: raw.confirmSync === true,
    ignore: Array.isArray(raw.ignore) ? raw.ignore.filter((p): p is string => typeof p === 'string') : DEFAULT_IGNORE,
    watcher,
    concurrency: typeof raw.concurrency === 'number' && raw.concurrency >= 1 ? Math.min(raw.concurrency, 64) : 4,
    connectTimeout: typeof raw.connectTimeout === 'number' ? raw.connectTimeout : 10000,
    keepaliveInterval: typeof raw.keepaliveInterval === 'number' ? raw.keepaliveInterval : 15000,
  };
}

export class Profile {
  readonly localRoot: string;
  private readonly ignoreRules: IgnoreRule[];
  private readonly hasNegation: boolean;
  private readonly ignoreCache = new Map<string, boolean>();

  constructor(
    readonly id: string,
    readonly folder: vscode.WorkspaceFolder,
    readonly config: ResolvedConfig,
  ) {
    this.localRoot = config.context ? path.resolve(folder.uri.fsPath, config.context) : folder.uri.fsPath;
    this.ignoreRules = compileIgnore(config.ignore);
    this.hasNegation = this.ignoreRules.some((r) => r.negated);
  }

  get displayName(): string {
    return this.config.name;
  }

  /** Relativer Posix-Pfad unterhalb der lokalen Wurzel, undefined wenn außerhalb. */
  relFromLocal(fsPath: string): string | undefined {
    const rel = path.relative(this.localRoot, fsPath);
    if (rel === '') {
      return '';
    }
    if (rel.startsWith('..') || path.isAbsolute(rel)) {
      return undefined;
    }
    return rel.split(path.sep).join('/');
  }

  /** Relativer Pfad unterhalb von remotePath, undefined wenn außerhalb. */
  relFromRemote(remotePath: string): string | undefined {
    const base = this.config.remotePath;
    const norm = path.posix.normalize(remotePath);
    if (norm === base) {
      return '';
    }
    const withSlash = base === '/' ? '/' : `${base}/`;
    if (!norm.startsWith(withSlash)) {
      return undefined;
    }
    return norm.slice(withSlash.length);
  }

  localToRemote(fsPath: string): string | undefined {
    const rel = this.relFromLocal(fsPath);
    if (rel === undefined) {
      return undefined;
    }
    return path.posix.join(this.config.remotePath, rel);
  }

  remoteToLocal(remotePath: string): string | undefined {
    const rel = this.relFromRemote(remotePath);
    if (rel === undefined) {
      return undefined;
    }
    return rel === '' ? this.localRoot : path.join(this.localRoot, ...rel.split('/'));
  }

  /**
   * Gitignore-ähnliche Auswertung: Regeln werden der Reihe nach angewendet,
   * die letzte passende Regel gewinnt ("!" nimmt wieder auf). Liegt ein
   * Elternverzeichnis auf der Ignore-Liste, ist eine Wiederaufnahme darunter
   * nicht möglich (wie bei .gitignore).
   */
  isIgnored(rel: string): boolean {
    if (!rel) {
      return false;
    }
    if (rel === '.vscode/sftp.json') {
      return true; // Zugangsdaten niemals übertragen
    }
    const cached = this.ignoreCache.get(rel);
    if (cached !== undefined) {
      return cached;
    }
    let verdict: boolean | undefined;
    for (const rule of this.ignoreRules) {
      if (rule.matchers.some((m) => m.match(rel))) {
        verdict = !rule.negated;
      }
    }
    let result = verdict === true;
    if (!result) {
      // Elternregel: unter einem ignorierten Verzeichnis gibt es kein Zurück
      const slash = rel.lastIndexOf('/');
      if (slash > 0 && this.isIgnored(rel.slice(0, slash))) {
        result = true;
      }
    }
    if (this.ignoreCache.size > 20000) {
      this.ignoreCache.clear();
    }
    this.ignoreCache.set(rel, result);
    return result;
  }

  /**
   * true, wenn ein Verzeichnis beim Rekursieren komplett übersprungen werden
   * darf: entweder ist es selbst ignoriert, oder sein gesamter Inhalt ist
   * erfasst (z. B. "cache/**") und kein "!"-Muster könnte darunter greifen.
   */
  shouldPruneDir(rel: string): boolean {
    if (!rel) {
      return false;
    }
    if (this.isIgnored(rel)) {
      return true;
    }
    const contentsIgnored = this.ignoreRules.some(
      (r) => !r.negated && r.dirMatchers.some((m) => m.match(rel)),
    );
    if (!contentsIgnored) {
      return false;
    }
    if (!this.hasNegation) {
      return true;
    }
    // Könnte ein Negationsmuster einen Pfad unterhalb von rel wieder aufnehmen?
    const negationInside = this.ignoreRules.some(
      (r) => r.negated && r.matchers.some((m) => m.match(rel, true)),
    );
    return !negationInside;
  }

  remoteUri(remotePath: string): vscode.Uri {
    return vscode.Uri.from({ scheme: 'sftp', authority: this.id, path: remotePath });
  }
}

export class ConfigManager {
  private byFolder = new Map<string, Profile[]>();
  private profileChoices = new Map<string, string[]>();
  private uploadOnSaveOverride = new Map<string, boolean>();
  private readonly _onDidChange = new vscode.EventEmitter<void>();
  readonly onDidChange = this._onDidChange.event;

  constructor(private readonly context: vscode.ExtensionContext) {}

  get profiles(): Profile[] {
    return [...this.byFolder.values()].flat();
  }

  get hasAnyConfig(): boolean {
    return this.profiles.length > 0;
  }

  getProfile(id: string): Profile | undefined {
    return this.profiles.find((p) => p.id === id);
  }

  /** Profil, dessen lokale Wurzel den Pfad enthält; bei mehreren das mit der längsten Wurzel. */
  bestProfileForLocal(fsPath: string): Profile | undefined {
    let best: Profile | undefined;
    for (const profile of this.profiles) {
      if (profile.relFromLocal(fsPath) === undefined) {
        continue;
      }
      if (!best || profile.localRoot.length > best.localRoot.length) {
        best = profile;
      }
    }
    return best;
  }

  effectiveUploadOnSave(profile: Profile): boolean {
    return this.uploadOnSaveOverride.get(profile.id) ?? profile.config.uploadOnSave;
  }

  /** Schaltet Upload-on-Save für die laufende Sitzung um; liefert den neuen Zustand. */
  toggleUploadOnSave(profile: Profile): boolean {
    const next = !this.effectiveUploadOnSave(profile);
    this.uploadOnSaveOverride.set(profile.id, next);
    return next;
  }

  private activeProfileKey(folder: vscode.WorkspaceFolder): string {
    return `sftp.activeProfile:${folder.uri.toString()}`;
  }

  async reload(): Promise<void> {
    const byFolder = new Map<string, Profile[]>();
    const profileChoices = new Map<string, string[]>();
    const usedIds = new Set<string>();

    for (const folder of vscode.workspace.workspaceFolders ?? []) {
      const configUri = vscode.Uri.joinPath(folder.uri, CONFIG_PATH);
      let text: string;
      try {
        text = new TextDecoder().decode(await vscode.workspace.fs.readFile(configUri));
      } catch {
        continue; // keine Konfiguration in diesem Ordner
      }

      const parseErrors: ParseError[] = [];
      const parsed: unknown = parseJsonc(text, parseErrors, { allowTrailingComma: true });
      if (parseErrors.length > 0) {
        void showError(vscode.l10n.t('Syntax error in {0} ({1})', CONFIG_PATH, folder.name));
        continue;
      }

      const raws: RawConfig[] = [];
      if (Array.isArray(parsed)) {
        for (const entry of parsed) {
          if (entry && typeof entry === 'object') {
            raws.push(entry as RawConfig);
          }
        }
      } else if (parsed && typeof parsed === 'object') {
        const root = parsed as RawConfig;
        const profilesMap = root.profiles as Record<string, RawConfig> | undefined;
        if (profilesMap && typeof profilesMap === 'object' && !Array.isArray(profilesMap)) {
          const names = Object.keys(profilesMap);
          if (names.length === 0) {
            void showError(vscode.l10n.t('"profiles" in {0}/{1} is empty.', folder.name, CONFIG_PATH));
            continue;
          }
          profileChoices.set(folder.uri.toString(), names);
          let active = this.context.workspaceState.get<string>(this.activeProfileKey(folder));
          if (!active || !names.includes(active)) {
            active = typeof root.defaultProfile === 'string' && names.includes(root.defaultProfile)
              ? root.defaultProfile
              : names[0];
          }
          const { profiles: _profiles, defaultProfile: _default, ...base } = root;
          const overrides = profilesMap[active] ?? {};
          raws.push({ ...base, ...overrides, name: (overrides.name as string) ?? active });
        } else {
          raws.push(root);
        }
      }

      const resolvedProfiles: Profile[] = [];
      for (const raw of raws) {
        const errors: string[] = [];
        const resolved = resolveRaw(raw, errors);
        if (!resolved) {
          void showError(vscode.l10n.t('Invalid SFTP configuration in {0}: {1}', folder.name, errors.join(' ')));
          continue;
        }
        let id = `${slug(folder.name)}.${slug(resolved.name)}`;
        let counter = 2;
        while (usedIds.has(id)) {
          id = `${slug(folder.name)}.${slug(resolved.name)}-${counter++}`;
        }
        usedIds.add(id);
        resolvedProfiles.push(new Profile(id, folder, resolved));
      }
      if (resolvedProfiles.length > 0) {
        byFolder.set(folder.uri.toString(), resolvedProfiles);
      }
    }

    this.byFolder = byFolder;
    this.profileChoices = profileChoices;
    await vscode.commands.executeCommand('setContext', 'sftp.hasConfig', this.hasAnyConfig);
    log.info(vscode.l10n.t('Configuration loaded: {0} profile(s) active.', this.profiles.length));
    this._onDidChange.fire();
  }

  async switchProfile(): Promise<void> {
    const foldersWithChoices = (vscode.workspace.workspaceFolders ?? []).filter((folder) =>
      this.profileChoices.has(folder.uri.toString()),
    );
    if (foldersWithChoices.length === 0) {
      void vscode.window.showInformationMessage(
        vscode.l10n.t('The configuration does not define alternative profiles ("profiles" in sftp.json).'),
      );
      return;
    }
    let folder = foldersWithChoices[0];
    if (foldersWithChoices.length > 1) {
      const picked = await vscode.window.showQuickPick(
        foldersWithChoices.map((f) => ({ label: f.name, folder: f })),
        { placeHolder: vscode.l10n.t('Choose project folder') },
      );
      if (!picked) {
        return;
      }
      folder = picked.folder;
    }
    const names = this.profileChoices.get(folder.uri.toString()) ?? [];
    const current = this.context.workspaceState.get<string>(this.activeProfileKey(folder));
    const picked = await vscode.window.showQuickPick(
      names.map((name) => ({ label: name, description: name === current ? vscode.l10n.t('active') : undefined })),
      { placeHolder: vscode.l10n.t('Choose SFTP profile') },
    );
    if (!picked) {
      return;
    }
    await this.context.workspaceState.update(this.activeProfileKey(folder), picked.label);
    await this.reload();
    void vscode.window.showInformationMessage(vscode.l10n.t('SFTP profile switched: {0}', picked.label));
  }
}
