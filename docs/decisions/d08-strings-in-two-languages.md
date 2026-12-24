# D8 — Code in English, every string the user reads in English and German

- Decided: 2026-07-12

Everything committed is in English: identifiers, comments, documentation, commit messages, the
changelog. What a user reads in VS Code exists in English and German and follows VS Code's
display language.

English in the repository because it is the language every contributor and every tool shares,
and because the projects this one is kept in step with are in English too. German in the
interface because the extension started for German-speaking users, and a half-translated
interface is worse than an untranslated one: a missing key shows up as a raw `%key%`.

**How.** The manifest's strings are keys into `package.nls.json` and `package.nls.de.json`.
Runtime strings go through `vscode.l10n.t`, with the English text as the key and the German
in `l10n/bundle.l10n.de.json`. Log lines a user is shown are translated the same way.

**Obligation.** A change that adds a user-facing string adds both languages in the same
commit. CI fails on a manifest key the German file lacks.

## Where this stands

Some comments in `src/` are still in German, from before this was written down. They are
translated when the code around them changes, not in a sweep of their own.
