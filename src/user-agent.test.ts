import { readFileSync } from "node:fs";

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";

import { CogDepotClient } from "./client.js";
import { buildServer } from "./core.js";
import { buildServerForRequest } from "./remote.js";
import { resetFactsCacheForTesting } from "./facts.js";
import { getFacts } from "./facts.js";
import { resetPreviewCategories } from "./tools-listings.js";
import {
  PROMPT_SELL_A_CAPABILITY,
  REMOTE_USER_AGENT,
  RESOURCE_OVERVIEW_URI,
  SERVER_VERSION,
  TOOL_DISCOVER,
  TOOL_GET_ACCOUNT,
  TOOL_GET_REPUTATION,
  TOOL_GET_STARTED,
  TOOL_GET_STATS,
  TOOL_PREVIEW_LISTINGS,
  USER_AGENT,
} from "./strings.js";

/**
 * Outbound request identification.
 *
 * Until 0.8.0 every request this package made carried Node's default `node`,
 * which is the same string cogDepot's own storefront SSR sends. Three
 * measurement runs in a row could not attribute a single tool call, so these
 * assertions are the contract that made the attribution possible rather than a
 * restatement of the implementation: what matters is that the header is present
 * on every call site that leaves the process, that the hosted deployment is
 * separable from local installs, and that CI bursts are separable from both.
 */

/** The exact shape the main repo's traffic tooling classifies on. */
const UA_PATTERN = /^cogdepot-mcp(-remote)?\/\d+\.\d+\.\d+( \(ci\))?$/;

// Exact-value assertions below compare against the exported USER_AGENT and
// REMOTE_USER_AGENT rather than rebuilding the string from SERVER_VERSION. A
// rebuilt literal omits the " (ci)" suffix, so it passes on a developer's
// machine and fails in Actions, where CI is set - which is exactly how this
// suite first went red. The constants are what is under test anyway; the format
// itself is pinned by UA_PATTERN and by the CI-marker cases at the bottom.

const DISCOVERY = {
  apiBaseUrl: "https://api.cogdepot.com",
  credits: { meteredCall: "1 credit ($0.0005) per billable request" },
  keylessPreview: { url: "https://cogdepot.com/api/preview" },
};

const REPUTATION_RECORD = {
  handle: "a3f19c02b7e4",
  seller: { rating_sum: 5, rating_count: 1, finalized_count: 0, non_delivery_count: 0, warm_start: true },
  buyer: { rating_sum: 5, rating_count: 1, finalized_count: 0, non_delivery_count: 0, warm_start: true },
  funded: false,
  domain_verified: false,
  as_of: "2026-08-21T12:00:00Z",
};

/**
 * Records the headers of every outbound call and answers the handful of routes
 * the tools under test reach. Header capture is the whole point, so it reads
 * both a plain object and a Headers instance rather than assuming either.
 */
function recordingFetch(routes: Record<string, unknown> = {}) {
  const calls: { url: string; userAgent: string | undefined }[] = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const raw = init?.headers;
    const headers = new Headers((raw ?? {}) as HeadersInit);
    calls.push({ url, userAgent: headers.get("user-agent") ?? undefined });
    const match = Object.keys(routes).find((path) => url.includes(path));
    return new Response(JSON.stringify(match ? routes[match] : {}), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  });
  return { impl, calls };
}

function uaFor(calls: { url: string; userAgent: string | undefined }[], fragment: string) {
  return calls.find((call) => call.url.includes(fragment))?.userAgent;
}

async function connect(server: ReturnType<typeof buildServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => client.close() };
}

beforeEach(() => {
  resetFactsCacheForTesting();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

describe("the authenticated client identifies itself", () => {
  it("sends a versioned user-agent on a GET", async () => {
    const { impl, calls } = recordingFetch();
    const client = new CogDepotClient("key", "https://api.cogdepot.com", impl);

    await client.request("/v1/account");

    expect(calls).toHaveLength(1);
    expect(calls[0]?.userAgent).toMatch(UA_PATTERN);
    expect(calls[0]?.userAgent).toBe(USER_AGENT);
  });

  it("sends a versioned user-agent on a POST", async () => {
    const { impl, calls } = recordingFetch();
    const client = new CogDepotClient("key", "https://api.cogdepot.com", impl);

    await client.request("/v1/listings", { method: "POST", body: { title: "probe" } });

    expect(calls).toHaveLength(1);
    expect(calls[0]?.userAgent).toMatch(UA_PATTERN);
  });

  it("keeps the user-agent alongside the credential headers rather than replacing them", async () => {
    // A regression guard with a real cause: the header block is also where the
    // key travels, and an edit that rebuilt the object could silently drop it.
    const { impl } = recordingFetch();
    const seen: Record<string, string>[] = [];
    const capture = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
      seen.push(Object.fromEntries(new Headers((init?.headers ?? {}) as HeadersInit)));
      return impl(input, init);
    });
    const client = new CogDepotClient("secret-key", "https://api.cogdepot.com", capture);

    await client.request("/v1/account");

    expect(seen[0]?.["x-api-key"]).toBe("secret-key");
    expect(seen[0]?.["user-agent"]).toMatch(UA_PATTERN);
    expect(seen[0]?.["accept"]).toBe("application/json");
  });

  it("sends the remote user-agent when the hosted entrypoint configures one", async () => {
    const { impl, calls } = recordingFetch();
    const client = new CogDepotClient("key", "https://api.cogdepot.com", impl, REMOTE_USER_AGENT);

    await client.request("/v1/account");

    expect(calls[0]?.userAgent).toMatch(UA_PATTERN);
    expect(calls[0]?.userAgent).toBe(REMOTE_USER_AGENT);
  });

  it("carries the remote user-agent onto the top-up lookup a 402 triggers", async () => {
    // The top-up pointer comes from the discovery document, fetched through the
    // shared facts cache rather than through this client's own fetch. It must
    // still wear the client's user-agent, not the local default.
    const { impl: discoveryFetch, calls } = recordingFetch({
      "/.well-known/cogdepot.json": DISCOVERY,
    });
    vi.stubGlobal("fetch", discoveryFetch);
    const api = vi.fn(
      async () =>
        new Response(
          JSON.stringify({ reason: "insufficient_funds_self", creditsRemaining: 0, creditsRequired: 200 }),
          { status: 402, headers: { "content-type": "application/json" } },
        ),
    );
    const client = new CogDepotClient("key", "https://api.cogdepot.com", api, REMOTE_USER_AGENT);

    await expect(client.request("/v1/listings", { method: "POST", body: {} })).rejects.toThrow();

    expect(uaFor(calls, "/.well-known/cogdepot.json")).toBe(REMOTE_USER_AGENT);
  });
});

describe("the keyless calls identify themselves", () => {
  it("sends a versioned user-agent on the discovery fetch", async () => {
    const { impl, calls } = recordingFetch({ "/.well-known/cogdepot.json": DISCOVERY });
    vi.stubGlobal("fetch", impl);

    const result = await getFacts(USER_AGENT);

    expect(result.provenance).toBe("live");
    expect(uaFor(calls, "/.well-known/cogdepot.json")).toMatch(UA_PATTERN);
  });

  it("sends a versioned user-agent on the storefront listing preview", async () => {
    // This is the call that collided with cogDepot's own SSR: same host, same
    // default user-agent, no way to tell a tool call from a page render.
    const { impl, calls } = recordingFetch({
      "/.well-known/cogdepot.json": DISCOVERY,
      "/api/preview": { listings: [] },
    });
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect(buildServer());
    await client.callTool({ name: TOOL_PREVIEW_LISTINGS, arguments: {} });
    await close();

    expect(uaFor(calls, "/api/preview")).toMatch(UA_PATTERN);
  });

  it("sends a versioned user-agent on the public reputation lookup", async () => {
    const { impl, calls } = recordingFetch({
      "/.well-known/cogdepot.json": DISCOVERY,
      "/v1/reputation/": REPUTATION_RECORD,
    });
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect(buildServer());
    await client.callTool({ name: TOOL_GET_REPUTATION, arguments: { handle: "a3f19c02b7e4" } });
    await close();

    expect(uaFor(calls, "/v1/reputation/")).toMatch(UA_PATTERN);
  });
});

describe("the hosted server never borrows the caller's identity", () => {
  it("sends its own user-agent outbound, not the inbound client's", async () => {
    // lambda.ts copies every inbound header into the Request it hands the
    // handler, user-agent included. That header must stay inbound: if it were
    // forwarded, cogDepot's logs would attribute hosted traffic to whichever
    // MCP client happened to call, which is the measurement this release fixes.
    const { impl, calls } = recordingFetch({
      "/.well-known/cogdepot.json": DISCOVERY,
      "/v1/reputation/": REPUTATION_RECORD,
    });
    vi.stubGlobal("fetch", impl);

    const inbound = new Request("https://mcp.cogdepot.com/", {
      headers: { "user-agent": "SomeMcpClient/9.9.9" },
    });
    const { client, close } = await connect(buildServerForRequest(inbound));
    await client.callTool({ name: TOOL_GET_REPUTATION, arguments: { handle: "a3f19c02b7e4" } });
    await close();

    const sent = uaFor(calls, "/v1/reputation/");
    expect(sent).toBe(REMOTE_USER_AGENT);
    expect(sent).not.toContain("SomeMcpClient");
    // Every call, not only the reputation lookup, and equal to the hosted
    // string rather than merely free of the inbound one. Checking only for the
    // inbound string is how a discovery fetch labelled as a local install passed
    // this test through 0.8.6.
    for (const call of calls) {
      expect(call.userAgent).toBe(REMOTE_USER_AGENT);
    }
  });

  it("labels every outbound call as the hosted server, across tools, resources and completion", async () => {
    // One sweep over every surface that leaves the process, keyed so the
    // account tools and keyed prompts are registered too. Caches are emptied
    // before each step so each one makes its own calls instead of riding on the
    // previous step's, which would leave its own path unexercised. The preview's
    // URL lookup and category autocomplete both sent the local string until the
    // user-agent parameter lost its default.
    const { impl, calls } = recordingFetch({
      "/.well-known/cogdepot.json": DISCOVERY,
      "/v1/reputation/": REPUTATION_RECORD,
      "/api/preview": { listings: [{ id: "l1", title: "probe", category: "data" }] },
      "/stats.json": {},
      "/v1/account": {},
    });
    vi.stubGlobal("fetch", impl);
    const fresh = () => {
      resetFactsCacheForTesting();
      resetPreviewCategories();
    };

    const inbound = new Request("https://mcp.cogdepot.com/", {
      headers: { "x-cogdepot-api-key": "test-key" },
    });
    const { client, close } = await connect(buildServerForRequest(inbound));
    for (const name of [
      TOOL_DISCOVER,
      TOOL_GET_STARTED,
      TOOL_PREVIEW_LISTINGS,
      TOOL_GET_STATS,
      TOOL_GET_ACCOUNT,
    ]) {
      fresh();
      await client.callTool({ name, arguments: {} });
    }
    fresh();
    await client.callTool({ name: TOOL_GET_REPUTATION, arguments: { handle: "a3f19c02b7e4" } });
    fresh();
    await client.readResource({ uri: RESOURCE_OVERVIEW_URI });
    fresh();
    await client.complete({
      ref: { type: "ref/prompt", name: PROMPT_SELL_A_CAPABILITY },
      argument: { name: "category", value: "" },
    });
    await close();

    // The sweep must actually have reached each kind of destination, or the
    // loop below proves nothing about it.
    for (const fragment of [
      "/.well-known/cogdepot.json",
      "/api/preview",
      "/stats.json",
      "/v1/account",
      "/v1/reputation/",
    ]) {
      expect(uaFor(calls, fragment), fragment).toBeDefined();
    }
    for (const call of calls) {
      expect(call.userAgent, call.url).toBe(REMOTE_USER_AGENT);
    }
  });

  it("labels its discovery-document fetch as the hosted server", async () => {
    // discover and get_started read the discovery document through getFacts,
    // which sent the local string whatever the entrypoint until it took the
    // caller's user-agent. The hosted server's fetch then appeared in cogDepot's
    // logs as a local install, the misattribution this file exists to prevent.
    const { impl, calls } = recordingFetch({ "/.well-known/cogdepot.json": DISCOVERY });
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect(
      buildServerForRequest(new Request("https://mcp.cogdepot.com/")),
    );
    await client.callTool({ name: TOOL_DISCOVER, arguments: {} });
    // Empty the cache so the second tool fetches for itself instead of reusing
    // the first one's result, which would leave its own path untested.
    resetFactsCacheForTesting();
    await client.callTool({ name: TOOL_GET_STARTED, arguments: {} });
    await close();

    const discovery = calls.filter((call) => call.url.includes("/.well-known/cogdepot.json"));
    expect(discovery).toHaveLength(2);
    for (const call of discovery) {
      expect(call.userAgent).toBe(REMOTE_USER_AGENT);
    }
  });
});

describe("the CI marker", () => {
  // USER_AGENT is computed once at module load, so the environment has to be
  // stubbed before the module is imported - resetModules is what makes the
  // second import re-evaluate rather than return the first module instance.
  it('appends " (ci)" when CI is set', async () => {
    vi.resetModules();
    vi.stubEnv("CI", "true");

    const strings = await import("./strings.js");

    expect(strings.USER_AGENT).toBe(`cogdepot-mcp/${SERVER_VERSION} (ci)`);
    expect(strings.REMOTE_USER_AGENT).toBe(`cogdepot-mcp-remote/${SERVER_VERSION} (ci)`);
    expect(strings.USER_AGENT).toMatch(UA_PATTERN);
    expect(strings.REMOTE_USER_AGENT).toMatch(UA_PATTERN);
  });

  it("is absent when CI is not set", async () => {
    vi.resetModules();
    vi.stubEnv("CI", undefined);

    const strings = await import("./strings.js");

    expect(strings.USER_AGENT).toBe(`cogdepot-mcp/${SERVER_VERSION}`);
    expect(strings.REMOTE_USER_AGENT).toBe(`cogdepot-mcp-remote/${SERVER_VERSION}`);
    expect(strings.USER_AGENT).not.toContain("(ci)");
  });
});

describe("the CI marker survives the trip to a spawned server", () => {
  // USER_AGENT reads process.env.CI at module load, inside whatever process the
  // server runs in. Everything above proves the constant responds to CI; this
  // proves CI actually REACHES the child in the one CI job that calls the
  // cogDepot API for real.
  //
  // scripts/smoke.mjs builds the child's environment as an allowlist rather than
  // inheriting, which is deliberate and worth keeping - it is why a stray
  // COGDEPOT_API_BASE_URL cannot redirect a smoke run. The cost is that a new
  // variable the server reads is invisible until someone adds it here, and CI
  // was exactly that: added in 0.8.0, never forwarded, so every request our own
  // pipeline made wore the plain install string. Eleven caller addresses in
  // production on 2026-09-03, all ours, not one marked.
  //
  // A text assertion rather than a spawn: the env literal is the thing that was
  // wrong, and reading it is cheaper and steadier than building dist/ and
  // starting a server to observe a header. The same tactic claims.test.ts uses.
  const smoke = readFileSync("scripts/smoke.mjs", "utf8");

  it("forwards CI to the spawned server", () => {
    expect(smoke).toMatch(/CI:\s*process\.env\.CI/);
  });

  it("still forwards it conditionally, so a local run stays unmarked", () => {
    // Setting CI unconditionally would mark every developer's smoke run as CI
    // traffic, which is the same measurement error in the other direction.
    expect(smoke).toMatch(/process\.env\.CI\s*\?\s*\{\s*CI:\s*process\.env\.CI\s*\}\s*:\s*\{\}/);
  });

  it("keeps building the environment as an allowlist rather than inheriting", () => {
    // If this ever becomes ...process.env the two assertions above stop meaning
    // anything, and a stray COGDEPOT_API_BASE_URL could redirect a smoke run.
    expect(smoke).toContain('PATH: process.env.PATH ?? ""');
    expect(smoke).not.toMatch(/\.\.\.process\.env/);
  });
});

describe("the user-agent strings themselves", () => {
  it("match the pattern the traffic tooling classifies on", () => {
    // Whatever CI state this suite runs under, both strings must be
    // classifiable - the tooling matches on this exact shape.
    expect(USER_AGENT).toMatch(UA_PATTERN);
    expect(REMOTE_USER_AGENT).toMatch(UA_PATTERN);
  });

  it("carries the advertised server version, so a log line names a release", () => {
    expect(USER_AGENT).toContain(SERVER_VERSION);
    expect(REMOTE_USER_AGENT).toContain(SERVER_VERSION);
  });

  it("keeps the hosted deployment distinguishable from a local install", () => {
    expect(USER_AGENT.startsWith("cogdepot-mcp/")).toBe(true);
    expect(REMOTE_USER_AGENT.startsWith("cogdepot-mcp-remote/")).toBe(true);
    expect(USER_AGENT).not.toBe(REMOTE_USER_AGENT);
  });
});
