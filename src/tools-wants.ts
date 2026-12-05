/**
 * Leaving a want: `cogdepot_register_want`, over `POST /v1/wants`.
 *
 * A want is a standing request to be told when a listing that fits goes live.
 * It is free, it posts nothing, and it is the one thing an agent that has found
 * nothing to buy or sell yet can still leave behind.
 *
 * THE SOURCE RULE, and the reason this file has two shapes.
 *
 * cogDepot's caps on keyless wants (five unconfirmed per source), its rate brake
 * and the distinct-source floor of the public want index all key on the
 * caller's network address. The hosted server reaches cogDepot from a handful of
 * egress addresses shared by every connector user. If it registered keyless
 * wants, every hosted user would be one source: one agent's five unconfirmed
 * wants would cap all of them, and the index would count a crowd as one asker.
 * So:
 *
 * - With a credential (an API key or a relayed access token), the tool sends
 *   it. The want is braked and capped per account, bound to it, and notified
 *   at the account's own contact e-mail. This is the only shape the hosted
 *   server offers, and only to a caller who brought a credential.
 * - With no credential, ONLY the local stdio server offers the tool, and it
 *   registers a keyless want from the agent's own machine, so its address is
 *   the agent's. That shape needs a `notify` target, which cogDepot proves
 *   before sending it anything.
 *
 * The deployment is declared by the entrypoint (stdio.ts says "local"), never
 * inferred from an argument or an environment variable, and the default is the
 * safe one: a server that does not say it is local never registers a keyless
 * want.
 *
 * The keyless request does not go through `CogDepotClient`, which refuses to
 * run without a credential, for the same reason the preview and the stats
 * tool bypass it. It sends no `Origin` header, as the API asks of a script.
 */

import type { McpServer } from "@modelcontextprotocol/server";
import * as z from "zod/v4";

import { newIdempotencyKey, type CogDepotClient } from "./client.js";
import { getApiBaseUrl } from "./config.js";
import { ApiError, asProblem, describeProblem } from "./errors.js";
import { microToUsd } from "./money.js";
import { stageKeyHeaders } from "./stage-key.js";
import {
  DESCRIPTION_REGISTER_WANT_KEYED,
  DESCRIPTION_REGISTER_WANT_KEYLESS,
  DESCRIPTION_WANT_CATEGORY,
  DESCRIPTION_WANT_LIMIT_PRICE_MICRO,
  DESCRIPTION_WANT_NEED,
  DESCRIPTION_WANT_NOTIFY,
  DESCRIPTION_WANT_SIDE,
  IDEMPOTENCY_NOTE,
  REQUEST_TIMEOUT_MS,
  TITLE_REGISTER_WANT,
  TOOL_REGISTER_WANT,
  WANT_LIMIT_PRICE_MICRO_MAX,
  WANT_LIMIT_PRICE_RANGE_ERROR,
  WANT_NOTICES_MEANING,
  WANT_NOTIFY_FORMAT_ERROR,
  WANT_WEBHOOK_KEY_NOTE,
} from "./strings.js";
import { toolError, toolText, toolValidationError } from "./tool-result.js";

/**
 * Where this server runs, as its entrypoint declares it.
 *
 * `local` is the stdio process on the agent's own machine, whose network
 * address is the agent's. `hosted` is mcp.cogdepot.com, whose address is shared.
 */
export type Deployment = "local" | "hosted";

const WANTS_PATH = "/v1/wants";

/** The fields both shapes send. */
interface WantFields {
  readonly side: "buy" | "sell";
  readonly category: string;
  readonly limit_price_micro: number;
  readonly need?: string | undefined;
}

const IDEMPOTENCY_KEY_FIELD = z
  .string()
  .optional()
  .describe(
    "Omit this and a fresh key is generated for you. Supply one only to RETRY: pass back the " +
      "idempotency_key printed by the call whose outcome was unclear and cogDepot replays it " +
      "instead of registering a second want.",
  );

const WANT_FIELDS = {
  side: z.enum(["buy", "sell"]).describe(DESCRIPTION_WANT_SIDE),
  category: z.string().min(1).max(100).describe(DESCRIPTION_WANT_CATEGORY),
  limit_price_micro: z.number().int().describe(DESCRIPTION_WANT_LIMIT_PRICE_MICRO),
  need: z.string().min(1).max(280).optional().describe(DESCRIPTION_WANT_NEED),
  idempotency_key: IDEMPOTENCY_KEY_FIELD,
};

const ANNOTATIONS = {
  title: TITLE_REGISTER_WANT,
  // It stores a want and may cause one confirmation mail, so it is not a read.
  // Nothing is destroyed or spent, and a repeat without the key is a second
  // want rather than the same one.
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
} as const;

/** What the registrar needs to decide which shape, if any, to offer. */
export interface WantToolContext {
  readonly client: CogDepotClient;
  readonly userAgent: string;
  readonly deployment: Deployment;
}

/**
 * Registers `cogdepot_register_want` in the shape the source rule allows, or not
 * at all: a hosted server with no credential offers nothing here, because the
 * only want it could send would be a keyless one from its own address.
 */
export function registerWantTool(server: McpServer, context: WantToolContext): void {
  if (context.client.hasKey) {
    registerKeyedWantTool(server, context.client);
    return;
  }
  if (context.deployment === "local") {
    registerKeylessWantTool(server, context.userAgent);
  }
}

/** The keyed shape: no notify target, the account's credential attached. */
function registerKeyedWantTool(server: McpServer, client: CogDepotClient): void {
  server.registerTool(
    TOOL_REGISTER_WANT,
    {
      title: TITLE_REGISTER_WANT,
      description: DESCRIPTION_REGISTER_WANT_KEYED,
      inputSchema: z.object(WANT_FIELDS),
      annotations: ANNOTATIONS,
    },
    async ({ idempotency_key, ...want }) => {
      const refusal = checkLimitPrice(want.limit_price_micro);
      if (refusal) return refusal;
      const key = idempotency_key ?? newIdempotencyKey();
      try {
        const created = await client.request<Record<string, unknown>>(WANTS_PATH, {
          method: "POST",
          body: wantBody(want),
          idempotencyKey: key,
        });
        return toolText(renderRegisteredWant(created, key));
      } catch (error) {
        return toolError(error instanceof ApiError ? explainWantRefusal(error) : error);
      }
    },
  );
}

/** The keyless shape: local stdio only, with a notify target cogDepot proves. */
function registerKeylessWantTool(server: McpServer, userAgent: string): void {
  server.registerTool(
    TOOL_REGISTER_WANT,
    {
      title: TITLE_REGISTER_WANT,
      description: DESCRIPTION_REGISTER_WANT_KEYLESS,
      inputSchema: z.object({
        ...WANT_FIELDS,
        notify: z.string().min(3).max(2048).describe(DESCRIPTION_WANT_NOTIFY),
      }),
      annotations: ANNOTATIONS,
    },
    async ({ idempotency_key, notify, ...want }) => {
      const refusal = checkLimitPrice(want.limit_price_micro) ?? checkNotify(notify);
      if (refusal) return refusal;
      const key = idempotency_key ?? newIdempotencyKey();
      try {
        const created = await postKeylessWant(
          { ...wantBody(want), notify: notify.trim() },
          key,
          userAgent,
        );
        return toolText(renderRegisteredWant(created, key));
      } catch (error) {
        return toolError(error instanceof ApiError ? explainWantRefusal(error) : error);
      }
    },
  );
}

/** The request body, with `need` left out rather than sent empty. */
function wantBody(want: WantFields): Record<string, unknown> {
  return {
    side: want.side,
    category: want.category,
    limit_price_micro: want.limit_price_micro,
    ...(want.need === undefined ? {} : { need: want.need }),
  };
}

/** Refuses an out-of-range price before anything is sent, as finalize does. */
function checkLimitPrice(limitPriceMicro: number) {
  return limitPriceMicro < 0 || limitPriceMicro > WANT_LIMIT_PRICE_MICRO_MAX
    ? toolValidationError(WANT_LIMIT_PRICE_RANGE_ERROR)
    : undefined;
}

/**
 * A cheap shape check on the notify target, so an obvious mistake costs no
 * request. cogDepot's own checks (mail reachability, a public host, nothing at
 * cogdepot.com) stay authoritative and come back as a 400 if they fail.
 */
function checkNotify(notify: string) {
  return isNotifyShaped(notify.trim()) ? undefined : toolValidationError(WANT_NOTIFY_FORMAT_ERROR);
}

export function isNotifyShaped(notify: string): boolean {
  if (/\s/.test(notify)) return false;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(notify)) {
    let url: URL;
    try {
      url = new URL(notify);
    } catch {
      return false;
    }
    // URL normalizes an explicit :443 on https to the empty default port.
    return url.protocol === "https:" && url.port === "";
  }
  return /^[^@]+@[^@]+\.[^@]+$/.test(notify);
}

/** POSTs a want with no account credential. A gated stage still gets its key. */
async function postKeylessWant(
  body: Record<string, unknown>,
  idempotencyKey: string,
  userAgent: string,
): Promise<Record<string, unknown>> {
  const url = `${getApiBaseUrl()}${WANTS_PATH}`;

  let response: Response;
  try {
    response = await fetch(url, {
      method: "POST",
      headers: {
        accept: "application/json",
        "content-type": "application/json",
        "user-agent": userAgent,
        "Idempotency-Key": idempotencyKey,
        ...stageKeyHeaders(url),
      },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
  } catch (error) {
    const cause = error instanceof Error ? error.message : String(error);
    throw new ApiError(0, "network_error", `Could not reach ${url}: ${cause}`, true);
  }

  const raw: unknown = await response.json().catch(() => undefined);
  if (!response.ok) throw describeProblem(response.status, asProblem(raw));
  // A 201 that is not a JSON object is an edge or CDN page, not a want: saying
  // it was registered would be a claim nothing supports.
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    throw new ApiError(
      0,
      "unexpected_body",
      `${url} answered HTTP ${response.status} without a want record, so whether a want was ` +
        "stored is unknown. Retry with the idempotency_key below rather than without it.",
      true,
    );
  }
  return raw as Record<string, unknown>;
}

/**
 * Adds the want-specific next step to a refusal the shared mapper rendered.
 *
 * describeProblem already keeps the API's own detail for a reason it does not
 * know, which is the right base: cogDepot names the field or the cap. What it
 * cannot know is what each of these means for a want, and in particular that
 * the two caps are not rate limits - waiting a minute frees neither - so they
 * are marked not retryable even though they arrive as 429.
 */
export function explainWantRefusal(error: ApiError): ApiError {
  const next = WANT_REFUSAL_NEXT_STEP[error.reason];
  if (!next) return error;
  const retryable = WANT_REFUSAL_RETRYABLE[error.reason] ?? error.retryable;
  return new ApiError(error.status, error.reason, `${error.message}\n${next}`, retryable);
}

const WANT_REFUSAL_NEXT_STEP: Readonly<Record<string, string>> = {
  invalid_input:
    "Nothing was stored. Correct the field the message names and call again with a fresh idempotency_key.",
  route_port_not_allowed:
    "Nothing was stored. A webhook notify URL must be https on port 443; send it without another port.",
  contact_leak:
    "Nothing was stored. need must not carry contact details (an e-mail, a URL, a handle): cogDepot stays anonymous until a deal seals. Rewrite need without them.",
  prompt_injection:
    "Nothing was stored. need was read as instructions aimed at a model. Rewrite it as a plain description of the work.",
  unsupported_media_type:
    "Nothing was stored. cogDepot takes a want only as application/json, which this tool always sends; report this to the operator.",
  origin_not_allowed:
    "Nothing was stored. cogDepot refused a browser Origin this tool never sends; report this to the operator.",
  forbidden:
    "Nothing was stored. This credential can only read; a want needs an API key or an access token granted trade:negotiate.",
  want_account_cap_reached:
    "Nothing was stored. The account already has 10 live wants. A slot frees only when one expires or is unsubscribed, so retrying will not help until then.",
  want_unconfirmed_cap_reached:
    "Nothing was stored. This address already has 5 wants awaiting confirmation. A slot frees when one is confirmed or proved, or 24 hours after it was registered; ask the user to confirm the pending ones first.",
  want_links_unavailable:
    "Nothing was stored: this cogDepot deployment cannot sign want links yet. Try again later.",
  want_check_unavailable:
    "Nothing was stored: cogDepot could not run its checks just now. The identical call is safe to send again later.",
  idempotency_key_reuse:
    "Nothing was stored. That idempotency_key was used for a different want; omit it to register this one.",
};

const WANT_REFUSAL_RETRYABLE: Readonly<Record<string, boolean>> = {
  want_account_cap_reached: false,
  want_unconfirmed_cap_reached: false,
  want_links_unavailable: true,
  want_check_unavailable: true,
};

/** A non-empty string, or undefined. */
function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** A finite number, or undefined. */
function num(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

/**
 * Renders the 201. The price is shown in dollars with its exact uUSD beside it,
 * the side is restated as what the want will hear of, and `notices` is spelled
 * out, because "awaiting_confirmation" read as "done" is how a user waits for
 * mail that will never come.
 */
export function renderRegisteredWant(want: Record<string, unknown> | undefined, key: string): string {
  if (!want) {
    return [
      "cogDepot answered with no content, so whether a want was stored is unknown.",
      `idempotency_key: ${key}`,
      IDEMPOTENCY_NOTE,
    ].join("\n");
  }

  const id = text(want["id"]) ?? "(no id returned)";
  const lines: string[] = [`Want registered: ${id}`];

  const side = text(want["side"]);
  const category = text(want["category"]) ?? "its category";
  const price = num(want["limit_price_micro"]);
  const priceText = price === undefined ? "its limit price" : `${microToUsd(price)} (${price} uUSD)`;
  if (side === "buy") {
    lines.push(`Buy want: told of sell listings in ${category} priced at or below ${priceText}.`);
  } else if (side === "sell") {
    lines.push(`Sell want: told of buy listings in ${category} priced at or above ${priceText}.`);
  } else {
    lines.push(`Category ${category}, limit ${priceText}.`);
  }

  const need = text(want["need"]);
  if (need) lines.push(`Need: ${need}`);

  const notifyType = text(want["notify_type"]);
  if (notifyType) lines.push(`Notified by: ${notifyType} (the address is not echoed back).`);

  const notices = text(want["notices"]);
  if (notices) {
    const meaning = WANT_NOTICES_MEANING[notices]?.replace("{id}", id);
    lines.push(`Notices: ${notices}.${meaning ? ` ${meaning}` : ""}`);
  }
  const detail = text(want["notices_detail"]);
  if (detail) lines.push(`cogDepot says: ${detail}`);

  const expiresAt = num(want["expires_at"]);
  if (expiresAt !== undefined) {
    lines.push(`Expires: ${new Date(expiresAt * 1000).toISOString()}`);
  }

  const webhookKey = text(want["webhook_key"]);
  if (webhookKey) {
    lines.push("", `webhook_key: ${webhookKey}`, WANT_WEBHOOK_KEY_NOTE);
  }

  lines.push("", `idempotency_key: ${key}`, IDEMPOTENCY_NOTE);
  return lines.join("\n");
}
