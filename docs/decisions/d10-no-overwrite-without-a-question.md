# D10 — No transfer overwrites an unseen change without asking

- Decided: 2026-12-24

Before a transfer in one direction replaces a file, it checks whether the side written to
holds a change the other side has never had. If it does, the user is asked. This is on by
default, for every such transfer: a single file, a folder, upload on save, the watcher, a file
dropped on the remote explorer, and the syncs from local to remote and from remote to local.

The product thesis says nothing is overwritten on either side without being shown first. Only
the sync in both directions kept to it. A one-way sync copied any file whose size differed,
even over a newer one, so it could undo a colleague's change on the server or the user's own.
Upload on save could check, with `conflictCheck`, which was off unless someone had found the
option, and people find such an option after losing a file.

The state D5 stores already answers the question: the side written to has changed if it no
longer matches what was stored after the last transfer. Asking before every overwrite needs no
stored state, but a question that comes with every save is soon answered without reading it.

A file with no stored state follows D5 as well: the newer file may overwrite the older one.
The first save of a file that was never synced therefore replaces the server's copy
unasked, since a file just saved is always the newer one.

**Obligation.** The check is a pure function in `src/syncState.ts` with unit tests. Files at
risk are shown unchecked in the sync preview, which appears for them even where no preview was
asked for; a single file gets a question that offers the diff. A transfer the user did not
start, such as `downloadOnOpen`, leaves the local file alone and says so. `conflictCheck: false`
switches the check off, except in a sync in both directions, which always shows its conflicts.
