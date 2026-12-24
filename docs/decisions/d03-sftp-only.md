# D3 — SFTP over SSH, and nothing else

- Decided: 2026-07-10

The extension speaks SFTP over SSH. Not plain FTP, not FTPS, not SCP as a separate path.

Plain FTP sends the password and every file unencrypted. Supporting it would make the
extension the easiest way to do exactly that, and invariant 4's whole point, that nothing is
trusted without being checked, has nothing to stand on without a host key. FTPS fixes the
encryption and keeps everything else that makes FTP awkward: a second data connection, passive
mode through firewalls, and a server certificate story separate from the SSH one users already
have. Every server worth deploying to in 2026 runs SSH.

One protocol also means one connection model. Jump hosts, `sudo`, the terminal, hooks and
`owner` all ride on the SSH connection that SFTP already needs (D4). Each of them would be
absent or different over FTP, and a feature that works for some profiles and not others is
one nobody can rely on.

**Obligation.** Nothing in the configuration names a protocol. A request for FTP is answered
with this record.
