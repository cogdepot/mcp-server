/**
 * The pieces of the OAuth relay's own callback (relay mode): the state key, the
 * signed `state` that carries an allowlisted app's redirect through Cognito and
 * back, and the check of a client assertion signed by an allowlisted app.
 *
 * Why the relay owns the callback: an app that signs in by its published
 * identity may require `iss` in every authorization response (RFC 9207), and
 * Cognito's own redirect carries none. So in relay mode Cognito returns to this
 * server's `/oauth/callback`, which checks the state and then redirects to the
 * app with Cognito's `code` (or `error`), the app's own `state`, and `iss`.
 *
 * Each allowlisted app signs in as a Cognito client of its own (see
 * cognitoClientFor): Claude as the shared public one, ChatGPT as a confidential
 * one whose secret the relay holds and presents after checking the app's own
 * assertion. Cognito binds a refresh token to the client it was issued to, so a
 * token issued for one app cannot be redeemed as the other.
 *
 * Nothing is stored: the app's redirect and state ride inside the signed state.
 * The only memory is two per-container caches, of state nonces and assertion
 * `jti`s already used. They stop a replay that reaches the same container; a
 * replay that reaches another container within the ten-minute window is not
 * caught there. Cognito's code is single-use regardless.
 */

import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

import {
  createRemoteJWKSet,
  customFetch,
  decodeJwt,
  jwtVerify,
  type JWTPayload,
  type JWTVerifyGetKey,
} from "jose";

import { CLIENT_ASSERTION_ALGORITHMS, type AllowlistedClient } from "./oauth.js";
import { REMOTE_USER_AGENT } from "./strings.js";

/** How long a signed state stays valid, in seconds. */
export const STATE_LIFETIME_SECONDS = 600;

/** How far ahead of this server's clock a timestamp may be, in seconds. */
const CLOCK_SKEW_SECONDS = 30;

/** The longest client assertion lifetime accepted, in seconds. */
export const ASSERTION_MAX_LIFETIME_SECONDS = 300;

/** The longest `state` an app may send; it rides inside ours through Cognito. */
export const APP_STATE_MAX_LENGTH = 1024;

/** The fewest characters a state key may have. Shorter is treated as no key. */
export const STATE_KEY_MIN_LENGTH = 32;

/** The value the Terraform-owned parameter holds until someone writes the key. */
const STATE_KEY_PLACEHOLDER = "PLACEHOLDER_SET_MANUALLY";

/** The largest JWKS response read, in bytes. */
export const JWKS_MAX_BYTES = 64 * 1024;

/** The `client_assertion_type` of a JWT client assertion (RFC 7523). */
export const JWT_BEARER_ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

const STATE_VERSION = 1;

let stateKey: string | undefined;

/**
 * The state key, trimmed, or undefined when it cannot be one: unset, blank, the
 * Terraform placeholder, or shorter than STATE_KEY_MIN_LENGTH. Undefined keeps
 * relay mode off, and the published-identity allowlist with it.
 */
export function normalizeStateKey(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value || value === STATE_KEY_PLACEHOLDER || value.length < STATE_KEY_MIN_LENGTH) return undefined;
  return value;
}

/** Sets the state key for this process. Never logged. */
export function setOAuthStateKey(raw: string | undefined): void {
  stateKey = normalizeStateKey(raw);
}

/** The state key, or undefined when relay mode is off. */
export function oauthStateKey(): string | undefined {
  return stateKey;
}

export function resetOAuthStateKeyForTesting(): void {
  stateKey = undefined;
}

let chatgptClientSecret: string | undefined;

/**
 * ChatGPT's Cognito client secret, trimmed, or undefined when it cannot be one:
 * unset, blank, or the Terraform placeholder. Undefined leaves ChatGPT's client
 * unusable (see cognitoClientFor), which refuses ChatGPT and touches no one else.
 */
export function normalizeChatGptClientSecret(raw: string | undefined): string | undefined {
  const value = raw?.trim();
  if (!value || value === STATE_KEY_PLACEHOLDER) return undefined;
  return value;
}

/** Sets ChatGPT's client secret for this process. Never logged. */
export function setOAuthChatGptClientSecret(raw: string | undefined): void {
  chatgptClientSecret = normalizeChatGptClientSecret(raw);
}

/** ChatGPT's client secret, or undefined when it is not loaded. */
export function oauthChatGptClientSecret(): string | undefined {
  return chatgptClientSecret;
}

export function resetOAuthChatGptClientSecretForTesting(): void {
  chatgptClientSecret = undefined;
}

/**
 * The Cognito client an allowlisted app is signed in as, or why it cannot be.
 *
 * - `ready` with no secret: the app's client is the public one. Claude.
 * - `ready` with a secret: the app's client is a confidential one of its own,
 *   and the relay authenticates to Cognito with the secret. ChatGPT.
 * - `not_configured`: the app's own client has no id. The app is refused
 *   (`unauthorized_client`); it is never mapped to the public client instead,
 *   which would put both apps' tokens on one client again.
 * - `secret_unavailable`: the id is set but the secret is not loaded (its SSM
 *   read failed, or has not happened yet). Refused as temporary, so an app does
 *   not throw away a good refresh token over a read that may succeed shortly.
 */
export type CognitoClient =
  | { readonly status: "ready"; readonly clientId: string; readonly secret?: string }
  | { readonly status: "not_configured" }
  | { readonly status: "secret_unavailable" };

/**
 * Resolves an allowlisted app to its Cognito client. The only place that decides
 * which client an app is signed in as, and the only place the secret is read
 * into a result, so the two legs cannot disagree.
 */
export function cognitoClientFor(
  app: AllowlistedClient,
  clients: { readonly publicClientId: string; readonly chatgptClientId: string | undefined },
  secret: string | undefined,
): CognitoClient {
  if (app.cognitoClient === "public") return { status: "ready", clientId: clients.publicClientId };
  if (!clients.chatgptClientId) return { status: "not_configured" };
  if (secret === undefined) return { status: "secret_unavailable" };
  return { status: "ready", clientId: clients.chatgptClientId, secret };
}

/**
 * The `Authorization: Basic` value Cognito's client_secret_basic expects for a
 * confidential client: base64 of `id:secret`. Built here, after the app's own
 * assertion has verified, and never from anything the caller sent.
 */
export function basicClientCredential(clientId: string, secret: string): string {
  return `Basic ${Buffer.from(`${clientId}:${secret}`, "utf8").toString("base64")}`;
}

/** What the signed state carries. Short keys: it travels in two URLs. */
export interface RelayState {
  /** The allowlisted app's client id. */
  readonly clientId: string;
  /** The app's own redirect URI, one its pinned document lists. */
  readonly redirectUri: string;
  /** The app's own `state`, returned to it unchanged; absent if it sent none. */
  readonly appState?: string;
  /** Seconds since the epoch at signing. */
  readonly issuedAt: number;
  /** Random, so two states are never alike and a used one can be recognised. */
  readonly nonce: string;
}

/**
 * Signs a relay state: base64url(JSON) "." base64url(HMAC-SHA256 over the
 * first part). JSON rather than joined fields, so nothing in the app's own state
 * can pass for a separator.
 */
export function signRelayState(
  state: Omit<RelayState, "issuedAt" | "nonce">,
  key: string,
  nowSeconds: number,
): string {
  const payload = Buffer.from(
    JSON.stringify({
      v: STATE_VERSION,
      c: state.clientId,
      r: state.redirectUri,
      ...(state.appState !== undefined ? { s: state.appState } : {}),
      t: nowSeconds,
      n: randomBytes(16).toString("base64url"),
    }),
  ).toString("base64url");
  return `${payload}.${hmac(payload, key)}`;
}

/** Why a signed state was refused. Never echoed back with any of its content. */
export type StateRefusal = "malformed" | "signature" | "expired" | "replayed";

/**
 * Checks a signed state and returns what it carries, or why it was refused.
 *
 * The signature is checked over the exact bytes received, before anything is
 * parsed, and compared in constant time. Then the age: issued no more than
 * STATE_LIFETIME_SECONDS ago and not in the future beyond a small skew. Last the
 * nonce, refused if this container has already accepted it.
 */
export function verifyRelayState(
  token: string,
  key: string,
  nowSeconds: number,
  usedNonces: NonceCache,
): RelayState | StateRefusal {
  const parts = token.split(".");
  if (parts.length !== 2) return "malformed";
  const [payload = "", signature = ""] = parts;
  const expected = Buffer.from(hmac(payload, key));
  const received = Buffer.from(signature);
  if (expected.length !== received.length || !timingSafeEqual(expected, received)) return "signature";

  let decoded: unknown;
  try {
    decoded = JSON.parse(Buffer.from(payload, "base64url").toString("utf8"));
  } catch {
    return "malformed";
  }
  const state = relayStateFrom(decoded);
  if (!state) return "malformed";
  if (state.issuedAt > nowSeconds + CLOCK_SKEW_SECONDS) return "expired";
  if (nowSeconds - state.issuedAt > STATE_LIFETIME_SECONDS) return "expired";
  if (!usedNonces.claim(state.nonce, state.issuedAt + STATE_LIFETIME_SECONDS, nowSeconds)) return "replayed";
  return state;
}

/** Reads a decoded payload's fields, or undefined when any is the wrong shape. */
function relayStateFrom(decoded: unknown): RelayState | undefined {
  if (typeof decoded !== "object" || decoded === null || Array.isArray(decoded)) return undefined;
  const { v, c, r, s, t, n } = decoded as Record<string, unknown>;
  if (v !== STATE_VERSION || typeof c !== "string" || typeof r !== "string") return undefined;
  if (typeof t !== "number" || !Number.isFinite(t) || typeof n !== "string") return undefined;
  if (s !== undefined && typeof s !== "string") return undefined;
  return { clientId: c, redirectUri: r, ...(s !== undefined ? { appState: s } : {}), issuedAt: t, nonce: n };
}

/**
 * The cookie that ties a signed state to the browser that asked for it. Set by
 * `/oauth/authorize` in the browser it redirects, checked by `/oauth/callback`.
 * `__Host-` so no other host (a subdomain included) can set it, and SameSite=Lax
 * so it rides the top-level redirect back from Cognito.
 */
export const RELAY_BROWSER_COOKIE = "__Host-cogdepot-oauth-relay";

/**
 * The browser-binding value for a signed state: an HMAC of it under the state
 * key, with its own label so it can never pass for a state's signature.
 */
export function browserBinding(stateToken: string, key: string): string {
  return hmac(`browser.${stateToken}`, key);
}

/** The Set-Cookie value that binds `stateToken` to this browser for the state's lifetime. */
export function browserBindingCookie(stateToken: string, key: string): string {
  return `${RELAY_BROWSER_COOKIE}=${browserBinding(stateToken, key)}; Max-Age=${STATE_LIFETIME_SECONDS}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}

/** The Set-Cookie value that removes the binding once it has been used. */
export const CLEAR_BROWSER_BINDING_COOKIE = `${RELAY_BROWSER_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`;

/**
 * True when the request's Cookie header carries the binding for `stateToken`,
 * compared in constant time. A state that came back to a browser that did not
 * start it (one an attacker obtained and sent a victim through Cognito with)
 * has no such cookie.
 */
export function browserBindingMatches(cookieHeader: string | null, stateToken: string, key: string): boolean {
  if (!cookieHeader) return false;
  const prefix = `${RELAY_BROWSER_COOKIE}=`;
  const presented = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .find((part) => part.startsWith(prefix))
    ?.slice(prefix.length);
  if (presented === undefined) return false;
  const expected = Buffer.from(browserBinding(stateToken, key));
  const received = Buffer.from(presented);
  return expected.length === received.length && timingSafeEqual(expected, received);
}

function hmac(payload: string, key: string): string {
  return createHmac("sha256", key).update(payload).digest("base64url");
}

/**
 * Values this container has already accepted, each until its expiry. Bounded:
 * past `maxEntries` the oldest are dropped, so the memory cannot grow without
 * limit. Only values that already passed a signature check are recorded.
 */
export class NonceCache {
  readonly #expiries = new Map<string, number>();

  constructor(private readonly maxEntries = 10_000) {}

  /** Records `value` until `expiresAt`; false when it is already recorded. */
  claim(value: string, expiresAt: number, nowSeconds: number): boolean {
    for (const [seen, expiry] of this.#expiries) {
      if (expiry < nowSeconds) this.#expiries.delete(seen);
    }
    if (this.#expiries.has(value)) return false;
    this.#expiries.set(value, expiresAt);
    while (this.#expiries.size > this.maxEntries) {
      const oldest = this.#expiries.keys().next().value;
      if (oldest === undefined) break;
      this.#expiries.delete(oldest);
    }
    return true;
  }
}

/** Thrown when a client assertion does not check out. Its message is safe to return. */
export class ClientAssertionError extends Error {
  override readonly name = "ClientAssertionError";
}

/** An allowlisted app that authenticates with a signed client assertion. */
export type AssertingClient = Extract<AllowlistedClient, { tokenEndpointAuthMethod: "private_key_jwt" }>;

/**
 * Builds the check of an allowlisted app's client assertion (RFC 7523, as
 * private_key_jwt uses it).
 *
 * Accepted only when: signed RS256 or ES256 by a key from the app's pinned
 * JWKS; `iss` and `sub` equal to its client id; `aud` naming this server's
 * token endpoint exactly and nothing else (a string, or an array of that one
 * value); `exp` not past and no more than five minutes ahead; `iat` and `nbf`,
 * where present, not in the future; and a `jti` this container has not accepted
 * before. The time checks allow CLOCK_SKEW_SECONDS for clock skew, so `exp` may
 * be up to that far past. The jti cache is per container, as NonceCache says.
 */
export function createClientAssertionVerifier(options: {
  readonly tokenEndpoint: string;
  readonly keysFor: (client: AssertingClient) => JWTVerifyGetKey;
  readonly nowSeconds?: () => number;
}): (assertion: string, client: AssertingClient) => Promise<void> {
  const usedJtis = new NonceCache();
  const nowSeconds = options.nowSeconds ?? (() => Math.floor(Date.now() / 1000));

  return async (assertion, client) => {
    const now = nowSeconds();
    let payload: JWTPayload;
    try {
      ({ payload } = await jwtVerify(assertion, options.keysFor(client), {
        algorithms: [...CLIENT_ASSERTION_ALGORITHMS],
        issuer: client.clientId,
        subject: client.clientId,
        audience: options.tokenEndpoint,
        requiredClaims: ["exp", "jti"],
        clockTolerance: CLOCK_SKEW_SECONDS,
        currentDate: new Date(now * 1000),
      }));
    } catch (cause) {
      throw new ClientAssertionError(
        `client assertion did not verify: ${cause instanceof Error ? cause.message : String(cause)}`,
      );
    }
    const { aud, exp, iat, jti } = payload;
    // jose accepts an `aud` array that merely contains the token endpoint; an
    // assertion addressed to other audiences as well is refused here.
    if (Array.isArray(aud) && aud.length !== 1) {
      throw new ClientAssertionError("client assertion names more than one audience");
    }
    if (typeof exp !== "number" || exp - now > ASSERTION_MAX_LIFETIME_SECONDS) {
      throw new ClientAssertionError("client assertion expires more than five minutes ahead");
    }
    if (typeof iat === "number" && iat > now + CLOCK_SKEW_SECONDS) {
      throw new ClientAssertionError("client assertion was issued in the future");
    }
    if (typeof jti !== "string" || jti.length === 0) {
      throw new ClientAssertionError("client assertion has no jti");
    }
    if (!usedJtis.claim(`${client.clientId} ${jti}`, exp + CLOCK_SKEW_SECONDS, now)) {
      throw new ClientAssertionError("client assertion was already used");
    }
  };
}

/**
 * The client an unverified assertion claims to come from (its `iss`), for a
 * token request that names no `client_id`. Only picks which pinned JWKS to
 * verify against; nothing is trusted until the full check passes.
 */
export function assertionIssuer(assertion: string): string | undefined {
  try {
    const iss = decodeJwt(assertion).iss;
    return typeof iss === "string" ? iss : undefined;
  } catch {
    return undefined;
  }
}

/**
 * The key resolver for an app's pinned JWKS: fetched from that one address,
 * cached ten minutes, refetched on an unknown key at most every 30 seconds,
 * with no redirect followed, a three-second timeout, our User-Agent, and a body
 * read no further than JWKS_MAX_BYTES. One per app per container.
 */
export function pinnedJwks(): (client: AssertingClient) => JWTVerifyGetKey {
  const sets = new Map<string, JWTVerifyGetKey>();
  return (client) => {
    let set = sets.get(client.jwksUri);
    if (!set) {
      set = createRemoteJWKSet(new URL(client.jwksUri), {
        timeoutDuration: 3000,
        cooldownDuration: 30_000,
        cacheMaxAge: 600_000,
        headers: { "user-agent": REMOTE_USER_AGENT },
        [customFetch]: cappedJwksFetch,
      });
      sets.set(client.jwksUri, set);
    }
    return set;
  };
}

/**
 * Fetches a JWKS with no redirect followed and the body capped at
 * JWKS_MAX_BYTES. Anything but a 200 is handed back for jose to refuse.
 */
export async function cappedJwksFetch(url: string, init: RequestInit): Promise<Response> {
  const response = await fetch(url, { ...init, redirect: "manual" });
  if (response.status !== 200) {
    await response.body?.cancel();
    return new Response(null, { status: response.status });
  }
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (declared > JWKS_MAX_BYTES) {
    await response.body?.cancel();
    throw new ClientAssertionError("JWKS response is larger than allowed");
  }
  const chunks: Uint8Array[] = [];
  let total = 0;
  const reader = response.body?.getReader();
  while (reader) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > JWKS_MAX_BYTES) {
      await reader.cancel();
      throw new ClientAssertionError("JWKS response is larger than allowed");
    }
    chunks.push(value);
  }
  return new Response(Buffer.concat(chunks), {
    status: 200,
    headers: { "content-type": "application/json" },
  });
}
