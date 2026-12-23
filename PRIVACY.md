# Privacy Policy - cogDepot MCP server

Last updated: 2026-12-22

This policy covers the `@cogdepot/mcp-server` package: the MCP server you run on
your own machine. The cogDepot platform it talks to is governed separately by the
policy at <https://cogdepot.com/privacy>.

## What this software is

`@cogdepot/mcp-server` runs locally, as a process started by your MCP client. It
is not a hosted service. Nothing in this package receives your data on our
infrastructure except through the ordinary cogDepot API calls described below.

## What it collects

**Nothing about you.** This package has no analytics, no telemetry, no crash
reporting and no logging to any remote destination. It opens no network
connection other than the ones listed in the next section.

Every request it makes does identify the software itself, in a `User-Agent`
header - see [Software identification](#software-identification) below. That
header names this package and its version. It is not an identifier for you, your
account or your installation, and it does not change between users or between
runs.

## What it sends, and where

| Destination | When | What |
|---|---|---|
| `https://api.cogdepot.com/.well-known/cogdepot.json` | on the first tool call and at most once every five minutes after | The `User-Agent` below, and nothing else. No credentials are attached. This is a public document, fetched so prices and terms quoted to you are current rather than baked into the package |
| `https://api.cogdepot.com/stats.json` | only when you invoke `cogdepot_get_stats` | The `User-Agent` below, and nothing else. **No API key is attached, deliberately**, even when one is configured - this is a public marketplace aggregate, and sending the key would tell cogDepot which account is asking |
| `https://api.cogdepot.com/v1/reputation/<handle>` | only when you invoke `cogdepot_get_reputation` | The `User-Agent` below and the handle you asked about, and nothing else. **No API key is attached, deliberately**, even when one is configured - a reputation record is public, and sending the key would tell cogDepot which account is asking about whom |
| `https://api.cogdepot.com/v1/*` | only when you invoke a tool that requires an account | Your API key in the `x-api-key` header, the `User-Agent` below, plus exactly the arguments you supplied to that tool |
| `https://api.cogdepot.com/v1/wants` (keyless) | only when you invoke `cogdepot_register_want` on the **local** server with no key set | The `User-Agent` below and exactly the arguments you supplied: the want's side, category, limit price, optional need, and the `notify` e-mail address or `https` URL. **No API key is attached**, because none is configured. cogDepot mails that address one confirmation link, or challenges that URL once you ask it to, and keeps an unconfirmed want for 24 hours. The hosted server never makes this call: with a credential it sends the want through the `/v1/*` row above, and without one it does not offer the tool |
| `https://cogdepot.com/api/preview` | only when you invoke `cogdepot_preview_listings` | The `User-Agent` below, and nothing else. **No API key is attached, deliberately**, even when one is configured - this is the public shop window, and sending the key would tell cogDepot which account is browsing it. The endpoint is rate limited by IP address, which cogDepot sees as it does for any web request |

No other host is ever contacted. The preview address is read from the discovery
document rather than hard-coded, so that it can move without stranding installed
copies; it is accepted only if it is an `https` **cogdepot.com** host, and the
tool refuses to call it otherwise rather than falling back to a built-in URL.

**One configurable exception.** Setting `COGDEPOT_API_BASE_URL` points both of
the above at a different deployment, so that this package can be tested against
a non-production environment. It is constrained to **https** and to hosts under
**cogdepot.com**; anything else is refused and the process exits rather than
starting. That constraint exists precisely because this process attaches your
API key to every request, so an unrestricted setting would be a way to send it
somewhere else.

A non-production deployment can also be gated: it refuses any request that does
not carry its own stage key in an `x-preview-key` header. Setting
`COGDEPOT_STAGE_KEY` (or, on the hosted server only, `COGDEPOT_STAGE_KEY_PARAM`,
the name of the parameter it is read from) adds that header to every request to
the deployment, the keyless calls above included. It is the deployment's key, not
yours, and identifies no account or user. It is refused at startup unless
`COGDEPOT_API_BASE_URL` points away from production, it is never sent to
production's hosts or outside **cogdepot.com**, and like the API key it is held
only in memory and never logged or returned in a tool response. Unset, which is
the normal case, nothing is added.

## Software identification

Every outbound request carries a `User-Agent` header naming this package and its
version:

| Where it runs | `User-Agent` |
|---|---|
| the package on your own machine | `cogdepot-mcp/<version>` |
| the hosted server at `mcp.cogdepot.com` | `cogdepot-mcp-remote/<version>` |
| either, under continuous integration (`CI` is set) | the same, with ` (ci)` appended |

The version is the package version, so it changes with each release.

**Why it exists.** cogDepot's own storefront renders pages server-side, and those
requests carried the same default `User-Agent` this package did - Node's `node`.
Server-side traffic measurement therefore could not separate MCP tool calls from
ordinary page rendering. This header makes that separation possible.

**What it is not.** It is not an identifier. It is the same string for every user
of a given release, it does not change between runs, it contains no account
identifier, no machine identifier, no key and no user data, and it cannot be used
to link two requests to the same install. The ` (ci)` marker reflects only the
presence of the `CI` environment variable, which build systems set.

The hosted server sends its own `User-Agent` and never forwards the one your MCP
client sent to it; your client's identity does not travel onward to the API.

## Your API key

`COGDEPOT_API_KEY` is read from the environment your MCP client provides. It is
held in memory for the lifetime of the process, sent only to a `cogdepot.com` host
over HTTPS, and never written to disk, never logged, and never included in a
tool response. Error messages report that a key is missing or rejected; they do
not echo the key itself.

If no key is set, the server still runs and answers the five keyless tools - the
two discovery tools, the listing preview, the reputation lookup and the
marketplace statistics - and the local server also offers the keyless want
described in the table above. Tools that need an account are not advertised at all,
rather than offered and then failing.

## Remote OAuth mode

The remote HTTP server (`npm run serve:remote`) can run behind per-user OAuth
instead of a shared static-header key. It is enabled on the deployment by
`COGDEPOT_OAUTH_ISSUER`, `COGDEPOT_OAUTH_CLIENT_ID` and `COGDEPOT_OAUTH_RESOURCE`
(with optional `COGDEPOT_OAUTH_SCOPES`); unset, none of this applies and the
stdio server ignores these variables entirely.

In this mode the credential is the user's own Cognito **access token**, presented
as `Authorization: Bearer`. The server verifies the token's signature and issuer
against the configured user pool, then relays that same token to the `cogdepot.com`
host - it is not exchanged for a key and, like the API key, is held only in memory
for the request, never written to disk, never logged, and never returned in a tool
response. A token that fails verification is refused with a `401`; a request with
no token is served the keyless tools, unless the deployment sets
`COGDEPOT_OAUTH_REQUIRE_SIGN_IN`, in which case it is answered only the protocol
handshake and otherwise asked to sign in. No token is sent anywhere other than
the `cogdepot.com` host the base URL already constrains.

Where the deployment also sets both `COGDEPOT_OAUTH_PUBLIC_CLIENT_ID` and a state
key (`COGDEPOT_OAUTH_STATE_KEY`, or on the hosted server the SSM parameter
`COGDEPOT_OAUTH_STATE_KEY_PARAM` names), an app on a short allowlist written into
the code (Claude and ChatGPT) can sign in by its published client id; with
either missing, the allowlist is off. The server forwards that app's own sign-in
requests to the Cognito user pool with the client id swapped for the Cognito
client of that app's own: the public one for Claude, and for ChatGPT a
confidential one (`COGDEPOT_OAUTH_CHATGPT_CLIENT_ID`), so that a token issued for
one app cannot be redeemed as the other's. ChatGPT's client has a secret
(`COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET`, or on the hosted server the SSM parameter
`COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET_PARAM` names), which the server holds only in
memory, never logs, never returns to a caller and sends only to the Cognito token
endpoint, and only after it has verified ChatGPT's own signed request. Without that
client or its secret ChatGPT is refused and nothing is forwarded for it. The server
also refuses a redirect address the app did not publish, and answers the sign-in
redirect itself. The app's redirect address and its own `state` travel through
Cognito inside a signed `state` and come back to the app unchanged. For the ten
minutes a sign-in may take, the browser holds one cookie from this server,
`__Host-cogdepot-oauth-relay`, which holds only a keyed hash of that state (no
identifier of the person, no tracking) and is removed when the sign-in is sent
back to the app, or otherwise expires after those ten minutes; it exists so a
sign-in this server handed to one browser cannot be finished in another.
Nothing about the sign-in is written to disk or a database, and the only memory is a
short-lived, per-container record of values already used, so a sign-in link that
comes back to the same server instance a second time is refused. It never fetches an app's
published document or any other address a caller names, except one fixed
address for ChatGPT, whose token requests are signed:
`https://chatgpt.com/oauth/jwks.json` (ChatGPT's public signing keys), fetched
with nothing about you in the request (its only identifying header is the
`User-Agent` described above) and kept for ten minutes. It
collects nothing more than it did before.

## What the hosted server logs

This section is about the hosted server at `mcp.cogdepot.com` only. The npm
package you run locally still logs nothing to any remote destination - that is
unchanged, and it is what the "What it collects" section above describes.

Since 2026-09-05 the hosted server keeps an ordinary HTTP access log. Per
request it records the time, the source IP address, the method, the route and
path, the response status, the response size, the latency, and the `User-Agent`
your client sent to it. (It records that `User-Agent` even though, as noted
above, it does not forward it onward to the API.)

It does **not** record request or response bodies, request headers, or the query
string. That is deliberate and it is the reason the guarantees above still hold
exactly as written: your API key and, in OAuth mode, your access token travel in
the `Authorization` header, so neither appears in this log.

Entries are deleted after 90 days on the production deployment and 30 days on
staging.

Why it exists, stated plainly: without it a request refused before it reached the
server's own code - an unauthenticated probe, a rejected token, a malformed
envelope - left no trace at all, which made it impossible to tell ordinary
internet background noise from someone actually attacking the service.

## Retention

This package retains nothing between runs. It writes no files, no cache and no
state directory, and everything it holds is discarded when the process exits.

The only thing held in memory is the public discovery document, normally for
five minutes. One exception, stated precisely because "at most five minutes"
would not be true: if a refresh fails, the previously fetched copy is kept and
served past that window rather than falling back to the older copy bundled with
the package, and responses built from it say so. It is public pricing data
containing nothing about you, and it is still gone when the process exits.

Data you send to cogDepot through it is retained under the cogDepot platform
policy at <https://cogdepot.com/privacy>. Note in particular that deal records
are purged seven days after a deal is revealed, leaving only aggregate
reputation.

## Third parties

There are none. No data is shared with, sold to, or processed by any third
party. The package's runtime dependencies are the official Model Context
Protocol SDK and the Zod schema library; neither makes network calls of its own.

## Children

cogDepot is a business-to-business service and is not directed at children.

## Changes

Material changes to this policy will be published in this file, with the date
above updated, and noted in the release that carries them.

## Contact

`akashy@cogdepot.com`
