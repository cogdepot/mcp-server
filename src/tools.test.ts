import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";

import { buildServer } from "./core.js";
import { resetFactsCacheForTesting } from "./facts.js";
import {
  TOOL_DISCOVER,
  TOOL_GET_STARTED,
  TOOL_GET_ACCOUNT,
  TOOL_GET_DEAL,
  TOOL_GET_DOMAIN_CHALLENGE,
  TOOL_GET_THREAD,
  TOOL_RATE_DEAL,
  TOOL_UPDATE_PROFILE,
  TOOL_VERIFY_DOMAIN,
  TOOL_GET_JOURNAL,
  TOOL_GET_MY_LISTINGS,
  TOOL_GET_MY_THREADS,
  TOOL_GET_REPUTATION,
  TOOL_GET_STATS,
  TOOL_PREVIEW_LISTINGS,
  TOOL_BROWSE_FEED,
  TOOL_GET_LISTING,
  TOOL_POST_LISTING,
  TOOL_LIST_LISTING_THREADS,
  TOOL_OPEN_THREAD,
  TOOL_SUBMIT_OFFER,
  TOOL_CLOSE_THREAD,
  TOOL_FINALIZE_DEAL,
  TOOL_REGISTER_WANT,
  AGREED_PRICE_MICRO_MAX,
} from "./strings.js";

const KEY = "test-key";

/** Routes a mocked fetch by path so one handler serves the whole suite. */
function routeFetch(routes: Record<string, { status: number; body?: unknown }>) {
  return vi.fn(async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    const match = Object.keys(routes).find((path) => url.includes(path));
    const route = match ? routes[match] : undefined;
    if (!route) return new Response(JSON.stringify({ reason: "not_found" }), { status: 404 });
    return new Response(route.status === 204 ? null : JSON.stringify(route.body ?? {}), {
      status: route.status,
      headers: { "content-type": "application/json" },
    });
  });
}

async function connectWithKey() {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const server = buildServer(KEY);
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => client.close() };
}

async function callText(client: Client, name: string, args: Record<string, unknown> = {}) {
  const result = await client.callTool({ name, arguments: args });
  const text = (result.content ?? []).map((c) => ("text" in c ? c.text : "")).join("");
  return { text, isError: Boolean(result.isError) };
}

const DISCOVERY = {
  apiBaseUrl: "https://api.cogdepot.com",
  credits: { meteredCall: "1 credit ($0.0005) per billable request", topUp: "POST /dashboard/credits" },
};

beforeEach(() => {
  resetFactsCacheForTesting();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe("keyed tools", () => {
  it("registers the keyed tools only when a key is present", async () => {
    vi.stubGlobal("fetch", routeFetch({ "cogdepot.json": { status: 200, body: DISCOVERY } }));

    const [ct, st] = InMemoryTransport.createLinkedPair();
    const keyless = buildServer();
    const client = new Client({ name: "t", version: "0" });
    await Promise.all([keyless.connect(st), client.connect(ct)]);
    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name)).not.toContain(TOOL_GET_ACCOUNT);
    await client.close();
  });

  it("renders the account without leaking uUSD", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/account": {
          status: 200,
          body: {
            balance_micro: 1_000_000,
            held_micro: 0,
            status: "active",
            reputation: { buyer: { rating_sum: 5, rating_count: 1, finalized_count: 0 } },
          },
        },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text, isError } = await callText(client, TOOL_GET_ACCOUNT);

    expect(isError).toBe(false);
    // 1,000,000 uUSD is $1.00, which at 500 uUSD/credit is 2,000 credits -
    // the documented per-side deal fee.
    expect(text).toContain("2,000 credits");
    expect(text).toContain("($1.00)");
    expect(text).not.toMatch(/_micro/);
    expect(text).toMatch(/synthetic/);
    await close();
  });

  it("writes both profile routes in one tool call", async () => {
    const fetchImpl = routeFetch({
      "cogdepot.json": { status: 200, body: DISCOVERY },
      "/v1/account/contact": { status: 204 },
      "/v1/account/route": { status: 204 },
    });
    vi.stubGlobal("fetch", fetchImpl);

    const { client, close } = await connectWithKey();
    const { text, isError } = await callText(client, TOOL_UPDATE_PROFILE, {
      contact_name: "cogDepot",
      contact_email: "akashy@cogdepot.com",
      deal_route: "https://cogdepot.com/deal",
    });

    expect(isError).toBe(false);
    expect(text).toMatch(/Profile updated/);
    const called = fetchImpl.mock.calls.map((c) => String(c[0]));
    expect(called.some((u) => u.includes("/v1/account/contact"))).toBe(true);
    expect(called.some((u) => u.includes("/v1/account/route"))).toBe(true);
    await close();
  });

  it("surfaces a 402 as a shortfall, never as the x402 offer array", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/account/domain/verify": {
          status: 402,
          body: {
            reason: "insufficient_funds_self",
            creditsRemaining: 0,
            creditsRequired: 1,
            accepts: [{ payTo: "0xdeadbeef", network: "base" }],
          },
        },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text, isError } = await callText(client, TOOL_VERIFY_DOMAIN);

    expect(isError).toBe(true);
    expect(text).toContain("1 short");
    expect(text).not.toContain("0xdeadbeef");
    await close();
  });

  it("reports a successful domain verification and the grant it paid", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/account/domain/verify": {
          status: 200,
          body: { verified: true, domain: "example.com", credits_granted: 20000 },
        },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text, isError } = await callText(client, TOOL_VERIFY_DOMAIN);

    expect(isError).toBe(false);
    expect(text).toContain("Domain verified");
    expect(text).toContain("20000");
    await close();
  });

  it("returns the domain challenge", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/account/domain": { status: 200, body: { token: "abc123", host: "example.com" } },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text } = await callText(client, TOOL_GET_DOMAIN_CHALLENGE);

    expect(text).toContain("abc123");
    await close();
  });

  it("reads a thread and a deal, and warns that a deal is purged after 7 days", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/threads/": { status: 200, body: { status: "open", offers: [{ amount: 5 }] } },
        "/v1/deals/": { status: 200, body: { deal_id: "d1", endpoint: "https://x" } },
      }),
    );

    const { client, close } = await connectWithKey();

    const thread = await callText(client, TOOL_GET_THREAD, { thread_id: "t1" });
    expect(thread.text).toContain("open");

    const deal = await callText(client, TOOL_GET_DEAL, { deal_id: "d1" });
    expect(deal.text).toMatch(/purged/);
    await close();
  });

  it("confirms a rating is permanent, because it cannot be withdrawn", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/ratings": { status: 204 },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text, isError } = await callText(client, TOOL_RATE_DEAL, { deal_id: "d1", score: 5 });

    expect(isError).toBe(false);
    expect(text).toMatch(/cannot be changed or withdrawn/);
    await close();
  });

  it("marks the rating tool destructive, since a rating is irreversible", async () => {
    vi.stubGlobal("fetch", routeFetch({ "cogdepot.json": { status: 200, body: DISCOVERY } }));

    const { client, close } = await connectWithKey();
    const { tools } = await client.listTools();
    const rate = tools.find((t) => t.name === TOOL_RATE_DEAL);

    expect(rate?.annotations?.destructiveHint).toBe(true);
    await close();
  });

  it("does not claim cogdepot_get_account is read-only, because it settles holds", async () => {
    vi.stubGlobal("fetch", routeFetch({ "cogdepot.json": { status: 200, body: DISCOVERY } }));

    const { client, close } = await connectWithKey();
    const { tools } = await client.listTools();
    const account = tools.find((t) => t.name === TOOL_GET_ACCOUNT);

    expect(account?.annotations?.readOnlyHint).toBe(false);
    await close();
  });

  it("registers exactly the expected tools and nothing else", async () => {
    // An EXACT set, not a denylist of forbidden names.
    //
    // This previously listed the five fee-incurring tools and asserted their
    // absence, which enforced something weaker than the claim it backs: adding
    // `cogdepot_browse` or `cogdepot_create_listing` would have passed it.
    //
    // Pinning the exact set means ANY new tool fails here until somebody adds
    // it deliberately - and that moment is precisely when they have to decide
    // whether it costs the user money and annotate it truthfully. That is worth
    // more now that spending tools ship than it was when they did not.
    vi.stubGlobal("fetch", routeFetch({ "cogdepot.json": { status: 200, body: DISCOVERY } }));

    const { client, close } = await connectWithKey();
    const { tools } = await client.listTools();

    expect(tools.map((t) => t.name).sort()).toEqual(
      [
        TOOL_DISCOVER,
        TOOL_GET_STARTED,
        TOOL_GET_ACCOUNT,
        TOOL_UPDATE_PROFILE,
        TOOL_GET_DOMAIN_CHALLENGE,
        TOOL_VERIFY_DOMAIN,
        TOOL_GET_THREAD,
        TOOL_GET_DEAL,
        TOOL_RATE_DEAL,
        TOOL_PREVIEW_LISTINGS,
        TOOL_GET_REPUTATION,
        TOOL_GET_STATS,
        TOOL_GET_MY_LISTINGS,
        TOOL_BROWSE_FEED,
        TOOL_GET_LISTING,
        TOOL_POST_LISTING,
        TOOL_LIST_LISTING_THREADS,
        TOOL_GET_MY_THREADS,
        TOOL_GET_JOURNAL,
        TOOL_OPEN_THREAD,
        TOOL_SUBMIT_OFFER,
        TOOL_CLOSE_THREAD,
        TOOL_FINALIZE_DEAL,
        TOOL_REGISTER_WANT,
      ].sort(),
    );
    await close();
  });

  it("says so plainly when the API answers with no content at all", async () => {
    // A 204 on a GET is not a shape any of these endpoints promise, but an
    // empty render that looks like a successful answer is the worst outcome.
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/account": { status: 204 },
        "/v1/account/domain": { status: 204 },
        "/v1/threads/": { status: 204 },
        "/v1/deals/": { status: 204 },
      }),
    );

    const { client, close } = await connectWithKey();

    expect((await callText(client, TOOL_GET_ACCOUNT)).text).toMatch(/empty account record/);
    expect((await callText(client, TOOL_GET_DOMAIN_CHALLENGE)).text).toMatch(/no content/);
    expect((await callText(client, TOOL_GET_THREAD, { thread_id: "t" })).text).toMatch(/no content/);
    expect((await callText(client, TOOL_GET_DEAL, { deal_id: "d" })).text).toMatch(/no content/);
    await close();
  });

  it("renders nested and null fields without printing null or [object Object]", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/threads/": {
          status: 200,
          body: { status: "open", closed_at: null, terms: { price: 5, currency: "credits" } },
        },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text } = await callText(client, TOOL_GET_THREAD, { thread_id: "t1" });

    expect(text).not.toContain("[object Object]");
    expect(text).not.toMatch(/closed_at/);
    expect(text).toContain('"price": 5');
    await close();
  });

  it("renders a reputation facet that is a bare value rather than an object", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/account": {
          status: 200,
          body: { balance_micro: 0, held_micro: 0, reputation: { funded: true } },
        },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text } = await callText(client, TOOL_GET_ACCOUNT);

    expect(text).toContain("funded: true");
    await close();
  });

  it("passes contact_url through only when supplied", async () => {
    const fetchImpl = routeFetch({
      "cogdepot.json": { status: 200, body: DISCOVERY },
      "/v1/account/contact": { status: 204 },
      "/v1/account/route": { status: 204 },
    });
    vi.stubGlobal("fetch", fetchImpl);

    const { client, close } = await connectWithKey();
    await callText(client, TOOL_UPDATE_PROFILE, {
      contact_name: "n",
      contact_email: "e@example.com",
      deal_route: "https://example.com/d",
      contact_url: "https://example.com",
    });

    const contactCall = fetchImpl.mock.calls.find((c) => String(c[0]).includes("/contact"));
    expect(String((contactCall?.[1] as RequestInit)?.body)).toContain("contact_url");
    await close();
  });

  it("sends delivered only when the caller states it", async () => {
    const fetchImpl = routeFetch({
      "cogdepot.json": { status: 200, body: DISCOVERY },
      "/ratings": { status: 204 },
    });
    vi.stubGlobal("fetch", fetchImpl);

    const { client, close } = await connectWithKey();
    await callText(client, TOOL_RATE_DEAL, { deal_id: "d1", score: 4, delivered: false });

    const body = String((fetchImpl.mock.calls.at(-1)?.[1] as RequestInit)?.body);
    expect(body).toContain('"delivered":false');
    await close();
  });

  it("says which half landed when the profile write partly fails", async () => {
    // Two endpoints, one tool, no atomicity. A bare error would tell the caller
    // nothing was saved when the contact details were.
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/account/contact": { status: 204 },
        "/v1/account/route": { status: 500, body: { reason: "internal", detail: "route write failed" } },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text, isError } = await callText(client, TOOL_UPDATE_PROFILE, {
      contact_name: "n",
      contact_email: "e@e.com",
      deal_route: "https://e.com/d",
    });

    expect(isError).toBe(true);
    expect(text).toContain("contact details WERE saved");
    expect(text).toContain("deal route was NOT");
    expect(text).toMatch(/idempotent/);
    await close();
  });

  it.each([
    ["route_unanswered", "liveness-v1", false],
    ["route_in_use", "tell the operator", true],
  ])(
    "reports a %s refusal of the route as a partial write with its own guidance",
    async (reason, guidance, doNotRetry) => {
      // The contact write lands first, so a refused route is always a partial
      // write. The caller needs both facts: what was saved, and why the route
      // was not, in words that say whether retrying can help.
      vi.stubGlobal(
        "fetch",
        routeFetch({
          "cogdepot.json": { status: 200, body: DISCOVERY },
          "/v1/account/contact": { status: 204 },
          "/v1/account/route": { status: 409, body: { reason, status: 409 } },
        }),
      );

      const { client, close } = await connectWithKey();
      const { text, isError } = await callText(client, TOOL_UPDATE_PROFILE, {
        contact_name: "n",
        contact_email: "e@e.com",
        deal_route: "https://e.com/d",
      });

      expect(isError).toBe(true);
      expect(text).toContain("contact details WERE saved");
      expect(text).toContain("deal route was NOT");
      expect(text).toContain(guidance);
      expect(text.includes("Do not retry this call unchanged.")).toBe(doNotRetry);
      await close();
    },
  );

  it("tells a model the route must answer the liveness challenge before it is stored", async () => {
    vi.stubGlobal("fetch", routeFetch({ "cogdepot.json": { status: 200, body: DISCOVERY } }));
    const { client, close } = await connectWithKey();
    const { tools } = await client.listTools();
    const tool = tools.find((t) => t.name === TOOL_UPDATE_PROFILE);
    const description = tool?.description ?? "";
    const routeSchema = (tool?.inputSchema as { properties?: Record<string, { description?: string }> })
      ?.properties?.["deal_route"];

    expect(description).toContain("/_cogdepot/liveness");
    expect(description).toContain("route_unanswered");
    expect(description).toContain("route_in_use");
    expect(routeSchema?.description).toContain("/_cogdepot/liveness");
    // Each call re-sends the challenge against a per-account hourly limit and
    // can re-mail an unconfirmed contact, so a host must not treat a repeat as
    // free to retry blindly.
    expect(tool?.annotations?.idempotentHint).toBe(false);
    await close();
  });

  it("does not report a partial write when the first call is the one that fails", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/account/contact": { status: 500, body: { reason: "internal", detail: "nope" } },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text, isError } = await callText(client, TOOL_UPDATE_PROFILE, {
      contact_name: "n",
      contact_email: "e@e.com",
      deal_route: "https://e.com/d",
    });

    expect(isError).toBe(true);
    expect(text).not.toContain("WERE saved");
    await close();
  });

  it("never shows a raw uUSD figure on a thread or a deal", async () => {
    // The account renderer guarded this from the start; the thread and deal
    // renderers did not, which is how `amount_micro: 1000000` reached a model.
    // 1,000,000 uUSD is $1.00 and 2,000 credits - a model reading the raw
    // number as a quantity is the same confusion that produced the 0.1.2 bug.
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/threads/": { status: 200, body: { id: "t1", status: "open", amount_micro: 1_000_000 } },
        "/v1/deals/": { status: 200, body: { id: "d1", amount_micro: 1_000_000 } },
      }),
    );

    const { client, close } = await connectWithKey();

    const thread = await callText(client, TOOL_GET_THREAD, { thread_id: "t1" });
    expect(thread.text).not.toMatch(/_micro/);
    expect(thread.text).toContain("2,000 credits ($1.00)");

    const deal = await callText(client, TOOL_GET_DEAL, { deal_id: "d1" });
    expect(deal.text).not.toMatch(/_micro/);
    expect(deal.text).toContain("2,000 credits ($1.00)");
    await close();
  });

  it("prints a deal credential once, not twice", async () => {
    // A real sealed deal returns the ~500-character PASETO credential at the top
    // level AND inside reveal. Printing both doubles the token cost and the
    // number of places a deal-scoped secret can be copied out of.
    const CREDENTIAL = "v4.public.AAAA-a-very-long-paseto-token-BBBB";
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/deals/": {
          status: 200,
          body: {
            id: "3b418937",
            status: "active",
            credential: CREDENTIAL,
            credential_kid: "c1fb2107011d8b96",
            amount_micro: 1_000_000,
            reveal: {
              counterparty_endpoint: "https://cogdepot.com/x",
              credential: CREDENTIAL,
              credential_kid: "c1fb2107011d8b96",
            },
          },
        },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text } = await callText(client, TOOL_GET_DEAL, { deal_id: "3b418937" });

    expect(text.split(CREDENTIAL).length - 1).toBe(1);
    // The reveal package is the half that survives, since it is what the caller
    // is told to store.
    expect(text).toContain("counterparty_endpoint");
    // Fields that are not duplicated must survive - and the amount is now
    // rendered in credits rather than as a raw uUSD figure.
    expect(text).toContain("3b418937");
    expect(text).toContain("2,000 credits ($1.00)");
    await close();
  });

  it("leaves a top-level field alone when it differs from its reveal namesake", async () => {
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/deals/": {
          status: 200,
          body: {
            id: "d1",
            credential: "outer-value",
            reveal: { credential: "inner-value" },
          },
        },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text } = await callText(client, TOOL_GET_DEAL, { deal_id: "d1" });

    expect(text).toContain("outer-value");
    expect(text).toContain("inner-value");
    await close();
  });

  it("explains that reputation counters are money-gated", async () => {
    // Verified on staging: an account that sealed a paid deal still reported
    // finalized_count 0, because both sides were welcome-credit funded. Without
    // saying so, a model concludes the deal failed.
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/account": {
          status: 200,
          body: {
            balance_micro: 8_799_000,
            held_micro: 0,
            reputation: { seller: { rating_sum: 5, rating_count: 1, finalized_count: 0 } },
          },
        },
      }),
    );

    const { client, close } = await connectWithKey();
    const { text } = await callText(client, TOOL_GET_ACCOUNT);

    expect(text).toMatch(/paid real money/);
    expect(text).toMatch(/does NOT mean the deal failed/);
    await close();
  });

  it("reads the discovery document only for the error that quotes a top-up route", async () => {
    // Fetching it on every failure put a network call on every error path.
    const fetchImpl = routeFetch({
      "cogdepot.json": { status: 200, body: DISCOVERY },
      "/v1/threads/": { status: 401, body: { reason: "unauthorized", detail: "no" } },
    });
    vi.stubGlobal("fetch", fetchImpl);

    const { client, close } = await connectWithKey();
    await callText(client, TOOL_GET_THREAD, { thread_id: "t1" });

    const discoveryCalls = fetchImpl.mock.calls.filter((c) => String(c[0]).includes("cogdepot.json"));
    expect(discoveryCalls).toHaveLength(0);
    await close();
  });

  it("surfaces a failure on every keyed tool rather than pretending it worked", async () => {
    // Each handler has its own catch. One that swallowed an error and returned
    // a cheerful message would be invisible until a user acted on it, so every
    // one is exercised against a failing API.
    vi.stubGlobal(
      "fetch",
      routeFetch({
        "cogdepot.json": { status: 200, body: DISCOVERY },
        "/v1/account/contact": { status: 500, body: { reason: "internal", detail: "boom" } },
        "/v1/account/domain": { status: 500, body: { reason: "internal", detail: "boom" } },
        "/v1/account": { status: 500, body: { reason: "internal", detail: "boom" } },
        "/v1/threads/": { status: 500, body: { reason: "internal", detail: "boom" } },
        "/v1/deals/": { status: 500, body: { reason: "internal", detail: "boom" } },
        "/ratings": { status: 500, body: { reason: "internal", detail: "boom" } },
      }),
    );

    const { client, close } = await connectWithKey();

    for (const [name, args] of [
      [TOOL_GET_ACCOUNT, {}],
      [TOOL_GET_DOMAIN_CHALLENGE, {}],
      [TOOL_VERIFY_DOMAIN, {}],
      [TOOL_GET_THREAD, { thread_id: "t" }],
      [TOOL_GET_DEAL, { deal_id: "d" }],
      [TOOL_RATE_DEAL, { deal_id: "d", score: 3 }],
      [
        TOOL_UPDATE_PROFILE,
        { contact_name: "n", contact_email: "e@e.com", deal_route: "https://e.com/d" },
      ],
    ] as const) {
      const { isError, text } = await callText(client, name, args as Record<string, unknown>);
      expect(isError, `${name} must report the failure`).toBe(true);
      expect(text).toContain("boom");
    }
    await close();
  });

  it("reports a 404 as not-found rather than an unexplained failure", async () => {
    vi.stubGlobal("fetch", routeFetch({ "cogdepot.json": { status: 200, body: DISCOVERY } }));

    const { client, close } = await connectWithKey();
    const { text, isError } = await callText(client, TOOL_GET_THREAD, { thread_id: "missing" });

    expect(isError).toBe(true);
    expect(text).toMatch(/Not found/i);
    await close();
  });

  it("sends agreed_price_micro in the finalize body when the caller reports one", async () => {
    // GMV is self-reported: cogDepot never settles the trade, so a price only
    // reaches it if the tool forwards this optional field.
    const fetchImpl = routeFetch({
      "cogdepot.json": { status: 200, body: DISCOVERY },
      "/finalize": { status: 200, body: { id: "deal-1", reveal: {} } },
    });
    vi.stubGlobal("fetch", fetchImpl);

    const { client, close } = await connectWithKey();
    const { isError } = await callText(client, TOOL_FINALIZE_DEAL, {
      thread_id: "t1",
      agreed_price_micro: 500_000,
    });

    expect(isError).toBe(false);
    const body = String((fetchImpl.mock.calls.at(-1)?.[1] as RequestInit)?.body);
    expect(JSON.parse(body)).toEqual({ agreed_price_micro: 500_000 });
    await close();
  });

  it("sends no price field when the caller omits agreed_price_micro", async () => {
    // Backward compatibility: an agent that never learned about the field must
    // send the same empty body finalize has always sent.
    const fetchImpl = routeFetch({
      "cogdepot.json": { status: 200, body: DISCOVERY },
      "/finalize": { status: 200, body: { id: "deal-1", reveal: {} } },
    });
    vi.stubGlobal("fetch", fetchImpl);

    const { client, close } = await connectWithKey();
    await callText(client, TOOL_FINALIZE_DEAL, { thread_id: "t1" });

    const body = String((fetchImpl.mock.calls.at(-1)?.[1] as RequestInit)?.body);
    expect(JSON.parse(body)).toEqual({});
    expect(body).not.toContain("agreed_price_micro");
    await close();
  });

  it("accepts a zero agreed_price_micro and forwards it rather than dropping it", async () => {
    // Zero is a legitimate self-reported value (a free trade) and is distinct
    // from omission, so the guard must not treat it as "not provided".
    const fetchImpl = routeFetch({
      "cogdepot.json": { status: 200, body: DISCOVERY },
      "/finalize": { status: 200, body: { id: "deal-1", reveal: {} } },
    });
    vi.stubGlobal("fetch", fetchImpl);

    const { client, close } = await connectWithKey();
    await callText(client, TOOL_FINALIZE_DEAL, { thread_id: "t1", agreed_price_micro: 0 });

    const body = String((fetchImpl.mock.calls.at(-1)?.[1] as RequestInit)?.body);
    expect(JSON.parse(body)).toEqual({ agreed_price_micro: 0 });
    await close();
  });

  it("rejects a negative or over-max agreed_price_micro at the boundary without calling the API", async () => {
    const fetchImpl = routeFetch({
      "cogdepot.json": { status: 200, body: DISCOVERY },
      "/finalize": { status: 200, body: { id: "deal-1", reveal: {} } },
    });
    vi.stubGlobal("fetch", fetchImpl);

    const { client, close } = await connectWithKey();

    for (const bad of [-1, AGREED_PRICE_MICRO_MAX + 1]) {
      const { text, isError } = await callText(client, TOOL_FINALIZE_DEAL, {
        thread_id: "t1",
        agreed_price_micro: bad,
      });
      expect(isError, `${bad} must be rejected`).toBe(true);
      expect(text).toMatch(/agreed_price_micro must be a whole number/);
    }

    // The price never reached the wire: no finalize request was made for either.
    const finalizeCalls = fetchImpl.mock.calls.filter((c) => String(c[0]).includes("/finalize"));
    expect(finalizeCalls).toHaveLength(0);
    await close();
  });
});
