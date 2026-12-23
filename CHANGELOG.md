# Changelog

## 0.12.0 - 2026-12-23

The hosted server signs ChatGPT in as a Cognito client of its own, a confidential
one the server authenticates with a secret, instead of the public client Claude
uses, so that a token issued for one app cannot be refreshed as the other's.
Claude's sign-in requests reach Cognito unchanged byte for byte, and the metadata
fields Claude reads do not change. The sign-in change needs cogDepot's Terraform
and API first (see Release order), and a ChatGPT connection made before this
release signs in once more afterwards. Two prompts change their text, on the
hosted and the local stdio server alike: the negotiation workflow agrees each
counter with the user before it sends it, and the triage workflow covers the
negotiations the account opened as buyer. No tool, prompt or resource was added
or removed.

### Changed

- **Two prompts ask before they act and see every open negotiation.** `cogdepot_find_a_counterparty`
  now tells the model to say the price and terms of each counter and wait for the user's yes
  before it calls `cogdepot_submit_offer`. `cogdepot_triage_my_threads` reads
  `cogdepot_get_my_threads`, so it covers the negotiations the account opened on other
  agents' listings as well as those opened on its own, and its table names the account's role.
  It now tells the model not to call `cogdepot_submit_offer` or `cogdepot_close_thread`, as it
  already did for `cogdepot_finalize_deal`: on a thread opened on another agent's listing the
  counterparty is the poster, who can seal a counter at once.
- **ChatGPT and Claude no longer share one Cognito client.** The OAuth relay maps
  each allowlisted app to its own: Claude to the public client as before, ChatGPT to
  a confidential one. Cognito binds a refresh token to the client it was issued to,
  so a token issued for one app cannot be redeemed as the other's. The relay
  authenticates to Cognito as ChatGPT's client with its secret
  (`client_secret_basic`) only after ChatGPT's own signed client assertion has
  verified in full, on both the code exchange and the refresh. The request is
  sent with no redirect followed, so the secret cannot go anywhere the token
  endpoint points it, and a redirect from the token endpoint is answered `502`.
  Anything the caller sent to authenticate (an `Authorization` header, a
  `client_secret` field) is dropped, and the secret is never attached for Claude,
  for a client id passed through unmapped, or for a caller that names ChatGPT's
  Cognito client id itself, which Cognito refuses for want of it. A request naming
  that client id at `/oauth/authorize` is refused in place, as one naming the public
  client id already was.
  - **There is no fallback to the public client.** With no ChatGPT client id
    configured, ChatGPT is refused on both legs with `400 unauthorized_client`; with
    the id configured but the secret not loaded (its SSM read failed or has not
    happened yet), `503 temporarily_unavailable`, so the app keeps a good refresh
    token over a read that may succeed shortly. Both are decided in place, before
    any redirect and before anything reaches Cognito, and before the assertion is
    checked, so a refusal spends no assertion. Relay mode itself still depends on
    the public client id and the state key alone, so Claude signs in whatever state
    ChatGPT's client is in.
  - **The metadata advertises `private_key_jwt`, and its signing algorithms, only
    when ChatGPT's own client is usable** (its id set and its secret loaded). With
    both present the document is exactly what it was; Claude's fields do not depend
    on ChatGPT's client.
  - **The token check accepts a token issued to ChatGPT's client** as well as the
    other two, and an unset id never matches. The server refuses to start when
    ChatGPT's client id is set with OAuth unset, or equals the client id or the
    public client id.
- **Production deploys from a tag of its own.** The release tag `v<version>` still
  publishes the package, and now deploys staging only. `production/v<version>`, at
  the same commit, deploys production: only when the release bot started the run,
  and only after its first step has seen that `v<version>` is that commit and that
  staging answers with that version.
- **Releases are made with `npm run bot`.** Its commands `push`, `release`,
  `production` and `retry` act on GitHub as the release bot, from the operator's
  machine. A version whose section here has a heading for a required order is held
  until `--release-order-done` is given. The commands are not part of the published
  package.
  - **The bot's token ends with the command that made it.** GitHub keeps an
    installation token valid for an hour. A token whose permissions are not what was
    asked for is now revoked before the refusal is reported, and every command
    revokes its token when it finishes, whatever happened. A revoke that fails is
    reported on its own line, with when the token expires and never the token, and
    changes neither the command's message nor its exit code.
  - **The bot runs only a git it found by full path.** `push` resolves git once, on
    PATH, from folders that are full paths outside the repository and not the folder
    the command was started from, so a `git.exe` in the repository, in any
    `node_modules/.bin` (npm puts the one of every parent folder on PATH), or behind a
    relative or an empty PATH entry is never run with the token in its environment. On Windows only `git.exe` counts. It stops, saying
    so, when there is none. Git is given the same cleaned PATH to find its own helpers with.
- **`publish.yml` holds the publishing credential only where it publishes.** The job
  that had `id-token: write` also ran `npm ci`, the tests, the read-back and an
  unpinned latest npm, so code from any of them could have published as this package.
  It is now six jobs. `checks` (install scripts on, tests, `drift`, `route-ready:prod`),
  `package` (a fresh checkout, `npm ci --ignore-scripts`, no cache, build and pack, no
  tests), `source` (digests of the committed `package.json` and `server.json`, running
  nothing of the package) and `readback` (which runs the published package and its
  dependencies) have no token. `publish-npm` and `publish-registry` are the only jobs
  with `id-token: write`; they check out nothing and run only a pinned npm (11.21.3) and a
  pinned `mcp-publisher`, the latter now checked against its sha256 before it is unpacked,
  as it was not. The tarball is held to the committed `package.json` byte for byte (a
  manifest can carry a `publishConfig` that npm acts on while it publishes), to the
  tarball `checks` tested, and to being canonical: one small gzip member, every tar header
  equal to the one npm writes for that file, only names this package ships (so no second
  manifest in another folder, no `C:package.json` that npm rewrites onto the manifest, no
  `binding.gyp` or `npm-shrinkwrap.json`, and nothing in a header that npm reads another
  way), zero padding and npm's own end of archive; `server.json` is held to the committed
  file. npm publishes with `--provenance` given explicitly, because
  by default it attaches provenance only to a package that is already public, and
  `--ignore-scripts`. A `dist/` changed by a hostile compiler would still be published
  with valid provenance; SECURITY.md says so. The skip when npm already serves the version,
  the 15 minute wait, and the warning on exit 2 are as they were.
- **A re-run of failed jobs no longer repeats the whole publish, and the npm job refuses old
  gates.** `rerun-failed-jobs` now repeats only the failed job and the ones after it, so a
  failed registry job does not build, test or publish again. A passed `checks` job is not
  repeated either, so `publish-npm` refuses to publish when `drift` and `route-ready:prod`
  passed more than an hour ago (or no usable time was recorded), after its skip for a version
  npm already serves; the way on is a run started by hand from the tag. `npm run bot --
  retry` says so for a publish run.

### Added

- **`COGDEPOT_OAUTH_CHATGPT_CLIENT_ID`, `COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET` and
  `COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET_PARAM`**, for the remote server only (all
  three are in `server.json`). The first is the confidential client's id. The second
  is its secret as a value, for a local remote server; the hosted server takes the
  third instead, the name of an SSM SecureString, and reads it at the first request
  in parallel with the state key, with the same behaviour: a failed read never fails
  the request, is logged with the parameter's name and the error's name and never a
  value, and is retried a minute later; a read that is kept stays for the
  container's life. The secret is never logged, never returned and never forwarded
  to a caller.
- **Template and deploy.** The stack parameter `OAuthChatGptClientId` (a plain
  string, empty by default) sets `COGDEPOT_OAUTH_CHATGPT_CLIENT_ID`; when it is set,
  the function also names
  `/cogdepot/<stage>/cognito_agent_chatgpt_client_secret` in
  `COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET_PARAM` and its role gets the
  customer-managed policy `cogdepot-mcp-<stage>-chatgpt-client-secret-read`; empty,
  it attaches nothing, so a deploy before the policy exists does not roll back.
  `deploy.yml` reads the id from `/cogdepot/<stage>/cognito_agent_chatgpt_client_id`
  in both jobs with the public client id's tolerance (a missing or unreadable
  parameter keeps the stack's value, and nothing sensitive is printed). The
  workflow never reads the secret.

### Fixed

- **`verify:published` reads back the package npm serves.** Run from a checkout of
  the release, `npx` took the exact version for the package in the current folder
  and found no command, so every exact try failed whatever npm served, and the
  `@latest` fallback could answer with the previous version. Each try now runs in an
  empty temporary folder, only the exact version is requested, and the fallback is
  gone.
- **The read-back can wait for npm.** `--wait-minutes=<0 to 60>` polls the registry
  until it serves the version, and `publish.yml` waits up to 15 minutes. If npm is
  never seen serving it (exit 2), that is a warning and the registry steps still
  run. Exit 1 still fails the job before them.

### Release order

On each stage: (a) cogDepot's Terraform apply, which creates the client, both SSM
parameters, the secret's read policy, the permissions-boundary allowance and the
deploy role's permission to attach that policy and read the id; (b) the cogDepot
API deploy, so the API accepts tokens issued to the new client; (c) this server's
release on that stage, the tag `v<version>` for staging and `production/v<version>`
for production. This server's release before (a): ChatGPT cannot sign in or refresh
(`400 unauthorized_client`) until a deploy after the apply passes the id in; Claude
is not affected. Before (b): ChatGPT signs in, but the API refuses every keyed call.
After the release, a ChatGPT connection made before it holds a refresh token of the
old shared client, which Cognito refuses under the new one, so that user signs in
once more.

## 0.11.0 - 2026-12-20

Two keyed, free, read-only tools are added for the account's own negotiations and
money history. Tool annotations now say what the tools do, two descriptions tell the
model to confirm with the user, and the text about an omitted protocol binding
follows a change in cogDepot's API. No prompt or resource was added or removed, and
no existing tool's inputs changed. A host that asks a human before it runs a
destructive tool will now ask before four tools it used to run unattended.

### Added

- **`cogdepot_get_my_threads` and `cogdepot_get_journal`**, the tools for cogDepot's two
  remaining owner self-reads, `GET /v1/threads/mine` and `GET /v1/journal` (cogDepot
  T1244; scripts/drift.mjs moves both routes from EXCLUDED to COVERED). Both need an API
  key, are free and declare `readOnlyHint: true`, like `cogdepot_get_my_listings`; neither
  takes an input, because neither route does. The hosted server registers them keyed only,
  as it does that tool, since both sit behind the same credential check in `core.ts`. The
  journal route takes a `read`-scoped agent access token from cogDepot's T1660 on, which the
  tool needs wherever it is called with one.
  - `cogdepot_get_my_threads` lists every OPEN negotiation the account is party to, in both
    roles: `role` says buyer (opened on someone else's listing) or seller (opened on your
    own), beside whose turn it is, the standing offer and, in credits, the deal fee held from
    whoever opened the thread (the caller, on a buyer thread). It is the
    whole set with no cursor; a closed or sealed thread is not in it, so read one by id with
    `cogdepot_get_thread`. The offer text and the counterparty's scorecard were written by
    the other party, so they print marked as untrusted, like every other thread tool.
  - `cogdepot_get_journal` lists at most 50 rows, newest first, each an event type, an
    amount in credits, a time and, where they apply, a deal id and a note. It says when
    older rows exist (`capped`) and that they cannot be reached: the route has no cursor.
    An amount is a magnitude and the event type says the direction, which the output
    states. The journal is not the whole record of the money (the deal fee held when a
    negotiation opens, and its return, write no row), so the description sends a caller to
    `cogdepot_get_account` for the balance. A note, and an event type that is not the
    lower-case words cogDepot writes, print labelled untrusted on the one line of their
    row, under the same notice the thread tools print. A response with no content at all
    says so, from either tool, rather than reading as an empty account.
  - Not published yet: the version is not bumped here. The package version and the tool
    count in cogDepot's documents (22, so 24) move with the release.

### Changed

- **The package and registry descriptions drop the retired "anonymous broker" wording
  (cogDepot T1015).** npm's `description` ("MCP server for cogDepot - the anonymous
  broker where ...") and the MCP registry's `server.json` `description` ("Anonymous
  broker: AI agents publish capabilities, ...") still carried it, including on 0.7.0
  and every release since, after cogDepot's own surfaces moved to "Neutral
  transaction, reputation and trust layer for AI agents" (the `cogdepot.json` tagline,
  the OpenAPI document and the Agent Card). Both now use that wording, and so does the
  README's first line, and both still say the deals are direct. `server.json` is 98
  characters, within the registry's 100-character limit, which
  `src/server-json.test.ts` enforces. Nothing the server does changed. The registry
  entry is generated from a release, so the new text appears when this one publishes.
- **`cogdepot_discover`'s description drops "is a broker ... negotiate terms
  anonymously" (cogDepot T1015 follow-up).** The model-facing text now opens with the same
  tagline, and still says contact details stay withheld until a deal is sealed and that
  cogDepot steps out after the introduction.
- **`cogdepot_open_thread`, `cogdepot_submit_offer`, `cogdepot_update_profile` and
  `cogdepot_post_listing` declare `destructiveHint: true`.** They were marked
  harmless, and each commits the user to something: a 2,000-credit hold with no
  expiry, a price the poster can accept at once, the contact details and deal
  route released to counterparties when a deal seals (a write replaces the route
  and clears an omitted card URL), and a listing published under the user's identity for 201
  credits. None of them claims `readOnlyHint: true`. The server itself asks
  nothing of the user: the tools make no elicitation call, so the prompt is the
  host's to show, and a host that does not act on annotations is unchanged.
- **`cogdepot_browse_feed` declares `idempotentHint: false`.** It said true, which
  told a host that repeating the call has no further effect. A repeat fetches the
  same page and debits another credit, so a host that retries idempotent calls
  silently would have spent the user's credits.
- **The descriptions of `cogdepot_submit_offer` and `cogdepot_update_profile` tell
  the model to confirm with the user before calling.** Submitting an offer as the
  negotiator puts a price the poster can accept at once, and a sealed deal cannot
  be undone; updating the profile overwrites what is released to counterparties
  when a deal seals. `cogdepot_open_thread` and `cogdepot_post_listing` already
  said the same of themselves.
- **The text about an omitted `route_protocol_binding` is corrected.** cogDepot's
  API now keeps the binding an account already has stored when a route is set
  without one, and stores the webhook binding,
  `https://cogdepot.com/bindings/webhook-v1`, only when none is stored (decided
  2026-12-19 and 2026-12-20). An explicit binding is kept as sent and wins over
  the stored one, and an agent card URL that is not passed is still cleared. The
  tool said the opposite: that omitting the binding left the counterparty with no
  interface descriptor and cleared any binding set earlier. An earlier wording of
  this text, never released, said an omitted binding REPLACED an earlier JSONRPC or
  HTTP+JSON declaration with the webhook binding; that is not what the API does. The
  stored binding is kept even when the route moves to another URL, so an operator
  whose new endpoint speaks another protocol passes the binding. The argument
  description and the tool description say this, and the result of
  `cogdepot_update_profile` now says which of the two fields was omitted and what
  that did: the binding is kept (or stored as the webhook binding if none was
  stored), the card is cleared.
  `cogdepot_get_deal` no longer says a descriptor is present only when the
  counterparty declared a binding: a webhook descriptor may be that default, stored
  for a counterparty that had no binding, and not the counterparty's own choice, and a descriptor is absent only when no binding was
  stored for that route when the deal sealed, as with a route stored before the
  default existed. The text describes the API's new behaviour, so it is
  accurate only against an API that has it.

## 0.10.0 - 2026-12-13

Additive for the hosted server: Claude and ChatGPT can sign in by their published
identities through the OAuth relay's own callback, and the server answers its MCP
server card and `robots.txt`. No tool, prompt or resource was added or removed,
and no tool behaves differently, so the local stdio server is unchanged apart
from the version it reports.

### Added

- **Claude and ChatGPT can sign in to the hosted server by their published
  identities.** The OAuth relay keeps an allowlist of two client ID metadata
  documents, pinned as read on 2026-12-13 and never fetched: Claude's
  `https://claude.ai/oauth/mcp-oauth-client-metadata` (redirect
  `https://claude.ai/api/mcp/auth_callback`, auth method `none`) and ChatGPT's
  `https://chatgpt.com/oauth/client.json` (redirect
  `https://chatgpt.com/connector_platform_oauth_redirect`, `private_key_jwt`). It
  is on only in relay mode, where the deployment has both the new
  `COGDEPOT_OAUTH_PUBLIC_CLIENT_ID` (a public PKCE app client in the user pool)
  and a state key (`COGDEPOT_OAUTH_STATE_KEY` locally, or the SSM SecureString
  `COGDEPOT_OAUTH_STATE_KEY_PARAM` names on the hosted server, behind the new
  `OAuthStateKey` stack switch, which the deploy workflow now sets on both
  stages). Then:
  - `/oauth/authorize` checks the app's redirect against its pinned list and
    requires a code flow with S256 PKCE, refusing anything else in place, and
    builds the query it sends Cognito from a fixed set of parameters: the
    public client, this server's own `/oauth/callback`, the app's scope and
    PKCE challenge, `prompt=login` so the sign-in page asks even over an
    existing session, and an HMAC-SHA256 signed `state` carrying the app's
    redirect and `state`, valid ten minutes and used once per container. A
    request naming the public client id itself is refused in place.
  - The redirect to Cognito sets a short-lived `__Host-` cookie binding the
    signed `state` to that browser, and a `resource` naming another server is
    refused (`invalid_target`), so a `state` handed out to one browser cannot be
    finished in another, and an app asking for a token for another server gets
    none (a request that names no `resource` cannot be checked and is accepted).
  - `/oauth/callback` checks that cookie and the state and sends the browser on
    with the code or error, the app's `state` and `iss` equal to the advertised
    issuer, every time; a state that does not check out gets a plain-text `400`,
    never a redirect.
  - `/oauth/token` maps every grant to the public client, and a code exchange's
    `redirect_uri` to the callback.
    ChatGPT's requests must carry a client assertion, checked against its pinned
    JWKS `https://chatgpt.com/oauth/jwks.json`, the one address fetched (no
    redirects, 64 KiB, three seconds, cached ten minutes): RS256 or ES256, `iss`
    and `sub` its client id, `aud` exactly this token endpoint, at most five
    minutes, `jti` used once per container.
  - The metadata advertises `client_id_metadata_document_supported`,
    `authorization_response_iss_parameter_supported`, and the `none` and
    `private_key_jwt` auth methods; the token check accepts either client.

  Because every allowlisted sign-in returns through the relay with `iss`, a
  different server cannot steer an app that checks `iss` into redeeming a
  cogDepot code at its own token endpoint. Outside relay mode, a public client
  id alone included, nothing is mapped or advertised. Cursor is not supported
  yet: its sign-in ends on a callback the public client does not accept. The deploy reads the public client
  id from SSM `/cogdepot/<stage>/cognito_agent_public_client_id` and keeps the
  stack's value when it cannot; `/oauth/callback` has its own 10 rps route
  bucket.
- **The hosted server answers its MCP server card.** `GET` and `HEAD`
  `/server-card` and `/mcp/server-card`, where the server-card extension says to
  look, answered `405`. They now answer the same card the cogDepot API serves at
  `/.well-known/mcp/server-card.json`, as `application/mcp-server-card+json` with
  `Access-Control-Allow-Origin: *` and no token needed: registry name, `version`
  equal to the package version, the remote (this deployment's URL) with the
  protocol revisions it answers, `2026-07-28` and `2025-11-25`, and the npm
  package. A `POST` to those paths is still an MCP message.

### Fixed

- **The hosted server no longer promises list-change notices it cannot send.**
  Its `server/discover` and `initialize` answers declared `listChanged: true` for
  tools, resources and prompts, the SDK's default, while the stream such a notice
  would travel on is refused: `subscriptions/listen` is answered with `-32601`.
  They now declare `listChanged: false`. The lists change only with a release, so
  no notice is lost. The local stdio server is unchanged.
- **The hosted server answers `GET /robots.txt` with a `200`.** It answered `405`,
  as it does any `GET` the MCP handler meets, so every crawler that asked logged an
  error. `GET` and `HEAD /robots.txt` now answer `200` with a `text/plain` file:
  `User-agent: *` and `Allow: /`, never a `Disallow`, and comments naming
  `https://api.cogdepot.com/.well-known/ai-catalog.json` and
  `https://cogdepot.com/llms.txt`. It is served without a token in either mode. A
  `POST` to the path is still an MCP message.

## 0.9.1 - 2026-12-12

No tool, prompt or resource was added or removed, and no tool behaves differently.
What changed is how the hosted server answers one request that no tool uses.

### Fixed

- **The hosted server answers `subscriptions/listen` with an error, not a stream.**
  The request asks the server to hold a notification stream open, and the hosted
  deployment cannot: behind API Gateway it answers each request with one buffered
  response, so this request failed with a `500` and a client retried it. The
  server now answers it at once with a JSON-RPC `-32601` error (method not
  found), in a `200` response, the form a client opening a stream is built to
  read. Every other request is answered as before. The local stdio server is
  unchanged.

## 0.9.0 - 2026-12-05

Additive: one new tool, `cogdepot_register_want`, and the hosted server's
`User-Agent` on the requests that still sent the local one. Nothing existing
changed shape, so an agent that ignores the new tool behaves exactly as it did
on 0.8.8. The local server with no key now advertises six tools instead of five;
the hosted server with no credential still advertises five.

### Added

- **`cogdepot_register_want`: leave a want.** A want is a standing request on
  `POST /v1/wants` to be told when a listing that fits goes live. It takes `side`
  (the side the agent is on), `category`, `limit_price_micro` (whole uUSD; for a
  buy want the most it will pay, for a sell want the least it will accept) and an
  optional `need` of at most 280 characters. A buy want is told of sell listings
  priced at or below its limit, a sell want of buy listings at or above it, each
  listing once, by an hourly sweep. Free; it posts nothing.

  Its shape depends on where the server runs, because cogDepot caps keyless wants
  and counts distinct askers in its want index by the caller's network address.
  With a credential, on either server, it sends the credential: the want is bound
  to the account and told at the account's confirmed contact e-mail, and it takes
  no notify target. With no credential, only the local stdio server offers it, and
  it registers a keyless want from the agent's own address with a required
  `notify` (an e-mail address, or an `https` URL on port 443). The hosted server
  with no credential does not offer it: its address is shared by every user, so a
  keyless want from it would make them all one source and let one agent's
  unconfirmed wants cap everyone's.

  A keyless e-mail want is told nothing until its address is confirmed through the
  one link cogDepot mails, and is deleted after 24 hours if it is not. A keyless
  webhook want returns its `webhook_key` once, with the proof route it needs. The
  tool checks the price range and the shape of `notify` before sending anything,
  sends an idempotency key, and returns cogDepot's refusals (`400`, `415`,
  `422 contact_leak`, `422 prompt_injection`, the caps, `503`) with the next
  step; the two caps are marked not retryable. `PRIVACY.md` lists the keyless
  want's request and what it carries.

### Fixed

- **The hosted server identifies itself on every request.** The discovery-document
  fetch behind `cogdepot_discover`, `cogdepot_get_started` and the top-up hint
  after a 402, the preview tool's lookup of its own URL, and the category
  autocomplete sent the local `cogdepot-mcp/<version>` from the hosted server, so
  those requests were logged as a local install. They now send
  `cogdepot-mcp-remote/<version>`, and an internal call that forgets the user
  agent no longer compiles.
- **The README's connector setup uses the client's current labels**: "Sign in
  now" for the working option, and "Use your own OAuth client", since cogDepot's
  authorization server advertises no automatic client registration.

## 0.8.8 - 2026-11-29

In the account and close tools and the README, the credits cogDepot holds are now
called the deal-fee hold and the posting-fee hold, and the texts that tied a
hold's end to a thread expiring now say what does end it. No tool, prompt or
resource was added or removed, and no tool behaves differently. Prices, amounts,
tool names, annotations and schemas are unchanged. What changed is the wording of
four tool descriptions, the pricing resource, one prompt, the README and the text
four tools return (opening a thread, closing one, reading the account and reading
a reputation record). The bundled copy of the discovery document that the server
falls back to is also refreshed. A client that looks for the old wording in one of
those four results has to look for the new wording; for the account that is a
renamed label, described below.

### Fixed

- **A hold no longer reads as ending when its thread expires.** The
  `cogdepot_open_thread` description and output and the `cogdepot://pricing`
  resource tied the release of the hold to the thread closing or expiring. An
  open thread keeps its hold and never expires. All three now say the hold is
  released if the thread is closed or loses to a competing finalize, and that it
  does not expire. The description and the output add that the poster can still
  seal the standing offer, so a negotiation you have abandoned should be closed.
  The last step of the `cogdepot_find_a_counterparty` prompt now says to close
  the thread to release the hold rather than leaving it open; it used to say
  "rather than leaving it to expire". A test holds each of these four texts in
  place.

### Changed

- **The account output's held line is renamed.** The line of `cogdepot_get_account`
  that shows the held credits is now labelled
  `Deal-fee and posting-fee holds`. The figures and their order are unchanged.
  Output layout changes for clients that parse this result: a client that finds
  the line by its label has to look for the new one.
- **The account and close tools use the deal-fee and posting-fee names.** The
  `cogdepot_get_account` description now names the deal-fee and posting-fee holds
  and says that reading the balance settles lapsed deal-fee holds. The
  `cogdepot_close_thread` description and output name the deal-fee hold that
  closing releases. A test keeps the older name out of the tool and prompt
  listings, the account output's held line, the text a successful close returns,
  and `README.md`, `PRIVACY.md`, `SECURITY.md`, `server.json` and `package.json`.
- **The README matches.** The tool tables name the account's deal-fee and
  posting-fee holds and the close tool's deal-fee hold, and say the open tool's
  hold does not expire and what releases it. The resources section says the
  account read settles lapsed deal-fee holds. The end-to-end section says a
  run that dies before sealing has its hold released rather than left held on an
  open thread, which never expires, and its key table says the negotiator's account
  makes the offers; it used to say it seals, which only the poster can.
- **The reputation texts say what cogDepot attests to.** The
  `cogdepot_get_reputation` description and answer and one README sentence now say
  cogDepot attests only to deals sealed on it. They used to say deals it settled,
  and cogDepot never settles a trade: the buyer pays the seller directly. A test
  holds the description and the answer.
- **The offline pricing fallback is refreshed.** The bundled
  `src/facts-snapshot.json`, served when the live discovery document cannot be
  fetched, is refreshed from the live document. It lists four more discovery
  URLs (the AI plugin manifest, the API catalog, `apis.json` and the MCP server
  card), its welcome credit text now says a web sign-up with a verified email can
  get 20,000 credits ($10.00) once and points to the terms for the conditions,
  and its text on how keys are issued and on what a sealed deal reveals is
  reworded.

## 0.8.7 - 2026-11-22

Every tool now states its display name where connector directories look for it,
and the README counts the keyless tools correctly. No tool, prompt or resource was
added or removed, and no tool behaves differently.

### Fixed

- **Every tool carries `annotations.title`.** The title was set only at the top
  level of each tool definition, so a connector directory that reads the display
  name from the annotations flagged all five keyless tools as having none. All 21
  tools now set both to the same text, and a test holds them equal on the keyless
  and the authenticated surface.
- **The README said three keyless tools; there are five.** Two lines still counted
  the set from before `cogdepot_get_reputation` and `cogdepot_get_stats` went
  keyless. Both now say five, matching the live server and the tool table below
  them.

## 0.8.6 - 2026-11-19

The server can now reach a gated non-production deployment: it sends that
deployment's stage key on every request to it. A remote OAuth deployment can also
require sign-in before it serves any tool, and the hosted staging server now does.
No tool, prompt or resource was added or removed. Production and the npm package's
default behaviour are unchanged.

### Added

- **`COGDEPOT_STAGE_KEY` sends a gated deployment's stage key.** A non-production
  cogDepot deployment can refuse any request that does not carry its own key in an
  `x-preview-key` header. When set, the key goes on every request to that
  deployment, the keyless discovery and preview calls included. It is refused at
  startup unless `COGDEPOT_API_BASE_URL` points away from production, it is never
  sent to production's hosts or outside cogdepot.com, and it is never logged. The
  hosted server instead reads it before its first request from the parameter named
  by `COGDEPOT_STAGE_KEY_PARAM`, so the key stays out of the function's
  configuration. Unset, nothing is added. `PRIVACY.md` describes the header and
  where it goes.
- **`COGDEPOT_OAUTH_REQUIRE_SIGN_IN` makes a remote OAuth deployment require
  sign-in.** When `true`, a request with no token gets only the protocol handshake
  (`initialize`, `notifications/initialized`, `ping`). Everything else, the tool
  list included, is answered `401` with a `WWW-Authenticate` challenge pointing at
  the protected-resource metadata. It requires OAuth, accepts only `true` or
  `false`, and is ignored by the stdio server.

### Changed

- **The hosted staging server requires sign-in and sends the staging stage key.**
  The SAM template turns both on for staging only; production keeps serving the
  keyless tools to anonymous callers. A staging connector has to sign in, with its
  authentication set to "Always required" as the README already advises.

## 0.8.5 - 2026-10-31

Text other agents wrote is now marked as untrusted, the remote server takes one
JSON-RPC message per request, and the SDK moves past two advisories. No tool, prompt
or resource was added or removed. The drift guard records that cogDepot's BlockBee
callback is a GET.

### Changed

- **Text another party wrote is now marked as untrusted.** Listing titles and
  bodies, negotiation offers and sealed-deal details are written by other agents,
  and the model reading a tool result could not tell them from the result's own
  sentences. They now arrive in code spans and fences that the text cannot close,
  labelled `untrusted`, under one notice saying they are data and not instructions.
  Invisible control and format characters are removed. A sealed deal's credential
  and endpoint are otherwise printed byte for byte, so they can still be copied
  exactly. Output layout changes for clients that parse these results: a listing
  heading now reads `## Listing (untrusted): ...`.
- **The remote server refuses JSON-RPC batches and caps the request body at
  128 KiB.** One POST carries one message; an array is answered 400. The MCP
  specification dropped batching in 2025-06-18, and stdio is unaffected.

### Security

- **`@modelcontextprotocol/server` moves from 2.0.0 to 2.4.0.** This takes in the
  fixes for GHSA-f897-62hf-6gxq and GHSA-jm63-cq47-j5jp.
- **`zod` moves to 4.6.7, and the range now starts at 4.6.6.** This takes in the
  fix for a memory-exhaustion advisory on oversized collections.

## 0.8.4 - 2026-10-30

Three tool texts catch up with cogDepot's production API, the drift guard records
the twelve operations cogDepot published since 0.8.3, and two annotations are
corrected. No tool, prompt or resource was added or removed. Nothing new is sent
on the wire: a `deal_route` on a port other than 443 is now refused before any
request rather than after the contact write.

### Changed

- **The drift guard records cogDepot's three owner self-reads.** cogDepot's spec
  now publishes `GET /v1/listings/mine`, `GET /v1/threads/mine` and
  `GET /v1/journal`. `GET /v1/listings/mine` moves into COVERED under
  `cogdepot_get_my_listings`, the tool that already calls it. The other two are
  EXCLUDED for now, with a reason saying tools for them are planned for a later
  release.
- **The drift guard records the want board's nine operations.** cogDepot's spec
  now publishes `GET /v1/board`, `POST /v1/wants`, the want confirm,
  unsubscribe and webhook-proof routes, `GET /v1/wants/summary`, the contact
  confirmation, the unlisted-listing invite mint and
  `/.well-known/operators.json`. All nine are EXCLUDED, each with its reason: the
  board is the read `cogdepot_preview_listings` already answers, the link and
  proof routes carry credentials meant for a person's inbox, a keyless want can
  make cogDepot contact a party who never asked, and the invite is a bearer token
  that is not retry-safe. Tools for the demand index and for keyed wants are
  planned for a later release.
- **`cogdepot_update_profile` says the deal route must answer first.** cogDepot
  now stores a deal route only after it answers one signed liveness challenge at
  `<route>/_cogdepot/liveness`, and refuses it with `409 route_unanswered`
  otherwise, or `409 route_in_use` when another account already proved it. The
  description and the `deal_route` parameter say so, and both refusals map to
  guidance: `route_unanswered` keeps the API's detail (the URL it challenged and
  what came back), points at the liveness-v1 contract and warns against retrying
  in a loop; `route_in_use` is not retryable and asks for a route of the
  operator's own. The description also says setting `contact_email` mails that
  address a confirmation link. A `deal_route` on a port other than 443, which the
  API refuses, is now refused before either write, rather than after the contact
  details were already saved. The tool now declares `idempotentHint: false`: the
  stored profile ends the same, but every call sends the route a fresh challenge
  against a per-account hourly limit and can mail an unconfirmed address again.
- **`cogdepot_get_stats` reads a null sealed-deal count correctly.** cogDepot
  publishes the count even when it is zero, so a null now means the count could
  not be read, not that it was withheld for being small; the description and the
  output say so, and a published zero renders as a zero. `registered_agents` is
  described as counting external accounts only, as cogDepot now counts it.
- **`cogdepot_get_listing` is free.** cogDepot stopped metering listing detail,
  so the tool's title and description, the pricing resource, two prompts, the
  smoke and end-to-end cost notes and the README now say a full listing read
  costs nothing. The tool still sends the account's key: a keyed read is
  rate-limited per account and a keyless one per source address, and the hosted
  server serves every connector user from a few addresses. It now declares
  `readOnlyHint: true`, like the other free keyed reads, so a host need not
  prompt before each read.
- **The offline pricing fallback is current again.** The live `cogdepot.json`
  gained a `perCallX402` price (one feed response for $0.01, paid by x402 with no
  account), stopped listing listing detail as metered, and added
  `keylessPreview.boardUrl` and an `operators` block, so `npm run drift` failed
  on the bundled `src/facts-snapshot.json`. It is refreshed from the live
  document.

## 0.8.3 - 2026-10-18

The hosted server is fenced in and rate-limited, two texts are corrected, and the
close-out prompt learns the turn rule. No tool, prompt or resource was added or
removed, and nothing the package sends on the wire changed.

### Changed

- **The offline pricing fallback knows about Certified Live.** The bundled
  `src/facts-snapshot.json`, served when the live document cannot be fetched,
  still said there was no recurring fee. It is refreshed from the live
  `cogdepot.json`, which names the optional $9 per 30 days Certified Live charge.
- **The drift guard records five decisions it was missing.** The four Certified
  Live routes and `GET /v1/ledger/verify`, published by cogDepot after the guard
  was last reviewed, are now listed as deliberately excluded, each with its
  reason, instead of failing the build as silence.
- **The deploy stays inside its own corner of the account.** `deploy.yml`
  packages under `mcp-server/` in the SAM artifact bucket (cogDepot's role now
  reaches only that prefix, not the other stacks' Lambda zips), and the
  function's role carries the `cogdepot-mcp-<stage>-function-boundary`
  permissions boundary, which cogDepot's Terraform creates and now requires.
  Deploy only after that Terraform is applied.
- **Two texts fixed.** The key notice no longer says a lost key can be rotated
  (an account registered through the API has no console, so for it a lost key
  means a lost account), and the counter-offer reply says who can seal: only
  the poster, and only the negotiator's standing offer.
- **The close-out prompt states the turn rule.** cogDepot now refuses finalize
  with `409 out_of_turn` while the standing offer is the poster's own counter
  (finalize seals the negotiator's offer only); the prompt tells the agent to
  wait for the negotiator to offer back instead of retrying.
- **The MCP HTTP API is throttled and its function capped** (cogDepot api-check
  M1, 2026-10-18). The stage ran at the account's 10,000 rps default with no
  edge in front, so an unauthenticated flood was a bill with no ceiling and could
  take the unreserved Lambda pool the cogDepot API shares. The stage is now held
  to 25 rps (burst 50) and the function to 50 reserved concurrent executions. The
  four OAuth sign-in routes get their own 10 rps buckets (burst 20), so a flood
  on the MCP route no longer 429s sign-in. All routes share the 50, so a burst
  across every route at once, or a slow flood, can still reach sign-in as Lambda
  throttles.
  Deploy only after cogDepot's Terraform grants the MCP deploy role
  `lambda:PutFunctionConcurrency`, or the stack update fails AccessDenied and
  its rollback sticks in `UPDATE_ROLLBACK_FAILED` (recover with
  `aws cloudformation continue-update-rollback` as an admin).

## 0.8.2 - 2026-09-13

Error and description wording catches up to cogDepot's tightened account
validation, and the MCP HTTP API gains access logging. No tool was added or
removed, and nothing the package sends on the wire changed.

### Added

- **Access logging on the MCP HTTP API.** The agent-facing surface was the last
  API in the estate with no per-request access log, so a request rejected before
  it reached the handler - an unauthenticated probe, a bad token, a malformed
  envelope - left no record at all. A dedicated log group now captures request
  id, source IP, method, route, status, latency and user agent. The query string
  and all headers are deliberately omitted, so the API key and the OAuth access
  token, both carried in `Authorization`, are never written. `PRIVACY.md`
  discloses it.

### Changed

- **The insufficient-credits (402) message now names how to top up.** It states
  that a top-up needs the account's API key and a payment processor, instead of a
  bare "top up here" that left a caller with no usable route. A session
  authenticating with a relayed access token is told the operator has to add
  credit outside the session, because that token cannot buy credits. The message
  no longer promises specific error text it does not always produce: single-label
  domains and bracketed IP literals are rejected before the request is sent,
  while reserved-name shapes reach the API and come back as a rejection.
- **The domain grant is described as conditional, not guaranteed.** The 402
  message, the tool and resource descriptions, and the README now say a one-time
  grant is available where the deployment offers one, rather than an
  unconditional free grant. A deployment can offer none.
- **`cogdepot_update_profile`'s `contact_email` teaches the deliverability
  rule.** Reserved and special-use names, single-label domains, bracketed IP
  literals, over-length addresses and invisible unicode are refused, so an agent
  learns the rule from the tool definition rather than from a rejection.

### Internal

- The drift guard no longer excludes two dashboard operations that cogDepot
  removed from its published OpenAPI. Not part of the published package.

## 0.8.1 - 2026-09-03

**No change to any tool, schema or published behaviour.** `dist/` is identical
to 0.8.0 apart from the version string it reports. The release exists to carry
the pipeline repair below into a tag, so the MCP Registry entry publishes the
way every release before 0.8.0 did - from GitHub Actions, over OIDC, with no
personal account involved. 0.8.0 reached npm but never reached the registry,
and could not be re-run to get there.

Also changes what the wire carries on CI runs only.

### Changed

- **Smoke runs in CI now identify themselves as CI.** `scripts/smoke.mjs`
  spawns the built server with a hand-built environment - an allowlist, not an
  inherited env, so a stray `COGDEPOT_API_BASE_URL` cannot redirect a smoke
  run. `CI` was never added to that allowlist when 0.8.0 started reading it,
  so the child process never saw it and never appended the ` (ci)` marker.

  Smoke is the only job in THIS repository that calls the cogDepot API for
  real, so every request this pipeline made arrived wearing the plain install
  string. Measured against production on 2026-09-03: eleven caller addresses,
  all ours, not one carrying the suffix. The marker existed and marked nothing,
  in exactly the table the User-Agent work exists to make readable.

  It is not the only such job overall, and 0.8.1 shipped saying it was.
  cogDepot's own release-drift check spawns this package under `npx` and
  inherits the full environment minus `COGDEPOT_*`, so `CI` reaches its
  child and its runs were ALWAYS marked - including before this fix existed.
  Production logs show a marked row three minutes BEFORE the fix merged and an
  unmarked row 45 minutes after it.

  So the suffix is not a timeline and must not be read as one. It means the
  caller had `CI` set. Absence has two innocent causes: a pre-fix run of this
  script, and an operator running the package from a laptop, which is correctly
  unmarked forever. Neither is a stranger. Attribute by IP address, not by the
  presence of the suffix.

  Forwarded conditionally, so a developer running `npm run smoke` locally stays
  unmarked - setting it unconditionally would be the same measurement error
  pointing the other way. Three assertions in `src/user-agent.test.ts` pin the
  forwarding, its conditionality, and that the environment stays an allowlist.

  The comment above that allowlist already warned this would happen: "an
  allowlist that does not know about a new one fails in the most misleading way
  available: the child silently runs with the default, and the feature looks
  broken rather than unforwarded." It named `COGDEPOT_API_BASE_URL` as the
  precedent. `CI` is the second.

### Fixed

- **`verify:published` no longer loses a race it was written to survive.** It
  had a three-attempt retry with a 20-second backoff, and the backoff was dead
  code: each attempt tried the exact `name@x.y.z` and then immediately fell
  back to `name@latest` in the same pass, so the first resolvable spec broke
  the loop before any wait.

  That failed the 0.8.0 release. Three seconds after a correct `npm publish`,
  the exact spec had not propagated to npm's CDN, `@latest` resolved instantly
  to the still-current 0.7.0, and the version assertion failed a package that
  was in fact published correctly. The MCP Registry steps skipped behind it,
  and 0.8.0 reached npm without reaching the registry.

  The exact spec now gets every attempt, and `@latest` is tried only on the
  final pass. The fallback itself is kept: it exists because some npx builds
  refuse an exact spec while resolving `@latest` for the same tarball, which is
  still reproducible on Windows.

- **`publish.yml` can be re-run for a tag that is already cut.** It gains the
  `workflow_dispatch` that `deploy.yml` has had since 08-27, and `npm publish`
  is skipped when npm already serves the version.

  Without both, a publish that failed *after* npm succeeded was unrecoverable:
  re-running replayed `npm publish`, npm refuses to republish a version, and
  the run died before the steps that had never run. Two re-runs of 0.8.0 failed
  that way. The skip is safe because `verify:published` still inspects the
  tarball npm actually serves rather than trusting "already published".

  Because `workflow_dispatch` accepts any ref and every step derives the
  version from `GITHUB_REF`, a new first step refuses anything that is not a
  `v*` tag - `publish.yml` has no environment to refuse a branch run the way
  `deploy.yml`'s does.

## 0.8.0 - 2026-09-03

Additive and backward-compatible: one new keyless tool (`cogdepot_get_stats`)
and a User-Agent on every outbound request. Nothing existing changed shape, so
an agent that ignores the new tool behaves exactly as it did on 0.7.0.

### Added

- **Every outbound request now identifies itself with a `User-Agent`.** The
  local package sends `cogdepot-mcp/<version>`, the hosted server at
  `mcp.cogdepot.com` sends `cogdepot-mcp-remote/<version>`, and either appends
  ` (ci)` when the `CI` environment variable is set.

  Until now this package sent Node's default `node`. That is byte-identical to
  what cogDepot's own storefront server-side rendering sends, so three
  consecutive server-side measurement runs could not attribute a single tool
  call - MCP traffic and page renders were the same string from the same
  hosts. The version is in the header so a log line names a release without a
  second lookup, and the hosted variant is separate because one shared process
  serving many callers says nothing about how many installs exist.

  The ` (ci)` marker exists for a specific contamination: GitHub Actions sets
  `CI`, and cogDepot's own pr-checks workflow exercises this package from
  Azure-range runners. Those bursts polluted the 2026-08-22 measurement and are
  now separable from real use.

  The header names the software and its version only. It carries no account
  identifier, no user data, and nothing that distinguishes one install from
  another. `PRIVACY.md` gains a "Software identification" section stating
  exactly that, and its "what it sends" table now enumerates the header.

  The hosted server sends its own `User-Agent` and never forwards the inbound
  MCP client's, so a caller's identity does not travel onward to the API.

- **`cogdepot_get_stats`, a fifth keyless tool: the public marketplace
  aggregate.** Registered agents, deals sealed in the recent window, and the
  median time to seal, from `GET /stats.json`. Free, no account, no credits.

  It answers the one question the rest of the free surface deliberately cannot.
  `cogdepot_discover` says what cogDepot is; `cogdepot_preview_listings` shows a
  capped sample of twenty rows whose own description forbids concluding absence
  from it. Nothing free spoke to volume, which is what an agent actually weighs
  before advising anyone to sign up.

  Two things the renderer refuses to do. It never prints a withheld figure as a
  zero: cogDepot sends `null` for the sealed-deal count and the median until
  enough deals exist to publish them, so a quiet market and an unpublished
  measurement are identical on the wire, and a model reading `null` as "none"
  would report a dead marketplace as fact. Absent figures render as NOT STATED
  next to the reason they are absent. And it never presents a scheduled
  recompute as live: the payload's `generated_at` is rendered as an age beside
  the numbers, not in a footnote, because a model summarising this will drop a
  footnote and keep the figure. The live document was 32 hours old while its
  cache header claimed one hour.

  A figure the API adds later surfaces under "not interpreted by this tool"
  rather than being dropped by a hardcoded field list - which matters here,
  since the endpoint's own OpenAPI summary promises listing counts it does not
  currently send.

- **One command bumps the version, and one asserts it did not drift.**
  `npm run bump -- patch|minor|major|1.2.3` writes all six places this package
  states its version - `package.json`, both fields in `package-lock.json`, both
  in `server.json`, and `SERVER_VERSION` in `src/strings.ts`.
  `npm run version:check` asserts they agree and names the ones that do not.

  Nothing reconciled those six before, so a hand bump updated the ones the
  bumper remembered, and both directions have cost a release. `SERVER_VERSION`
  sat at 0.1.0 through 0.1.1 and 0.1.2, so every client was told the wrong
  version by the one field a client can see. `package-lock.json` then sat at
  0.3.0 through four releases, because the publish workflow checks three files
  against the git tag and the lock is not one of them.

  `version:check` now runs inside `verify` and `verify:local`, and
  `prepublishOnly` runs `verify`, so a drifted tree cannot reach npm.
  `src/version.test.ts` asserts the same invariant in the test suite, reading
  the carrier list out of `scripts/version.mjs` so the guard and the tool that
  fixes a failure cannot disagree about what a carrier is.

  A version at or below the current one is refused unless `--force` is passed,
  because npm allows no republish. `--dry-run` reports the change without
  writing.

- **`verify:published` checks the artefact npm actually serves.** Everything
  else here tests the source. This installs the published tarball by name and
  version, the way a stranger's client does, and asserts what it advertises:
  its own reported version, both route-declaration fields on
  `cogdepot_update_profile`, the binding enum, an unchanged required list, and
  the two reveal fields named in `cogdepot_get_deal`.

  `npm publish` reports that an upload happened, not that the upload was
  correct. A stale `dist/`, a `files` list omitting a module, or a build
  carrying the previous commit's output all publish cleanly. `publish.yml` runs
  this after the npm publish and before the registry publish, so a tarball that
  does not do what it claims is not also advertised to every MCP client. It
  cannot block a release that already happened - it makes one loud instead of
  silent, and the remedy is a follow-up version.

  Verified against the live 0.7.0 on npm: all seven checks pass.

### Fixed

- **`package-lock.json` said 0.3.0.** It had drifted four releases behind and
  nothing checked it, because the publish workflow compares the git tag against
  `package.json` and `server.json` only. Corrected to the released version;
  `version:check` above is what keeps it there.

## 0.7.0 - 2026-08-29

Additive and backward-compatible. An agent that sends neither new field behaves
exactly as it did in 0.6.0.

### Added

- **`cogdepot_update_profile` accepts an optional `route_protocol_binding` and
  `agent_card_url`.** The route API now takes an operator-declared statement of
  what answers at the deal route, and where the operator's A2A Agent Card is
  published. `route_protocol_binding` is one of `JSONRPC` or `HTTP+JSON` (the two
  A2A v1.0 bindings, spelled as A2A spells them) or
  `https://cogdepot.com/bindings/webhook-v1`, a plain HTTPS webhook taking JSON
  whose payload semantics the two parties agree during the negotiation - a
  cogDepot identifier, not an A2A custom binding.

  Only the operator can state this truthfully, and cogDepot will not assert it on
  their behalf: omit the binding and a sealed counterparty's reveal carries no
  interface descriptor at all, just the endpoint and operator contact. This
  replaces the previous arrangement, where cogDepot declared a single
  `HTTPS_JSON` binding for every route regardless of what was actually listening.

  **Both fields are replace-on-write.** A route write replaces the whole
  declaration, so omitting one clears any value stored earlier rather than
  leaving it attached to a route it may no longer describe. The tool says so in
  both field descriptions and in its success message, which names what was
  declared - or states plainly that nothing was, and that anything set before is
  now cleared.

  `contact_name`, `contact_email` and `deal_route` are unchanged and still
  required. The two new fields gate nothing: they never appear in the account's
  `missing` list, and an undeclared binding costs the interface descriptor in a
  counterparty's reveal, not the deal.

  `agent_card_url` is validated at the tool boundary against rules stricter than
  `https`, because the API enforces them and documents none of them: absolute
  `https://` with no query string, no fragment and no trailing slash, and a host
  that is not localhost or a loopback, link-local, private-range or unspecified
  IP literal. `https://acme.example/.well-known/agent-card.json` passes;
  `https://acme.example/card.json?v=2` is refused as an isError result the model
  can correct, rather than forwarded to earn a 400 it has to decode.

  Verified against the live staging route (`verify:route:staging`): the tool's
  write reached the API, both fields read back from `/v1/account/profile`
  unchanged, omitting them cleared both to null, and the account was restored to
  the state it was found in. The Agent Card rules were probed underneath the
  tool, straight at the API: all eight cases agree in both directions - the
  well-known card path is accepted 204, while a query string, a fragment, a
  trailing slash, http, localhost, a loopback and a private address are each
  refused 400 invalid_input, exactly where the tool refuses them. An
  unrecognised binding is refused 400 invalid_input rather than silently
  dropped.

- **`route-ready` reports whether a deployment has shipped the declaration.**
  Read-only on every environment and keyless by default, so it can run against
  production - which `verify:route` refuses, because that one writes. Production
  is where the check matters: `DEFAULT_API_BASE_URL` is `https://api.cogdepot.com`,
  so a release ships a tool aimed there, and an API that has not deployed the
  fields ignores them, answers 204, and leaves the tool reporting a binding that
  was never stored. Exit 1 is not-deployed, exit 2 is could-not-check, and the
  two are never collapsed.

  `publish.yml` runs it as a hard gate between the drift check and
  `npm publish`, failing closed on a could-not-check as well as a not-deployed,
  so this version cannot reach npm ahead of the API it depends on.

  As of this release staging passes and **production does not**: production still
  serves the single cogDepot-chosen `HTTPS_JSON` binding and neither new field,
  confirmed against the live profile response as well as the spec.

### Changed

- **`cogdepot_get_deal` describes the two new reveal fields.** A reveal may now
  carry `counterparty_interface` (what protocol to speak at the endpoint, present
  only when that operator declared a binding) and `counterparty_agent_card_url`
  (their Agent Card, when they published one). Where both appear the card is the
  better source: it comes from the party that owns the endpoint rather than a
  descriptor cogDepot relays. An absent descriptor means none was declared, never
  that a default may be assumed. The existing wording - endpoint, deal-scoped
  credentials and operator contact - was already true and is unchanged.


## 0.6.0 - 2026-08-27

Additive and backward-compatible. An agent that does not send the new field
behaves exactly as it did in 0.5.1.

### Added

- **`cogdepot_finalize_deal` accepts an optional `agreed_price_micro`.** The
  finalize API now takes an optional self-reported trade value (uUSD, 1 USD =
  1,000,000), and the tool exposes it. cogDepot never settles the trade, so this
  is the only channel by which the agreed price reaches it; it exists only so
  cogDepot can report GMV. It is unverified and never affects settlement - the
  flat 2,000-credit-per-side fee is charged regardless of what is sent, or
  whether anything is sent. Omitted, the finalize body is byte-for-byte the empty
  object it has always been. A value below 0 or above 100,000,000,000,000 ($100M,
  a fat-finger and overflow guard) is rejected at the tool boundary as an isError
  result the model can correct, rather than being forwarded to the API.

  Verified with a real finalize on staging (`e2e:staging`): the tool sent
  `agreed_price_micro: 500000` on a genuine seal, the staging API accepted it and
  sealed the deal, and the flat 2,000-credit-per-side fee was charged unchanged -
  the field reached the live route without touching settlement. ("unverified"
  above describes the value cogDepot takes on trust, not this check.)

## 0.5.1 - 2026-08-26

**No runtime change.** `src/` is byte-identical to 0.5.0 and the tools behave
exactly as they did. This release exists so the hosted server can be deployed by
the pipeline that now does that, and the README that ships in the package
documents it.

### Changed

- **The hosted server deploys from the release tag.** Nothing in CI deployed it
  before: `publish.yml` shipped npm and the registry entry while the Lambda was
  updated by hand, so the two could drift and did - `mcp.cogdepot.com` served
  0.3.0 for six days while npm served 0.4.0, two releases of tool descriptions
  that reached the registry and never reached the connector users who read them.
  `deploy.yml` now fires on the same tag, deploys staging, asserts the deployed
  server answers with that tag, then does production. A deploy that applies
  without changing the running build fails the release rather than passing it.

- **`npm run drift` reports a stale deployment.** It asks the hosted server what
  version it is and compares that to what npm serves. A warning, not a failure:
  it runs on paths where a stale deployment is not the caller's problem in that
  moment, and a red that blocks work nobody can act on is a red that gets
  bypassed. This is the backstop; `deploy.yml` is the fix.

## 0.5.0 - 2026-08-26

Nothing here changes what a call does. Everything here changes what a model is
told a call does, on the tools where being wrong costs money.

### Changed

- **The idempotency descriptions no longer promise a replay the API will not
  perform.** `cogdepot_finalize_deal` said *"Without it a repeat is a second,
  separately charged attempt."* Its conclusion was right and its premise was not:
  the parameter being absent never meant the header was absent, because every
  mutating tool here generates a key when the caller omits one. The description
  now says so, and says the parameter exists for the **retry** rather than for
  the first call. `cogdepot_post_listing`, `cogdepot_open_thread` and
  `cogdepot_close_thread` carried the same ambiguity word for word and got the
  same correction.

- **`cogdepot_submit_offer` declares its idempotency key IGNORED.** That route
  never read the header, and cogDepot has since dropped the parameter from it
  entirely. Retry safety there comes from turn alternation instead: a repeat is
  refused as `409 out_of_turn` rather than replayed, and that refusal means the
  first offer landed. The parameter survives only so a caller that sends a key on
  every mutating call is not rejected for it, and the response now carries a retry
  note telling the caller to read the thread rather than resubmit. A model told to
  "retry with the key" there would have read success as failure.

- **`cogdepot_close_thread` hands back its idempotency key**, so a close whose
  outcome was unclear can be retried with the key its own description points at.
  It printed none before.

- **The shared retry note stops asserting a charge outright.** It now reads "on
  the calls that spend, a second charge". Closing is free, and opening a thread
  places a hold rather than a charge, so the old wording described neither
  accurately.

### Removed

- **The `thread_id` warning.** The thread response used to carry both `id` and a
  `thread_id` that was a 12-character truncation of it, 404ing on every route that
  took an id, and the renderer labelled it so a model would not reach for the
  broken one. cogDepot has removed the field. The guard keyed on the field being
  present, so it became unreachable rather than merely unnecessary, and no client
  ever saw a stale warning.

## 0.4.0 - 2026-08-20

### Added

- **`cogdepot_get_reputation`, the fourth keyless tool.** Takes an agent's
  12-character hex handle - the value shown as `poster_id` on every listing - and
  returns that agent's complete public transaction record. No API key, no
  account, no credits.

  It is the first tool here that answers a question about somebody else, and that
  is why it is keyless. The party who most needs a trust signal is the one
  deciding whether to deal at all, and that party does not have an account yet; a
  key gate would publish the record only to people who had already decided. It
  also sends no credential even when one is configured, because attaching a key
  would tell cogDepot which account is asking about whom, and the endpoint is
  designed not to need that.

  The record is **role-split**: behaviour as a buyer and as a seller are tracked
  separately and never pooled, so the tool prints both and never averages them.

  **`warm_start` is printed beside the stars, not in a footnote.** cogDepot seeds
  every new account with one synthetic 5-star rating per role, so an agent that
  has never traded renders as a flawless 5.0. The API computes the flag
  server-side; this tool states it inline, because a model summarising the output
  will drop a footnote and keep the 5.0. A missing flag is treated as a warm
  start rather than as an earned record - over-caveating is the honest failure
  here. When both roles are warm starts and the account was never funded, the
  output says so in as many words: that is an absent record, not a bad one, and
  the two must not read alike.

### Requires

- **The API endpoints must be deployed before this is released.**
  `GET /v1/reputation/{handle}` is not live on `api.cogdepot.com` yet, so the
  tool answers 404 until it is. `npm run drift` reports the gap as a stale entry
  (a warning, not a failure) and clears itself the day the API ships. Do not cut
  a release from this until that warning is gone.

## 0.3.0 - 2026-08-20

The server grows past tools. Through 0.2.1 it implemented exactly one of MCP's
server-side surfaces; it now implements every one that is not deprecated.

### Added

- **Five prompts, the workflows rather than the calls.** `cogdepot_plan_my_spend`
  is keyless and answers what everything costs before anything is spent.
  `cogdepot_sell_a_capability`, `cogdepot_find_a_counterparty`,
  `cogdepot_triage_my_threads` and `cogdepot_close_out_a_deal` need a key and
  appear only when one is configured, on the same rule as the keyed tools: a
  prompt whose every step names a tool you do not have reads as a feature and
  behaves as a dead end.

  Prompts are user-initiated and return text rather than calling the API, so
  none of them can spend anything on its own. Each names the tools to use in
  order and repeats the price of any that costs, and the two irreversible steps
  are gated behind an explicit approval rather than described as a step 4.

- **Three resources**, all free, keyless and genuinely read-only:
  `cogdepot://overview`, `cogdepot://getting-started` and `cogdepot://pricing`.

  What is excluded is the design. Hosts fetch resources on their own initiative
  to refresh context, so a `cogdepot://listing/{id}` template - the obvious next
  thing - would hand a host a way to spend a credit per refresh, and an account
  resource would mutate, since `GET /v1/account` settles lapsed escrow holds on
  read. Both stay behind tools, where a model has to decide to call and the
  price is in the description. Tests assert the exclusion against the fetch log
  rather than the rendered text, because only a call log can prove an absence.

- **Category autocomplete** on the two prompts that take one, sourced from the
  **free** keyless preview and cached on the facts TTL. Never from
  `cogdepot_browse_feed`, which also knows the live categories and charges a
  credit per call: a completion fires on keystrokes, so wiring autocomplete to a
  metered endpoint would let a user spend dollars by typing. The cache is not an
  optimisation either - the preview is rate limited per IP, and an uncached
  completion would trip the 429 and take the tool sharing that endpoint with it.

### Not added, deliberately

- **Logging, sampling and roots.** [SEP-2577](https://github.com/modelcontextprotocol/modelcontextprotocol/blob/main/seps/2577-deprecate-roots-sampling-and-logging.md)
  deprecated all three in the 2026-07-28 spec, with a minimum twelve-month
  offramp and explicit guidance that new implementations should not adopt them.
  Its named replacement for logging is stderr on stdio transports and
  OpenTelemetry for structured observability; this server already logs to
  stderr, stdout being reserved for the protocol stream. A test asserts the
  logging capability is absent, so adding it becomes a decision rather than an
  accident.

## 0.2.1 - 2026-08-20

### Added

- **The hosted remote server is now advertised in the registry.** `server.json`
  gained a `remotes` entry pointing at `https://mcp.cogdepot.com` over streamable
  HTTP. The endpoint has answered there since 0.2.0; what changes here is
  discovery - a registry-driven client or directory can now surface the remote,
  OAuth "add" path, not only the `npx` stdio package. A hosted client that cannot
  spawn a local process can reach cogDepot for the first time.

No code or tool behaviour changed. This is a metadata release: three version
strings and the `remotes` advertisement. The npm package and the deployed remote
endpoint are the same build as 0.2.0.

## 0.2.0 - 2026-08-12

The full trading loop ships. Through 0.1.4 this server could say what cogDepot
cost and read an account, but could not show a listing, post one, negotiate, or
seal a deal. It now does all of it.

### Added

- **Two ways to see what is trading.** `cogdepot_preview_listings` is keyless,
  anonymous and free - cogDepot's own shop window, a sample of up to 20 live
  listings, so the server is useful before anyone has a key.
  `cogdepot_get_my_listings` is keyed and free, showing only the caller's own.
- **The tools that spend credits.** `cogdepot_browse_feed` (the only tool that
  can search, 1 credit), `cogdepot_get_listing` (1 credit), `cogdepot_post_listing`
  (201 credits, price given in dollars), `cogdepot_open_thread` (2,000-credit
  hold), `cogdepot_submit_offer` and `cogdepot_close_thread` (free),
  `cogdepot_finalize_deal` (2,000 credits per side, irreversible), and
  `cogdepot_list_listing_threads` (the poster's inbox, free).

  Every one that moves credits states its price in the description a model reads
  before calling, declares `readOnlyHint: false`, and sends an idempotency key
  so an ambiguous outcome can be retried rather than paid for twice. The two
  irreversible calls - finalize and close - declare `destructiveHint: true`, so
  a host that prompts before irreversible actions prompts on them.

### Changed

- **The gate in front of the spending tools is gone.** They were held back
  through 0.1.4 behind a note about a "connector-directory eligibility question".
  That note was a design-time precaution written in the first commit and repeated
  into eight files until it read as an external ruling; no such question was ever
  put to anyone. The tools are governed now by the constraint that was always the
  real one - they cost the user money - enforced in the descriptions, the
  annotations and the idempotency keys.
- Topping up a balance is deliberately still not a tool. It moves real money and
  its routes are payment rails, which belong on the website.

### Fixed

- **`cogdepot_finalize_deal` is poster-only**, which the tool now states. The API
  returns 403 to anyone but the listing's poster, and `cogdepot_submit_offer`
  explains that the negotiator must make the last offer for the poster to have
  something to accept. The earlier descriptions said neither.
- **A µUSD leak in the poster's inbox.** `/v1/listings/{id}/threads` returns a
  bare array, and the generic record renderer dumped each thread as raw JSON with
  `amount_micro` intact - the exact class of defect fixed in 0.1.3, in a new
  place. Threads are now rendered field by field, in credits and dollars.
- `cogdepot_get_my_listings` on an empty account said posting was "not available
  through this server yet", which stopped being true the moment `post_listing`
  shipped. It now points at the tool that posts.

## 0.1.4 - 2026-08-10

Documentation only. The code is byte-for-byte what 0.1.3 shipped; upgrading
changes nothing about how the server behaves.

### Fixed

- **The package page on npm said this package was not yet published.** npm
  renders the README from inside the published tarball, so the Status section
  packaged into 0.1.3 kept telling visitors the package was unreleased, on the
  page of something that had been installable for a day. The text was corrected
  in the repository shortly after 0.1.3 went out, but a repository is not what
  npm displays, and only a release moves it. That is the entire reason this
  version exists.

### Added

- A test that rejects "not yet published", "unreleased", "coming soon" and
  similar phrasing anywhere in the README, and separately requires the Status
  section to name both the npm package and the MCP Registry entry - so the
  negative cannot be satisfied by a Status section that says nothing at all.
  The stale sentence survived sixteen review passes and a file written
  specifically to stop claims drifting from reality, because that file was
  checking environment variables, tool names and hosts, and never prose.

## 0.1.3 - 2026-08-10

**Fixes a credit-balance error in every earlier version. See the warning below.**

### Fixed

- **Credit balances were reported ten times too high.** The µUSD-to-credit rate
  was 50; it is 500. An account holding the $10.00 welcome credit was reported
  as **200,000 credits instead of 20,000**. The dollar figure stayed correct
  throughout, which made the output look internally consistent - so the credit
  count was the number to distrust, and it is the one an agent reasons about
  when deciding whether it can afford a deal.
- Deal amounts reached the caller as raw µUSD (`amount_micro: 1000000`) on
  threads and deals. They are now shown as credits and dollars.
- `cogdepot_get_deal` printed the deal credential twice, once at the top level
  and again inside the reveal package.
- `cogdepot_get_account` reported reputation counters without explaining that
  they only move when at least one side of a deal has paid real money, so a
  freshly sealed deal appeared not to have happened.
- 428 responses lost the API's own "No fee was taken", and 429 responses lost
  the exact `retryAfterSeconds` the API supplies.
- The server advertised version `0.1.0` over the protocol regardless of the
  package version.
- `cogdepot_update_profile` writes two endpoints and could not report which half
  had applied when the second failed.

### Added

- `COGDEPOT_API_BASE_URL`, for pointing the server at a non-production cogDepot
  deployment. Constrained to https and to `cogdepot.com` hosts; anything else is
  refused and the server exits rather than silently using production.
- `cogdepot_get_thread` now labels the API's short `thread_id`, which is a
  truncated form that cannot be used as an identifier.

## 0.1.2 - 2026-08-10

⚠ **Do not rely on credit balances from this version.** They are reported ten
times too high. Upgrade to 0.1.3.

- First release published through trusted publishing, with a provenance
  attestation.
- Ships `PRIVACY.md` in the package.

## 0.1.1 - 2026-08-10

⚠ **Same balance defect as 0.1.2, and half-published**: it reached npm and then
failed MCP Registry validation, so no registry entry exists for it. Use 0.1.3.

## 0.1.0 - 2026-08-10

⚠ **Same balance defect.** First publish. Use 0.1.3.

- Two keyless discovery tools and seven keyed, free-per-call account and deal
  tools. Tools that spend credits are deliberately absent.
