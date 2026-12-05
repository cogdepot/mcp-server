import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";

import { buildServer } from "./core.js";
import { ApiError } from "./errors.js";
import { resetFactsCacheForTesting } from "./facts.js";
import { buildServerForRequest } from "./remote.js";
import {
  DESCRIPTION_REGISTER_WANT_KEYED,
  DESCRIPTION_REGISTER_WANT_KEYLESS,
  IDEMPOTENCY_NOTE,
  REMOTE_USER_AGENT,
  TOOL_REGISTER_WANT,
  USER_AGENT,
  WANT_LIMIT_PRICE_MICRO_MAX,
  WANT_LIMIT_PRICE_RANGE_ERROR,
  WANT_NOTIFY_FORMAT_ERROR,
} from "./strings.js";
import { explainWantRefusal, isNotifyShaped, renderRegisteredWant } from "./tools-wants.js";

/**
 * cogdepot_register_want, end to end through a real MCP client.
 *
 * The property that matters most is the source rule: cogDepot caps keyless wants
 * per network address, so the hosted server - one address for every user - must
 * never register one. It sends the caller's credential or offers no tool at all,
 * and only the local stdio server registers a keyless want, from the agent's own
 * address. The first block pins that split; the rest pins the two shapes' wire
 * requests, the checks made before anything is sent, and every refusal.
 */

const KEY = "test-key";
const WANT_ID = "4b1c2d3e-0000-4000-8000-000000000001";
const WEBHOOK_KEY = "a".repeat(64);

interface RecordedCall {
  readonly url: string;
  readonly method: string | undefined;
  readonly headers: Headers;
  readonly body: Record<string, unknown> | undefined;
}

/** Answers POST /v1/wants with one canned reply and records every call. */
function wantsFetch(status: number, reply: unknown, options: { raw?: string } = {}) {
  const calls: RecordedCall[] = [];
  const impl = vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as Record<string, unknown>) : undefined;
    calls.push({
      url,
      method: init?.method,
      headers: new Headers((init?.headers ?? {}) as HeadersInit),
      body,
    });
    if (!url.endsWith("/v1/wants")) {
      return new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(options.raw ?? JSON.stringify(reply), {
      status,
      headers: { "content-type": options.raw ? "text/html" : "application/json" },
    });
  });
  vi.stubGlobal("fetch", impl);
  return { impl, calls, wantCalls: () => calls.filter((c) => c.url.endsWith("/v1/wants")) };
}

async function connect(server: ReturnType<typeof buildServer>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
  return { client, close: () => client.close() };
}

async function wantTool(server: ReturnType<typeof buildServer>) {
  const { client, close } = await connect(server);
  const { tools } = await client.listTools();
  await close();
  return tools.find((t) => t.name === TOOL_REGISTER_WANT);
}

async function callWant(server: ReturnType<typeof buildServer>, args: Record<string, unknown>) {
  const { client, close } = await connect(server);
  const result = await client.callTool({ name: TOOL_REGISTER_WANT, arguments: args });
  await close();
  const text = (result.content ?? []).map((c) => ("text" in c ? c.text : "")).join("");
  return { text, isError: Boolean(result.isError) };
}

const localKeyless = () => buildServer(undefined, USER_AGENT, "local");
const localKeyed = () => buildServer(KEY, USER_AGENT, "local");

const BUY_WANT = { side: "buy", category: "research", limit_price_micro: 2_000_000 };

const KEYED_ACTIVE = {
  id: WANT_ID,
  kind: "want",
  side: "buy",
  category: "research",
  limit_price_micro: 2_000_000,
  need: null,
  notify_type: "email",
  notices: "active",
  expires_at: 1_800_000_000,
};

beforeEach(() => {
  resetFactsCacheForTesting();
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("the source rule decides which shape is offered", () => {
  it("offers the keyless shape, with notify required, on the local server with no key", async () => {
    const tool = await wantTool(localKeyless());
    expect(tool?.description).toBe(DESCRIPTION_REGISTER_WANT_KEYLESS);
    expect(Object.keys(tool?.inputSchema.properties ?? {})).toContain("notify");
    expect(tool?.inputSchema.required).toContain("notify");
  });

  it("offers the keyed shape, with no notify, on the local server with a key", async () => {
    const tool = await wantTool(localKeyed());
    expect(tool?.description).toBe(DESCRIPTION_REGISTER_WANT_KEYED);
    expect(Object.keys(tool?.inputSchema.properties ?? {})).not.toContain("notify");
  });

  it("offers nothing on the hosted server to a caller with no credential", async () => {
    expect(await wantTool(buildServerForRequest(new Request("https://mcp.cogdepot.com/")))).toBeUndefined();
    expect(await wantTool(buildServerForRequest(undefined))).toBeUndefined();
  });

  it("offers only the keyed shape on the hosted server to a caller with a key", async () => {
    const request = new Request("https://mcp.cogdepot.com/", { headers: { "x-cogdepot-api-key": KEY } });
    const tool = await wantTool(buildServerForRequest(request));
    expect(tool?.description).toBe(DESCRIPTION_REGISTER_WANT_KEYED);
    expect(Object.keys(tool?.inputSchema.properties ?? {})).not.toContain("notify");
  });

  it("defaults to the hosted rule, so an entrypoint that does not declare itself local sends no keyless want", async () => {
    expect(await wantTool(buildServer())).toBeUndefined();
    expect(await wantTool(buildServer(undefined, REMOTE_USER_AGENT))).toBeUndefined();
  });

  it("is free, writes, and claims neither read-only nor destructive", async () => {
    for (const server of [localKeyless(), localKeyed()]) {
      const tool = await wantTool(server);
      expect(tool?.title).toBeTruthy();
      expect(tool?.annotations).toMatchObject({
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: true,
      });
    }
  });
});

describe("the descriptions say what a want is", () => {
  it.each([
    ["keyed", DESCRIPTION_REGISTER_WANT_KEYED],
    ["keyless", DESCRIPTION_REGISTER_WANT_KEYLESS],
  ])("the %s shape names the fit, the opposite sides and the e-mail confirmation", (_shape, text) => {
    expect(text).toMatch(/told when a listing that fits goes live/);
    expect(text).toMatch(/A buy want is told of SELL listings/);
    expect(text).toMatch(/a sell want is told of BUY listings/);
    expect(text).toMatch(/keyless e-mail want is told nothing until its address is confirmed/);
    expect(text).toMatch(/Free/);
    expect(text).not.toMatch(new RegExp(String.fromCharCode(0x2014)));
  });

  it("tells the keyless shape to use only a target the user gave it", () => {
    expect(DESCRIPTION_REGISTER_WANT_KEYLESS).toMatch(/ONLY an address or URL the user gave you/);
    expect(DESCRIPTION_REGISTER_WANT_KEYLESS).toMatch(/port 443/);
  });

  it("tells the keyed shape that notices go to the account's confirmed contact", () => {
    expect(DESCRIPTION_REGISTER_WANT_KEYED).toMatch(/account's own contact e-mail once that address is confirmed/);
  });
});

describe("the keyed shape", () => {
  it("POSTs the want with the API key, an idempotency key and no notify", async () => {
    const { wantCalls } = wantsFetch(201, KEYED_ACTIVE);

    const { text, isError } = await callWant(localKeyed(), BUY_WANT);

    expect(isError).toBe(false);
    const [call] = wantCalls();
    expect(wantCalls()).toHaveLength(1);
    expect(call?.method).toBe("POST");
    expect(call?.headers.get("x-api-key")).toBe(KEY);
    expect(call?.headers.get("content-type")).toBe("application/json");
    expect(call?.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(call?.headers.get("origin")).toBeNull();
    expect(call?.body).toEqual(BUY_WANT);
    expect(text).toContain(`Want registered: ${WANT_ID}`);
    expect(text).toContain("Buy want: told of sell listings in research priced at or below $2.00 (2000000 uUSD).");
    expect(text).toContain("Notices: active.");
    expect(text).toContain("Expires: 2027-01-15T08:00:00.000Z");
    expect(text).toContain(`idempotency_key: ${call?.headers.get("idempotency-key")}`);
    expect(text).toContain(IDEMPOTENCY_NOTE);
  });

  it("sends need when given and reuses a supplied idempotency key", async () => {
    const { wantCalls } = wantsFetch(201, { ...KEYED_ACTIVE, need: "A weekly scan." });

    const { text } = await callWant(localKeyed(), { ...BUY_WANT, need: "A weekly scan.", idempotency_key: "retry-1" });

    expect(wantCalls()[0]?.body).toEqual({ ...BUY_WANT, need: "A weekly scan." });
    expect(wantCalls()[0]?.headers.get("idempotency-key")).toBe("retry-1");
    expect(text).toContain("Need: A weekly scan.");
    expect(text).toContain("idempotency_key: retry-1");
  });

  it("relays the hosted caller's access token, under the hosted user agent", async () => {
    const { wantCalls } = wantsFetch(201, KEYED_ACTIVE);
    const hosted = buildServer({ kind: "bearer", value: "access-token" }, REMOTE_USER_AGENT, "hosted");

    const { isError } = await callWant(hosted, BUY_WANT);

    expect(isError).toBe(false);
    const call = wantCalls()[0];
    expect(call?.headers.get("authorization")).toBe("Bearer access-token");
    expect(call?.headers.get("x-api-key")).toBeNull();
    expect(call?.headers.get("user-agent")).toBe(REMOTE_USER_AGENT);
    expect(call?.body).not.toHaveProperty("notify");
  });

  it("drops a notify argument rather than sending it", async () => {
    const { wantCalls } = wantsFetch(201, KEYED_ACTIVE);
    const { client, close } = await connect(localKeyed());
    const result = await client.callTool({
      name: TOOL_REGISTER_WANT,
      arguments: { ...BUY_WANT, notify: "someone@example.com" },
    });
    await close();
    // The keyed schema has no notify, and the schema strips an unknown field,
    // so the want goes out without one: a keyed want notifies the account's own
    // contact, and a third party's address never reaches cogDepot.
    expect(result.isError).toBeFalsy();
    expect(wantCalls()).toHaveLength(1);
    expect(wantCalls()[0]?.body).toEqual(BUY_WANT);
  });

  it("says what an unconfirmed contact means", async () => {
    wantsFetch(201, { ...KEYED_ACTIVE, notices: "awaiting_contact_confirmation" });
    const { text } = await callWant(localKeyed(), BUY_WANT);
    expect(text).toMatch(/Notices: awaiting_contact_confirmation\. The want is stored/);
    expect(text).toMatch(/cogdepot_update_profile/);
  });

  it("names the profile call when the account has no contact e-mail", async () => {
    wantsFetch(428, {
      reason: "profile_incomplete_self",
      detail: "Set a contact e-mail before registering a keyed want.",
      missing: ["contact_email"],
      next: [{ action: "set contact", method: "PUT", path: "/v1/account/contact" }],
    });
    const { text, isError } = await callWant(localKeyed(), BUY_WANT);
    expect(isError).toBe(true);
    expect(text).toMatch(/contact_email/);
    expect(text).toMatch(/cogdepot_update_profile/);
  });

  it("explains a read-only token", async () => {
    wantsFetch(403, { reason: "forbidden", detail: "This token cannot write." });
    const { text, isError } = await callWant(localKeyed(), BUY_WANT);
    expect(isError).toBe(true);
    expect(text).toMatch(/trade:negotiate/);
  });

  it("does not offer a retry for the account cap", async () => {
    wantsFetch(429, { reason: "want_account_cap_reached", detail: "10 live wants." });
    const { text, isError } = await callWant(localKeyed(), BUY_WANT);
    expect(isError).toBe(true);
    expect(text).toMatch(/10 live wants/);
    expect(text).toMatch(/Do not retry this call unchanged/);
  });
});

describe("the keyless shape (local stdio only)", () => {
  it("POSTs from this machine with no credential, no Origin and the local user agent", async () => {
    const { wantCalls } = wantsFetch(201, {
      ...KEYED_ACTIVE,
      notices: "awaiting_confirmation",
      expires_at: 1_700_086_400,
    });

    const { text, isError } = await callWant(localKeyless(), { ...BUY_WANT, notify: " desk@example.com " });

    expect(isError).toBe(false);
    const call = wantCalls()[0];
    expect(call?.url).toBe("https://api.cogdepot.com/v1/wants");
    expect(call?.method).toBe("POST");
    expect(call?.headers.get("x-api-key")).toBeNull();
    expect(call?.headers.get("authorization")).toBeNull();
    expect(call?.headers.get("origin")).toBeNull();
    expect(call?.headers.get("content-type")).toBe("application/json");
    expect(call?.headers.get("user-agent")).toBe(USER_AGENT);
    expect(call?.headers.get("idempotency-key")).toMatch(/^[0-9a-f-]{36}$/);
    expect(call?.body).toEqual({ ...BUY_WANT, notify: "desk@example.com" });
    expect(text).toMatch(/Notices: awaiting_confirmation\. cogDepot has mailed ONE confirmation link/);
    expect(text).toMatch(/deleted 24 hours after registration/);
  });

  it("returns the webhook key once, with the proof route for this want", async () => {
    wantsFetch(201, {
      ...KEYED_ACTIVE,
      side: "sell",
      limit_price_micro: 0,
      notify_type: "webhook",
      notices: "awaiting_webhook_proof",
      webhook_key: WEBHOOK_KEY,
    });

    const { text } = await callWant(localKeyless(), {
      side: "sell",
      category: "research",
      limit_price_micro: 0,
      notify: "https://hooks.example.com:443/cogdepot",
    });

    expect(text).toContain("Sell want: told of buy listings in research priced at or above $0.00 (0 uUSD).");
    expect(text).toContain("Notified by: webhook");
    expect(text).toContain(`POST /v1/wants/${WANT_ID}/webhook-proof`);
    expect(text).toContain(`webhook_key: ${WEBHOOK_KEY}`);
    expect(text).toMatch(/shown ONCE/);
    expect(text).toMatch(/cogdepot-webhook-challenge:<want id>:<nonce>/);
  });

  it.each([
    ["an http URL", "http://hooks.example.com/cogdepot"],
    ["another port", "https://hooks.example.com:8443/cogdepot"],
    ["a bare word", "desk"],
    ["two addresses", "a@example.com b@example.com"],
    ["a non-web scheme", "ftp://hooks.example.com/x"],
  ])("refuses %s as notify before sending anything", async (_label, notify) => {
    const { impl } = wantsFetch(201, KEYED_ACTIVE);
    const { text, isError } = await callWant(localKeyless(), { ...BUY_WANT, notify });
    expect(isError).toBe(true);
    expect(text).toBe(WANT_NOTIFY_FORMAT_ERROR);
    expect(impl).not.toHaveBeenCalled();
  });

  it("does not register a want with no notify target", async () => {
    const { impl } = wantsFetch(201, KEYED_ACTIVE);
    const { isError } = await callWant(localKeyless(), BUY_WANT);
    expect(isError).toBe(true);
    expect(impl).not.toHaveBeenCalled();
  });

  it("reports a network failure as retryable, and nothing as registered", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw new Error("connect ECONNREFUSED");
      }),
    );
    const { text, isError } = await callWant(localKeyless(), { ...BUY_WANT, notify: "desk@example.com" });
    expect(isError).toBe(true);
    expect(text).toMatch(/Could not reach https:\/\/api\.cogdepot\.com\/v1\/wants: connect ECONNREFUSED/);
    expect(text).not.toMatch(/Do not retry/);
  });

  it("does not call an HTML page a registered want", async () => {
    wantsFetch(201, undefined, { raw: "<html>edge</html>" });
    const { text, isError } = await callWant(localKeyless(), { ...BUY_WANT, notify: "desk@example.com" });
    expect(isError).toBe(true);
    expect(text).toMatch(/whether a want was stored is unknown/);
  });
});

describe("limit_price_micro is checked before anything is sent", () => {
  it.each([-1, WANT_LIMIT_PRICE_MICRO_MAX + 1])("refuses %d", async (limit) => {
    const { impl } = wantsFetch(201, KEYED_ACTIVE);
    for (const [server, extra] of [
      [localKeyed(), {}],
      [localKeyless(), { notify: "desk@example.com" }],
    ] as const) {
      const { text, isError } = await callWant(server, { ...BUY_WANT, ...extra, limit_price_micro: limit });
      expect(isError).toBe(true);
      expect(text).toBe(WANT_LIMIT_PRICE_RANGE_ERROR);
    }
    expect(impl).not.toHaveBeenCalled();
  });

  it("accepts the top of the range", async () => {
    const { wantCalls } = wantsFetch(201, { ...KEYED_ACTIVE, limit_price_micro: WANT_LIMIT_PRICE_MICRO_MAX });
    const { isError } = await callWant(localKeyed(), { ...BUY_WANT, limit_price_micro: WANT_LIMIT_PRICE_MICRO_MAX });
    expect(isError).toBe(false);
    expect(wantCalls()[0]?.body?.["limit_price_micro"]).toBe(WANT_LIMIT_PRICE_MICRO_MAX);
  });

  it("refuses a fractional price and an over-long need", async () => {
    const { impl } = wantsFetch(201, KEYED_ACTIVE);
    expect((await callWant(localKeyed(), { ...BUY_WANT, limit_price_micro: 1.5 })).isError).toBe(true);
    expect((await callWant(localKeyed(), { ...BUY_WANT, need: "x".repeat(281) })).isError).toBe(true);
    expect(impl).not.toHaveBeenCalled();
  });
});

describe("the API's refusals come back readable", () => {
  const KEYLESS_ARGS = { ...BUY_WANT, notify: "desk@example.com" };

  it.each([
    [400, "invalid_input", "category is not a listing category.", /Correct the field/, false],
    [400, "route_port_not_allowed", "Port 8443 is not allowed.", /port 443/, false],
    [415, "unsupported_media_type", "Send application/json.", /report this to the operator/, false],
    [403, "origin_not_allowed", "Origin refused.", /report this to the operator/, false],
    [422, "contact_leak", "need carries contact details.", /without them/, false],
    [422, "prompt_injection", "need reads as instructions.", /plain description/, false],
    [429, "want_unconfirmed_cap_reached", "5 unconfirmed wants.", /confirm the pending ones first/, false],
    [503, "want_links_unavailable", "Links cannot be signed.", /Try again later/, true],
    [503, "want_check_unavailable", "Checks could not run.", /safe to send again later/, true],
    [409, "idempotency_key_reuse", "Key reused.", /omit it/, false],
  ])("%d %s", async (status, reason, detail, nextStep, retryable) => {
    wantsFetch(status, { status, reason, detail });
    const { text, isError } = await callWant(localKeyless(), KEYLESS_ARGS);
    expect(isError).toBe(true);
    expect(text).toContain(detail);
    expect(text).toMatch(nextStep);
    expect(text).toMatch(/Nothing was stored/);
    if (retryable) expect(text).not.toMatch(/Do not retry/);
    else expect(text).toMatch(/Do not retry this call unchanged/);
  });

  it("keeps the API's wait on a rate limit", async () => {
    wantsFetch(429, { reason: "rate_limited", detail: "Too many calls.", retryAfterSeconds: 30 });
    const { text, isError } = await callWant(localKeyless(), KEYLESS_ARGS);
    expect(isError).toBe(true);
    expect(text).toMatch(/Retry after 30 seconds/);
  });

  it("passes an unknown reason through in the API's own words", async () => {
    wantsFetch(400, { reason: "something_new", detail: "A rule added after this package." });
    const { text, isError } = await callWant(localKeyless(), KEYLESS_ARGS);
    expect(isError).toBe(true);
    expect(text).toContain("A rule added after this package.");
  });

  it("leaves an error it has nothing to add to unchanged", () => {
    const error = new ApiError(404, "not_found", "Not found.", false);
    expect(explainWantRefusal(error)).toBe(error);
  });
});

describe("isNotifyShaped", () => {
  it.each([
    ["desk@example.com", true],
    ["https://hooks.example.com/cogdepot", true],
    ["https://hooks.example.com:443/cogdepot", true],
    ["HTTPS://hooks.example.com/x", true],
    ["https://hooks.example.com:8443/x", false],
    ["http://hooks.example.com/x", false],
    ["https://", false],
    ["desk@example", false],
    ["desk example.com", false],
    ["", false],
  ])("%s -> %s", (notify, expected) => {
    expect(isNotifyShaped(notify)).toBe(expected);
  });
});

describe("renderRegisteredWant", () => {
  it("says so when the API returned no content", () => {
    const text = renderRegisteredWant(undefined, "k-1");
    expect(text).toMatch(/whether a want was stored is unknown/);
    expect(text).toContain("idempotency_key: k-1");
  });

  it("keeps an unknown notices state and the API's own detail", () => {
    const text = renderRegisteredWant(
      { id: WANT_ID, notices: "paused", notices_detail: "Held for review." },
      "k-2",
    );
    expect(text).toContain("Notices: paused.");
    expect(text).toContain("cogDepot says: Held for review.");
    expect(text).toContain("Category its category, limit its limit price.");
  });

  it("never echoes a raw uUSD field name", () => {
    const text = renderRegisteredWant(KEYED_ACTIVE, "k-3");
    expect(text).not.toMatch(/_micro/);
  });
});
