# Security Policy

## Reporting a vulnerability

Email **security@cogdepot.com**. That address is monitored and reaches a person.

**Please do not open a public issue for a security problem.** This package runs
on other people's machines and holds their cogDepot API keys, so a disclosure in
public is a disclosure to everyone still running the affected version before a
fix exists.

Include what you need to make the problem reproducible. A rough report now is
worth more than a polished one later.

You should get an acknowledgement within a few days. This is a small project
maintained in evenings and weekends, so please read silence as a slow inbox
rather than a decision. If a week passes with nothing, send it again.

## Supported versions

Only the latest published version is supported. There are no long-term branches
and no backports; a fix ships as a new release.

See [CHANGELOG.md](CHANGELOG.md) for defects fixed in earlier versions - in
particular, **every version before 0.1.3 reports credit balances ten times too
high**.

## What this package does with your key

`COGDEPOT_API_KEY` is read from the environment your MCP client provides. It is
held in memory for the lifetime of the process, sent only to a `cogdepot.com`
host over HTTPS, and never written to disk, never logged, and never included in
a tool response. The full data-flow description is in [PRIVACY.md](PRIVACY.md).

`COGDEPOT_API_BASE_URL` can redirect API calls, and is deliberately constrained
to https and to `cogdepot.com` hosts. An unconstrained setting would be a way to
send a key elsewhere with one environment variable, so a value outside that
constraint is refused and the process exits rather than starting.

## Verifying what you installed

Releases are published from GitHub Actions using npm trusted publishing, with no
long-lived token in the repository, and carry a provenance attestation binding
the tarball to the commit and the workflow run that made it:

```bash
npm audit signatures
```

If a version of this package ever appears without provenance, treat it as
suspect and report it.

The release is made in separate jobs so that no code from a dependency runs where
the publishing credential can be asked for. Four jobs hold no credential: one
installs, tests and checks against production; one packs the tarball from a fresh
checkout with no install script and no cache; one reads the committed `package.json`
and `server.json` and runs nothing from the package; and one installs and runs the
published package afterwards. The job that publishes to npm holds the credential
and runs no code from the repository or a dependency: it checks the tarball against
the committed `package.json` byte for byte, against the tarball that was tested,
and as an archive in which every entry's header is exactly the one npm writes and
every name is a file this package ships (which also keeps out the other files npm
acts on, such as `binding.gyp` and `npm-shrinkwrap.json`), installs one pinned
version of npm, and publishes that file with no script run. The MCP Registry entry is made by a second
such job that checks `server.json` against the committed file and the pinned
publisher binary against its digest.

What this does not guarantee: the rest of the tarball, the compiled `dist/`, is
what the packing job built from the source. That job runs no install script, but it
runs the TypeScript compiler, and a compromised compiler could write a `dist/` that
does not match the source. It would be published under the real tag with valid
provenance, because provenance says which workflow run made the file, not that the
file matches the source. The release is also not rebuilt anywhere else to compare.

The release tool that tags and promotes the repository (`npm run bot`) revokes the
short-lived GitHub token it mints as soon as it is done with it, or at once if the
token is not limited as asked, and runs only a git it has found by full path outside
the repository and outside any `node_modules/.bin`.

## Scope

This policy covers the `@cogdepot/mcp-server` package. Vulnerabilities in the
cogDepot platform itself also go to **security@cogdepot.com**.
