import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import type { Profile } from './config';
import { log } from './logger';

const POLL = 300;
const GIVE_UP = 60_000;

/** The Git folder of the repository around dir, through the .git file of a worktree or submodule too. */
export async function gitDir(dir: string): Promise<string | undefined> {
  for (let at = dir; ; at = path.dirname(at)) {
    const git = path.join(at, '.git');
    const stats = await fs.promises.stat(git).catch(() => undefined);
    if (stats?.isDirectory()) {
      return git;
    }
    if (stats?.isFile()) {
      const target = /^gitdir: (.+)$/m.exec(await fs.promises.readFile(git, 'utf8'))?.[1];
      return target && path.resolve(at, target.trim());
    }
    if (path.dirname(at) === at) {
      return undefined;
    }
  }
}

/**
 * The branch checked out around dir; undefined without a repository or on no branch. Git writes
 * the files of the new branch first and names it in HEAD last, so while it holds its lock, and
 * until HEAD reads the same twice, the answer would be the old branch.
 */
export async function currentBranch(dir: string): Promise<string | undefined> {
  const git = await gitDir(dir);
  if (!git) {
    return undefined;
  }
  let before: string | undefined;
  for (const end = Date.now() + GIVE_UP; Date.now() < end; ) {
    const locked = await fs.promises.stat(path.join(git, 'index.lock')).then(
      () => true,
      () => false,
    );
    const head = locked ? undefined : await fs.promises.readFile(path.join(git, 'HEAD'), 'utf8').catch(() => undefined);
    if (head !== undefined && head === before) {
      return /^ref: refs\/heads\/(.+)$/m.exec(head)?.[1].trim();
    }
    before = head;
    await new Promise((done) => setTimeout(done, POLL));
  }
  return undefined;
}

/** The branch, and whether this profile is protected or takes no uploads from that branch. */
export async function guardState(profile: Profile): Promise<{ branch: string | undefined; guarded: boolean }> {
  const branch = await currentBranch(profile.localRoot);
  const { protected: isProtected, branches } = profile.config;
  return { branch, guarded: isProtected || (branches !== undefined && (branch === undefined || !branches.includes(branch))) };
}

/** Why this profile's server is not to be changed without a question (D13), or undefined. */
export async function guardReason(profile: Profile): Promise<string | undefined> {
  const { protected: isProtected, branches, host } = profile.config;
  const reasons: string[] = [];
  if (isProtected) {
    reasons.push(vscode.l10n.t('"{0}" on {1} is a protected profile.', profile.displayName, host));
  }
  if (branches) {
    const branch = await currentBranch(profile.localRoot);
    if (branch === undefined || !branches.includes(branch)) {
      reasons.push(
        vscode.l10n.t(
          'You are on {0}, but "{1}" takes uploads from {2} only.',
          branch === undefined ? vscode.l10n.t('no Git branch') : `"${branch}"`,
          profile.displayName,
          branches.map((name) => `"${name}"`).join(', ') || vscode.l10n.t('no Git branch'),
        ),
      );
    }
  }
  return reasons.join('\n') || undefined;
}

/** For what nobody started, upload on save and the watcher: a guarded profile takes none of it. */
export async function autoPaused(profile: Profile, rel: string): Promise<boolean> {
  const reason = await guardReason(profile);
  if (reason) {
    const message = vscode.l10n.t('Not transferred automatically: {0}', rel);
    log.info(message, reason);
    vscode.window.setStatusBarMessage(`$(lock) ${message}`, 6000);
  }
  return reason !== undefined;
}

/** For what the user started: asks once if the profile is guarded. */
export async function confirmGuarded(profile: Profile, action: string): Promise<boolean> {
  const reason = await guardReason(profile);
  if (!reason) {
    return true;
  }
  const go = vscode.l10n.t('Continue');
  return (await vscode.window.showWarningMessage(`${action}?`, { modal: true, detail: reason }, go)) === go;
}
