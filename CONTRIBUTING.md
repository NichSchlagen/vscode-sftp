# Contributing to SFTP Sync

Thanks for considering it. This is a one-person side project, so a pull request may sit for
a week or two before I get to it. That is not disinterest.

This document covers the mechanics. The design conventions live in
[docs/conventions.md](docs/conventions.md), and the reasoning behind them in
[docs/decisions/](docs/decisions/). How people are expected to treat each other is in
[CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md).

## Before a large change

Open an issue first. The architecture has a small number of deliberate
[invariants](docs/conventions.md#architecture-invariants), and a patch that crosses one of
them is one I will ask you to rework, however good the code is. A short discussion
beforehand saves us both the trouble.

Small fixes, tests, translations and documentation improvements need no preamble.

## Developer Certificate of Origin

Every commit carries a sign-off line:

```
Signed-off-by: Jane Doe <jane@example.com>
```

`git commit -s` adds it. The line means you agree to the
[Developer Certificate of Origin 1.1](https://developercertificate.org/): you wrote the
contribution, or you have the right to submit it under the project's licence.

There is no CLA and no copyright assignment ([D2](docs/decisions/d02-dco-not-cla.md)). You
keep your copyright, and your contribution is licensed under MIT like the rest of the
project.

## On AI assistance

Parts of this repository were written with an AI assistant. The
[README](README.md#how-this-is-written) says which parts and why. Use one on your own patch
if you like; what I review is the code, not where it came from. If it wrote a substantial
part, saying so in the pull request is welcome and changes nothing about how the patch is
read.

The sign-off is unaffected either way. The DCO asks whether you have the right to submit the
contribution under this licence, which is a question about you rather than about which tools
were open while you worked.

## Commits

[Conventional Commits](https://www.conventionalcommits.org/). One commit does one thing.

```
feat(transfer): carry deletions across in a two-way sync
fix(pool): rebuild the connection when the jump host drops it
docs(decisions): record why remote files are edited through sftp://
test(ignore): cover a negation below an ignored directory
```

The scope is the module the change lives in, without `src/` and `.ts`: `transfer`, `pool`,
`config`, `explorer`, and the rest of the layout that [docs/conventions.md](docs/conventions.md)
lists. What is not a module goes under `l10n`, `schema`, `docs`, `ci` or `deps`.

## The changelog

`CHANGELOG.md` is part of a change rather than paperwork after it. A commit that alters what
somebody using the extension can observe writes its own line into `## [Unreleased]`, in the
same commit, in the shape already there: Keep a Changelog headings, phrased from the user's
side rather than from the diff's.

A new setting in `sftp.json`, a renamed command, or a default that changes earns a line under
`### Upgrading`, first in the release's section, because somebody's configuration may stop
doing what it did.

What earns nothing: a refactor nobody can observe from outside, and a test-only change.

If it is unclear whether a change earns a line, or which heading it belongs under, say so in
the pull request rather than guessing.

## Translations

Every string a user reads exists in English and German
([D8](docs/decisions/d08-strings-in-two-languages.md)). A manifest string is a `%key%` with
its text in `package.nls.json` and `package.nls.de.json`. A runtime string goes through
`vscode.l10n.t('English text')`, with the German in `l10n/bundle.l10n.de.json` under the
same English key. Both in the same commit as the code that uses them.

## Before opening a pull request

```console
$ make check
```

That is the gate: the type-check, the unit tests, and a `.vsix` that `vsce` accepts. CI runs
the same checks, split across parallel jobs, and adds `make vuln` and a check that the
German manifest has every key. `make help` lists every target.

`make deps` installs the dependencies, `make watch` recompiles on every change, and F5 in
VS Code starts an Extension Development Host with the extension loaded. The Node version CI
uses is pinned in [.github/workflows/ci.yml](.github/workflows/ci.yml).

## Code expectations

- **TypeScript strict, and no `any` that a type could replace.**
- **Logic that decides something is testable without VS Code.** It lives in a module that
  does not import `vscode` at runtime and has `node:test` tests in `src/test/`. An edge case
  gets its own test.
- **Every remote operation goes through the pool.** No second `ssh2` client
  ([D4](docs/decisions/d04-one-connection-per-profile.md)).
- **Errors say what broke and what to do next**, and the detail goes to the log.
- **A value that reaches a shell command on the server is validated**, against a strict
  pattern, before it gets there.
- **Shortcuts are announced.** A `TODO` with a reason is fine; a silent placeholder is not.

## Decision records

A change to how the extension is put together gets a short record in
[docs/decisions/](docs/decisions/), numbered sequentially and shaped like the ones already
there. Keep it under a page. The point is to record why, so the next person does not
re-litigate it from scratch, and the index in that directory says how a record is meant to
age.

## Reporting bugs

Include the extension's version, VS Code's, your platform, your `sftp.json` with the host and
every secret replaced, and the log ("SFTP: Show Log"). What you expected and what happened is
worth more than a guess at why.

Security issues go to [SECURITY.md](SECURITY.md), not to the issue tracker.
