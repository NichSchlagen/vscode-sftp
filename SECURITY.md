# Security Policy

SFTP Sync holds the keys to somebody's servers: it reads private keys and passwords, checks
host keys, and runs commands over SSH, as root where `sudo` is set. A bug in it can reach
every machine its user deploys to. Reports are welcome. I would rather hear about a problem
than not.

It is written and maintained by one person in their spare time. The timings below are honest
estimates, not a service level.

## Supported versions

Fixes go into the current release. Older ones get nothing: there is one person here, and VS
Code updates extensions by itself, so the current release is the one people run. If you are
running something older, upgrading is the fix.

## Reporting a vulnerability

Please **do not open a public issue.**

Use GitHub's private reporting:
[Security → Report a vulnerability](https://github.com/NichSchlagen/vscode-sftp/security/advisories/new).

That is the only route. It keeps the report, the fix and the advisory in one place, it gives
you a thread that does not depend on my inbox, and it is where a CVE is requested from later.

What helps in a report:

- what an attacker gains, and what access they need before they can start
- something to reproduce it with: an `sftp.json` with the secrets replaced, a server
  configuration, a short script
- the extension's version, VS Code's, and the platform

I usually answer within a few days. If two weeks pass with nothing back, the report has gone
astray: open a public issue saying only that you are waiting on a security report, and I
will pick it up.

Fixes are written in private. Reporters are credited on release unless they would rather not
be named. The disclosure timeline is yours to set: if you tell me you are publishing on a
given date, that date holds, fix or no fix.

Anything already known is published as an advisory, so the
[advisory list](https://github.com/NichSchlagen/vscode-sftp/security/advisories) is worth a
look before you write. The release that carries a fix names it in the
[changelog](CHANGELOG.md).

## In scope

- A secret that ends up somewhere it should not: in a log, in settings, in a file, on the
  server, or in another workspace
- Host key checking that accepts what it should refuse: a changed key taken silently, `strict`
  letting an unknown host through, a jump host that is not checked
- Command injection on the server through a path, a user or group name, a hook placeholder
  or `sudo`
- A file transferred to or from outside `remotePath` or the workspace, through a name, a
  symlink or `..`
- `.vscode/sftp.json` uploaded, or an ignored file transferred
- A deletion or an overwrite that happens without the preview the documentation promises
- A malicious server that can make the extension write outside the workspace or run
  anything locally

## Out of scope

- Anything that needs write access to the user's machine or their `sftp.json` before it
  works; whoever can edit that file can point it anywhere
- `hostKeyChecking: "off"` doing what it says
- A hook doing what it says: hooks are commands the user wrote
- A plaintext `password` in `sftp.json`. It is supported and documented as the worst option;
  the README says what to use instead
- Scanner output with no demonstrated impact
- Plain FTP, which is not supported by design ([D3](docs/decisions/d03-sftp-only.md))

## Notes for users

Prefer a key or an agent to a password, and a password from `SecretStorage`, `$ENV` or
`cmd:` to one in the file. Leave `hostKeyChecking` at `ask` or tighter. With `sudo`, allow
the account `sftp-server` and nothing more in `sudoers`: the README has the line.
