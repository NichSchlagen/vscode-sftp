# D11 — What is not uploaded yet is read from the stored state, not asked of the server

- Decided: 2026-12-24
- Amended by: [D14](d14-one-sync-state-per-folder.md)

The explorer marks every file whose local version is not on the server yet, and one command
uploads them all, after the usual preview. Both come from comparing the local files with the
state D5 stores. The server is not asked.

An upload can fail while nobody is looking: the network is gone, upload on save is off, the
file was written outside VS Code. Until now nothing showed it afterwards, and the way to find
out was a full sync.

Asking the server would also show what changed there, but it means listing the whole project
over SFTP again and again, and it says nothing offline, which is when uploads fail. The
stored state answers the narrower question, whether the file here has changed since the last
transfer, from the local disk alone.

A separate view, like the one for Git, was the other option. The arrow in the explorer says
the same with less code. A view can still be added on top of it.

**A file with no stored state** may or may not be on the server. Marking all of them would
mark nearly the whole project on the first day. So such a file is marked only once it changes
here, or once a sync has listed both sides in full, which proves the file has never been
matched. Both facts are kept in the workspace state next to the state itself and survive a
restart.

**What it does not show.** A change made on the server, or a file deleted here: the syncs
cover those. A file whose modification time changed but whose content did not, as after
switching a Git branch, is marked although nothing needs to move.

**Obligation.** Whether a file is pending is a pure function in `src/syncState.ts` with unit
tests. The mark sets no colour, because the colours in the explorer are Git's. Uploading the
marked files follows D10: one that also changed on the server starts unchecked.
