# D1 — MIT

- Decided: 2026-07-10

The licence is MIT. Its SPDX identifier is `MIT`, and that is the identifier wherever one is
written: `package.json`, `LICENSE`, the README.

The other projects this one is kept in step with use AGPL-3.0-or-later, and this one
deliberately does not. The AGPL's reason to exist is its network clause: whoever runs
modified software as a service owes its users the source. An editor extension runs on the
machine of the person using it, so there is no service and the clause has nothing to reach.
What would remain is the GPL's copyleft, which keeps the code out of the places an
extension is most likely to be useful: a company's internal fork, another extension that
wants the sync planning.

**Obligation.** `LICENSE` is the unmodified MIT text with the copyright line. A dependency
added to `dependencies` carries a licence compatible with shipping it inside a `.vsix` under
MIT.
