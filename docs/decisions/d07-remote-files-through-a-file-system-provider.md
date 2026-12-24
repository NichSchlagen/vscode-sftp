# D7 — Remote files are edited through a file system provider

- Decided: 2026-07-10

A remote file opened from the explorer is opened as `sftp://<profile>/<path>`, served by a
`FileSystemProvider` that reads and writes it over the pooled connection (D4). There is no
temporary copy on disk.

A temporary copy is the usual way and the usual source of trouble: two copies of the same
file, a save that has to be noticed and uploaded, a stale copy left behind after a crash, and
a diff that compares the copy rather than the server. With a provider, VS Code saves straight
to the server, and a diff against the server opens `sftp://` on one side, so it is the
server's current content, always.

**Obligation.** Writes through the provider honour the same `owner`, `group` and elevation
as an upload does. Anything that shows a remote file, the diff included, uses the `sftp://`
URI rather than downloading it first.
