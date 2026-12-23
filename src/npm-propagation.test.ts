import { describe, expect, it } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so this import is resolved by vitest and never by tsc;
// importing the mechanism itself is the point, so what these tests pin is what
// scripts/verify-published.mjs actually runs.
import * as propagation from "../scripts/npm-propagation.mjs";

/**
 * Waiting for npm to serve a release.
 *
 * `npm publish` returns before the registry serves the version, so the read-back
 * waits, within a bound, until the version's tarball answers 200 and `latest` is
 * the version or newer. The loop takes `fetch`, the clock and the sleep as
 * arguments, so every case below runs against a registry that is a function of a
 * fake clock: it serves nothing, then the entry, then the tarball, then `latest`,
 * exactly when the case says, and no test waits.
 */

interface WaitResult {
  served: boolean;
  missing: string[];
  waitedMs: number;
}

const {
  POLL_INTERVAL_MS,
  REGISTRY_ENTRY_URL,
  REGISTRY_HOST,
  REQUEST_TIMEOUT_MS,
  compareVersions,
  latestCovers,
  signalFor,
  tarballAddress,
  waitForPropagation,
} = propagation as {
  POLL_INTERVAL_MS: number;
  REGISTRY_ENTRY_URL: string;
  REGISTRY_HOST: string;
  REQUEST_TIMEOUT_MS: number;
  compareVersions: (left: string, right: string) => number;
  latestCovers: (latest: unknown, version: string) => boolean;
  signalFor: (milliseconds: number) => AbortSignal;
  tarballAddress: (candidate: unknown) => string | undefined;
  waitForPropagation: (options: {
    version: string;
    boundMs: number;
    fetch: (url: string, init: RequestInit) => Promise<FakeResponse>;
    now: () => number;
    sleep: (milliseconds: number) => Promise<void>;
    makeSignal?: (milliseconds: number) => unknown;
    intervalMs?: number;
    requestTimeoutMs?: number;
    out?: (line: string) => void;
  }) => Promise<WaitResult>;
};

interface FakeResponse {
  status: number;
  json: () => Promise<unknown>;
}

/** What the registry serves at one moment. Every field has the served-and-ready default. */
interface RegistryNow {
  entry?: "ok" | "network-error" | "hang" | "not-json" | "null" | number;
  listsVersion?: boolean;
  tarballUrl?: unknown;
  tarball?: "ok" | "network-error" | "hang" | number;
  latest?: unknown;
  /** Milliseconds a request takes before it answers. */
  latencyMs?: number;
}

interface Request {
  url: string;
  method: string;
  redirect: string | undefined;
  accept: string | undefined;
  timeoutMs: number;
  at: number;
}

const VERSION = "0.12.0";
const tarballFor = (version: string) => `https://registry.npmjs.org/@cogdepot/mcp-server/-/mcp-server-${version}.tgz`;
const GOOD_TARBALL = tarballFor(VERSION);

function timeoutError(): Error {
  return Object.assign(new Error("the operation timed out"), { name: "TimeoutError" });
}

/** A registry, a clock and a sleep that move together. `at(t)` says what is served at time t. */
function world(
  at: (elapsedMs: number) => RegistryNow,
  options: { overshootMs?: number; version?: string } = {},
) {
  const listedVersion = options.version ?? VERSION;
  let elapsed = 0;
  const requests: Request[] = [];
  const sleeps: number[] = [];
  const lines: string[] = [];

  const fetchFake = async (url: string, init: RequestInit): Promise<FakeResponse> => {
    const timeoutMs = (init.signal as unknown as { timeoutMs: number }).timeoutMs;
    const headers = init.headers as Record<string, string> | undefined;
    requests.push({
      url,
      method: init.method ?? "GET",
      redirect: init.redirect,
      accept: headers?.accept,
      timeoutMs,
      at: elapsed,
    });
    const state = at(elapsed);
    const isEntry = url === REGISTRY_ENTRY_URL;
    const behaviour = isEntry ? (state.entry ?? "ok") : (state.tarball ?? "ok");

    if (behaviour === "hang") {
      elapsed += timeoutMs;
      throw timeoutError();
    }
    elapsed += state.latencyMs ?? 0;
    if (behaviour === "network-error") throw new TypeError("fetch failed");
    if (typeof behaviour === "number") return { status: behaviour, json: () => Promise.resolve({}) };
    if (!isEntry) return { status: 200, json: () => Promise.reject(new Error("a HEAD has no body")) };
    if (behaviour === "not-json") return { status: 200, json: () => Promise.reject(new SyntaxError("Unexpected token <")) };
    if (behaviour === "null") return { status: 200, json: () => Promise.resolve(null) };

    const listed = state.listsVersion ?? true;
    return {
      status: 200,
      json: () =>
        Promise.resolve({
          "dist-tags": { latest: "latest" in state ? state.latest : listedVersion },
          versions: listed
            ? { [listedVersion]: { dist: { tarball: "tarballUrl" in state ? state.tarballUrl : tarballFor(listedVersion) } } }
            : {},
        }),
    };
  };

  return {
    requests,
    sleeps,
    lines,
    elapsed: () => elapsed,
    run: (overrides: { boundMs?: number; version?: string; intervalMs?: number; requestTimeoutMs?: number } = {}) =>
      waitForPropagation({
        version: overrides.version ?? listedVersion,
        boundMs: overrides.boundMs ?? 10 * 60_000,
        fetch: fetchFake,
        now: () => elapsed,
        sleep: (milliseconds) => {
          sleeps.push(milliseconds);
          elapsed += milliseconds + (options.overshootMs ?? 0);
          return Promise.resolve();
        },
        makeSignal: (milliseconds) => ({ timeoutMs: milliseconds }),
        out: (line) => lines.push(line),
        ...(overrides.intervalMs === undefined ? {} : { intervalMs: overrides.intervalMs }),
        ...(overrides.requestTimeoutMs === undefined ? {} : { requestTimeoutMs: overrides.requestTimeoutMs }),
      }),
  };
}

describe("waiting for npm to serve a release", () => {
  it("returns at once when the registry already serves it, after one entry and one tarball request", async () => {
    const registry = world(() => ({}));

    const result = await registry.run();

    expect(result).toMatchObject({ served: true, missing: [], waitedMs: 0 });
    expect(registry.sleeps).toEqual([]);
    expect(registry.requests.map((request) => `${request.method} ${request.url}`)).toEqual([
      `GET ${REGISTRY_ENTRY_URL}`,
      `HEAD ${GOOD_TARBALL}`,
    ]);
    expect(registry.lines.at(-1)).toContain(`npm serves ${VERSION}`);
  });

  it("asks the registry's own host, never follows a redirect, and asks for the short entry", async () => {
    const registry = world(() => ({}));

    await registry.run();

    for (const request of registry.requests) {
      expect(new URL(request.url).host).toBe(REGISTRY_HOST);
      expect(request.redirect).toBe("manual");
    }
    expect(registry.requests[0]?.accept).toBe("application/vnd.npm.install-v1+json");
    expect(REGISTRY_ENTRY_URL).toBe("https://registry.npmjs.org/@cogdepot%2fmcp-server");
  });

  it("waits for a tarball that arrives late, polling every interval and saying what was missing", async () => {
    const registry = world((t) => ({ tarball: t >= 60_000 ? "ok" : 404 }));

    const result = await registry.run();

    expect(result.served).toBe(true);
    expect(result.waitedMs).toBe(60_000);
    expect(registry.sleeps).toEqual([20_000, 20_000, 20_000]);
    expect(registry.lines.some((line) => line.includes("missing: the tarball (HTTP 404)"))).toBe(true);
  });

  it("waits for the registry's entry to list the version, and asks for no tarball until it does", async () => {
    const registry = world((t) => ({ listsVersion: t >= 40_000 }));

    const result = await registry.run();

    expect(result.served).toBe(true);
    expect(registry.requests.filter((request) => request.method === "HEAD")).toHaveLength(1);
    expect(registry.lines.some((line) => line.includes(`missing: ${VERSION} in the registry's entry`))).toBe(true);
  });

  it("waits for latest to reach the version, though the tarball is already there", async () => {
    const registry = world((t) => ({ latest: t >= 40_000 ? VERSION : "0.11.0" }));

    const result = await registry.run();

    expect(result.served).toBe(true);
    expect(result.waitedMs).toBe(40_000);
    expect(
      registry.lines.some((line) => line.includes(`missing: dist-tags.latest at ${VERSION} or newer (it is 0.11.0)`)),
    ).toBe(true);
  });

  it("counts a latest that is newer than the version as served, so a late re-run does not wait for nothing", async () => {
    const registry = world(() => ({ latest: "0.13.0" }));

    const result = await registry.run();

    expect(result.served).toBe(true);
    expect(registry.sleeps).toEqual([]);
  });

  it("compares latest as numbers, not text: 0.10.0 is newer than 0.9.1", async () => {
    // As text "0.10.0" sorts below "0.9.1", which would leave a re-run of 0.9.1 waiting out its bound.
    const newer = await world(() => ({ latest: "0.10.0" }), { version: "0.9.1" }).run();
    expect(newer.served).toBe(true);
    expect(newer.waitedMs).toBe(0);

    const older = await world(() => ({ latest: "0.9.1" }), { version: "0.10.0" }).run({ boundMs: 1_000 });
    expect(older.served).toBe(false);
  });

  it("is not served by a latest that is older, and names it once the bound passes", async () => {
    const registry = world(() => ({ latest: "0.11.0" }));

    const result = await registry.run({ boundMs: 60_000 });

    expect(result.served).toBe(false);
    expect(result.missing).toEqual([`dist-tags.latest at ${VERSION} or newer (it is 0.11.0)`]);
  });

  it.each([
    ["a network error", { entry: "network-error" as const }],
    ["a timeout", { entry: "hang" as const }],
    ["an answer that is not JSON", { entry: "not-json" as const }],
    ["an answer that is JSON null", { entry: "null" as const }],
    ["a 503", { entry: 503 }],
    ["a 404", { entry: 404 }],
  ])("treats %s from the registry's entry as not yet, and succeeds once it answers", async (_name, failing) => {
    const registry = world((t) => (t < 40_000 ? failing : {}));

    const result = await registry.run();

    expect(result.served).toBe(true);
    expect(registry.lines.some((line) => line.includes("missing: the registry's entry"))).toBe(true);
  });

  it.each([
    ["a network error", { tarball: "network-error" as const }, "network error"],
    ["a timeout", { tarball: "hang" as const }, "timed out"],
    ["a 403", { tarball: 403 }, "HTTP 403"],
    ["a redirect", { tarball: 302 }, "HTTP 302"],
  ])("treats %s from the tarball as not yet", async (_name, failing, said) => {
    const registry = world((t) => (t < 20_000 ? failing : {}));

    const result = await registry.run();

    expect(result.served).toBe(true);
    expect(registry.lines.some((line) => line.includes(`missing: the tarball (${said})`))).toBe(true);
  });

  it("says what is still missing when the bound passes, and stops within one request timeout of it", async () => {
    const registry = world(() => ({ tarball: 404, latest: "0.11.0" }));

    const result = await registry.run({ boundMs: 60_000 });

    expect(result.served).toBe(false);
    expect(result.missing).toEqual([
      "the tarball (HTTP 404)",
      `dist-tags.latest at ${VERSION} or newer (it is 0.11.0)`,
    ]);
    expect(result.waitedMs).toBeGreaterThanOrEqual(60_000);
    expect(result.waitedMs).toBeLessThanOrEqual(60_000 + REQUEST_TIMEOUT_MS);
    // Polls at 0, 20, 40 and, as the bound arrives, once more at 60: a release
    // that lands in the last interval is still seen.
    expect(registry.requests.filter((request) => request.method === "GET").map((request) => request.at)).toEqual([
      0, 20_000, 40_000, 60_000,
    ]);
  });

  it("caps each sleep by what is left of the bound", async () => {
    const registry = world(() => ({ tarball: 404 }));

    await registry.run({ boundMs: 50_000 });

    expect(registry.sleeps).toEqual([20_000, 20_000, 10_000]);
    expect(Math.max(...registry.sleeps)).toBeLessThanOrEqual(POLL_INTERVAL_MS);
  });

  it("caps each request's timeout by what is left, except in the poll the bound arrives at", async () => {
    const registry = world(() => ({ tarball: 404 }));

    await registry.run({ boundMs: 25_000 });

    const timeouts = registry.requests.map((request) => `${request.at}:${request.method}:${request.timeoutMs}`);
    expect(timeouts).toEqual([
      "0:GET:15000",
      "0:HEAD:15000",
      // 5 seconds left of the bound at t=20s.
      "20000:GET:5000",
      "20000:HEAD:5000",
      // The poll the bound arrives at has a full request timeout of its own.
      "25000:GET:15000",
      "25000:HEAD:15000",
    ]);
  });

  it("overruns the bound by no more than one request timeout, even when every request hangs", async () => {
    const registry = world(() => ({ entry: "hang" }));

    const result = await registry.run({ boundMs: 30_000 });

    expect(result.served).toBe(false);
    expect(result.missing).toEqual([`the registry's entry for @cogdepot/mcp-server (timed out)`]);
    expect(registry.elapsed()).toBeLessThanOrEqual(30_000 + REQUEST_TIMEOUT_MS);
    for (const request of registry.requests) expect(request.timeoutMs).toBeLessThanOrEqual(REQUEST_TIMEOUT_MS);
    expect(registry.sleeps).toEqual([15_000]);
  });

  it("still ends, with one last poll, when a sleep oversleeps past the bound", async () => {
    // The first sleep ends at 70s, ten seconds past the bound.
    const registry = world(() => ({ tarball: 404 }), { overshootMs: 50_000 });

    const result = await registry.run({ boundMs: 60_000 });

    expect(result.served).toBe(false);
    expect(registry.requests.filter((request) => request.method === "GET")).toHaveLength(2);
    expect(registry.requests.at(-1)?.timeoutMs).toBe(REQUEST_TIMEOUT_MS);
  });

  it("gives up on the tarball for want of time when the entry used the whole poll", async () => {
    const registry = world(() => ({ latencyMs: REQUEST_TIMEOUT_MS }));

    const result = await registry.run({ boundMs: REQUEST_TIMEOUT_MS });

    expect(result.served).toBe(false);
    expect(result.missing).toEqual(["the tarball (no time left to ask)"]);
    // The first poll runs into the bound, and the poll owed at the bound has the same luck.
    expect(registry.requests.map((request) => request.method)).toEqual(["GET", "GET"]);
    expect(registry.elapsed()).toBeLessThanOrEqual(REQUEST_TIMEOUT_MS + REQUEST_TIMEOUT_MS);
  });

  it("still makes the poll the bound arrives at when a poll cut to what was left runs into the bound", async () => {
    // At 20s, 5 seconds are left and the entry takes all of them, so that poll
    // never asks for the tarball. The release is served by then: the poll owed at
    // the bound, with a full request timeout of its own, must still see it.
    const registry = world((t) => (t < 20_000 ? { tarball: 404 } : { latencyMs: 5_000 }));

    const result = await registry.run({ boundMs: 25_000 });

    expect(result.served).toBe(true);
    expect(result.waitedMs).toBeLessThanOrEqual(25_000 + REQUEST_TIMEOUT_MS);
    expect(registry.requests.filter((request) => request.method === "GET").map((request) => request.at)).toEqual([
      0, 20_000, 25_000,
    ]);
    expect(registry.requests.at(-1)).toMatchObject({ method: "HEAD", timeoutMs: 10_000 });
  });

  it.each([
    ["plain http", "http://registry.npmjs.org/@cogdepot/mcp-server/-/mcp-server-0.12.0.tgz"],
    ["another host", "https://registry.example.test/@cogdepot/mcp-server/-/mcp-server-0.12.0.tgz"],
    ["a lookalike host", "https://registry.npmjs.org.example.test/mcp-server-0.12.0.tgz"],
    ["credentials in the address", "https://user:secret@registry.npmjs.org/mcp-server-0.12.0.tgz"],
    ["another port", "https://registry.npmjs.org:8443/mcp-server-0.12.0.tgz"],
    ["a file address", "file:///etc/passwd"],
    ["text that is not an address", "not an address"],
    ["no address at all", undefined],
    ["a number", 7],
  ])("never fetches a tarball address with %s", async (_name, tarballUrl) => {
    const registry = world(() => ({ tarballUrl }));

    const result = await registry.run({ boundMs: 40_000 });

    expect(result.served).toBe(false);
    expect(result.missing).toEqual([`a tarball address on ${REGISTRY_HOST} for ${VERSION}`]);
    expect(registry.requests.every((request) => request.url === REGISTRY_ENTRY_URL)).toBe(true);
  });

  it("follows the address the entry gives, not one it builds itself", async () => {
    const elsewhere = "https://registry.npmjs.org/@cogdepot/mcp-server/-/some-other-name-0.12.0.tgz";
    const registry = world(() => ({ tarballUrl: elsewhere }));

    await registry.run();

    expect(registry.requests.at(-1)).toMatchObject({ method: "HEAD", url: elsewhere });
  });

  it("is not served by an entry whose latest is not a version", async () => {
    const registry = world(() => ({ latest: { not: "a string" } }));

    const result = await registry.run({ boundMs: 20_000 });

    expect(result.served).toBe(false);
    expect(result.missing).toEqual([`dist-tags.latest at ${VERSION} or newer (it is unset)`]);
  });

  it("cuts a long latest it echoes back", async () => {
    const registry = world(() => ({ latest: "x".repeat(500) }));

    const result = await registry.run({ boundMs: 20_000 });

    expect(result.missing.join("").length).toBeLessThan(150);
  });

  it("refuses arguments that would make the loop meaningless, before asking anything", async () => {
    const registry = world(() => ({}));

    for (const boundMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      await expect(registry.run({ boundMs })).rejects.toThrow(RangeError);
    }
    await expect(registry.run({ intervalMs: 0 })).rejects.toThrow(RangeError);
    await expect(registry.run({ requestTimeoutMs: -5 })).rejects.toThrow(RangeError);
    await expect(registry.run({ version: "latest" })).rejects.toThrow(/not a version/);
    await expect(
      waitForPropagation({
        version: VERSION,
        boundMs: 1_000,
        fetch: undefined as never,
        now: () => 0,
        sleep: () => Promise.resolve(),
      }),
    ).rejects.toThrow(TypeError);
    expect(registry.requests).toEqual([]);
  });

  it("runs with the default signal on a clock that is fractional, as performance.now() is", async () => {
    // AbortSignal.timeout throws on a fractional time, which once read as the
    // network being down for the whole bound.
    let elapsed = 0.25;
    const signals: unknown[] = [];

    const result = await waitForPropagation({
      version: VERSION,
      boundMs: 4_999.75,
      fetch: (url, init) => {
        signals.push(init.signal);
        elapsed += 0.5;
        return Promise.resolve(
          url === REGISTRY_ENTRY_URL
            ? {
                status: 200,
                json: () =>
                  Promise.resolve({
                    "dist-tags": { latest: VERSION },
                    versions: { [VERSION]: { dist: { tarball: GOOD_TARBALL } } },
                  }),
              }
            : { status: 200, json: () => Promise.resolve({}) },
        );
      },
      now: () => elapsed,
      sleep: () => Promise.resolve(),
    });

    expect(result.served).toBe(true);
    expect(signals).toHaveLength(2);
    for (const signal of signals) expect(signal).toBeInstanceOf(AbortSignal);
  });

  it("makes a signal from a fractional or tiny time", () => {
    expect(signalFor(4_999.01)).toBeInstanceOf(AbortSignal);
    expect(signalFor(0.2)).toBeInstanceOf(AbortSignal);
    expect(signalFor(0)).toBeInstanceOf(AbortSignal);
    expect(signalFor(-3)).toBeInstanceOf(AbortSignal);
  });

  it("lets a defect in making a signal stop the wait, not read as the network being down", async () => {
    await expect(
      waitForPropagation({
        version: VERSION,
        boundMs: 1_000,
        fetch: () => Promise.reject(new TypeError("fetch failed")),
        now: () => 0,
        sleep: () => Promise.resolve(),
        makeSignal: () => {
          throw new RangeError("not a signal");
        },
      }),
    ).rejects.toThrow(RangeError);
  });

  it("uses the intervals it advertises by default", () => {
    expect(POLL_INTERVAL_MS).toBe(20_000);
    expect(REQUEST_TIMEOUT_MS).toBe(15_000);
  });
});

describe("comparing versions", () => {
  it.each([
    ["0.10.0", "0.9.1", 1],
    ["0.9.1", "0.10.0", -1],
    ["1.0.0", "0.99.99", 1],
    ["0.12.0", "0.12.0", 0],
    ["0.12.1", "0.12.0", 1],
    ["0.100.0", "0.12.0", 1],
    ["10.0.0", "9.9.9", 1],
    ["1.0.0-rc.1", "1.0.0", -1],
    ["1.0.0", "1.0.0-rc.1", 1],
    ["1.0.0-rc.2", "1.0.0-rc.10", -1],
    ["1.0.0-rc.1", "1.0.0-rc.1", 0],
    ["1.0.0-alpha", "1.0.0-beta", -1],
    ["1.0.0-1", "1.0.0-alpha", -1],
    ["1.0.0-alpha", "1.0.0-1", 1],
    ["1.0.0-alpha", "1.0.0-alpha.1", -1],
    ["1.0.0-alpha.1", "1.0.0-alpha", 1],
    ["1.0.0-rc.1", "2.0.0-alpha", -1],
  ])("puts %s against %s at %i", (left, right, expected) => {
    expect(compareVersions(left, right)).toBe(expected);
  });

  it.each([["latest", "0.12.0"], ["0.12.0", "next"], ["1.2", "1.2.0"], ["", ""]])(
    "refuses to compare %j with %j",
    (left, right) => {
      expect(() => compareVersions(left, right)).toThrow(/not versions/);
    },
  );

  it("says a latest covers the version when it is the version or newer, and never when it is not a version", () => {
    expect(latestCovers("0.12.0", "0.12.0")).toBe(true);
    expect(latestCovers("0.13.0", "0.12.0")).toBe(true);
    expect(latestCovers("0.10.0", "0.9.1")).toBe(true);
    expect(latestCovers("0.9.1", "0.10.0")).toBe(false);
    expect(latestCovers("0.11.0", "0.12.0")).toBe(false);
    expect(latestCovers(undefined, "0.12.0")).toBe(false);
    expect(latestCovers(12, "0.12.0")).toBe(false);
    expect(latestCovers("next", "0.12.0")).toBe(false);
  });
});

describe("the tarball address the registry names", () => {
  it("accepts an https address on the registry's own host", () => {
    expect(tarballAddress(GOOD_TARBALL)).toBe(GOOD_TARBALL);
  });

  it.each([
    "http://registry.npmjs.org/x.tgz",
    "https://registry.npmjs.org.example.test/x.tgz",
    "https://example.test/registry.npmjs.org/x.tgz",
    "https://user@registry.npmjs.org/x.tgz",
    "https://registry.npmjs.org:444/x.tgz",
    "//registry.npmjs.org/x.tgz",
    "",
  ])("refuses %j", (candidate) => {
    expect(tarballAddress(candidate)).toBeUndefined();
  });
});
