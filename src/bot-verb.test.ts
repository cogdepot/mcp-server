import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so this import is resolved by vitest and never by tsc.
import * as botVerb from "../scripts/bot-verb.mjs";
// @ts-expect-error - see above.
import { GitHubError } from "../scripts/bot-github.mjs";

/**
 * What the verbs that act on GitHub through its API share. The verbs' own tests drive
 * all of it through them; these pin the small pure parts that decide what is refused,
 * so that a change to one is seen here and not only as a verb's message changing.
 */

const {
  Stop,
  highestTag,
  isHigherVersion,
  newestRunFirst,
  parseVersionAndSha,
  releaseOrderState,
  runVerb,
  shown,
  startedAt,
  tagTarget,
  versionNumbers,
  word,
} = botVerb as {
  Stop: new (code: number, message: string) => Error & { code: number };
  highestTag: (github: unknown, prefix?: string) => Promise<{ tag: string; version: string } | undefined>;
  newestRunFirst: (left: Record<string, unknown>, right: Record<string, unknown>) => number;
  startedAt: (run: Record<string, unknown>) => number;
  isHigherVersion: (left: unknown, right: unknown) => boolean;
  parseVersionAndSha: (options: { args: string[]; verb: string; usage: string }) => Record<string, unknown>;
  releaseOrderState: (section: unknown, done: boolean) => { state: string; heading?: string };
  runVerb: (options: Record<string, unknown>) => Promise<number>;
  shown: (value: unknown) => string;
  tagTarget: (github: unknown, tag: string) => Promise<string | undefined>;
  versionNumbers: (text: unknown) => bigint[] | undefined;
  word: (value: unknown) => string;
};

const newSha = () => randomBytes(20).toString("hex");

describe("a version's numbers", () => {
  it("are read as numbers, and only from MAJOR.MINOR.PATCH", () => {
    expect(versionNumbers("0.12.0")).toEqual([0n, 12n, 0n]);
    expect(versionNumbers("10.20.30")).toEqual([10n, 20n, 30n]);
    for (const text of ["", "1.2", "1.2.3.4", "01.2.3", "1.02.3", "v1.2.3", "1.2.3-rc.1", "1.2.3+build", "x", undefined, null, 5]) {
      expect(versionNumbers(text)).toBeUndefined();
    }
  });

  it.each([
    ["0.10.0", "0.9.1", true],
    ["0.9.1", "0.10.0", false],
    ["1.0.0", "0.99.99", true],
    ["0.12.1", "0.12.0", true],
    ["0.12.0", "0.12.0", false],
    ["0.100.0", "0.12.0", true],
    ["10.0.0", "9.9.9", true],
    ["9007199254740993.0.0", "9007199254740992.0.0", true],
  ])("put %s above %s: %s", (left, right, expected) => {
    expect(isHigherVersion(left, right)).toBe(expected);
  });

  it("are never above anything when either is not a version", () => {
    expect(isHigherVersion("1.0.0-rc.1", "0.1.0")).toBe(false);
    expect(isHigherVersion("2.0.0", "next")).toBe(false);
    expect(isHigherVersion(undefined, "1.0.0")).toBe(false);
  });
});

describe("the command line of a verb that takes a version and a sha", () => {
  const sha = newSha();
  const usage = "a-verb <version> <sha>";

  it("names the verb in what it says when the arguments are not two", () => {
    const parsed = parseVersionAndSha({ args: ["0.12.0"], verb: "a-verb", usage });

    expect(parsed.ok).toBe(false);
    expect(String(parsed.message)).toBe(`a-verb takes a version and a sha.\n  ${usage}`);
  });

  it("reads the two and the option, wherever it is", () => {
    expect(parseVersionAndSha({ args: ["--release-order-done", "1.2.3", sha], verb: "v", usage })).toEqual({
      ok: true,
      version: "1.2.3",
      sha,
      releaseOrderDone: true,
    });
  });

  it("echoes at most a short piece of what it refuses", () => {
    const parsed = parseVersionAndSha({ args: [`--${"x".repeat(200)}`], verb: "v", usage });

    expect(parsed.ok).toBe(false);
    expect(String(parsed.message).length).toBeLessThan(150);
  });

  it("prints only a plain word that GitHub sent, and a quoted short piece of anything else", () => {
    expect(word("in_progress")).toBe("in_progress");
    for (const value of ["In Progress", "a\nb", "x".repeat(40), 5, undefined, "../x"]) expect(word(value)).toBe("unknown");
    expect(shown("x".repeat(100))).toBe(JSON.stringify("x".repeat(40)));
  });
});

describe("where a changelog section stands on the hold", () => {
  const section = (heading: string | undefined) => ({
    level: 2,
    title: "1.0.0",
    headings: heading === undefined ? [] : [{ level: 3, title: heading, line: 0 }],
  });

  it("is held when there is a Release order heading and it was not said to be done", () => {
    expect(releaseOrderState(section("Release order"), false)).toEqual({ state: "held", heading: "Release order" });
  });

  it("is clear when it was said to be done, or when there is nothing to be done", () => {
    expect(releaseOrderState(section("Release order"), true)).toEqual({ state: "clear" });
    expect(releaseOrderState(section(undefined), false)).toEqual({ state: "clear" });
    expect(releaseOrderState(section("Added"), false)).toEqual({ state: "clear" });
  });

  it("is meaningless when it was said to be done and there is nothing to be done", () => {
    expect(releaseOrderState(section(undefined), true)).toEqual({ state: "meaningless" });
  });
});

describe("the commit a tag points at", () => {
  const github = (answers: Array<{ status: number; body?: unknown }>) => ({
    call: vi.fn(async () => {
      const answer = answers.shift();
      if (answer === undefined) throw new Error("asked more than expected");
      return answer;
    }),
  });

  it("is undefined when there is no tag", async () => {
    expect(await tagTarget(github([{ status: 404 }]), "v1.0.0")).toBeUndefined();
  });

  it("is the sha of a lightweight tag", async () => {
    const sha = newSha();

    expect(await tagTarget(github([{ status: 200, body: { object: { type: "commit", sha } } }]), "v1.0.0")).toBe(sha);
  });

  it("is the commit an annotated tag points at, read once more", async () => {
    const tagObject = newSha();
    const sha = newSha();
    const client = github([
      { status: 200, body: { object: { type: "tag", sha: tagObject } } },
      { status: 200, body: { object: { type: "commit", sha } } },
    ]);

    expect(await tagTarget(client, "v1.0.0")).toBe(sha);
    expect(client.call).toHaveBeenCalledTimes(2);
  });

  it("is refused when it points at something that is not a commit, or at a tag of a tag", async () => {
    for (const second of [{ type: "tree", sha: newSha() }, { type: "tag", sha: newSha() }]) {
      const client = github([
        { status: 200, body: { object: { type: "tag", sha: newSha() } } },
        { status: 200, body: { object: second } },
      ]);

      await expect(tagTarget(client, "v1.0.0")).rejects.toBeInstanceOf(Stop);
    }
  });

  it("is refused when the answer carries no sha", async () => {
    await expect(tagTarget(github([{ status: 200, body: { object: { type: "commit", sha: "../x" } } }]), "v1.0.0")).rejects.toThrow(
      "is not a commit sha",
    );
  });
});

describe("running a verb", () => {
  const unexpected = async (name: string | undefined) => {
    const marker = randomBytes(8).toString("hex");
    const err: string[] = [];
    const code = await runVerb({
      args: [],
      parse: () => ({ ok: true }),
      permissions: {},
      mint: vi.fn(async () => ({ token: "a-usable-token" })),
      fetch: vi.fn(),
      fail: (line: string) => err.push(line),
      ...(name === undefined ? {} : { name }),
      run: async () => {
        throw new TypeError(marker);
      },
    });
    return { code, err, marker };
  };

  it("names the verb it was given when it stops on an unexpected error, and never prints that error's text", async () => {
    const { code, err, marker } = await unexpected("the production verb");

    expect(code).toBe(1);
    expect(err).toEqual(["bot: the production verb stopped on an unexpected error."]);
    expect(err.join("\n").includes(marker)).toBe(false);
  });

  it("says the command stopped when it was given no name", async () => {
    const { err } = await unexpected(undefined);

    expect(err).toEqual(["bot: the command stopped on an unexpected error."]);
  });
});

describe("the highest tag of a kind", () => {
  /** A client that answers the tag list from a list of tag names, paged as asked. */
  function tagLister(names: string[], options: { pageSize?: number; ignorePage?: boolean } = {}) {
    const asked: Array<{ path: string; page: string | null }> = [];
    const call = vi.fn(async ({ path, query }: { path: string; query: Record<string, string> }) => {
      asked.push({ path, page: query.page ?? null });
      const prefix = path.replace("/git/matching-refs/tags/", "");
      const matching = names.filter((name) => name.startsWith(prefix)).sort();
      const page = Number(query.page);
      const slice = options.ignorePage
        ? matching
        : options.pageSize === undefined
          ? page === 1
            ? matching
            : []
          : matching.slice((page - 1) * options.pageSize, page * options.pageSize);
      return { status: 200, body: slice.map((name) => ({ ref: `refs/tags/${name}`, object: { type: "commit", sha: newSha() } })) };
    });
    return { github: { call }, asked };
  }

  it("is the tag and version, compared as numbers: 0.10.0 is above 0.9.1", async () => {
    const { github } = tagLister(["v0.9.1", "v0.10.0", "v0.9.0"]);

    expect(await highestTag(github, "v")).toEqual({ tag: "v0.10.0", version: "0.10.0" });
  });

  it("is undefined when there is none", async () => {
    expect(await highestTag(tagLister([]).github, "v")).toBeUndefined();
    expect(await highestTag(tagLister(["v1.0", "vnext"]).github, "v")).toBeUndefined();
  });

  it("looks at tags of the kind asked for and no other, by the prefix in the path", async () => {
    const { github, asked } = tagLister(["v0.1.0", "v9.0.0", "production/v0.5.0", "production/v0.7.0"]);

    expect(await highestTag(github, "production/v")).toEqual({ tag: "production/v0.7.0", version: "0.7.0" });
    expect(await highestTag(github, "v")).toEqual({ tag: "v9.0.0", version: "9.0.0" });
    expect(asked[0]?.path).toBe("/git/matching-refs/tags/production/v");
    expect(asked.at(-1)?.path).toBe("/git/matching-refs/tags/v");
  });

  it("defaults to release tags", async () => {
    const { github } = tagLister(["v0.1.0", "production/v5.0.0"]);

    expect(await highestTag(github)).toEqual({ tag: "v0.1.0", version: "0.1.0" });
  });

  it("refuses a kind of tag it was not written for, without asking", async () => {
    const { github } = tagLister(["v0.1.0"]);

    for (const prefix of ["", "x", "staging/v", "v/", "../v", "production/"]) {
      await expect(highestTag(github, prefix)).rejects.toThrow("not one to list");
    }
    expect(github.call).not.toHaveBeenCalled();
  });

  it("ignores a ref that is not exactly the prefix and three numbers", async () => {
    const { github } = tagLister(["v0.1.0", "v9.0.0-rc.1", "v99", "v01.0.0", "v9.0.0.1", "v9.0.0+b"]);

    expect(await highestTag(github, "v")).toEqual({ tag: "v0.1.0", version: "0.1.0" });
  });

  it("reads every page when the list is paged, and stops when a page brings nothing new", async () => {
    const { github, asked } = tagLister(["v0.1.0", "v0.2.0", "v0.3.0", "v0.4.0", "v0.99.0"], { pageSize: 2 });

    expect(await highestTag(github, "v")).toEqual({ tag: "v0.99.0", version: "0.99.0" });
    expect(asked.map((entry) => entry.page)).toEqual(["1", "2", "3", "4"]);
  });

  it("stops when the API sends the same list for every page", async () => {
    const { github, asked } = tagLister(["v0.1.0", "v0.2.0"], { ignorePage: true });

    expect(await highestTag(github, "v")).toEqual({ tag: "v0.2.0", version: "0.2.0" });
    expect(asked).toHaveLength(2);
  });

  it("stops with exit 2, saying it cannot be sure, when the list never ends", async () => {
    const github = {
      call: vi.fn(async ({ query }: { query: Record<string, string> }) => ({
        status: 200,
        body: [{ ref: `refs/tags/v0.0.${query.page}`, object: { type: "commit", sha: newSha() } }],
      })),
    };

    await expect(highestTag(github, "v")).rejects.toMatchObject({ code: 2 });
    await expect(highestTag(github, "v")).rejects.toThrow("more tags than this tool will read");
  });
});

describe("when a run last started", () => {
  it("is its run_started_at as a time, or its created_at when that is missing", () => {
    expect(startedAt({ run_started_at: "2026-12-22T12:30:00Z", created_at: "2026-12-22T10:00:00Z" })).toBe(Date.UTC(2026, 11, 22, 12, 30));
    expect(startedAt({ created_at: "2026-12-22T10:00:00Z" })).toBe(Date.UTC(2026, 11, 22, 10, 0));
    expect(startedAt({ run_started_at: undefined, created_at: "2026-12-22T10:00:00Z" })).toBe(Date.UTC(2026, 11, 22, 10, 0));
  });

  it("is the oldest time when it cannot be read", () => {
    for (const run of [{}, { created_at: "no" }, { run_started_at: "no", created_at: "2026-12-22T10:00:00Z" }, { run_started_at: null }]) {
      expect(startedAt(run as Record<string, unknown>)).toBe(Number.NEGATIVE_INFINITY);
    }
  });

  it("reads an offset: 13:00 at +05:00 is 08:00 UTC", () => {
    expect(startedAt({ created_at: "2026-12-22T13:00:00+05:00" })).toBe(Date.UTC(2026, 11, 22, 8, 0));
  });
});

describe("which of two runs is newest", () => {
  const order = (...runs: Array<Record<string, unknown>>) => [...runs].sort(newestRunFirst).map((run) => run.name);

  it("is the one that started last, whatever its run number", () => {
    expect(
      order(
        { name: "re-run", run_number: 3, created_at: "2026-12-22T10:00:00Z", run_started_at: "2026-12-22T12:30:00Z" },
        { name: "later", run_number: 4, created_at: "2026-12-22T11:00:00Z", run_started_at: "2026-12-22T11:00:05Z" },
      ),
    ).toEqual(["re-run", "later"]);
  });

  it("breaks a tie in time by run number, then by attempt", () => {
    const same = { created_at: "2026-12-22T10:00:00Z", run_started_at: "2026-12-22T10:00:05Z" };

    expect(order({ name: "three", run_number: 3, ...same }, { name: "four", run_number: 4, ...same })).toEqual(["four", "three"]);
    expect(
      order({ name: "first", run_number: 3, run_attempt: 1, ...same }, { name: "second", run_number: 3, run_attempt: 2, ...same }),
    ).toEqual(["second", "first"]);
  });

  it("puts a run with an unreadable time last, however its pair compares, and never returns NaN", () => {
    const readable = { name: "readable", run_number: 1, created_at: "2026-12-22T10:00:00Z" };
    const unreadable = { name: "unreadable", run_number: 9, created_at: "no" };

    expect(order(unreadable, readable)).toEqual(["readable", "unreadable"]);
    expect(Number.isNaN(newestRunFirst(unreadable, { ...unreadable, run_number: 2 }))).toBe(false);
  });
});

describe("the token of a verb, once it is minted", () => {
  const sleepless = { fetch: vi.fn(), name: "the test verb" };

  function arrange(options: { token?: unknown; revokeResult?: unknown; revokeThrows?: boolean; expiresAt?: string } = {}) {
    const token = options.token === undefined ? randomBytes(12).toString("hex") : options.token;
    const events: string[] = [];
    const err: string[] = [];
    const revoke = vi.fn(async () => {
      events.push("revoke");
      if (options.revokeThrows) throw new Error("revoke blew up");
      return options.revokeResult ?? { revoked: true };
    });
    const mint = vi.fn(async () => ({ token, expiresAt: options.expiresAt, revoke }));
    const fail = (line: string) => {
      events.push("fail");
      err.push(line);
    };
    const start = (run: (github: unknown, parsed: unknown) => Promise<number>) =>
      runVerb({ args: [], parse: () => ({ ok: true }), permissions: { contents: "read" }, mint, fail, run: async (github: unknown, parsed: unknown) => {
        events.push("run");
        return run(github, parsed);
      }, ...sleepless });
    return { token, events, err, revoke, mint, start };
  }

  it("is revoked once the verb has finished, and the exit code is the verb's", async () => {
    const world = arrange();

    const code = await world.start(async () => 0);

    expect(code).toBe(0);
    expect(world.revoke).toHaveBeenCalledTimes(1);
    expect(world.events).toEqual(["run", "revoke"]);
    expect(world.err).toEqual([]);
  });

  it.each([
    ["a refusal of its own", () => { throw new Stop(2, "a bound passed"); }, 2, "bot: a bound passed"],
    ["a failure talking to GitHub", () => { throw new GitHubError("reading the run failed: HTTP 500"); }, 1, "bot: reading the run failed: HTTP 500."],
    ["an unexpected error", () => { throw new TypeError("boom"); }, 1, "bot: the test verb stopped on an unexpected error."],
  ])("is revoked after %s, which is still what is reported, first", async (_name, thrower, code, line) => {
    const world = arrange();

    const result = await world.start(async () => thrower());

    expect(result).toBe(code);
    expect(world.err).toEqual([line]);
    expect(world.revoke).toHaveBeenCalledTimes(1);
    expect(world.events).toEqual(["run", "fail", "revoke"]);
  });

  it.each([
    ["an empty token", ""],
    ["a token with a line break", "abc\ndef"],
  ])("is revoked when it is refused as unusable: %s, and the verb never runs", async (_name, token) => {
    const world = arrange({ token });

    const code = await world.start(async () => 0);

    expect(code).toBe(1);
    expect(world.err).toEqual(["bot: refusing to start without a usable token."]);
    expect(world.events).toEqual(["fail", "revoke"]);
  });

  it("is not asked for, or revoked, when the command line is refused first", async () => {
    const world = arrange();

    const code = await runVerb({ args: [], parse: () => ({ ok: false, message: "no" }), permissions: {}, mint: world.mint, fail: () => undefined, run: async () => 0, ...sleepless });

    expect(code).toBe(1);
    expect(world.mint).not.toHaveBeenCalled();
    expect(world.revoke).not.toHaveBeenCalled();
  });

  it("has nothing to revoke when the mint itself refused, and says only that", async () => {
    const err: string[] = [];

    const code = await runVerb({
      args: [],
      parse: () => ({ ok: true }),
      permissions: {},
      mint: async () => { throw new Error("no"); },
      fail: (line: string) => err.push(line),
      run: async () => 0,
      ...sleepless,
    });

    expect(code).toBe(1);
    expect(err).toEqual(["bot: could not get a token"]);
  });

  it("is reported when it cannot be revoked, after the verb's own words, without the token, and changes no exit code", async () => {
    const world = arrange({ revokeResult: { revoked: false, reason: "HTTP 500" }, expiresAt: "2026-12-22T13:00:00Z" });

    const done = await world.start(async () => 0);
    const stopped = await arrange({ revokeResult: { revoked: false, reason: "timed out" } }).start(async () => { throw new Stop(2, "unknown"); });

    expect(done).toBe(0);
    expect(world.err).toEqual([
      "bot: the installation token could not be revoked (HTTP 500), so it stays valid until it expires, at 2026-12-22T13:00:00Z.",
    ]);
    expect(world.err.join("\n").includes(String(world.token))).toBe(false);
    expect(stopped).toBe(2);
  });

  it("is reported, with nothing of what was thrown, when revoking throws", async () => {
    const world = arrange({ revokeThrows: true });

    const code = await world.start(async () => 0);

    expect(code).toBe(0);
    expect(world.err).toHaveLength(1);
    expect(world.err[0]).toContain("could not be revoked");
    expect(world.err.join("\n").includes("revoke blew up")).toBe(false);
  });
});
