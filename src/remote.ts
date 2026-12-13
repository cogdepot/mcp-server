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

import type { Credential } from "./client.js";
import { resolveApiBaseUrl, setApiBaseUrl } from "./config.js";
import { buildServer } from "./core.js";
import { setStageKey } from "./stage-key.js";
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
  OAUTH_AUTHORIZE_PATH,
  OAUTH_PROTECTED_RESOURCE_PATH,
  OAUTH_REDIRECT_URI_REFUSED,
  OAUTH_TOKEN_PATH,
  REMOTE_API_KEY_HEADER,
  REMOTE_BATCH_REFUSED,
  REMOTE_LISTEN_REFUSED,
  REMOTE_MAX_BODY_BYTES,
  REMOTE_SIGN_IN_REQUIRED,
  REMOTE_USER_AGENT,
  ROBOTS_TXT_BODY,
  ROBOTS_TXT_CONTENT_TYPE,
  ROBOTS_TXT_PATH,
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

  const oauth = resolveOAuthConfig({
    issuer: process.env["COGDEPOT_OAUTH_ISSUER"],
    clientId: process.env["COGDEPOT_OAUTH_CLIENT_ID"],
    resource: process.env["COGDEPOT_OAUTH_RESOURCE"],
    scopes: parseScopeList(process.env["COGDEPOT_OAUTH_SCOPES"]),
    requireSignIn: parseRequireSignIn(process.env["COGDEPOT_OAUTH_REQUIRE_SIGN_IN"]),
    publicClientId: process.env["COGDEPOT_OAUTH_PUBLIC_CLIENT_ID"],
  });

  if (!oauth) {
    // OAuth not configured: the Phase 1 static-header transport, unchanged.
    return serveRobotsTxt(
      refuseListen(
        refuseBatches(
          createMcpHandler((ctx) => buildServerForRequest(ctx.requestInfo), HANDLER_OPTIONS),
        ),
      ),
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
  return serveRobotsTxt(
    gateWithOAuth(refuseListen(refuseBatches(inner)), oauth, createCognitoVerifier(oauth)),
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
 * Exported so the gate is testable with a stub verifier and a fake inner handler,
 * offline - createRemoteHandler supplies the real Cognito verifier.
 */
export function gateWithOAuth(
  inner: McpHttpHandler,
  config: OAuthConfig,
  verifier: AccessTokenVerifier,
): McpHttpHandler {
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
        return jsonResponse(authorizationServerMetadata(config, upstream), 200);
      }

      // Authorize: 302 the browser on to Cognito's hosted UI, forwarding the query
      // (client_id, redirect_uri, scope, PKCE challenge, ...) - but with the RFC
      // 8707 `resource` indicator stripped. The MCP client sends `resource` to
      // audience-bind the token, but Cognito does not implement RFC 8707; it reads
      // `resource` as one of its own resource-server identifiers and rejects our
      // URL with "custom scopes requested for resource-binding must be assigned to
      // the resource being requested". Dropping it lets the scopes bind by their
      // `cogdepot/` prefix as Cognito expects. The audience binding `resource`
      // would carry is enforced instead by the verifier's client_id pin and by
      // cogDepot's own scope check. Where a public client id is configured, an
      // allowlisted app's published client id is swapped for it (see
      // relayedAuthorizeQuery); every other client id goes through as sent.
      if (request.method === "GET" && url.pathname === OAUTH_AUTHORIZE_PATH) {
        // An allowlisted app's client id is checked and mapped before anything is
        // fetched, so a refused redirect costs no upstream call.
        const forwarded = relayedAuthorizeQuery(withoutResourceParam(url.search), config);
        if (forwarded instanceof Response) return forwarded;
        const upstream = await upstreamDiscovery();
        const authorizeEndpoint = upstream && upstreamEndpoint(upstream, "authorization_endpoint");
        if (!authorizeEndpoint) return upstreamUnreachable();
        return new Response(null, {
          status: 302,
          headers: { location: forwarded ? `${authorizeEndpoint}?${forwarded}` : authorizeEndpoint },
        });
      }

      // Token: forward the code exchange (and refreshes) to Cognito's token
      // endpoint and return its response verbatim. Client authentication rides
      // along as the client sent it - the Authorization header for
      // client_secret_basic, the form body for client_secret_post - and the tokens
      // Cognito mints are returned unchanged. The `resource` indicator is stripped
      // from the body for the same reason it is stripped at authorize: Cognito
      // rejects it, and the binding it stands for is enforced elsewhere. An
      // allowlisted app's client id is mapped here too (see relayedTokenForm).
      if (request.method === "POST" && url.pathname === OAUTH_TOKEN_PATH) {
        const upstream = await upstreamDiscovery();
        const tokenEndpoint = upstream && upstreamEndpoint(upstream, "token_endpoint");
        if (!tokenEndpoint) return upstreamUnreachable();
        return proxyToken(tokenEndpoint, request, config);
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
 * Forwards a token-endpoint request to the upstream authorization server and
 * returns its response verbatim. The client's own authentication rides along as
 * it sent it - the Authorization header for client_secret_basic, the form body
 * for client_secret_post - so the tokens Cognito mints are returned unchanged. An
 * unreachable upstream answers 502; every other status is passed through, since a
 * 400 invalid_grant from Cognito is a real answer the client must see. A form
 * body from an allowlisted app is mapped to the public client first (see
 * relayedTokenForm), and then no Authorization header is forwarded: that client
 * authenticates with method none.
 */
async function proxyToken(
  tokenEndpoint: string,
  request: Request,
  config: OAuthConfig,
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
  const relayed = isForm
    ? relayedTokenForm(withoutResourceParam(rawBody), config)
    : { body: rawBody, mapped: false };
  if (relayed instanceof Response) return relayed;
  const requestBody = relayed.body;
  if (authorization && !relayed.mapped) headers["authorization"] = authorization;
  let upstream: Response;
  try {
    upstream = await fetch(tokenEndpoint, { method: "POST", headers, body: requestBody });
  } catch {
    return jsonResponse({ error: "server_error", error_description: "token endpoint is unreachable" }, 502);
  }
  const body = await upstream.text();
  if (upstream.status >= 400) {
    // The single most useful line when the flow reaches the token exchange and
    // Cognito refuses it: its OAuth error body (never a secret - a 4xx carries no
    // token) plus the NAMES of the form fields the client sent (values redacted,
    // so neither the code nor the client_secret is ever written). This pinpoints a
    // missing redirect_uri, an unsupported `resource` param, a PKCE mismatch, etc.
    const fieldNames = tokenFieldNames(rawBody, contentType);
    process.stderr.write(
      `mcp: token exchange refused ${upstream.status}: ${body.replace(/[\r\n]+/g, " ").slice(0, 300)} ` +
        `[client-auth=${authorization ? "header" : "body"}] [fields=${fieldNames}]\n`,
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

/**
 * The authorize query to forward, with an allowlisted app's client id swapped
 * for the public client id, or the refusal to answer instead.
 *
 * Applies only where a public client id is configured and `client_id` names an
 * allowlisted app exactly; anything else returns the query unchanged, byte for
 * byte. The app's `redirect_uri` must appear once and be one its pinned document
 * lists. Otherwise the answer is a 400 `invalid_request` in place: RFC 6749
 * 4.1.2.1 forbids redirecting to a redirect URI that did not check out. PKCE,
 * state, scope and the rest go through untouched.
 */
function relayedAuthorizeQuery(query: string, config: OAuthConfig): string | Response {
  if (!config.publicClientId) return query;
  const params = new URLSearchParams(query);
  const client = allowlistedClient(params.get("client_id"));
  if (!client) return query;
  if (!hasPinnedRedirect(params, client)) {
    return jsonResponse({ error: "invalid_request", error_description: OAUTH_REDIRECT_URI_REFUSED }, 400);
  }
  params.set("client_id", config.publicClientId);
  return params.toString();
}

/**
 * The token form to forward, with an allowlisted app's client id swapped for the
 * public client id, or the refusal to answer instead.
 *
 * Same scope as relayedAuthorizeQuery: unchanged unless the public id is set and
 * `client_id` names an allowlisted app. Every grant is mapped, so a refresh keeps
 * working after the first hour; an authorization-code exchange must also carry
 * one pinned `redirect_uri`, or it is answered 400 `invalid_grant`, the error for
 * a redirect that does not match. The code and `code_verifier` go through
 * untouched, so Cognito checks PKCE as before.
 */
function relayedTokenForm(
  form: string,
  config: OAuthConfig,
): { body: string; mapped: boolean } | Response {
  const unchanged = { body: form, mapped: false };
  if (!config.publicClientId) return unchanged;
  const params = new URLSearchParams(form);
  const client = allowlistedClient(params.get("client_id"));
  if (!client) return unchanged;
  if (params.get("grant_type") === "authorization_code" && !hasPinnedRedirect(params, client)) {
    return jsonResponse({ error: "invalid_grant", error_description: OAUTH_REDIRECT_URI_REFUSED }, 400);
  }
  params.set("client_id", config.publicClientId);
  return { body: params.toString(), mapped: true };
}

/** True when `redirect_uri` appears exactly once and the client's document lists it. */
function hasPinnedRedirect(params: URLSearchParams, client: AllowlistedClient): boolean {
  const redirects = params.getAll("redirect_uri");
  return redirects.length === 1 && client.redirectUris.includes(redirects[0] ?? "");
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
