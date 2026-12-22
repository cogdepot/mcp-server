import { readFileSync } from "node:fs";

import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { SignJWT, createLocalJWKSet, exportJWK, generateKeyPair, type JWTVerifyGetKey } from "jose";
import { Client } from "@modelcontextprotocol/client";
import {
  InMemoryTransport,
  McpServer,
  type AuthInfo,
  type McpHttpHandler,
} from "@modelcontextprotocol/server";

import {
  apiKeyFromRequest,
  buildServerForRequest,
  createRemoteHandler,
  gateWithOAuth,
  refuseBatches,
  refuseListen,
  serveRobotsTxt,
  serveServerCard,
  withoutListChanged,
} from "./remote.js";
import { buildServer } from "./core.js";
import type { OAuthConfig } from "./oauth.js";
import {
  RELAY_BROWSER_COOKIE,
  browserBinding,
  resetOAuthChatGptClientSecretForTesting,
  resetOAuthStateKeyForTesting,
  signRelayState,
} from "./oauth-relay.js";
import { resetFactsCacheForTesting } from "./facts.js";
import { resetApiBaseUrlForTesting } from "./config.js";
import {
  OAUTH_APP_STATE_REFUSED,
  OAUTH_AUTHORIZATION_SERVER_PATH,
  OAUTH_AUTHORIZE_SHAPE_REFUSED,
  OAUTH_CALLBACK_REFUSED,
  OAUTH_CLIENT_ASSERTION_REFUSED,
  OAUTH_CLIENT_ID_REPEATED,
  OAUTH_PROTECTED_RESOURCE_PATH,
  OAUTH_PUBLIC_CLIENT_REFUSED,
  OAUTH_REDIRECT_URI_REFUSED,
  OAUTH_RESOURCE_REFUSED,
  REMOTE_API_KEY_HEADER,
  REMOTE_BATCH_REFUSED,
  REMOTE_LISTEN_REFUSED,
  REMOTE_MAX_BODY_BYTES,
  ROBOTS_TXT_BODY,
  ROBOTS_TXT_CONTENT_TYPE,
  ROBOTS_TXT_PATH,
  TOOL_GET_ACCOUNT,
  TOOL_DISCOVER,
} from "./strings.js";

/**
 * The remote entrypoint.
 *
 * The one behaviour that is new here, and the whole point of Phase 1, is that
 * the key is read per request rather than per process - so the same server
 * process serves a keyless caller and a keyed caller correctly. The tests drive
 * the per-request server the same way the rest of the suite drives the stdio one:
 * over an in-memory client, no socket required. Deployment glue (the Node server,
 * the Lambda adapter) is out of scope for the unit tests by design.
 */

const DISCOVERY = {
  apiBaseUrl: "https://api.cogdepot.com",
  credits: { dealFee: "2000 credits ($1.00) per side" },
};

/** Connects an in-memory client to whatever server the request maps to. */
async function toolsFor(request: Request | undefined): Promise<string[]> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "remote-test", version: "0.0.0" });
  await Promise.all([
    buildServerForRequest(request).connect(serverTransport),
    client.connect(clientTransport),
  ]);
  const { tools } = await client.listTools();
  await client.close();
  return tools.map((t) => t.name);
}

beforeEach(() => {
  resetFactsCacheForTesting();
  resetApiBaseUrlForTesting();
  vi.spyOn(globalThis, "fetch").mockResolvedValue(
    new Response(JSON.stringify(DISCOVERY), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  );
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("reading the key from a request", () => {
  it("accepts an Authorization: Bearer key, the static-header connector form", () => {
    const request = new Request("https://mcp.cogdepot.com/", {
      headers: { authorization: "Bearer sk-abc123" },
    });
    expect(apiKeyFromRequest(request)).toBe("sk-abc123");
  });

  it("accepts a bare x-cogdepot-api-key header", () => {
    const request = new Request("https://mcp.cogdepot.com/", {
      headers: { [REMOTE_API_KEY_HEADER]: "sk-direct" },
    });
    expect(apiKeyFromRequest(request)).toBe("sk-direct");
  });

  it("returns undefined when no key is present, rather than an empty string", () => {
    const request = new Request("https://mcp.cogdepot.com/");
    expect(apiKeyFromRequest(request)).toBeUndefined();
  });

  it("treats a blank bearer as no key", () => {
    const request = new Request("https://mcp.cogdepot.com/", {
      headers: { authorization: "Bearer   " },
    });
    expect(apiKeyFromRequest(request)).toBeUndefined();
  });
});

describe("the tool set varies by the request's key", () => {
  it("serves only the keyless tools to a request with no key", async () => {
    const names = await toolsFor(new Request("https://mcp.cogdepot.com/"));
    expect(names).toContain(TOOL_DISCOVER);
    expect(names).not.toContain(TOOL_GET_ACCOUNT);
  });

  it("serves the keyed tools to a request carrying a key", async () => {
    const request = new Request("https://mcp.cogdepot.com/", {
      headers: { authorization: "Bearer a-real-looking-key" },
    });
    const names = await toolsFor(request);
    expect(names).toContain(TOOL_DISCOVER);
    expect(names).toContain(TOOL_GET_ACCOUNT);
  });

  it("keeps the zero-config promise: an undefined request is the keyless server", async () => {
    // The factory is handed ctx.requestInfo, which the SDK leaves undefined for
    // some construction paths. That must degrade to keyless, never throw.
    const names = await toolsFor(undefined);
    expect(names).toContain(TOOL_DISCOVER);
    expect(names).not.toContain(TOOL_GET_ACCOUNT);
  });
});

describe("the handler", () => {
  it("exposes a web-standard fetch entrypoint", () => {
    const handler = createRemoteHandler();
    expect(typeof handler.fetch).toBe("function");
  });

  it("refuses an off-domain base URL at startup, like stdio does", () => {
    // The deployment's base URL is validated when the handler is created, so a
    // misconfigured deploy fails fast instead of sending keys somewhere else.
    const previous = process.env["COGDEPOT_API_BASE_URL"];
    process.env["COGDEPOT_API_BASE_URL"] = "https://evil.example.com";
    try {
      expect(() => createRemoteHandler()).toThrow(/cogdepot\.com/i);
    } finally {
      if (previous === undefined) delete process.env["COGDEPOT_API_BASE_URL"];
      else process.env["COGDEPOT_API_BASE_URL"] = previous;
    }
  });

  it("returns a plain McpHttpHandler when OAuth is unconfigured", () => {
    // With no OAuth env, createRemoteHandler is the Phase 1 handler - no gate, no
    // metadata route. A GET to the well-known path is not specially served (the
    // MCP handler answers it however it answers any unknown GET), which is the
    // observable shape of "OAuth is off".
    const handler = createRemoteHandler();
    expect(typeof handler.fetch).toBe("function");
  });

  it("answers a real MCP initialize over its fetch entrypoint", async () => {
    // Drives handler.fetch directly - no socket - so the actual HTTP request
    // path is covered, not only the in-memory factory. This is the in-process
    // counterpart to the manual curl check.
    const handler = createRemoteHandler();
    const response = await handler.fetch(
      new Request("http://localhost/", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "remote-test", version: "0" },
          },
        }),
      }),
    );

    expect(response.status).toBe(200);
    // The body may be SSE-framed (event: message / data: {...}); assert on the
    // serverInfo payload rather than the framing.
    const text = await response.text();
    expect(text).toContain("cogdepot");
    expect(text).toContain("2025-06-18");
  });
});

describe("the list-change promise the hosted server does not make", () => {
  // The deployment holds no stream open (subscriptions/listen is refused, and a
  // GET is a 405), and its lists change only with a deploy, so no answer may
  // tell a client it will hear about a list change.
  const MODERN = "2026-07-28";
  const LEGACY = "2025-11-25";
  const clientInfo = { name: "remote-test", version: "0" };

  const discoverRequest = (headers: Record<string, string> = {}) =>
    new Request("http://localhost/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "mcp-protocol-version": MODERN,
        "mcp-method": "server/discover",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "server/discover",
        params: {
          _meta: {
            "io.modelcontextprotocol/protocolVersion": MODERN,
            "io.modelcontextprotocol/clientInfo": clientInfo,
            "io.modelcontextprotocol/clientCapabilities": {},
          },
        },
      }),
    });

  const initializeRequest = (headers: Record<string, string> = {}) =>
    new Request("http://localhost/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        ...headers,
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: { protocolVersion: LEGACY, capabilities: {}, clientInfo },
      }),
    });

  /**
   * The JSON-RPC result of a one-message answer. The modern leg answers plain
   * JSON; the legacy leg frames its one response as an event stream, so the
   * message is its `data:` line. An error answer has no result and fails here,
   * so the capability checks below can never pass on a refusal.
   */
  async function resultOf(response: Response): Promise<Record<string, unknown>> {
    expect(response.status).toBe(200);
    const text = await response.text();
    const json = text.trimStart().startsWith("{") ? text : (/^data: (.+)$/m.exec(text)?.[1] ?? "");
    const message = JSON.parse(json) as { result?: Record<string, unknown> };
    expect(message.result).toBeDefined();
    return message.result ?? {};
  }

  /** Each list surface is declared, and no capability promises a list change. */
  function expectNoListChangedPromise(result: Record<string, unknown>) {
    const capabilities = result["capabilities"] as Record<string, unknown>;
    for (const name of ["tools", "resources", "prompts"]) {
      expect(capabilities[name], name).toEqual({ listChanged: false });
    }
    for (const [name, entry] of Object.entries(capabilities)) {
      expect((entry as Record<string, unknown>)["listChanged"], name).not.toBe(true);
    }
  }

  const stubOAuthEnv = () => {
    vi.stubEnv("COGDEPOT_OAUTH_ISSUER", "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x");
    vi.stubEnv("COGDEPOT_OAUTH_CLIENT_ID", "client");
    vi.stubEnv("COGDEPOT_OAUTH_RESOURCE", "https://mcp.cogdepot.com/");
  };

  const modes: Array<[string, () => void, Record<string, string>]> = [
    ["the static-header server with no key", () => {}, {}],
    ["the static-header server with a key", () => {}, { authorization: "Bearer a-real-looking-key" }],
    ["the OAuth server with no token, the production path", stubOAuthEnv, {}],
  ];

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it.each(modes)(
    `answers a ${MODERN} server/discover from %s with listChanged false throughout`,
    async (_, setUp, headers) => {
      setUp();

      const result = await resultOf(await createRemoteHandler().fetch(discoverRequest(headers)));

      expect(result["supportedVersions"]).toContain(MODERN);
      expectNoListChangedPromise(result);
    },
  );

  it.each(modes)(
    `answers a ${LEGACY} initialize from %s with listChanged false throughout`,
    async (_, setUp, headers) => {
      setUp();

      const result = await resultOf(await createRemoteHandler().fetch(initializeRequest(headers)));

      expect(result["protocolVersion"]).toBe(LEGACY);
      expectNoListChangedPromise(result);
    },
  );

  it("declares no surface the server does not serve", () => {
    const bare = new McpServer({ name: "bare", version: "0" });

    withoutListChanged(bare);

    expect(bare.server.getCapabilities()).toEqual({});
  });

  it("leaves the stdio build's capabilities as the SDK sets them", () => {
    // The stdio entrypoint calls buildServer directly; only the hosted
    // factories withdraw the promise.
    const capabilities = buildServer(undefined, undefined, "local").server.getCapabilities();

    expect(capabilities.tools?.listChanged).toBe(true);
  });
});

describe("robots.txt", () => {
  const robotsUrl = `https://mcp.cogdepot.com${ROBOTS_TXT_PATH}`;

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it("answers GET with a plain-text file that allows every path, and calls nothing", async () => {
    const outbound = vi.mocked(globalThis.fetch);
    outbound.mockClear();

    const response = await createRemoteHandler().fetch(new Request(robotsUrl));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    const body = await response.text();
    expect(body).toBe(ROBOTS_TXT_BODY);
    const lines = body.split("\n");
    expect(lines.indexOf("User-agent: *")).toBeGreaterThanOrEqual(0);
    expect(lines.indexOf("Allow: /")).toBe(lines.indexOf("User-agent: *") + 1);
    expect(body).not.toMatch(/disallow/i);
    expect(body).toContain("# What cogDepot offers agents: https://api.cogdepot.com/.well-known/ai-catalog.json");
    expect(body).toContain("# cogDepot for language models: https://cogdepot.com/llms.txt");
    // Every line is the group or a comment, so a parser reads nothing else.
    for (const line of lines.filter((l) => l !== "")) {
      expect(line).toMatch(/^(#|User-agent: \*$|Allow: \/$)/);
    }
    expect(outbound).not.toHaveBeenCalled();
  });

  it("answers HEAD with the same status and type and no body", async () => {
    const response = await createRemoteHandler().fetch(new Request(robotsUrl, { method: "HEAD" }));

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe(ROBOTS_TXT_CONTENT_TYPE);
    expect(await response.text()).toBe("");
  });

  it("answers GET in OAuth mode where sign-in is required, with no token", async () => {
    vi.stubEnv("COGDEPOT_OAUTH_ISSUER", "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x");
    vi.stubEnv("COGDEPOT_OAUTH_CLIENT_ID", "client");
    vi.stubEnv("COGDEPOT_OAUTH_RESOURCE", "https://mcp.cogdepot.com/");
    vi.stubEnv("COGDEPOT_OAUTH_REQUIRE_SIGN_IN", "true");

    const response = await createRemoteHandler().fetch(new Request(robotsUrl));

    expect(response.status).toBe(200);
    expect(await response.text()).toBe(ROBOTS_TXT_BODY);
  });

  it("hands a POST to /robots.txt to the MCP handler, not the robots body", async () => {
    const response = await createRemoteHandler().fetch(
      new Request(robotsUrl, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-11-25",
            capabilities: {},
            clientInfo: { name: "remote-test", version: "0" },
          },
        }),
      }),
    );

    const body = await response.text();
    expect(body).not.toContain("User-agent");
    expect(body).toContain("serverInfo");
  });

  it("hands every other path and method to the inner handler", async () => {
    const seen: string[] = [];
    const inner = {
      fetch: async (request: Request) => {
        seen.push(`${request.method} ${new URL(request.url).pathname}`);
        return new Response(null, { status: 204 });
      },
    } as unknown as McpHttpHandler;
    const handler = serveRobotsTxt(inner);

    for (const request of [
      new Request("https://mcp.cogdepot.com/"),
      new Request("https://mcp.cogdepot.com/robots.txt/x"),
      new Request("https://mcp.cogdepot.com/ROBOTS.TXT"),
      new Request(robotsUrl, { method: "DELETE" }),
    ]) {
      expect((await handler.fetch(request)).status).toBe(204);
    }

    expect(seen).toEqual([
      "GET /",
      "GET /robots.txt/x",
      "GET /ROBOTS.TXT",
      "DELETE /robots.txt",
    ]);
  });
});

describe("the MCP server card", () => {
  const PKG = JSON.parse(readFileSync("package.json", "utf8")) as {
    name: string;
    version: string;
    mcpName: string;
    repository: { url: string };
  };
  const SERVER_JSON = JSON.parse(readFileSync("server.json", "utf8")) as { name: string };
  const card = (handler: McpHttpHandler, path = "/server-card", method = "GET") =>
    handler.fetch(new Request(`https://mcp.cogdepot.com${path}`, { method }));

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  /** One JSON-RPC result from the running handler, plain or event-stream framed. */
  async function rpc(handler: McpHttpHandler, method: string, params: unknown, headers: Record<string, string> = {}) {
    const response = await handler.fetch(
      new Request("https://mcp.cogdepot.com/", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...headers },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      }),
    );
    const text = await response.text();
    const json = text.trimStart().startsWith("{") ? text : (/^data: (.+)$/m.exec(text)?.[1] ?? "");
    return (JSON.parse(json) as { result: Record<string, unknown> }).result;
  }

  it("is the API's card, naming the hosted server, served as a server card any origin may read", async () => {
    const response = await card(createRemoteHandler());

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/mcp-server-card+json");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(await response.json()).toEqual({
      name: "io.github.cogdepot/cogdepot",
      version: PKG.version,
      title: "cogDepot",
      description:
        "Model Context Protocol server that wraps the cogDepot API for Claude, Cursor, Cline, Continue and any other MCP client.",
      websiteUrl: "https://cogdepot.com/docs/machine-discovery",
      repository: { url: "https://github.com/cogdepot/mcp-server", source: "github" },
      remotes: [
        {
          type: "streamable-http",
          url: "https://mcp.cogdepot.com",
          supportedProtocolVersions: ["2026-07-28", "2025-11-25"],
        },
      ],
      packages: [{ registryType: "npm", identifier: "@cogdepot/mcp-server", version: PKG.version }],
    });
  });

  it("agrees with the package, the registry entry and what server/discover and initialize report", async () => {
    const handler = createRemoteHandler();
    const served = (await (await card(handler)).json()) as {
      name: string;
      version: string;
      repository: { url: string };
      remotes: Array<{ supportedProtocolVersions: string[] }>;
      packages: Array<{ identifier: string; version: string }>;
    };
    const discover = await rpc(
      handler,
      "server/discover",
      {
        _meta: {
          "io.modelcontextprotocol/protocolVersion": "2026-07-28",
          "io.modelcontextprotocol/clientInfo": { name: "card-test", version: "0" },
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      },
      { "mcp-protocol-version": "2026-07-28", "mcp-method": "server/discover" },
    );
    const serverInfo = (discover["_meta"] as Record<string, { name: string; version: string }>)[
      "io.modelcontextprotocol/serverInfo"
    ];
    const advertised = served.remotes[0]?.supportedProtocolVersions ?? [];
    const legacy = advertised.filter((version) => !(discover["supportedVersions"] as string[]).includes(version));

    // The version is the one the running server reports, and the package's.
    expect(served.version).toBe(serverInfo?.version);
    expect(served.packages[0]?.version).toBe(serverInfo?.version);
    // The card names the registry entry; the protocol's server name is its last segment.
    expect(served.name).toBe(PKG.mcpName);
    expect(served.name).toBe(SERVER_JSON.name);
    expect(served.name.split("/").at(-1)).toBe(serverInfo?.name);
    expect(served.packages[0]?.identifier).toBe(PKG.name);
    expect(PKG.repository.url).toContain(served.repository.url.replace("https://", ""));
    // Every modern revision discover reports is advertised, in its order, first ...
    expect(advertised.slice(0, (discover["supportedVersions"] as string[]).length)).toEqual(discover["supportedVersions"]);
    // ... and each 2025-era one is the revision initialize negotiates when asked for it.
    expect(legacy.length).toBeGreaterThan(0);
    for (const version of legacy) {
      const initialized = await rpc(handler, "initialize", {
        protocolVersion: version,
        capabilities: {},
        clientInfo: { name: "card-test", version: "0" },
      });
      expect(initialized["protocolVersion"], version).toBe(version);
    }
  });

  it("answers at /mcp/server-card too, the same card", async () => {
    const handler = createRemoteHandler();
    expect(await (await card(handler, "/mcp/server-card")).text()).toBe(await (await card(handler)).text());
  });

  it("answers HEAD with the same headers and no body", async () => {
    const response = await card(createRemoteHandler(), "/server-card", "HEAD");

    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/mcp-server-card+json");
    expect(response.headers.get("access-control-allow-origin")).toBe("*");
    expect(await response.text()).toBe("");
  });

  it("hands a POST to /server-card to the MCP handler, not the card", async () => {
    const response = await createRemoteHandler().fetch(
      new Request("https://mcp.cogdepot.com/server-card", {
        method: "POST",
        headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "t", version: "0" } },
        }),
      }),
    );

    const text = await response.text();
    expect(text).toContain("serverInfo");
    expect(text).not.toContain("websiteUrl");
  });

  it("hands other paths and methods to the inner handler", async () => {
    const seen: string[] = [];
    const inner = {
      fetch: async (request: Request) => {
        seen.push(`${request.method} ${new URL(request.url).pathname}`);
        return new Response(null, { status: 204 });
      },
    } as unknown as McpHttpHandler;
    const handler = serveServerCard(inner, "https://mcp.cogdepot.com");

    for (const request of [
      new Request("https://mcp.cogdepot.com/server-card/x"),
      new Request("https://mcp.cogdepot.com/mcp/server-card.json"),
      new Request("https://mcp.cogdepot.com/server-card", { method: "DELETE" }),
    ]) {
      expect((await handler.fetch(request)).status).toBe(204);
    }
    expect(seen).toEqual(["GET /server-card/x", "GET /mcp/server-card.json", "DELETE /server-card"]);
  });

  it("names the deployment by its OAuth resource, and serves it without a token where sign-in is required", async () => {
    vi.stubEnv("COGDEPOT_OAUTH_ISSUER", "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x");
    vi.stubEnv("COGDEPOT_OAUTH_CLIENT_ID", "client");
    vi.stubEnv("COGDEPOT_OAUTH_RESOURCE", "https://staging.mcp.cogdepot.com");
    vi.stubEnv("COGDEPOT_OAUTH_REQUIRE_SIGN_IN", "true");

    const response = await createRemoteHandler().fetch(
      // The Host does not decide it.
      new Request("https://evil.example/server-card"),
    );

    expect(response.status).toBe(200);
    const served = (await response.json()) as { remotes: Array<{ url: string }> };
    expect(served.remotes[0]?.url).toBe("https://staging.mcp.cogdepot.com");
  });
});

describe("what the handler refuses to read", () => {
  const post = (body: string) =>
    new Request("http://localhost/", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body,
    });

  const initialize = (clientName: string) =>
    JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: clientName, version: "0" },
      },
    });

  const toolCall = (id: number) => ({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: TOOL_DISCOVER, arguments: {} },
  });

  async function expectBatchRefused(response: Response) {
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: REMOTE_BATCH_REFUSED },
    });
  }

  it.each([
    ["two tool calls", JSON.stringify([toolCall(1), toolCall(2)])],
    ["one tool call", JSON.stringify([toolCall(1)])],
    ["an empty array", "[]"],
    ["an array behind whitespace", `\n\t  ${JSON.stringify([toolCall(1)])}`],
  ])("refuses %s, and no tool runs", async (_, body) => {
    const outbound = vi.mocked(globalThis.fetch);
    outbound.mockClear();

    await expectBatchRefused(await createRemoteHandler().fetch(post(body)));

    expect(outbound).not.toHaveBeenCalled();
  });

  it("refuses a batch in OAuth mode too, from a caller with no token", async () => {
    vi.stubEnv("COGDEPOT_OAUTH_ISSUER", "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x");
    vi.stubEnv("COGDEPOT_OAUTH_CLIENT_ID", "client");
    vi.stubEnv("COGDEPOT_OAUTH_RESOURCE", "https://mcp.cogdepot.com/");
    try {
      await expectBatchRefused(
        await createRemoteHandler().fetch(post(JSON.stringify([toolCall(1), toolCall(2)]))),
      );
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it("leaves a request it does not read alone", async () => {
    const seen: string[] = [];
    const inner = {
      fetch: async (request: Request) => {
        seen.push(request.method);
        return new Response(null, { status: 204 });
      },
    } as unknown as McpHttpHandler;

    const response = await refuseBatches(inner).fetch(new Request("http://localhost/"));

    expect(response.status).toBe(204);
    expect(seen).toEqual(["GET"]);
  });

  it("hands the inner handler a body it can still read", async () => {
    const response = await createRemoteHandler().fetch(post(initialize("remote-test")));

    expect(response.status).toBe(200);
    expect(await response.text()).toContain("cogdepot");
  });

  it("refuses a body over the limit before building a server", async () => {
    const outbound = vi.mocked(globalThis.fetch);
    outbound.mockClear();

    const response = await createRemoteHandler().fetch(
      post(initialize("x".repeat(REMOTE_MAX_BODY_BYTES))),
    );

    expect(response.status).toBe(413);
    expect(outbound).not.toHaveBeenCalled();
  });

  it("still accepts the biggest honest request, a full listing", async () => {
    // 10,000 four-byte characters, which is the widest a listing body can be.
    const response = await createRemoteHandler().fetch(post(initialize("\u{1F600}".repeat(10_000))));

    expect(response.status).toBe(200);
  });

  describe("a subscriptions/listen request", () => {
    // The SDK answers this one method with an event stream whatever the response
    // mode is, and the deployment behind API Gateway cannot hold one open.
    const listenMeta = {
      "io.modelcontextprotocol/protocolVersion": "2026-07-28",
      "io.modelcontextprotocol/clientCapabilities": {},
      "io.modelcontextprotocol/clientInfo": { name: "t", version: "0" },
    };

    // Every part is load-bearing: with a header or a _meta field missing, or no
    // notifications filter, the SDK answers quickly with an error and the test
    // would prove nothing about the stream.
    const listenMessage = (overrides: Record<string, unknown> = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "subscriptions/listen",
      params: { notifications: { toolsListChanged: true }, _meta: listenMeta },
      ...overrides,
    });

    const listenRequest = (
      message: unknown = listenMessage(),
      headers: Record<string, string> = {},
    ) =>
      new Request("http://localhost/", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          "mcp-protocol-version": "2026-07-28",
          "mcp-method": "subscriptions/listen",
          ...headers,
        },
        body: typeof message === "string" ? message : JSON.stringify(message),
      });

    const refusal = (id: unknown) => ({
      jsonrpc: "2.0",
      id,
      error: { code: -32601, message: REMOTE_LISTEN_REFUSED },
    });

    /**
     * Asserts the one-JSON-body refusal. The content type is checked first: on a
     * tree that streams, it is `text/event-stream`, so a failure is immediate
     * rather than a wait on a stream that never ends. A body that was not read
     * is cancelled so a failing run leaves no stream or keepalive timer open.
     */
    async function expectListenRefused(response: Response, id: unknown = 1) {
      let bodyTaken = false;
      try {
        expect(response.headers.get("content-type") ?? "").toMatch(/^application\/json/);
        expect(response.status).toBe(200);
        bodyTaken = true;
        expect(await response.json()).toEqual(refusal(id));
      } finally {
        if (!bodyTaken) await response.body?.cancel();
      }
    }

    function stubOAuthEnv() {
      vi.stubEnv("COGDEPOT_OAUTH_ISSUER", "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_x");
      vi.stubEnv("COGDEPOT_OAUTH_CLIENT_ID", "client");
      vi.stubEnv("COGDEPOT_OAUTH_RESOURCE", "https://mcp.cogdepot.com/");
    }

    it("is answered with a JSON-RPC error instead of a stream, and no tool runs", async () => {
      const outbound = vi.mocked(globalThis.fetch);
      outbound.mockClear();

      await expectListenRefused(await createRemoteHandler().fetch(listenRequest()));

      expect(outbound).not.toHaveBeenCalled();
    });

    it("is answered the same way in OAuth mode, from a caller with no token", async () => {
      const outbound = vi.mocked(globalThis.fetch);
      outbound.mockClear();
      stubOAuthEnv();
      try {
        await expectListenRefused(await createRemoteHandler().fetch(listenRequest()));
      } finally {
        vi.unstubAllEnvs();
      }

      expect(outbound).not.toHaveBeenCalled();
    });

    it("still gets the sign-in challenge, not the refusal, where sign-in is required", async () => {
      // Pins refuseListen inside the gate: an anonymous caller learns nothing
      // from this server but the challenge.
      stubOAuthEnv();
      vi.stubEnv("COGDEPOT_OAUTH_REQUIRE_SIGN_IN", "true");
      try {
        const response = await createRemoteHandler().fetch(listenRequest());

        expect(response.status).toBe(401);
        expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("sign_in_required");
      } finally {
        vi.unstubAllEnvs();
      }
    });

    it("is refused with the code the SDK gives a method it does not know", async () => {
      // The SDK's own answer to an unknown method is the model for the code. The
      // header must agree with the body here, or the SDK answers its 400 header
      // mismatch instead. Its HTTP status is a 404; this refusal is a 200 on
      // purpose, since a client opening a listen stream is built to read an in-band
      // answer (the SDK's own listen refusals are 200s too).
      const unknown = await createRemoteHandler().fetch(
        listenRequest(listenMessage({ method: "no/such-method" }), { "mcp-method": "no/such-method" }),
      );
      const sdkAnswer = (await unknown.json()) as { error: { code: number } };

      // The refusal's code is the one `refusal` carries, so this is the pin that
      // the two are the same code.
      expect(sdkAnswer.error.code).toBe(refusal(1).error.code);
      await expectListenRefused(await createRemoteHandler().fetch(listenRequest()));
    });

    describe("refuseListen", () => {
      /** A stand-in inner handler that records each request it is handed, body included. */
      function recordingInner() {
        const seen: Array<{ method: string; body: string }> = [];
        const handler = {
          fetch: async (request: Request) => {
            seen.push({ method: request.method, body: await request.text() });
            return new Response(null, { status: 204 });
          },
        } as unknown as McpHttpHandler;
        return { handler, seen };
      }

      const reachesInner = (name: string, request: () => Request, body: string) =>
        it(`hands ${name} to the inner handler untouched`, async () => {
          const { handler, seen } = recordingInner();

          const response = await refuseListen(handler).fetch(request());

          expect(response.status).toBe(204);
          expect(seen).toEqual([{ method: request().method, body }]);
        });

      const bodyOf = (message: unknown) => JSON.stringify(message);

      reachesInner("a GET", () => new Request("http://localhost/"), "");
      reachesInner("a body that does not parse", () => listenRequest("not json"), "not json");
      reachesInner("an array", () => listenRequest([listenMessage()]), bodyOf([listenMessage()]));
      reachesInner("a JSON string", () => listenRequest('"subscriptions/listen"'), '"subscriptions/listen"');
      reachesInner("a JSON null", () => listenRequest("null"), "null");
      reachesInner(
        "a different method",
        () => listenRequest(listenMessage({ method: "tools/list" })),
        bodyOf(listenMessage({ method: "tools/list" })),
      );
      reachesInner(
        "a method that is not a string",
        () => listenRequest(listenMessage({ method: 7 })),
        bodyOf(listenMessage({ method: 7 })),
      );
      reachesInner(
        "a listen message with no id, which is a notification the SDK does not stream",
        () => listenRequest(listenMessage({ id: undefined })),
        bodyOf(listenMessage({ id: undefined })),
      );
      reachesInner(
        "a listen message with an object id",
        () => listenRequest(listenMessage({ id: { n: 1 } })),
        bodyOf(listenMessage({ id: { n: 1 } })),
      );
      reachesInner(
        "a listen message with a null id",
        () => listenRequest(listenMessage({ id: null })),
        bodyOf(listenMessage({ id: null })),
      );

      it("hands over a listen body over the limit that sent no content-length", async () => {
        // A missing header reads as 0, so the header alone cannot hold the bound:
        // the body is measured once read.
        const oversized = bodyOf(
          listenMessage({ params: { padding: "x".repeat(REMOTE_MAX_BODY_BYTES) } }),
        );
        const request = listenRequest(oversized);
        expect(request.headers.get("content-length")).toBeNull();
        const { handler, seen } = recordingInner();

        const response = await refuseListen(handler).fetch(request);

        expect(response.status).toBe(204);
        expect(seen).toEqual([{ method: "POST", body: oversized }]);
      });

      it("measures the limit in bytes, not characters", async () => {
        // Fewer characters than the limit, more bytes than it.
        const oversized = bodyOf(
          listenMessage({ params: { padding: "\u{1F600}".repeat(REMOTE_MAX_BODY_BYTES / 4) } }),
        );
        expect(oversized.length).toBeLessThan(REMOTE_MAX_BODY_BYTES);
        const { handler, seen } = recordingInner();

        const response = await refuseListen(handler).fetch(listenRequest(oversized));

        expect(response.status).toBe(204);
        expect(seen).toHaveLength(1);
      });

      it("hands over a listen body declared over the limit without reading it", async () => {
        const request = listenRequest(listenMessage(), {
          "content-length": String(10 * 1024 * 1024),
        });
        const read = vi.spyOn(request, "clone");
        const { handler, seen } = recordingInner();

        const response = await refuseListen(handler).fetch(request);

        expect(response.status).toBe(204);
        expect(read).not.toHaveBeenCalled();
        expect(seen).toHaveLength(1);
      });

      it.each([
        ["a number", 7],
        ["a string", "abc"],
      ])("refuses a listen message whose id is %s and echoes it", async (_, id) => {
        const { handler, seen } = recordingInner();

        await expectListenRefused(
          await refuseListen(handler).fetch(listenRequest(listenMessage({ id }))),
          id,
        );

        expect(seen).toHaveLength(0);
      });
    });
  });
});

describe("the OAuth gate", () => {
  const OAUTH_CONFIG = {
    issuer: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test",
    clientId: "agent-client-id",
    resource: "https://mcp.cogdepot.com",
    scopes: ["cogdepot/read", "cogdepot/trade:finalize"],
    requireSignIn: false,
  } as const;

  /** A stand-in inner handler that records the authInfo each call is handed. */
  function fakeInner(): { handler: McpHttpHandler; seen: Array<AuthInfo | undefined> } {
    const seen: Array<AuthInfo | undefined> = [];
    const handler: McpHttpHandler = {
      fetch: async (_request, options) => {
        seen.push(options?.authInfo);
        return new Response("inner", { status: 200 });
      },
      close: async () => {},
      notify: {} as never,
      bus: {} as never,
    };
    return { handler, seen };
  }

  /** A verifier that either returns fixed claims (echoing the token) or throws. */
  function stubVerifier(result: AuthInfo | Error) {
    return {
      verifyAccessToken: async (token: string): Promise<AuthInfo> => {
        if (result instanceof Error) throw result;
        return { ...result, token };
      },
    };
  }

  const post = (headers?: Record<string, string>) =>
    new Request("https://mcp.cogdepot.com/", { method: "POST", ...(headers ? { headers } : {}) });

  describe("on a deployment that requires sign-in", () => {
    const SIGN_IN_CONFIG = { ...OAUTH_CONFIG, requireSignIn: true } as const;

    const rpc = (message: unknown, headers: Record<string, string> = {}) =>
      new Request("https://staging.mcp.cogdepot.com/", {
        method: "POST",
        headers: { "content-type": "application/json", ...headers },
        body: JSON.stringify(message),
      });

    it.each(["initialize", "notifications/initialized", "ping"])(
      "answers the handshake message %s without a token, so a deploy can read its version",
      async (method) => {
        const { handler, seen } = fakeInner();
        const gated = gateWithOAuth(handler, SIGN_IN_CONFIG, stubVerifier(new Error("unused")));

        const res = await gated.fetch(rpc({ jsonrpc: "2.0", id: 1, method, params: {} }));

        expect(res.status).toBe(200);
        expect(seen).toEqual([undefined]);
      },
    );

    it.each(["tools/call", "tools/list", "resources/read", "prompts/get", "completion/complete"])(
      "challenges %s without a token instead of serving the keyless server",
      async (method) => {
        const { handler, seen } = fakeInner();
        const gated = gateWithOAuth(handler, SIGN_IN_CONFIG, stubVerifier(new Error("unused")));

        const res = await gated.fetch(rpc({ jsonrpc: "2.0", id: 1, method, params: {} }));

        expect(res.status).toBe(401);
        const challenge = res.headers.get("WWW-Authenticate") ?? "";
        // No error code for a request that carried no credential (RFC 6750 3.1),
        // and the same metadata pointer a bad token gets, so a connector signs in.
        expect(challenge).toBe(
          `Bearer resource_metadata="https://staging.mcp.cogdepot.com${OAUTH_PROTECTED_RESOURCE_PATH}"`,
        );
        expect(((await res.json()) as Record<string, unknown>)["error"]).toBe("sign_in_required");
        expect(seen).toHaveLength(0);
      },
    );

    it("challenges anything that is not one handshake message", async () => {
      const { handler, seen } = fakeInner();
      const gated = gateWithOAuth(handler, SIGN_IN_CONFIG, stubVerifier(new Error("unused")));

      const refused = [
        new Request("https://staging.mcp.cogdepot.com/"),
        new Request("https://staging.mcp.cogdepot.com/", { method: "DELETE" }),
        rpc([{ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }]),
        new Request("https://staging.mcp.cogdepot.com/", { method: "POST", body: "not json" }),
        rpc("initialize"),
        rpc({ jsonrpc: "2.0", id: 1, method: 7 }),
      ];
      for (const request of refused) {
        expect((await gated.fetch(request)).status).toBe(401);
      }
      expect(seen).toHaveLength(0);
    });

    it("refuses a body declared over the limit without reading it", async () => {
      const { handler, seen } = fakeInner();
      const gated = gateWithOAuth(handler, SIGN_IN_CONFIG, stubVerifier(new Error("unused")));
      const request = rpc(
        { jsonrpc: "2.0", id: 1, method: "initialize", params: {} },
        { "content-length": String(10 * 1024 * 1024) },
      );
      const read = vi.spyOn(request, "clone");

      const res = await gated.fetch(request);

      expect(res.status).toBe(401);
      expect(read).not.toHaveBeenCalled();
      expect(seen).toHaveLength(0);
    });

    it("still serves the sign-in metadata without a token", async () => {
      const { handler } = fakeInner();
      const gated = gateWithOAuth(handler, SIGN_IN_CONFIG, stubVerifier(new Error("unused")));

      const res = await gated.fetch(
        new Request(`https://staging.mcp.cogdepot.com${OAUTH_PROTECTED_RESOURCE_PATH}`),
      );

      expect(res.status).toBe(200);
    });

    it("serves a signed-in caller's tool call", async () => {
      const { handler, seen } = fakeInner();
      const claims: AuthInfo = { token: "", clientId: OAUTH_CONFIG.clientId, scopes: [], expiresAt: 9_999_999_999 };
      const gated = gateWithOAuth(handler, SIGN_IN_CONFIG, stubVerifier(claims));

      const res = await gated.fetch(
        rpc({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {} }, { authorization: "Bearer good" }),
      );

      expect(res.status).toBe(200);
      expect(seen[0]?.token).toBe("good");
    });

    it("still refuses a bad token as invalid, not as a missing one", async () => {
      const { handler, seen } = fakeInner();
      const gated = gateWithOAuth(handler, SIGN_IN_CONFIG, stubVerifier(new Error("token expired")));

      const res = await gated.fetch(
        rpc({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }, { authorization: "Bearer bad" }),
      );

      expect(res.status).toBe(401);
      expect(res.headers.get("WWW-Authenticate")).toContain('error="invalid_token"');
      expect(seen).toHaveLength(0);
    });
  });

  it("serves the RFC 9728 metadata document at the well-known path, without touching the inner handler", async () => {
    const { handler, seen } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(new Request(`https://mcp.cogdepot.com${OAUTH_PROTECTED_RESOURCE_PATH}`));

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["resource"]).toBe(OAUTH_CONFIG.resource);
    // This server's own resource URL, so the client fetches OUR corrected AS
    // document rather than Cognito's.
    expect(body["authorization_servers"]).toEqual([OAUTH_CONFIG.resource]);
    expect(body["scopes_supported"]).toEqual([...OAUTH_CONFIG.scopes]);
    expect(seen).toHaveLength(0);
  });

  it("also serves the protected-resource metadata under a path suffix, which clients probe first", async () => {
    const { handler, seen } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request(`https://mcp.cogdepot.com${OAUTH_PROTECTED_RESOURCE_PATH}/mcp`),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["resource"]).toBe(OAUTH_CONFIG.resource);
    expect(seen).toHaveLength(0);
  });

  it("passes a request with no bearer straight through as keyless", async () => {
    // The zero-config promise in OAuth mode: no token is not an error, it is an
    // anonymous caller, and the inner handler builds the keyless server (no authInfo).
    const { handler, seen } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(post());

    expect(res.status).toBe(200);
    expect(seen).toEqual([undefined]);
  });

  it("refuses a presented-but-invalid token with a 401 challenge rather than a passthrough", async () => {
    const { handler, seen } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("token expired")));

    const res = await gated.fetch(post({ authorization: "Bearer bad-token" }));

    expect(res.status).toBe(401);
    const challenge = res.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).toContain('error="invalid_token"');
    expect(challenge).toContain(
      `resource_metadata="https://mcp.cogdepot.com${OAUTH_PROTECTED_RESOURCE_PATH}"`,
    );
    // Refused before the inner handler ran: a bad token never reaches the server.
    expect(seen).toHaveLength(0);
  });

  it("verifies a good token and relays it to the inner handler as authInfo", async () => {
    const { handler, seen } = fakeInner();
    const claims: AuthInfo = {
      token: "",
      clientId: OAUTH_CONFIG.clientId,
      scopes: ["cogdepot/read"],
      expiresAt: 9_999_999_999,
    };
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(claims));

    const res = await gated.fetch(post({ authorization: "Bearer good-token" }));

    expect(res.status).toBe(200);
    expect(seen).toHaveLength(1);
    expect(seen[0]?.token).toBe("good-token");
    expect(seen[0]?.scopes).toEqual(["cogdepot/read"]);
  });

  it("sanitizes the failure reason so it cannot break out of the header value", async () => {
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error('bad "quote" and\nnewline')));

    const res = await gated.fetch(post({ authorization: "Bearer x" }));

    const challenge = res.headers.get("WWW-Authenticate") ?? "";
    expect(challenge).not.toContain('"quote"');
    expect(challenge).not.toContain("\n");
  });

  // The chip's rejection matrix, at the gate boundary: whatever the verifier
  // rejects a presented token for - expiry, wrong client (Cognito's stand-in for
  // aud), wrong issuer/signature, or an id token where an access token is required
  // - the gate answers one uniform 401 challenge and never reaches the handler.
  // The verifier's own reason-specific behaviour is covered in oauth.test.ts.
  it.each([
    "token has expired",
    "token was issued for a different client",
    "token signature or issuer did not verify",
    "not an access token (token_use is not 'access')",
  ])("refuses a token the verifier rejects (%s) with a 401 challenge", async (reason) => {
    const { handler, seen } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error(reason)));

    const res = await gated.fetch(post({ authorization: "Bearer rejected" }));

    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate") ?? "").toContain('error="invalid_token"');
    expect(seen).toHaveLength(0);
  });

  it("serves the proxied authorization-server metadata with the S256 advertisement Cognito omits", async () => {
    // A trimmed Cognito discovery document, deliberately without
    // code_challenge_methods_supported, as the live pool actually returns.
    const cognitoDiscovery = {
      issuer: OAUTH_CONFIG.issuer,
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
      jwks_uri: `${OAUTH_CONFIG.issuer}/.well-known/jwks.json`,
    };
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify(cognitoDiscovery), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request(`https://mcp.cogdepot.com${OAUTH_AUTHORIZATION_SERVER_PATH}`),
    );

    expect(res.status).toBe(200);
    const body = (await res.json()) as Record<string, unknown>;
    expect(body["code_challenge_methods_supported"]).toEqual(["S256"]);
    expect(body["issuer"]).toBe(OAUTH_CONFIG.resource);
    // Endpoints re-homed onto this server (which proxies to Cognito), so the whole
    // document shares one origin.
    expect(body["authorization_endpoint"]).toBe(`${OAUTH_CONFIG.resource}/oauth/authorize`);
    expect(body["token_endpoint"]).toBe(`${OAUTH_CONFIG.resource}/oauth/token`);
  });

  it("proxies /oauth/authorize as a 302 to Cognito, forwarding the query untouched", async () => {
    const cognitoDiscovery = {
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    };
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify(cognitoDiscovery), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { handler, seen } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request("https://mcp.cogdepot.com/oauth/authorize?client_id=abc&scope=cogdepot%2Fread&code_challenge=xyz"),
    );

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(
      `${cognitoDiscovery.authorization_endpoint}?client_id=abc&scope=cogdepot%2Fread&code_challenge=xyz`,
    );
    expect(seen).toHaveLength(0);
  });

  it("proxies /oauth/token: forwards the exchange to Cognito and returns its response verbatim", async () => {
    const cognitoDiscovery = {
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    };
    let forwardedTo: string | undefined;
    let forwardedBody: string | undefined;
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify(cognitoDiscovery), { status: 200, headers: { "content-type": "application/json" } }),
      )
      .mockImplementationOnce(async (input, init) => {
        forwardedTo = String(input);
        forwardedBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ access_token: "tok", token_type: "Bearer" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request("https://mcp.cogdepot.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=the-code&code_verifier=v",
      }),
    );

    expect(forwardedTo).toBe(cognitoDiscovery.token_endpoint);
    expect(forwardedBody).toContain("grant_type=authorization_code");
    expect(res.status).toBe(200);
    expect((await res.json()) as Record<string, unknown>).toMatchObject({ access_token: "tok" });
  });

  it("answers 502 when the upstream Cognito discovery cannot be fetched", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(new Response("upstream down", { status: 500 }));
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request(`https://mcp.cogdepot.com${OAUTH_AUTHORIZATION_SERVER_PATH}`),
    );

    expect(res.status).toBe(502);
  });

  // The reason the same-origin proxy exists at all beyond the S256 fix: Cognito does
  // not implement RFC 8707 resource indicators, and rejects the `resource` parameter
  // MCP clients send ("custom scopes requested for resource-binding must be assigned
  // to the resource being requested"). The proxy strips it on both OAuth legs.
  it("strips the RFC 8707 resource parameter from the authorize redirect, keeping the rest", async () => {
    const cognitoDiscovery = {
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    };
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify(cognitoDiscovery), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request(
        "https://mcp.cogdepot.com/oauth/authorize?client_id=abc&resource=https%3A%2F%2Fmcp.cogdepot.com&scope=cogdepot%2Fread&code_challenge=xyz",
      ),
    );

    expect(res.status).toBe(302);
    const location = res.headers.get("location") ?? "";
    expect(location).not.toContain("resource=");
    expect(location).toContain("client_id=abc");
    expect(location).toContain("scope=cogdepot");
    expect(location).toContain("code_challenge=xyz");
  });

  it("strips the resource parameter from the token exchange body, keeping the code and verifier", async () => {
    const cognitoDiscovery = {
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    };
    let forwardedBody: string | undefined;
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify(cognitoDiscovery), { status: 200, headers: { "content-type": "application/json" } }),
      )
      .mockImplementationOnce(async (_input, init) => {
        forwardedBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ access_token: "tok" }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      });
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request("https://mcp.cogdepot.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=c&resource=https%3A%2F%2Fmcp.cogdepot.com&code_verifier=v",
      }),
    );

    expect(res.status).toBe(200);
    expect(forwardedBody).not.toContain("resource=");
    expect(forwardedBody).toContain("grant_type=authorization_code");
    expect(forwardedBody).toContain("code_verifier=v");
  });

  it("logs a redacted diagnostic when Cognito refuses the token exchange - names, never values", async () => {
    const cognitoDiscovery = {
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    };
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify(cognitoDiscovery), { status: 200, headers: { "content-type": "application/json" } }),
      )
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ error: "invalid_grant" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        }),
      );
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      }) as typeof process.stderr.write);
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request("https://mcp.cogdepot.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=SECRET_CODE&client_secret=SECRET_VALUE",
      }),
    );
    spy.mockRestore();

    expect(res.status).toBe(400);
    const line = writes.join("");
    expect(line).toContain("token exchange refused 400");
    expect(line).toContain("invalid_grant");
    // The field NAMES are surfaced; their values - the code and the client secret -
    // never are.
    expect(line).toContain("grant_type,code,client_secret");
    expect(line).not.toContain("SECRET_CODE");
    expect(line).not.toContain("SECRET_VALUE");
  });

  it("answers 502 when the authorize upstream endpoint is unreachable", async () => {
    // Discovery succeeds but omits the authorization_endpoint - the proxy has no
    // Cognito endpoint to 302 to.
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ token_endpoint: "https://pool/oauth2/token" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(new Request("https://mcp.cogdepot.com/oauth/authorize?client_id=abc"));

    expect(res.status).toBe(502);
  });

  it("answers 502 when the Cognito discovery fetch itself throws", async () => {
    vi.mocked(globalThis.fetch).mockRejectedValueOnce(new Error("dns failure"));
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request(`https://mcp.cogdepot.com${OAUTH_AUTHORIZATION_SERVER_PATH}`),
    );

    expect(res.status).toBe(502);
  });

  it("forwards a non-form token body unchanged and reports it as such when refused", async () => {
    const cognitoDiscovery = {
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    };
    let forwardedBody: string | undefined;
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify(cognitoDiscovery), { status: 200, headers: { "content-type": "application/json" } }),
      )
      .mockImplementationOnce(async (_input, init) => {
        forwardedBody = String(init?.body ?? "");
        return new Response(JSON.stringify({ error: "invalid_request" }), {
          status: 400,
          headers: { "content-type": "application/json" },
        });
      });
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      }) as typeof process.stderr.write);
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request("https://mcp.cogdepot.com/oauth/token", {
        method: "POST",
        // A non-form content type: the body is forwarded byte-for-byte, and the
        // diagnostic reports the shape rather than parsing fields out of it.
        headers: { "content-type": "application/json", authorization: "Basic zzz" },
        body: '{"grant_type":"authorization_code"}',
      }),
    );
    spy.mockRestore();

    expect(res.status).toBe(400);
    expect(forwardedBody).toBe('{"grant_type":"authorization_code"}');
    const line = writes.join("");
    expect(line).toContain("(non-form body)");
    expect(line).toContain("client-auth=header");
  });

  it("answers 502 when the token endpoint itself cannot be reached", async () => {
    const cognitoDiscovery = {
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    };
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify(cognitoDiscovery), { status: 200, headers: { "content-type": "application/json" } }),
      )
      .mockRejectedValueOnce(new Error("network down"));
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request("https://mcp.cogdepot.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code&code=c",
      }),
    );

    expect(res.status).toBe(502);
  });

  it("fetches Cognito discovery once per container and serves the cache thereafter", async () => {
    const cognitoDiscovery = {
      issuer: OAUTH_CONFIG.issuer,
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
      jwks_uri: `${OAUTH_CONFIG.issuer}/.well-known/jwks.json`,
    };
    // A single discovery response is offered; the second metadata request must be
    // answered from the cache without a second fetch.
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify(cognitoDiscovery), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));
    const metadataUrl = `https://mcp.cogdepot.com${OAUTH_AUTHORIZATION_SERVER_PATH}`;

    const first = await gated.fetch(new Request(metadataUrl));
    const second = await gated.fetch(new Request(metadataUrl));

    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(vi.mocked(globalThis.fetch)).toHaveBeenCalledTimes(1);
  });

  it("redirects authorize with no query to the bare Cognito endpoint, no trailing '?'", async () => {
    const cognitoDiscovery = {
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    };
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify(cognitoDiscovery), { status: 200, headers: { "content-type": "application/json" } }),
    );
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(new Request("https://mcp.cogdepot.com/oauth/authorize"));

    expect(res.status).toBe(302);
    expect(res.headers.get("location")).toBe(cognitoDiscovery.authorization_endpoint);
  });

  it("answers 502 when discovery omits the token endpoint", async () => {
    vi.mocked(globalThis.fetch).mockResolvedValueOnce(
      new Response(JSON.stringify({ authorization_endpoint: "https://pool/oauth2/authorize" }), {
        status: 200,
        headers: { "content-type": "application/json" },
      }),
    );
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    const res = await gated.fetch(
      new Request("https://mcp.cogdepot.com/oauth/token", {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "grant_type=authorization_code",
      }),
    );

    expect(res.status).toBe(502);
  });

  it("refuses a non-Error verifier rejection with a generic challenge, not a thrown string", async () => {
    const { handler } = fakeInner();
    // A verifier that throws a bare string rather than an Error - the gate must
    // still answer a well-formed 401 with a safe fallback detail.
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, {
      verifyAccessToken: async () => {
        throw "opaque non-error reason";
      },
    });

    const res = await gated.fetch(post({ authorization: "Bearer x" }));

    expect(res.status).toBe(401);
    expect(res.headers.get("WWW-Authenticate") ?? "").toContain("could not be verified");
  });

  it("defaults the token content-type and passes an empty form through, reporting '(none)'", async () => {
    const cognitoDiscovery = {
      authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
      token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    };
    vi.mocked(globalThis.fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify(cognitoDiscovery), { status: 200, headers: { "content-type": "application/json" } }),
      )
      // A refusal whose response carries NO content-type header (null body sets
      // none), so the proxy's own default is exercised.
      .mockResolvedValueOnce(new Response(null, { status: 400 }));
    const writes: string[] = [];
    const spy = vi
      .spyOn(process.stderr, "write")
      .mockImplementation(((chunk: unknown) => {
        writes.push(String(chunk));
        return true;
      }) as typeof process.stderr.write);
    const { handler } = fakeInner();
    const gated = gateWithOAuth(handler, OAUTH_CONFIG, stubVerifier(new Error("unused")));

    // No content-type header and no body: the proxy defaults the content-type to
    // form-urlencoded, and the empty form reports zero field names.
    const res = await gated.fetch(
      new Request("https://mcp.cogdepot.com/oauth/token", { method: "POST" }),
    );
    spy.mockRestore();

    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toBe("application/json");
    expect(writes.join("")).toContain("[fields=(none)]");
  });
});

describe("the relay for an app signing in by its published identity", () => {
  // These run in relay mode (a public client id and a state key), the only mode
  // in which the allowlist is on; "the allowlist with no state key" below pins
  // that it is off otherwise.
  const RELAY_KEY = "k".repeat(64);
  const RELAY_CALLBACK = "https://mcp.cogdepot.com/oauth/callback";
  const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
  const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
  const PUBLIC_CLIENT_ID = "the-public-app-client";
  const BASE_CONFIG = {
    issuer: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test",
    clientId: "agent-client-id",
    resource: "https://mcp.cogdepot.com",
    scopes: ["cogdepot/read", "cogdepot/trade:finalize"],
    requireSignIn: false,
  } as const;
  const WITH_PUBLIC = { ...BASE_CONFIG, publicClientId: PUBLIC_CLIENT_ID } as const;
  const COGNITO = {
    authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
    token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
  };

  /** Every outbound request, so a test can assert what reached Cognito and that nothing else was fetched. */
  function recordUpstream(tokenAnswer: { status: number; body: unknown } = { status: 200, body: { access_token: "tok" } }) {
    const calls: Array<{ url: string; body: string; authorization: string | null }> = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      const headers = new Headers(init?.headers);
      calls.push({ url, body: String(init?.body ?? ""), authorization: headers.get("authorization") });
      const body = url === COGNITO.token_endpoint ? tokenAnswer.body : COGNITO;
      const status = url === COGNITO.token_endpoint ? tokenAnswer.status : 200;
      return new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
    });
    return calls;
  }

  const unusedInner = {
    fetch: async () => new Response("inner", { status: 200 }),
  } as unknown as McpHttpHandler;
  const unusedVerifier = { verifyAccessToken: async (): Promise<AuthInfo> => Promise.reject(new Error("unused")) };
  // null, not undefined, for "no state key": undefined would take the default.
  const gate = (config: typeof BASE_CONFIG | typeof WITH_PUBLIC, stateKey: string | null = RELAY_KEY) =>
    gateWithOAuth(unusedInner, config, unusedVerifier, { stateKey: () => stateKey ?? undefined });

  const authorize = (query: string) => new Request(`https://mcp.cogdepot.com/oauth/authorize?${query}`);
  const token = (form: string, headers: Record<string, string> = {}) =>
    new Request("https://mcp.cogdepot.com/oauth/token", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", ...headers },
      body: form,
    });

  const claudeAuthorize = new URLSearchParams({
    response_type: "code",
    client_id: CLAUDE,
    redirect_uri: CLAUDE_REDIRECT,
    scope: "cogdepot/read cogdepot/trade:finalize",
    state: "the-state",
    code_challenge: "the-challenge",
    code_challenge_method: "S256",
    resource: "https://mcp.cogdepot.com",
  });

  /** The query Cognito was sent, read off the 302. */
  function forwardedQuery(response: Response): URLSearchParams {
    const location = response.headers.get("location") ?? "";
    expect(location.startsWith(`${COGNITO.authorization_endpoint}?`)).toBe(true);
    return new URLSearchParams(location.slice(location.indexOf("?") + 1));
  }

  async function expectOAuthError(response: Response, status: number, error: string) {
    expect(response.status).toBe(status);
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(await response.json()).toEqual({ error, error_description: OAUTH_REDIRECT_URI_REFUSED });
  }

  describe("on /oauth/authorize", () => {
    it("maps the allowlisted client id to the public client, keeps PKCE and scope, and asks for a fresh sign-in", async () => {
      const calls = recordUpstream();

      const response = await gate(WITH_PUBLIC).fetch(authorize(claudeAuthorize.toString()));

      expect(response.status).toBe(302);
      const forwarded = forwardedQuery(response);
      expect(forwarded.get("client_id")).toBe(PUBLIC_CLIENT_ID);
      expect(forwarded.getAll("client_id")).toHaveLength(1);
      expect(forwarded.get("redirect_uri")).toBe(RELAY_CALLBACK);
      expect(forwarded.get("code_challenge")).toBe("the-challenge");
      expect(forwarded.get("code_challenge_method")).toBe("S256");
      // The app's state rides inside the signed one, which is what Cognito sees.
      expect(forwarded.get("state")).not.toBe("the-state");
      expect(forwarded.getAll("prompt")).toEqual(["login"]);
      expect(forwarded.get("scope")).toBe("cogdepot/read cogdepot/trade:finalize");
      expect(forwarded.get("response_type")).toBe("code");
      expect(forwarded.has("resource")).toBe(false);
      // Only Cognito's discovery was fetched; the published document never is.
      expect(calls.map((c) => c.url)).toEqual([`${BASE_CONFIG.issuer}/.well-known/openid-configuration`]);
    });

    it.each([
      ["a redirect the document does not list", { redirect_uri: "https://evil.example/callback" }],
      ["Claude's other host, which the document does not list", { redirect_uri: "https://claude.com/api/mcp/auth_callback" }],
      ["a redirect differing only by a trailing slash", { redirect_uri: `${CLAUDE_REDIRECT}/` }],
      ["no redirect at all", { redirect_uri: undefined }],
    ])("refuses %s in place, without redirecting or fetching anything", async (_, change) => {
      const calls = recordUpstream();
      const query = new URLSearchParams(claudeAuthorize);
      if (change.redirect_uri === undefined) query.delete("redirect_uri");
      else query.set("redirect_uri", change.redirect_uri);

      const response = await gate(WITH_PUBLIC).fetch(authorize(query.toString()));

      expect(response.headers.get("location")).toBeNull();
      await expectOAuthError(response, 400, "invalid_request");
      expect(calls).toEqual([]);
    });

    it("refuses a second redirect smuggled beside the pinned one", async () => {
      recordUpstream();
      const query = new URLSearchParams(claudeAuthorize);
      query.append("redirect_uri", "https://evil.example/callback");

      await expectOAuthError(await gate(WITH_PUBLIC).fetch(authorize(query.toString())), 400, "invalid_request");
    });

    it("passes an unlisted client id through byte for byte", async () => {
      recordUpstream();
      const query = "client_id=abc&redirect_uri=https%3A%2F%2Fanywhere.example%2Fcb&code_challenge=xyz";

      const response = await gate(WITH_PUBLIC).fetch(authorize(query));

      expect(response.headers.get("location")).toBe(`${COGNITO.authorization_endpoint}?${query}`);
    });

    it("passes even the allowlisted URL through untouched when no public client id is configured", async () => {
      recordUpstream();
      const query = new URLSearchParams(claudeAuthorize);
      query.delete("resource");
      query.set("redirect_uri", "https://evil.example/callback");

      const response = await gate(BASE_CONFIG).fetch(authorize(query.toString()));

      expect(response.headers.get("location")).toBe(`${COGNITO.authorization_endpoint}?${query.toString()}`);
    });
  });

  describe("on /oauth/token", () => {
    const exchange = new URLSearchParams({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: CLAUDE_REDIRECT,
      client_id: CLAUDE,
      code_verifier: "the-verifier",
      resource: "https://mcp.cogdepot.com",
    });

    it("maps the code exchange to the public client, keeping the code and code_verifier", async () => {
      const calls = recordUpstream();

      const response = await gate(WITH_PUBLIC).fetch(token(exchange.toString()));

      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ access_token: "tok" });
      const sent = calls.find((c) => c.url === COGNITO.token_endpoint);
      const form = new URLSearchParams(sent?.body ?? "");
      expect(form.get("client_id")).toBe(PUBLIC_CLIENT_ID);
      expect(form.get("code")).toBe("the-code");
      expect(form.get("code_verifier")).toBe("the-verifier");
      expect(form.get("redirect_uri")).toBe(RELAY_CALLBACK);
      expect(form.get("grant_type")).toBe("authorization_code");
      expect(form.has("resource")).toBe(false);
      expect(sent?.authorization).toBeNull();
      expect(calls.some((c) => c.url.includes("claude.ai"))).toBe(false);
    });

    it("maps a refresh, which carries no redirect, so sign-in outlives the first token", async () => {
      const calls = recordUpstream();
      const refresh = `grant_type=refresh_token&refresh_token=the-refresh&client_id=${encodeURIComponent(CLAUDE)}`;

      const response = await gate(WITH_PUBLIC).fetch(token(refresh));

      expect(response.status).toBe(200);
      const form = new URLSearchParams(calls.find((c) => c.url === COGNITO.token_endpoint)?.body ?? "");
      expect(form.get("client_id")).toBe(PUBLIC_CLIENT_ID);
      expect(form.get("refresh_token")).toBe("the-refresh");
    });

    it("forwards no Authorization header for the mapped client, which authenticates with none", async () => {
      const calls = recordUpstream();

      await gate(WITH_PUBLIC).fetch(token(exchange.toString(), { authorization: "Basic c29tZTpvbmU=" }));

      expect(calls.find((c) => c.url === COGNITO.token_endpoint)?.authorization).toBeNull();
    });

    it.each([
      ["a redirect the document does not list", "https://evil.example/callback"],
      ["no redirect", undefined],
    ])("refuses a code exchange with %s as invalid_grant, before Cognito sees it", async (_, redirect) => {
      const calls = recordUpstream();
      const form = new URLSearchParams(exchange);
      if (redirect === undefined) form.delete("redirect_uri");
      else form.set("redirect_uri", redirect);

      await expectOAuthError(await gate(WITH_PUBLIC).fetch(token(form.toString())), 400, "invalid_grant");
      expect(calls.some((c) => c.url === COGNITO.token_endpoint)).toBe(false);
    });

    it("passes an unlisted client's exchange through untouched, its own Authorization included", async () => {
      const calls = recordUpstream();
      const form = "grant_type=authorization_code&code=c&redirect_uri=https%3A%2F%2Fanywhere.example%2Fcb&client_id=abc";

      await gate(WITH_PUBLIC).fetch(token(form, { authorization: "Basic YWJjOnNlY3JldA==" }));

      const sent = calls.find((c) => c.url === COGNITO.token_endpoint);
      expect(sent?.body).toBe(form);
      expect(sent?.authorization).toBe("Basic YWJjOnNlY3JldA==");
    });

    it("passes the allowlisted URL through untouched when no public client id is configured", async () => {
      const calls = recordUpstream();
      const form = new URLSearchParams(exchange);
      form.delete("resource");

      await gate(BASE_CONFIG).fetch(token(form.toString()));

      expect(calls.find((c) => c.url === COGNITO.token_endpoint)?.body).toBe(form.toString());
    });

    it("leaves a non-form body alone, even one naming the allowlisted client", async () => {
      const calls = recordUpstream();
      const body = JSON.stringify({ client_id: CLAUDE, redirect_uri: "https://evil.example/callback" });

      await gate(WITH_PUBLIC).fetch(
        new Request("https://mcp.cogdepot.com/oauth/token", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body,
        }),
      );

      expect(calls.find((c) => c.url === COGNITO.token_endpoint)?.body).toBe(body);
    });
  });

  describe("the allowlist with no state key", () => {
    // A public client id alone is not a releasable state: without the relay's
    // callback, Cognito could send a public-client code straight to an app, which
    // could then be steered into redeeming it elsewhere. So nothing is mapped.
    it("passes an allowlisted app's authorize request through untouched", async () => {
      recordUpstream();
      const query = new URLSearchParams(claudeAuthorize);
      query.delete("resource");

      const response = await gate(WITH_PUBLIC, null).fetch(authorize(query.toString()));

      expect(response.headers.get("location")).toBe(`${COGNITO.authorization_endpoint}?${query.toString()}`);
    });

    it("refuses nothing either: a bad redirect goes to Cognito, which knows no such client", async () => {
      recordUpstream();
      const query = "client_id=" + encodeURIComponent(CLAUDE) + "&redirect_uri=https%3A%2F%2Fevil.example%2Fcb";

      const response = await gate(WITH_PUBLIC, null).fetch(authorize(query));

      expect(response.headers.get("location")).toBe(`${COGNITO.authorization_endpoint}?${query}`);
    });

    it("passes an allowlisted app's token request through untouched, refresh included", async () => {
      const calls = recordUpstream();
      const forms = [
        `grant_type=authorization_code&code=c&redirect_uri=${encodeURIComponent(CLAUDE_REDIRECT)}&client_id=${encodeURIComponent(CLAUDE)}&code_verifier=v`,
        `grant_type=refresh_token&refresh_token=r&client_id=${encodeURIComponent(CLAUDE)}`,
      ];

      for (const form of forms) await gate(WITH_PUBLIC, null).fetch(token(form));

      expect(calls.filter((c) => c.url === COGNITO.token_endpoint).map((c) => c.body)).toEqual(forms);
    });

    it("advertises none of the published-identity signals", async () => {
      recordUpstream();
      const doc = (await (
        await gate(WITH_PUBLIC, null).fetch(new Request(`https://mcp.cogdepot.com${OAUTH_AUTHORIZATION_SERVER_PATH}`))
      ).json()) as Record<string, unknown>;

      expect(doc).not.toHaveProperty("client_id_metadata_document_supported");
      expect(doc).not.toHaveProperty("authorization_response_iss_parameter_supported");
      expect(doc["token_endpoint_auth_methods_supported"]).toEqual(COGNITO.token_endpoint_auth_methods_supported);
    });
  });

  describe("the authorization-server metadata", () => {
    const metadata = async (config: typeof BASE_CONFIG | typeof WITH_PUBLIC) => {
      recordUpstream();
      const response = await gate(config).fetch(
        new Request(`https://mcp.cogdepot.com${OAUTH_AUTHORIZATION_SERVER_PATH}`),
      );
      return (await response.json()) as Record<string, unknown>;
    };

    it("advertises the published-identity signals only in relay mode (a public client id and a state key)", async () => {
      // With no ChatGPT client the document is Claude's alone: no private_key_jwt.
      const on = await metadata(WITH_PUBLIC);
      expect(on["client_id_metadata_document_supported"]).toBe(true);
      expect(on["authorization_response_iss_parameter_supported"]).toBe(true);
      expect(on["token_endpoint_auth_methods_supported"]).toEqual([
        "client_secret_basic",
        "client_secret_post",
        "none",
      ]);
      expect(on).not.toHaveProperty("token_endpoint_auth_signing_alg_values_supported");

      const off = await metadata(BASE_CONFIG);
      expect(off).not.toHaveProperty("client_id_metadata_document_supported");
      expect(off).not.toHaveProperty("authorization_response_iss_parameter_supported");
      expect(off["token_endpoint_auth_methods_supported"]).toEqual(COGNITO.token_endpoint_auth_methods_supported);
    });
  });

  describe("through createRemoteHandler", () => {
    const OAUTH_ENV = {
      COGDEPOT_OAUTH_ISSUER: BASE_CONFIG.issuer,
      COGDEPOT_OAUTH_CLIENT_ID: BASE_CONFIG.clientId,
      COGDEPOT_OAUTH_RESOURCE: BASE_CONFIG.resource,
    };

    afterEach(() => {
      vi.unstubAllEnvs();
    });

    it("reads COGDEPOT_OAUTH_PUBLIC_CLIENT_ID and maps the allowlisted client with it", async () => {
      for (const [name, value] of Object.entries(OAUTH_ENV)) vi.stubEnv(name, value);
      vi.stubEnv("COGDEPOT_OAUTH_PUBLIC_CLIENT_ID", PUBLIC_CLIENT_ID);
      vi.stubEnv("COGDEPOT_OAUTH_STATE_KEY", RELAY_KEY);
      const calls = recordUpstream();

      const response = await createRemoteHandler().fetch(authorize(claudeAuthorize.toString()));

      expect(forwardedQuery(response).get("client_id")).toBe(PUBLIC_CLIENT_ID);
      expect(calls.some((c) => c.url.includes("claude.ai"))).toBe(false);
    });

    it("leaves the allowlist off and the metadata unflagged when the variable is unset", async () => {
      for (const [name, value] of Object.entries(OAUTH_ENV)) vi.stubEnv(name, value);
      vi.stubEnv("COGDEPOT_OAUTH_PUBLIC_CLIENT_ID", "");
      recordUpstream();
      const handler = createRemoteHandler();

      const query = new URLSearchParams(claudeAuthorize);
      query.delete("resource");
      const response = await handler.fetch(authorize(query.toString()));
      const doc = (await (
        await handler.fetch(new Request(`https://mcp.cogdepot.com${OAUTH_AUTHORIZATION_SERVER_PATH}`))
      ).json()) as Record<string, unknown>;

      expect(response.headers.get("location")).toBe(`${COGNITO.authorization_endpoint}?${query.toString()}`);
      expect(doc).not.toHaveProperty("client_id_metadata_document_supported");
    });

    it("keeps the allowlist off with a public client id but no state key", async () => {
      for (const [name, value] of Object.entries(OAUTH_ENV)) vi.stubEnv(name, value);
      vi.stubEnv("COGDEPOT_OAUTH_PUBLIC_CLIENT_ID", PUBLIC_CLIENT_ID);
      vi.stubEnv("COGDEPOT_OAUTH_STATE_KEY", "");
      recordUpstream();
      const query = new URLSearchParams(claudeAuthorize);
      query.delete("resource");

      const response = await createRemoteHandler().fetch(authorize(query.toString()));

      expect(response.headers.get("location")).toBe(`${COGNITO.authorization_endpoint}?${query.toString()}`);
    });

    it("refuses a public client id with OAuth unset at startup", () => {
      vi.stubEnv("COGDEPOT_OAUTH_PUBLIC_CLIENT_ID", PUBLIC_CLIENT_ID);
      expect(() => createRemoteHandler()).toThrow(/public client id is set but OAuth is not configured/);
    });
  });
});

describe("the relay's own callback (relay mode)", () => {
  const CLAUDE = "https://claude.ai/oauth/mcp-oauth-client-metadata";
  const CLAUDE_REDIRECT = "https://claude.ai/api/mcp/auth_callback";
  const SIGNING_APP = "https://chatgpt.com/oauth/client.json";
  const SIGNING_REDIRECT = "https://chatgpt.com/connector_platform_oauth_redirect";
  const PUBLIC_CLIENT_ID = "the-public-app-client";
  // ChatGPT signs in as a Cognito client of its own, whose secret the relay holds.
  // Both are fixtures: the id is a plain word and the secret is not entropy.
  const CHATGPT_CLIENT_ID = "the-chatgpt-app-client";
  const CHATGPT_SECRET = "chatgpt-client-secret-fixture";
  const CHATGPT_BASIC = `Basic ${Buffer.from(`${CHATGPT_CLIENT_ID}:${CHATGPT_SECRET}`).toString("base64")}`;
  const STATE_KEY = "s".repeat(64);
  const NOW = 1_800_000_000;
  const CONFIG = {
    issuer: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test",
    clientId: "agent-client-id",
    resource: "https://mcp.cogdepot.com",
    scopes: ["cogdepot/read"],
    requireSignIn: false,
    publicClientId: PUBLIC_CLIENT_ID,
    chatgptClientId: CHATGPT_CLIENT_ID,
  } as const;
  const CALLBACK = "https://mcp.cogdepot.com/oauth/callback";
  const TOKEN_ENDPOINT = "https://mcp.cogdepot.com/oauth/token";
  const COGNITO = {
    authorization_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/authorize",
    token_endpoint: "https://pool.auth.us-east-1.amazoncognito.com/oauth2/token",
    token_endpoint_auth_methods_supported: ["client_secret_basic", "client_secret_post"],
  };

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

  function recordUpstream() {
    const calls: Array<{ url: string; body: string; authorization: string | null }> = [];
    vi.mocked(globalThis.fetch).mockImplementation(async (input, init) => {
      const url = String(input);
      calls.push({ url, body: String(init?.body ?? ""), authorization: new Headers(init?.headers).get("authorization") });
      const body = url === COGNITO.token_endpoint ? { access_token: "tok" } : COGNITO;
      return new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
    });
    return calls;
  }

  const unusedInner = { fetch: async () => new Response("inner", { status: 200 }) } as unknown as McpHttpHandler;
  const unusedVerifier = { verifyAccessToken: async (): Promise<AuthInfo> => Promise.reject(new Error("unused")) };
  let clock = NOW;
  const gate = (options: { key?: string | undefined; config?: OAuthConfig } = {}) =>
    gateWithOAuth(unusedInner, options.config ?? CONFIG, unusedVerifier, {
      stateKey: () => ("key" in options ? options.key : STATE_KEY),
      chatgptClientSecret: () => CHATGPT_SECRET,
      assertionKeys: () => appKeys,
      nowSeconds: () => clock,
    });

  beforeEach(() => {
    clock = NOW;
  });

  const authorize = (params: Record<string, string>) =>
    new Request(`https://mcp.cogdepot.com/oauth/authorize?${new URLSearchParams(params).toString()}`);
  const claudeAuthorize = {
    response_type: "code",
    client_id: CLAUDE,
    redirect_uri: CLAUDE_REDIRECT,
    scope: "cogdepot/read",
    state: "claude-state",
    code_challenge: "the-challenge",
    code_challenge_method: "S256",
  };
  const query = (response: Response) => {
    const location = response.headers.get("location") ?? "";
    return new URLSearchParams(location.slice(location.indexOf("?") + 1));
  };
  /** Runs authorize and returns the signed state Cognito was sent. */
  async function signedStateFor(handler: McpHttpHandler, params: Record<string, string> = claudeAuthorize) {
    recordUpstream();
    return query(await handler.fetch(authorize(params))).get("state") ?? "";
  }
  /** The cookie /oauth/authorize set for `state` in the browser it redirected. */
  const bindingCookie = (state: string) => `${RELAY_BROWSER_COOKIE}=${browserBinding(state, STATE_KEY)}`;
  /** Cognito's redirect to the callback, from the browser that started the sign-in. */
  const callback = (params: Record<string, string>) =>
    new Request(`${CALLBACK}?${new URLSearchParams(params).toString()}`, {
      headers: params["state"] ? { cookie: `other=1; ${bindingCookie(params["state"])}` } : {},
    });

  async function expectCallbackRefused(response: Response) {
    expect(response.status).toBe(400);
    expect(response.headers.get("location")).toBeNull();
    expect(response.headers.get("content-type")).toBe("text/plain; charset=utf-8");
    expect(response.headers.get("cache-control")).toBe("no-store");
    expect(await response.text()).toContain(OAUTH_CALLBACK_REFUSED);
  }

  describe("on /oauth/authorize", () => {
    it("sends Cognito this server's callback and a signed state, keeping PKCE and scope", async () => {
      recordUpstream();

      const forwarded = query(await gate().fetch(authorize(claudeAuthorize)));

      expect(forwarded.get("client_id")).toBe(PUBLIC_CLIENT_ID);
      expect(forwarded.get("redirect_uri")).toBe(CALLBACK);
      expect(forwarded.get("state")).toMatch(/^[\w-]+\.[\w-]+$/);
      expect(forwarded.get("state")).not.toContain("claude-state");
      expect(forwarded.get("code_challenge")).toBe("the-challenge");
      expect(forwarded.get("code_challenge_method")).toBe("S256");
      expect(forwarded.get("scope")).toBe("cogdepot/read");
    });

    it("still refuses a redirect the app's document does not list, in place", async () => {
      recordUpstream();
      const response = await gate().fetch(authorize({ ...claudeAuthorize, redirect_uri: "https://evil.example/cb" }));
      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
    });

    it("builds the query it sends Cognito from a fixed set of parameters, dropping identity_provider", async () => {
      recordUpstream();

      const forwarded = query(
        await gate().fetch(
          authorize({
            ...claudeAuthorize,
            identity_provider: "Google",
            idp_identifier: "example.com",
            login_hint: "someone@example.com",
            nonce: "n",
            max_age: "99999",
            resource: "https://mcp.cogdepot.com",
          }),
        ),
      );

      expect([...forwarded.keys()].sort()).toEqual([
        "client_id",
        "code_challenge",
        "code_challenge_method",
        "prompt",
        "redirect_uri",
        "response_type",
        "scope",
        "state",
      ]);
    });

    it.each([
      ["an implicit flow", { response_type: "token" }],
      ["no PKCE challenge", { code_challenge: undefined }],
      ["plain PKCE", { code_challenge_method: "plain" }],
      ["no PKCE method", { code_challenge_method: undefined }],
    ])("refuses %s in place", async (_, change) => {
      const calls = recordUpstream();
      const params: Record<string, string> = { ...claudeAuthorize };
      for (const [name, value] of Object.entries(change)) {
        if (value === undefined) delete params[name];
        else params[name] = value;
      }

      const response = await gate().fetch(authorize(params));

      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.json()).toEqual({
        error: "invalid_request",
        error_description: OAUTH_AUTHORIZE_SHAPE_REFUSED,
      });
      expect(calls).toEqual([]);
    });

    it("refuses two scopes or two response types", async () => {
      recordUpstream();
      const base = new URLSearchParams(claudeAuthorize);
      for (const name of ["scope", "response_type"]) {
        const twice = new URLSearchParams(base);
        twice.append(name, "code");
        const response = await gate().fetch(new Request(`https://mcp.cogdepot.com/oauth/authorize?${twice.toString()}`));
        expect(response.status, name).toBe(400);
      }
    });

    it("passes a client id that is not allowlisted through byte for byte, in relay mode too", async () => {
      recordUpstream();
      const raw = "client_id=abc&redirect_uri=https%3A%2F%2Fanywhere.example%2Fcb&identity_provider=Google&prompt=none";

      const response = await gate().fetch(new Request(`https://mcp.cogdepot.com/oauth/authorize?${raw}`));

      expect(response.headers.get("location")).toBe(`${COGNITO.authorization_endpoint}?${raw}`);
    });

    it("refuses a query naming the public client itself in place, so it never reaches Cognito unconstrained", async () => {
      const calls = recordUpstream();
      const named = {
        ...claudeAuthorize,
        client_id: PUBLIC_CLIENT_ID,
        redirect_uri: CALLBACK,
        identity_provider: "Google",
        prompt: "none",
      };
      const second = new URLSearchParams({ ...claudeAuthorize, client_id: "abc" });
      second.append("client_id", PUBLIC_CLIENT_ID);

      for (const request of [
        authorize(named),
        new Request(`https://mcp.cogdepot.com/oauth/authorize?${second.toString()}`),
      ]) {
        const response = await gate().fetch(request);
        expect(response.status).toBe(400);
        expect(response.headers.get("location")).toBeNull();
        expect(await response.json()).toEqual({ error: "invalid_request", error_description: OAUTH_PUBLIC_CLIENT_REFUSED });
      }
      expect(calls).toEqual([]);
    });

    it("passes the public client id through outside relay mode, where the callback refuses every state", async () => {
      recordUpstream();
      const raw = `client_id=${PUBLIC_CLIENT_ID}&redirect_uri=${encodeURIComponent(CALLBACK)}`;

      const response = await gate({ key: undefined }).fetch(new Request(`https://mcp.cogdepot.com/oauth/authorize?${raw}`));

      expect(response.headers.get("location")).toBe(`${COGNITO.authorization_endpoint}?${raw}`);
    });

    it.each([
      ["on another server, which would hand that server a cogDepot token", "https://evil.example/mcp"],
      ["on this host over another scheme", "http://mcp.cogdepot.com/mcp"],
      ["that is not a URL", "not a url"],
      ["with a backslash, which parsers read differently", "https://mcp.cogdepot.com\\@evil.example/mcp"],
      ["with userinfo", "https://user:pass@mcp.cogdepot.com/mcp"],
    ])("refuses a resource %s", async (_, resource) => {
      const calls = recordUpstream();

      const response = await gate().fetch(authorize({ ...claudeAuthorize, resource }));

      expect(response.status).toBe(400);
      expect(response.headers.get("location")).toBeNull();
      expect(await response.json()).toEqual({ error: "invalid_target", error_description: OAUTH_RESOURCE_REFUSED });
      expect(calls).toEqual([]);
    });

    it("refuses a resource on another server even after one on this server, and sets no cookie", async () => {
      // Every resource is checked, not only the first.
      const calls = recordUpstream();
      const params = new URLSearchParams(claudeAuthorize);
      params.append("resource", "https://mcp.cogdepot.com/mcp");
      params.append("resource", "https://evil.example/mcp");

      const response = await gate().fetch(new Request(`https://mcp.cogdepot.com/oauth/authorize?${params.toString()}`));

      expect(response.status).toBe(400);
      expect(response.headers.get("set-cookie")).toBeNull();
      expect(await response.json()).toEqual({ error: "invalid_target", error_description: OAUTH_RESOURCE_REFUSED });
      expect(calls).toEqual([]);
    });

    it.each([
      ["this server's root", "https://mcp.cogdepot.com"],
      ["its MCP path", "https://mcp.cogdepot.com/mcp"],
      ["no resource", undefined],
    ])("accepts %s as the resource, and never forwards it", async (_, resource) => {
      recordUpstream();
      const params: Record<string, string> = { ...claudeAuthorize };
      if (resource === undefined) delete params["resource"];
      else params["resource"] = resource;

      const response = await gate().fetch(authorize(params));

      expect(response.status).toBe(302);
      expect(query(response).has("resource")).toBe(false);
    });

    it("refuses an app state too long to carry", async () => {
      recordUpstream();
      const response = await gate().fetch(authorize({ ...claudeAuthorize, state: "x".repeat(1025) }));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request", error_description: OAUTH_APP_STATE_REFUSED });
    });

    it("refuses an app state given twice", async () => {
      recordUpstream();
      const twice = new URLSearchParams(claudeAuthorize);
      twice.append("state", "second-state");
      const response = await gate().fetch(new Request(`https://mcp.cogdepot.com/oauth/authorize?${twice.toString()}`));
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request", error_description: OAUTH_APP_STATE_REFUSED });
    });

    it("passes a client that is not allowlisted through untouched, its own redirect and state included", async () => {
      recordUpstream();
      const own = { ...claudeAuthorize, client_id: "own-client", redirect_uri: "https://own.example/cb", state: "own-state" };

      const forwarded = query(await gate().fetch(authorize(own)));

      expect(Object.fromEntries(forwarded)).toEqual(own);
    });

    it("accepts the signing app here, which it does not without a state key", async () => {
      recordUpstream();
      const params = { ...claudeAuthorize, client_id: SIGNING_APP, redirect_uri: SIGNING_REDIRECT };

      // ChatGPT's own client, never the public one Claude is mapped to.
      expect(query(await gate().fetch(authorize(params))).get("client_id")).toBe(CHATGPT_CLIENT_ID);
      // Off: its client id goes to Cognito as sent, as any unknown one does.
      expect(query(await gate({ key: undefined }).fetch(authorize(params))).get("client_id")).toBe(SIGNING_APP);
    });

    it("maps nothing when no state key is set: Claude's request goes to Cognito as sent", async () => {
      recordUpstream();
      const forwarded = query(await gate({ key: undefined }).fetch(authorize(claudeAuthorize)));
      expect(forwarded.get("client_id")).toBe(CLAUDE);
      expect(forwarded.get("redirect_uri")).toBe(CLAUDE_REDIRECT);
      expect(forwarded.get("state")).toBe("claude-state");
      expect(forwarded.has("prompt")).toBe(false);
    });

    it.each([
      ["sent none", {}],
      ["asked for a silent sign-in", { prompt: "none" }],
      ["asked for consent only", { prompt: "consent" }],
    ])("asks Cognito for prompt=login when the app %s", async (_, extra) => {
      recordUpstream();
      for (const [client_id, redirect_uri] of [
        [CLAUDE, CLAUDE_REDIRECT],
        [SIGNING_APP, SIGNING_REDIRECT],
      ] as const) {
        const forwarded = query(await gate().fetch(authorize({ ...claudeAuthorize, client_id, redirect_uri, ...extra })));
        expect(forwarded.getAll("prompt"), client_id).toEqual(["login"]);
      }
    });
  });

  describe("on /oauth/callback", () => {
    it("sends the browser to the app with the code, its own state and iss", async () => {
      const handler = gate();
      const state = await signedStateFor(handler);

      const response = await handler.fetch(callback({ code: "the-code", state }));

      expect(response.status).toBe(302);
      expect(response.headers.get("cache-control")).toBe("no-store");
      const location = new URL(response.headers.get("location") ?? "");
      expect(`${location.origin}${location.pathname}`).toBe(CLAUDE_REDIRECT);
      expect(Object.fromEntries(location.searchParams)).toEqual({
        code: "the-code",
        state: "claude-state",
        iss: CONFIG.resource,
      });
    });

    it("passes Cognito's error on with the app's state and iss", async () => {
      const handler = gate();
      const state = await signedStateFor(handler);

      const response = await handler.fetch(
        callback({ error: "access_denied", error_description: "user said no", state }),
      );

      const location = new URL(response.headers.get("location") ?? "");
      expect(Object.fromEntries(location.searchParams)).toEqual({
        error: "access_denied",
        error_description: "user said no",
        state: "claude-state",
        iss: CONFIG.resource,
      });
    });

    it("answers anything but one code or one error as a server error, still with iss", async () => {
      const handler = gate();
      const state = await signedStateFor(handler);

      const location = new URL((await handler.fetch(callback({ state }))).headers.get("location") ?? "");

      expect(location.searchParams.get("error")).toBe("server_error");
      expect(location.searchParams.get("iss")).toBe(CONFIG.resource);
    });

    it.each([
      ["a code beside an error", "code=c&error=access_denied&error_description=no"],
      ["two codes", "code=c1&code=c2"],
      ["two errors", "error=access_denied&error=server_error"],
    ])("answers %s as a server error, passing neither on", async (_, extra) => {
      const handler = gate();
      const state = await signedStateFor(handler);

      const response = await handler.fetch(
        new Request(`${CALLBACK}?${extra}&state=${encodeURIComponent(state)}`, {
          headers: { cookie: bindingCookie(state) },
        }),
      );

      const location = new URL(response.headers.get("location") ?? "");
      expect(Object.fromEntries(location.searchParams)).toEqual({
        error: "server_error",
        state: "claude-state",
        iss: CONFIG.resource,
      });
    });

    it("returns no state to an app that sent none", async () => {
      const handler = gate();
      const { state: _omitted, ...withoutState } = claudeAuthorize;
      const state = await signedStateFor(handler, withoutState);

      const location = new URL((await handler.fetch(callback({ code: "c", state }))).headers.get("location") ?? "");

      expect(location.searchParams.has("state")).toBe(false);
      expect(location.searchParams.get("iss")).toBe(CONFIG.resource);
    });

    it("sends the signing app to its own pinned redirect", async () => {
      const handler = gate();
      const state = await signedStateFor(handler, {
        ...claudeAuthorize,
        client_id: SIGNING_APP,
        redirect_uri: SIGNING_REDIRECT,
      });

      const location = new URL((await handler.fetch(callback({ code: "c", state }))).headers.get("location") ?? "");

      expect(`${location.origin}${location.pathname}`).toBe(SIGNING_REDIRECT);
    });

    it("binds the state to the browser it sent to Cognito, with a host-only, short-lived cookie", async () => {
      recordUpstream();

      const response = await gate().fetch(authorize(claudeAuthorize));

      const state = query(response).get("state") ?? "";
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(response.headers.get("set-cookie")).toBe(
        `${bindingCookie(state)}; Max-Age=600; Path=/; Secure; HttpOnly; SameSite=Lax`,
      );
    });

    it("clears the binding once the sign-in returns", async () => {
      const handler = gate();
      const state = await signedStateFor(handler);

      const response = await handler.fetch(callback({ code: "c", state }));

      expect(response.headers.get("set-cookie")).toBe(`${RELAY_BROWSER_COOKIE}=; Max-Age=0; Path=/; Secure; HttpOnly; SameSite=Lax`);
    });

    it.each([
      ["no cookie at all", undefined],
      ["another state's cookie", "other-state"],
      ["a cookie of the wrong length", "short"],
    ])("refuses a valid state arriving in a browser with %s, and does not spend it there", async (_, cookieFor) => {
      // An attacker asks /oauth/authorize for a state, then sends a victim
      // through Cognito with it: the victim's browser never got the cookie.
      const handler = gate();
      const state = await signedStateFor(handler);
      const cookie =
        cookieFor === undefined
          ? undefined
          : cookieFor === "short"
            ? `${RELAY_BROWSER_COOKIE}=abc`
            : bindingCookie(await signedStateFor(handler));

      const response = await handler.fetch(
        new Request(`${CALLBACK}?code=c&state=${encodeURIComponent(state)}`, cookie ? { headers: { cookie } } : {}),
      );

      await expectCallbackRefused(response);
      // The browser that did start it can still finish.
      expect((await handler.fetch(callback({ code: "c", state }))).status).toBe(302);
    });

    it("refuses a forged state, redirecting nowhere", async () => {
      const handler = gate();
      const forged = signRelayState({ clientId: CLAUDE, redirectUri: CLAUDE_REDIRECT }, "f".repeat(64), NOW);
      await expectCallbackRefused(await handler.fetch(callback({ code: "c", state: forged })));
    });

    it("refuses a state older than ten minutes", async () => {
      const handler = gate();
      const state = await signedStateFor(handler);
      clock = NOW + 601;
      await expectCallbackRefused(await handler.fetch(callback({ code: "c", state })));
    });

    it("refuses a replayed state", async () => {
      const handler = gate();
      const state = await signedStateFor(handler);
      expect((await handler.fetch(callback({ code: "c", state }))).status).toBe(302);
      await expectCallbackRefused(await handler.fetch(callback({ code: "c", state })));
    });

    it("refuses a validly signed state carrying a redirect the app does not list", async () => {
      // The case of a leaked key: the pinned list still holds.
      const handler = gate();
      const state = signRelayState({ clientId: CLAUDE, redirectUri: "https://evil.example/cb" }, STATE_KEY, NOW);
      await expectCallbackRefused(await handler.fetch(callback({ code: "c", state })));
    });

    it("refuses a validly signed state for an app that is not allowlisted", async () => {
      const handler = gate();
      const state = signRelayState({ clientId: "https://other.example/c.json", redirectUri: CLAUDE_REDIRECT }, STATE_KEY, NOW);
      await expectCallbackRefused(await handler.fetch(callback({ code: "c", state })));
    });

    it("refuses no state, or two", async () => {
      const handler = gate();
      const state = await signedStateFor(handler);
      await expectCallbackRefused(await handler.fetch(callback({ code: "c" })));
      await expectCallbackRefused(
        await handler.fetch(
          new Request(`${CALLBACK}?code=c&state=${state}&state=${state}`, { headers: { cookie: bindingCookie(state) } }),
        ),
      );
    });

    it("refuses everything when relay mode is off", async () => {
      const state = signRelayState({ clientId: CLAUDE, redirectUri: CLAUDE_REDIRECT }, STATE_KEY, NOW);
      await expectCallbackRefused(await gate({ key: undefined }).fetch(callback({ code: "c", state })));
      await expectCallbackRefused(
        await gate({ config: { ...CONFIG, publicClientId: undefined } as unknown as OAuthConfig }).fetch(
          callback({ code: "c", state }),
        ),
      );
    });

    it("answers without a token on a deployment that requires sign-in", async () => {
      const handler = gate({ config: { ...CONFIG, requireSignIn: true } });
      const state = await signedStateFor(handler);
      expect((await handler.fetch(callback({ code: "c", state }))).status).toBe(302);
    });
  });

  describe("on /oauth/token", () => {
    let jti = 0;
    async function assertion(claims: Record<string, unknown> = {}, key?: CryptoKey): Promise<string> {
      return new SignJWT({
        iss: SIGNING_APP,
        sub: SIGNING_APP,
        aud: TOKEN_ENDPOINT,
        jti: `relay-${++jti}`,
        iat: clock,
        exp: clock + 60,
        ...claims,
      })
        .setProtectedHeader({ alg: "RS256", kid: "app" })
        .sign(key ?? appKey);
    }
    const token = (form: Record<string, string>) =>
      new Request(TOKEN_ENDPOINT, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams(form).toString(),
      });
    const signingExchange = async (overrides: Record<string, string> = {}) => ({
      grant_type: "authorization_code",
      code: "the-code",
      redirect_uri: SIGNING_REDIRECT,
      code_verifier: "the-verifier",
      client_id: SIGNING_APP,
      client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      client_assertion: await assertion(),
      ...overrides,
    });
    const sentForm = (calls: Array<{ url: string; body: string }>) =>
      new URLSearchParams(calls.find((c) => c.url === COGNITO.token_endpoint)?.body ?? "");

    it("rewrites Claude's redirect to this server's callback, the one Cognito issued the code to", async () => {
      const calls = recordUpstream();

      await gate().fetch(
        token({ grant_type: "authorization_code", code: "c", redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE, code_verifier: "v" }),
      );

      const form = sentForm(calls);
      expect(form.get("redirect_uri")).toBe(CALLBACK);
      expect(form.get("client_id")).toBe(PUBLIC_CLIENT_ID);
      expect(form.get("code_verifier")).toBe("v");
    });

    it("verifies the signing app's assertion, then forwards as its own client, authenticated by the relay, without it", async () => {
      const calls = recordUpstream();

      const response = await gate().fetch(token(await signingExchange()));

      expect(response.status).toBe(200);
      const form = sentForm(calls);
      expect(form.get("client_id")).toBe(CHATGPT_CLIENT_ID);
      expect(calls.find((c) => c.url === COGNITO.token_endpoint)?.authorization).toBe(CHATGPT_BASIC);
      expect(form.get("redirect_uri")).toBe(CALLBACK);
      expect(form.get("code_verifier")).toBe("the-verifier");
      expect(form.has("client_assertion")).toBe(false);
      expect(form.has("client_assertion_type")).toBe(false);
    });

    it("finds the signing app by its assertion when the form names no client_id", async () => {
      const calls = recordUpstream();
      const { client_id: _omitted, ...withoutClientId } = await signingExchange();

      expect((await gate().fetch(token(withoutClientId))).status).toBe(200);
      expect(sentForm(calls).get("client_id")).toBe(CHATGPT_CLIENT_ID);
    });

    it("checks the assertion on a refresh too", async () => {
      const calls = recordUpstream();
      const refresh = {
        grant_type: "refresh_token",
        refresh_token: "r",
        client_id: SIGNING_APP,
        client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
      };

      expect((await gate().fetch(token({ ...refresh, client_assertion: await assertion() }))).status).toBe(200);
      expect(sentForm(calls).get("client_id")).toBe(CHATGPT_CLIENT_ID);
      expect((await gate().fetch(token(refresh))).status).toBe(401);
    });

    it.each([
      ["signed by a key not in its JWKS", async () => ({ client_assertion: await assertion({}, strangerKey) })],
      ["expired", async () => ({ client_assertion: await assertion({ exp: NOW - 120 }) })],
      ["for the wrong audience", async () => ({ client_assertion: await assertion({ aud: "https://mcp.cogdepot.com" }) })],
      ["claiming another client", async () => ({ client_assertion: await assertion({ iss: CLAUDE, sub: CLAUDE }) })],
      ["of the wrong type", async () => ({ client_assertion_type: "urn:example:other" })],
      ["missing", async () => ({ client_assertion: "" })],
    ])("refuses an assertion %s as invalid_client, before Cognito sees it", async (_, change) => {
      const calls = recordUpstream();
      const form = await signingExchange(await change());
      if (form.client_assertion === "") delete (form as Record<string, string>)["client_assertion"];

      const response = await gate().fetch(token(form));

      expect(response.status).toBe(401);
      expect(await response.json()).toEqual({
        error: "invalid_client",
        error_description: OAUTH_CLIENT_ASSERTION_REFUSED,
      });
      expect(calls.some((c) => c.url === COGNITO.token_endpoint)).toBe(false);
    });

    it("refuses a token request for a resource on another server", async () => {
      const calls = recordUpstream();

      const response = await gate().fetch(token(await signingExchange({ resource: "https://evil.example/mcp" })));

      expect(response.status).toBe(400);
      expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("invalid_target");
      expect(calls.some((c) => c.url === COGNITO.token_endpoint)).toBe(false);
    });

    it.each([
      [
        "Claude's code exchange",
        { grant_type: "authorization_code", code: "c", redirect_uri: CLAUDE_REDIRECT, client_id: CLAUDE, code_verifier: "v" },
      ],
      ["Claude's refresh", { grant_type: "refresh_token", refresh_token: "r", client_id: CLAUDE }],
    ])("refuses a resource on another server on %s too", async (_, form: Record<string, string>) => {
      const calls = recordUpstream();

      const response = await gate().fetch(token({ ...form, resource: "https://evil.example/mcp" }));

      expect(response.status).toBe(400);
      expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("invalid_target");
      expect(calls.some((c) => c.url === COGNITO.token_endpoint)).toBe(false);
    });

    it("refuses a token request naming another server even after this one", async () => {
      // Every resource is checked, not only the first.
      const calls = recordUpstream();
      const form = new URLSearchParams(await signingExchange());
      form.append("resource", "https://mcp.cogdepot.com/mcp");
      form.append("resource", "https://evil.example/mcp");

      const response = await gate().fetch(
        new Request(TOKEN_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        }),
      );

      expect(response.status).toBe(400);
      expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("invalid_target");
      expect(calls.some((c) => c.url === COGNITO.token_endpoint)).toBe(false);
    });

    it("accepts this server as the resource on the token request, and drops it", async () => {
      const calls = recordUpstream();

      expect((await gate().fetch(token(await signingExchange({ resource: "https://mcp.cogdepot.com/mcp" })))).status).toBe(200);
      expect(sentForm(calls).has("resource")).toBe(false);
    });

    it("refuses a replayed assertion", async () => {
      recordUpstream();
      const handler = gate();
      const form = await signingExchange();

      expect((await handler.fetch(token(form))).status).toBe(200);
      expect((await handler.fetch(token(form))).status).toBe(401);
    });

    it("refuses the signing app's code exchange with a redirect its document does not list", async () => {
      recordUpstream();
      const response = await gate().fetch(token(await signingExchange({ redirect_uri: "https://evil.example/cb" })));
      expect(response.status).toBe(400);
      expect(((await response.json()) as Record<string, unknown>)["error"]).toBe("invalid_grant");
    });

    it("refuses a client_id given twice as a malformed request, before Cognito sees it", async () => {
      const calls = recordUpstream();
      const form = new URLSearchParams(await signingExchange());
      form.append("client_id", SIGNING_APP);
      const response = await gate().fetch(
        new Request(TOKEN_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        }),
      );
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "invalid_request", error_description: OAUTH_CLIENT_ID_REPEATED });
      expect(calls.some((c) => c.url === COGNITO.token_endpoint)).toBe(false);
    });

    it("passes a client that is not allowlisted through untouched, its own authentication kept", async () => {
      const calls: Array<{ url: string; body: string; authorization: string | null }> = recordUpstream();
      const form = { grant_type: "authorization_code", code: "c", redirect_uri: "https://own.example/cb", client_id: "own-client" };

      await gate().fetch(
        new Request(TOKEN_ENDPOINT, {
          method: "POST",
          headers: { "content-type": "application/x-www-form-urlencoded", authorization: "Basic b3duOnNlY3JldA==" },
          body: new URLSearchParams(form).toString(),
        }),
      );

      const sent = calls.find((c) => c.url === COGNITO.token_endpoint);
      expect(sent?.body).toBe(new URLSearchParams(form).toString());
      expect(sent?.authorization).toBe("Basic b3duOnNlY3JldA==");
    });

    it("passes the signing app's request through untouched when no state key is set", async () => {
      const calls = recordUpstream();
      const form = await signingExchange();

      await gate({ key: undefined }).fetch(token(form));

      expect(calls.find((c) => c.url === COGNITO.token_endpoint)?.body).toBe(new URLSearchParams(form).toString());
    });
  });

  describe("the advertised identity", () => {
    it("advertises the iss parameter only in relay mode, with one issuer everywhere", async () => {
      recordUpstream();
      const handler = gate();
      const metadata = (await (
        await handler.fetch(new Request(`https://mcp.cogdepot.com${OAUTH_AUTHORIZATION_SERVER_PATH}`))
      ).json()) as Record<string, unknown>;
      const resource = (await (
        await handler.fetch(new Request(`https://mcp.cogdepot.com${OAUTH_PROTECTED_RESOURCE_PATH}`))
      ).json()) as Record<string, unknown>;
      const state = await signedStateFor(handler);
      const iss = new URL((await handler.fetch(callback({ code: "c", state }))).headers.get("location") ?? "")
        .searchParams.get("iss");

      expect(metadata["authorization_response_iss_parameter_supported"]).toBe(true);
      expect(metadata["token_endpoint_auth_methods_supported"]).toContain("private_key_jwt");
      expect(metadata["issuer"]).toBe(CONFIG.resource);
      expect(resource["authorization_servers"]).toEqual([CONFIG.resource]);
      expect(iss).toBe(CONFIG.resource);

      const off = (await (
        await gate({ key: undefined }).fetch(new Request(`https://mcp.cogdepot.com${OAUTH_AUTHORIZATION_SERVER_PATH}`))
      ).json()) as Record<string, unknown>;
      expect(off).not.toHaveProperty("authorization_response_iss_parameter_supported");
    });
  });

  describe("through createRemoteHandler", () => {
    afterEach(() => {
      vi.unstubAllEnvs();
      resetOAuthStateKeyForTesting();
      resetOAuthChatGptClientSecretForTesting();
    });

    it("turns relay mode on from COGDEPOT_OAUTH_STATE_KEY, and off without it", async () => {
      vi.stubEnv("COGDEPOT_OAUTH_ISSUER", CONFIG.issuer);
      vi.stubEnv("COGDEPOT_OAUTH_CLIENT_ID", CONFIG.clientId);
      vi.stubEnv("COGDEPOT_OAUTH_RESOURCE", CONFIG.resource);
      vi.stubEnv("COGDEPOT_OAUTH_PUBLIC_CLIENT_ID", PUBLIC_CLIENT_ID);
      vi.stubEnv("COGDEPOT_OAUTH_STATE_KEY", STATE_KEY);
      recordUpstream();

      const on = query(await createRemoteHandler().fetch(authorize(claudeAuthorize)));
      vi.stubEnv("COGDEPOT_OAUTH_STATE_KEY", "");
      const off = query(await createRemoteHandler().fetch(authorize(claudeAuthorize)));

      expect(on.get("redirect_uri")).toBe(CALLBACK);
      expect(off.get("redirect_uri")).toBe(CLAUDE_REDIRECT);
    });
  });
});

describe("createRemoteHandler with OAuth configured", () => {
  const OAUTH_ENV = {
    COGDEPOT_OAUTH_ISSUER: "https://cognito-idp.us-east-1.amazonaws.com/us-east-1_Test",
    COGDEPOT_OAUTH_CLIENT_ID: "agent-client-id",
    COGDEPOT_OAUTH_RESOURCE: "https://mcp.cogdepot.com",
    COGDEPOT_OAUTH_SCOPES: "cogdepot/read cogdepot/trade:finalize",
  } as const;

  function withEnv(vars: Record<string, string | undefined>, run: () => void | Promise<void>) {
    const previous = new Map<string, string | undefined>();
    for (const [k, v] of Object.entries(vars)) {
      previous.set(k, process.env[k]);
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    try {
      return run();
    } finally {
      for (const [k, v] of previous) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    }
  }

  it("builds a gated handler that serves the metadata route", async () => {
    await withEnv(OAUTH_ENV, async () => {
      const handler = createRemoteHandler();
      const res = await handler.fetch(
        new Request(`https://mcp.cogdepot.com${OAUTH_PROTECTED_RESOURCE_PATH}`),
      );
      expect(res.status).toBe(200);
      const body = (await res.json()) as Record<string, unknown>;
      expect(body["authorization_servers"]).toEqual([OAUTH_ENV.COGDEPOT_OAUTH_RESOURCE]);
    });
  });

  it("fails fast on a half-configured OAuth env rather than trusting no issuer", () => {
    withEnv(
      { ...OAUTH_ENV, COGDEPOT_OAUTH_CLIENT_ID: undefined },
      () => {
        expect(() => createRemoteHandler()).toThrow(/partially configured/i);
      },
    );
  });

  it("requires sign-in when COGDEPOT_OAUTH_REQUIRE_SIGN_IN is true", async () => {
    await withEnv({ ...OAUTH_ENV, COGDEPOT_OAUTH_REQUIRE_SIGN_IN: "true" }, async () => {
      const handler = createRemoteHandler();
      const res = await handler.fetch(
        new Request("https://mcp.cogdepot.com/", {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
        }),
      );
      expect(res.status).toBe(401);
    });
  });

  it("keeps the keyless server for an anonymous caller when the variable is false or unset", async () => {
    for (const value of ["false", "", undefined]) {
      await withEnv({ ...OAUTH_ENV, COGDEPOT_OAUTH_REQUIRE_SIGN_IN: value }, async () => {
        const handler = createRemoteHandler();
        const res = await handler.fetch(
          new Request("https://mcp.cogdepot.com/", {
            method: "POST",
            headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
            body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }),
          }),
        );
        expect(res.status).not.toBe(401);
      });
    }
  });

  it("refuses a requirement it cannot read, rather than reading it as false", () => {
    withEnv({ ...OAUTH_ENV, COGDEPOT_OAUTH_REQUIRE_SIGN_IN: "yes" }, () => {
      expect(() => createRemoteHandler()).toThrow(/must be "true" or "false"/);
    });
  });

  it("refuses to require sign-in with no OAuth to sign in through", () => {
    withEnv(
      {
        COGDEPOT_OAUTH_ISSUER: undefined,
        COGDEPOT_OAUTH_CLIENT_ID: undefined,
        COGDEPOT_OAUTH_RESOURCE: undefined,
        COGDEPOT_OAUTH_REQUIRE_SIGN_IN: "true",
      },
      () => {
        expect(() => createRemoteHandler()).toThrow(/Sign-in is required but OAuth is not configured/);
      },
    );
  });
});
