/**
 * The remote HTTP entrypoint - the sibling to stdio.ts that core.ts was written
 * to allow. `buildServer` is reused untouched; the transport and where the
 * credential comes from differ, and the hosted server withdraws the list-change
 * promise the SDK makes (see withoutListChanged).
 *
 * It serves in one of two modes, chosen once at startup by whether the OAuth
 * environment is set:
 *
 * - Phase 1, static-header (OAuth unset): each request carries the caller's
 *   cogDepot API key in a header (Claude's `static_headers` auth type), and the
 *   server is built per request with that key - exactly as stdio builds it once
 *   per process from COGDEPOT_API_KEY. A request with no key gets the keyless
 *   server, so the zero-configuration discovery tools answer without auth.
 *
 * - OAuth (issuer/client/resource set): the Authorization bearer is a Cognito
 *   ACCESS token, verified here before anything runs. A GET to the
 *   protected-resource-metadata path returns the RFC 9728 document; a presented
 *   token that fails verification is answered 401 with a `WWW-Authenticate`
 *   challenge pointing there; a verified token is relayed to cogDepot as a
 *   bearer, which its own scope middleware re-verifies and maps to an account.
 *   A request with NO token still gets the keyless server, so the zero-config
 *   discovery promise holds in this mode too - only a bad token is refused, and
 *   the keyed tools simply require a good one. A deployment that must not be
 *   usable anonymously sets COGDEPOT_OAUTH_REQUIRE_SIGN_IN, and then a request
 *   with no token gets only the handshake (see gateWithOAuth).
 *
 * This is transport glue, not a deployment: adapting the returned handler to a
 * Lambda event or a Node server is a deploy concern (see scripts/serve-remote).
 */

import {
  createMcpHandler,
  type AuthInfo,
  type McpHandlerRequestOptions,
  type McpHttpHandler,
  type McpServer,
} from "@modelcontextprotocol/server";

import type { JWTVerifyGetKey } from "jose";

import type { Credential } from "./client.js";
import { resolveApiBaseUrl, setApiBaseUrl } from "./config.js";
import { buildServer } from "./core.js";
import { setStageKey } from "./stage-key.js";
import {
  APP_STATE_MAX_LENGTH,
  CLEAR_BROWSER_BINDING_COOKIE,
  ClientAssertionError,
  JWT_BEARER_ASSERTION_TYPE,
  NonceCache,
  assertionIssuer,
  basicClientCredential,
  browserBindingCookie,
  browserBindingMatches,
  cognitoClientFor,
  createClientAssertionVerifier,
  oauthChatGptClientSecret,
  oauthStateKey,
  pinnedJwks,
  setOAuthChatGptClientSecret,
  setOAuthStateKey,
  signRelayState,
  verifyRelayState,
  type AssertingClient,
  type CognitoClient,
} from "./oauth-relay.js";
import {
  allowlistedClient,
  authorizationServerMetadata,
  createCognitoVerifier,
  parseRequireSignIn,
  protectedResourceMetadata,
  resolveOAuthConfig,
  type AllowlistedClient,
  type OAuthConfig,
} from "./oauth.js";
import {
  OAUTH_AUTHORIZATION_SERVER_PATH,
  OAUTH_APP_CLIENT_NOT_CONFIGURED,
  OAUTH_APP_CLIENT_UNAVAILABLE,
  OAUTH_APP_STATE_REFUSED,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_AUTHORIZE_SHAPE_REFUSED,
  OAUTH_CALLBACK_PATH,
  OAUTH_CALLBACK_REFUSED,
  OAUTH_CLIENT_ASSERTION_REFUSED,
  OAUTH_CLIENT_ID_REPEATED,
  OAUTH_PROTECTED_RESOURCE_PATH,
  OAUTH_PUBLIC_CLIENT_REFUSED,
  OAUTH_REDIRECT_URI_REFUSED,
  OAUTH_RESOURCE_REFUSED,
  OAUTH_TOKEN_ENDPOINT_REDIRECTED,
  OAUTH_TOKEN_PATH,
  REMOTE_API_KEY_HEADER,
  REMOTE_BATCH_REFUSED,
  REMOTE_LISTEN_REFUSED,
  REMOTE_MAX_BODY_BYTES,
  REMOTE_SIGN_IN_REQUIRED,
  REMOTE_USER_AGENT,
  DEFAULT_REMOTE_URL,
  MCP_REGISTRY_NAME,
  NPM_PACKAGE_NAME,
  ROBOTS_TXT_BODY,
  ROBOTS_TXT_CONTENT_TYPE,
  ROBOTS_TXT_PATH,
  SERVER_CARD_CONTENT_TYPE,
  SERVER_CARD_DESCRIPTION,
  SERVER_CARD_PATHS,
  SERVER_CARD_TITLE,
  SERVER_VERSION,
  SITE_URL,
  SOURCE_REPOSITORY_URL,
  SUPPORTED_PROTOCOL_VERSIONS_ADVERTISED,
} from "./strings.js";

/**
 * Extracts the cogDepot API key from a request.
 *
 * Two accepted forms: `Authorization: Bearer <key>`, which is what a
 * static-header connector sends, and a bare `x-cogdepot-api-key` header for
 * direct calls and tests. Absent or blank yields undefined, which builds the
 * keyless server rather than raising - the discovery tools must answer without a
 * key, exactly as they do over stdio.
 *
 * This is the seam Phase 2 changes: there the Authorization bearer is an OAuth
 * access token to verify against Cognito, not a raw key to forward.
 */
export function apiKeyFromRequest(request: Request): string | undefined {
  const authorization = request.headers.get("authorization");
  if (authorization) {
    const bearer = /^Bearer\s+(.+)$/i.exec(authorization.trim());
    const token = bearer?.[1]?.trim();
    if (token) return token;
  }
  const direct = request.headers.get(REMOTE_API_KEY_HEADER)?.trim();
  return direct || undefined;
}

/**
 * Builds the per-request server. This is the entire per-request auth model in
 * Phase 1: the key present on the request decides the tool set, exactly as the
 * environment variable decides it for stdio. No key means the keyless server,
 * not an error.
 */
export function buildServerForRequest(request: Request | undefined): McpServer {
  return buildRemoteServer(request ? apiKeyFromRequest(request) : undefined);
}

/**
 * Builds the hosted server for one credential. Both modes' factories build
 * through here, so the two cannot advertise different capabilities.
 */
function buildRemoteServer(credential: string | Credential | undefined): McpServer {
  // REMOTE_USER_AGENT, not the local default: this process is mcp.cogdepot.com
  // serving many callers, and counting it as an install would overstate one
  // number and hide the other. The inbound caller's own user-agent is never
  // forwarded - only the credential is read off the request.
  // "hosted": this process's address is shared by every caller, so it never
  // registers a keyless want - see tools-wants.ts.
  return withoutListChanged(buildServer(credential, REMOTE_USER_AGENT, "hosted"));
}

/** The capability entries the SDK marks `listChanged: true` on its own. */
const LIST_CAPABILITIES = ["tools", "resources", "prompts"] as const;

/**
 * Withdraws the list-change promise from the capabilities a hosted server
 * advertises, and returns the same server.
 *
 * The SDK sets `listChanged: true` on tools, resources and prompts as soon as
 * the first of each is registered. That tells a client it will hear when a list
 * changes, and this deployment cannot say so: the notice would travel on the
 * `subscriptions/listen` stream, which refuseListen answers with an error, or on
 * a standalone GET stream, which the stateless handler never opens. Nor is there
 * anything to say: the lists change only with a deploy. The `server/discover`
 * and `initialize` answers both read these capabilities, so both carry `false`.
 *
 * Only an entry the server already declares is touched, so this never
 * advertises a surface the server does not serve. The stdio build does not come
 * through here and keeps the SDK's default. Must run before the server
 * connects; the SDK refuses a capability change after that.
 */
export function withoutListChanged(server: McpServer): McpServer {
  const declared = server.server.getCapabilities();
  for (const name of LIST_CAPABILITIES) {
    const entry = declared[name];
    if (entry) server.server.registerCapabilities({ [name]: { ...entry, listChanged: false } });
  }
  return server;
}

/**
 * Creates the HTTP handler.
 *
 * The base URL and the OAuth mode are both resolved once, here, from the
 * environment - they are properties of the deployment, not the request, the same
 * constraint stdio.ts enforces. An invalid base URL or a half-set OAuth config
 * throws out of this call rather than silently running against production or
 * accepting tokens nobody validated, so a misconfigured deploy fails at startup
 * instead of spending real credits or trusting the wrong issuer.
 *
 * The returned handler exposes a web-standard `fetch(request)`; a Node server or
 * a Lambda adapter drives it.
 */
export function createRemoteHandler(): McpHttpHandler {
  setApiBaseUrl(resolveApiBaseUrl(process.env["COGDEPOT_API_BASE_URL"]));
  // A local remote server takes the stage key as a value, like stdio. The hosted
  // one reads it from SSM instead (lambda.ts), which replaces this.
  setStageKey(process.env["COGDEPOT_STAGE_KEY"]);
  // The OAuth relay's state key, as a value, for a local remote server. The
  // hosted one reads it from SSM instead (lambda.ts), which replaces this.
  setOAuthStateKey(process.env["COGDEPOT_OAUTH_STATE_KEY"]);
  // ChatGPT's Cognito client secret, as a value, for a local remote server. The
  // hosted one reads it from SSM instead (lambda.ts), which replaces this.
  setOAuthChatGptClientSecret(process.env["COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET"]);

  const oauth = resolveOAuthConfig({
    issuer: process.env["COGDEPOT_OAUTH_ISSUER"],
    clientId: process.env["COGDEPOT_OAUTH_CLIENT_ID"],
    resource: process.env["COGDEPOT_OAUTH_RESOURCE"],
    scopes: parseScopeList(process.env["COGDEPOT_OAUTH_SCOPES"]),
    requireSignIn: parseRequireSignIn(process.env["COGDEPOT_OAUTH_REQUIRE_SIGN_IN"]),
    publicClientId: process.env["COGDEPOT_OAUTH_PUBLIC_CLIENT_ID"],
    chatgptClientId: process.env["COGDEPOT_OAUTH_CHATGPT_CLIENT_ID"],
  });

  if (!oauth) {
    // OAuth not configured: the Phase 1 static-header transport, unchanged.
    return serveServerCard(
      serveRobotsTxt(
        refuseListen(
          refuseBatches(
            createMcpHandler((ctx) => buildServerForRequest(ctx.requestInfo), HANDLER_OPTIONS),
          ),
        ),
      ),
      DEFAULT_REMOTE_URL,
    );
  }

  // OAuth configured: the credential comes only from the verified access token,
  // never from a request header, so the factory reads ctx.authInfo alone. A
  // request the gate lets through without a token carries no authInfo and builds
  // the keyless server.
  const inner = createMcpHandler(
    (ctx) =>
      buildRemoteServer(ctx.authInfo ? { kind: "bearer", value: ctx.authInfo.token } : undefined),
    HANDLER_OPTIONS,
  );
  // Inside the gate, so the gate's own OAuth routes keep their form bodies, and a
  // request with no token still reaches these checks on its way to the keyless server.
  // A sign-in-required deployment challenges an anonymous listen before it is refused.
  // robots.txt sits outside the gate: the file is public, so no token is asked for it.
  // The card names this deployment by its configured resource, the URL a user
  // enters, never by the request's Host.
  return serveServerCard(
    serveRobotsTxt(
      gateWithOAuth(refuseListen(refuseBatches(inner)), oauth, createCognitoVerifier(oauth)),
    ),
    oauth.resource,
  );
}

/**
 * Refuses a JSON-RPC batch before the SDK reads it.
 *
 * The SDK runs every element of an array, and each tool call can make an outbound
 * request, so one POST that the API Gateway throttle counts once could do the
 * work of many. The SDK's own cap still allows 100 messages. This server has no
 * use for any: the MCP specification dropped batching in 2025-06-18, and each tool
 * call is one request here. Only an array is refused; a single message is
 * untouched, and the first non-space character is enough because nothing else
 * valid starts with `[`.
 */
export function refuseBatches(inner: McpHttpHandler): McpHttpHandler {
  return {
    ...inner,
    fetch: async (request, options) => {
      if (request.method === "POST") {
        const body = await request.clone().text();
        if (body.trimStart().startsWith("[")) {
          return jsonResponse(
            {
              jsonrpc: "2.0",
              id: null,
              error: { code: JSON_RPC_INVALID_REQUEST, message: REMOTE_BATCH_REFUSED },
            },
            400,
          );
        }
      }
      return inner.fetch(request, options);
    },
  };
}

/**
 * Answers a `subscriptions/listen` request with a JSON-RPC error before the SDK
 * can open a stream for it.
 *
 * The SDK serves that one method as a long-lived event stream whatever the
 * response mode is, and the Lambda + API Gateway deployment cannot hold one open:
 * the Lambda adapter waits for the whole body, which never ends, so the invocation
 * fails without answering. The answer is the error the SDK gives any method it
 * does not know, in the in-band 200 a client opening a listen stream is built to
 * read (a 4xx there may be taken for a transport failure).
 *
 * Only a request is refused - a single object with a string or number `id`, the
 * only thing the SDK streams and the only id it echoes. Everything else goes to
 * the inner handler untouched: a GET, a batch, a body that does not parse, a
 * listen message with no usable id, another method. A body declared over the
 * limit is not read, and one with no `content-length` is measured once read, so
 * the header alone does not set the bound.
 */
export function refuseListen(inner: McpHttpHandler): McpHttpHandler {
  return {
    ...inner,
    fetch: async (request, options) => {
      const id = await listenRequestId(request);
      if (id !== undefined) {
        return jsonResponse(
          {
            jsonrpc: "2.0",
            id,
            error: { code: JSON_RPC_METHOD_NOT_FOUND, message: REMOTE_LISTEN_REFUSED },
          },
          200,
        );
      }
      return inner.fetch(request, options);
    },
  };
}

/**
 * The `id` of a `subscriptions/listen` request, or undefined when the request is
 * anything else (see refuseListen for what counts). Reads a clone, so the inner
 * handler still gets the body.
 */
async function listenRequestId(request: Request): Promise<string | number | undefined> {
  if (request.method !== "POST") return undefined;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > REMOTE_MAX_BODY_BYTES) return undefined;
  const text = await request.clone().text();
  if (Buffer.byteLength(text) > REMOTE_MAX_BODY_BYTES) return undefined;
  let message: unknown;
  try {
    message = JSON.parse(text);
  } catch {
    // Not JSON: nothing to refuse here, and the SDK has its own answer for it.
    return undefined;
  }
  if (typeof message !== "object" || message === null || Array.isArray(message)) return undefined;
  const { method, id } = message as Record<string, unknown>;
  if (method !== "subscriptions/listen") return undefined;
  return typeof id === "string" || typeof id === "number" ? id : undefined;
}

// Buffered JSON. The Lambda + API Gateway deployment answers with a single
// buffered response (API Gateway does not stream), so a modern exchange must
// resolve to one JSON body rather than upgrading to an event stream. 'json' mode
// covers every modern exchange except `subscriptions/listen`, which the SDK always
// streams and which refuseListen answers first. (The SDK's legacy leg, for
// 2025-era clients, ignores this option and frames its one response as an event
// stream that closes once the response is written, so it still buffers.) This is
// lossless for this server: its tools return a single result and emit no mid-call
// progress or logging notifications, which are the only other thing 'json' mode
// drops.
const HANDLER_OPTIONS = {
  responseMode: "json",
  maxRequestBodySize: REMOTE_MAX_BODY_BYTES,
} as const;

/** The JSON-RPC 2.0 error code for a request that is not a valid request object. */
const JSON_RPC_INVALID_REQUEST = -32600;

/** The JSON-RPC 2.0 error code for a method the server does not offer. */
const JSON_RPC_METHOD_NOT_FOUND = -32601;

/**
 * Answers `GET` and `HEAD /robots.txt` with a plain-text file that allows every
 * path, and hands every other request to the inner handler.
 *
 * The MCP handler answers a GET to any path with a 405, and crawlers ask every
 * host for this file, so each of them logged an error. It is served beside the
 * gate's metadata routes but outside the gate, in both modes, so a deployment
 * that requires sign-in serves it without a token too. A POST to the path is an
 * MCP message like any other and goes to the inner handler.
 */
export function serveRobotsTxt(inner: McpHttpHandler): McpHttpHandler {
  return {
    ...inner,
    fetch: async (request, options) => {
      const isRead = request.method === "GET" || request.method === "HEAD";
      if (isRead && new URL(request.url).pathname === ROBOTS_TXT_PATH) {
        return new Response(request.method === "HEAD" ? null : ROBOTS_TXT_BODY, {
          status: 200,
          headers: { "content-type": ROBOTS_TXT_CONTENT_TYPE },
        });
      }
      return inner.fetch(request, options);
    },
  };
}

/**
 * What relay mode needs beyond the config, each injectable so the gate is
 * testable offline. The defaults are the process's state key and ChatGPT's
 * client secret (each set from the environment or SSM), the allowlisted apps'
 * pinned JWKS fetched live, and the clock.
 */
export interface RelayOptions {
  readonly stateKey?: () => string | undefined;
  readonly chatgptClientSecret?: () => string | undefined;
  readonly assertionKeys?: (client: AssertingClient) => JWTVerifyGetKey;
  readonly nowSeconds?: () => number;
}

/**
 * The MCP server card for the deployment at `remoteUrl`, as the API's card
 * states it: registry name, the package version (SERVER_VERSION, which
 * `npm run version:check` keeps equal to package.json), the remote with the
 * protocol revisions it answers, and the npm package.
 */
export function serverCard(remoteUrl: string): Record<string, unknown> {
  return {
    name: MCP_REGISTRY_NAME,
    version: SERVER_VERSION,
    title: SERVER_CARD_TITLE,
    description: SERVER_CARD_DESCRIPTION,
    websiteUrl: `${SITE_URL}/docs/machine-discovery`,
    repository: { url: SOURCE_REPOSITORY_URL, source: "github" },
    remotes: [
      {
        type: "streamable-http",
        url: remoteUrl,
        supportedProtocolVersions: [...SUPPORTED_PROTOCOL_VERSIONS_ADVERTISED],
      },
    ],
    packages: [{ registryType: "npm", identifier: NPM_PACKAGE_NAME, version: SERVER_VERSION }],
  };
}

/**
 * Answers `GET` and `HEAD` on the server card's paths with the card, and hands
 * every other request to the inner handler.
 *
 * Outside the OAuth gate, like robots.txt, so a deployment that requires sign-in
 * serves it without a token: it is public data with no credential behind it,
 * which is also why any origin may read it (a browser-based MCP client
 * discovering the server can fetch it). A POST to the path is an MCP message.
 */
export function serveServerCard(inner: McpHttpHandler, remoteUrl: string): McpHttpHandler {
  const body = JSON.stringify(serverCard(remoteUrl), null, 2);
  return {
    ...inner,
    fetch: async (request, options) => {
      const isRead = request.method === "GET" || request.method === "HEAD";
      if (isRead && SERVER_CARD_PATHS.includes(new URL(request.url).pathname)) {
        return new Response(request.method === "HEAD" ? null : body, {
          status: 200,
          headers: { "content-type": SERVER_CARD_CONTENT_TYPE, "access-control-allow-origin": "*" },
        });
      }
      return inner.fetch(request, options);
    },
  };
}

/** The minimal verifier the gate needs; *createCognitoVerifier* satisfies it. */
interface AccessTokenVerifier {
  verifyAccessToken(token: string): Promise<AuthInfo>;
}

/**
 * Wraps an MCP handler with the OAuth request gate.
 *
 * The gate owns three things and defers everything else to the inner handler:
 *
 *  - a GET to the protected-resource-metadata path answers with the RFC 9728
 *    document, so a client can find the authorization server;
 *  - a request that presents NO bearer is passed straight through with no
 *    authInfo - the inner factory builds the keyless server, preserving the
 *    zero-configuration discovery promise in OAuth mode. Where the config
 *    requires sign-in, only the handshake passes this way and everything else
 *    is answered with a sign-in challenge;
 *  - a request that DOES present a bearer must verify: a good token is relayed
 *    to the inner handler as authInfo, a bad one is refused 401 with a
 *    `WWW-Authenticate` challenge rather than falling through as if keyless.
 *
 * Before any of that, the sign-in legs it proxies answer without a bearer, even
 * where sign-in is required: the authorization-server metadata, authorize, the
 * relay's own callback (relay mode) and token.
 *
 * Exported so the gate is testable with a stub verifier and a fake inner handler,
 * offline - createRemoteHandler supplies the real Cognito verifier.
 */
export function gateWithOAuth(
  inner: McpHttpHandler,
  config: OAuthConfig,
  verifier: AccessTokenVerifier,
  relayOptions: RelayOptions = {},
): McpHttpHandler {
  // Relay mode: a public client id AND a usable state key. Read per request,
  // because the hosted server loads the key after this gate is built.
  const nowSeconds = relayOptions.nowSeconds ?? (() => Math.floor(Date.now() / 1000));
  const readStateKey = relayOptions.stateKey ?? oauthStateKey;
  const relayKey = (): string | undefined => (config.publicClientId ? readStateKey() : undefined);
  // ChatGPT's own client is usable when its id is set and its secret is loaded.
  // Read per request too: the hosted server loads the secret after this gate is
  // built, and a failed read is retried.
  const readChatGptSecret = relayOptions.chatgptClientSecret ?? oauthChatGptClientSecret;
  // Both built from the configured resource, never from a request's Host: the
  // callback must equal the one registered in Cognito byte for byte, and the
  // token endpoint is the audience a client assertion must name.
  const base = config.resource.replace(/\/+$/, "");
  const relay: RelayContext = {
    config,
    callbackUrl: `${base}${OAUTH_CALLBACK_PATH}`,
    chatgptSecret: readChatGptSecret,
    usedStateNonces: new NonceCache(),
    verifyAssertion: createClientAssertionVerifier({
      tokenEndpoint: `${base}${OAUTH_TOKEN_PATH}`,
      keysFor: relayOptions.assertionKeys ?? pinnedJwks(),
      nowSeconds,
    }),
  };

  // Cognito's raw OpenID discovery, fetched once per container. Both the served
  // authorization-server metadata and the authorize/token proxy targets derive
  // from it. Held in the closure, not at module scope, so each handler - and each
  // test - starts clean; only a success is cached, so a transient upstream failure
  // is retried on the next request.
  let upstreamDiscoveryCache: Record<string, unknown> | undefined;
  const upstreamDiscovery = async (): Promise<Record<string, unknown> | undefined> => {
    if (upstreamDiscoveryCache) return upstreamDiscoveryCache;
    try {
      const res = await fetch(`${config.issuer}/.well-known/openid-configuration`, {
        headers: { "user-agent": REMOTE_USER_AGENT },
      });
      if (!res.ok) return undefined;
      upstreamDiscoveryCache = (await res.json()) as Record<string, unknown>;
      return upstreamDiscoveryCache;
    } catch {
      return undefined;
    }
  };
  const upstreamEndpoint = (upstream: Record<string, unknown>, key: string): string | undefined => {
    const value = upstream[key];
    return typeof value === "string" ? value : undefined;
  };
  const upstreamUnreachable = (): Response =>
    jsonResponse(
      { error: "server_error", error_description: "authorization server is unreachable" },
      502,
    );

  return {
    close: inner.close,
    notify: inner.notify,
    bus: inner.bus,
    fetch: async (request: Request, options?: McpHandlerRequestOptions): Promise<Response> => {
      const url = new URL(request.url);

      // Served at the bare path AND under any path suffix. A client probing for
      // the metadata tries /.well-known/oauth-protected-resource/<mcp-path> before
      // the bare path (per Anthropic's connector docs), so matching the suffixed
      // form too keeps discovery working if the server is ever mounted below root -
      // and is harmless at root, where the suffix is empty.
      if (
        request.method === "GET" &&
        (url.pathname === OAUTH_PROTECTED_RESOURCE_PATH ||
          url.pathname.startsWith(`${OAUTH_PROTECTED_RESOURCE_PATH}/`))
      ) {
        return jsonResponse(protectedResourceMetadata(config), 200);
      }

      // The proxied authorization-server metadata (Cognito's, re-homed to this
      // origin, plus the S256 PKCE advertisement Cognito omits). Unauthenticated,
      // like the protected-resource document above.
      if (request.method === "GET" && url.pathname === OAUTH_AUTHORIZATION_SERVER_PATH) {
        const upstream = await upstreamDiscovery();
        if (!upstream) return upstreamUnreachable();
        const chatgptUsable = config.chatgptClientId !== undefined && readChatGptSecret() !== undefined;
        return jsonResponse(
          authorizationServerMetadata(config, upstream, relayKey() !== undefined, chatgptUsable),
          200,
        );
      }

      // Authorize: 302 the browser on to Cognito's hosted UI, forwarding the query
      // (client_id, redirect_uri, scope, PKCE challenge, ...) - but with the RFC
      // 8707 `resource` indicator stripped. The MCP client sends `resource` to
      // audience-bind the token, but Cognito does not implement RFC 8707; it reads
      // `resource` as one of its own resource-server identifiers and rejects our
      // URL with "custom scopes requested for resource-binding must be assigned to
      // the resource being requested". Dropping it lets the scopes bind by their
      // `cogdepot/` prefix as Cognito expects. For a client registered in the
      // pool, the audience binding `resource` would carry is enforced instead by
      // the verifier's client_id pin and by cogDepot's own scope check. In relay
      // mode (a public client id and a state key) that pin cannot do it: an
      // allowlisted app signs in to every server with the same client id. So an
      // allowlisted app's `resource` must name this server (else 400
      // `invalid_target`), its query is rebuilt for the app's own Cognito client,
      // and the browser is given the binding cookie the callback requires; a
      // query naming one of those Cognito clients itself is refused (see
      // relayedAuthorizeQuery). Every other client id goes through as sent.
      if (request.method === "GET" && url.pathname === OAUTH_AUTHORIZE_PATH) {
        // An allowlisted app's client id is checked and mapped before anything is
        // fetched, so a refused redirect costs no upstream call.
        const forwarded = relayedAuthorizeQuery(url.search, relay, relayKey(), nowSeconds());
        if (forwarded instanceof Response) return forwarded;
        const upstream = await upstreamDiscovery();
        const authorizeEndpoint = upstream && upstreamEndpoint(upstream, "authorization_endpoint");
        if (!authorizeEndpoint) return upstreamUnreachable();
        const headers = new Headers({
          location: forwarded.query ? `${authorizeEndpoint}?${forwarded.query}` : authorizeEndpoint,
        });
        if (forwarded.setCookie) {
          headers.append("set-cookie", forwarded.setCookie);
          // A redirect carrying a fresh signed state and its cookie is never cached.
          headers.set("cache-control", "no-store");
        }
        return new Response(null, { status: 302, headers });
      }

      // The relay's own callback, relay mode only: Cognito returns here for an
      // allowlisted app, and the app is sent on with `iss` added. See relayCallback.
      if (request.method === "GET" && url.pathname === OAUTH_CALLBACK_PATH) {
        return relayCallback(url, request.headers.get("cookie"), relay, relayKey(), nowSeconds());
      }

      // Token: forward the code exchange (and refreshes) to Cognito's token
      // endpoint and return its response verbatim. Client authentication rides
      // along as the client sent it - the Authorization header for
      // client_secret_basic, the form body for client_secret_post - and the tokens
      // Cognito mints are returned unchanged. The `resource` indicator is stripped
      // from the body for the same reason it is stripped at authorize: Cognito
      // rejects it. In relay mode an allowlisted app's `resource` must first name
      // this server, as at authorize, its client id is mapped here too, and a
      // private_key_jwt app's client assertion is checked here and not forwarded;
      // that app's own confidential client is then authenticated to Cognito with
      // its secret, which only the relay holds (see relayedTokenForm).
      if (request.method === "POST" && url.pathname === OAUTH_TOKEN_PATH) {
        const upstream = await upstreamDiscovery();
        const tokenEndpoint = upstream && upstreamEndpoint(upstream, "token_endpoint");
        if (!tokenEndpoint) return upstreamUnreachable();
        const key = relayKey();
        return proxyToken(tokenEndpoint, request, (form) => relayedTokenForm(form, relay, key));
      }

      const token = bearerFromAuthorization(request);
      if (!token) {
        // A deployment that requires sign-in answers only the handshake without
        // a token, so a deploy can still read its version; everything else is
        // challenged, and the challenge is what makes a connector sign in.
        if (config.requireSignIn && !(await isOpenHandshake(request))) {
          return signInRequired(url);
        }
        // No token: the keyless server answers, exactly as an anonymous caller is
        // served over stdio and in Phase 1. Only a presented-but-bad token is a 401.
        return inner.fetch(request, options);
      }

      let authInfo: AuthInfo;
      try {
        authInfo = await verifier.verifyAccessToken(token);
      } catch (error) {
        // Log why a presented token was rejected - the single most useful line
        // when a connector's OAuth flow completes but the token then 401s.
        process.stderr.write(
          `mcp: access token rejected: ${error instanceof Error ? error.message : String(error)}\n`,
        );
        return unauthorized(url, error);
      }
      return inner.fetch(request, { ...options, authInfo });
    },
  };
}

/**
 * The bearer token from an `Authorization: Bearer` header, or undefined.
 *
 * Distinct from apiKeyFromRequest, which also reads x-cogdepot-api-key and treats
 * the bearer as a raw key: in OAuth mode the bearer is an access token to verify,
 * and the x-api-key header is not an accepted credential, so the two paths do not
 * share this reader.
 */
function bearerFromAuthorization(request: Request): string | undefined {
  const authorization = request.headers.get("authorization");
  if (!authorization) return undefined;
  const bearer = /^Bearer\s+(.+)$/i.exec(authorization.trim());
  return bearer?.[1]?.trim() || undefined;
}

/**
 * The 401 challenge for a token that failed verification.
 *
 * `resource_metadata` points at this deployment's own metadata path, derived from
 * the request origin rather than a Host header (the runner sets the origin to the
 * server it serves, so this is not a header-injection seam). The failure reason
 * is surfaced in error_description, sanitized so no quote or newline can break out
 * of the header value.
 */
function unauthorized(requestUrl: URL, error: unknown): Response {
  const metadataUrl = `${requestUrl.origin}${OAUTH_PROTECTED_RESOURCE_PATH}`;
  const detail = error instanceof Error ? error.message : "The access token could not be verified.";
  const safeDetail = detail.replace(/[\r\n"\\]/g, " ").trim();
  const challenge =
    `Bearer error="invalid_token", error_description="${safeDetail}", ` +
    `resource_metadata="${metadataUrl}"`;
  return new Response(JSON.stringify({ error: "invalid_token", error_description: safeDetail }), {
    status: 401,
    headers: { "content-type": "application/json", "WWW-Authenticate": challenge },
  });
}

/**
 * The JSON-RPC methods a sign-in-required deployment answers without a token.
 *
 * Only the handshake. None of these reaches the cogDepot API, and `initialize`
 * is what the deploy check reads the running version from. Listing the tools is
 * not here on purpose: an anonymous caller learns nothing it could use, and the
 * tool list is the first thing a connector asks for, so challenging it is what
 * starts the connector's sign-in.
 */
const OPEN_HANDSHAKE_METHODS: ReadonlySet<string> = new Set([
  "initialize",
  "notifications/initialized",
  "ping",
]);

/**
 * True when a request is a single JSON-RPC handshake message.
 *
 * Anything else is not: a GET, a batch, a body that does not parse, or one
 * declared larger than the server accepts (refused unread, so an anonymous
 * caller cannot make this read a large body).
 */
async function isOpenHandshake(request: Request): Promise<boolean> {
  if (request.method !== "POST") return false;
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > REMOTE_MAX_BODY_BYTES) return false;
  try {
    const message: unknown = JSON.parse(await request.clone().text());
    if (typeof message !== "object" || message === null || Array.isArray(message)) return false;
    const method = (message as Record<string, unknown>)["method"];
    return typeof method === "string" && OPEN_HANDSHAKE_METHODS.has(method);
  } catch {
    return false;
  }
}

/**
 * The 401 for a request with no token where sign-in is required.
 *
 * RFC 6750 section 3.1: a request that carried no credential gets a challenge
 * with no error code, and RFC 9728's `resource_metadata` tells the client where
 * to start signing in, the same document a bad token's challenge points at.
 */
function signInRequired(requestUrl: URL): Response {
  const metadataUrl = `${requestUrl.origin}${OAUTH_PROTECTED_RESOURCE_PATH}`;
  return new Response(
    JSON.stringify({ error: "sign_in_required", error_description: REMOTE_SIGN_IN_REQUIRED }),
    {
      status: 401,
      headers: {
        "content-type": "application/json",
        "WWW-Authenticate": `Bearer resource_metadata="${metadataUrl}"`,
      },
    },
  );
}

function jsonResponse(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" },
  });
}

/**
 * How a token request is authenticated to the upstream authorization server.
 *
 * - `caller`: the request goes as the caller sent it, its own Authorization
 *   header included (client_secret_basic), or its form body (client_secret_post).
 *   An unmapped client id, and a body that is not a form.
 * - `none`: an allowlisted app mapped to the public client, which authenticates
 *   with nothing. The caller's Authorization header is dropped.
 * - `relay`: an allowlisted app mapped to its own confidential client, which the
 *   relay authenticates with the secret only it holds (`authorization`). The
 *   caller's Authorization header is dropped.
 */
type TokenForward =
  | { readonly body: string; readonly auth: "caller" }
  | { readonly body: string; readonly auth: "none" }
  | { readonly body: string; readonly auth: "relay"; readonly authorization: string };

/**
 * Forwards a token-endpoint request to the upstream authorization server and
 * returns its response verbatim. The client's own authentication rides along as
 * it sent it - the Authorization header for client_secret_basic, the form body
 * for client_secret_post - so the tokens Cognito mints are returned unchanged. An
 * unreachable upstream answers 502; every other status is passed through, since a
 * 400 invalid_grant from Cognito is a real answer the client must see. A form
 * body from an allowlisted app is mapped to that app's Cognito client first (see
 * relayedTokenForm), and then the caller's Authorization header is not
 * forwarded: the public client authenticates with method none, and a confidential
 * one with the relay's own credential, sent with no redirect followed so the
 * secret cannot go anywhere the token endpoint points it, and a redirect answered
 * as an upstream failure.
 */
async function proxyToken(
  tokenEndpoint: string,
  request: Request,
  mapForm: (form: string) => Promise<TokenForward | Response>,
): Promise<Response> {
  const contentType = request.headers.get("content-type") ?? "application/x-www-form-urlencoded";
  // Our own User-Agent, deliberately: the inbound client's headers are not
  // copied here (only content-type and the client's own Authorization are), so
  // nothing of the caller's identity leaks upstream and Cognito sees the proxy.
  const headers: Record<string, string> = {
    "content-type": contentType,
    "user-agent": REMOTE_USER_AGENT,
  };
  const authorization = request.headers.get("authorization");

  // Strip the RFC 8707 `resource` indicator Cognito rejects (see the authorize
  // leg for why), but only from a form body - a non-form body is forwarded as-is.
  const rawBody = await request.text();
  const isForm = contentType.includes("application/x-www-form-urlencoded");
  const forward: TokenForward | Response = isForm
    ? await mapForm(rawBody)
    : { body: rawBody, auth: "caller" };
  if (forward instanceof Response) return forward;
  if (forward.auth === "relay") headers["authorization"] = forward.authorization;
  else if (forward.auth === "caller" && authorization) headers["authorization"] = authorization;
  let upstream: Response;
  try {
    upstream = await fetch(
      tokenEndpoint,
      forward.auth === "relay"
        ? { method: "POST", headers, body: forward.body, redirect: "manual" }
        : { method: "POST", headers, body: forward.body },
    );
  } catch {
    return jsonResponse({ error: "server_error", error_description: "token endpoint is unreachable" }, 502);
  }
  // Only an authenticated request has a secret worth protecting here, and the
  // token endpoint has no reason to redirect it: whatever it says, it is not an
  // answer to relay on, and its location is never followed or passed on.
  if (forward.auth === "relay" && (upstream.status < 200 || (upstream.status >= 300 && upstream.status < 400))) {
    await upstream.body?.cancel();
    process.stderr.write(`mcp: token endpoint answered ${upstream.status} to an authenticated request; not followed\n`);
    return jsonResponse({ error: "server_error", error_description: OAUTH_TOKEN_ENDPOINT_REDIRECTED }, 502);
  }
  const body = await upstream.text();
  if (upstream.status >= 400) {
    // The single most useful line when the flow reaches the token exchange and
    // Cognito refuses it: its OAuth error body (never a secret - a 4xx carries no
    // token) plus the NAMES of the form fields the client sent (values redacted,
    // so neither the code nor the client_secret is ever written). This pinpoints a
    // missing redirect_uri, an unsupported `resource` param, a PKCE mismatch, etc.
    // client-auth says `relay` where the relay's own credential was used (which
    // is never written, nor is the header it travels in), and otherwise whether
    // the caller sent an Authorization header (`header`) or not (`body`). For an
    // app mapped to the public client that header was dropped, and Cognito saw
    // no client authentication either way.
    const fieldNames = tokenFieldNames(rawBody, contentType);
    const clientAuth = forward.auth === "relay" ? "relay" : authorization ? "header" : "body";
    process.stderr.write(
      `mcp: token exchange refused ${upstream.status}: ${body.replace(/[\r\n]+/g, " ").slice(0, 300)} ` +
        `[client-auth=${clientAuth}] [fields=${fieldNames}]\n`,
    );
  }
  return new Response(body, {
    status: upstream.status,
    headers: { "content-type": upstream.headers.get("content-type") ?? "application/json" },
  });
}

/**
 * The names (never the values) of the form fields in a token-endpoint request,
 * for the refusal diagnostic. Values are omitted deliberately: the body carries
 * the authorization code and, under client_secret_post, the client secret.
 */
function tokenFieldNames(body: string, contentType: string): string {
  if (!contentType.includes("application/x-www-form-urlencoded")) return "(non-form body)";
  const names = [...new URLSearchParams(body).keys()];
  return names.length > 0 ? names.join(",") : "(none)";
}

/** What the relay legs share, built once per gate. */
interface RelayContext {
  readonly config: OAuthConfig;
  /** This server's own callback, as registered in Cognito. */
  readonly callbackUrl: string;
  /** ChatGPT's Cognito client secret as loaded now, or undefined (read per request). */
  readonly chatgptSecret: () => string | undefined;
  /** State nonces this container has accepted (per container; see oauth-relay.ts). */
  readonly usedStateNonces: NonceCache;
  readonly verifyAssertion: (assertion: string, client: AssertingClient) => Promise<void>;
}

/**
 * The authorize query to forward, with an allowlisted app's client id swapped
 * for the id of its own Cognito client (see cognitoClientFor), or the refusal to
 * answer instead.
 *
 * Applies only in relay mode (a public client id and a state key) and when
 * `client_id` names an allowlisted app exactly; anything else returns the query
 * unchanged, byte for byte, except a query naming a Cognito client id the relay
 * maps to (the public one, or ChatGPT's own) itself, which is refused 400
 * `invalid_request` in place. An app whose own Cognito client has no id is
 * refused 400 `unauthorized_client`, and one whose client secret is not loaded
 * 503 `temporarily_unavailable`, both before anything else is looked at and
 * never by falling back to another app's client. The app's `redirect_uri`
 * must appear once and be one its pinned document lists. Otherwise the answer
 * is a 400 `invalid_request` in
 * place: RFC 6749 4.1.2.1 forbids redirecting to a redirect URI that did not
 * check out. The request must be a code flow with one S256 PKCE challenge and
 * at most one scope, or it is a 400 `invalid_request` too. Every RFC 8707
 * `resource` it names must be on this server's origin, or it is a 400
 * `invalid_target` in place (see resourcesNameThisServer).
 *
 * Cognito is sent this server's callback as `redirect_uri`, and a signed state
 * carrying the app's own redirect and state (see signRelayState), so the
 * callback can return the app's answer with `iss`. And `prompt=login`, replacing
 * any `prompt` the app sent, so Cognito's managed login asks the user to sign in
 * even over an existing session. Only the scope and PKCE challenge come from the
 * app's query; every other parameter it sent is dropped. All of this governs the
 * query built here; relayCallback checks the signed state it gets back, not which
 * request reached Cognito. With the query comes the cookie that binds the state
 * to the browser it is sent through (see browserBindingCookie), which
 * relayCallback requires before it reads the state.
 */
function relayedAuthorizeQuery(
  rawQuery: string,
  relay: RelayContext,
  stateKey: string | undefined,
  nowSeconds: number,
): { query: string; setCookie?: string } | Response {
  const unchanged = { query: withoutResourceParam(rawQuery) };
  const { publicClientId, chatgptClientId } = relay.config;
  if (!publicClientId || stateKey === undefined) return unchanged;
  const params = new URLSearchParams(rawQuery);
  // A Cognito client of the relay's own, named by a caller: only the relay sends
  // these, and straight to Cognito, so passing one through would only hand
  // Cognito a query without the fixed list below. Refused in place, like the
  // other refusals.
  const named = params.getAll("client_id");
  if (named.includes(publicClientId) || (chatgptClientId !== undefined && named.includes(chatgptClientId))) {
    return jsonResponse({ error: "invalid_request", error_description: OAUTH_PUBLIC_CLIENT_REFUSED }, 400);
  }
  const client = allowlistedClient(params.get("client_id"));
  if (!client) return unchanged;
  const cognito = cognitoClientFor(client, { publicClientId, chatgptClientId }, relay.chatgptSecret());
  if (cognito.status !== "ready") return unusableCognitoClient(cognito);
  if (!resourcesNameThisServer(params, relay.config)) {
    return jsonResponse({ error: "invalid_target", error_description: OAUTH_RESOURCE_REFUSED }, 400);
  }
  const redirectUri = pinnedRedirect(params, client);
  if (redirectUri === undefined) {
    return jsonResponse({ error: "invalid_request", error_description: OAUTH_REDIRECT_URI_REFUSED }, 400);
  }

  const appStates = params.getAll("state");
  const appState = appStates[0];
  if (appStates.length > 1 || (appState !== undefined && appState.length > APP_STATE_MAX_LENGTH)) {
    return jsonResponse({ error: "invalid_request", error_description: OAUTH_APP_STATE_REFUSED }, 400);
  }
  // The rest of what Cognito is sent: one each, a code flow, PKCE with S256 (the
  // public client has no secret, so the verifier is the only proof of the code;
  // ChatGPT's confidential client has one, and PKCE binds the code besides).
  const single = (name: string): string | undefined => {
    const values = params.getAll(name);
    return values.length === 1 ? values[0] : undefined;
  };
  const scopes = params.getAll("scope");
  const codeChallenge = single("code_challenge");
  if (
    single("response_type") !== "code" ||
    scopes.length > 1 ||
    codeChallenge === undefined ||
    single("code_challenge_method") !== "S256"
  ) {
    return jsonResponse({ error: "invalid_request", error_description: OAUTH_AUTHORIZE_SHAPE_REFUSED }, 400);
  }

  // Built from a fixed list, not from the app's query: a parameter such as
  // identity_provider or idp_identifier would send the browser straight to an
  // identity provider and skip Cognito's own page, which prompt=login keeps.
  const signedState = signRelayState(
    { clientId: client.clientId, redirectUri, ...(appState !== undefined ? { appState } : {}) },
    stateKey,
    nowSeconds,
  );
  const forwarded = new URLSearchParams({
    response_type: "code",
    client_id: cognito.clientId,
    redirect_uri: relay.callbackUrl,
    ...(scopes[0] !== undefined ? { scope: scopes[0] } : {}),
    state: signedState,
    code_challenge: codeChallenge,
    code_challenge_method: "S256",
    prompt: "login",
  });
  // The state is bound to this browser: the callback answers only a browser
  // carrying this cookie, so a state obtained here cannot be completed by
  // sending someone else's browser through Cognito with it.
  return { query: forwarded.toString(), setCookie: browserBindingCookie(signedState, stateKey) };
}

/**
 * True when every `resource` (RFC 8707) the request names is on this server's
 * own origin, or it names none. An app asks for a token for the MCP server it is
 * connecting to; a `resource` elsewhere means another server pointed it here to
 * obtain a cogDepot token it would then be handed, so that is refused.
 */
function resourcesNameThisServer(params: URLSearchParams, config: OAuthConfig): boolean {
  const own = new URL(config.resource).origin;
  return params.getAll("resource").every((resource) => {
    // No backslash and no userinfo: parsers disagree on both, so a value that
    // only this parser reads as this server is refused rather than trusted.
    if (resource.includes("\\")) return false;
    try {
      const parsed = new URL(resource);
      return parsed.origin === own && parsed.username === "" && parsed.password === "";
    } catch {
      return false;
    }
  });
}

/**
 * Answers Cognito's redirect to this server's callback (relay mode).
 *
 * The browser binding is checked first: the request must carry the cookie
 * /oauth/authorize set for this state (see browserBindingMatches), so a state
 * arriving in a browser it was not handed to is refused without being spent.
 * Then the signed state (signature, age, a nonce this container has not seen;
 * see verifyRelayState), and the redirect it carries is checked again against
 * the app's pinned list, so even a leaked key cannot send the browser anywhere
 * else. Only then is the browser sent to the app's redirect URI with Cognito's
 * `code`, or its `error` and `error_description`, the app's own `state`, and
 * `iss` equal to the advertised issuer, on success and on error alike, and the
 * binding cookie is cleared. Anything that does not check out is a plain-text
 * 400 that names no address, redirects nowhere and leaves the cookie to expire.
 */
function relayCallback(
  url: URL,
  cookieHeader: string | null,
  relay: RelayContext,
  stateKey: string | undefined,
  nowSeconds: number,
): Response {
  if (stateKey === undefined) return callbackRefused("relay mode is off");
  const states = url.searchParams.getAll("state");
  if (states.length !== 1) return callbackRefused("malformed");
  const stateToken = states[0] ?? "";
  // Checked before the state, so a state arriving in the wrong browser is not
  // also spent there.
  if (!browserBindingMatches(cookieHeader, stateToken, stateKey)) return callbackRefused("browser");
  const verdict = verifyRelayState(stateToken, stateKey, nowSeconds, relay.usedStateNonces);
  if (typeof verdict === "string") return callbackRefused(verdict);
  const client = allowlistedClient(verdict.clientId);
  if (!client || !client.redirectUris.includes(verdict.redirectUri)) return callbackRefused("not allowlisted");

  const target = new URL(verdict.redirectUri);
  const codes = url.searchParams.getAll("code");
  const errors = url.searchParams.getAll("error");
  if (codes.length === 1 && errors.length === 0) {
    target.searchParams.set("code", codes[0] ?? "");
  } else {
    // An error from Cognito is passed on; anything else (no code, two codes, a
    // code beside an error) is answered as a server error rather than guessed at.
    const descriptions = url.searchParams.getAll("error_description");
    const passOn = errors.length === 1 && codes.length === 0;
    target.searchParams.set("error", passOn ? (errors[0] ?? "server_error") : "server_error");
    if (passOn && descriptions.length === 1) target.searchParams.set("error_description", descriptions[0] ?? "");
  }
  if (verdict.appState !== undefined) target.searchParams.set("state", verdict.appState);
  target.searchParams.set("iss", relay.config.resource);
  return new Response(null, {
    status: 302,
    headers: { location: target.toString(), "cache-control": "no-store", "set-cookie": CLEAR_BROWSER_BINDING_COOKIE },
  });
}

/** The callback's refusal: plain text, uncached, and never a redirect. */
function callbackRefused(reason: string): Response {
  return new Response(`${OAUTH_CALLBACK_REFUSED} (${reason})\n`, {
    status: 400,
    headers: { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" },
  });
}

/**
 * The token form to forward, with an allowlisted app's client id swapped for the
 * id of its own Cognito client (see cognitoClientFor), or the refusal to answer
 * instead.
 *
 * Same scope as relayedAuthorizeQuery: unchanged outside relay mode, and unless
 * the request names an allowlisted app, by `client_id` or, for a client
 * assertion with no `client_id`, by the assertion's `iss`. Every grant is
 * mapped, so a refresh keeps working after the first hour. A client id that
 * names a Cognito client directly, ChatGPT's own included, is no allowlisted app
 * and goes through as sent, with no secret attached: Cognito refuses it for want
 * of one.
 *
 * - An app whose own Cognito client has no id is answered 400
 *   `unauthorized_client`, and one whose client secret is not loaded 503
 *   `temporarily_unavailable`: before its assertion is looked at, so a refusal
 *   spends no `jti`, and never by falling back to another app's client.
 * - An app that authenticates with private_key_jwt must send exactly one JWT
 *   client assertion, checked in full on every grant (see
 *   createClientAssertionVerifier), or the answer is 401 `invalid_client`.
 * - An authorization-code exchange must carry one pinned `redirect_uri`, or it is
 *   answered 400 `invalid_grant`. It is then rewritten to this server's
 *   callback, the redirect Cognito issued the code to.
 * - Every RFC 8707 `resource`, on every grant, must be on this server's origin,
 *   or the answer is 400 `invalid_target` (see resourcesNameThisServer). It is
 *   then dropped, as Cognito rejects it.
 * - The assertion is not forwarded. Claude's public client authenticates with
 *   nothing. ChatGPT's confidential client authenticates with the relay's own
 *   credential, built only here, after every check above has passed; anything the
 *   caller sent to authenticate (an Authorization header, a `client_secret`
 *   field) is dropped. The code and `code_verifier` go through untouched, so
 *   Cognito checks PKCE as before.
 */
async function relayedTokenForm(
  form: string,
  relay: RelayContext,
  stateKey: string | undefined,
): Promise<TokenForward | Response> {
  const unchanged: TokenForward = { body: withoutResourceParam(form), auth: "caller" };
  const { publicClientId, chatgptClientId } = relay.config;
  if (!publicClientId || stateKey === undefined) return unchanged;
  const params = new URLSearchParams(form);
  const named = params.getAll("client_id");
  const assertions = params.getAll("client_assertion");
  const assertionTypes = params.getAll("client_assertion_type");
  const claimed =
    named.length > 0
      ? named[0]
      : assertions.length === 1 && assertionTypes[0] === JWT_BEARER_ASSERTION_TYPE
        ? assertionIssuer(assertions[0] ?? "")
        : undefined;
  const client = allowlistedClient(claimed);
  if (!client) return unchanged;
  // A repeated parameter is a malformed request (RFC 6749 3.1), not a failed
  // client authentication, so it is not answered as one.
  if (named.length > 1) {
    return jsonResponse({ error: "invalid_request", error_description: OAUTH_CLIENT_ID_REPEATED }, 400);
  }
  // Before the assertion, which spends a `jti` once it verifies: an app that
  // cannot be served right now keeps its assertion for the retry.
  const cognito = cognitoClientFor(client, { publicClientId, chatgptClientId }, relay.chatgptSecret());
  if (cognito.status !== "ready") return unusableCognitoClient(cognito);

  if (client.tokenEndpointAuthMethod === "private_key_jwt") {
    const assertion = assertions[0];
    if (
      assertion === undefined ||
      assertions.length !== 1 ||
      assertionTypes.length !== 1 ||
      assertionTypes[0] !== JWT_BEARER_ASSERTION_TYPE
    ) {
      return invalidClient("a single JWT client assertion is required");
    }
    try {
      await relay.verifyAssertion(assertion, client);
    } catch (error) {
      return invalidClient(error instanceof ClientAssertionError ? error.message : "client assertion check failed");
    }
  }

  if (params.get("grant_type") === "authorization_code") {
    if (pinnedRedirect(params, client) === undefined) {
      return jsonResponse({ error: "invalid_grant", error_description: OAUTH_REDIRECT_URI_REFUSED }, 400);
    }
    params.set("redirect_uri", relay.callbackUrl);
  }
  if (!resourcesNameThisServer(params, relay.config)) {
    return jsonResponse({ error: "invalid_target", error_description: OAUTH_RESOURCE_REFUSED }, 400);
  }
  params.delete("resource");
  params.delete("client_assertion");
  params.delete("client_assertion_type");
  params.set("client_id", cognito.clientId);
  if (cognito.secret === undefined) return { body: params.toString(), auth: "none" };
  // The confidential client: the relay, not the caller, authenticates it.
  params.delete("client_secret");
  return {
    body: params.toString(),
    auth: "relay",
    authorization: basicClientCredential(cognito.clientId, cognito.secret),
  };
}

/**
 * The answer for an allowlisted app whose own Cognito client cannot be used (see
 * cognitoClientFor), in place, before a redirect and before anything reaches
 * Cognito. Logs which, never a value.
 */
function unusableCognitoClient(client: Exclude<CognitoClient, { status: "ready" }>): Response {
  if (client.status === "not_configured") {
    process.stderr.write("mcp: sign-in refused: the app's own Cognito client id is not configured\n");
    return jsonResponse({ error: "unauthorized_client", error_description: OAUTH_APP_CLIENT_NOT_CONFIGURED }, 400);
  }
  process.stderr.write("mcp: sign-in refused: the app's Cognito client secret is not loaded\n");
  return jsonResponse({ error: "temporarily_unavailable", error_description: OAUTH_APP_CLIENT_UNAVAILABLE }, 503);
}

/**
 * The 401 for a client assertion that did not check out. The detail goes to the
 * log, not the caller, who gets one fixed description.
 */
function invalidClient(detail: string): Response {
  process.stderr.write(`mcp: client assertion refused: ${detail.replace(/[\r\n]+/g, " ")}\n`);
  return jsonResponse({ error: "invalid_client", error_description: OAUTH_CLIENT_ASSERTION_REFUSED }, 401);
}

/**
 * The request's `redirect_uri` when it appears exactly once and the client's
 * document lists it, compared as an exact string; otherwise undefined.
 */
function pinnedRedirect(params: URLSearchParams, client: AllowlistedClient): string | undefined {
  const redirects = params.getAll("redirect_uri");
  const redirect = redirects[0];
  return redirects.length === 1 && redirect !== undefined && client.redirectUris.includes(redirect)
    ? redirect
    : undefined;
}

/**
 * A query string or form body with the RFC 8707 `resource` parameter removed.
 *
 * Cognito does not implement RFC 8707 resource indicators; presented with one it
 * fails the request rather than ignoring it, so the proxy drops `resource` on both
 * OAuth legs before forwarding. The input may carry a leading `?` (URLSearchParams
 * tolerates it); the output never does. Every other parameter, and their order as
 * URLSearchParams preserves it, is left untouched.
 */
function withoutResourceParam(search: string): string {
  const params = new URLSearchParams(search);
  if (!params.has("resource")) return search.replace(/^\?/, "");
  params.delete("resource");
  return params.toString();
}

/**
 * Splits the scope environment variable into individual scopes.
 *
 * Space or comma separated, both tolerated because operators reach for either;
 * blank yields none, which resolveOAuthConfig accepts (scopes are advertised, not
 * required - cogDepot is the authority on which scope each action needs).
 */
function parseScopeList(raw: string | undefined): string[] {
  if (!raw) return [];
  return raw
    .split(/[\s,]+/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}
