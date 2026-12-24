<div align="center">

# Pendel

**Upload, sync and edit files on your server over SFTP, from one small file per project.**

[![CI](https://github.com/NichSchlagen/vscode-sftp/actions/workflows/ci.yml/badge.svg)](https://github.com/NichSchlagen/vscode-sftp/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

</div>

---

Pendel is a VS Code extension that connects a project to a server. A `.vscode/sftp.json`
says where the files go; from then on a save uploads, a sync moves only what changed, and the
server's files open in the editor like local ones. It is a side project, written by one
person who wanted a sync that knows which side changed.

The interface is in English and German and follows VS Code's display language. Versions are
semantic, and the [changelog](CHANGELOG.md) says what each release moved.

## What it does

**A sync that remembers.** For every file, the extension keeps what both sides looked like
after the last transfer. A sync in both directions therefore copies only the side that
actually changed, carries a deletion across, and shows a file changed on both sides as a
conflict, unchecked, with a diff a click away, rather than letting the newer one win
([D5](docs/decisions/d05-sync-remembers-the-last-agreed-state.md)).

**Nothing is lost without being shown.** Deletions and conflicts are always previewed. The
preview is a list you can check and uncheck file by file, diff or open from, before anything
moves. Host keys are checked against `known_hosts`, and a changed one is a warning.

**A way back.** Before a file on the server is overwritten or deleted, its version is kept on your
machine, and one command puts it back.

**What is not uploaded yet, at a glance.** A file changed here and not on the server carries an
arrow in the explorer, a failed upload included, and one command uploads them all.

**The server as a place to work.** Browse it in the remote explorer, open and save files
directly through `sftp://` with no temporary copies, diff the active file against the
server, open an SSH terminal in the remote folder. All of it rides on one pooled connection
per profile, through jump hosts and `sudo` alike.

Also here: upload on save, download on open, a file watcher for build output; profiles
(dev, prod) and several mappings at once, multi-root included; password, key, agent and
keyboard-interactive authentication, with secrets from `SecretStorage`, the environment or a
command such as the 1Password CLI; `~/.ssh/config` hosts; atomic upload; `owner` and `group`;
elevation through `sudo`; remote hooks after an upload or a sync.

## What it does not do

**It does not speak FTP.** Not plain FTP, not FTPS: SFTP over SSH only, by design
([D3](docs/decisions/d03-sftp-only.md)).

Everything else it does not do yet is on the scope fence in
[docs/conventions.md](docs/conventions.md#scope-fence).

## Getting started

### Install

From the Marketplace: search for *Pendel* in the Extensions view, or run
`code --install-extension NichSchlagen.pendel`.

From a release: download the `.vsix` from the
[releases page](https://github.com/NichSchlagen/vscode-sftp/releases), then *Extensions →
… → Install from VSIX…* in VS Code.

From source: see [Building](#building).

### First configuration

1. Run **SFTP: Create Configuration (sftp.json)** (Ctrl+Shift+P). It offers the hosts in your
   `~/.ssh/config` and asks for the remote path.
2. Or write `.vscode/sftp.json` yourself:

```jsonc
{
  "name": "My server",
  "host": "example.com",
  "port": 22,
  "username": "deploy",
  "remotePath": "/var/www/html",
  "uploadOnSave": true,
  "ignore": [".git", ".vscode", "node_modules"]
}
```

The password is asked for on the first connection and can be kept in VS Code's secret
storage. Comments and trailing commas are allowed, and the JSON schema gives completion and
validation as you type.

> **Security:** `.vscode/sftp.json` is never uploaded. A plaintext password in it works but is
> the worst option: a key, an agent, the prompt or a secret source are all better.

## Configuration

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `name` | string | host | Display name of the profile |
| `host` | string | – | Host name or IP (required) |
| `port` | number | `22` | SSH port |
| `username` | string | – | User name (required) |
| `password` | string \| null | prompt | Password; leave it out to be asked |
| `privateKeyPath` | string | – | Path to the private key, `~` is expanded |
| `passphrase` | string \| true | – | Passphrase; `true` asks when connecting |
| `agent` | string \| true | – | SSH agent; `true` for the system default, or a socket path / `"$SSH_AUTH_SOCK"` |
| `interactiveAuth` | boolean | `true` | Allow keyboard-interactive authentication (e.g. 2FA) |
| `remotePath` | string | – | Absolute target path on the server (required) |
| `context` | string | project root | Local subfolder mapped to `remotePath` |
| `owner` | string \| number | – | Owner for uploaded files and folders (name or UID) |
| `group` | string \| number | – | Group for uploaded files and folders (name or GID) |
| `sudo` | boolean \| object | – | Elevate to root (or another user) after signing in, see below |
| `useTempFile` | boolean | `false` | Upload to a temporary file, then rename atomically, see below |
| `hostKeyChecking` | string | `ask` | Check the host key against known_hosts: `ask` / `accept-new` / `strict` / `off` |
| `knownHostsFile` | string | `~/.ssh/known_hosts` | A different known_hosts file |
| `hop` | object \| array | – | Jump host(s), see below |
| `sshConfigHost` | string | – | Take defaults from this `~/.ssh/config` alias |
| `hooks` | object | – | Remote commands on events (`beforeUpload` / `afterUpload` / `afterSync`) |
| `conflictCheck` | boolean | `true` | Ask before a transfer overwrites a change the other side does not have, see below |
| `backup` | boolean | `true` | Keep the server's version before it is overwritten or deleted, see below |
| `protected` | boolean | `false` | No automatic uploads, and a question before every change, see below |
| `branches` | string \| string[] | any | Git branches that uploads may come from, see below |
| `confirmSync` | boolean | `false` | Preview every sync before it runs |
| `uploadOnSave` | boolean | `false` | Upload on save |
| `downloadOnOpen` | boolean | `false` | Fetch a newer remote version on open |
| `ignore` | string[] | `[".git", ".vscode", ".DS_Store"]` | gitignore-style patterns to skip, `!` negation included, see below |
| `watcher` | object | – | `{ "files": "dist/**", "autoUpload": true, "autoDelete": false }` |
| `concurrency` | number | `4` | Parallel file transfers |
| `connectTimeout` | number | `10000` | Connection timeout (ms) |
| `keepaliveInterval` | number | `15000` | Keepalive interval (ms) |

With `watcher.autoDelete`, a file deleted locally is deleted on the server too, without asking.
For a deleted folder, only the files the extension has transferred go, and then the folders
left empty. A file that only the server has, or one the `ignore` list skips, stays, and so
does the folder holding it.

### Ignore patterns

The `ignore` list works like `.gitignore`:

- `**` globs, such as `**/*.log` or `**/node_modules/**`
- A pattern without `/` (`.DS_Store`, `*.tmp`) applies at any depth
- A leading `/` anchors the pattern at the project root (`/build`), and so does a `/` inside it:
  `cache/**` is the `cache` at the root, `**/cache/**` or plain `cache` is one at any depth
- `!pattern` takes back a path an earlier pattern ignored; the last matching rule wins
- A pattern that matches a folder ignores everything in it, and nothing below an ignored
  folder can be taken back with `!`. To keep single files of a folder, ignore its contents
  with `folder/**`, not `folder`.

```jsonc
"ignore": [
  "**/.git/**",
  "**/.DS_Store",
  "**/node_modules/**",
  "**/*.log",
  "cache/**",
  "!cache/cache-cleanup.php" // transferred anyway
]
```

The list applies to every upload, *Upload here* and drag and drop in the remote explorer
included. There a file from outside the project is matched by the path it would get on the
server.

`.vscode/sftp.json` is always ignored, whatever the list says, and so are the hidden temporary
files a transfer writes to (`.index.php.a1b2c3d4e5f6.tmp`).

### Profiles (dev / prod)

```jsonc
{
  "host": "example.com",
  "username": "deploy",
  "privateKeyPath": "~/.ssh/id_ed25519",
  "defaultProfile": "dev",
  "profiles": {
    "dev":  { "remotePath": "/var/www/dev",  "uploadOnSave": true },
    "prod": { "host": "prod.example.com", "remotePath": "/var/www/html" }
  }
}
```

Shared settings go at the top level, and a profile overrides them. **SFTP: Switch Profile**
changes the active one.

### Protected profiles (`protected` / `branches`)

```jsonc
"prod": {
  "host": "prod.example.com",
  "remotePath": "/var/www/html",
  "protected": true,       // nothing automatic, and a question before every change
  "branches": ["main"]     // the same on any other Git branch
}
```

- **`protected`:** upload on save and the watcher transfer nothing. A changed file only gets its
  `↑`. Whatever you start yourself, such as an upload, a sync or a deletion, asks once and names
  the server. The status bar shows a lock.
- **`branches`:** on a branch that is not listed, the profile behaves the same way. On a listed
  one, uploads run as usual, unless it is `protected` too. Names are matched exactly. Without a
  repository, or with no branch checked out, the profile stays guarded.

The two work independently of each other, and downloads are never affected
([D13](docs/decisions/d13-guarded-profiles.md)).

### Several mappings at once

```jsonc
[
  { "name": "Frontend", "host": "a.example.com", "username": "u", "context": "frontend", "remotePath": "/srv/web" },
  { "name": "API",      "host": "b.example.com", "username": "u", "context": "api",      "remotePath": "/srv/api" }
]
```

In a multi-root workspace, every folder uses its own `.vscode/sftp.json`. A command applies to the
profile of the open file; without one, or where two profiles share the same local folder, you are
asked. **Sync: Both Directions** always asks if there are several, because it can start without a
preview.

### Owner and group (`owner` / `group`)

```jsonc
{
  "host": "example.com",
  "username": "root",
  "remotePath": "/var/www/html",
  "owner": "www-data",
  "group": "www-data"
}
```

After every upload and for every folder it creates, the extension runs `chown`. Names are
resolved once per connection on the server (`id -u`, `getent group`), which needs an account
that may run commands. On an SFTP-only server (a chrooted `internal-sftp`), use numeric IDs:
`"owner": 33, "group": 33`. Changing the owner is usually something only root may do; if the
`chown` fails, the transfer still completes and a warning appears once.

### Elevating to root after signing in (`sudo`)

Many servers forbid a root login (`PermitRootLogin no`). Sign in as a normal user and let the
extension elevate through `sudo`; from then on **every** SFTP operation runs as root: upload,
download, `mkdir`, `chown`, delete, rename and editing a remote file
([D6](docs/decisions/d06-root-through-sudo-sftp-server.md)).

```jsonc
{
  "host": "example.com",
  "username": "deploy",
  "privateKeyPath": "~/.ssh/id_ed25519",
  "remotePath": "/var/www/html",
  "sudo": true
}
```

- `"sudo": true` elevates to **root** without a password. The user needs a `NOPASSWD` entry
  for `sftp-server` in `sudoers`.
- `"sudo": { "password": true }` asks for the **sudo password** when connecting, and can keep
  it in secret storage.
- `"sudo": { "user": "www-data" }` elevates to **another user** instead of root.
- `"sudo": { "sftpServerPath": "/usr/lib/openssh/sftp-server" }` if finding `sftp-server`
  automatically fails.

**How it works:** after signing in, the extension starts `sudo … sftp-server` over the SSH
connection and speaks SFTP over that elevated channel. The path to `sftp-server` is read from
`sshd_config` or found in the usual places.

**What it needs:** an account that may run commands (so **not** an SFTP-only `internal-sftp`
account), allowed to run `sftp-server` through `sudo`. A `NOPASSWD` entry in
`/etc/sudoers.d/deploy`:

```
deploy ALL=(root) NOPASSWD: /usr/lib/openssh/sftp-server
```

> With `sudo`, `owner` and `group` become useful too: the `chown` succeeds because the
> transfer runs as root.

### Atomic upload (`useTempFile`)

```jsonc
{
  "host": "example.com",
  "username": "deploy",
  "remotePath": "/var/www/html",
  "useTempFile": true
}
```

With `useTempFile`, every file is first uploaded to a hidden temporary file **in the same
folder** (`.index.php.a1b2c3d4e5f6.tmp`), gets its time stamps, the permissions and owner of
the file it replaces (or the configured `owner`), and is then renamed to its final name
**atomically**:

- A running service (a web server, an import watcher) **never** sees a half-written file:
  either the old version or the complete new one.
- If the upload is cancelled, the **original stays intact** and the temporary file is cleaned
  up.

The rename uses the OpenSSH extension `posix-rename@openssh.com` where the server has it;
where it does not, the target is removed just before the rename. Applies to upload, sync,
upload on save, the watcher, and saving a file opened from the server.

### Host key checking (known_hosts)

By default (`hostKeyChecking: "ask"`) the server's key is checked against
`~/.ssh/known_hosts`. For an unknown host, the extension shows the **SHA256 fingerprint** and
asks whether to trust and save it. If a known host's key **changes**, it warns loudly: that
is what a man-in-the-middle looks like. Modes:

- `ask` (default): ask for an unknown or changed key.
- `accept-new`: take new hosts automatically, refuse changed ones.
- `strict`: allow only hosts already known.
- `off`: no check (not recommended).

### Jump host (`hop`)

Connect through one or more jump hosts, as in many company networks:

```jsonc
{
  "host": "10.0.0.5", "username": "deploy", "remotePath": "/srv/app",
  "privateKeyPath": "~/.ssh/id_ed25519",
  "hop": { "host": "bastion.example.com", "username": "jump", "privateKeyPath": "~/.ssh/id_ed25519" }
}
```

An array is a chain of jump hosts. Jump hosts should use a key or an agent. The connection
is tunnelled with SSH port forwarding (`forwardOut`).

### Taking a host from `~/.ssh/config`

```jsonc
{ "sshConfigHost": "myserver", "remotePath": "/var/www/html" }
```

Takes `HostName`, `User`, `Port`, `IdentityFile` and `ProxyJump` from the matching `Host`
block of your `~/.ssh/config`. Values in `sftp.json` win. `Include` and `Match` blocks are
not read.

### Secrets from 1Password, the environment or a command

Instead of plaintext, any secret (`password`, `passphrase`, `sudo.password`) can name a
source:

```jsonc
{ "password": "$DEPLOY_PW" }                                  // environment variable
{ "password": "cmd:op read op://Private/Server/password" }    // 1Password CLI (the command's stdout)
```

### Hooks: remote commands on events

```jsonc
{
  "remotePath": "/var/www/html",
  "uploadOnSave": true,
  "hooks": {
    "afterUpload": "sudo systemctl reload nginx",
    "afterSync": ["php artisan cache:clear", "php artisan migrate --force"]
  }
}
```

Run over the profile's SSH connection. Placeholders: `${remotePath}`, `${remoteRoot}`,
`${remoteDir}`, `${localPath}`, `${host}`. Each value is quoted for the shell, so a path with a
space stays one argument, written bare or in quotes (`"${remoteDir}/cache"`); `\${…}` is left
as it is. `beforeUpload` runs before every upload and waits until it is done; in a sync, it
runs once, if anything is uploaded. `afterUpload` is debounced briefly, so quick successive
saves do not flood the server with commands: it runs once, and its `${remotePath}` is the last
file uploaded. With `sudo` set, a hook runs as the login user: write `sudo …` into the command
for root.

### Sync preview and conflict protection

- **Preview:** choose "Preview, then transfer" when syncing, or set `confirmSync: true`. Every
  planned upload, download and **deletion** is listed before anything happens. **Mirror**
  always shows the preview.
- **Conflict protection (`conflictCheck`, on by default):** if a file changed on the server
  since the last sync, an upload asks before overwriting it (overwrite / compare / cancel), and
  a download asks the same about a file changed locally. Compare opens the diff and overwrites
  neither side. For a folder or a sync in one direction, such files are listed in the preview,
  unchecked, even with "Transfer only". `downloadOnOpen` leaves a file with local changes alone.
  The last sync's state is kept per folder on your machine, whether you open it alone or in a
  workspace, and survives a restart of VS Code. A file that
  was never synced has no such state: the newer version overwrites the older one, so its first
  save uploads without asking. `conflictCheck: false` turns the check off, except in a sync in
  both directions
  ([D10](docs/decisions/d10-no-overwrite-without-a-question.md)).
- **Sync in both directions:** only the side that changed is copied, and a file or folder
  deleted on one side is deleted on the other. A folder goes only once nothing is left in it,
  so one that still holds ignored files stays, with a warning in the log. A file changed on
  **both** sides, or changed on one and deleted on the other, is a **conflict**: it starts
  unchecked; check it with the diff button, and checking it takes the newer or the remaining
  version. Deletions and conflicts are always shown for confirmation. A file with no known
  state, before its first sync, falls back to newest wins, and nothing without one is deleted.

### Backups

Before the extension overwrites or deletes a file on the server, it downloads the version that
is there: in an upload, a sync, the remote explorer, or a file edited through `sftp://`.
**SFTP: Restore Backup** lists these versions, compares one with the server, and puts it back,
after keeping the version it replaces. Your local file stays as it is
([D12](docs/decisions/d12-a-backup-before-the-server-loses-a-version.md)).

- Backups are kept for 30 days and take up to 500 MB, the oldest going first. Of your own
  uploads, one version per file and hour is kept; any other version always is.
- If a version cannot be downloaded, nothing on the server is changed. From 100 MB on, you are
  asked whether to go on without a backup.
- They are in VS Code's storage on your machine, not in the project, and can hold whatever the
  server's files hold, passwords included. `"backup": false` turns them off.
- What a hook or someone else changes on the server is not backed up.

### Files not uploaded yet

A file whose local version is not on the server yet shows a `↑` in the explorer, and the status
bar shows how many there are. The arrow stays until the file is uploaded, through a failed
upload and a restart of VS Code. **SFTP: Upload Changed Files** lists them in the preview and
uploads what is checked; a file that also changed on the server starts unchecked.

In the side bar, **Not Uploaded** lists these files by profile, with the folder's Git branch and
whether the profile is locked ([protected, or on the wrong branch](#protected-profiles-protected--branches)).
From there you can upload one file or all of them, and compare a file with the server.

The arrow comes from the state kept after the last transfer, so it works offline and does not
ask the server ([D11](docs/decisions/d11-pending-uploads-from-the-stored-state.md)):

- A file the extension has never transferred gets an arrow once you change it, or once any sync
  has compared the whole project.
- Changes on the server and files deleted here are not marked. A sync finds those.
- Switching a Git branch can mark files whose content is the same, because their modification
  time changed.

## Commands

| Command | What it does |
| --- | --- |
| SFTP: Create Configuration (sftp.json) | Creates `.vscode/sftp.json` and opens it |
| SFTP: Test Connection | Connects and checks `remotePath` |
| SFTP: Upload / Download File or Folder | Also from the context menu in the explorer and the editor |
| SFTP: Restore Backup | Puts back a version kept before it was overwritten or deleted |
| SFTP: Upload Changed Files | Previews and uploads every file marked as not uploaded yet |
| SFTP: Sync: Local → Remote / Remote → Local / Both Directions | "Transfer only" or "Mirror" |
| SFTP: Open SSH Terminal | Login shell in `remotePath` or the folder chosen in the explorer |
| SFTP: Compare with Remote (Diff) | Opens the diff of the server's version against the local one |
| SFTP: Delete Remote Counterpart | Deletes the server's version of a local file |
| SFTP: Switch Profile | Changes the active profile (with `profiles`) |
| SFTP: Toggle Upload on Save | For the session |
| SFTP: Cancel Transfers / Disconnect / Show Log | Housekeeping |
| SFTP: Clear Saved Passwords | Empties the extension's secret storage |

**SFTP** in the status bar opens the quick menu with the most used actions. In the editor,
Ctrl/⌘+Alt+U uploads and Ctrl/⌘+Alt+D compares with the server.

## Notes

- Time stamps are set after every transfer (mtime), so that a sync can compare them; one
  second of tolerance makes up for SFTP's whole-second resolution.
- Symlinks are followed when transferring; a cycle is stopped by a depth limit.
- The SSH terminal runs as the login user, even with `sudo` set.

## Building

Needs Node 22 or newer.

```console
$ git clone https://github.com/NichSchlagen/vscode-sftp
$ cd vscode-sftp
$ make deps
$ make package    # dist/pendel-<version>.vsix
```

```console
$ make check     # the gate: type-check, tests, package
$ make watch     # recompile on every change; F5 in VS Code starts the extension
$ make help      # all targets
```

## Documentation

| Document | What it covers |
| --- | --- |
| [Conventions](docs/conventions.md) | Product thesis, architecture invariants, layout, scope fence |
| [Decisions](docs/decisions/) | Every settled question, one record each, and the reasoning |
| [Configuration schema](schemas/sftp.schema.json) | Every `sftp.json` option, as the editor checks it |
| [Changelog](CHANGELOG.md) | What each release moved |

## How this is written

Parts of this repository were written with an AI assistant, and I would rather say so than
let you work it out. Not all of it. The direction is mine, so is every call recorded in
[docs/decisions/](docs/decisions/), and so is what goes in and what stays out. What I hand
over is the writing: some of the code and much of the documentation are drafted by it. I read
what comes back, and the checks are what keep it honest: a strict type-check, unit tests on
the logic that decides what a sync does, and a package `vsce` has to accept, on every push.

Two reasons. I am one person doing this in my spare time, and it saves an enormous amount of
it. And it gets me to a working answer on things I would otherwise have spent a fortnight
fighting through, which is time I would rather put into the parts that are actually hard to
get right.

That is settled, and not an invitation to argue about it. If it puts you off, fair enough,
though the issue tracker is not the place to tell me. If the extension is useful to you
anyway, you are very welcome here.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Contributions are certified with a `Signed-off-by`
line ([DCO](https://developercertificate.org/)); there is no CLA.

Security issues: please follow [SECURITY.md](SECURITY.md) rather than opening a public issue.

## License

[MIT](LICENSE). Why not the AGPL of its sibling projects is in
[D1](docs/decisions/d01-mit.md).
