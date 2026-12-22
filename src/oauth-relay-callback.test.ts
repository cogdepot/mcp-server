import { createHmac } from "node:crypto";

import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  type JWK,
  type JWTVerifyGetKey,
} from "jose";

import {
  JWKS_MAX_BYTES,
  NonceCache,
  STATE_LIFETIME_SECONDS,
  assertionIssuer,
  basicClientCredential,
  cappedJwksFetch,
  cognitoClientFor,
  createClientAssertionVerifier,
  normalizeChatGptClientSecret,
  normalizeStateKey,
  oauthChatGptClientSecret,
  oauthStateKey,
  pinnedJwks,
  resetOAuthChatGptClientSecretForTesting,
  resetOAuthStateKeyForTesting,
  setOAuthChatGptClientSecret,
  setOAuthStateKey,
  signRelayState,
  verifyRelayState,
  type AssertingClient,
} from "./oauth-relay.js";
import { chatGptSecretLoader, readChatGptSecretParameter } from "./oauth-chatgpt-secret-ssm.js";
import { PARAMETER_RETRY_MS } from "./oauth-parameter-loader.js";
import { STATE_KEY_RETRY_MS, readStateKeyParameter, stateKeyLoader } from "./oauth-state-key-ssm.js";
import { ALLOWLISTED_CLIENTS } from "./oauth.js";
import { REMOTE_USER_AGENT } from "./strings.js";

/**
 * The relay's own callback and client-assertion pieces, offline.
 *
 * Generated keys stand in for an app's signing key, served through a local JWKS,
 * and a fixed clock stands in for time, so every refusal path is exercised
 * without the network.
 */

const KEY = "k".repeat(64);
const NOW = 1_800_000_000;
const CLIENT: AssertingClient = {
  clientId: "https://app.example/oauth/client.json",
  redirectUris: ["https://app.example/callback"],
  tokenEndpointAuthMethod: "private_key_jwt",
  jwksUri: "https://app.example/oauth/jwks.json",
};
const TOKEN_ENDPOINT = "https://mcp.cogdepot.com/oauth/token";

afterEach(() => {
  resetOAuthStateKeyForTesting();
  resetOAuthChatGptClientSecretForTesting();
  vi.restoreAllMocks();
});

describe("the state key", () => {
  it.each([
    ["unset", undefined],
    ["blank", "   "],
    ["the Terraform placeholder", "PLACEHOLDER_SET_MANUALLY"],
    ["shorter than 32 characters", "x".repeat(31)],
  ])("is no key when %s, which keeps relay mode off", (_, raw) => {
    expect(normalizeStateKey(raw)).toBeUndefined();
    setOAuthStateKey(raw);
    expect(oauthStateKey()).toBeUndefined();
  });

  it("is kept, trimmed, when it is long enough", () => {
    setOAuthStateKey(`  ${KEY}\n`);
    expect(oauthStateKey()).toBe(KEY);
  });
});

describe("the signed state", () => {
  const sign = (at = NOW, appState: string | undefined = "app-state") =>
    signRelayState(
      { clientId: CLIENT.clientId, redirectUri: CLIENT.redirectUris[0] ?? "", ...(appState ? { appState } : {}) },
      KEY,
      at,
    );

  it("carries the app's redirect, client and state back out", () => {
    const verdict = verifyRelayState(sign(), KEY, NOW + 5, new NonceCache());
    expect(verdict).toMatchObject({
      clientId: CLIENT.clientId,
      redirectUri: CLIENT.redirectUris[0],
      appState: "app-state",
      issuedAt: NOW,
    });
  });

  it("carries no state when the app sent none", () => {
    const bare = signRelayState({ clientId: CLIENT.clientId, redirectUri: CLIENT.redirectUris[0] ?? "" }, KEY, NOW);
    const verdict = verifyRelayState(bare, KEY, NOW, new NonceCache());
    expect(verdict).not.toHaveProperty("appState");
  });

  it("is never the same twice", () => {
    expect(sign()).not.toBe(sign());
  });

  it("refuses one signed with another key", () => {
    const forged = signRelayState({ clientId: CLIENT.clientId, redirectUri: "https://evil.example/" }, "f".repeat(64), NOW);
    expect(verifyRelayState(forged, KEY, NOW, new NonceCache())).toBe("signature");
  });

  it("refuses a payload changed after signing, the signature kept", () => {
    const [, signature] = sign().split(".");
    const payload = Buffer.from(
      JSON.stringify({ v: 1, c: CLIENT.clientId, r: "https://evil.example/", t: NOW, n: "x" }),
    ).toString("base64url");
    expect(verifyRelayState(`${payload}.${signature}`, KEY, NOW, new NonceCache())).toBe("signature");
  });

  it.each([
    ["no separator", "abc"],
    ["two separators", "a.b.c"],
    ["an empty signature", "abc."],
    ["a signature of another length", "abc.short"],
  ])("refuses %s without throwing", (_, token) => {
    expect(["malformed", "signature"]).toContain(verifyRelayState(token, KEY, NOW, new NonceCache()));
  });

  it.each([
    ["not JSON", "not json"],
    ["an array", "[1]"],
    ["the wrong version", JSON.stringify({ v: 2, c: "c", r: "r", t: NOW, n: "n" })],
    ["a non-string state", JSON.stringify({ v: 1, c: "c", r: "r", s: 7, t: NOW, n: "n" })],
    ["no nonce", JSON.stringify({ v: 1, c: "c", r: "r", t: NOW })],
    ["a non-numeric time", JSON.stringify({ v: 1, c: "c", r: "r", t: "now", n: "n" })],
  ])("refuses a correctly signed payload that is %s", (_, body) => {
    const payload = Buffer.from(body).toString("base64url");
    // Signed with the real key, the worst case: only the shape check stands.
    const signature = signRelayStateSignature(payload);
    expect(verifyRelayState(`${payload}.${signature}`, KEY, NOW, new NonceCache())).toBe("malformed");
  });

  it("refuses one older than ten minutes, and accepts one just inside", () => {
    expect(verifyRelayState(sign(NOW), KEY, NOW + STATE_LIFETIME_SECONDS + 1, new NonceCache())).toBe("expired");
    expect(typeof verifyRelayState(sign(NOW), KEY, NOW + STATE_LIFETIME_SECONDS, new NonceCache())).toBe("object");
  });

  it("refuses one issued in the future beyond the skew", () => {
    expect(verifyRelayState(sign(NOW + 120), KEY, NOW, new NonceCache())).toBe("expired");
  });

  it("refuses the same state a second time in this container", () => {
    const cache = new NonceCache();
    const state = sign();
    expect(typeof verifyRelayState(state, KEY, NOW, cache)).toBe("object");
    expect(verifyRelayState(state, KEY, NOW + 1, cache)).toBe("replayed");
  });

  it("keeps an app state with a dot or quotes intact, since it travels as JSON", () => {
    const tricky = 'a.b"c\\d}{';
    expect(verifyRelayState(sign(NOW, tricky), KEY, NOW, new NonceCache())).toMatchObject({ appState: tricky });
  });
});

/** The signature this module would give a payload, computed independently. */
function signRelayStateSignature(payload: string): string {
  return createHmac("sha256", KEY).update(payload).digest("base64url");
}

describe("the nonce cache", () => {
  it("forgets a value once it expires", () => {
    const cache = new NonceCache();
    expect(cache.claim("a", NOW + 10, NOW)).toBe(true);
    expect(cache.claim("a", NOW + 10, NOW + 5)).toBe(false);
    expect(cache.claim("a", NOW + 30, NOW + 11)).toBe(true);
  });

  it("drops the oldest past its bound, so memory cannot grow without limit", () => {
    const cache = new NonceCache(2);
    cache.claim("a", NOW + 100, NOW);
    cache.claim("b", NOW + 100, NOW);
    cache.claim("c", NOW + 100, NOW);
    expect(cache.claim("a", NOW + 100, NOW)).toBe(true);
    expect(cache.claim("c", NOW + 100, NOW)).toBe(false);
  });
});

describe("the client assertion", () => {
  let rsaKey: CryptoKey;
  let ecKey: CryptoKey;
  let strangerKey: CryptoKey;
  let keys: JWTVerifyGetKey;

  beforeAll(async () => {
    const rsa = await generateKeyPair("RS256", { extractable: true });
    const ec = await generateKeyPair("ES256", { extractable: true });
    const stranger = await generateKeyPair("RS256", { extractable: true });
    rsaKey = rsa.privateKey;
    ecKey = ec.privateKey;
    strangerKey = stranger.privateKey;
    const jwks: JWK[] = [
      { ...(await exportJWK(rsa.publicKey)), kid: "rsa", alg: "RS256", use: "sig" },
      { ...(await exportJWK(ec.publicKey)), kid: "ec", alg: "ES256", use: "sig" },
    ];
    keys = createLocalJWKSet({ keys: jwks });
  });

  let jtiCounter = 0;
  async function assertion(
    claims: Record<string, unknown> = {},
    options: { key?: CryptoKey; alg?: string; kid?: string; iat?: number; exp?: number } = {},
  ): Promise<string> {
    // Every claim in the payload object, so a test's override is what is signed.
    const jwt = new SignJWT({
      jti: `jti-${++jtiCounter}`,
      iss: CLIENT.clientId,
      sub: CLIENT.clientId,
      aud: TOKEN_ENDPOINT,
      iat: options.iat ?? NOW,
      exp: options.exp ?? NOW + 60,
      ...claims,
    }).setProtectedHeader({ alg: options.alg ?? "RS256", kid: options.kid ?? "rsa" });
    return jwt.sign(options.key ?? rsaKey);
  }

  const verifier = () =>
    createClientAssertionVerifier({ tokenEndpoint: TOKEN_ENDPOINT, keysFor: () => keys, nowSeconds: () => NOW });

  it("accepts an RS256 assertion naming the client and this token endpoint", async () => {
    await expect(verifier()(await assertion(), CLIENT)).resolves.toBeUndefined();
  });

  it("accepts ES256 too", async () => {
    await expect(verifier()(await assertion({}, { key: ecKey, alg: "ES256", kid: "ec" }), CLIENT)).resolves.toBeUndefined();
  });

  it.each([
    ["signed by a key not in the app's JWKS", {}, { key: "stranger" }],
    ["with the wrong audience", { aud: "https://mcp.cogdepot.com/" }, {}],
    ["with the issuer as its audience", { aud: "https://mcp.cogdepot.com" }, {}],
    ["addressed to another audience as well", { aud: [TOKEN_ENDPOINT, "https://other.example/token"] }, {}],
    ["from another issuer", { iss: "https://other.example/client.json" }, {}],
    ["about another subject", { sub: "someone-else" }, {}],
    ["expired", {}, { exp: NOW - 120 }],
    ["valid for more than five minutes", {}, { exp: NOW + 301 }],
    ["issued in the future", {}, { iat: NOW + 120 }],
    ["not yet valid", { nbf: NOW + 120 }, {}],
    ["with no jti", { jti: undefined }, {}],
    ["with an empty jti", { jti: "" }, {}],
  ])("refuses one %s", async (_, claims, options: { key?: string; exp?: number; iat?: number }) => {
    const token = await assertion(claims, {
      ...(options.key ? { key: strangerKey } : {}),
      ...(options.exp !== undefined ? { exp: options.exp } : {}),
      ...(options.iat !== undefined ? { iat: options.iat } : {}),
    });
    await expect(verifier()(token, CLIENT)).rejects.toThrow(/client assertion/);
  });

  it("refuses a symmetric algorithm whatever its key", async () => {
    const hs = await new SignJWT({ jti: "hs" })
      .setProtectedHeader({ alg: "HS256" })
      .setIssuer(CLIENT.clientId)
      .setSubject(CLIENT.clientId)
      .setAudience(TOKEN_ENDPOINT)
      .setExpirationTime(NOW + 60)
      .sign(new TextEncoder().encode(KEY));
    await expect(verifier()(hs, CLIENT)).rejects.toThrow(/did not verify/);
  });

  it("accepts an audience given as an array of this token endpoint alone", async () => {
    await expect(verifier()(await assertion({ aud: [TOKEN_ENDPOINT] }), CLIENT)).resolves.toBeUndefined();
  });

  it("refuses an algorithm outside RS256 and ES256, even against a key that names none", async () => {
    // A JWKS key with no `alg` matches any RSA algorithm in jose's key lookup, so
    // only the verifier's own allowlist stands between a PS256 assertion and
    // acceptance. The control below shows the same token verifies without it.
    const pss = await generateKeyPair("PS256", { extractable: true });
    const open = createLocalJWKSet({ keys: [{ ...(await exportJWK(pss.publicKey)), kid: "pss", use: "sig" }] });
    const token = await assertion({}, { key: pss.privateKey, alg: "PS256", kid: "pss" });
    await expect(jwtVerify(token, open, { currentDate: new Date(NOW * 1000) })).resolves.toBeDefined();

    const check = createClientAssertionVerifier({ tokenEndpoint: TOKEN_ENDPOINT, keysFor: () => open, nowSeconds: () => NOW });
    await expect(check(token, CLIENT)).rejects.toThrow(/Header Parameter value not allowed/);
  });

  it("refuses the same assertion a second time in this container", async () => {
    const check = verifier();
    const token = await assertion();
    await check(token, CLIENT);
    await expect(check(token, CLIENT)).rejects.toThrow(/already used/);
  });

  it("reads the claimed issuer of an unverified assertion, and nothing from junk", async () => {
    expect(assertionIssuer(await assertion())).toBe(CLIENT.clientId);
    expect(assertionIssuer("not a jwt")).toBeUndefined();
    const noIssuer = await new SignJWT({}).setProtectedHeader({ alg: "RS256" }).sign(rsaKey);
    expect(assertionIssuer(noIssuer)).toBeUndefined();
  });
});

describe("the pinned JWKS fetch", () => {
  const ok = (body: string, headers: Record<string, string> = {}) =>
    new Response(body, { status: 200, headers: { "content-type": "application/json", ...headers } });

  it("follows no redirect and hands a non-200 back for jose to refuse", async () => {
    const fetchMock = vi.spyOn(globalThis, "fetch").mockResolvedValue(
      new Response(null, { status: 302, headers: { location: "https://evil.example/jwks.json" } }),
    );

    const response = await cappedJwksFetch(CLIENT.jwksUri, { method: "GET" });

    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBeNull();
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(fetchMock.mock.calls[0]?.[1]).toMatchObject({ redirect: "manual" });
  });

  it("refuses a body declared larger than the cap without reading it", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok("{}", { "content-length": String(JWKS_MAX_BYTES + 1) }));
    await expect(cappedJwksFetch(CLIENT.jwksUri, {})).rejects.toThrow(/larger than allowed/);
  });

  it("stops reading a body that grows past the cap with no length declared", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok("x".repeat(JWKS_MAX_BYTES + 1)));
    await expect(cappedJwksFetch(CLIENT.jwksUri, {})).rejects.toThrow(/larger than allowed/);
  });

  it("returns a body within the cap", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValue(ok('{"keys":[]}'));
    expect(await (await cappedJwksFetch(CLIENT.jwksUri, {})).json()).toEqual({ keys: [] });
  });

  it("fetches only the app's pinned address, once, with this server's User-Agent", async () => {
    const pair = await generateKeyPair("RS256", { extractable: true });
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "rsa", alg: "RS256" };
    const fetchMock = vi.spyOn(globalThis, "fetch").mockImplementation(async () => ok(JSON.stringify({ keys: [jwk] })));
    const token = await new SignJWT({ jti: "pinned" })
      .setProtectedHeader({ alg: "RS256", kid: "rsa" })
      .setIssuer(CLIENT.clientId)
      .setSubject(CLIENT.clientId)
      .setAudience(TOKEN_ENDPOINT)
      .setIssuedAt()
      .setExpirationTime("1m")
      .sign(pair.privateKey);
    const keysFor = pinnedJwks();
    const check = createClientAssertionVerifier({ tokenEndpoint: TOKEN_ENDPOINT, keysFor });

    await check(token, CLIENT);

    expect(keysFor(CLIENT)).toBe(keysFor(CLIENT));
    expect(fetchMock).toHaveBeenCalledTimes(1);
    expect(String(fetchMock.mock.calls[0]?.[0])).toBe(CLIENT.jwksUri);
    expect(new Headers(fetchMock.mock.calls[0]?.[1]?.headers).get("user-agent")).toBe(REMOTE_USER_AGENT);
  });

  it("applies the size cap on the resolver the verifier uses, not only when called directly", async () => {
    // A valid JWKS padded past the cap: jose's own fetch would accept it, so only
    // the capped fetch wired into pinnedJwks can refuse it.
    const pair = await generateKeyPair("RS256", { extractable: true });
    const jwk = { ...(await exportJWK(pair.publicKey)), kid: "rsa", alg: "RS256" };
    const padded = JSON.stringify({ keys: [jwk], padding: "x".repeat(JWKS_MAX_BYTES) });
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => ok(padded));
    const token = await new SignJWT({ jti: "padded" })
      .setProtectedHeader({ alg: "RS256", kid: "rsa" })
      .setIssuer(CLIENT.clientId)
      .setSubject(CLIENT.clientId)
      .setAudience(TOKEN_ENDPOINT)
      .setIssuedAt()
      .setExpirationTime("1m")
      .sign(pair.privateKey);
    const check = createClientAssertionVerifier({ tokenEndpoint: TOKEN_ENDPOINT, keysFor: pinnedJwks() });

    await expect(check(token, CLIENT)).rejects.toThrow(/larger than allowed/);
  });
});

describe("loading the state key from SSM", () => {
  it("does nothing when no parameter is named", async () => {
    const read = vi.fn();
    await stateKeyLoader(undefined, read)();
    await stateKeyLoader("  ", read)();
    expect(read).not.toHaveBeenCalled();
  });

  it("reads once and keeps the key", async () => {
    const read = vi.fn(async () => KEY);
    const load = stateKeyLoader("/cogdepot/staging/mcp_oauth_state_key", read);
    await load();
    await load();
    expect(read).toHaveBeenCalledTimes(1);
    expect(oauthStateKey()).toBe(KEY);
  });

  it("treats the placeholder as no key, without retrying, and says so without the value", async () => {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    const read = vi.fn(async () => "PLACEHOLDER_SET_MANUALLY");
    const load = stateKeyLoader("/p", read);
    await load();
    await load();
    expect(oauthStateKey()).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("parameter /p holds no usable key");
    expect(writes[0]).not.toContain("PLACEHOLDER_SET_MANUALLY");
  });

  it("logs nothing when the key it reads is usable", async () => {
    const write = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    await stateKeyLoader("/p", async () => KEY)();
    expect(write).not.toHaveBeenCalled();
  });

  it("never throws on a failed read, logs the name and not a value, and retries after a pause", async () => {
    let clock = 0;
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    const read = vi
      .fn<(name: string) => Promise<string | undefined>>()
      .mockRejectedValueOnce(Object.assign(new Error("not authorized on arn:aws:ssm:secret"), { name: "AccessDeniedException" }))
      .mockResolvedValueOnce(KEY);
    const load = stateKeyLoader("/cogdepot/production/mcp_oauth_state_key", read, () => clock);

    await expect(load()).resolves.toBeUndefined();
    expect(oauthStateKey()).toBeUndefined();
    await load();
    expect(read).toHaveBeenCalledTimes(1);
    clock = STATE_KEY_RETRY_MS;
    await load();

    expect(oauthStateKey()).toBe(KEY);
    expect(writes.join("")).toContain("/cogdepot/production/mcp_oauth_state_key (AccessDeniedException)");
    expect(writes.join("")).not.toContain("arn:aws");
  });

  it("reads the parameter decrypted", async () => {
    const send = vi.fn(async () => ({ Parameter: { Value: KEY } }));
    expect(await readStateKeyParameter("/p", { send })).toBe(KEY);
    expect(send.mock.calls[0]?.[0].input).toEqual({ Name: "/p", WithDecryption: true });
  });
});

describe("ChatGPT's client secret", () => {
  // A fixture, not entropy: nothing here looks like a real credential.
  const SECRET = "chatgpt-client-secret-fixture";

  it.each([
    ["unset", undefined],
    ["empty", ""],
    ["blank", "  \n"],
    ["the Terraform placeholder", "PLACEHOLDER_SET_MANUALLY"],
    ["the placeholder with a trailing newline", "PLACEHOLDER_SET_MANUALLY\n"],
  ])("is no secret when %s, which leaves ChatGPT's client unusable", (_, raw) => {
    expect(normalizeChatGptClientSecret(raw)).toBeUndefined();
    setOAuthChatGptClientSecret(SECRET);
    setOAuthChatGptClientSecret(raw);
    expect(oauthChatGptClientSecret()).toBeUndefined();
  });

  it("is kept, trimmed, with no minimum length of its own", () => {
    setOAuthChatGptClientSecret(`  ${SECRET}\n`);
    expect(oauthChatGptClientSecret()).toBe(SECRET);
    setOAuthChatGptClientSecret("x");
    expect(oauthChatGptClientSecret()).toBe("x");
  });

  it("is forgotten by the test reset, and is a different thing from the state key", () => {
    setOAuthChatGptClientSecret(SECRET);
    expect(oauthStateKey()).toBeUndefined();
    setOAuthStateKey(KEY);
    resetOAuthChatGptClientSecretForTesting();
    expect(oauthChatGptClientSecret()).toBeUndefined();
    expect(oauthStateKey()).toBe(KEY);
  });
});

describe("the Cognito client an allowlisted app signs in as", () => {
  const [claude, chatgpt] = ALLOWLISTED_CLIENTS;
  if (!claude || !chatgpt) throw new Error("the allowlist is expected to hold Claude and ChatGPT");
  const SECRET = "chatgpt-client-secret-fixture";
  const ids = { publicClientId: "the-public-app-client", chatgptClientId: "the-chatgpt-app-client" };

  it("maps Claude to the public client, with no secret, whatever ChatGPT's client is", () => {
    for (const chatgptClientId of [ids.chatgptClientId, undefined]) {
      for (const secret of [SECRET, undefined]) {
        expect(cognitoClientFor(claude, { ...ids, chatgptClientId }, secret)).toStrictEqual({
          status: "ready",
          clientId: ids.publicClientId,
        });
      }
    }
  });

  it("maps ChatGPT to its own client and secret", () => {
    expect(cognitoClientFor(chatgpt, ids, SECRET)).toStrictEqual({
      status: "ready",
      clientId: ids.chatgptClientId,
      secret: SECRET,
    });
  });

  it("refuses ChatGPT as not configured when its client has no id, never mapping it to the public client", () => {
    for (const secret of [SECRET, undefined]) {
      expect(cognitoClientFor(chatgpt, { ...ids, chatgptClientId: undefined }, secret)).toStrictEqual({
        status: "not_configured",
      });
    }
  });

  it("refuses ChatGPT as unavailable when its id is set and its secret is not loaded", () => {
    expect(cognitoClientFor(chatgpt, ids, undefined)).toStrictEqual({ status: "secret_unavailable" });
  });

  it("builds client_secret_basic as base64 of id:secret, from the pair it is given", () => {
    const header = basicClientCredential("an-id", "a-secret");
    expect(header).toBe(`Basic ${Buffer.from("an-id:a-secret").toString("base64")}`);
    expect(Buffer.from(header.slice("Basic ".length), "base64").toString()).toBe("an-id:a-secret");
  });
});

describe("loading ChatGPT's client secret from SSM", () => {
  const SECRET = "chatgpt-client-secret-fixture";
  const NAME = "/cogdepot/production/cognito_agent_chatgpt_client_secret";

  function captureStderr(): string[] {
    const writes: string[] = [];
    vi.spyOn(process.stderr, "write").mockImplementation((chunk) => {
      writes.push(String(chunk));
      return true;
    });
    return writes;
  }

  it("does nothing when no parameter is named", async () => {
    const read = vi.fn();
    await chatGptSecretLoader(undefined, read)();
    await chatGptSecretLoader("  ", read)();
    expect(read).not.toHaveBeenCalled();
    expect(oauthChatGptClientSecret()).toBeUndefined();
  });

  it("reads once, keeps the secret for the container's life, and logs nothing", async () => {
    const writes = captureStderr();
    const read = vi.fn(async () => SECRET);
    const load = chatGptSecretLoader(NAME, read);

    await load();
    await load();

    expect(read).toHaveBeenCalledTimes(1);
    expect(read).toHaveBeenCalledWith(NAME);
    expect(oauthChatGptClientSecret()).toBe(SECRET);
    expect(writes).toEqual([]);
  });

  it("treats the placeholder as no secret, without retrying, and says so without the value", async () => {
    const writes = captureStderr();
    const read = vi.fn(async () => "PLACEHOLDER_SET_MANUALLY");
    const load = chatGptSecretLoader("/p", read);

    await load();
    await load();

    expect(oauthChatGptClientSecret()).toBeUndefined();
    expect(read).toHaveBeenCalledTimes(1);
    expect(writes).toHaveLength(1);
    expect(writes[0]).toContain("parameter /p holds no usable secret");
    expect(writes[0]).not.toContain("PLACEHOLDER_SET_MANUALLY");
  });

  it("never throws on a failed read, logs the name and the error's name only, and retries after a pause", async () => {
    let clock = 0;
    const writes = captureStderr();
    const read = vi
      .fn<(name: string) => Promise<string | undefined>>()
      .mockRejectedValueOnce(
        Object.assign(new Error(`not authorized to read ${SECRET} on arn:aws:ssm:secret`), {
          name: "AccessDeniedException",
        }),
      )
      .mockResolvedValueOnce(SECRET);
    const load = chatGptSecretLoader(NAME, read, () => clock);

    await expect(load()).resolves.toBeUndefined();
    expect(oauthChatGptClientSecret()).toBeUndefined();
    await load();
    expect(read).toHaveBeenCalledTimes(1);
    clock = PARAMETER_RETRY_MS;
    await load();

    expect(oauthChatGptClientSecret()).toBe(SECRET);
    const logged = writes.join("");
    expect(logged).toContain(`${NAME} (AccessDeniedException)`);
    // The error's message is never written: it can carry the value or an ARN.
    expect(logged).not.toContain("arn:aws");
    expect(logged).not.toContain("not authorized");
    expect(logged).not.toContain(SECRET);
  });

  it("names an error that is not an Error without writing it", async () => {
    const writes = captureStderr();
    await chatGptSecretLoader(NAME, async () => Promise.reject(SECRET))();
    expect(writes.join("")).toContain("(unknown error)");
    expect(writes.join("")).not.toContain(SECRET);
  });

  it("does not disturb the state key's load, and is not disturbed by it", async () => {
    const writes = captureStderr();
    const failing = stateKeyLoader("/state", async () => Promise.reject(new Error("boom")));
    const chatgpt = chatGptSecretLoader(NAME, async () => SECRET);

    await Promise.all([failing(), chatgpt()]);

    expect(oauthStateKey()).toBeUndefined();
    expect(oauthChatGptClientSecret()).toBe(SECRET);
    expect(writes.join("")).toContain("OAuth state key parameter /state");
    expect(writes.join("")).not.toContain(SECRET);

    resetOAuthChatGptClientSecretForTesting();
    const state = stateKeyLoader("/state", async () => KEY);
    const failingChatgpt = chatGptSecretLoader(NAME, async () => Promise.reject(new Error("boom")));
    await Promise.all([state(), failingChatgpt()]);
    expect(oauthStateKey()).toBe(KEY);
    expect(oauthChatGptClientSecret()).toBeUndefined();
  });

  it("reads the parameter decrypted, by the same reader the state key uses", async () => {
    const send = vi.fn(async () => ({ Parameter: { Value: SECRET } }));
    expect(await readChatGptSecretParameter("/p", { send })).toBe(SECRET);
    expect(send.mock.calls[0]?.[0].input).toEqual({ Name: "/p", WithDecryption: true });
    expect(readChatGptSecretParameter).toBe(readStateKeyParameter);
  });
});
