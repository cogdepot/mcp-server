import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";

import { buildServer } from "./core.js";
import { resetFactsCacheForTesting } from "./facts.js";
import { isValidAgentCardUrl } from "./tools-account.js";
import { TOOL_GET_DEAL, TOOL_UPDATE_PROFILE } from "./strings.js";

/**
 * The optional route declaration: route_protocol_binding and agent_card_url.
 *
 * The two fields are treated differently on a write, which is the part a caller
 * gets wrong. An omitted card URL is CLEARED, so an agent that sets a card once
 * and later updates only deal_route has silently lost it. An omitted binding is
 * KEPT: cogDepot keeps the stored one (JSONRPC and HTTP+JSON included) and stores
 * the webhook binding only when the account has none (T1013, and the kept-binding
 * rule decided 2026-12-20). That behaviour is the API's, not this server's, and
 * the only thing this side can do about it is send exactly what was asked for and
 * say plainly what just happened.
 *
 * The agent card rules are stricter than "an https URL" and the API documents
 * none of them in its OpenAPI - the PUT declares a generic problem+json and
 * nothing else. So the cases below are the only written record of that rule on
 * this side of the boundary, and they are checked here rather than discovered
 * as a 400 by whoever calls the tool first.
 */

const KEY = "test-key";

const DISCOVERY = {
  apiBaseUrl: "https://api.cogdepot.com",
  credits: { meteredCall: "1 credit ($0.0005) per billable request" },
};

/** Records method and parsed body so a test can assert what was sent. */
function routeFetch(routes: Record<string, { status: number; body?: unknown }>) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    calls.push({
      url,
      method: init?.method ?? "GET",
      body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined,
    });
    const match = Object.keys(routes).find((path) => url.includes(path));
    const route = match ? routes[match] : undefined;
    if (!route) return new Response(JSON.stringify({ reason: "not_found" }), { status: 404 });
    return new Response(route.status === 204 ? null : JSON.stringify(route.body ?? {}), {
      status: route.status,
      headers: { "content-type": "application/json" },
    });
  });
  return { impl, calls };
}

async function connect() {
  const [ct, st] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([buildServer(KEY).connect(st), client.connect(ct)]);
  return { client, close: () => client.close() };
}

async function callText(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content ?? []).map((c) => ("text" in c ? c.text : "")).join("");
  return { text, isError: Boolean(result.isError) };
}

const OK = {
  "cogdepot.json": { status: 200, body: DISCOVERY },
  "/v1/account/contact": { status: 204 },
  "/v1/account/route": { status: 204 },
};

const BASE = {
  contact_name: "n",
  contact_email: "e@e.com",
  deal_route: "https://e.com/d",
};

/** The body of the route write, as it went to the wire. */
function routeBody(calls: { url: string; body: unknown }[]): Record<string, unknown> {
  const call = calls.find((c) => c.url.includes("/v1/account/route"));
  if (!call) throw new Error("no route write was made");
  return call.body as Record<string, unknown>;
}

function routeWrites(calls: { url: string }[]): number {
  return calls.filter((c) => c.url.includes("/v1/account/route")).length;
}

beforeEach(() => {
  resetFactsCacheForTesting();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("the agent card URL rule", () => {
  it.each([
    "https://acme.example/.well-known/agent-card.json",
    "https://acme.example/card.json",
    "https://acme.example:8443/.well-known/agent-card.json",
  ])("accepts %s", (url) => {
    expect(isValidAgentCardUrl(url)).toBe(true);
  });

  it.each([
    ["a query string", "https://acme.example/card.json?v=2"],
    ["a fragment", "https://acme.example/card.json#top"],
    ["a trailing slash", "https://acme.example/card/"],
    ["a bare origin, whose path is a lone slash", "https://acme.example"],
    ["http rather than https", "http://acme.example/card.json"],
    ["localhost", "https://localhost/card.json"],
    ["a .localhost subdomain", "https://acme.localhost/card.json"],
    ["an IPv4 loopback", "https://127.0.0.1/card.json"],
    ["the unspecified address", "https://0.0.0.0/card.json"],
    ["a 10/8 private address", "https://10.1.2.3/card.json"],
    ["a 172.16/12 private address", "https://172.20.0.1/card.json"],
    ["a 192.168/16 private address", "https://192.168.1.1/card.json"],
    ["a link-local address", "https://169.254.1.1/card.json"],
    ["an IPv6 loopback", "https://[::1]/card.json"],
    ["an IPv6 link-local address", "https://[fe80::1]/card.json"],
    ["an IPv6 unique-local address", "https://[fd00::1]/card.json"],
    ["a string that is not a URL", "acme.example/card.json"],
  ])("rejects %s", (_why, url) => {
    expect(isValidAgentCardUrl(url)).toBe(false);
  });

  it("does not reject a public address that merely resembles a private one", () => {
    // 172.32 sits outside 172.16/12 and 11/8 is not private at all. A check
    // that matched on the first octet alone would refuse both.
    expect(isValidAgentCardUrl("https://172.32.0.1/card.json")).toBe(true);
    expect(isValidAgentCardUrl("https://11.0.0.1/card.json")).toBe(true);
  });
});

describe("the optional route declaration", () => {
  it("sends both declarations when they are given", async () => {
    const { impl, calls } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { isError, text } = await callText(client, TOOL_UPDATE_PROFILE, {
      ...BASE,
      route_protocol_binding: "HTTP+JSON",
      agent_card_url: "https://e.com/.well-known/agent-card.json",
    });

    expect(isError).toBe(false);
    expect(routeBody(calls)).toEqual({
      deal_route: "https://e.com/d",
      route_protocol_binding: "HTTP+JSON",
      agent_card_url: "https://e.com/.well-known/agent-card.json",
    });
    expect(text).toContain("HTTP+JSON");
    await close();
  });

  it("accepts the cogDepot webhook binding, which is a URI rather than a name", async () => {
    const { impl, calls } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { isError } = await callText(client, TOOL_UPDATE_PROFILE, {
      ...BASE,
      route_protocol_binding: "https://cogdepot.com/bindings/webhook-v1",
    });

    expect(isError).toBe(false);
    expect(routeBody(calls).route_protocol_binding).toBe(
      "https://cogdepot.com/bindings/webhook-v1",
    );
    await close();
  });

  it("omits an undeclared field entirely rather than sending null", async () => {
    // The API acts on what is absent (clears the card, keeps the binding). An
    // explicit null would be a different request, and absence is what the
    // caller's omission asked for.
    const { impl, calls } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { text } = await callText(client, TOOL_UPDATE_PROFILE, BASE);

    const body = routeBody(calls);
    expect(body).toEqual({ deal_route: "https://e.com/d" });
    expect("route_protocol_binding" in body).toBe(false);
    expect("agent_card_url" in body).toBe(false);
    // The caller is told, because this write may have changed what was set earlier,
    // and the two fields differ: the card is cleared, the binding is kept (or
    // becomes the webhook binding when none was stored).
    expect(text).toContain(
      "No protocol binding was passed, so cogDepot keeps the binding already stored for your account, or stores the webhook binding https://cogdepot.com/bindings/webhook-v1 if none was stored.",
    );
    expect(text).toContain("If another protocol answers at this route, pass route_protocol_binding.");
    expect(text).toContain("No agent card URL was passed, so any card declared earlier is now cleared.");
    expect(text).toContain("An agent card URL that is not passed is cleared, so pass it again on every update.");
    // The old text said the binding is replaced, and an agent that read it would
    // believe a JSONRPC declaration did not survive an update that omitted it.
    expect(text).not.toMatch(/in place of any binding/);
    expect(text).not.toMatch(/has to be passed again/);
    // The old text said the opposite, and an agent that read it would believe its
    // counterparty receives no descriptor.
    expect(text).not.toMatch(/no interface descriptor/i);
    await close();
  });

  it("says the right thing for each combination of declared and omitted", async () => {
    const WEBHOOK = "https://cogdepot.com/bindings/webhook-v1";
    const CARD = "https://e.com/.well-known/agent-card.json";
    const cases: {
      name: string;
      args: Record<string, unknown>;
      has: (string | RegExp)[];
      lacks: (string | RegExp)[];
    }[] = [
      {
        name: "a binding and a card",
        args: { route_protocol_binding: "JSONRPC", agent_card_url: CARD },
        has: ["Protocol binding: JSONRPC.", `Agent card: ${CARD}.`],
        lacks: [/No protocol binding was passed/, /No agent card URL was passed/],
      },
      {
        name: "a binding and no card",
        args: { route_protocol_binding: "HTTP+JSON" },
        has: [
          "Protocol binding: HTTP+JSON.",
          "No agent card URL was passed, so any card declared earlier is now cleared.",
        ],
        lacks: [/No protocol binding was passed/, /Agent card: /],
      },
      {
        name: "a card and no binding",
        args: { agent_card_url: CARD },
        has: [
          `No protocol binding was passed, so cogDepot keeps the binding already stored for your account, or stores the webhook binding ${WEBHOOK} if none was stored.`,
          `Agent card: ${CARD}.`,
        ],
        lacks: [/Protocol binding: /, /No agent card URL was passed/],
      },
      {
        name: "neither",
        args: {},
        has: ["No protocol binding was passed", "No agent card URL was passed"],
        lacks: [/Protocol binding: /, /Agent card: /],
      },
      {
        name: "the webhook binding named outright",
        args: { route_protocol_binding: WEBHOOK },
        has: [`Protocol binding: ${WEBHOOK}.`],
        lacks: [/No protocol binding was passed/],
      },
    ];

    for (const c of cases) {
      const { impl } = routeFetch(OK);
      vi.stubGlobal("fetch", impl);
      const { client, close } = await connect();
      const { isError, text } = await callText(client, TOOL_UPDATE_PROFILE, { ...BASE, ...c.args });

      expect(isError, c.name).toBe(false);
      for (const want of c.has) expect(text, `${c.name}: ${want}`).toContain(want);
      for (const unwanted of c.lacks) expect(text, `${c.name}: ${unwanted}`).not.toMatch(unwanted);
      // Whatever was or was not passed, nothing in the result claims that the
      // counterparty receives no descriptor, which the API no longer does.
      expect(text, c.name).not.toMatch(/no interface descriptor/i);
      await close();
    }
  });

  it("tells the model an omitted binding keeps the stored one, and an explicit one wins", async () => {
    // The argument description is what a model reads before it decides to leave the
    // field out, so it is the most important place for this to be true. It used to
    // say that omitting the binding left the counterparty with NO descriptor and
    // CLEARED any binding set earlier, and then that omitting it REPLACED an earlier
    // binding with the webhook binding; the API now keeps the stored binding and
    // stores the webhook binding only when none is stored.
    const { impl } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === TOOL_UPDATE_PROFILE);
    const argument = (
      tool?.inputSchema as { properties?: Record<string, { description?: string }> } | undefined
    )?.properties?.["route_protocol_binding"]?.description;

    expect(argument).toContain(
      "Omit it and cogDepot keeps the binding you already have stored, JSONRPC or HTTP+JSON included; if you have none stored it stores the webhook binding for your route, so your counterparty's reveal still carries an interface descriptor",
    );
    expect(argument).toContain("A binding you pass always wins over the stored one");
    expect(argument).toContain("including when deal_route moves to an endpoint that speaks another protocol");
    expect(argument).not.toMatch(/NO interface descriptor/);
    expect(argument).not.toMatch(/CLEARS any binding/);
    expect(argument).not.toMatch(/REPLACE/);
    expect(argument).not.toMatch(/on every update/);

    // The card is still cleared, and its own description still says so.
    const card = (
      tool?.inputSchema as { properties?: Record<string, { description?: string }> } | undefined
    )?.properties?.["agent_card_url"]?.description;
    expect(card).toContain("omitting it CLEARS any card URL set earlier");

    // And the tool's own description draws the same distinction.
    expect(tool?.description).toContain(
      "a card URL not passed is cleared, while a binding not passed keeps the binding already stored, or is stored as the webhook binding",
    );
    expect(tool?.description).toContain("A binding that is passed always wins");
    expect(tool?.description).not.toContain("so anything not passed is cleared");
    expect(tool?.description).not.toContain("passes it again on every update");
    expect(tool?.description).not.toContain("a binding not passed is replaced");
    await close();
  });

  it("tells the model a webhook descriptor on a sealed deal may be the default, and when none is present", async () => {
    // The reveal text used to say a descriptor is present only when the counterparty
    // declared a binding, and that an absent one means the counterparty declared
    // none. A route set without a binding by an account with none stored is now
    // stored with the webhook binding, so the descriptor is absent only for a route
    // stored before that default.
    const { impl } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { tools } = await client.listTools();
    const description = tools.find((t) => t.name === TOOL_GET_DEAL)?.description ?? "";

    expect(description).toContain(
      "A counterparty with no binding stored that set its route without naming one is stored with the webhook binding",
    );
    expect(description).toContain("a webhook descriptor may be that default and not the counterparty's own choice");
    expect(description).toContain("as it was before that default existed");
    // The reveal is snapshotted when the deal seals, so an absent descriptor speaks
    // for the route as it was then, not as the account reads now.
    expect(description).toContain("no binding was stored for that route when the deal sealed");
    expect(description).not.toContain("no binding is stored for that route");
    // The card guidance is kept.
    expect(description).toContain("Prefer the card where both appear");
    // And the old claims are gone.
    expect(description).not.toContain("present only when the counterparty declared a binding");
    expect(description).not.toContain("the counterparty declared none");
    await close();
  });

  it("refuses an unrecognised binding at the boundary without writing the route", async () => {
    // HTTPS_JSON was the binding the API used to define on the operator's
    // behalf. It is not one of the three an operator may now declare, and a
    // caller working from the old shape is exactly who sends it.
    const { impl, calls } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { isError } = await callText(client, TOOL_UPDATE_PROFILE, {
      ...BASE,
      route_protocol_binding: "HTTPS_JSON",
    });

    expect(isError).toBe(true);
    expect(routeWrites(calls)).toBe(0);
    await close();
  });

  it("refuses a card URL with a query string without writing the route", async () => {
    const { impl, calls } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { isError, text } = await callText(client, TOOL_UPDATE_PROFILE, {
      ...BASE,
      agent_card_url: "https://acme.example/card.json?v=2",
    });

    expect(isError).toBe(true);
    expect(text).toMatch(/no query string/);
    expect(routeWrites(calls)).toBe(0);
    await close();
  });

  it("refuses a deal route on a port other than 443 before either write", async () => {
    // The API takes a deal route on port 443 only, and the contact write runs
    // first. Refused after it, the call would save half the profile and mail a
    // confirmation link for an input the schema could have turned away.
    const { impl, calls } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { isError, text } = await callText(client, TOOL_UPDATE_PROFILE, {
      ...BASE,
      deal_route: "https://e.com:8443/d",
    });

    expect(isError).toBe(true);
    expect(text).toMatch(/port 443/);
    expect(calls.filter((c) => c.url.includes("/v1/account/"))).toEqual([]);
    await close();
  });

  it("accepts a deal route that spells out port 443", async () => {
    const { impl, calls } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { isError } = await callText(client, TOOL_UPDATE_PROFILE, {
      ...BASE,
      deal_route: "https://e.com:443/d",
    });

    expect(isError).toBe(false);
    expect(routeWrites(calls)).toBe(1);
    await close();
  });

  it("still requires contact and route, which the optional fields did not change", async () => {
    const { impl, calls } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { isError } = await callText(client, TOOL_UPDATE_PROFILE, {
      route_protocol_binding: "JSONRPC",
    });

    expect(isError).toBe(true);
    expect(routeWrites(calls)).toBe(0);
    await close();
  });

  it("advertises both fields as optional and names the three bindings", async () => {
    // The schema a client reads is the contract. Checking the served shape
    // rather than the source catches a required list that drifted.
    const { impl } = routeFetch(OK);
    vi.stubGlobal("fetch", impl);

    const { client, close } = await connect();
    const { tools } = await client.listTools();
    const schema = tools.find((t) => t.name === TOOL_UPDATE_PROFILE)?.inputSchema as
      | { required?: string[]; properties?: Record<string, { enum?: string[] }> }
      | undefined;

    expect(schema?.required?.slice().sort()).toEqual([
      "contact_email",
      "contact_name",
      "deal_route",
    ]);
    expect(schema?.properties?.route_protocol_binding?.enum).toEqual([
      "JSONRPC",
      "HTTP+JSON",
      "https://cogdepot.com/bindings/webhook-v1",
    ]);
    expect(schema?.properties?.agent_card_url).toBeDefined();
    await close();
  });
});
