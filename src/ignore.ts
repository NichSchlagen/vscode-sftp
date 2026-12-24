import * as crypto from 'crypto';
import { Minimatch } from 'minimatch';

/** Hidden name next to the target that a transfer writes to before it takes the real name. */
export const tempNameFor = (name: string): string => `.${name}.${crypto.randomBytes(6).toString('hex')}.tmp`;
const TEMP_NAME = /(^|\/)\.[^/]+\.[0-9a-f]{12}\.tmp$/;

/** An sftp.json at any depth, a nested project's included: it can hold passwords and never leaves the machine. */
export const isConfigFile = (file: string): boolean => /(^|[\\/])\.vscode[\\/]sftp\.json$/i.test(file);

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

export class IgnoreMatcher {
  private readonly rules: IgnoreRule[];
  private readonly hasNegation: boolean;
  private readonly cache = new Map<string, boolean>();

  constructor(patterns: string[]) {
    this.rules = compileIgnore(patterns);
    this.hasNegation = this.rules.some((r) => r.negated);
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
    if (isConfigFile(rel)) {
      return true; // Zugangsdaten niemals übertragen
    }
    if (TEMP_NAME.test(rel)) {
      return true; // a transfer still writing, or one that crashed: never a file of the project
    }
    const cached = this.cache.get(rel);
    if (cached !== undefined) {
      return cached;
    }
    let verdict: boolean | undefined;
    for (const rule of this.rules) {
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
    if (this.cache.size > 20000) {
      this.cache.clear();
    }
    this.cache.set(rel, result);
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
    const contentsIgnored = this.rules.some((r) => !r.negated && r.dirMatchers.some((m) => m.match(rel)));
    if (!contentsIgnored) {
      return false;
    }
    if (!this.hasNegation) {
      return true;
    }
    // Könnte ein Negationsmuster einen Pfad unterhalb von rel wieder aufnehmen?
    const negationInside = this.rules.some((r) => r.negated && r.matchers.some((m) => m.match(rel, true)));
    return !negationInside;
  }
}
