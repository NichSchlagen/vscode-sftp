# D5 — A sync remembers the state both sides last agreed on

- Decided: 2026-11-06
- Amended by: [D14](d14-one-sync-state-per-folder.md)

After every transfer, the extension stores per file what both sides looked like: the local
modification time, the remote one, and the size. That stored state is the third side of a
three-way comparison. A sync in both directions compares each side with it, not with each
other.

Comparing the two sides directly, newest wins, cannot tell a file changed here from a file
changed there an hour earlier. It cannot carry a deletion either, because a file missing on
one side looks exactly like a file not yet copied to it. Both of those were how the
extension behaved before 0.4.0, and both lose work: the first overwrites a colleague's
change, the second resurrects deleted files forever.

With the stored state, each file falls into one case. Changed on one side: copy it to the
other. Deleted on one side and unchanged on the other: delete it there too. Changed on both,
or changed on one and deleted on the other: a conflict, shown unchecked, with a diff a click
away. A file with no stored state, before its first sync, falls back to newest wins and is
never deleted.

**Where it lives.** In the workspace state (`Memento`), keyed by profile and path. It is
per machine and per workspace on purpose: two people syncing the same server each have their
own idea of what they last agreed with it, and sharing one would be wrong for both. It
survives a restart, which is also what lets `conflictCheck` work after one.

**Obligation.** The planning is a pure function in `src/syncState.ts` with unit tests for
every case above. SFTP times are whole seconds, so every comparison allows one second either
way.

## Where this stands

Folders are remembered the same way, under their path with a trailing slash and no times, so
a folder deleted on one side is deleted on the other instead of being created again
(`planDirs`). It is removed with `rmdir` once nothing is left in it, never recursively, so
files the sync ignores are never deleted with it (`emptyAfter`).
