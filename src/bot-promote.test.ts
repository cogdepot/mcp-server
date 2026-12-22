import { randomBytes } from "node:crypto";
import { isDeepStrictEqual } from "node:util";

import { describe, expect, it, vi } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so these imports are resolved by vitest and never by tsc.
import * as bot from "../scripts/bot.mjs";
// @ts-expect-error - see above.
import * as botPromote from "../scripts/bot-promote.mjs";
// @ts-expect-error - see above.
import { BotTokenError } from "../scripts/bot-token.mjs";

/**
 * `bot release <version> <sha>`.
 *
 * The verb promotes one commit from develop to main and tags it, so what matters is
 * what it refuses and the exact order of what it writes. The tests drive it against
 * a small in-memory GitHub that answers like the live API and records every request,
 * with a fake clock, and assert for every refusal that nothing at all was written.
 * No request leaves the process, and the verb is only ever run through its function.
 * Every token and sha is generated here.
 */

const { CHECK_BOUND_MS, PROMOTION_BODY, PROMOTION_TITLE, RELEASE_PERMISSIONS, REQUIRED_WORKFLOWS, parseReleaseArguments, runRelease } =
  botPromote as {
    CHECK_BOUND_MS: number;
    PROMOTION_BODY: string;
    PROMOTION_TITLE: string;
    RELEASE_PERMISSIONS: Record<string, string>;
    REQUIRED_WORKFLOWS: Array<{ name: string; path: string }>;
    parseReleaseArguments: (
      args: string[],
    ) => { ok: true; version: string; sha: string; releaseOrderDone: boolean } | { ok: false; message: string };
    runRelease: (options: Record<string, unknown>) => Promise<number>;
  };
const { main } = bot as { main: (argv: string[], deps?: Record<string, unknown>) => Promise<number> };

const newSha = () => randomBytes(20).toString("hex");
const newToken = () => randomBytes(24).toString("base64url");
const newMarker = () => `marker-${randomBytes(8).toString("hex")}`;
const has = (text: string, part: string) => text.includes(part);
const leaks = (text: string, secrets: string[]) => secrets.some((secret) => secret !== "" && text.includes(secret));

// ---------------------------------------------------------------------------
// An in-memory GitHub.
// ---------------------------------------------------------------------------

const WORKFLOW_PATHS: Record<string, string> = {
  verify: ".github/workflows/verify.yml",
  "verify-authorship": ".github/workflows/verify-authorship.yml",
  "verify-publishable": ".github/workflows/verify-publishable.yml",
};

interface Run {
  path: string;
  event: string;
  head_sha: string;
  head_branch: string;
  head_repository: { full_name: string };
  status: string;
  conclusion: string | null;
  run_number: number;
  created_at: string;
  run_started_at?: string | undefined;
  pull_requests: unknown[];
}

function run(name: string, sha: string, overrides: Partial<Run> = {}): Run {
  return {
    path: WORKFLOW_PATHS[name] ?? name,
    event: "pull_request",
    head_sha: sha,
    head_branch: "develop",
    head_repository: { full_name: "cogdepot/mcp-server" },
    status: "completed",
    conclusion: "success",
    run_number: 1,
    created_at: "2026-12-22T10:00:00Z",
    pull_requests: [],
    ...overrides,
  };
}

const passing = (sha: string) => Object.keys(WORKFLOW_PATHS).map((name) => run(name, sha));

interface Pull {
  number: number;
  state: "open" | "closed";
  merged_at: string | null;
  head: { sha: string; ref: string };
  base: { ref: string };
  merge_commit_sha: string | null;
}

const openPull = (number: number, headSha: string): Pull => ({
  number,
  state: "open",
  merged_at: null,
  head: { sha: headSha, ref: "develop" },
  base: { ref: "main" },
  merge_commit_sha: null,
});

interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
  redirect: string | undefined;
  url: string;
}

const CHANGELOG = (version: string) =>
  `# Changelog\n\n## Unreleased\n\nnothing yet\n\n## ${version} - 2026-12-22\n\n### Added\n\n- a thing\n\n## 0.11.0 - 2026-12-20\n\n### Added\n\n- an older thing\n`;

/** A GitHub holding one repository, answering the calls the verb makes. */
function createWorld(version = "0.12.0") {
  const sha = newSha();
  const world = {
    version,
    sha,
    develop: sha,
    main: newSha(),
    elapsed: 0,
    requests: [] as Request[],
    files: { [sha]: { "package.json": JSON.stringify({ name: "x", version }), "CHANGELOG.md": CHANGELOG(version) } } as Record<
      string,
      Record<string, string>
    >,
    commits: {} as Record<string, { tree: string; parents: string[] }>,
    tags: {} as Record<string, { type: string; sha: string }>,
    annotated: {} as Record<string, { type: string; sha: string }>,
    pulls: [] as Pull[],
    runs: (_elapsed: number): Run[] => passing(sha),
    mergeTree: undefined as string | undefined,
    mergeParents: undefined as string[] | undefined,
    mergeMerged: true,
    nextPull: 41,
    // When set, the merge happens and then GitHub answers with this status instead of the merge.
    mergeAnswerStatus: undefined as number | undefined,
    // How many tags one page of the tag list holds; undefined sends the whole list on page 1 and nothing after.
    tagPageSize: undefined as number | undefined,
    // An API that ignores the page asked for, and sends the same list every time.
    tagsIgnorePage: false,
    // An API whose list never ends: every page brings a tag not seen before.
    endlessTags: false,
    intercept: undefined as undefined | ((request: Request) => Response | Error | undefined),
    // Answer every run, whatever the query asked for, so that the verb's own filter is what is tested.
    runsUnfiltered: false,
    // What the fake found wrong in a request. It is recorded, not thrown: the client turns
    // a throw from fetch into "no answer", which would hide it. `release` asserts it is empty.
    violations: [] as string[],
  };
  world.commits[sha] = { tree: newSha(), parents: [newSha()] };
  world.commits[world.main] = { tree: newSha(), parents: [] };

  const respond = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

  const fetchFake = async (url: string, init: RequestInit & { headers: Record<string, string> }): Promise<Response> => {
    const parsed = new URL(url);
    const prefix = "/repos/cogdepot/mcp-server";
    if (parsed.origin !== "https://api.github.com" || !parsed.pathname.startsWith(prefix)) {
      world.violations.push(`a request outside the repository: ${parsed.origin}${parsed.pathname}`);
      throw new Error("a request outside the repository");
    }
    const request: Request = {
      method: init.method ?? "GET",
      path: parsed.pathname.slice(prefix.length),
      query: parsed.searchParams,
      headers: init.headers,
      body: init.body === undefined ? undefined : JSON.parse(String(init.body)),
      redirect: init.redirect,
      url,
    };
    world.requests.push(request);
    const forced = world.intercept?.(request);
    if (forced instanceof Error) throw forced;
    if (forced !== undefined) return forced;

    const { method, path } = request;
    let match: RegExpMatchArray | null;
    if (method === "GET" && (match = path.match(/^\/contents\/(.+)$/))) {
      const file = world.files[request.query.get("ref") ?? ""]?.[match[1] ?? ""];
      if (file === undefined) return respond(404);
      return respond(200, { type: "file", encoding: "base64", content: Buffer.from(file).toString("base64"), size: file.length });
    }
    if (method === "GET" && (match = path.match(/^\/git\/ref\/tags\/(.+)$/))) {
      const tag = world.tags[match[1] ?? ""];
      return tag === undefined ? respond(404) : respond(200, { object: { type: tag.type, sha: tag.sha } });
    }
    if (method === "GET" && path === "/git/matching-refs/tags/v") {
      const page = Number(request.query.get("page") ?? "1");
      if (world.endlessTags) return respond(200, [{ ref: `refs/tags/v0.0.${page}`, object: { type: "commit", sha: newSha() } }]);
      // As GitHub orders it: as text, so v0.9.1 comes after v0.10.0.
      const names = Object.keys(world.tags)
        .filter((name) => name.startsWith("v"))
        .sort();
      const size = world.tagPageSize;
      const slice = world.tagsIgnorePage ? names : size === undefined ? (page === 1 ? names : []) : names.slice((page - 1) * size, page * size);
      return respond(
        200,
        slice.map((name) => ({ ref: `refs/tags/${name}`, object: { type: world.tags[name]?.type, sha: world.tags[name]?.sha } })),
      );
    }
    if (method === "GET" && (match = path.match(/^\/git\/tags\/([0-9a-f]+)$/))) {
      const target = world.annotated[match[1] ?? ""];
      return target === undefined ? respond(404) : respond(200, { object: { type: target.type, sha: target.sha } });
    }
    if (method === "GET" && path === "/git/ref/heads/develop") return respond(200, { object: { type: "commit", sha: world.develop } });
    if (method === "GET" && path === "/pulls") {
      for (const [name, wanted] of [
        ["base", "main"],
        ["head", "cogdepot:develop"],
        ["state", "all"],
      ]) {
        const asked = request.query.get(name ?? "");
        if (asked !== wanted) world.violations.push(`the pull requests were listed with ${name}=${String(asked)}`);
      }
      return respond(200, world.pulls);
    }
    if (method === "GET" && (match = path.match(/^\/pulls\/(\d+)$/))) {
      const pull = world.pulls.find((candidate) => candidate.number === Number(match?.[1]));
      return pull === undefined ? respond(404) : respond(200, pull);
    }
    if (method === "GET" && path === "/actions/runs") {
      const wanted = request.query.get("head_sha");
      const event = request.query.get("event");
      const runs = world
        .runs(world.elapsed)
        .filter((candidate) => world.runsUnfiltered || (candidate.head_sha === wanted && candidate.event === event));
      return respond(200, { total_count: runs.length, workflow_runs: runs });
    }
    if (method === "GET" && (match = path.match(/^\/git\/commits\/([0-9a-f]+)$/))) {
      const commit = world.commits[match[1] ?? ""];
      return commit === undefined
        ? respond(404)
        : respond(200, { sha: match[1], tree: { sha: commit.tree }, parents: commit.parents.map((parent) => ({ sha: parent })) });
    }
    if (method === "POST" && path === "/pulls") {
      const body = request.body as Record<string, string>;
      const pull = openPull(world.nextPull++, world.develop);
      if (!isDeepStrictEqual(body, { title: PROMOTION_TITLE, head: "develop", base: "main", body: PROMOTION_BODY })) {
        world.violations.push("the promotion pull request was opened with another title, body, head or base");
      }
      world.pulls.unshift(pull);
      return respond(201, pull);
    }
    if (method === "PUT" && (match = path.match(/^\/pulls\/(\d+)\/merge$/))) {
      const body = request.body as { merge_method: string; sha: string };
      const pull = world.pulls.find((candidate) => candidate.number === Number(match?.[1]));
      if (pull === undefined) return respond(404);
      if (body.sha !== pull.head.sha) return respond(409, { message: "Head branch was modified" });
      if (!world.mergeMerged) return respond(200, { sha: newSha(), merged: false });
      const mergeSha = newSha();
      world.commits[mergeSha] = {
        tree: world.mergeTree ?? world.commits[pull.head.sha]?.tree ?? newSha(),
        parents: world.mergeParents ?? [world.main, pull.head.sha],
      };
      world.main = mergeSha;
      pull.state = "closed";
      pull.merged_at = "2026-12-22T11:00:00Z";
      pull.merge_commit_sha = mergeSha;
      // The merge is done either way; only the answer to it can be lost or be a server error.
      if (world.mergeAnswerStatus !== undefined) return respond(world.mergeAnswerStatus);
      return respond(200, { sha: mergeSha, merged: true });
    }
    if (method === "POST" && path === "/git/refs") {
      const body = request.body as { ref: string; sha: string };
      const name = body.ref.replace(/^refs\/tags\//, "");
      if (world.tags[name] !== undefined) return respond(422, { message: "Reference already exists" });
      world.tags[name] = { type: "commit", sha: body.sha };
      return respond(201, { ref: body.ref, object: { type: "commit", sha: body.sha } });
    }
    return respond(404, { message: `the fake has no ${method} ${path}` });
  };

  return {
    ...world,
    world,
    fetch: fetchFake,
    writes: () =>
      world.requests.filter((request) => request.method !== "GET").map((request) => `${request.method} ${request.path}`),
    writeRequests: () => world.requests.filter((request) => request.method !== "GET"),
  };
}

type World = ReturnType<typeof createWorld>;

/** Merged as it would be after a release that got as far as the merge. */
function mergeAlready(world: World, mergeSha = newSha()) {
  const w = world.world;
  w.commits[mergeSha] = { tree: w.commits[w.sha]?.tree ?? newSha(), parents: [w.main, w.sha] };
  w.main = mergeSha;
  w.pulls.unshift({
    number: 40,
    state: "closed",
    merged_at: "2026-12-22T09:00:00Z",
    head: { sha: w.sha, ref: "develop" },
    base: { ref: "main" },
    merge_commit_sha: mergeSha,
  });
  return mergeSha;
}

interface Outcome {
  code: number;
  out: string[];
  err: string[];
  printed: string;
  token: string;
  mint: ReturnType<typeof vi.fn>;
  sleeps: number[];
}

async function release(world: World, args: string[], options: { boundMs?: number; intervalMs?: number; token?: unknown } = {}): Promise<Outcome> {
  const token = options.token === undefined ? newToken() : (options.token as string);
  const mint = vi.fn(async () => ({ token }));
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  const code = await runRelease({
    args,
    mint,
    fetch: world.fetch,
    now: () => world.world.elapsed,
    sleep: async (milliseconds: number) => {
      sleeps.push(milliseconds);
      world.world.elapsed += milliseconds;
    },
    boundMs: options.boundMs ?? CHECK_BOUND_MS,
    intervalMs: options.intervalMs ?? 15_000,
    out: (line: string) => out.push(line),
    fail: (line: string) => err.push(line),
  });
  expect(world.world.violations).toEqual([]);
  return { code, out, err, printed: [...out, ...err].join("\n"), token, mint, sleeps };
}

const argsFor = (world: World, extra: string[] = []) => [world.version, world.sha, ...extra];

/** Every refusal leaves GitHub as it was. */
function expectRefused(result: Outcome, world: World, said: string) {
  expect(result.code).toBe(1);
  expect(world.writes()).toEqual([]);
  expect(has(result.err.join("\n"), said)).toBe(true);
}

// ---------------------------------------------------------------------------
// The command line.
// ---------------------------------------------------------------------------

describe("bot release's command line", () => {
  const sha = newSha();

  it("reads the version, the sha and the option in any order", () => {
    const expected = { ok: true, version: "0.12.0", sha, releaseOrderDone: true };

    expect(parseReleaseArguments(["--release-order-done", "0.12.0", sha])).toEqual(expected);
    expect(parseReleaseArguments(["0.12.0", "--release-order-done", sha])).toEqual(expected);
    expect(parseReleaseArguments(["0.12.0", sha, "--release-order-done"])).toEqual(expected);
    expect(parseReleaseArguments(["0.12.0", sha])).toEqual({ ...expected, releaseOrderDone: false });
  });

  it.each([
    ["no arguments", []],
    ["a version only", ["0.12.0"]],
    ["three arguments", ["0.12.0", sha, sha]],
    ["an unknown option", ["0.12.0", sha, "--force"]],
    ["a short option", ["0.12.0", sha, "-f"]],
    ["the option twice", ["0.12.0", sha, "--release-order-done", "--release-order-done"]],
    ["the option with a value", ["0.12.0", sha, "--release-order-done=yes"]],
    ["a version with a prefix", ["v0.12.0", sha]],
    ["a version with two parts", ["0.12", sha]],
    ["a version with four parts", ["0.12.0.1", sha]],
    ["a prerelease version", ["0.12.0-rc.1", sha]],
    ["a version with a leading zero", ["0.012.0", sha]],
    ["a version with text after it", ["0.12.0 x", sha]],
    ["a version that is a ref", ["latest", sha]],
    ["a sha that is a branch", ["0.12.0", "develop"]],
    ["an abbreviated sha", ["0.12.0", sha.slice(0, 12)]],
    ["a sha in capitals", ["0.12.0", sha.toUpperCase()]],
    ["the arguments the wrong way round", [sha, "0.12.0"]],
  ])("refuses %s", (_name, args) => {
    const parsed = parseReleaseArguments(args);

    expect(parsed.ok).toBe(false);
  });

  it("refuses each of those before a token is asked for or GitHub is touched", async () => {
    const world = createWorld();
    for (const args of [[], ["0.12.0"], ["v0.12.0", sha], ["0.12.0", "develop"], ["0.12.0", sha, "--force"]]) {
      const result = await release(world, args);

      expect(result.code).toBe(1);
      expect(result.mint).not.toHaveBeenCalled();
    }
    expect(world.world.requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The guards, one by one. Each refuses with nothing written.
// ---------------------------------------------------------------------------

describe("bot release refuses, and writes nothing,", () => {
  it("a version that package.json at that sha does not carry", async () => {
    const world = createWorld("0.12.0");
    world.world.files[world.sha] = { ...world.world.files[world.sha], "package.json": JSON.stringify({ version: "0.11.0" }) };

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "package.json at that sha says");
    expect(has(result.err.join("\n"), "0.11.0")).toBe(true);
  });

  it("a package.json that is not JSON, or has no version", async () => {
    for (const content of ["{ not json", "null", "{}", "[]"]) {
      const world = createWorld();
      world.world.files[world.sha] = { ...world.world.files[world.sha], "package.json": content };

      const result = await release(world, argsFor(world));

      expect(result.code).toBe(1);
      expect(world.writes()).toEqual([]);
    }
  });

  it("a sha that is not a commit of the repository", async () => {
    const world = createWorld();

    const result = await release(world, [world.version, newSha()]);

    expectRefused(result, world, "not a commit of this repository");
  });

  it("a version whose tag already exists, pointing somewhere else", async () => {
    const world = createWorld();
    world.world.tags["v0.12.0"] = { type: "commit", sha: newSha() };

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "the tag v0.12.0 already exists");
  });

  it("a version whose tag exists as an annotated tag, which it follows to the commit", async () => {
    const world = createWorld();
    const tagObject = newSha();
    world.world.tags["v0.12.0"] = { type: "tag", sha: tagObject };
    world.world.annotated[tagObject] = { type: "commit", sha: newSha() };

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "the tag v0.12.0 already exists");
    expect(world.world.requests.some((request) => request.path === `/git/tags/${tagObject}`)).toBe(true);
  });

  it("a tag that exists and points at something that is not a commit", async () => {
    const world = createWorld();
    const tagObject = newSha();
    world.world.tags["v0.12.0"] = { type: "tag", sha: tagObject };
    world.world.annotated[tagObject] = { type: "tree", sha: newSha() };

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "not a commit");
  });

  it("a tag that is already this release's merge commit, saying the release is already tagged there", async () => {
    const world = createWorld();
    const mergeSha = mergeAlready(world);
    world.world.tags["v0.12.0"] = { type: "commit", sha: mergeSha };

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "the release is already tagged there");
    expect(has(result.err.join("\n"), mergeSha)).toBe(true);
  });

  it("a sha that is not the current develop on GitHub", async () => {
    const world = createWorld();
    world.world.develop = newSha();

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "not the current develop");
  });

  it("a sha that is behind develop even though it is a commit of the repository", async () => {
    const world = createWorld();
    const older = newSha();
    world.world.files[older] = world.world.files[world.sha] as Record<string, string>;
    world.world.develop = world.sha;

    const result = await release(world, [world.version, older]);

    expectRefused(result, world, "not the current develop");
  });

  it("a sha whose CHANGELOG.md has no heading for the version", async () => {
    const world = createWorld("0.12.0");
    world.world.files[world.sha] = {
      ...world.world.files[world.sha],
      "CHANGELOG.md": "# Changelog\n\n## Unreleased\n\n## 0.11.0 - 2026-12-20\n",
    };

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "has no heading for 0.12.0");
    expect(has(result.err.join("\n"), 'at level 2, as in "## 0.12.0"')).toBe(true);
  });

  it.each([
    ["a heading that is not at level 2", "### 0.12.0 - x\n"],
    ["only a longer version", "## 0.12.01 - x\n"],
    ["only a shorter one", "## 0.1.2 - x\n"],
    ["only a prerelease of it", "## 0.12.0-rc.1 - x\n"],
    ["a heading with a v", "## v0.12.0 - x\n"],
    ["the version in prose", "Released 0.12.0 today.\n"],
    ["the heading inside a code block", "```markdown\n## 0.12.0 - quoted\n```\n"],
  ])("a CHANGELOG.md with %s", async (_name, content) => {
    const world = createWorld("0.12.0");
    world.world.files[world.sha] = { ...world.world.files[world.sha], "CHANGELOG.md": `# Changelog\n\n${content}` };

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "has no heading for 0.12.0");
  });

  it("a CHANGELOG.md that is missing at that sha", async () => {
    const world = createWorld();
    const { "CHANGELOG.md": _gone, ...rest } = world.world.files[world.sha] as Record<string, string>;
    world.world.files[world.sha] = rest;

    const result = await release(world, argsFor(world));

    // The commit exists (package.json was read at it), so only the file is missing.
    expectRefused(result, world, "CHANGELOG.md was not found at that sha, so it has no entry for 0.12.0");
    expect(has(result.err.join("\n"), "not a commit")).toBe(false);
  });
});

describe("bot release and a version that is already tagged higher", () => {
  const tagAt = (world: World, name: string) => {
    world.world.tags[name] = { type: "commit", sha: newSha() };
  };

  it("refuses to tag an older version over a newer one, naming the higher tag and saying nothing was changed", async () => {
    const world = createWorld("0.12.0");
    tagAt(world, "v0.13.0");

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "the tag v0.13.0 already exists and is a higher version than 0.12.0");
    expect(has(result.err.join("\n"), "Nothing was changed")).toBe(true);
  });

  it("refuses for a sha that is already merged too, which is where an old release would otherwise slip through", async () => {
    const world = createWorld("0.12.0");
    mergeAlready(world);
    world.world.develop = newSha();
    tagAt(world, "v0.12.1");

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "the tag v0.12.1 already exists and is a higher version than 0.12.0");
  });

  it("compares as numbers, not text: 0.10.0 is above 0.9.1", async () => {
    // As text v0.10.0 sorts before v0.9.1, so a list read to its end by text would stop at v0.9.1.
    const refused = createWorld("0.9.2");
    tagAt(refused, "v0.10.0");
    tagAt(refused, "v0.9.1");
    tagAt(refused, "v0.9.0");
    expectRefused(await release(refused, argsFor(refused)), refused, "the tag v0.10.0");

    const allowed = createWorld("0.10.1");
    tagAt(allowed, "v0.10.0");
    tagAt(allowed, "v0.9.1");
    expect((await release(allowed, argsFor(allowed))).code).toBe(0);
  });

  it("names the highest of several higher tags", async () => {
    const world = createWorld("0.12.0");
    for (const name of ["v0.12.1", "v1.0.0", "v0.99.0", "v0.100.0"]) tagAt(world, name);

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "the tag v1.0.0 already exists");
  });

  it("is not stopped by lower tags, or by a tag whose name only starts with its own version", async () => {
    const world = createWorld("0.12.0");
    for (const name of ["v0.11.0", "v0.1.0", "v0.9.9", "v0.12.0-never"]) tagAt(world, name);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
  });

  it.each(["v0.13.0-rc.1", "v2.0.0-beta", "v1", "v1.0", "v01.2.3", "v0.13.0.1", "vnext", "v", "v0.13.0+build", "v1.2.3 "])(
    "ignores a tag that is not exactly v and three numbers: %j",
    async (name) => {
      const world = createWorld("0.12.0");
      tagAt(world, name);

      const result = await release(world, argsFor(world));

      expect(result.code).toBe(0);
    },
  );

  it("reads every page of the list when GitHub pages it, so a higher tag on a later page is found", async () => {
    const world = createWorld("0.12.0");
    world.world.tagPageSize = 2;
    for (const name of ["v0.1.0", "v0.2.0", "v0.3.0", "v0.4.0", "v0.5.0", "v0.6.0", "v0.7.0", "v0.8.0", "v0.9.0", "v0.99.0"]) tagAt(world, name);

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "the tag v0.99.0 already exists");
    expect(world.world.requests.filter((request) => request.path === "/git/matching-refs/tags/v").length).toBeGreaterThan(2);
  });

  it("ends when GitHub ignores the page and sends the whole list every time", async () => {
    const world = createWorld("0.12.0");
    world.world.tagsIgnorePage = true;
    tagAt(world, "v0.11.0");

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(world.world.requests.filter((request) => request.path === "/git/matching-refs/tags/v")).toHaveLength(2);
  });

  it("exits 2, changing nothing, when the list never ends, because a bound passed and it cannot be sure", async () => {
    const world = createWorld("0.12.0");
    world.world.endlessTags = true;

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(2);
    expect(world.writes()).toEqual([]);
    expect(has(result.err.join("\n"), "more tags than this tool will read")).toBe(true);
  });

  it("reads the list before it writes anything, and stops with the step named when it cannot", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.path === "/git/matching-refs/tags/v" ? new Response("{}", { status: 500 }) : undefined);

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "listing the tags failed: HTTP 500");
  });

  it("asks for the tags that start with v, as a list", async () => {
    const world = createWorld();

    await release(world, argsFor(world));

    const asked = world.world.requests.find((request) => request.path === "/git/matching-refs/tags/v");
    expect(asked?.method).toBe("GET");
    expect(asked?.query.get("per_page")).toBe("100");
    expect(asked?.query.get("page")).toBe("1");
  });
});

describe("bot release and a changelog that says another release must be live first", () => {
  const withHold = (version: string, heading = "### Release order") =>
    `# Changelog\n\n## Unreleased\n\n## ${version} - 2026-12-22\n\n### Added\n\n- a thing\n\n${heading}\n\nFirst deploy the API.\n\n## 0.11.0 - 2026-12-20\n`;

  function worldWithHold(heading?: string) {
    const world = createWorld("0.12.0");
    world.world.files[world.sha] = { ...world.world.files[world.sha], "CHANGELOG.md": withHold("0.12.0", heading) };
    return world;
  }

  it("refuses without the option, naming the heading, and writes nothing", async () => {
    const world = worldWithHold();

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "Release order");
    expect(has(result.err.join("\n"), "--release-order-done")).toBe(true);
  });

  it.each(["### Release order", "#### Release order", "### RELEASE ORDER", "### release order", "### Release order: API first"])(
    "refuses a heading written as %s",
    async (heading) => {
      const world = worldWithHold(heading);

      const result = await release(world, argsFor(world));

      expectRefused(result, world, "must be live first");
    },
  );

  it("goes ahead with the option given after the arguments, before them, or between them", async () => {
    for (const make of [
      (w: World) => [w.version, w.sha, "--release-order-done"],
      (w: World) => ["--release-order-done", w.version, w.sha],
      (w: World) => [w.version, "--release-order-done", w.sha],
    ]) {
      const world = worldWithHold();

      const result = await release(world, make(world));

      expect(result.code).toBe(0);
      expect(world.writes()).toEqual(["POST /pulls", `PUT /pulls/${world.world.nextPull - 1}/merge`, "POST /git/refs"]);
    }
  });

  it("refuses the option when the version's section has no such heading, because it would mean nothing", async () => {
    const world = createWorld();

    const result = await release(world, argsFor(world, ["--release-order-done"]));

    expectRefused(result, world, "means nothing");
  });

  it("does not take the unreleased section's heading for the version's", async () => {
    const world = createWorld();
    world.world.files[world.sha] = {
      ...world.world.files[world.sha],
      "CHANGELOG.md": "## Unreleased\n\n### Release order\n\nfirst.\n\n## 0.12.0 - 2026-12-22\n\n### Added\n",
    };

    const plain = await release(world, argsFor(world));
    expect(plain.code).toBe(0);

    const other = createWorld();
    other.world.files[other.sha] = world.world.files[world.sha] as Record<string, string>;
    other.world.files[other.sha] = { ...other.world.files[other.sha], "package.json": JSON.stringify({ version: "0.12.0" }) };
    const flagged = await release(other, argsFor(other, ["--release-order-done"]));
    expectRefused(flagged, other, "means nothing");
  });

  it("does not take a heading inside a code block for one", async () => {
    const world = worldWithHold("```\n### Release order\n```");

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The sequence of writes.
// ---------------------------------------------------------------------------

describe("bot release, when everything is in order", () => {
  it("reads everything first, then opens the pull request, merges it and tags the merge commit, in that order", async () => {
    const world = createWorld();

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    const number = world.world.nextPull - 1;
    expect(world.writes()).toEqual(["POST /pulls", `PUT /pulls/${number}/merge`, "POST /git/refs"]);
    const log = world.world.requests.map((request) => `${request.method} ${request.path}`);
    const firstWrite = log.findIndex((line) => !line.startsWith("GET "));
    for (const guardRead of ["GET /contents/package.json", "GET /contents/CHANGELOG.md", "GET /pulls", "GET /git/ref/tags/v0.12.0", "GET /git/ref/heads/develop"]) {
      const at = log.indexOf(guardRead);
      expect(at, guardRead).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(firstWrite);
    }
  });

  it("opens the pull request with the title and body the workflow uses", async () => {
    const world = createWorld();

    await release(world, argsFor(world));

    expect(world.writeRequests()[0]?.body).toEqual({
      title: "release: promote develop to main",
      head: "develop",
      base: "main",
      body: "Automated promotion. Merged by the release app so the public trail is not a personal account.",
    });
  });

  it("merges with a merge commit and the sha, so GitHub refuses if develop moved", async () => {
    const world = createWorld();

    await release(world, argsFor(world));

    expect(world.writeRequests()[1]?.body).toEqual({ merge_method: "merge", sha: world.sha });
  });

  it("tags v<version> on the merge commit, as a lightweight tag", async () => {
    const world = createWorld();

    await release(world, argsFor(world));

    expect(world.writeRequests()[2]?.body).toEqual({ ref: "refs/tags/v0.12.0", sha: world.world.main });
    expect(world.world.tags["v0.12.0"]).toEqual({ type: "commit", sha: world.world.main });
  });

  it("prints the version, the tag, the merge commit in full and the next step", async () => {
    const world = createWorld();

    const result = await release(world, argsFor(world));

    expect(has(result.printed, "0.12.0")).toBe(true);
    expect(has(result.printed, "v0.12.0")).toBe(true);
    expect(has(result.printed, world.world.main)).toBe(true);
    expect(has(result.printed, "check staging")).toBe(true);
    expect(has(result.printed, `npm run bot -- production 0.12.0 ${world.world.main}`)).toBe(true);
    // It names the command, and says that until deploy.yml deploys on its tag the
    // command starts nothing, so production is deployed the way it was before.
    expect(result.out.find((line) => line.includes("next:"))).toBe(
      `  next:          check staging, then run \`npm run bot -- production 0.12.0 ${world.world.main}\` (until deploy.yml deploys on a production/v* tag, that command starts nothing: deploy production the way you did before instead)`,
    );
  });

  it("asks for the permissions it needs and no more", async () => {
    const world = createWorld();

    const result = await release(world, argsFor(world));

    expect(result.mint.mock.calls[0]?.[0]).toEqual({
      permissions: { contents: "write", pull_requests: "write", workflows: "write", actions: "read" },
    });
    expect(RELEASE_PERMISSIONS).toEqual({ contents: "write", pull_requests: "write", workflows: "write", actions: "read" });
  });

  it("sends the token as a bearer credential on every request, follows no redirect and puts it nowhere else", async () => {
    const world = createWorld();

    const result = await release(world, argsFor(world));

    for (const request of world.world.requests) {
      expect(request.headers.authorization === `Bearer ${result.token}`).toBe(true);
      expect(request.redirect).toBe("manual");
      expect(leaks(`${request.url}${JSON.stringify(request.body)}`, [result.token])).toBe(false);
    }
    expect(leaks(result.printed, [result.token])).toBe(false);
  });
});

describe("bot release and the pull request", () => {
  it("reuses the open one instead of opening another", async () => {
    const world = createWorld();
    world.world.pulls.push(openPull(7, world.sha));

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(world.writes()).toEqual(["PUT /pulls/7/merge", "POST /git/refs"]);
  });

  it("uses the newest open one when there are several", async () => {
    const world = createWorld();
    world.world.pulls.push(openPull(9, world.sha), openPull(5, world.sha));

    await release(world, argsFor(world));

    expect(world.writes()[0]).toBe("PUT /pulls/9/merge");
  });

  it("waits, within the same bound, for an open pull request whose head is not yet the sha", async () => {
    const world = createWorld();
    const lagging = openPull(7, newSha());
    world.world.pulls.push(lagging);
    world.world.runs = () => passing(world.sha);
    const original = world.world.intercept;
    world.world.intercept = (request) => {
      if (world.world.elapsed >= 30_000) lagging.head.sha = world.sha;
      return original?.(request);
    };

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(result.sleeps).toEqual([15_000, 15_000]);
    expect(world.writes()).toEqual(["PUT /pulls/7/merge", "POST /git/refs"]);
  });

  it("exits 2, naming the head, when the pull request's head never becomes the sha, and merges nothing", async () => {
    const world = createWorld();
    world.world.pulls.push(openPull(7, newSha()));

    const result = await release(world, argsFor(world), { boundMs: 60_000 });

    expect(result.code).toBe(2);
    expect(has(result.err.join("\n"), "the pull request's head")).toBe(true);
    expect(world.writes()).toEqual([]);
  });

  it("refuses when the pull request is closed by somebody else while it waits", async () => {
    const world = createWorld();
    const pull = openPull(7, world.sha);
    world.world.pulls.push(pull);
    world.world.runs = (elapsed) => (elapsed < 15_000 ? [] : passing(world.sha));
    world.world.intercept = () => {
      if (world.world.elapsed >= 15_000) pull.state = "closed";
      return undefined;
    };

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), "no longer open")).toBe(true);
    expect(world.writes()).toEqual([]);
  });

  it("says so, and does not say nothing was merged, when somebody else merges the pull request while it waits", async () => {
    const world = createWorld();
    const pull = openPull(7, world.sha);
    world.world.pulls.push(pull);
    world.world.runs = (elapsed) => (elapsed < 15_000 ? [] : passing(world.sha));
    world.world.intercept = () => {
      if (world.world.elapsed >= 15_000) {
        pull.state = "closed";
        pull.merged_at = "2026-12-22T11:00:00Z";
      }
      return undefined;
    };

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    const said = result.err.join("\n");
    expect(has(said, "was merged while this waited")).toBe(true);
    expect(has(said, "Nothing was merged")).toBe(false);
    expect(world.writes()).toEqual([]);
    expect(world.world.tags).toEqual({});
  });

  it("refuses, merging nothing, when the pull request is moved off main while it waits", async () => {
    const world = createWorld();
    const pull = openPull(7, world.sha);
    world.world.pulls.push(pull);
    world.world.runs = (elapsed) => (elapsed < 15_000 ? [] : passing(world.sha));
    world.world.intercept = () => {
      if (world.world.elapsed >= 15_000) pull.base.ref = "other";
      return undefined;
    };

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), "no longer goes from develop to main")).toBe(true);
    expect(world.writes()).toEqual([]);
  });

  it("neither reuses nor carries on from a pull request that is not from develop to main", async () => {
    const world = createWorld();
    world.world.pulls.push({ ...openPull(7, world.sha), base: { ref: "other" } });
    world.world.pulls.push({ ...openPull(6, world.sha), state: "closed", merged_at: "2026-12-22T09:00:00Z", merge_commit_sha: newSha(), base: { ref: "other" } });

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(world.writes()).toEqual(["POST /pulls", `PUT /pulls/${world.world.nextPull - 1}/merge`, "POST /git/refs"]);
  });
});

// ---------------------------------------------------------------------------
// The checks.
// ---------------------------------------------------------------------------

describe("bot release waits for verify, verify-authorship and verify-publishable", () => {
  it("names those three workflows, by file", () => {
    expect(REQUIRED_WORKFLOWS.map((workflow) => workflow.name)).toEqual(["verify", "verify-authorship", "verify-publishable"]);
    expect(REQUIRED_WORKFLOWS.map((workflow) => workflow.path)).toEqual(Object.values(WORKFLOW_PATHS));
    expect(CHECK_BOUND_MS).toBe(600_000);
  });

  it("polls until all three have succeeded, then merges", async () => {
    const world = createWorld();
    world.world.runs = (elapsed) => [
      run("verify", world.sha, elapsed < 30_000 ? { status: "in_progress", conclusion: null } : {}),
      run("verify-authorship", world.sha, elapsed < 15_000 ? { status: "queued", conclusion: null } : {}),
      run("verify-publishable", world.sha),
    ];

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(result.sleeps).toEqual([15_000, 15_000]);
    expect(world.writes().at(-1)).toBe("POST /git/refs");
  });

  it("asks for the pull request runs of that sha", async () => {
    const world = createWorld();

    await release(world, argsFor(world));

    const asked = world.world.requests.find((request) => request.path === "/actions/runs");
    expect(asked?.query.get("event")).toBe("pull_request");
    expect(asked?.query.get("head_sha")).toBe(world.sha);
  });

  it.each(["failure", "cancelled", "timed_out", "skipped", "neutral", "action_required", "startup_failure"])(
    "stops on a run that concluded %s, naming the workflow, with nothing merged and no tag",
    async (conclusion) => {
      const world = createWorld();
      world.world.runs = () => [run("verify", world.sha), run("verify-authorship", world.sha, { conclusion }), run("verify-publishable", world.sha)];

      const result = await release(world, argsFor(world));

      expect(result.code).toBe(1);
      expect(has(result.err.join("\n"), "verify-authorship")).toBe(true);
      expect(has(result.err.join("\n"), conclusion)).toBe(true);
      expect(world.writes()).toEqual(["POST /pulls"]);
      expect(world.world.tags).toEqual({});
    },
  );

  it("writes nothing at all when the failed check is on a pull request that is already open", async () => {
    const world = createWorld();
    world.world.pulls.push(openPull(7, world.sha));
    world.world.runs = () => [run("verify", world.sha, { conclusion: "failure" }), run("verify-authorship", world.sha), run("verify-publishable", world.sha)];

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(world.writes()).toEqual([]);
  });

  it("exits 2 when the bound passes, naming what was still missing or running, and merges and tags nothing", async () => {
    const world = createWorld();
    world.world.runs = () => [run("verify", world.sha, { status: "in_progress", conclusion: null }), run("verify-authorship", world.sha)];

    const result = await release(world, argsFor(world), { boundMs: 60_000 });

    expect(result.code).toBe(2);
    const said = result.err.join("\n");
    expect(has(said, "could not check")).toBe(true);
    expect(has(said, "verify (in_progress)")).toBe(true);
    expect(has(said, "verify-publishable (no run yet)")).toBe(true);
    expect(has(said, "verify-authorship")).toBe(false);
    expect(world.writes()).toEqual(["POST /pulls"]);
    expect(world.world.tags).toEqual({});
  });

  it("holds to the bound: it sleeps no longer than what is left and ends within one look of it", async () => {
    const world = createWorld();
    world.world.runs = () => [];

    const result = await release(world, argsFor(world), { boundMs: 40_000, intervalMs: 15_000 });

    expect(result.code).toBe(2);
    expect(result.sleeps).toEqual([15_000, 15_000, 10_000]);
    expect(world.world.elapsed).toBe(40_000);
  });

  it("lets the newest run of a workflow decide: a later success covers an earlier failure", async () => {
    const world = createWorld();
    world.world.runs = () => [
      run("verify", world.sha, { conclusion: "failure", run_number: 3 }),
      run("verify", world.sha, { run_number: 4 }),
      run("verify-authorship", world.sha),
      run("verify-publishable", world.sha),
    ];

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
  });

  it("lets the newest run decide: a later failure beats an earlier success", async () => {
    const world = createWorld();
    world.world.runs = () => [
      run("verify", world.sha, { run_number: 3 }),
      run("verify", world.sha, { conclusion: "failure", run_number: 4 }),
      run("verify-authorship", world.sha),
      run("verify-publishable", world.sha),
    ];

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
  });

  // One entry per run, as GitHub lists them: a re-run keeps its run number and created_at, and
  // only run_started_at moves to when it was tried again.
  const earlier = { run_number: 3, created_at: "2026-12-22T10:00:00Z", run_started_at: "2026-12-22T10:00:07Z" };
  const later = { run_number: 4, created_at: "2026-12-22T11:00:00Z", run_started_at: "2026-12-22T11:00:06Z" };
  const rerunLater = { ...earlier, run_started_at: "2026-12-22T12:30:41Z" };

  it("stops when an older run was re-run to a failure after a newer run succeeded, which a higher run number would hide", async () => {
    const world = createWorld();
    world.world.runs = () => [
      run("verify", world.sha, { ...rerunLater, conclusion: "failure" }),
      run("verify", world.sha, later),
      run("verify-authorship", world.sha),
      run("verify-publishable", world.sha),
    ];

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), "verify run for that sha did not succeed (failure)")).toBe(true);
    expect(world.writes()).toEqual(["POST /pulls"]);
  });

  it("goes ahead when an older run was re-run to a success after a newer run failed", async () => {
    const world = createWorld();
    world.world.runs = () => [
      run("verify", world.sha, rerunLater),
      run("verify", world.sha, { ...later, conclusion: "failure" }),
      run("verify-authorship", world.sha),
      run("verify-publishable", world.sha),
    ];

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(world.writes().at(-1)).toBe("POST /git/refs");
  });

  it("waits when an older run was re-run and is still going, after a newer run succeeded", async () => {
    const world = createWorld();
    world.world.runs = () => [
      run("verify", world.sha, { ...rerunLater, status: "in_progress", conclusion: null }),
      run("verify", world.sha, later),
      run("verify-authorship", world.sha),
      run("verify-publishable", world.sha),
    ];

    const result = await release(world, argsFor(world), { boundMs: 30_000 });

    expect(result.code).toBe(2);
    expect(has(result.err.join("\n"), "verify (in_progress)")).toBe(true);
  });

  it("falls back to created_at for a run that lists no run_started_at, and treats an unreadable time as the oldest", async () => {
    const byCreated = createWorld();
    byCreated.world.runs = () => [
      run("verify", byCreated.sha, { run_number: 3, created_at: "2026-12-22T11:00:00Z", run_started_at: undefined, conclusion: "failure" }),
      run("verify", byCreated.sha, { run_number: 4, created_at: "2026-12-22T10:00:00Z", run_started_at: undefined }),
      run("verify-authorship", byCreated.sha),
      run("verify-publishable", byCreated.sha),
    ];
    expect((await release(byCreated, argsFor(byCreated))).code).toBe(1);

    const unreadable = createWorld();
    unreadable.world.runs = () => [
      run("verify", unreadable.sha, { run_number: 9, created_at: "no", run_started_at: "no", conclusion: "failure" }),
      run("verify", unreadable.sha, { run_number: 3 }),
      run("verify-authorship", unreadable.sha),
      run("verify-publishable", unreadable.sha),
    ];
    expect((await release(unreadable, argsFor(unreadable))).code).toBe(0);
  });

  it("waits for a newer run that is still going, whatever the older one said", async () => {
    const world = createWorld();
    world.world.runs = (elapsed) => [
      run("verify", world.sha, { run_number: 3 }),
      run("verify", world.sha, elapsed < 30_000 ? { status: "in_progress", conclusion: null, run_number: 4 } : { run_number: 4 }),
      run("verify-authorship", world.sha),
      run("verify-publishable", world.sha),
    ];

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(result.sleeps.length).toBe(2);
  });

  it.each([
    ["another workflow file", { path: ".github/workflows/other.yml" }],
    ["another event", { event: "push" }],
    ["another commit", { head_sha: newSha() }],
    ["another branch", { head_branch: "feature" }],
    ["a fork of the repository", { head_repository: { full_name: "someone/mcp-server" } }],
  ])("does not count a run of %s", async (_name, overrides) => {
    const world = createWorld();
    world.world.runsUnfiltered = true;
    world.world.runs = () => [
      run("verify", world.sha, overrides as Partial<Run>),
      run("verify-authorship", world.sha),
      run("verify-publishable", world.sha),
    ];

    const result = await release(world, argsFor(world), { boundMs: 30_000 });

    // GitHub is asked for the runs of the sha and the event, but here it answers with
    // every run, so it is the verb's own filter that must leave this one out.
    expect(result.code).toBe(2);
    expect(world.world.tags).toEqual({});
    expect(world.writes().some((write) => write.includes("/merge"))).toBe(false);
  });

  it("does not let a failed run of another commit fail this one", async () => {
    const world = createWorld();
    world.world.runsUnfiltered = true;
    world.world.runs = () => [...passing(world.sha), run("verify", newSha(), { conclusion: "failure", run_number: 99 })];

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
  });

  it("treats a network error while polling as not yet, and a HTTP error as the end", async () => {
    const world = createWorld();
    let polls = 0;
    world.world.intercept = (request) => {
      if (request.path === "/actions/runs" && polls++ < 2) return new TypeError("fetch failed");
      return undefined;
    };

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(result.sleeps).toEqual([15_000, 15_000]);

    const failing = createWorld();
    failing.world.intercept = (request) => (request.path === "/actions/runs" ? new Response("{}", { status: 500 }) : undefined);
    const stopped = await release(failing, argsFor(failing));
    expect(stopped.code).toBe(1);
    expect(has(stopped.err.join("\n"), "reading the workflow runs failed: HTTP 500")).toBe(true);
    expect(failing.writes()).toEqual(["POST /pulls"]);
  });
});

// ---------------------------------------------------------------------------
// The merge and the tag.
// ---------------------------------------------------------------------------

describe("bot release and the merge", () => {
  it("is refused by GitHub when develop moved, and then nothing is tagged", async () => {
    const world = createWorld();
    world.world.pulls.push(openPull(7, world.sha));
    // Develop moves between the checks and the merge: the pull request's head is no longer the sha.
    world.world.intercept = (request) => {
      if (request.method === "PUT") world.world.pulls[0]!.head.sha = newSha();
      return undefined;
    };

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), "develop moved")).toBe(true);
    expect(world.writes()).toEqual(["PUT /pulls/7/merge"]);
    expect(world.world.tags).toEqual({});
  });

  it("stops, with nothing tagged, when GitHub says the pull request cannot be merged", async () => {
    const world = createWorld();
    world.world.pulls.push(openPull(7, world.sha));
    world.world.intercept = (request) => (request.method === "PUT" ? new Response("{}", { status: 405 }) : undefined);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), "cannot be merged")).toBe(true);
    expect(world.writes()).toEqual(["PUT /pulls/7/merge"]);
  });

  it.each([400, 401, 403, 404, 422])("stops on a %i, naming it, as a refusal", async (status) => {
    const world = createWorld();
    world.world.pulls.push(openPull(7, world.sha));
    world.world.intercept = (request) => (request.method === "PUT" ? new Response("{}", { status }) : undefined);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), `merging the pull request failed: HTTP ${status}`)).toBe(true);
    expect(has(result.err.join("\n"), "not known whether it merged")).toBe(false);
    expect(world.world.tags).toEqual({});
  });

  it.each([500, 502, 503, 504])(
    "exits 2 on a server error (%i), because the merge may have happened, saying so and that running it again carries on",
    async (status) => {
      const world = createWorld();
      world.world.pulls.push(openPull(7, world.sha));
      world.world.intercept = (request) => (request.method === "PUT" ? new Response("{}", { status }) : undefined);

      const result = await release(world, argsFor(world));

      expect(result.code).toBe(2);
      const said = result.err.join("\n");
      expect(has(said, `merging the pull request failed: HTTP ${status}`)).toBe(true);
      expect(has(said, "not known whether it merged")).toBe(true);
      expect(has(said, "Run the same command again")).toBe(true);
      expect(world.world.tags).toEqual({});
    },
  );

  it("carries on from a merge whose answer was a server error, when run again: it only tags", async () => {
    const world = createWorld();
    world.world.pulls.push(openPull(7, world.sha));
    world.world.mergeAnswerStatus = 502;
    const first = await release(world, argsFor(world));
    expect(first.code).toBe(2);
    expect(world.world.pulls[0]?.merged_at).not.toBeNull();
    expect(world.world.tags).toEqual({});

    world.world.mergeAnswerStatus = undefined;
    const second = await release(world, argsFor(world));

    expect(second.code).toBe(0);
    expect(world.writes()).toEqual(["PUT /pulls/7/merge", "POST /git/refs"]);
    expect(world.world.tags["v0.12.0"]?.sha).toBe(world.world.main);
  });

  it("exits 2 when the merge call gets no answer, saying the outcome is unknown and that running it again carries on", async () => {
    const world = createWorld();
    world.world.pulls.push(openPull(7, world.sha));
    world.world.intercept = (request) => (request.method === "PUT" ? new TypeError("fetch failed") : undefined);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(2);
    expect(has(result.err.join("\n"), "not known whether it merged")).toBe(true);
    expect(has(result.err.join("\n"), "Run the same command again")).toBe(true);
    expect(world.world.tags).toEqual({});
  });

  it("refuses to tag when GitHub does not say the pull request merged", async () => {
    const world = createWorld();
    world.world.mergeMerged = false;

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(world.world.tags).toEqual({});
    expect(has(result.err.join("\n"), "did not say the pull request was merged")).toBe(true);
  });

  it("exits 2 when the merge's answer is cut off on the way, since whether it merged is unknown", async () => {
    const world = createWorld();
    world.world.pulls.push(openPull(7, world.sha));
    const cutOff = {
      status: 200,
      json: async () => {
        throw new TypeError("terminated");
      },
    } as unknown as Response;
    world.world.intercept = (request) => (request.method === "PUT" ? cutOff : undefined);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(2);
    expect(has(result.err.join("\n"), "not known whether it merged")).toBe(true);
    expect(world.world.tags).toEqual({});
  });

  it("exits 2 when the merge is answered with a 200 whose body cannot be read, since a 200 says it merged", async () => {
    const world = createWorld();
    world.world.pulls.push(openPull(7, world.sha));
    world.world.intercept = (request) => (request.method === "PUT" ? new Response("not json", { status: 200 }) : undefined);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(2);
    const said = result.err.join("\n");
    expect(has(said, "GitHub answered that it merged the pull request (HTTP 200)")).toBe(true);
    expect(has(said, "Run the same command again")).toBe(true);
    expect(world.writes()).toEqual(["PUT /pulls/7/merge"]);
    expect(world.world.tags).toEqual({});
  });

  it("makes no tag when the merge commit's tree is not the tree of the sha, and says the merge happened", async () => {
    const world = createWorld();
    world.world.mergeTree = newSha();

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(world.writes()).toEqual(["POST /pulls", `PUT /pulls/${world.world.nextPull - 1}/merge`]);
    expect(world.world.tags).toEqual({});
    const said = result.err.join("\n");
    expect(has(said, "is merged as")).toBe(true);
    expect(has(said, "differs")).toBe(true);
    expect(has(said, "nothing was tagged")).toBe(true);
  });

  it("makes no tag when the merge commit does not have the sha as a parent", async () => {
    const world = createWorld();
    world.world.mergeParents = [world.world.main, newSha()];

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(world.world.tags).toEqual({});
    expect(has(result.err.join("\n"), "does not have the sha as a parent")).toBe(true);
  });

  it("says the merge is done when the tag cannot be made, so that running it again carries on", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.path === "/git/refs" ? new Response("{}", { status: 422 }) : undefined);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), "creating the tag failed: HTTP 422")).toBe(true);
    expect(has(result.err.join("\n"), "The merge is done as")).toBe(true);
  });

  it("is stopped if GitHub made the tag at some other commit", async () => {
    const world = createWorld();
    world.world.intercept = (request) =>
      request.path === "/git/refs" ? new Response(JSON.stringify({ object: { sha: newSha(), type: "commit" } }), { status: 201 }) : undefined;

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), "different commit")).toBe(true);
  });

  it.each([
    ["no answer", () => new TypeError("fetch failed")],
    ["a server error", () => new Response("{}", { status: 502 })],
  ])("exits 2 when the tag call gets %s, since the tag may have been made, saying the merge is done", async (_name, answer) => {
    const world = createWorld();
    world.world.intercept = (request) => (request.path === "/git/refs" ? answer() : undefined);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(2);
    const said = result.err.join("\n");
    expect(has(said, "not known whether v0.12.0 was made")).toBe(true);
    expect(has(said, "The merge is done as")).toBe(true);
    expect(has(said, "Run the same command again")).toBe(true);
  });

  it("exits 2 when the tag call is answered with a 201 whose body cannot be read, since a 201 says it was made", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.path === "/git/refs" ? new Response("not json", { status: 201 }) : undefined);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(2);
    const said = result.err.join("\n");
    expect(has(said, "GitHub answered that it made v0.12.0 (HTTP 201)")).toBe(true);
    expect(has(said, "The merge is done as")).toBe(true);
  });

  it("exits 1, and makes no tag, when a read that checks the merge gets no answer, since the tag call was not made", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.path.startsWith("/git/commits/") ? new TypeError("fetch failed") : undefined);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(world.writes().includes("POST /git/refs")).toBe(false);
    expect(world.world.tags).toEqual({});
    expect(has(result.err.join("\n"), "The merge is done as")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Carrying on.
// ---------------------------------------------------------------------------

describe("bot release run again after a part-way failure", () => {
  it("carries on from a merge that is done: it opens and merges nothing and only tags", async () => {
    const world = createWorld();
    const mergeSha = mergeAlready(world);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(world.writes()).toEqual(["POST /git/refs"]);
    expect(world.writeRequests()[0]?.body).toEqual({ ref: "refs/tags/v0.12.0", sha: mergeSha });
    expect(has(result.printed, mergeSha)).toBe(true);
  });

  it("carries on although develop has moved on since the merge, which is fixed", async () => {
    const world = createWorld();
    mergeAlready(world);
    world.world.develop = newSha();

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(world.writes()).toEqual(["POST /git/refs"]);
  });

  it("still needs the three runs for the sha to have succeeded, and tags nothing if one did not", async () => {
    const world = createWorld();
    mergeAlready(world);
    world.world.runs = () => [run("verify", world.sha, { conclusion: "failure" }), run("verify-authorship", world.sha), run("verify-publishable", world.sha)];

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(world.writes()).toEqual([]);
    expect(has(result.err.join("\n"), "Nothing was tagged")).toBe(true);
  });

  it("still compares the trees, and tags nothing if they differ", async () => {
    const world = createWorld();
    const mergeSha = mergeAlready(world);
    world.world.commits[mergeSha] = { tree: newSha(), parents: [world.world.main, world.sha] };

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(world.writes()).toEqual([]);
  });

  it("still holds the release order and the changelog guards", async () => {
    const world = createWorld();
    mergeAlready(world);
    world.world.files[world.sha] = { ...world.world.files[world.sha], "CHANGELOG.md": "## Unreleased\n" };

    const result = await release(world, argsFor(world));

    expectRefused(result, world, "has no heading");

    const held = createWorld();
    mergeAlready(held);
    held.world.files[held.sha] = { ...held.world.files[held.sha], "CHANGELOG.md": "## 0.12.0 - 2026-12-22\n\n### Release order\n\nthe API first\n" };
    expectRefused(await release(held, argsFor(held)), held, "must be live first");

    const needless = createWorld();
    mergeAlready(needless);
    expectRefused(await release(needless, argsFor(needless, ["--release-order-done"])), needless, "so it means nothing");
  });

  it("carries on from a pull request left open by a failed check, once the check passes", async () => {
    const world = createWorld();
    world.world.runs = () => [run("verify", world.sha, { conclusion: "failure" }), run("verify-authorship", world.sha), run("verify-publishable", world.sha)];
    const first = await release(world, argsFor(world));
    expect(first.code).toBe(1);
    expect(world.writes()).toEqual(["POST /pulls"]);

    world.world.runs = () => passing(world.sha);
    const second = await release(world, argsFor(world));

    expect(second.code).toBe(0);
    const number = world.world.nextPull - 1;
    expect(world.writes()).toEqual(["POST /pulls", `PUT /pulls/${number}/merge`, "POST /git/refs"]);
  });

  it("carries on from a tag that could not be made, once it can", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.path === "/git/refs" ? new Response("{}", { status: 500 }) : undefined);
    const first = await release(world, argsFor(world));
    expect(first.code).toBe(2);
    expect(has(first.err.join("\n"), "not known whether v0.12.0 was made")).toBe(true);
    const afterFirst = world.writes();
    expect(afterFirst.at(-1)).toBe("POST /git/refs");

    world.world.intercept = undefined;
    const second = await release(world, argsFor(world));

    expect(second.code).toBe(0);
    expect(world.writes().slice(afterFirst.length)).toEqual(["POST /git/refs"]);
    expect(world.world.tags["v0.12.0"]?.sha).toBe(world.world.main);
  });

  it("refuses once the whole release is done, saying it is already tagged", async () => {
    const world = createWorld();
    const first = await release(world, argsFor(world));
    expect(first.code).toBe(0);
    const writes = world.writes().length;

    const second = await release(world, argsFor(world));

    expect(second.code).toBe(1);
    expect(has(second.err.join("\n"), "already tagged there")).toBe(true);
    expect(world.writes()).toHaveLength(writes);
  });
});

// ---------------------------------------------------------------------------
// The token and what is printed.
// ---------------------------------------------------------------------------

describe("bot release and its token", () => {
  it.each([
    ["an empty token", ""],
    ["a token of spaces", "   "],
    ["no token", undefined],
    ["a token with a line break", "abc\ndef"],
  ])("refuses to start with %s, before anything reaches GitHub", async (_name, token) => {
    const world = createWorld();
    const mint = vi.fn(async () => ({ token }));
    const err: string[] = [];

    const code = await runRelease({ args: argsFor(world), mint, fetch: world.fetch, out: () => undefined, fail: (line: string) => err.push(line) });

    expect(code).toBe(1);
    expect(world.world.requests).toEqual([]);
    expect(has(err.join("\n"), "usable token")).toBe(true);
  });

  it("passes on what the mint says when it refuses, and nothing else when it fails otherwise", async () => {
    const world = createWorld();
    const err: string[] = [];

    const refused = await runRelease({
      args: argsFor(world),
      mint: async () => {
        throw new BotTokenError("the release App key file .cogdepot/release-app-key.dpapi was not found in your home folder");
      },
      fetch: world.fetch,
      out: () => undefined,
      fail: (line: string) => err.push(line),
    });
    expect(refused).toBe(1);
    expect(has(err.join("\n"), "release-app-key.dpapi was not found")).toBe(true);

    const marker = newMarker();
    const other: string[] = [];
    const failed = await runRelease({
      args: argsFor(world),
      mint: async () => {
        throw new Error(marker);
      },
      fetch: world.fetch,
      out: () => undefined,
      fail: (line: string) => other.push(line),
    });
    expect(failed).toBe(1);
    expect(leaks(other.join("\n"), [marker])).toBe(false);
    expect(world.world.requests).toEqual([]);
  });

  it("says the release stopped when it meets an unexpected error, and never prints that error's text", async () => {
    const world = createWorld();
    const marker = newMarker();
    const err: string[] = [];

    await runRelease({
      args: argsFor(world),
      mint: vi.fn(async () => ({ token: newToken() })),
      fetch: world.fetch,
      out: () => {
        throw new TypeError(marker);
      },
      fail: (line: string) => err.push(line),
    });

    expect(err).toEqual(["bot: the release stopped on an unexpected error."]);
    expect(leaks(err.join("\n"), [marker])).toBe(false);
  });

  it("never prints what GitHub answers with when it refuses", async () => {
    const marker = newMarker();
    for (const path of ["/contents/package.json", "/pulls", "/git/ref/heads/develop"]) {
      const world = createWorld();
      world.world.intercept = (request) =>
        request.path === path ? new Response(JSON.stringify({ message: marker }), { status: 403 }) : undefined;

      const result = await release(world, argsFor(world));

      expect(result.code).toBe(1);
      expect(leaks(result.printed, [marker, result.token])).toBe(false);
      expect(world.writes()).toEqual([]);
    }
  });

  it("stops with the step named when a read gets no answer, and writes nothing", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.path === "/pulls" ? new TypeError("fetch failed") : undefined);

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), "listing the promotion pull requests failed: no answer")).toBe(true);
    expect(world.writes()).toEqual([]);
  });

  it("does not trust a sha or a number that GitHub's answer carries into a path", async () => {
    const world = createWorld();
    world.world.pulls.push({ ...openPull(7, world.sha), number: "7/../../x" as unknown as number });

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(world.writes()).toEqual([]);
    // The address as the verb sent it: the fake's path is parsed, which would already have resolved a "..".
    expect(world.world.requests.every((request) => !request.url.includes(".."))).toBe(true);
  });

  it("does not trust a merged pull request's merge commit that is not a sha", async () => {
    const world = createWorld();
    mergeAlready(world);
    world.world.pulls[0]!.merge_commit_sha = "../../x";

    const result = await release(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(world.writes()).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The dispatcher.
// ---------------------------------------------------------------------------

describe("bot release, through the bot command", () => {
  it("is the release verb, and gets the dependencies the command was given", async () => {
    const world = createWorld();
    const token = newToken();
    const mint = vi.fn(async () => ({ token }));
    const out: string[] = [];

    const code = await main(["release", ...argsFor(world)], {
      mint,
      fetch: world.fetch,
      now: () => world.world.elapsed,
      sleep: async (ms: number) => {
        world.world.elapsed += ms;
      },
      out: (line: string) => out.push(line),
      fail: () => undefined,
    });

    expect(code).toBe(0);
    expect(mint).toHaveBeenCalledTimes(1);
    expect(world.world.tags["v0.12.0"]).toBeDefined();
    expect(world.world.violations).toEqual([]);
  });

  it("refuses a bad command line without a token", async () => {
    const mint = vi.fn();
    const err: string[] = [];

    const code = await main(["release", "0.12.0"], { mint, fetch: vi.fn(), fail: (line: string) => err.push(line) });

    expect(code).toBe(1);
    expect(mint).not.toHaveBeenCalled();
    // The verb's own refusal, which an unknown verb would not give.
    expect(has(err.join("\n"), "release takes a version and a sha")).toBe(true);
  });
});
