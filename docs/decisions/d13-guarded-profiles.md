# D13 — A guarded profile takes nothing automatically and asks before every change

- Decided: 2026-12-24

A profile can be marked `protected`, and it can name the Git `branches` it takes uploads from.
In a protected profile, or on any other branch, upload on save and the watcher transfer
nothing. What the user starts, an upload, a sync, a deletion, asks once first and says why.
Both are off unless configured.

Development and production usually sit in one `sftp.json`, one *Switch Profile* apart. After a
switch that was forgotten, every save goes live. The same happens with a branch: with
`watcher.autoUpload`, checking out a feature branch uploads every file the checkout changed.

**Why automatic uploads stop instead of asking.** A question on every save is soon answered
without reading it. The file keeps its arrow (D11), so what is waiting stays visible, and one
command uploads it with one question.

**Why the branch is read from the repository's files.** Git's extension may be switched off,
and it learns of a checkout after the file watcher does. A checkout writes the files first and
the name of the branch last, so asking at the first changed file would answer with the old
branch. The extension waits until Git's lock is gone and `HEAD` reads the same twice.

**When in doubt, guarded.** No repository, no branch (a detached `HEAD`, a rebase under way) or
a lock that never goes counts as the wrong branch. Any value of `protected` but `false`
protects, so a typo does not switch it off.

**Obligation.** Every new way to change something on the server asks `src/guard.ts` first:
`autoPaused` if nobody started it, `confirmGuarded` if the user did. The terminal and hooks are
outside this: there the user writes the command.
