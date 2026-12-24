# Conventions

A VS Code extension that uploads, downloads, syncs and edits files on a server over SFTP,
configured by one `.vscode/sftp.json` per project. Its display name is *Pendel – SFTP Sync*
(*Pendel* for short: it swings between the project and the server), its extension id
`pendel`, its command and setting prefix `sftp.`.

Everything committed is in English: identifiers, comments, documentation, commit messages.
What the user reads is in English and German, and always both
([D8](decisions/d08-strings-in-two-languages.md)).

This file records what the project has settled on. The mechanics of contributing are in
[CONTRIBUTING.md](../CONTRIBUTING.md), and the reasoning behind individual decisions is in
[decisions/](decisions/).

## Product thesis

Point a project at a server in one small file and stop thinking about the transfer. Save, and
the file is there. Sync, and only what changed moves, in the direction it changed. Nothing is
deleted or overwritten on either side without being shown first.

Three differentiators. Every design decision is checked against them:

1. **Safe by default.** Host keys are checked, secrets stay out of the configuration, and a
   deletion or a conflict is always previewed before it happens.
2. **Sync that remembers.** The state both sides last agreed on is kept per file, so a sync
   knows which side changed, carries deletions across, and calls a change on both sides a
   conflict instead of letting the newer one win
   ([D5](decisions/d05-sync-remembers-the-last-agreed-state.md)).
3. **The server as a place to work.** Remote files open, save and diff in the editor
   directly, a terminal opens where the files are, and all of it rides on the connection
   already open.

## Fixed technology decisions

Settled, and re-opened only by a reason that has not already been weighed below.

| Concern | Choice |
| --- | --- |
| Language | TypeScript, `strict`, compiled by `tsc` to CommonJS in `out/` |
| Host | The VS Code extension API, oldest supported version in `engines.vscode` |
| SSH and SFTP | `ssh2`, one pooled connection per profile ([D4](decisions/d04-one-connection-per-profile.md)) |
| Configuration | `.vscode/sftp.json`, JSONC through `jsonc-parser`, validated by `schemas/sftp.schema.json` |
| Ignore patterns | `minimatch`, with gitignore-style negation on top (`src/ignore.ts`) |
| Translations | `package.nls*.json` for the manifest, `vscode.l10n` for runtime strings |
| Tests | `node:test`, against modules that do not import `vscode` at runtime; `src/transfer.ts` runs against a stub of it and a local folder as the server |
| Delivery | A `.vsix` built by `vsce`, attached to a GitHub release and published from there to the VS Code Marketplace ([D9](decisions/d09-marketplace-through-trusted-publishing.md)) |
| Licence | MIT ([D1](decisions/d01-mit.md)) |

No runtime dependency is added for something a few lines do.

## Architecture invariants

These are not negotiable. A change that requires breaking one needs a discussion first.

1. **Every remote operation goes through `ConnectionPool`.** Nothing opens its own SSH
   client. The pool keeps one connection per profile alive, rebuilds it when it drops, and
   is the only place that knows about jump hosts and `sudo`
   ([D4](decisions/d04-one-connection-per-profile.md),
   [D6](decisions/d06-root-through-sudo-sftp-server.md)).
2. **`.vscode/sftp.json` never leaves the machine.** It is ignored by every transfer,
   at any depth, whatever the `ignore` list says. Nor is one read from a server: a workspace
   folder opened through `sftp://` has no configuration, because it could run commands here.
3. **Secrets are never written to settings or files.** A password or passphrase comes from
   the configuration value, the session cache, VS Code's `SecretStorage` or a prompt, in that
   order (`src/creds.ts`). A configuration value may name a source (`$ENV`, `cmd:`) instead
   of holding the secret.
4. **Host keys are checked unless the user switched it off.** The default is `ask`, and a
   changed key is a warning, never a silent accept.
5. **Nothing is deleted, and no conflict resolved, without a preview.** Deletions and
   conflicts in a sync are always shown for confirmation; a conflict starts unchecked. A
   transfer in one direction asks before it overwrites a change the other side has never had
   ([D10](decisions/d10-no-overwrite-without-a-question.md)). Unless `backup` is off, the
   server's version is kept here first, or nothing is changed
   ([D12](decisions/d12-a-backup-before-the-server-loses-a-version.md)).
6. **Remote files are edited through `sftp://`, not through temporary copies**
   ([D7](decisions/d07-remote-files-through-a-file-system-provider.md)).
7. **Anything that becomes part of a shell command on the server is validated first.** A
   path, a user or a group name that reaches `sudo`, `chown` or `id` is checked against a
   strict pattern; a value that does not match is refused, not quoted around.
8. **Sync planning is pure.** Deciding what moves is a function of the two listings and the
   stored state (`src/syncState.ts`), with no I/O in it, which is what makes it testable.

## Layout

```
src/extension.ts    Activation: builds the services and wires them together
src/commands.ts     Every command the manifest declares
src/config.ts       Reading sftp.json: profiles, defaults, ~/.ssh/config, validation
src/creds.ts        Passwords and passphrases: cache, SecretStorage, prompt
src/secretSource.ts A configuration value that names its secret: $ENV, cmd:
src/pool.ts         One SSH/SFTP connection per profile, keepalive, jump hosts
src/hostkeys.ts     known_hosts checking
src/elevate.ts      sudo: finding and starting sftp-server as another user (D6)
src/sshConfig.ts    The Host blocks of ~/.ssh/config
src/sftpOps.ts      SFTP primitives: stat, walk, mkdir -p, atomic replace
src/transfer.ts     Upload, download and the three sync directions
src/syncState.ts    The last agreed state per file, and sync planning (D5)
src/pending.ts      Marks files not uploaded yet, in the explorer and the status bar (D11)
src/pendingView.ts  The same files as a list by profile, in the side bar
src/backup.ts       Server versions kept before they are overwritten or deleted (D12)
src/guard.ts        Protected profiles and the branches they take uploads from (D13)
src/stateStore.ts   That state on disk, shared by all windows (D14)
src/ignore.ts       gitignore-style patterns with negation
src/limiter.ts      Concurrency limit for parallel transfers
src/ownership.ts    chown after upload, names resolved once per connection
src/hooks.ts        Remote commands on upload and sync
src/watcher.ts      Transfers for files changed outside VS Code
src/fsProvider.ts   The sftp:// file system (D7)
src/explorer.ts     The remote explorer view
src/terminal.ts     An SSH shell in a VS Code terminal
src/statusBar.ts    Status bar item and quick menu
src/logger.ts       The output channel
src/test/           Unit tests, run by node:test against out/
l10n/               Runtime translations (German)
schemas/            The JSON schema for sftp.json
resources/          Icons
docs/               Conventions and decisions
```

Settled design questions and their reasoning are in [decisions/](decisions/). A proposal it
already rules on needs to argue with the entry rather than ignore it, and changing one means
editing that file and saying why, not quietly diverging from it in code.

## Scope fence

The line between what this extension does and what it does not. It is not tied to a tag: a
release moves things across it rather than retiring it.

**In:** SFTP over SSH; password, key with passphrase, agent and keyboard-interactive
authentication; jump hosts; host key checking against `known_hosts`; the `HostName`, `User`,
`Port`, `IdentityFile` and `ProxyJump` of a `~/.ssh/config` host; profiles and several
mappings per workspace, multi-root included; upload on save, download on open, a file
watcher; sync in three directions, mirroring, preview and conflict detection; a mark on files not
uploaded yet; backups of what is replaced on the server; protected
profiles, by Git branch too; atomic upload;
`owner` and `group`; elevation through `sudo`; remote hooks; the remote explorer, the
`sftp://` file system, diff against the server, an SSH terminal.

**Out, for now:** `Include` and `Match` in `~/.ssh/config`. Reopening it starts with a
configuration that needs it.

**Out for good:** plain FTP and FTPS ([D3](decisions/d03-sftp-only.md)).

## Quality gates

- `make check` is the gate: the type-check, the unit tests and a `.vsix` that `vsce` accepts.
  CI runs the same, plus `npm audit` over the runtime dependencies.
- Logic that decides something (ignore matching, sync planning) lives in a module that does
  not import `vscode` at runtime, and has unit tests. An edge case gets its own test.
- Every user-facing string exists in English and German; CI fails on a manifest key the
  German file lacks.
- Errors say what broke and what to do next, and go to the log with the detail.
- Architecture decisions land as a short record in `docs/decisions/`.
