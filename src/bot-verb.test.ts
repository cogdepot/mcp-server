import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so this import is resolved by vitest and never by tsc.
import * as botVerb from "../scripts/bot-verb.mjs";

/**
 * What the verbs that act on GitHub through its API share. The verbs' own tests drive
 * all of it through them; these pin the small pure parts that decide what is refused,
 * so that a change to one is seen here and not only as a verb's message changing.
 */

const { Stop, isHigherVersion, parseVersionAndSha, releaseOrderState, runVerb, shown, tagTarget, versionNumbers, word } = botVerb as {
  Stop: new (code: number, message: string) => Error & { code: number };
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
