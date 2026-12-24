# D9 — On the Marketplace through Trusted Publishing, from the release workflow only

- Decided: 2026-12-24

A release goes to two places: the GitHub release, as before, and the VS Code Marketplace. The
Marketplace copy is published by the release workflow, through the Marketplace's Trusted
Publishing, and by nothing else.

Most people install an extension from the Extensions view, not from a downloaded `.vsix`, and
only the Marketplace gives them updates. So the extension belongs there.

The usual way in is a personal access token from Azure DevOps. It is a secret that can publish
any version under the publisher's name, it has to live somewhere, on a laptop or as a
repository secret, and it expires and has to be renewed. Tokens valid for every organization,
which publishing needs, are retired on 2027-01-27. Trusted Publishing needs no secret: the
Marketplace trusts one workflow file of one repository, and the job proves it is that workflow
with a GitHub OIDC token that is valid for minutes.

Publishing from the workflow also keeps the two copies the same. The job downloads the `.vsix`
the release holds, checks it against `checksums.txt`, and publishes that file, so what the
Marketplace serves is byte for byte what the release page offers.

**Obligation.** No Marketplace token is created, stored or used, on a machine or as a
secret. What the Marketplace gets is always the `.vsix` of a GitHub release, checked against
its `checksums.txt`, and never a package built anywhere else. The Trusted Publishing policy
names `NichSchlagen/vscode-sftp` and `release.yml`, so renaming the workflow file or moving the
repository means updating the policy first. The publisher ID is `NichSchlagen`, as `publisher`
in `package.json` says.

## Where this stands

The Marketplace job runs after the GitHub release is created. The first version published this
way is 0.6.0, as `NichSchlagen.pendel`: 0.5.1 was refused, because another publisher already
uses the name `sftp-sync`.
