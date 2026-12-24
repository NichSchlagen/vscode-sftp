# D12 — The server's version is kept on this machine before it is overwritten or deleted

- Decided: 2026-12-24

Before the extension overwrites or deletes a file on the server, it downloads the version that
is there. *Restore Backup* puts such a version back. This is on by default.

D10 asks before a change nobody here has seen is overwritten. It does not help with the
overwrite that was meant and turned out wrong, the deletion confirmed too quickly, or the
first save of a file that was never synced. Until now nothing brought those back unless the
server had backups of its own.

**On this machine, not on the server.** A copy next to the file would cost no download. But the
target is often a web root, and an old `config.php.bak` in it can be served as text. It would
also leave files behind that nobody else on the server knows about.

**What is kept.** Everything that is deleted, a folder with all its files, ignored ones
included. Of what is overwritten, every version this window did not upload itself, and its own
uploads at most once an hour, or a morning of saves would push out the version worth having. A
file identical to the one going up is not kept.

**For how long.** 30 days, and 500 MB for all servers together, the oldest going first. The
copies are in VS Code's global storage, in a folder only the user can read, never in the
project, where they could be uploaded or committed. They can hold what the server's files
hold, passwords included.

**Obligation.** No backup, no change: if a version cannot be kept, the transfer stops before it
touches the server. A transfer keeps all it needs before its first change. From 100 MB on the
user is asked, because a download that long must not come as a surprise. `backup: false` turns
it off. Every new way to overwrite or delete a remote file goes through `Backups.keep`.

What a hook changes on the server, or anyone else, is not kept: the extension does not see it.
