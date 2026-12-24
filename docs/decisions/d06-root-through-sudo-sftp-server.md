# D6 — Root through `sudo sftp-server`, never through a root login

- Decided: 2026-07-10

When a profile sets `sudo`, the extension signs in as the configured user and then starts
the server's own `sftp-server` binary through `sudo` on an exec channel. It speaks SFTP over
that channel from then on, so every operation runs as the target user: upload, download,
`mkdir`, `chown`, delete, rename and editing a remote file.

The alternative people reach for is a root login, which most servers forbid
(`PermitRootLogin no`) for good reason. The other one is uploading somewhere writable and
moving files with `sudo mv` afterwards, which is two steps for every file, leaves a window in
which the file is in the wrong place with the wrong owner, and turns every operation into a
shell command to get right. Starting `sftp-server` keeps the protocol and changes only who
speaks it.

**What it needs.** The account must be allowed to run commands, so a chrooted
`internal-sftp` account cannot use it, and `sudo` must allow `sftp-server`, with or without
a password. The binary's path is read from `sshd_config` or found in the usual places, and
can be set with `sudo.sftpServerPath`.

**Obligation.** The path and the target user are checked against strict patterns before they
are put into the command (invariant 7). A password goes to `sudo -S` on stdin, never into
the command line. The terminal and the hooks run as the login user, and the documentation
says so.
