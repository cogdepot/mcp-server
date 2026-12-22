/**
 * The AWS Lambda entrypoint for the remote MCP server.
 *
 * Adapts an API Gateway v2 (HTTP API) proxy event to the web-standard
 * `fetch(Request)` handler that createRemoteHandler returns, and adapts the
 * Response back. The handler is built once per container (module scope) so a warm
 * invocation reuses it - and, with OAuth configured, reuses its cached JWKS
 * rather than refetching per request.
 *
 * Buffered, not streamed: API Gateway returns one response, and the handler runs
 * in JSON response mode (see remote.ts) to match. The public URL the client used
 * reaches the handler through the Host header, so the OAuth protected-resource
 * metadata URL and the `resource` check resolve against the real domain rather
 * than the Lambda's internal name.
 */

import { Buffer } from "node:buffer";

import { chatGptSecretLoader } from "./oauth-chatgpt-secret-ssm.js";
import { stateKeyLoader } from "./oauth-state-key-ssm.js";
import { createRemoteHandler } from "./remote.js";
import { stageKeyLoader } from "./stage-key-ssm.js";

// Built once per container. A misconfigured deploy - a bad base URL, a half-set
// OAuth config - throws here and fails the cold start, rather than serving a
// broken server; the same fail-fast the base-URL and OAuth checks already make.
const remoteHandler = createRemoteHandler();

// The stage key of a gated non-production deployment, read from the SSM
// parameter this variable names. Unset in production, where it does nothing.
// Read before the first request is served rather than at module load, because
// the bundle is CommonJS and has no top-level await; a failed read fails that
// request and is retried on the next.
const ensureStageKey = stageKeyLoader(process.env["COGDEPOT_STAGE_KEY_PARAM"]);

// The OAuth relay's state key, read from the SSM parameter this variable names.
// Unset, or unreadable, leaves relay mode off rather than failing the request:
// see oauth-state-key-ssm.ts.
const ensureOAuthStateKey = stateKeyLoader(process.env["COGDEPOT_OAUTH_STATE_KEY_PARAM"]);

// ChatGPT's Cognito client secret, read from the SSM parameter this variable
// names. Unset, or unreadable, leaves ChatGPT's client unusable (ChatGPT is
// refused as temporarily unavailable) rather than failing the request: see
// oauth-chatgpt-secret-ssm.ts. Independent of the state key's read.
const ensureOAuthChatGptSecret = chatGptSecretLoader(process.env["COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET_PARAM"]);

/** The subset of the API Gateway v2 (HTTP API) proxy event this adapter reads. */
export interface ApiGatewayV2Event {
  readonly rawPath?: string;
  readonly rawQueryString?: string;
  readonly headers?: Record<string, string | undefined>;
  readonly cookies?: string[];
  readonly body?: string;
  readonly isBase64Encoded?: boolean;
  readonly requestContext: {
    readonly http: { readonly method: string };
    readonly domainName?: string;
  };
}

/** The API Gateway v2 proxy result shape. */
export interface ApiGatewayV2Result {
  statusCode: number;
  headers: Record<string, string>;
  /** Each Set-Cookie value on its own: the payload 2.0 format carries them here. */
  cookies?: string[];
  body: string;
  isBase64Encoded: boolean;
}

export async function handler(event: ApiGatewayV2Event): Promise<ApiGatewayV2Result> {
  await ensureStageKey();
  // Neither loader throws, so neither read can make the other fail, and they run
  // side by side: a cold start pays one SSM round trip for the two, not one each.
  await Promise.all([ensureOAuthStateKey(), ensureOAuthChatGptSecret()]);
  const request = toRequest(event);
  const response = await remoteHandler.fetch(request);
  const result = await toResult(response);
  // Access log: one compact line per request so a failing OAuth flow can be
  // traced by path and status in CloudWatch. Auth failures answer 401/502 rather
  // than throwing, so without this they leave no trace.
  const path = event.rawPath ?? "/";
  const authed = event.headers?.["authorization"] ? " bearer" : "";
  // stderr, not stdout: stdout is reserved as the stdio transport's protocol
  // channel (a shipped-wide rule), and CloudWatch captures both streams anyway.
  process.stderr.write(`mcp ${event.requestContext.http.method} ${path}${authed} -> ${result.statusCode}\n`);
  return result;
}

/**
 * Adapts the API Gateway v2 event to a Request. Payload format 2.0 delivers the
 * request's cookies in `cookies`, not in `headers`, so they are joined back into
 * the Cookie header (the OAuth relay's callback reads its browser binding there).
 */
export function toRequest(event: ApiGatewayV2Event): Request {
  const method = event.requestContext.http.method;
  // The Host header is the public domain the client actually addressed; the OAuth
  // gate derives the metadata URL from it, so it must be the real host, not the
  // Lambda's. domainName is the API Gateway fallback if Host is somehow absent.
  const host = event.headers?.["host"] ?? event.requestContext.domainName ?? "localhost";
  const path = event.rawPath ?? "/";
  const query = event.rawQueryString ? `?${event.rawQueryString}` : "";

  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers.set(name, value);
  }
  if (event.cookies && event.cookies.length > 0) {
    headers.set("cookie", event.cookies.join("; "));
  }

  const init: RequestInit = { method, headers };
  // A GET/HEAD Request must carry no body, and Request throws if one is passed;
  // assign body only when there is one, so exactOptionalPropertyTypes is honoured.
  // MCP request bodies are JSON text, so a base64-encoded body decodes to a utf-8
  // string rather than being carried as bytes.
  if (method !== "GET" && method !== "HEAD" && event.body !== undefined) {
    init.body = event.isBase64Encoded
      ? Buffer.from(event.body, "base64").toString("utf8")
      : event.body;
  }

  return new Request(`https://${host}${path}${query}`, init);
}

/**
 * Adapts a Response to the API Gateway v2 result. Set-Cookie travels in
 * `cookies`, one value per entry, as payload format 2.0 expects (the OAuth
 * relay's browser binding uses it); a Set-Cookie folded into `headers` would be
 * one comma-joined value, which a browser cannot split.
 */
export async function toResult(response: Response): Promise<ApiGatewayV2Result> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, key) => {
    if (key !== "set-cookie") headers[key] = value;
  });
  const cookies = response.headers.getSetCookie();
  return {
    statusCode: response.status,
    headers,
    ...(cookies.length > 0 ? { cookies } : {}),
    // The handler answers with buffered JSON (or a small problem/metadata
    // document), so text is the whole body and base64 is unnecessary.
    body: await response.text(),
    isBase64Encoded: false,
  };
}
