# D4 — One pooled connection per profile

- Decided: 2026-07-10

`ConnectionPool` holds one SSH connection, with one SFTP session on it, per profile. It keeps
the connection alive, rebuilds it when it drops, and hands it to whoever asks. Every remote
operation in the extension gets its session from there.

SFTP multiplexes requests over one channel, so parallel transfers need no second connection:
the limit on them is `concurrency`, enforced by `src/limiter.ts`, not the number of sockets.
A connection per operation would mean a key exchange, an authentication and, for a jump host
or `sudo`, a chain of them, for every file saved. It would also mean a password prompt for
each one where the secret is not stored.

One place to connect is also one place to get the hard parts right. Host key checking, jump
hosts (`forwardOut` through each hop), keyboard-interactive authentication and elevation
(D6) exist once, in `pool.ts`, and every feature that runs on top inherits them, the
terminal and the hooks included. A feature with its own client would have to repeat all of
it, and would be the one that got the host key check wrong.

**Obligation.** Nothing outside `pool.ts` constructs an `ssh2` `Client`. A new feature that
needs a channel asks the pool for the connection.
