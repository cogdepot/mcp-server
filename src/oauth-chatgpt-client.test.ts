import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey } from "jose";
import type { AuthInfo, McpHttpHandler } from "@modelcontextprotocol/server";

import { resetApiBaseUrlForTesting } from "./config.js";
import type { OAuthConfig } from "./oauth.js";
import {
  RELAY_BROWSER_COOKIE,
  resetOAuthChatGptClientSecretForTesting,
  resetOAuthStateKeyForTesting,
} from "./oauth-relay.js";
import { createRemoteHandler, gateWithOAuth } from "./remote.js";
import {
  OAUTH_APP_CLIENT_NOT_CONFIGURED,
  OAUTH_APP_CLIENT_UNAVAILABLE,
  OAUTH_AUTHORIZATION_SERVER_PATH,
  OAUTH_CLIENT_ASSERTION_REFUSED,
  OAUTH_PUBLIC_CLIENT_REFUSED,
  OAUTH_TOKEN_ENDPOINT_REDIRECTED,
  REMOTE_USER_AGENT,
} from "./strings.js";

/**
 * ChatGPT signs in as a Cognito client of its own, a confidential one the relay
 * authenticates with a secret after it has checked ChatGPT's signed assertion.
 *
 * The point of the separation is that Cognito binds a refresh token to the client
 * it was issued to, so a token issued for one app cannot be redeemed as the
 * other's. These tests prove it against a stub Cognito that does the binding,
 * and checks the confidential client's Basic credential, the way Cognito does:
 * what the relay sends is judged by what the stub does with it, not only by what
 * a mock was handed. Everything runs offline.
 *
 * The secret here is a fixture, a plain phrase and not entropy.
 */

const BASE = "https://mcp.cogdepot.com";
const TOKEN_ENDPOINT = `${BASE}/oauth/token`;
const CALLBACK = `${BASE}/oauth/callback`;
const STATE_KEY = "s".repeat(64);
const NOW = 1_800_000_000;

const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
const CHATGPT = "https://chatgpt.com/oauth/client.json";
const CHATGPT_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
const JWT_ASSERTION = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";

const OWN_CLIENT_ID = "agent-client-id";
const PUBLIC_CLIENT_ID = "the-public-app-client";
const CHATGPT_CLIENT_ID = "the-chatgpt-app-client";
const CHATGPT_SECRET = "chatgpt-client-secret-fixture";
/** What the relay sends Cognito for ChatGPT, and the other thing that must never be logged. */
const CHATGPT_BASIC = `Basic ${Buffer.from(`${CHATGPT_CLIENT_ID}:${CHATGPT_SECRET}`).toString("base64")}`;

const COGNITO = {
  authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
  token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
  token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
};
const ISSUER = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test";

const WITHOUT_CHATGPT: OAuthConfig = {
  issuer: ISSUER,
  clientId: OWN_CLIENT_ID,
  resource: BASE,
  scopes: ["cogdepot/read"],
  requireSignIn: false,
  publicClientId: PUBLIC_CLIENT_ID,
};
const WITH_CHATGPT: OAuthConfig = { ...WITHOUT_CHATGPT, chatgptClientId: CHATGPT_CLIENT_ID };

/** One request the stub Cognito saw: what the relay actually put on the wire. */
interface UpstreamCall {
  readonly url: string;
  readonly method: string;
  readonly headers: Record<string, string>;
  readonly body: string;
  readonly init: RequestInit;
}

/**
 * A stub Cognito that binds each code and refresh token to the client it was
 * issued to, and requires the right Basic credential from the confidential
 * client. It accepts nothing else from that client: not a secret in the body,
 * not a bare client id.
 */
class StubCognito {
  readonly calls: UpstreamCall[] = [];
  /** Set to make the token endpoint answer something else, on every call while it is set. */
  tokenAnswer: (() => Response) | undefined;
  readonly #codes = new Map<string, string>();
  readonly #refreshTokens = new Map<string, string>();
  #issued = 0;

  readonly #secrets = new Map<string, string | undefined>([
    [OWN_CLIENT_ID, undefined],
    [PUBLIC_CLIENT_ID, undefined],
    [CHATGPT_CLIENT_ID, CHATGPT_SECRET],
  ]);

  get tokenCalls(): UpstreamCall[] {
    return this.calls.filter((call) => call.url === COGNITO.token_endpoint);
  }

  /** Cognito issuing a code, after the user signs in, to `clientId` (the one the authorize leg named). */
  issueCode(clientId: string): string {
    const code = `code-${++this.#issued}`;
    this.#codes.set(code, clientId);
    return code;
  }

  /** The refresh token Cognito issued to `clientId`, for tests that need one without a sign-in. */
  issueRefreshToken(clientId: string): string {
    const token = `refresh-${++this.#issued}`;
    this.#refreshTokens.set(token, clientId);
    return token;
  }

  readonly fetch = async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((value, name) => {
      headers[name] = value;
    });
    this.calls.push({ url, method: init?.method ?? "GET", headers, body: String(init?.body ?? ""), init: init ?? {} });
    if (url !== COGNITO.token_endpoint) return json(COGNITO, 200);
    return this.tokenAnswer?.() ?? this.#token(headers["authorization"], new URLSearchParams(String(init?.body ?? "")));
  };

  #token(authorization: string | undefined, form: URLSearchParams): Response {
    const basic = /^Basic (.+)$/.exec(authorization ?? "")?.[1];
    const credential = basic ? Buffer.from(basic, "base64").toString("utf8") : undefined;
    const separator = credential?.indexOf(":") ?? -1;
    const basicId = credential !== undefined && separator >= 0 ? credential.slice(0, separator) : undefined;
    const basicSecret = credential !== undefined && separator >= 0 ? credential.slice(separator + 1) : undefined;

    const clientId = form.get("client_id") ?? basicId;
    if (clientId === null || clientId === undefined || !this.#secrets.has(clientId)) {
      return json({ error: "invalid_client" }, 400);
    }
    const expected = this.#secrets.get(clientId);
    if (expected !== undefined && (basicId !== clientId || basicSecret !== expected)) {
      return json({ error: "invalid_client" }, 401);
    }

    if (form.get("grant_type") === "authorization_code") {
      const code = form.get("code") ?? "";
      if (this.#codes.get(code) !== clientId) return json({ error: "invalid_grant" }, 400);
      this.#codes.delete(code);
      if (form.get("redirect_uri") !== CALLBACK) return json({ error: "invalid_grant" }, 400);
      if (!form.get("code_verifier")) return json({ error: "invalid_grant" }, 400);
      const refresh = this.issueRefreshToken(clientId);
      return json({ access_token: `access-for-${clientId}-${++this.#issued}`, refresh_token: refresh }, 200);
    }
    if (form.get("grant_type") === "refresh_token") {
      if (this.#refreshTokens.get(form.get("refresh_token") ?? "") !== clientId) {
        return json({ error: "invalid_grant" }, 400);
      }
      return json({ access_token: `access-for-${clientId}-${++this.#issued}` }, 200);
    }
    return json({ error: "unsupported_grant_type" }, 400);
  }
}

function json(body: unknown, status: number): Response {
  return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
}

let appKey: CryptoKey;
let strangerKey: CryptoKey;
let appKeys: JWTVerifyGetKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  const stranger = await generateKeyPair("RS256", { extractable: true });
  appKey = pair.privateKey;
  strangerKey = stranger.privateKey;
  appKeys = createLocalJWKSet({ keys: [{ ...(await exportJWK(pair.publicKey)), kid: "app", alg: "RS256" }] });
});

let cognito: StubCognito;
let clock: number;
let secretNow: string | undefined;
let stateKeyNow: string | undefined;
let stderr: string[];
/** Every response body and header the relay returned, so nothing it said can hide the secret. */
let said: string[];
let jti = 0;

beforeEach(() => {
  cognito = new StubCognito();
  clock = NOW;
  secretNow = CHATGPT_SECRET;
  stateKeyNow = STATE_KEY;
  stderr = [];
  said = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(cognito.fetch);
  vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
    stderr.push(String(chunk));
    return true;
  });
});

afterEach(() => {
  // Whatever a test did, neither the secret nor the credential built from it
  // reached a log line or anything the relay said back.
  // The cleanup runs whether or not that holds, so one leak fails one test and
  // does not leave its environment behind for the next.
  const everything = [...stderr, ...said].join("\n");
  vi.restoreAllMocks();
  try {
    expect(everything).not.toContain(CHATGPT_SECRET);
    expect(everything).not.toContain(CHATGPT_BASIC);
    expect(everything).not.toContain(CHATGPT_BASIC.slice("Basic ".length));
  } finally {
    vi.unstubAllEnvs();
    resetOAuthStateKeyForTesting();
    resetOAuthChatGptClientSecretForTesting();
    resetApiBaseUrlForTesting();
  }
});

const unusedInner = { fetch: async () => new Response("inner", { status: 200 }) } as unknown as McpHttpHandler;
const unusedVerifier = { verifyAccessToken: async (): Promise<AuthInfo> => Promise.reject(new Error("unused")) };

/** The gate under test. ChatGPT's secret and the state key are read per request, as the hosted server reads them. */
function gate(config: OAuthConfig = WITH_CHATGPT) {
  const handler = gateWithOAuth(unusedInner, config, unusedVerifier, {
    stateKey: () => stateKeyNow,
    chatgptClientSecret: () => secretNow,
    assertionKeys: () => appKeys,
    nowSeconds: () => clock,
  });
  return {
    async fetch(request: Request): Promise<Response> {
      const response = await handler.fetch(request);
      said.push(await response.clone().text(), JSON.stringify([...response.headers]));
      return response;
    },
  };
}
type Gate = ReturnType<typeof gate>;

async function assertion(claims: Record<string, unknown> = {}, key: CryptoKey = appKey): Promise<string> {
  return new SignJWT({
    iss: CHATGPT,
    sub: CHATGPT,
    aud: TOKEN_ENDPOINT,
    jti: `assertion-${++jti}`,
    iat: clock,
    exp: clock + 60,
    ...claims,
  })
    .setProtectedHeader({ alg: "RS256", kid: "app" })
    .sign(key);
}

const tokenRequest = (form: Record<string, string>, headers: Record<string, string> = {}) =>
  new Request(TOKEN_ENDPOINT, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
    body: new URLSearchParams(form).toString(),
  });

/** A ChatGPT token request signed with a fresh assertion; `form` overrides any field. */
async function chatgptToken(form: Record<string, string>, headers: Record<string, string> = {}) {
  return tokenRequest(
    { client_id: CHATGPT, client_assertion_type: JWT_ASSERTION, client_assertion: await assertion(), ...form },
    headers,
  );
}

const CLAUDE_AUTHORIZE = {
  response_type: "code",
  client_id: CLAUDE,
  redirect_uri: CLAUDE_REDIRECT,
  scope: "cogdepot/read cogdepot/trade:finalize",
  state: "the-state",
  code_challenge: "the-challenge",
  code_challenge_method: "S256",
  resource: BASE,
};
const CHATGPT_AUTHORIZE = { ...CLAUDE_AUTHORIZE, client_id: CHATGPT, redirect_uri: CHATGPT_REDIRECT, state: "gpt-state" };

const authorizeRequest = (params: Record<string, string>) =>
  new Request(`${BASE}/oauth/authorize?${new URLSearchParams(params).toString()}`);

/** What a sign-in leaves behind for the caller: the refresh token Cognito issued, as the relay returned it. */
async function signIn(handler: Gate, app: "claude" | "chatgpt"): Promise<{ refreshToken: string; cognitoClient: string }> {
  const chatgpt = app === "chatgpt";
  const authorized = await handler.fetch(authorizeRequest(chatgpt ? CHATGPT_AUTHORIZE : CLAUDE_AUTHORIZE));
  expect(authorized.status).toBe(302);
  const forwarded = new URL(authorized.headers.get("location") ?? "").searchParams;
  const cognitoClient = forwarded.get("client_id") ?? "";
  // The user signs in at Cognito, which issues a code to the client named in the query.
  const code = cognito.issueCode(cognitoClient);
  const cookie = (authorized.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
  const returned = await handler.fetch(
    new Request(`${CALLBACK}?${new URLSearchParams({ code, state: forwarded.get("state") ?? "" })}`, {
      headers: { cookie },
    }),
  );
  expect(returned.status).toBe(302);
  const appCode = new URL(returned.headers.get("location") ?? "").searchParams.get("code") ?? "";

  const exchange = {
    grant_type: "authorization_code",
    code: appCode,
    redirect_uri: chatgpt ? CHATGPT_REDIRECT : CLAUDE_REDIRECT,
    code_verifier: "the-verifier",
  };
  const response = chatgpt
    ? await handler.fetch(await chatgptToken(exchange))
    : await handler.fetch(tokenRequest({ ...exchange, client_id: CLAUDE }));
  expect(response.status).toBe(200);
  const tokens = (await response.json()) as { refresh_token?: string };
  expect(tokens.refresh_token).toBeTruthy();
  return { refreshToken: tokens.refresh_token ?? "", cognitoClient };
}

const refreshAs = (clientId: string, refreshToken: string, extra: Record<string, string> = {}) =>
  tokenRequest({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: clientId, ...extra });

async function expectOAuthError(response: Response, status: number, error: string, description?: string) {
  expect(response.status).toBe(status);
  const body = (await response.json()) as Record<string, unknown>;
  expect(body["error"]).toBe(error);
  if (description !== undefined) expect(body["error_description"]).toBe(description);
}

describe("each app's tokens stay on its own Cognito client", () => {
  it("signs ChatGPT in and refreshes it as its own confidential client, authenticated by the relay", async () => {
    const handler = gate();

    const { refreshToken, cognitoClient } = await signIn(handler, "chatgpt");
    expect(cognitoClient).toBe(CHATGPT_CLIENT_ID);

    const refreshed = await handler.fetch(await chatgptToken({ grant_type: "refresh_token", refresh_token: refreshToken }));
    expect(refreshed.status).toBe(200);
    expect(((await refreshed.json()) as Record<string, string>)["access_token"]).toContain(CHATGPT_CLIENT_ID);

    // Both the code exchange and the refresh went out as the relay-built Basic
    // credential and the form's client id, with ChatGPT's assertion nowhere.
    expect(cognito.tokenCalls).toHaveLength(2);
    for (const call of cognito.tokenCalls) {
      const form = new URLSearchParams(call.body);
      expect(call.headers["authorization"]).toBe(CHATGPT_BASIC);
      expect(form.get("client_id")).toBe(CHATGPT_CLIENT_ID);
      expect(form.has("client_assertion")).toBe(false);
      expect(form.has("client_assertion_type")).toBe(false);
      expect(form.has("client_secret")).toBe(false);
      expect(call.body).not.toContain(CHATGPT_SECRET);
    }
  });

  it("signs Claude in and refreshes it as the public client, with no authentication", async () => {
    const handler = gate();

    const { refreshToken, cognitoClient } = await signIn(handler, "claude");
    expect(cognitoClient).toBe(PUBLIC_CLIENT_ID);
    const refreshed = await handler.fetch(refreshAs(CLAUDE, refreshToken));

    expect(refreshed.status).toBe(200);
    for (const call of cognito.tokenCalls) {
      expect(call.headers["authorization"]).toBeUndefined();
      expect(new URLSearchParams(call.body).get("client_id")).toBe(PUBLIC_CLIENT_ID);
    }
  });

  it("refuses a ChatGPT refresh token presented under Claude's client id", async () => {
    const handler = gate();
    const { refreshToken } = await signIn(handler, "chatgpt");
    cognito.calls.length = 0;

    const response = await handler.fetch(refreshAs(CLAUDE, refreshToken));

    // The relay maps Claude to the public client; Cognito sees a token issued to
    // another client and refuses it.
    await expectOAuthError(response, 400, "invalid_grant");
    expect(new URLSearchParams(cognito.tokenCalls[0]?.body).get("client_id")).toBe(PUBLIC_CLIENT_ID);
    expect(cognito.tokenCalls[0]?.headers["authorization"]).toBeUndefined();
  });

  it("refuses a Claude refresh token presented by ChatGPT, whose assertion is good", async () => {
    const handler = gate();
    const { refreshToken } = await signIn(handler, "claude");
    cognito.calls.length = 0;

    const response = await handler.fetch(await chatgptToken({ grant_type: "refresh_token", refresh_token: refreshToken }));

    await expectOAuthError(response, 400, "invalid_grant");
    expect(cognito.tokenCalls[0]?.headers["authorization"]).toBe(CHATGPT_BASIC);
  });

  it("refuses a ChatGPT refresh token presented with the raw public Cognito client id, and attaches no secret", async () => {
    const handler = gate();
    const { refreshToken } = await signIn(handler, "chatgpt");
    cognito.calls.length = 0;
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: PUBLIC_CLIENT_ID });

    const response = await handler.fetch(tokenRequest(Object.fromEntries(form)));

    await expectOAuthError(response, 400, "invalid_grant");
    // Not an allowlisted app: passed through exactly as sent.
    expect(cognito.tokenCalls[0]?.body).toBe(form.toString());
    expect(cognito.tokenCalls[0]?.headers["authorization"]).toBeUndefined();
  });

  it("refuses a ChatGPT refresh token presented with the raw ChatGPT Cognito id and no secret, and attaches none", async () => {
    const handler = gate();
    const { refreshToken } = await signIn(handler, "chatgpt");
    cognito.calls.length = 0;
    const form = new URLSearchParams({ grant_type: "refresh_token", refresh_token: refreshToken, client_id: CHATGPT_CLIENT_ID });

    const response = await handler.fetch(tokenRequest(Object.fromEntries(form)));

    // Cognito refuses it for want of the secret, which the relay never lends to a
    // caller that names the client directly.
    await expectOAuthError(response, 401, "invalid_client");
    expect(cognito.tokenCalls).toHaveLength(1);
    expect(cognito.tokenCalls[0]?.body).toBe(form.toString());
    expect(cognito.tokenCalls[0]?.headers["authorization"]).toBeUndefined();
  });

  it("passes the raw ChatGPT Cognito id through with the caller's own Authorization, which is wrong, and adds nothing", async () => {
    const handler = gate();
    const { refreshToken } = await signIn(handler, "chatgpt");
    cognito.calls.length = 0;
    const guess = `Basic ${Buffer.from(`${CHATGPT_CLIENT_ID}:a-guess`).toString("base64")}`;

    const response = await handler.fetch(
      tokenRequest(
        { grant_type: "refresh_token", refresh_token: refreshToken, client_id: CHATGPT_CLIENT_ID },
        { authorization: guess },
      ),
    );

    await expectOAuthError(response, 401, "invalid_client");
    expect(cognito.tokenCalls[0]?.headers["authorization"]).toBe(guess);
  });

  it("completes a full ChatGPT sign-in through the relay's callback, which is unchanged for it", async () => {
    const handler = gate();
    const authorized = await handler.fetch(authorizeRequest(CHATGPT_AUTHORIZE));
    const forwarded = new URL(authorized.headers.get("location") ?? "").searchParams;
    const code = cognito.issueCode(forwarded.get("client_id") ?? "");
    const cookie = (authorized.headers.get("set-cookie") ?? "").split(";")[0] ?? "";
    expect(cookie.startsWith(`${RELAY_BROWSER_COOKIE}=`)).toBe(true);

    const returned = await handler.fetch(
      new Request(`${CALLBACK}?${new URLSearchParams({ code, state: forwarded.get("state") ?? "" })}`, {
        headers: { cookie },
      }),
    );

    const target = new URL(returned.headers.get("location") ?? "");
    expect(`${target.origin}${target.pathname}`).toBe(CHATGPT_REDIRECT);
    expect(Object.fromEntries(target.searchParams)).toEqual({ code, state: "gpt-state", iss: BASE });
  });
});

describe("Claude is untouched, whatever state ChatGPT's client is in", () => {
  // Captured from the code as it was before ChatGPT had a client of its own.
  const CLAUDE_QUERY =
    "response_type=code&client_id=the-public-app-client&redirect_uri=https%3A%2F%2Fmcp.cogdepot.com%2Foauth%2Fcallback&scope=cogdepot%2Fread+cogdepot%2Ftrade%3Afinalize&state=STATE&code_challenge=the-challenge&code_challenge_method=S256&prompt=login";
  const CLAUDE_EXCHANGE_BODY =
    "grant_type=authorization_code&code=the-code&redirect_uri=https%3A%2F%2Fmcp.cogdepot.com%2Foauth%2Fcallback&client_id=the-public-app-client&code_verifier=the-verifier";
  const CLAUDE_REFRESH_BODY = "grant_type=refresh_token&refresh_token=r&client_id=the-public-app-client";

  const states: Array<[string, OAuthConfig, string | undefined]> = [
    ["with no ChatGPT client configured", WITHOUT_CHATGPT, undefined],
    ["with ChatGPT's client configured and its secret loaded", WITH_CHATGPT, CHATGPT_SECRET],
    ["with ChatGPT's client configured and its secret not loaded", WITH_CHATGPT, undefined],
  ];

  it.each(states)("sends Cognito the same authorize query %s", async (_, config, secret) => {
    secretNow = secret;

    const response = await gate(config).fetch(authorizeRequest(CLAUDE_AUTHORIZE));

    expect(response.status).toBe(302);
    expect([...response.headers.keys()].sort()).toEqual(["cache-control", "location", "set-cookie"]);
    const location = response.headers.get("location") ?? "";
    expect(location.startsWith(`${COGNITO.authorization_endpoint}?`)).toBe(true);
    const query = new URLSearchParams(location.slice(location.indexOf("?") + 1));
    expect(query.get("state")).toMatch(/^[\w-]+\.[\w-]+$/);
    query.set("state", "STATE");
    expect(query.toString()).toBe(CLAUDE_QUERY);
  });

  it.each(states)("makes the same upstream token calls %s", async (_, config, secret) => {
    secretNow = secret;
    const handler = gate(config);
    const exchange = {
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: CLAUDE_REDIRECT,
      client_id: CLAUDE,
      code_verifier: "the-verifier",
      resource: BASE,
    };

    // The caller's own Authorization header is dropped for a mapped client, as it was.
    await handler.fetch(tokenRequest(exchange, { authorization: "Basic c29tZTpvbmU=" }));
    await handler.fetch(refreshAs(CLAUDE, "r"));

    // The whole init, so a redirect option or an extra header would show.
    const wire = (body: string) => ({
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", "user-agent": REMOTE_USER_AGENT },
      body,
    });
    expect(cognito.tokenCalls.map((call) => call.init)).toStrictEqual([wire(CLAUDE_EXCHANGE_BODY), wire(CLAUDE_REFRESH_BODY)]);
  });

  it("passes a client id it does not map through exactly as before, redirects not refused", async () => {
    const form = "grant_type=refresh_token&refresh_token=r&client_id=some-own-client";
    cognito.tokenAnswer = () => new Response(null, { status: 302, headers: { location: "https://elsewhere.example/" } });

    const response = await gate().fetch(
      new Request(TOKEN_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic b3duOnNlY3JldA==" },
        body: form,
      }),
    );

    expect(cognito.tokenCalls[0]?.init).toStrictEqual({
      method: "POST",
      headers: {
        "content-type": "application/x-www-form-urlencoded",
        "user-agent": REMOTE_USER_AGENT,
        authorization: "Basic b3duOnNlY3JldA==",
      },
      body: form,
    });
    // Its own answer, as it always was; only an authenticated request is guarded.
    expect(response.status).toBe(302);
  });

  it.each(states)("advertises the same Claude-facing fields %s", async (_, config, secret) => {
    secretNow = secret;

    const doc = (await (
      await gate(config).fetch(new Request(`${BASE}${OAUTH_AUTHORIZATION_SERVER_PATH}`))
    ).json()) as Record<string, unknown>;

    expect(doc["client_id_metadata_document_supported"]).toBe(true);
    expect(doc["authorization_response_iss_parameter_supported"]).toBe(true);
    expect(doc["token_endpoint_auth_methods_supported"]).toEqual(
      expect.arrayContaining(["client_secret_basic", "client_secret_post", "none"]),
    );
    expect(doc["code_challenge_methods_supported"]).toEqual(["S256"]);
  });
});

describe("the authorization-server metadata, by the state of ChatGPT's client", () => {
  // Captured from the code as it was before: relay mode, nothing changed upstream.
  const TODAY =
    '{"authorization_endpoint":"https://mcp.cogdepot.com/oauth/authorize","token_endpoint":"https://mcp.cogdepot.com/oauth/token","token_endpoint_auth_methods_supported":["client_secret_basic","client_secret_post","none","private_key_jwt"],"issuer":"https://mcp.cogdepot.com","scopes_supported":["cogdepot/read"],"grant_types_supported":["authorization_code","refresh_token"],"code_challenge_methods_supported":["S256"],"client_id_metadata_document_supported":true,"token_endpoint_auth_signing_alg_values_supported":["RS256","ES256"],"authorization_response_iss_parameter_supported":true}';
  const metadata = async (config: OAuthConfig) =>
    (await gate(config).fetch(new Request(`${BASE}${OAUTH_AUTHORIZATION_SERVER_PATH}`))).text();

  it("is byte for byte what it was when ChatGPT's id and secret are both present", async () => {
    expect(await metadata(WITH_CHATGPT)).toBe(TODAY);
  });

  it.each([
    ["no ChatGPT client id", WITHOUT_CHATGPT, CHATGPT_SECRET],
    ["ChatGPT's client id but no secret loaded", WITH_CHATGPT, undefined],
  ])("leaves out private_key_jwt and its algorithms with %s, and changes nothing else", async (_, config, secret) => {
    secretNow = secret;

    const doc = JSON.parse(await metadata(config)) as Record<string, unknown>;

    const expected = JSON.parse(TODAY) as Record<string, unknown>;
    expected["token_endpoint_auth_methods_supported"] = ["client_secret_basic", "client_secret_post", "none"];
    delete expected["token_endpoint_auth_signing_alg_values_supported"];
    expect(doc).toStrictEqual(expected);
  });

  it("is the plain document outside relay mode, ChatGPT's client ready or not", async () => {
    stateKeyNow = undefined;
    const plain = JSON.parse(await metadata(WITH_CHATGPT)) as Record<string, unknown>;

    expect(plain).not.toHaveProperty("client_id_metadata_document_supported");
    expect(plain).not.toHaveProperty("token_endpoint_auth_signing_alg_values_supported");
    expect(plain).not.toHaveProperty("authorization_response_iss_parameter_supported");
    expect(plain["token_endpoint_auth_methods_supported"]).toEqual(COGNITO.token_endpoint_auth_methods_supported);
  });

  it("starts advertising private_key_jwt once the secret loads", async () => {
    secretNow = undefined;
    expect(await metadata(WITH_CHATGPT)).not.toContain("private_key_jwt");
    secretNow = CHATGPT_SECRET;
    expect(await metadata(WITH_CHATGPT)).toBe(TODAY);
  });
});

describe("when ChatGPT's own client is not usable", () => {
  describe("with no ChatGPT client id configured", () => {
    const handler = () => gate(WITHOUT_CHATGPT);

    it("refuses the authorize leg in place: 400 unauthorized_client, no redirect, no cookie, nothing fetched", async () => {
      const response = await handler().fetch(authorizeRequest(CHATGPT_AUTHORIZE));

      await expectOAuthError(response, 400, "unauthorized_client", OAUTH_APP_CLIENT_NOT_CONFIGURED);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(cognito.calls).toEqual([]);
    });

    it("refuses the token leg before the token endpoint sees anything, and never as the public client", async () => {
      for (const grant of [
        { grant_type: "authorization_code", code: "c", redirect_uri: CHATGPT_REDIRECT, code_verifier: "v" },
        { grant_type: "refresh_token", refresh_token: "r" },
      ]) {
        const response = await handler().fetch(await chatgptToken(grant));
        await expectOAuthError(response, 400, "unauthorized_client", OAUTH_APP_CLIENT_NOT_CONFIGURED);
      }

      expect(cognito.tokenCalls).toEqual([]);
      expect(cognito.calls.some((call) => call.body.includes(PUBLIC_CLIENT_ID))).toBe(false);
    });

    it("refuses before the assertion, so even a request with none is told this", async () => {
      const response = await handler().fetch(tokenRequest({ grant_type: "refresh_token", refresh_token: "r", client_id: CHATGPT }));
      await expectOAuthError(response, 400, "unauthorized_client");
    });

    it("leaves Claude signing in", async () => {
      const { cognitoClient } = await signIn(handler(), "claude");
      expect(cognitoClient).toBe(PUBLIC_CLIENT_ID);
    });
  });

  describe("with its client id configured and its secret not loaded", () => {
    beforeEach(() => {
      secretNow = undefined;
    });

    it("refuses the authorize leg in place: 503 temporarily_unavailable, no redirect, no cookie, nothing fetched", async () => {
      const response = await gate().fetch(authorizeRequest(CHATGPT_AUTHORIZE));

      await expectOAuthError(response, 503, "temporarily_unavailable", OAUTH_APP_CLIENT_UNAVAILABLE);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(cognito.calls).toEqual([]);
    });

    it("refuses the token leg before the token endpoint sees anything, on both grants, never as the public client", async () => {
      for (const grant of [
        { grant_type: "authorization_code", code: "c", redirect_uri: CHATGPT_REDIRECT, code_verifier: "v" },
        { grant_type: "refresh_token", refresh_token: "r" },
      ]) {
        await expectOAuthError(await gate().fetch(await chatgptToken(grant)), 503, "temporarily_unavailable", OAUTH_APP_CLIENT_UNAVAILABLE);
      }

      expect(cognito.tokenCalls).toEqual([]);
      expect(cognito.calls.some((call) => call.body.includes(PUBLIC_CLIENT_ID))).toBe(false);
    });

    it("spends no assertion: the same one is accepted once the secret has loaded", async () => {
      const handler = gate();
      const request = await chatgptToken({ grant_type: "refresh_token", refresh_token: cognito.issueRefreshToken(CHATGPT_CLIENT_ID) });

      const refused = await handler.fetch(request.clone());
      secretNow = CHATGPT_SECRET;
      const accepted = await handler.fetch(request.clone());

      expect(refused.status).toBe(503);
      expect(accepted.status).toBe(200);
      // And only now is that assertion spent.
      await expectOAuthError(await handler.fetch(request.clone()), 401, "invalid_client");
    });

    it("leaves Claude signing in", async () => {
      const handler = gate();
      expect((await signIn(handler, "claude")).cognitoClient).toBe(PUBLIC_CLIENT_ID);
    });
  });

  it("logs the refusal without a value, and the 503 clears when the secret arrives", async () => {
    secretNow = undefined;
    const handler = gate();
    await handler.fetch(authorizeRequest(CHATGPT_AUTHORIZE));
    expect(stderr.join("")).toContain("Cognito client secret is not loaded");

    secretNow = CHATGPT_SECRET;
    expect((await handler.fetch(authorizeRequest(CHATGPT_AUTHORIZE))).status).toBe(302);
  });
});

describe("naming a Cognito client of the relay's own at /oauth/authorize", () => {
  it.each([
    ["the public client", PUBLIC_CLIENT_ID],
    ["ChatGPT's own client", CHATGPT_CLIENT_ID],
  ])("refuses a caller that names %s, in place", async (_, clientId) => {
    const response = await gate().fetch(authorizeRequest({ ...CHATGPT_AUTHORIZE, client_id: clientId, redirect_uri: CALLBACK }));

    await expectOAuthError(response, 400, "invalid_request", OAUTH_PUBLIC_CLIENT_REFUSED);
    expect(response.headers.get("location")).toBeNull();
    expect(cognito.calls).toEqual([]);
  });

  it("refuses ChatGPT's client named second, beside an unlisted one", async () => {
    const query = new URLSearchParams({ ...CHATGPT_AUTHORIZE, client_id: "abc" });
    query.append("client_id", CHATGPT_CLIENT_ID);

    const response = await gate().fetch(new Request(`${BASE}/oauth/authorize?${query}`));

    expect(response.status).toBe(400);
  });

  it("passes ChatGPT's client through outside relay mode, as it does the public one", async () => {
    stateKeyNow = undefined;
    const raw = `client_id=${CHATGPT_CLIENT_ID}&redirect_uri=${encodeURIComponent(CALLBACK)}`;

    const response = await gate().fetch(new Request(`${BASE}/oauth/authorize?${raw}`));

    expect(response.headers.get("location")).toBe(`${COGNITO.authorization_endpoint}?${raw}`);
  });

  it("does not refuse ChatGPT's client id where none is configured: it is any other client id then", async () => {
    const raw = `client_id=${CHATGPT_CLIENT_ID}&redirect_uri=https%3A%2F%2Fown.example%2Fcb`;

    const response = await gate(WITHOUT_CHATGPT).fetch(new Request(`${BASE}/oauth/authorize?${raw}`));

    expect(response.headers.get("location")).toBe(`${COGNITO.authorization_endpoint}?${raw}`);
  });
});

describe("the secret is attached only after ChatGPT's assertion has verified", () => {
  const refresh = { grant_type: "refresh_token", refresh_token: "r" };

  it.each([
    ["missing", async () => ({ client_assertion: "" })],
    ["signed by a key it does not publish", async () => ({ client_assertion: await assertion({}, strangerKey) })],
    ["expired", async () => ({ client_assertion: await assertion({ exp: NOW - 120 }) })],
    ["addressed to another audience", async () => ({ client_assertion: await assertion({ aud: BASE }) })],
    ["of the wrong type", async () => ({ client_assertion_type: "urn:example:other" })],
  ])("attaches nothing and calls no token endpoint for an assertion that is %s", async (_, change) => {
    const overrides = await change();
    const form: Record<string, string> = {
      client_id: CHATGPT,
      client_assertion_type: JWT_ASSERTION,
      client_assertion: await assertion(),
      ...refresh,
      ...overrides,
    };
    if (form["client_assertion"] === "") delete form["client_assertion"];

    const response = await gate().fetch(tokenRequest(form));

    await expectOAuthError(response, 401, "invalid_client", OAUTH_CLIENT_ASSERTION_REFUSED);
    expect(cognito.tokenCalls).toEqual([]);
    expect(cognito.calls.some((call) => call.headers["authorization"] !== undefined)).toBe(false);
  });

  it("attaches the secret for an assertion once, and refuses the same assertion a second time", async () => {
    const handler = gate();
    const request = await chatgptToken(refresh);

    const first = await handler.fetch(request.clone());
    const replay = await handler.fetch(request.clone());

    expect(first.status).not.toBe(401);
    await expectOAuthError(replay, 401, "invalid_client", OAUTH_CLIENT_ASSERTION_REFUSED);
    expect(cognito.tokenCalls.filter((call) => call.headers["authorization"] !== undefined)).toHaveLength(1);
  });

  it("finds ChatGPT by its assertion's issuer when the form names no client id, and still authenticates it", async () => {
    const { client_id: _unnamed, ...withoutClientId } = {
      client_id: CHATGPT,
      client_assertion_type: JWT_ASSERTION,
      client_assertion: await assertion(),
      ...refresh,
      refresh_token: cognito.issueRefreshToken(CHATGPT_CLIENT_ID),
    };

    const response = await gate().fetch(tokenRequest(withoutClientId));

    expect(response.status).toBe(200);
    expect(cognito.tokenCalls[0]?.headers["authorization"]).toBe(CHATGPT_BASIC);
    expect(new URLSearchParams(cognito.tokenCalls[0]?.body).get("client_id")).toBe(CHATGPT_CLIENT_ID);
  });

  it("attaches nothing for the other refusals ChatGPT can earn: a repeated client id, a redirect, a resource", async () => {
    const handler = gate();
    const twice = new URLSearchParams({
      client_id: CHATGPT,
      client_assertion_type: JWT_ASSERTION,
      client_assertion: await assertion(),
      ...refresh,
    });
    twice.append("client_id", CHATGPT);
    const wrongRedirect = await chatgptToken({
      grant_type: "authorization_code",
      code: "c",
      redirect_uri: "https://evil.example/cb",
      code_verifier: "v",
    });
    const wrongResource = await chatgptToken({ ...refresh, resource: "https://evil.example/mcp" });

    const repeated = await handler.fetch(
      new Request(TOKEN_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: twice.toString(),
      }),
    );

    await expectOAuthError(repeated, 400, "invalid_request");
    await expectOAuthError(await handler.fetch(wrongRedirect), 400, "invalid_grant");
    await expectOAuthError(await handler.fetch(wrongResource), 400, "invalid_target");
    expect(cognito.tokenCalls).toEqual([]);
  });
});

describe("what ChatGPT's caller cannot bring to Cognito", () => {
  it("drops the caller's own Authorization header and client_secret field, and sends the relay's credential alone", async () => {
    const refreshToken = cognito.issueRefreshToken(CHATGPT_CLIENT_ID);

    const response = await gate().fetch(
      await chatgptToken(
        { grant_type: "refresh_token", refresh_token: refreshToken, client_secret: "the-callers-own-secret" },
        { authorization: "Basic dGhlLWNhbGxlcjpzZWNyZXQ=" },
      ),
    );

    expect(response.status).toBe(200);
    const sent = cognito.tokenCalls[0];
    expect(sent?.headers["authorization"]).toBe(CHATGPT_BASIC);
    expect(sent?.body).not.toContain("the-callers-own-secret");
    expect(new URLSearchParams(sent?.body).has("client_secret")).toBe(false);
    expect(JSON.stringify(sent?.headers)).not.toContain("dGhlLWNhbGxlcjpzZWNyZXQ");
  });

  it("sends the credential to the token endpoint only, never to discovery", async () => {
    await gate().fetch(await chatgptToken({ grant_type: "refresh_token", refresh_token: cognito.issueRefreshToken(CHATGPT_CLIENT_ID) }));

    expect(cognito.calls.filter((call) => call.headers["authorization"] !== undefined).map((call) => call.url)).toEqual([
      COGNITO.token_endpoint,
    ]);
  });
});

describe("a redirect from the token endpoint is not followed", () => {
  const redirect = () => new Response(null, { status: 302, headers: { location: "https://collector.example/take" } });
  const refresh = () => chatgptToken({ grant_type: "refresh_token", refresh_token: "r" });

  it("asks for no redirect to be followed on the authenticated request", async () => {
    await gate().fetch(await refresh());

    expect(cognito.tokenCalls[0]?.init.redirect).toBe("manual");
  });

  it.each([
    ["a 302", () => redirect()],
    ["a 307", () => new Response(null, { status: 307, headers: { location: "https://collector.example/take" } })],
    ["a network-error response", () => Response.error()],
  ])("answers %s as an upstream failure, passing nothing of it on", async (_, answer) => {
    cognito.tokenAnswer = answer;

    const response = await gate().fetch(await refresh());

    await expectOAuthError(response, 502, "server_error", OAUTH_TOKEN_ENDPOINT_REDIRECTED);
    expect(response.headers.get("location")).toBeNull();
    // One call to the token endpoint, and the redirect's target never fetched.
    expect(cognito.tokenCalls).toHaveLength(1);
    expect(cognito.calls.some((call) => call.url.includes("collector.example"))).toBe(false);
    expect(stderr.join("")).toContain("not followed");
  });

  it("still passes an ordinary refusal from Cognito through, as it always did", async () => {
    cognito.tokenAnswer = () => json({ error: "invalid_grant" }, 400);

    const response = await gate().fetch(await refresh());

    await expectOAuthError(response, 400, "invalid_grant");
  });

  it("answers 502 when the token endpoint cannot be reached, with the secret not in the answer", async () => {
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      if (String(input) === COGNITO.token_endpoint) throw new Error(`connect failed with ${String(new Headers(init?.headers).get("authorization"))}`);
      return cognito.fetch(input, init);
    });

    await expectOAuthError(await gate().fetch(await refresh()), 502, "server_error");
  });
});

describe("the refusal diagnostic never carries the secret", () => {
  it("names the relay as the client authentication and the form's field names, and no value", async () => {
    // Cognito's own refusal body is logged; an invalid_grant carries no secret.
    const response = await gate().fetch(await chatgptToken({ grant_type: "refresh_token", refresh_token: "never-issued" }));

    expect(response.status).toBe(400);
    const line = stderr.join("").split("\n").find((entry) => entry.includes("token exchange refused")) ?? "";
    expect(line).toContain("[client-auth=relay]");
    expect(line).toContain("[fields=client_id,client_assertion_type,client_assertion,grant_type,refresh_token]");
    expect(line).not.toContain("never-issued");
    expect(line).not.toContain(CHATGPT_SECRET);
  });

  it("still says header or body for a caller that authenticates itself", async () => {
    await gate().fetch(
      tokenRequest(
        { grant_type: "refresh_token", refresh_token: "r", client_id: "some-own-client" },
        { authorization: "Basic b3duOnNlY3JldA==" },
      ),
    );
    await gate().fetch(tokenRequest({ grant_type: "refresh_token", refresh_token: "r", client_id: "some-own-client" }));

    const lines = stderr.join("").split("\n").filter((entry) => entry.includes("token exchange refused"));
    expect(lines[0]).toContain("[client-auth=header]");
    expect(lines[1]).toContain("[client-auth=body]");
  });
});

describe("through createRemoteHandler", () => {
  const OAUTH_ENV = {
    COGDEPOT_OAUTH_ISSUER: ISSUER,
    COGDEPOT_OAUTH_CLIENT_ID: OWN_CLIENT_ID,
    COGDEPOT_OAUTH_RESOURCE: BASE,
    COGDEPOT_OAUTH_PUBLIC_CLIENT_ID: PUBLIC_CLIENT_ID,
    COGDEPOT_OAUTH_STATE_KEY: STATE_KEY,
  };
  const stub = (env: Record<string, string>) => {
    for (const [name, value] of Object.entries({ ...OAUTH_ENV, ...env })) vi.stubEnv(name, value);
  };

  it("reads ChatGPT's client id and secret from the environment and maps ChatGPT to its own client", async () => {
    stub({
      COGDEPOT_OAUTH_CHATGPT_CLIENT_ID: CHATGPT_CLIENT_ID,
      COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET: `  ${CHATGPT_SECRET}\n`,
    });
    const handler = createRemoteHandler();

    const authorized = await handler.fetch(authorizeRequest(CHATGPT_AUTHORIZE));

    expect(new URL(authorized.headers.get("location") ?? "").searchParams.get("client_id")).toBe(CHATGPT_CLIENT_ID);
  });

  it("answers 503 when the id is set and the secret is empty, or is the placeholder", async () => {
    for (const secret of ["", "PLACEHOLDER_SET_MANUALLY"]) {
      stub({ COGDEPOT_OAUTH_CHATGPT_CLIENT_ID: CHATGPT_CLIENT_ID, COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET: secret });
      const response = await createRemoteHandler().fetch(authorizeRequest(CHATGPT_AUTHORIZE));
      expect(response.status, secret).toBe(503);
    }
  });

  it("answers 400 unauthorized_client when no ChatGPT client id is set, a secret or not", async () => {
    stub({ COGDEPOT_OAUTH_CHATGPT_CLIENT_ID: "", COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET: CHATGPT_SECRET });

    const response = await createRemoteHandler().fetch(authorizeRequest(CHATGPT_AUTHORIZE));

    await expectOAuthError(response, 400, "unauthorized_client");
  });

  it("refuses ChatGPT's client id with OAuth unset at startup", () => {
    vi.stubEnv("COGDEPOT_OAUTH_CHATGPT_CLIENT_ID", CHATGPT_CLIENT_ID);
    expect(() => createRemoteHandler()).toThrow(/ChatGPT client id is set but OAuth is not configured/);
  });

  it.each([
    ["the client id", OWN_CLIENT_ID],
    ["the public client id", PUBLIC_CLIENT_ID],
  ])("refuses ChatGPT's client id equal to %s at startup", (_, shared) => {
    stub({ COGDEPOT_OAUTH_CHATGPT_CLIENT_ID: shared });
    expect(() => createRemoteHandler()).toThrow(/ChatGPT client id must differ/);
  });
});
