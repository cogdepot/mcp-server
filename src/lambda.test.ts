import { describe, expect, it } from "vitest";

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
