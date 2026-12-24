# Changelog

All notable changes to this project are documented here.

The format follows [Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project
adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html). Until v1.0.0 the
configuration format may change in a minor release; such a change is listed under
*Upgrading*.

## [Unreleased]

## [0.11.0] - 2026-12-24

### Added

- *Not Uploaded* in the side bar lists the files not on the server yet, by profile, with the Git
  branch of each folder. One file or all of them can be uploaded from there.

### Changed

- With several profiles, commands apply to the one the open file belongs to instead of asking
  every time. *Sync: Both Directions* still asks.

### Fixed

- What a sync remembers now belongs to the folder instead of the workspace (D14). Before, a
  folder opened on its own and the same folder in a multi-root workspace each had their own
  memory: arrows were missing, and a save could overwrite a change on the server unasked. What a
  workspace already remembers is taken over the first time you open it.

## [0.10.1] - 2026-12-24

### Upgrading

- A `.vscode/sftp.json` that sits on a server and was used by opening its folder as a workspace
  folder no longer has any effect. Put it into a folder on your machine.

### Security

- An `sftp.json` on the server is no longer read when a server folder is opened in the workspace
  (*Open as Workspace Folder*). Whoever could write to that folder was able to run a command on your
  machine through a `cmd:` password, or to have local files uploaded. Only folders on your
  machine are configured now.

## [0.10.0] - 2026-12-24

### Added

- Before a file on the server is overwritten or deleted, its version is kept on your machine for
  30 days, up to 500 MB (D12). *Restore Backup* lists these versions, compares them with the
  server, and puts one back. If a version cannot be kept, nothing on the server is changed.
  They can hold what the server's files hold, passwords included; `"backup": false` turns them
  off.
- A profile can be `"protected": true`: upload on save and the watcher transfer nothing, and
  every change you start on the server asks first (D13). With `"branches": ["main"]` the same
  applies on any other Git branch, a checkout picked up by the watcher included.

## [0.9.0] - 2026-12-24

### Added

- Files whose local version is not on the server yet show a `↑` in the explorer, and the status
  bar counts them (D11). The arrow stays after a failed upload and a restart, until the file is
  uploaded. A file never transferred gets one once it changes, or after the first sync.
- *Upload Changed Files*, in the command palette and the status bar menu, uploads all of them
  after a preview. A file that also changed on the server starts unchecked.

## [0.8.0] - 2026-12-24

### Upgrading

- `conflictCheck` is now on by default and covers every transfer in one direction, not only the
  upload of a single file. A transfer that would overwrite a change the other side does not
  have now asks first. For the old behaviour, set `"conflictCheck": false` in
  `.vscode/sftp.json`.
- An `ignore` pattern such as `node_modules/**` no longer makes a sync skip folders of that name
  further down, such as `packages/app/node_modules`. To skip them at any depth, write
  `node_modules` or `**/node_modules/**`. Check the preview of the first mirror sync after
  updating, which may list files in such folders for deletion.

### Changed

- Every transfer in one direction asks before it overwrites a change the other side does not
  have (D10). A single file gets the question with *Compare*, now for downloads too. A folder
  or a one-way sync lists such files in the preview, unchecked, even with *Transfer only*, and
  *Upload here* and drag and drop ask before replacing a different file.
- `downloadOnOpen` no longer replaces a file that has local changes. It says so in the status
  bar and the log.

### Fixed

- A one-way sync with *Transfer only* no longer overwrites a newer file on the other side just
  because its size differs.
- *Upload here* and drag and drop in the remote explorer follow the `ignore` list, as every
  other upload does. Dropping a project folder also uploaded `.git` and `node_modules`, and a
  `.git` in a web root can give away the source. If the list skips everything that was
  dropped, a message says so.
- An `ignore` pattern such as `cache/**` means the `cache` folder at the project root
  everywhere, as in `.gitignore`. Upload on save read it that way, but a sync and a folder
  transfer also skipped `src/cache` without a word, so files uploaded on save were never synced.

### Security

- `.vscode/sftp.json` is no longer uploaded by *Upload here* or drag and drop in the remote
  explorer. Dropping a project folder there put the file on the server, with any password in
  it. The same went for the `.vscode/sftp.json` of a project in a subfolder, in every upload and
  sync whose own `ignore` list left out `.vscode`. If you uploaded a project folder this way,
  look for the file on the server, delete it, and change any password it held.

## [0.7.0] - 2026-12-24

### Added

- An icon: a pendulum swinging between the project and the server.

## [0.6.0] - 2026-12-24

### Upgrading

- The extension id is now `NichSchlagen.pendel`. The Marketplace refused `sftp-sync`, which
  another publisher already uses, so 0.5.1 never reached it, although its notes say so. To VS
  Code the new id is a different extension: uninstall *SFTP Sync* (`NichSchlagen.sftp-sync`)
  first, or both run at once with the same commands. `.vscode/sftp.json` and `known_hosts`
  work as before. What VS Code kept for the old id stays behind: stored passwords and
  passphrases are asked for once more, the chosen profile goes back to the first one, and a
  sync in both directions starts without the state it remembered. That first sync compares by
  time stamp, so a file deleted on one side since the last sync is copied back instead of
  deleted. Sync once before switching, and check the preview of the first sync after it.

## [0.5.1] - 2026-12-24

### Changed

- The extension is called *Pendel – SFTP Sync*, and is on the VS Code Marketplace under that
  name. *SFTP Sync* was already taken there. Its id `NichSchlagen.sftp-sync`, its commands and
  `.vscode/sftp.json` stay as they are, so an installed copy updates in place.

## [0.5.0] - 2026-12-24

### Upgrading

- `"agent": "pageant"` no longer works: `ssh2` 2 removed its support for PuTTY's Pageant. It
  was never documented here. On Windows, `"agent": true` uses the OpenSSH agent. Pageant 0.75
  and later can also offer its keys on a named pipe (`--openssh-config`), whose path `agent`
  accepts.

### Changed

- `ssh2` is updated from 1 to 2. Connections now offer the post-quantum key exchange
  `mlkem768x25519-sha256`, which OpenSSH 9.9 and later choose by default.
- The README and this changelog are in English. The extension's interface is unchanged and
  still follows VS Code's display language, English or German.
- A release is a GitHub release with the `.vsix` and its checksum attached, cut from a tag
  `vX.Y.Z`.
- Building the extension from source needs Node 22 or newer, which `vsce` 4 requires. The
  extension itself still runs on VS Code 1.85 and later.

### Fixed

- A sync in both directions carries a deleted folder across, as it already did for files. A
  folder deleted on one side was created again there instead of being deleted on the other;
  now it is deleted on the other side, shown in the preview like a file. It goes only once
  nothing is left in it, so a folder still holding ignored files stays, with a warning in the
  log. The first sync after updating learns which folders exist, so a folder deleted before
  then comes back once more.
- A mirror sync from remote to local no longer deletes files the preview did not show. A local
  folder missing on the server was deleted with everything in it, ignored files included, and
  with an own `ignore` list that left out `.vscode` that took `.vscode/sftp.json` too. Now
  such a folder goes only once it is empty, as in the other directions.
- A download that breaks off no longer leaves a cut-off local file. It looked changed, so the
  next sync could upload it over the complete copy on the server. A file is now downloaded to
  a hidden temporary file next to it and only then takes its name. Such temporary files are
  always ignored, so the watcher does not upload one while it is still being written.
- `watcher.autoDelete` no longer deletes a whole folder on the server. A folder deleted
  locally, even by a `git checkout`, took everything under it on the server, uploads and
  ignored files included, without asking. Now only the files the extension has transferred
  go, and then the folders left empty.
- With `useTempFile`, saving a file opened from the server (`sftp://`) also goes through a
  temporary file. It was written in place, so a connection lost while saving left a
  half-written file on the server.
- A jump host's `passphrase` is used for its own key. The passphrase of the target server was
  used instead, so a key on a jump host with a passphrase of its own could not log in.
- The `beforeUpload` hook runs before every upload: a single file, upload on save, the
  watcher, "Upload here" and a sync that uploads something. It ran only before a folder upload.
- The conflict question before an upload offers *Compare* instead of *Download first*.
  *Download first* wrote the server's version over the file just saved, so the local change was
  gone without a copy. *Compare* opens the diff and changes neither side.
- A wrong sudo password no longer leaves the connection hanging until VS Code is restarted.
  sudo waited for another try that never came, and every later transfer waited with it. The
  password is now checked first, and a wrong one is asked for again. A wrong password, for the
  login or for sudo, is also forgotten at once instead of being tried first on the next
  connection.
- A file whose name starts with two dots, such as `..env.example`, counts as part of the project
  and is transferred. It was taken for a path outside the project and skipped.
- *Upload here* and drag and drop in the remote explorer upload like every other upload: with
  `useTempFile` through a temporary file, and with the local time stamp. A file of the project
  put at its own place is remembered, so the next sync in both directions no longer takes it
  for a conflict.
- The question before deleting counts *items*, since a sync in both directions now deletes
  folders as well as files.

### Security

- `minimatch` is updated from 9 to 11, and with it `brace-expansion` from 2 to 5. Both had
  advisories for patterns that make matching take unbounded time or memory. The patterns
  matched here are the `ignore` list of your own `sftp.json`, so only a project's own
  configuration could have set one off.
- A name the server lists is checked before it becomes a local path. A compromised server could
  list a name such as `../../.ssh/authorized_keys`, and a download or sync would have written
  that file outside the project. Names with a `/`, a `\` or `..` are now skipped.
- With `useTempFile`, an upload keeps the permissions and owner of the file it replaces. The
  replacement had the server's default instead, so a `0600` file came out readable by every
  user on the server (`0644`), and a `0755` script was no longer executable.
- A hook placeholder such as `${remotePath}` is quoted for the shell. It was put into the
  command as it was, so a file name with a space broke the command, and one with `;` or
  `$(…)` ran commands on the server. A placeholder written in quotes keeps working.
- The `.vsix` no longer carries what node-gyp leaves behind when it builds the native modules
  of `ssh2`: Makefiles, object files and debug symbols, which held paths from the machine the
  package was built on.

## [0.4.0] - 2026-11-06

### Added

- **Two-way sync with a three-way comparison.** The state of the last sync is kept per file in
  the workspace. Only the side that actually changed is transferred, deletions are carried to
  the other side, and a change on both sides appears as a conflict, unchecked. Deletions and
  conflicts are always shown for confirmation (D5).
- **SFTP: Open SSH Terminal**: a login shell in `remotePath` or in the folder chosen in the
  explorer, over the existing connection, jump hosts included.
- The sync preview is an interactive list instead of a Markdown report and a dialog: uncheck
  files one by one, diff or open them from a button, with a live count of what is selected.
  Deletions are still confirmed in a dialog, and folders holding unchecked files are kept.
- Remote explorer: inline actions (sync, test connection, upload, diff, download), a toolbar
  with sync, configuration and profile, multiple selection for download and delete, sizes
  and a hover with permissions and modification time, a progress bar, and a badge with the
  transfers running. **Open as Workspace Folder** and **Reveal Local Copy in Explorer** are
  new. Keys: Delete or ⌘⌫ deletes, F2 renames, Ctrl/⌘+R refreshes.
- **Create Configuration** is a wizard: pick a host from `~/.ssh/config`, enter the remote
  path, done. A *Getting started* walkthrough is new.
- Keys in the editor: Ctrl/⌘+Alt+U uploads, Ctrl/⌘+Alt+D compares with the server.
- Unit tests (`npm test`) for ignore patterns and sync planning.

### Changed

- The explorer's context menu holds every SFTP command in one *SFTP* submenu. The tab's
  context menu has upload, download and diff, and the editor title a diff button for remote
  files.
- The status bar shows the profile of the active file and whether upload on save is on; its
  hover has clickable actions. The quick menu depends on the context and is grouped.

### Fixed

- `conflictCheck` works after a restart of VS Code: the last sync's state is kept instead of
  held only in memory.
- Diff works from an `sftp://` editor too.

## [0.3.1] - 2026-07-13

### Changed

- Analysing a sync is much faster. Remote folders are listed in parallel (up to 16 listings
  at once, or `concurrency` if higher), symlink targets are resolved in parallel, and the
  local and remote scans run at the same time instead of one after the other. The analysis
  can be cancelled and shows its progress as the number of folders searched.

## [0.3.0] - 2026-07-13

### Added

- `ignore` takes gitignore-style patterns with negation: `**` globs (`**/*.log`), `!pattern`
  to take back a path ignored earlier (the last matching rule wins), a leading `/` to anchor
  at the project root, and patterns without `/` at any depth. A pattern that matches a folder
  ignores all of it; to keep single files, ignore its contents with `folder/**`. The README
  and the JSON schema describe it.

## [0.2.0] - 2026-07-12

### Added

- English and German. Commands, menus, views and the configuration's descriptions through
  `package.nls.json` and `package.nls.de.json`, every message and log line at runtime through
  `vscode.l10n`, following VS Code's display language (D8).

## [0.1.0] - 2026-07-10

### Added

- Configuration in `.vscode/sftp.json`, with a JSON schema for completion and validation.
- Upload and download of files and folders, upload on save, download on open.
- Sync local → remote, remote → local and both ways (newest wins), optionally mirroring.
- Remote explorer: open and edit, rename, delete, new file and folder, chmod, drag and drop.
- An `sftp://` file system, for editing and diffing remote files without temporary copies
  (D7).
- Profiles (dev, prod), arrays of mappings, multi-root workspaces.
- Authentication by password (kept in SecretStorage), private key with passphrase, SSH
  agent, keyboard-interactive.
- File watcher, connection pool with keepalive (D4), parallel transfers, cancelling, status
  bar, log.
- `owner` and `group` for uploaded files and created folders, by name or numeric ID,
  resolved with `id` and `getent`.

[Unreleased]: https://github.com/NichSchlagen/vscode-sftp/compare/v0.11.0...HEAD
[0.11.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.11.0
[0.10.1]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.10.1
[0.10.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.10.0
[0.9.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.9.0
[0.8.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.8.0
[0.7.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.7.0
[0.6.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.6.0
[0.5.1]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.5.1
[0.5.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.5.0
[0.4.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.4.0
[0.3.1]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.3.1
[0.3.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.3.0
[0.2.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.2.0
[0.1.0]: https://github.com/NichSchlagen/vscode-sftp/releases/tag/v0.1.0
