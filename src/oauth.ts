/**
 * Phase 2 groundwork: the Cognito side of remote auth.
 *
 * Two standalone, tested components - a protected-resource-metadata document and
 * a Cognito access-token verifier. They are deliberately NOT wired into the live
 * request path yet, for the same reason Phase 1 was honest about what it is not:
 * verifying a user's OAuth token only becomes useful once the cogDepot API
 * accepts that token (Phase 3, API-side). Until then a verified token has no key
 * to call the API with, so wiring a live OAuth mode would build a path that
 * authenticates and then cannot act. These pieces light up when Phase 3 lands.
 *
 * What the live probe pinned down, and why this module looks the way it does:
 *
 * - The authorization server is the Cognito user pool. Its access tokens are
 *   RS256 and carry `iss`, `client_id`, `token_use` and `scope` - but NO `aud`
 *   claim, and Cognito ignores the RFC 8707 `resource` parameter. So the binding
 *   is validated on `iss` + `client_id` + `token_use`, not on audience. A
 *   verifier that asserted `aud` would reject every real Cognito token.
 * - JWT and JWKS verification goes through `jose` rather than hand-rolled RS256.
 *   Auth code is where the worst bugs live; the standard library is the safer
 *   choice than a bespoke signature check.
 */

import { createRemoteJWKSet, jwtVerify, type JWTPayload, type JWTVerifyGetKey } from "jose";
import { OAuthError, OAuthErrorCode, type AuthInfo } from "@modelcontextprotocol/server";

import { OAUTH_AUTHORIZE_PATH, OAUTH_TOKEN_PATH } from "./strings.js";

/**
 * Resolved, validated OAuth configuration. Absent (undefined) means OAuth is not
 * configured and the remote server stays on the Phase 1 static-header model.
 */
export interface OAuthConfig {
  /** The Cognito user pool issuer, e.g. https://cognito-idp.us-east-1.amazonaws.com/us-east-1_XXXX */
  readonly issuer: string;
  /** The app-client id a token's `client_id` claim must equal. */
  readonly clientId: string;
  /** The MCP server's resource identifier, published in the metadata document. */
  readonly resource: string;
  /** The resource-server scopes advertised as available, e.g. `cogdepot/read`. */
  readonly scopes: readonly string[];
  /**
   * When true, a request with no token is refused with a sign-in challenge
   * instead of being served the keyless tools; only the handshake answers
   * without one. For a deployment that must not be usable by anonymous callers,
   * such as a gated staging server. False keeps the zero-configuration promise.
   */
  readonly requireSignIn: boolean;
  /**
   * The public (no secret, PKCE) app-client id that Claude's published client id
   * is mapped to on the authorize and token legs. Absent means the allowlist is
   * off; so does a state key's absence (see ALLOWLISTED_CLIENTS): no metadata
   * flag is advertised and an allowlisted URL is forwarded as any other client
   * id. The verifier depends on this id alone, not on the state key: set, it
   * accepts tokens issued to it as well as to `clientId`.
   */
  readonly publicClientId?: string;
  /**
   * ChatGPT's own confidential app client (it has a secret, which the relay
   * holds): the Cognito client an allowlisted ChatGPT sign-in is mapped to, so a
   * token issued for one app cannot be refreshed as the other. Absent means
   * ChatGPT cannot sign in through the relay (it is refused, never mapped to the
   * public client). The verifier accepts a token issued to it when set, with or
   * without relay mode.
   */
  readonly chatgptClientId?: string;
}

/**
 * An app that signs in by its published client ID metadata document instead of
 * a client id registered with Cognito. Its fields are pinned here from the
 * document, never fetched: no URL a caller names is ever requested.
 */
export type AllowlistedClient =
  | {
      /** The metadata document's URL, which is also the client id the app sends. */
      readonly clientId: string;
      /** The document's `redirect_uris`; any other redirect is refused. */
      readonly redirectUris: readonly string[];
      /** The document's `token_endpoint_auth_method`: no client authentication. */
      readonly tokenEndpointAuthMethod: "none";
      /** The Cognito client the relay signs this app in as: the shared public one. */
      readonly cognitoClient: "public";
    }
  | {
      readonly clientId: string;
      readonly redirectUris: readonly string[];
      /** A JWT client assertion signed with a key from `jwksUri`. */
      readonly tokenEndpointAuthMethod: "private_key_jwt";
      /**
       * The document's own `jwks_uri`, pinned. The one address the relay fetches
       * for this app, with no redirects followed.
       */
      readonly jwksUri: string;
      /**
       * The Cognito client the relay signs this app in as: its own confidential
       * one, which the relay authenticates with a secret after checking the app's
       * assertion. Only an app that proves itself with an assertion can map here,
       * so no unauthenticated app can reach the secret.
       */
      readonly cognitoClient: "chatgpt";
    };

/** The signing algorithms a client assertion may use. */
export const CLIENT_ASSERTION_ALGORITHMS: readonly string[] = ["RS256", "ES256"];

/**
 * The apps allowed to sign in by their published identity.
 *
 * Claude: https://claude.ai/oauth/mcp-oauth-client-metadata, read 2026-12-13.
 * It answered `client_id` equal to that URL, `redirect_uris`
 * ["https://claude.ai/api/mcp/auth_callback"], `token_endpoint_auth_method`
 * "none", and the authorization_code and refresh_token grants. Claude takes
 * this path only when the authorization-server metadata advertises
 * `client_id_metadata_document_supported` and "none" among the token endpoint
 * auth methods (see authorizationServerMetadata).
 *
 * ChatGPT: https://chatgpt.com/oauth/client.json, read 2026-12-13. It answered
 * `client_id` equal to that URL, `redirect_uris`
 * ["https://chatgpt.com/connector_platform_oauth_redirect"],
 * `token_endpoint_auth_method` "private_key_jwt" signed RS256, and `jwks_uri`
 * "https://chatgpt.com/oauth/jwks.json". ChatGPT uses this stable identity only
 * when the server also advertises `authorization_response_iss_parameter_supported`
 * and returns `iss` in every authorization response.
 *
 * The allowlist is on only in relay mode (a public client id and a state key):
 * every allowlisted sign-in then returns through the relay's own callback, which
 * adds `iss`, and the Cognito clients the apps are mapped to accept no other
 * callback. So Cognito never sends a code straight to an app, and an app that
 * checks `iss` against the server it started with (ChatGPT documents that it
 * does; Claude's documentation does not say) cannot be steered into redeeming
 * one at another server's token endpoint (an authorization-server mix-up).
 * Without relay mode no client id is mapped at all.
 *
 * Each app is mapped to its own Cognito client (`cognitoClient`): Claude to the
 * public one, ChatGPT to a confidential one of its own. Cognito binds a refresh
 * token to the client it was issued to, so one app's token cannot be redeemed as
 * the other's, here or at Cognito. ChatGPT's client is never swapped for the
 * public one: with its own client unconfigured, ChatGPT is refused.
 *
 * If a document changes, its entry is updated by hand after reading it again.
 */
export const ALLOWLISTED_CLIENTS: readonly AllowlistedClient[] = [
  {
    clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata",
    redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
    tokenEndpointAuthMethod: "none",
    cognitoClient: "public",
  },
  {
    clientId: "https://chatgpt.com/oauth/client.json",
    redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
    tokenEndpointAuthMethod: "private_key_jwt",
    jwksUri: "https://chatgpt.com/oauth/jwks.json",
    cognitoClient: "chatgpt",
  },
];

/**
 * The allowlisted app a client id names, compared as an exact string, or
 * undefined when it names none of them. Only consulted in relay mode.
 */
export function allowlistedClient(clientId: string | null | undefined): AllowlistedClient | undefined {
  return ALLOWLISTED_CLIENTS.find((entry) => entry.clientId === clientId);
}

/** Thrown when OAuth config is partially or invalidly set - a misconfiguration worth stopping for. */
export class InvalidOAuthConfigError extends Error {
  override readonly name = "InvalidOAuthConfigError";
}

/**
 * Validates OAuth configuration from raw values.
 *
 * Returns undefined when nothing is set - OAuth is opt-in, and its absence keeps
 * the static-header path. Throws when it is set-but-wrong, mirroring how
 * config.ts treats a bad base URL: a half-configured authorization server is a
 * mistake to fail on, not to paper over, because the failure mode is silently
 * accepting tokens nobody validated.
 */
export function resolveOAuthConfig(values: {
  issuer?: string | undefined;
  clientId?: string | undefined;
  resource?: string | undefined;
  scopes?: readonly string[] | undefined;
  requireSignIn?: boolean | undefined;
  publicClientId?: string | undefined;
  chatgptClientId?: string | undefined;
}): OAuthConfig | undefined {
  const issuer = values.issuer?.trim();
  const clientId = values.clientId?.trim();
  const resource = values.resource?.trim();
  const requireSignIn = values.requireSignIn ?? false;
  const publicClientId = values.publicClientId?.trim() || undefined;
  const chatgptClientId = values.chatgptClientId?.trim() || undefined;

  if (!issuer && !clientId && !resource) {
    // Requiring sign-in with nothing to sign in to would leave the server open
    // while its configuration claims it is closed. Refuse rather than ignore.
    if (requireSignIn) {
      throw new InvalidOAuthConfigError(
        "Sign-in is required but OAuth is not configured. Set the issuer, client id and resource too, or drop the requirement.",
      );
    }
    // A public client with no OAuth around it would map client ids for a relay
    // that does not exist. Refuse it for the same reason.
    if (publicClientId) {
      throw new InvalidOAuthConfigError(
        "A public client id is set but OAuth is not configured. Set the issuer, client id and resource too, or drop it.",
      );
    }
    if (chatgptClientId) {
      throw new InvalidOAuthConfigError(
        "A ChatGPT client id is set but OAuth is not configured. Set the issuer, client id and resource too, or drop it.",
      );
    }
    return undefined;
  }

  if (!issuer || !clientId || !resource) {
    throw new InvalidOAuthConfigError(
      "OAuth is partially configured. Set all of the issuer, client id and resource, or none.",
    );
  }

  assertHttpsUrl(issuer, "issuer");
  assertHttpsUrl(resource, "resource");

  // ChatGPT's own client is what keeps its tokens apart from the others'. Sharing
  // an id with either of the other two would put them back on one client, so a
  // token issued for one app could be redeemed as the other's: refused rather
  // than run that way.
  if (chatgptClientId && (chatgptClientId === clientId || chatgptClientId === publicClientId)) {
    throw new InvalidOAuthConfigError(
      "The ChatGPT client id must differ from the client id and the public client id: a client of its own is what keeps its tokens apart.",
    );
  }

  return {
    issuer,
    clientId,
    resource,
    scopes: values.scopes ?? [],
    requireSignIn,
    // Only present when set, so a deployment without one resolves to exactly the
    // configuration it had before the allowlist existed.
    ...(publicClientId ? { publicClientId } : {}),
    ...(chatgptClientId ? { chatgptClientId } : {}),
  };
}

/**
 * Parses COGDEPOT_OAUTH_REQUIRE_SIGN_IN. Unset or blank is false; only `true`
 * and `false` are accepted. Anything else is refused, because a typo that read
 * as false would leave a deployment open that was meant to be closed.
 */
export function parseRequireSignIn(raw: string | undefined): boolean {
  const value = raw?.trim().toLowerCase();
  if (!value || value === "false") return false;
  if (value === "true") return true;
  throw new InvalidOAuthConfigError(
    `COGDEPOT_OAUTH_REQUIRE_SIGN_IN must be "true" or "false", got "${raw ?? ""}".`,
  );
}

/**
 * The RFC 9728 protected-resource-metadata document.
 *
 * This is what a `401` points a client at so it can discover the authorization
 * server. `authorization_servers` names THIS server's own resource URL rather
 * than the Cognito issuer directly, because the client next fetches that URL's
 * authorization-server metadata, and Cognito's own discovery omits the
 * `code_challenge_methods_supported` a spec-strict client checks before starting
 * PKCE. This server serves a corrected copy of that document (see
 * authorizationServerMetadata) at its own /.well-known path; Cognito still mints
 * and signs the tokens, only the discovery document is proxied.
 */
export function protectedResourceMetadata(config: OAuthConfig): Record<string, unknown> {
  return {
    resource: config.resource,
    authorization_servers: [config.resource],
    scopes_supported: [...config.scopes],
    bearer_methods_supported: ["header"],
  };
}

/**
 * The RFC 8414 authorization-server-metadata document this server serves on
 * Cognito's behalf.
 *
 * It is Cognito's own discovery document (`upstream`, fetched from the pool's
 * OpenID configuration) with the corrections a self-consistent, spec-strict
 * document needs:
 *
 *  - `issuer`, `authorization_endpoint` and `token_endpoint` are all re-homed to
 *    THIS server, so a client that expects the endpoints to share the issuer's
 *    origin is satisfied. The two endpoints resolve to `/oauth/authorize` and
 *    `/oauth/token` here, which proxy on to Cognito - so Cognito still runs the
 *    login and mints the tokens, but the client only ever talks to one origin;
 *  - `code_challenge_methods_supported` is added as `["S256"]` - the reason this
 *    proxy exists at all, since Cognito supports S256 PKCE but omits the field a
 *    client checks before starting;
 *  - `grant_types_supported` is stated explicitly rather than left to the client's
 *    default, and `scopes_supported` is set to the resource server's trading scopes
 *    rather than Cognito's default openid/email/phone/profile;
 *  - only in relay mode (`relay`, which takes a public client id too), where the
 *    published-identity allowlist is on: `client_id_metadata_document_supported`
 *    is true; "none" joins `token_endpoint_auth_methods_supported`; and
 *    `authorization_response_iss_parameter_supported` is true, since the relay
 *    returns `iss` in every allowlisted app's authorization response (a client
 *    id that is not allowlisted still gets Cognito's own redirect, with no
 *    `iss`). Outside relay mode the document is exactly what it was before the
 *    allowlist existed;
 *  - `private_key_jwt` and its signing algorithms are advertised only when
 *    ChatGPT's own client is usable too (`chatgptClientUsable`: its id is set and
 *    its secret is loaded), since that is the one app that signs in with it. The
 *    fields Claude reads do not depend on it.
 *
 * jwks_uri and the signing-algorithm fields pass through as Cognito's, because the
 * tokens are still Cognito's and carry Cognito's `iss` - which is what the verifier
 * and cogDepot check. The re-homed issuer is only the discovery identity the client
 * talks to; it is never reconciled against the token.
 */
export function authorizationServerMetadata(
  config: OAuthConfig,
  upstream: Record<string, unknown>,
  relay = false,
  chatgptClientUsable = false,
): Record<string, unknown> {
  const base = config.resource.replace(/\/+$/, "");
  return {
    ...upstream,
    issuer: config.resource,
    authorization_endpoint: `${base}${OAUTH_AUTHORIZE_PATH}`,
    token_endpoint: `${base}${OAUTH_TOKEN_PATH}`,
    scopes_supported: [...config.scopes],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    ...(config.publicClientId && relay
      ? {
          client_id_metadata_document_supported: true,
          token_endpoint_auth_methods_supported: withAuthMethods(
            upstream["token_endpoint_auth_methods_supported"],
            chatgptClientUsable ? ["none", "private_key_jwt"] : ["none"],
          ),
          ...(chatgptClientUsable
            ? { token_endpoint_auth_signing_alg_values_supported: [...CLIENT_ASSERTION_ALGORITHMS] }
            : {}),
          authorization_response_iss_parameter_supported: true,
        }
      : {}),
  };
}

/**
 * The upstream token-endpoint auth methods with `added` appended, each once. A
 * missing list means RFC 8414's default, client_secret_basic, which is kept.
 */
function withAuthMethods(upstreamMethods: unknown, added: readonly string[]): string[] {
  const methods = Array.isArray(upstreamMethods)
    ? upstreamMethods.filter((method): method is string => typeof method === "string")
    : ["client_secret_basic"];
  return [...methods, ...added.filter((method) => !methods.includes(method))];
}

/**
 * A token verifier for the SDK's bearer-auth middleware.
 *
 * `verifyAccessToken` returns an `AuthInfo` on success and throws an `OAuthError`
 * with `InvalidToken` on any failure - unknown key, bad signature, wrong issuer,
 * wrong client, wrong token_use, or expiry - which the middleware maps to a 401
 * challenge. `expiresAt` is always set from the token's `exp`, because the
 * middleware rejects an AuthInfo whose expiry is unset.
 */
export function createCognitoVerifier(
  config: OAuthConfig,
  // The key resolver is injectable so tests can supply a local JWKS built from a
  // generated key pair - the whole verifier is then exercised offline, no live
  // Cognito. Production omits it and gets the remote JWKS, which caches keys and
  // refetches on an unknown kid, so it is built once per verifier not per request.
  getKey: JWTVerifyGetKey = createRemoteJWKSet(new URL(`${config.issuer}/.well-known/jwks.json`)),
): { verifyAccessToken(token: string): Promise<AuthInfo> } {
  // An unset id is dropped, so a token with no client_id never matches it.
  const acceptedClientIds = [
    config.clientId,
    ...(config.publicClientId ? [config.publicClientId] : []),
    ...(config.chatgptClientId ? [config.chatgptClientId] : []),
  ];
  return {
    async verifyAccessToken(token: string): Promise<AuthInfo> {
      let payload: JWTPayload;
      try {
        ({ payload } = await jwtVerify(token, getKey, {
          issuer: config.issuer,
          algorithms: ["RS256"],
        }));
      } catch (cause) {
        throw invalidToken(`token signature or issuer did not verify: ${describe(cause)}`);
      }

      // Cognito-specific claims, checked explicitly. token_use guards against an
      // ID token being presented where an access token is required; client_id is
      // the binding that stands in for the absent `aud`. Any configured client
      // binds: the confidential one, the public one Claude is mapped to, or the
      // one of ChatGPT's own.
      if (payload["token_use"] !== "access") {
        throw invalidToken("not an access token (token_use is not 'access')");
      }
      const tokenClientId = payload["client_id"];
      if (typeof tokenClientId !== "string" || !acceptedClientIds.includes(tokenClientId)) {
        throw invalidToken("token was issued for a different client");
      }
      if (typeof payload.exp !== "number") {
        throw invalidToken("token has no expiry");
      }

      return {
        token,
        clientId: tokenClientId,
        scopes: parseScopes(payload["scope"]),
        expiresAt: payload.exp,
        extra: {
          ...(typeof payload.sub === "string" ? { sub: payload.sub } : {}),
          ...(typeof payload["username"] === "string" ? { username: payload["username"] } : {}),
        },
      };
    },
  };
}

/** Cognito's `scope` is a space-delimited string; absent means no scopes. */
function parseScopes(scope: unknown): string[] {
  if (typeof scope !== "string") return [];
  return scope.split(/\s+/).filter((s) => s.length > 0);
}

function assertHttpsUrl(value: string, label: string): void {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    throw new InvalidOAuthConfigError(`OAuth ${label} is not a valid URL: ${value}`);
  }
  if (parsed.protocol !== "https:") {
    throw new InvalidOAuthConfigError(`OAuth ${label} must be https, got ${parsed.protocol}//`);
  }
}

function invalidToken(detail: string): OAuthError {
  return new OAuthError(OAuthErrorCode.InvalidToken, detail);
}

function describe(cause: unknown): string {
  return cause instanceof Error ? cause.message : String(cause);
}
