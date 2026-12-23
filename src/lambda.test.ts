import { afterEach, describe, expect, it, vi } from "vitest";

import { toRequest, toResult } from "./lambda.js";
import { browserBinding, browserBindingMatches, RELAY_BROWSER_COOKIE } from "./oauth-relay.js";

/**
 * The Lambda adapter's two halves, event to Request and Response to result. The
 * rest of the module is the per-container wiring the deploy exercises.
 */
describe("toRequest", () => {
  it("joins the payload 2.0 cookies into the Cookie header the relay callback reads", () => {
    const key = "k".repeat(64);
    const state = "the-signed-state";

    const request = toRequest({
      rawPath: "/oauth/callback",
      rawQueryString: "code=c&state=s",
      headers: { host: "mcp.cogdepot.com" },
      cookies: ["other=1", `${RELAY_BROWSER_COOKIE}=${browserBinding(state, key)}`],
      requestContext: { http: { method: "GET" } },
    });

    expect(request.url).toBe("https://mcp.cogdepot.com/oauth/callback?code=c&state=s");
    expect(request.headers.get("cookie")).toBe(`other=1; ${RELAY_BROWSER_COOKIE}=${browserBinding(state, key)}`);
    expect(browserBindingMatches(request.headers.get("cookie"), state, key)).toBe(true);
  });

  it("carries no Cookie header when the event has no cookies", () => {
    const request = toRequest({
      rawPath: "/oauth/callback",
      headers: { host: "mcp.cogdepot.com" },
      requestContext: { http: { method: "GET" } },
    });

    expect(request.headers.get("cookie")).toBeNull();
  });

  it("carries a POST body as text, decoding a base64-encoded one", async () => {
    const body = '{"jsonrpc":"2.0","id":1,"method":"tools/list"}';
    const plain = toRequest({
      rawPath: "/mcp",
      headers: { host: "mcp.cogdepot.com" },
      body,
      requestContext: { http: { method: "POST" } },
    });
    const encoded = toRequest({
      rawPath: "/mcp",
      headers: { host: "mcp.cogdepot.com" },
      body: Buffer.from(body, "utf8").toString("base64"),
      isBase64Encoded: true,
      requestContext: { http: { method: "POST" } },
    });

    expect(await plain.text()).toBe(body);
    expect(await encoded.text()).toBe(body);
  });

  it("drops a body on a GET, which a Request may not carry", async () => {
    const request = toRequest({
      rawPath: "/mcp",
      headers: { host: "mcp.cogdepot.com" },
      body: "ignored",
      requestContext: { http: { method: "GET" } },
    });

    expect(await request.text()).toBe("");
  });
});

describe("toResult", () => {
  it("carries each Set-Cookie in cookies, not folded into headers", async () => {
    const headers = new Headers({ location: "https://example.test/", "cache-control": "no-store" });
    headers.append("set-cookie", "a=1; Path=/; Secure");
    headers.append("set-cookie", "b=2; Path=/; Secure");

    const result = await toResult(new Response(null, { status: 302, headers }));

    expect(result.statusCode).toBe(302);
    expect(result.cookies).toEqual(["a=1; Path=/; Secure", "b=2; Path=/; Secure"]);
    expect(result.headers).toEqual({ location: "https://example.test/", "cache-control": "no-store" });
    expect(result.body).toBe("");
  });

  it("adds no cookies field to a response that sets none", async () => {
    const result = await toResult(new Response("{}", { status: 200, headers: { "content-type": "application/json" } }));

    expect(result).toEqual({
      statusCode: 200,
      headers: { "content-type": "application/json" },
      body: "{}",
      isBase64Encoded: false,
    });
  });
});

describe("the handler's first-request loads from SSM", () => {
  // The module builds its handler and its two loaders at import, from the
  // environment, so each test sets the environment and imports it afresh against
  // a fake SSM whose reads the test controls.
  const STATE_KEY_PARAM = "/cogdepot/test/mcp_oauth_state_key";
  const SECRET_PARAM = "/cogdepot/test/cognito_agent_chatgpt_client_secret";
  const STATE_KEY = "s".repeat(64);
  const SECRET = "chatgpt-client-secret-fixture";
  const CHATGPT = "https://chatgpt.com/oauth/client.json";
  const COGNITO = {
    authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
    token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
  };

  afterEach(() => {
    vi.doUnmock("@aws-sdk/client-ssm");
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    vi.resetModules();
  });

  /** Imports the Lambda module with a fake SSM; `reads` maps a parameter name to what its read does. */
  async function loadLambda(reads: Record<string, () => Promise<string>>) {
    vi.resetModules();
    const asked: string[] = [];
    vi.doMock("@aws-sdk/client-ssm", () => ({
      GetParameterCommand: class {
        constructor(readonly input: { Name: string }) {}
      },
      SSMClient: class {
        async send(command: { input: { Name: string } }) {
          asked.push(command.input.Name);
          const read = reads[command.input.Name];
          if (!read) throw new Error("no such parameter");
          return { Parameter: { Value: await read() } };
        }
      },
    }));
    for (const [name, value] of Object.entries({
      COGDEPOT_OAUTH_ISSUER: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test",
      COGDEPOT_OAUTH_CLIENT_ID: "agent-client-id",
      COGDEPOT_OAUTH_RESOURCE: "https://mcp.cogdepot.com",
      COGDEPOT_OAUTH_PUBLIC_CLIENT_ID: "the-public-app-client",
      COGDEPOT_OAUTH_CHATGPT_CLIENT_ID: "the-chatgpt-app-client",
      COGDEPOT_OAUTH_STATE_KEY_PARAM: STATE_KEY_PARAM,
      COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET_PARAM: SECRET_PARAM,
      // Cleared, so a value exported in the shell that runs the tests (as a local
      // remote server takes them) cannot stand in for the reads under test.
      COGDEPOT_OAUTH_STATE_KEY: "",
      COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET: "",
      COGDEPOT_STAGE_KEY_PARAM: "",
    })) {
      vi.stubEnv(name, value);
    }
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response(JSON.stringify(COGNITO), { status: 200 }));
    vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    const lambda = await import("./lambda.js");
    const relay = await import("./oauth-relay.js");
    return { handler: lambda.handler, relay, asked };
  }

  const authorize = (clientId: string, redirect: string) => ({
    rawPath: "/oauth/authorize",
    rawQueryString: new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirect,
      code_challenge: "c",
      code_challenge_method: "S256",
    }).toString(),
    headers: { host: "mcp.cogdepot.com" },
    requestContext: { http: { method: "GET" } },
  });
  const chatgptAuthorize = authorize(CHATGPT, "https://chatgpt.com/connector_platform_oauth_redirect");
  const cognitoClient = (location: string | undefined) => new URL(location ?? "").searchParams.get("client_id");

  it("reads the state key and ChatGPT's secret side by side, then signs ChatGPT in as its own client", async () => {
    const release: Array<() => void> = [];
    const pending = (value: string) => () => new Promise<string>((resolve) => release.push(() => resolve(value)));
    const { handler, asked } = await loadLambda({
      [STATE_KEY_PARAM]: pending(STATE_KEY),
      [SECRET_PARAM]: pending(SECRET),
    });

    const answered = handler(chatgptAuthorize);
    await vi.waitFor(() => expect(asked.sort()).toEqual([SECRET_PARAM, STATE_KEY_PARAM]));
    // Both reads are in flight at once: neither waited for the other.
    expect(release).toHaveLength(2);
    release.forEach((resolve) => resolve());
    const result = await answered;

    expect(result.statusCode).toBe(302);
    expect(cognitoClient(result.headers["location"])).toBe("the-chatgpt-app-client");
  });

  it("reads each once, keeping what it read for the container's life", async () => {
    const { handler, asked } = await loadLambda({
      [STATE_KEY_PARAM]: async () => STATE_KEY,
      [SECRET_PARAM]: async () => SECRET,
    });

    await handler(chatgptAuthorize);
    await handler(chatgptAuthorize);

    expect(asked.sort()).toEqual([SECRET_PARAM, STATE_KEY_PARAM]);
  });

  it("does not let a failed state key read take ChatGPT's secret down, or fail the request", async () => {
    const { handler, relay } = await loadLambda({
      [STATE_KEY_PARAM]: async () => Promise.reject(Object.assign(new Error("denied"), { name: "AccessDeniedException" })),
      [SECRET_PARAM]: async () => SECRET,
    });

    const result = await handler(chatgptAuthorize);

    // Relay mode is off without its key, so the request goes to Cognito as sent;
    // the secret loaded all the same.
    expect(result.statusCode).toBe(302);
    expect(cognitoClient(result.headers["location"])).toBe(CHATGPT);
    expect(relay.oauthStateKey()).toBeUndefined();
    expect(relay.oauthChatGptClientSecret()).toBe(SECRET);
  });

  it("does not let a failed secret read take the state key down, and refuses ChatGPT as temporarily unavailable", async () => {
    const { handler, relay } = await loadLambda({
      [STATE_KEY_PARAM]: async () => STATE_KEY,
      [SECRET_PARAM]: async () => Promise.reject(Object.assign(new Error("denied"), { name: "AccessDeniedException" })),
    });

    const refused = await handler(chatgptAuthorize);
    const claude = await handler(
      authorize("https://claude.ai/oauth/mcp-oauth-client-metadata", "https://claude.ai/api/mcp/auth_callback"),
    );

    expect(refused.statusCode).toBe(503);
    expect(JSON.parse(refused.body)["error"]).toBe("temporarily_unavailable");
    expect(relay.oauthStateKey()).toBe(STATE_KEY);
    expect(relay.oauthChatGptClientSecret()).toBeUndefined();
    // Claude is unaffected.
    expect(claude.statusCode).toBe(302);
    expect(cognitoClient(claude.headers["location"])).toBe("the-public-app-client");
  });
});
