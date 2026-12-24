# Decisions

Every settled question about how Pendel works, one record each. A record states the
decision, the reasoning behind it, and what it obliges the implementation to do. The point is
that the next person does not re-litigate it from scratch.

The code cites these by number: a comment reading `(D5)` means the record below. Cite them
the same way in a commit or an issue.

## How a record works

**The decision and the reasoning are fixed.** They were true when they were taken, and a
record is not edited to keep up with the world. Where a record carries a `Decided:` date, that
is when the argument was had.

**`Where this stands` is the part that is maintained.** It says what is actually built, which
is the only thing that moves. A record with no such section describes something that is
simply in force.

**A reversal is a new record, not an edit.** It supersedes the old one, the old one stays, and
the two link to each other. `Amends:` and `Amended by:` in the header are how that reads.

Anything settled belongs here. A change to how the extension is put together gets a record
before it gets a commit; see [CONTRIBUTING.md](../../CONTRIBUTING.md). Keep one under a page.

## The records

| | |
| --- | --- |
| **D1** | [MIT](d01-mit.md) |
| **D2** | [DCO, not a CLA](d02-dco-not-cla.md) |
| **D3** | [SFTP over SSH, and nothing else](d03-sftp-only.md) |
| **D4** | [One pooled connection per profile](d04-one-connection-per-profile.md) |
| **D5** | [A sync remembers the state both sides last agreed on](d05-sync-remembers-the-last-agreed-state.md) |
| **D6** | [Root through `sudo sftp-server`, never through a root login](d06-root-through-sudo-sftp-server.md) |
| **D7** | [Remote files are edited through a file system provider](d07-remote-files-through-a-file-system-provider.md) |
| **D8** | [Code in English, every string the user reads in English and German](d08-strings-in-two-languages.md) |
| **D9** | [On the Marketplace through Trusted Publishing, from the release workflow only](d09-marketplace-through-trusted-publishing.md) |
| **D10** | [No transfer overwrites an unseen change without asking](d10-no-overwrite-without-a-question.md) |
| **D11** | [What is not uploaded yet is read from the stored state](d11-pending-uploads-from-the-stored-state.md) |
| **D12** | [A backup before the server loses a version](d12-a-backup-before-the-server-loses-a-version.md) |
| **D13** | [A guarded profile takes nothing automatically](d13-guarded-profiles.md) |
| **D14** | [The sync state belongs to the folder, not to the workspace](d14-one-sync-state-per-folder.md) |

D1 to D8 were written down after the fact, when the repository took on the shape it has now.
The decisions themselves are older and the code already followed them; the records say why.
