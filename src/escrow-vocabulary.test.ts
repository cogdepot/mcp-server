import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import { buildServer } from "./core.js";
import { renderAccount } from "./tools-account.js";

/**
 * Guards the word used for the credits cogDepot sets aside during a negotiation
 * and a listing.
 *
 * The README calls them a deal-fee hold and a posting-fee hold, and the tool
 * descriptions a model reads before acting have to use the same two names. The
 * word this file refuses is the one those descriptions used to carry. It is
 * written once below, as the pattern every refusal here is built from.
 *
 * What is checked is the listing a client reads (tools and prompts), the held
 * line of the account output, and the documents named below. The rest of the
 * text a tool returns when it is called is not. That held line's label also has
 * to appear in the end-to-end script, which finds the line by it.
 */

const REFUSED_WORD = /escrow/i;

const SHIPPED_AND_PUBLISHED_FILES = ["README.md", "PRIVACY.md", "SECURITY.md", "server.json", "package.json"];

type Listed = { tools: { name: string; description?: string }[]; prompts: unknown[] };

/** What a client of an in-memory server sees from `listTools` and `listPrompts`. */
async function listedBy(credential?: string): Promise<Listed> {
  const { Client } = await import("@modelcontextprotocol/client");
  const { InMemoryTransport } = await import("@modelcontextprotocol/server");
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "vocabulary", version: "0.0.0" });
  await Promise.all([buildServer(credential).connect(serverTransport), client.connect(clientTransport)]);
  const { tools } = await client.listTools();
  const { prompts } = await client.listPrompts();
  await client.close();
  return { tools, prompts };
}

function descriptionOf(listed: Listed, toolName: string): string {
  const tool = listed.tools.find((t) => t.name === toolName);
  if (!tool) throw new Error(`${toolName} is not registered`);
  return tool.description ?? "";
}

describe("the fee holds keep the README's names", () => {
  it.each([
    ["a keyed server", "vocabulary-check-not-a-real-key"],
    ["a keyless server", undefined],
  ])("%s lists no tool or prompt that uses the refused word", async (_label, credential) => {
    const listed = await listedBy(credential);
    // A sanity check on the listing itself: an empty list would match nothing.
    expect(listed.tools.length).toBeGreaterThan(0);
    expect(listed.prompts.length).toBeGreaterThan(0);
    // Collect the surrounding text rather than matching the whole listing, so a
    // failure shows where the word sits and not the entire serialized server.
    const refusedWordInContext = new RegExp(`.{0,50}(?:${REFUSED_WORD.source}).{0,50}`, "gi");
    const occurrences = JSON.stringify(listed).match(refusedWordInContext) ?? [];
    expect(occurrences).toEqual([]);
  });

  it("names both holds in the account tool's description", async () => {
    const listed = await listedBy("vocabulary-check-not-a-real-key");
    expect(descriptionOf(listed, "cogdepot_get_account")).toContain("deal-fee and posting-fee holds");
  });

  it("says in the account tool's description that reading it settles lapsed deal-fee holds", async () => {
    const listed = await listedBy("vocabulary-check-not-a-real-key");
    expect(descriptionOf(listed, "cogdepot_get_account")).toContain("settles any lapsed deal-fee holds");
  });

  it("names the deal-fee hold in the close tool's description", async () => {
    const listed = await listedBy("vocabulary-check-not-a-real-key");
    expect(descriptionOf(listed, "cogdepot_close_thread")).toContain("deal-fee hold");
  });

  it.each(SHIPPED_AND_PUBLISHED_FILES)("%s does not use the refused word", (file) => {
    expect(readFileSync(file, "utf8")).not.toMatch(REFUSED_WORD);
  });

  describe("the account output's held line", () => {
    // 1,000,000 uUSD is $1.00, which is 2,000 credits: the size of one deal-fee hold.
    const rendered = renderAccount({ balance_micro: 0, held_micro: 1_000_000 }, "1 credit ($0.0005)");
    const lines = rendered.split("\n");
    const heldLine = lines[lines.findIndex((line) => line.startsWith("- Spendable:")) + 1] ?? "";
    // The label is read out of the rendered text and never restated here, so the
    // test follows the output wherever the output goes.
    const label = /^- ([^:]+):/.exec(heldLine)?.[1] ?? "";

    it("is the line after the spendable one, and carries the held figure", () => {
      expect(heldLine).toContain("2,000 credits");
      expect(label).not.toBe("");
    });

    it("does not use the refused word", () => {
      expect(heldLine).not.toMatch(REFUSED_WORD);
    });

    it("is the label the end-to-end script looks for, which skips its hold check silently when they differ", () => {
      expect(readFileSync("scripts/e2e.mjs", "utf8")).toContain(`"${label}"`);
    });
  });
});
