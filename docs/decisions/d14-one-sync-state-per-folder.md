# D14 — The sync state belongs to the folder, not to the workspace

- Decided: 2026-12-24
- Amends: [D5](d05-sync-remembers-the-last-agreed-state.md),
  [D11](d11-pending-uploads-from-the-stored-state.md)

The state both sides last agreed on is kept once per local folder and its place on a server,
for every window and workspace on the machine. D5 kept it in the workspace state.

VS Code gives a folder opened on its own and the same folder in a multi-root workspace two
separate workspace states. A project synced for months looked never synced as soon as it was
opened in the other one: no arrows (D11), and the first save overwrote a colleague's change
unasked, since D10 can only ask about what it remembers.

What D5 says otherwise still holds. The state is per machine, because two people syncing the
same server each have their own idea of what they last agreed with it. It is still keyed by
user, host, remote path and local folder.

**Where it lives.** One JSON file per key in VS Code's global storage. The global state API
would have been less code, but it hands a window no changes made by another one, and the last
window to write would discard them. With files, a write takes what is on disk, puts only what
this window changed on top, and replaces the file by a rename. A window also reads the file
again when another one has written it.

**What was there before** is taken over the first time a folder is opened in the workspace that
held it, and then removed from there. Where both know a file, the shared state wins.

**Obligation.** Nothing that decides about a transfer is kept per workspace. The active profile
is: it is a choice, not a fact about the files.
