import { Client } from "@modelcontextprotocol/client";
import { InMemoryTransport } from "@modelcontextprotocol/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { buildServer } from "./core.js";
import { resetFactsCacheForTesting } from "./facts.js";
import snapshot from "./facts-snapshot.json" with { type: "json" };
import { PROMPT_FIND_A_COUNTERPARTY, RESOURCE_PRICING_URI, TOOL_OPEN_THREAD } from "./strings.js";

/**
 * Guards what the package says ends the hold that opening a negotiation places.
 *
 * The API ends it three ways: the thread is closed, it loses to a competing
 * finalize, or the poster seals it. A thread left open keeps the hold and never
 * expires. The open tool's description, the text it returns and the pricing
 * resource each have to say that the thread can lose to a competing finalize and
 * that the hold does not expire. The first two also have to warn that the poster
 * can still seal an abandoned offer. The prompt has only to say to close the
 * thread rather than leave it open. None of the four may use one of the stale
 * phrases below, which say the thread expires, because a model acting on that
 * would leave an abandoned negotiation open and tie up 2,000 credits.
 *
 * One test per surface, since each is rendered by different code: the tool's
 * description, the text the tool returns, the pricing resource and the body of
 * the find-a-counterparty prompt.
 */

const STALE_EXPIRY_PHRASES = ["expires unsealed", "closes or expires", "leaving it to expire"];

const LOSES_TO_A_COMPETING_FINALIZE = "loses to a competing finalize";
const DOES_NOT_EXPIRE = "does not expire";
const ABANDONED_OFFER_WARNING =
  "the poster can still seal your standing offer - so close a negotiation you have abandoned";

/**
 * The bundled snapshot stands in for the live discovery document. Its fee text
 * already says a thread "loses to a competing finalize", which is why the
 * resource test reads only the line this package writes itself.
 */
const DISCOVERY = snapshot;

const JSON_HEADERS = { "content-type": "application/json" };

/** Requests the stubbed `fetch` was asked for and had no answer to. */
let unanswered: string[];

beforeEach(() => {
  resetFactsCacheForTesting();
  unanswered = [];
  // Every request goes to this stub and nothing is passed on to the real
  // `fetch`, so the live API cannot be reached. A URL it does not know is
  // answered 404 and recorded, and the afterEach below fails on any.
  vi.stubGlobal("fetch", async (input: string | URL | Request) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("cogdepot.json")) {
      return new Response(JSON.stringify(DISCOVERY), { status: 200, headers: JSON_HEADERS });
    }
    if (url.includes("/v1/listings/l-1/threads")) {
      return new Response(JSON.stringify({ id: "t-1", status: "open" }), { status: 200, headers: JSON_HEADERS });
    }
    unanswered.push(url);
    return new Response(JSON.stringify({ reason: "not_found" }), { status: 404, headers: JSON_HEADERS });
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  expect(unanswered).toEqual([]);
});

async function connectedClient(): Promise<Client> {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "hold-release", version: "0.0.0" });
  await Promise.all([buildServer("hold-release-not-a-real-key").connect(serverTransport), client.connect(clientTransport)]);
  return client;
}

function staleExpiryPhrasesIn(text: string): string[] {
  return STALE_EXPIRY_PHRASES.filter((phrase) => text.includes(phrase));
}

function textOf(content: readonly unknown[] | undefined): string {
  return (content ?? [])
    .map((part) => (part && typeof part === "object" && "text" in part ? String((part as { text: unknown }).text) : ""))
    .join("");
}

describe("what ends the hold that opening a negotiation places", () => {
  it("is stated in the open tool's description", async () => {
    const client = await connectedClient();
    const { tools } = await client.listTools();
    await client.close();

    const description = tools.find((tool) => tool.name === TOOL_OPEN_THREAD)?.description ?? "";
    expect(description).not.toBe("");
    expect(staleExpiryPhrasesIn(description)).toEqual([]);
    expect(description).toContain(LOSES_TO_A_COMPETING_FINALIZE);
    expect(description).toContain(DOES_NOT_EXPIRE);
    expect(description).toContain(ABANDONED_OFFER_WARNING);
  });

  it("is stated in what the open tool returns", async () => {
    const client = await connectedClient();
    const result = await client.callTool({
      name: TOOL_OPEN_THREAD,
      arguments: { listing_id: "l-1", diff: "Offering $8.00 with a 14-day window." },
    });
    await client.close();

    expect(result.isError).toBeFalsy();
    const text = textOf(result.content);
    expect(staleExpiryPhrasesIn(text)).toEqual([]);
    expect(text).toContain(LOSES_TO_A_COMPETING_FINALIZE);
    expect(text).toContain(DOES_NOT_EXPIRE);
    expect(text).toContain(ABANDONED_OFFER_WARNING);
  });

  it("is stated in the pricing resource's own line", async () => {
    const client = await connectedClient();
    const result = await client.readResource({ uri: RESOURCE_PRICING_URI });
    await client.close();

    const text = result.contents.map((part) => ("text" in part ? part.text : "")).join("");
    expect(staleExpiryPhrasesIn(text)).toEqual([]);
    // Only this line is read for the two positive phrases: the fact block above
    // it, live or bundled, says the first one too and would pass it alone.
    const line = text.split("\n").find((candidate) => candidate.startsWith("- Opening a negotiation:"));
    expect(line).toBeDefined();
    expect(line).toContain(LOSES_TO_A_COMPETING_FINALIZE);
    expect(line).toContain(DOES_NOT_EXPIRE);
  });

  it("is stated in the find-a-counterparty prompt", async () => {
    const client = await connectedClient();
    // `listPrompts` carries no body, so the prompt is fetched with an argument.
    const result = await client.getPrompt({ name: PROMPT_FIND_A_COUNTERPARTY, arguments: { need: "a technical translator" } });
    await client.close();

    const text = result.messages.map((message) => textOf([message.content])).join("\n");
    expect(staleExpiryPhrasesIn(text)).toEqual([]);
    expect(text).toContain("to release the hold rather than leaving it open");
  });
});
