import { describe, expect, it, beforeAll } from "vitest";
import {
  SignJWT,
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  type JWK,
  type JWTVerifyGetKey,
} from "jose";

import {
  ALLOWLISTED_CLIENTS,
  InvalidOAuthConfigError,
  allowlistedClient,
  authorizationServerMetadata,
  createCognitoVerifier,
  protectedResourceMetadata,
  resolveOAuthConfig,
  type OAuthConfig,
} from "./oauth.js";

/**
 * The Phase 2 OAuth components, exercised fully offline.
 *
 * A generated RSA key pair stands in for Cognito's signing key: tokens are
 * signed here, served through a local JWKS, and verified - so every accept and
 * reject path is covered without a live authorization server. The claims mirror
 * a real Cognito access token, including the two that trip up a naive verifier:
 * there is no `aud`, and the binding is `client_id` + `token_use`.
 */

const ISSUER = "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Example";
const CLIENT_ID = "the-mcp-app-client";
const KID = "test-key-1";

const CONFIG: OAuthConfig = {
  issuer: ISSUER,
  clientId: CLIENT_ID,
  resource: "https://mcp.cogdepot.com/",
  scopes: ["cogdepot/read", "cogdepot/trade:negotiate"],
  requireSignIn: false,
};

let privateKey: CryptoKey;
let getKey: JWTVerifyGetKey;
/** A second key never placed in the JWKS, for the bad-signature case. */
let strangerKey: CryptoKey;

beforeAll(async () => {
  const pair = await generateKeyPair("RS256", { extractable: true });
  privateKey = pair.privateKey;
  const publicJwk: JWK = { ...(await exportJWK(pair.publicKey)), kid: KID, alg: "RS256", use: "sig" };
  getKey = createLocalJWKSet({ keys: [publicJwk] });

  const stranger = await generateKeyPair("RS256", { extractable: true });
  strangerKey = stranger.privateKey;
});

/** Signs an access-token-shaped JWT, letting each test override claims. */
async function accessToken(
  overrides: Record<string, unknown> = {},
  options: { key?: CryptoKey; issuer?: string; expired?: boolean } = {},
): Promise<string> {
  const jwt = new SignJWT({
    token_use: "access",
    client_id: CLIENT_ID,
    scope: "cogdepot/read cogdepot/trade:negotiate",
    username: "agent-007",
    ...overrides,
  })
    .setProtectedHeader({ alg: "RS256", kid: KID })
    .setSubject("sub-abc")
    .setIssuedAt()
    .setIssuer(options.issuer ?? ISSUER)
    .setExpirationTime(options.expired ? "-1h" : "1h");
  return jwt.sign(options.key ?? privateKey);
}

describe("resolveOAuthConfig", () => {
  it("returns undefined when nothing is set, so OAuth stays opt-in", () => {
    expect(resolveOAuthConfig({})).toBeUndefined();
  });

  it("throws when only some fields are set - a half-configured authority", () => {
    expect(() => resolveOAuthConfig({ issuer: ISSUER })).toThrow(InvalidOAuthConfigError);
    expect(() => resolveOAuthConfig({ issuer: ISSUER, clientId: CLIENT_ID })).toThrow(
      InvalidOAuthConfigError,
    );
  });

  it("rejects a non-https issuer", () => {
    expect(() =>
      resolveOAuthConfig({ issuer: "http://example.com", clientId: CLIENT_ID, resource: "https://m/" }),
    ).toThrow(/https/i);
  });

  it("rejects an issuer that is not a URL at all", () => {
    expect(() =>
      resolveOAuthConfig({ issuer: "not a url", clientId: CLIENT_ID, resource: "https://m/" }),
    ).toThrow(/not a valid URL/i);
  });

  it("returns a config when all fields are valid", () => {
    const config = resolveOAuthConfig({
      issuer: ISSUER,
      clientId: CLIENT_ID,
      resource: "https://mcp.cogdepot.com/",
      scopes: ["cogdepot/read"],
    });
    expect(config?.issuer).toBe(ISSUER);
    expect(config?.scopes).toEqual(["cogdepot/read"]);
  });
});

describe("protectedResourceMetadata", () => {
  it("points the client at this server's own authorization-server metadata, not Cognito directly", () => {
    const doc = protectedResourceMetadata(CONFIG);
    expect(doc["resource"]).toBe(CONFIG.resource);
    // This server's resource URL, so the client fetches OUR corrected AS document
    // rather than Cognito's, which omits the S256 PKCE advertisement.
    expect(doc["authorization_servers"]).toEqual([CONFIG.resource]);
    expect(doc["scopes_supported"]).toEqual(CONFIG.scopes);
    expect(doc["bearer_methods_supported"]).toEqual(["header"]);
  });
});

describe("authorizationServerMetadata", () => {
  // A trimmed copy of a real Cognito OpenID discovery document - notably WITHOUT
  // code_challenge_methods_supported, and with Cognito's own issuer and default
  // scopes, which are exactly the fields this proxy has to correct.
  const upstream = {
    issuer: ISSUER,
    authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
    token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    jwks_uri: `${ISSUER}/.well-known/jwks.json`,
    response_types_supported: ["code", "token"],
    scopes_supported: ["openid", "email", "phone", "profile"],
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
  };

  it("adds the S256 advertisement Cognito omits", () => {
    const doc = authorizationServerMetadata(CONFIG, upstream);
    expect(doc["code_challenge_methods_supported"]).toEqual(["S256"]);
  });

  it("re-homes the issuer to this server so the document matches the URL it is served from", () => {
    const doc = authorizationServerMetadata(CONFIG, upstream);
    expect(doc["issuer"]).toBe(CONFIG.resource);
  });

  it("advertises the resource server's own scopes, not Cognito's defaults", () => {
    const doc = authorizationServerMetadata(CONFIG, upstream);
    expect(doc["scopes_supported"]).toEqual(CONFIG.scopes);
  });

  it("re-homes the authorize and token endpoints onto this server so they share the issuer's origin", () => {
    // A strict client expects the endpoints on the same origin as the issuer; the
    // proxied paths route back to Cognito. The trailing slash on CONFIG.resource
    // must not double up.
    const doc = authorizationServerMetadata(CONFIG, upstream);
    expect(doc["authorization_endpoint"]).toBe("https://mcp.cogdepot.com/oauth/authorize");
    expect(doc["token_endpoint"]).toBe("https://mcp.cogdepot.com/oauth/token");
  });

  it("states the grant types explicitly and passes the signing keys through as Cognito's", () => {
    const doc = authorizationServerMetadata(CONFIG, upstream);
    expect(doc["grant_types_supported"]).toEqual(["authorization_code", "refresh_token"]);
    // jwks stays Cognito's - the tokens are Cognito's and carry Cognito's iss.
    expect(doc["jwks_uri"]).toBe(upstream.jwks_uri);
  });
});

describe("createCognitoVerifier", () => {
  it("accepts a valid access token and returns its scopes and expiry", async () => {
    const verifier = createCognitoVerifier(CONFIG, getKey);
    const info = await verifier.verifyAccessToken(await accessToken());

    expect(info.clientId).toBe(CLIENT_ID);
    expect(info.scopes).toEqual(["cogdepot/read", "cogdepot/trade:negotiate"]);
    // Always set from exp - the middleware rejects an AuthInfo with no expiry.
    expect(typeof info.expiresAt).toBe("number");
    expect(info.extra).toMatchObject({ sub: "sub-abc", username: "agent-007" });
  });

  it("rejects a token issued for a different client - the binding that stands in for aud", async () => {
    const verifier = createCognitoVerifier(CONFIG, getKey);
    await expect(
      verifier.verifyAccessToken(await accessToken({ client_id: "someone-elses-client" })),
    ).rejects.toThrow(/different client/i);
  });

  it("rejects an id token presented as an access token", async () => {
    const verifier = createCognitoVerifier(CONFIG, getKey);
    await expect(
      verifier.verifyAccessToken(await accessToken({ token_use: "id" })),
    ).rejects.toThrow(/access token/i);
  });

  it("rejects a token from a different issuer", async () => {
    const verifier = createCognitoVerifier(CONFIG, getKey);
    await expect(
      verifier.verifyAccessToken(await accessToken({}, { issuer: "https://evil.example.com/pool" })),
    ).rejects.toThrow();
  });

  it("rejects an expired token", async () => {
    const verifier = createCognitoVerifier(CONFIG, getKey);
    await expect(
      verifier.verifyAccessToken(await accessToken({}, { expired: true })),
    ).rejects.toThrow();
  });

  it("rejects a token signed by a key not in the JWKS", async () => {
    const verifier = createCognitoVerifier(CONFIG, getKey);
    await expect(
      verifier.verifyAccessToken(await accessToken({}, { key: strangerKey })),
    ).rejects.toThrow();
  });

  it("treats a token with no scope claim as no scopes, not an error", async () => {
    const verifier = createCognitoVerifier(CONFIG, getKey);
    const info = await verifier.verifyAccessToken(await accessToken({ scope: undefined }));
    expect(info.scopes).toEqual([]);
  });

  it("omits absent optional claims from extra rather than carrying undefined", async () => {
    const verifier = createCognitoVerifier(CONFIG, getKey);
    // A token with a non-string username and no sub-derived extra: the optional
    // fields are dropped, not set to undefined.
    const info = await verifier.verifyAccessToken(
      await accessToken({ username: 42 }),
    );
    expect(info.extra).not.toHaveProperty("username");
    expect(info.extra).toMatchObject({ sub: "sub-abc" });
  });
});

describe("the published-identity allowlist", () => {
  const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
  const PUBLIC_CLIENT_ID = "the-public-app-client";
  const WITH_PUBLIC: OAuthConfig = { ...CONFIG, publicClientId: PUBLIC_CLIENT_ID };

  const upstream = {
    issuer: ISSUER,
    authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
    token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    jwks_uri: `${ISSUER}/.well-known/jwks.json`,
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
  };

  it("pins the two published documents as read on 2026-12-13, and nothing else", () => {
    expect(ALLOWLISTED_CLIENTS).toEqual([
      {
        clientId: CLAUDE,
        redirectUris: ["https://claude.ai/api/mcp/auth_callback"],
        tokenEndpointAuthMethod: "none",
      },
      {
        clientId: "https://chatgpt.com/oauth/client.json",
        redirectUris: ["https://chatgpt.com/connector_platform_oauth_redirect"],
        tokenEndpointAuthMethod: "private_key_jwt",
        jwksUri: "https://chatgpt.com/oauth/jwks.json",
      },
    ]);
  });

  it("finds each app by its exact client id", () => {
    expect(allowlistedClient("https://chatgpt.com/oauth/client.json")?.tokenEndpointAuthMethod).toBe(
      "private_key_jwt",
    );
    expect(allowlistedClient(CLAUDE)?.tokenEndpointAuthMethod).toBe("none");
  });

  it("advertises the iss parameter, private_key_jwt and its algorithms only in relay mode", () => {
    const relayDoc = authorizationServerMetadata(WITH_PUBLIC, upstream, true);
    expect(relayDoc["authorization_response_iss_parameter_supported"]).toBe(true);
    expect(relayDoc["token_endpoint_auth_methods_supported"]).toEqual([
      "client_secret_basic",
      "client_secret_post",
      "none",
      "private_key_jwt",
    ]);
    expect(relayDoc["token_endpoint_auth_signing_alg_values_supported"]).toEqual(["RS256", "ES256"]);

    expect(relayDoc["client_id_metadata_document_supported"]).toBe(true);
    // A public client id without a state key turns nothing on: the allowlist is off.
    expect(authorizationServerMetadata(WITH_PUBLIC, upstream)).toStrictEqual(
      authorizationServerMetadata(CONFIG, upstream),
    );
    // Relay mode needs a public client id; without one the document is the old one.
    expect(authorizationServerMetadata(CONFIG, upstream, true)).toStrictEqual(
      authorizationServerMetadata(CONFIG, upstream),
    );
  });

  it("matches a client id as an exact string only", () => {
    expect(allowlistedClient(CLAUDE)?.clientId).toBe(CLAUDE);
    for (const near of [`${CLAUDE}/`, CLAUDE.toUpperCase(), "https://claude.ai/oauth", "", null, undefined]) {
      expect(allowlistedClient(near), String(near)).toBeUndefined();
    }
  });

  describe("resolveOAuthConfig", () => {
    const BASE = { issuer: ISSUER, clientId: CLIENT_ID, resource: "https://mcp.cogdepot.com/" };

    it("carries a public client id when one is set, trimmed", () => {
      expect(resolveOAuthConfig({ ...BASE, publicClientId: `  ${PUBLIC_CLIENT_ID}\n` })?.publicClientId).toBe(
        PUBLIC_CLIENT_ID,
      );
    });

    it("resolves to exactly the old configuration when it is unset or blank", () => {
      const expected = { ...BASE, scopes: [], requireSignIn: false };
      expect(resolveOAuthConfig(BASE)).toEqual(expected);
      expect(resolveOAuthConfig({ ...BASE, publicClientId: "  " })).toStrictEqual(expected);
      expect(resolveOAuthConfig({ ...BASE, publicClientId: undefined })).toStrictEqual(expected);
    });

    it("refuses a public client id with no OAuth to relay it through", () => {
      expect(() => resolveOAuthConfig({ publicClientId: PUBLIC_CLIENT_ID })).toThrow(
        /public client id is set but OAuth is not configured/,
      );
    });
  });

  describe("authorizationServerMetadata", () => {
    it("is exactly the pre-allowlist document when no public client id is configured", () => {
      expect(authorizationServerMetadata(CONFIG, upstream)).toStrictEqual({
        ...upstream,
        issuer: CONFIG.resource,
        authorization_endpoint: "https://mcp.cogdepot.com/oauth/authorize",
        token_endpoint: "https://mcp.cogdepot.com/oauth/token",
        scopes_supported: CONFIG.scopes,
        grant_types_supported: ["authorization_code", "refresh_token"],
        code_challenge_methods_supported: ["S256"],
      });
    });

    it("advertises both signals Claude checks in relay mode", () => {
      const doc = authorizationServerMetadata(WITH_PUBLIC, upstream, true);
      expect(doc["client_id_metadata_document_supported"]).toBe(true);
      expect(doc["token_endpoint_auth_methods_supported"]).toEqual([
        "client_secret_basic",
        "client_secret_post",
        "none",
        "private_key_jwt",
      ]);
      // Upstream's own list is not mutated.
      expect(upstream.token_endpoint_auth_methods_supported).toEqual(["client_secret_basic", "client_secret_post"]);
    });

    it("keeps RFC 8414's default method when upstream states none, and never lists none twice", () => {
      const { token_endpoint_auth_methods_supported: _omitted, ...withoutMethods } = upstream;
      expect(
        authorizationServerMetadata(WITH_PUBLIC, withoutMethods, true)["token_endpoint_auth_methods_supported"],
      ).toEqual(["client_secret_basic", "none", "private_key_jwt"]);
      expect(
        authorizationServerMetadata(
          WITH_PUBLIC,
          { ...upstream, token_endpoint_auth_methods_supported: ["none", 7, "client_secret_basic"] },
          true,
        )["token_endpoint_auth_methods_supported"],
      ).toEqual(["none", "client_secret_basic", "private_key_jwt"]);
    });
  });

  describe("createCognitoVerifier", () => {
    it("accepts a token issued to the public client when it is configured, and reports that client", async () => {
      const verifier = createCognitoVerifier(WITH_PUBLIC, getKey);
      const info = await verifier.verifyAccessToken(await accessToken({ client_id: PUBLIC_CLIENT_ID }));
      expect(info.clientId).toBe(PUBLIC_CLIENT_ID);
    });

    it("still accepts the confidential client's token alongside it", async () => {
      const verifier = createCognitoVerifier(WITH_PUBLIC, getKey);
      expect((await verifier.verifyAccessToken(await accessToken())).clientId).toBe(CLIENT_ID);
    });

    it("refuses the public client's token where none is configured", async () => {
      const verifier = createCognitoVerifier(CONFIG, getKey);
      await expect(
        verifier.verifyAccessToken(await accessToken({ client_id: PUBLIC_CLIENT_ID })),
      ).rejects.toThrow(/different client/i);
    });

    it("refuses a token with no client_id claim, configured or not", async () => {
      for (const config of [CONFIG, WITH_PUBLIC]) {
        const verifier = createCognitoVerifier(config, getKey);
        await expect(
          verifier.verifyAccessToken(await accessToken({ client_id: undefined })),
        ).rejects.toThrow(/different client/i);
      }
    });
  });
});
