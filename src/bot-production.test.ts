import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so these imports are resolved by vitest and never by tsc.
import * as bot from "../scripts/bot.mjs";
// @ts-expect-error - see above.
import * as botProduction from "../scripts/bot-production.mjs";
// @ts-expect-error - see above.
import { BotTokenError } from "../scripts/bot-token.mjs";

/**
 * `bot production <version> <sha>`.
 *
 * The verb starts the production deploy by creating the tag `production/v<version>`,
 * the one step here that cannot be tidied away afterwards, so what matters is what it
 * refuses and that it writes exactly one thing: that tag, at that commit. The tests
 * drive it against a small in-memory GitHub that answers like the live API, records
 * every request and follows a fake clock, and assert for every refusal that nothing
 * was written. No request leaves the process. Every token and sha is generated here.
 */

const { DEPLOY_PATH, PRODUCTION_PERMISSIONS, RUN_BOUND_MS, parseProductionArguments, runProduction } = botProduction as {
  DEPLOY_PATH: string;
  PRODUCTION_PERMISSIONS: Record<string, string>;
  RUN_BOUND_MS: number;
  parseProductionArguments: (
    args: string[],
  ) => { ok: true; version: string; sha: string; releaseOrderDone: boolean } | { ok: false; message: string };
  runProduction: (options: Record<string, unknown>) => Promise<number>;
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

interface DeployRun {
  id: number;
  path: string;
  event: string;
  head_branch: string;
  head_sha: string;
  status: string;
  conclusion: string | null;
  run_number: number;
  run_attempt: number;
  created_at: string;
  run_started_at?: string | undefined;
  html_url: string;
}

function deployRun(branch: string, sha: string, overrides: Partial<DeployRun> = {}): DeployRun {
  return {
    id: 7_000_001,
    path: ".github/workflows/deploy.yml",
    event: "push",
    head_branch: branch,
    head_sha: sha,
    status: "completed",
    conclusion: "success",
    run_number: 1,
    run_attempt: 1,
    created_at: "2026-12-22T10:00:00Z",
    run_started_at: "2026-12-22T10:00:05Z",
    html_url: "https://github.com/cogdepot/mcp-server/actions/runs/7000001",
    ...overrides,
  };
}

interface Request {
  method: string;
  path: string;
  query: URLSearchParams;
  headers: Record<string, string>;
  body: unknown;
  redirect: string | undefined;
  url: string;
}

const CHANGELOG = (version: string, hold = false) =>
  `# Changelog\n\n## Unreleased\n\n## ${version} - 2026-12-22\n\n### Added\n\n- a thing\n\n${hold ? "### Release order\n\nFirst deploy the API.\n\n" : ""}## 0.11.0 - 2026-12-20\n`;

/** A GitHub holding one released version: its tag, its deploy run and its changelog. */
function createWorld(version = "0.12.0") {
  const sha = newSha();
  const releaseTag = `v${version}`;
  const productionTag = `production/v${version}`;
  const world = {
    version,
    sha,
    releaseTag,
    productionTag,
    elapsed: 0,
    requests: [] as Request[],
    files: { [sha]: { "CHANGELOG.md": CHANGELOG(version) } } as Record<string, Record<string, string>>,
    tags: { [releaseTag]: { type: "commit", sha } } as Record<string, { type: string; sha: string }>,
    annotated: {} as Record<string, { type: string; sha: string }>,
    // The runs of deploy.yml at a given time. The release tag's run has succeeded.
    runs: (_elapsed: number): DeployRun[] => [deployRun(releaseTag, sha)],
    // Answer every run whatever branch was asked for, so the verb's own match is what is tested.
    runsUnfiltered: false,
    // When, after the production tag is made, the run it starts appears; never if undefined.
    productionRunAppearsAfterMs: 0 as number | undefined,
    productionRunId: 7_000_002 as unknown,
    productionRunOverrides: {} as Record<string, unknown>,
    taggedAt: undefined as number | undefined,
    // The tag is made, but the answer is lost.
    dropAnswerAfterTagging: false,
    intercept: undefined as undefined | ((request: Request) => Response | Error | undefined),
    violations: [] as string[],
  };

  const respond = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

  const allRuns = () => {
    const runs = world.runs(world.elapsed);
    if (world.taggedAt !== undefined && world.productionRunAppearsAfterMs !== undefined && world.elapsed - world.taggedAt >= world.productionRunAppearsAfterMs) {
      runs.push(
        deployRun(productionTag, sha, {
          id: world.productionRunId as number,
          status: "queued",
          conclusion: null,
          ...(world.productionRunOverrides as Partial<DeployRun>),
        }),
      );
    }
    return runs;
  };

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
    if (method === "GET" && (match = path.match(/^\/git\/ref\/tags\/(.+)$/))) {
      const tag = world.tags[match[1] ?? ""];
      return tag === undefined ? respond(404) : respond(200, { object: { type: tag.type, sha: tag.sha } });
    }
    if (method === "GET" && (match = path.match(/^\/git\/tags\/([0-9a-f]+)$/))) {
      const target = world.annotated[match[1] ?? ""];
      return target === undefined ? respond(404) : respond(200, { object: { type: target.type, sha: target.sha } });
    }
    if (method === "GET" && (match = path.match(/^\/contents\/(.+)$/))) {
      const file = world.files[request.query.get("ref") ?? ""]?.[match[1] ?? ""];
      if (file === undefined) return respond(404);
      return respond(200, { type: "file", encoding: "base64", content: Buffer.from(file).toString("base64"), size: file.length });
    }
    if (method === "GET" && path === "/actions/workflows/deploy.yml/runs") {
      const branch = request.query.get("branch");
      const runs = allRuns().filter((candidate) => world.runsUnfiltered || candidate.head_branch === branch);
      return respond(200, { total_count: runs.length, workflow_runs: runs });
    }
    if (method === "POST" && path === "/git/refs") {
      const body = request.body as { ref: string; sha: string };
      const name = body.ref.replace(/^refs\/tags\//, "");
      if (world.tags[name] !== undefined) return respond(422, { message: "Reference already exists" });
      world.tags[name] = { type: "commit", sha: body.sha };
      world.taggedAt = world.elapsed;
      if (world.dropAnswerAfterTagging) throw new TypeError("fetch failed");
      return respond(201, { ref: body.ref, object: { type: "commit", sha: body.sha } });
    }
    return respond(404, { message: `the fake has no ${method} ${path}` });
  };

  return {
    ...world,
    world,
    fetch: fetchFake,
    writes: () => world.requests.filter((request) => request.method !== "GET").map((request) => `${request.method} ${request.path}`),
    writeRequests: () => world.requests.filter((request) => request.method !== "GET"),
  };
}

type World = ReturnType<typeof createWorld>;

interface Outcome {
  code: number;
  out: string[];
  err: string[];
  printed: string;
  token: string;
  mint: ReturnType<typeof vi.fn>;
  sleeps: number[];
}

async function production(world: World, args: string[], options: { boundMs?: number; intervalMs?: number } = {}): Promise<Outcome> {
  const token = newToken();
  const mint = vi.fn(async () => ({ token }));
  const out: string[] = [];
  const err: string[] = [];
  const sleeps: number[] = [];
  const code = await runProduction({
    args,
    mint,
    fetch: world.fetch,
    now: () => world.world.elapsed,
    sleep: async (milliseconds: number) => {
      sleeps.push(milliseconds);
      world.world.elapsed += milliseconds;
    },
    boundMs: options.boundMs ?? RUN_BOUND_MS,
    intervalMs: options.intervalMs ?? 10_000,
    out: (line: string) => out.push(line),
    fail: (line: string) => err.push(line),
  });
  expect(world.world.violations).toEqual([]);
  // Whatever happened, the only thing the verb ever writes is one new tag.
  for (const write of world.writeRequests()) {
    expect(`${write.method} ${write.path}`).toBe("POST /git/refs");
  }
  expect(world.writeRequests().length).toBeLessThanOrEqual(1);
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

describe("bot production's command line", () => {
  const sha = newSha();

  it("reads the version, the sha and the option in any order", () => {
    const expected = { ok: true, version: "0.12.0", sha, releaseOrderDone: true };

    expect(parseProductionArguments(["--release-order-done", "0.12.0", sha])).toEqual(expected);
    expect(parseProductionArguments(["0.12.0", "--release-order-done", sha])).toEqual(expected);
    expect(parseProductionArguments(["0.12.0", sha, "--release-order-done"])).toEqual(expected);
    expect(parseProductionArguments(["0.12.0", sha])).toEqual({ ...expected, releaseOrderDone: false });
  });

  it.each([
    ["no arguments", []],
    ["a version only", ["0.12.0"]],
    ["three arguments", ["0.12.0", sha, sha]],
    ["an unknown option", ["0.12.0", sha, "--force"]],
    ["the option twice", ["0.12.0", sha, "--release-order-done", "--release-order-done"]],
    ["a version with a prefix", ["v0.12.0", sha]],
    ["a version with two parts", ["0.12", sha]],
    ["a prerelease version", ["0.12.0-rc.1", sha]],
    ["a sha that is a branch", ["0.12.0", "main"]],
    ["an abbreviated sha", ["0.12.0", sha.slice(0, 12)]],
    ["the production tag's name instead of the sha", ["0.12.0", "production/v0.12.0"]],
  ])("refuses %s", (_name, args) => {
    expect(parseProductionArguments(args).ok).toBe(false);
  });

  it("names itself, not the release verb, when it refuses", () => {
    const parsed = parseProductionArguments(["0.12.0"]);

    expect(parsed.ok === false && parsed.message.startsWith("production takes a version and a sha")).toBe(true);
  });

  it("refuses each before a token is asked for or GitHub is touched", async () => {
    const world = createWorld();
    for (const args of [[], ["0.12.0"], ["v0.12.0", sha], ["0.12.0", "main"], ["0.12.0", sha, "--force"]]) {
      const result = await production(world, args);

      expect(result.code).toBe(1);
      expect(result.mint).not.toHaveBeenCalled();
    }
    expect(world.world.requests).toEqual([]);
  });
});

// ---------------------------------------------------------------------------
// The refusals, one by one. Each leaves GitHub as it was.
// ---------------------------------------------------------------------------

describe("bot production refuses, and writes nothing,", () => {
  it("a version whose release tag does not exist", async () => {
    const world = createWorld();
    delete world.world.tags[world.releaseTag];

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "the tag v0.12.0 does not exist");
  });

  it("a sha that the release tag does not point at", async () => {
    const world = createWorld();
    const elsewhere = newSha();
    world.world.tags[world.releaseTag] = { type: "commit", sha: elsewhere };

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "does not point at that sha");
    expect(has(result.err.join("\n"), elsewhere)).toBe(true);
  });

  it("a release tag that is annotated, which it follows to the commit before comparing", async () => {
    const world = createWorld();
    const tagObject = newSha();
    world.world.tags[world.releaseTag] = { type: "tag", sha: tagObject };
    world.world.annotated[tagObject] = { type: "commit", sha: newSha() };

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "does not point at that sha");
    expect(world.world.requests.some((request) => request.path === `/git/tags/${tagObject}`)).toBe(true);
  });

  it("accepts a release tag that is annotated and points at the sha", async () => {
    const world = createWorld();
    const tagObject = newSha();
    world.world.tags[world.releaseTag] = { type: "tag", sha: tagObject };
    world.world.annotated[tagObject] = { type: "commit", sha: world.sha };

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(world.writes()).toEqual(["POST /git/refs"]);
  });

  it("a release tag that points at something that is not a commit", async () => {
    const world = createWorld();
    const tagObject = newSha();
    world.world.tags[world.releaseTag] = { type: "tag", sha: tagObject };
    world.world.annotated[tagObject] = { type: "tree", sha: newSha() };

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "not a commit");
  });

  it("a CHANGELOG.md that is missing at that sha", async () => {
    const world = createWorld();
    world.world.files[world.sha] = {};

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "CHANGELOG.md was not found");
  });

  it.each([
    ["no heading for the version", "# Changelog\n\n## Unreleased\n\n## 0.11.0 - 2026-12-20\n"],
    ["only a longer version", "## 0.12.01 - x\n"],
    ["a heading that is not at level 2", "### 0.12.0 - x\n"],
    ["the heading in a code block", "```\n## 0.12.0 - quoted\n```\n"],
  ])("a CHANGELOG.md with %s", async (_name, content) => {
    const world = createWorld();
    world.world.files[world.sha] = { "CHANGELOG.md": content };

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "has no heading for 0.12.0");
    expect(has(result.err.join("\n"), 'at level 2, as in "## 0.12.0"')).toBe(true);
  });

  it("a run of deploy.yml that is not there for the release tag", async () => {
    const world = createWorld();
    world.world.runs = () => [];

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "no deploy run of v0.12.0 at that sha was found");
    expect(has(result.err.join("\n"), "Nothing was tagged")).toBe(true);
  });

  it.each(["queued", "in_progress", "waiting", "requested", "pending"])("a deploy run that has not finished (%s)", async (status) => {
    const world = createWorld();
    world.world.runs = () => [deployRun(world.releaseTag, world.sha, { status, conclusion: null })];

    const result = await production(world, argsFor(world));

    expectRefused(result, world, `has not finished (${status})`);
    expect(has(result.err.join("\n"), "Nothing was tagged")).toBe(true);
  });

  it.each(["failure", "cancelled", "timed_out", "skipped", "neutral", "action_required", "startup_failure"])(
    "a deploy run that concluded %s",
    async (conclusion) => {
      const world = createWorld();
      world.world.runs = () => [deployRun(world.releaseTag, world.sha, { conclusion })];

      const result = await production(world, argsFor(world));

      expectRefused(result, world, `did not succeed (${conclusion})`);
      expect(has(result.err.join("\n"), "Nothing was tagged")).toBe(true);
    },
  );

  it("says three different things for no run, an unfinished one and one that failed", async () => {
    const said: string[] = [];
    for (const runs of [
      () => [] as DeployRun[],
      (world: World) => [deployRun(world.releaseTag, world.sha, { status: "in_progress", conclusion: null })],
      (world: World) => [deployRun(world.releaseTag, world.sha, { conclusion: "failure" })],
    ]) {
      const world = createWorld();
      world.world.runs = () => runs(world);
      const result = await production(world, argsFor(world));
      expect(result.code).toBe(1);
      said.push(result.err.join("\n"));
    }

    expect(new Set(said).size).toBe(3);
  });

  it.each([
    ["another workflow file", { path: ".github/workflows/other.yml" }],
    ["an event that neither a tag push nor a hand-started run is: pull_request", { event: "pull_request" }],
    ["an event that neither a tag push nor a hand-started run is: schedule", { event: "schedule" }],
    ["an event that neither a tag push nor a hand-started run is: release", { event: "release" }],
    ["another branch", { head_branch: "v0.11.0" }],
    ["another commit", { head_sha: newSha() }],
  ])("a deploy run that is %s, because it is no run of this tag at this sha", async (_name, overrides) => {
    const world = createWorld();
    world.world.runsUnfiltered = true;
    world.world.runs = () => [deployRun(world.releaseTag, world.sha, overrides as Partial<DeployRun>)];

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "no deploy run of v0.12.0 at that sha was found");
  });

  describe("and a deploy run that somebody started by hand from the tag, which is the recovery path", () => {
    const manual = (world: World, overrides: Partial<DeployRun> = {}) =>
      deployRun(world.releaseTag, world.sha, { event: "workflow_dispatch", id: 7_000_099, ...overrides });

    it("goes ahead on a later successful manual run after a failed push run, because the newest decides", async () => {
      const world = createWorld();
      world.world.runs = () => [
        deployRun(world.releaseTag, world.sha, { conclusion: "failure", run_number: 3 }),
        manual(world, { run_number: 4 }),
      ];

      const result = await production(world, argsFor(world));

      expect(result.code).toBe(0);
      expect(world.writes()).toEqual(["POST /git/refs"]);
    });

    it("refuses on a later failed manual run after a successful push run, because the newest decides", async () => {
      const world = createWorld();
      world.world.runs = () => [
        deployRun(world.releaseTag, world.sha, { run_number: 3 }),
        manual(world, { run_number: 4, conclusion: "failure" }),
      ];

      const result = await production(world, argsFor(world));

      expectRefused(result, world, "did not succeed (failure)");
    });

    it.each(["queued", "in_progress", "waiting"])("refuses on a later manual run that is still %s", async (status) => {
      const world = createWorld();
      world.world.runs = () => [
        deployRun(world.releaseTag, world.sha, { run_number: 3 }),
        manual(world, { run_number: 4, status, conclusion: null }),
      ];

      const result = await production(world, argsFor(world));

      expectRefused(result, world, `has not finished (${status})`);
    });

    it("goes ahead on a successful push run that is newer than a failed manual run", async () => {
      const world = createWorld();
      world.world.runs = () => [
        manual(world, { run_number: 3, conclusion: "failure" }),
        deployRun(world.releaseTag, world.sha, { run_number: 4 }),
      ];

      expect((await production(world, argsFor(world))).code).toBe(0);
    });

    it("goes ahead when the only run is a successful manual one", async () => {
      const world = createWorld();
      world.world.runs = () => [manual(world, { run_number: 3 })];

      expect((await production(world, argsFor(world))).code).toBe(0);
    });

    it.each([
      ["another commit", { head_sha: newSha() }],
      ["another branch", { head_branch: "v0.11.0" }],
      ["another workflow file", { path: ".github/workflows/other.yml" }],
    ])("does not count a newer failed manual run at %s", async (_name, overrides) => {
      const world = createWorld();
      world.world.runsUnfiltered = true;
      world.world.runs = () => [
        deployRun(world.releaseTag, world.sha, { run_number: 3 }),
        manual(world, { run_number: 4, conclusion: "failure", ...overrides }),
      ];

      const result = await production(world, argsFor(world));

      expect(result.code).toBe(0);
    });

    it("does not count a manual run at another commit as the run the release tag needs", async () => {
      const world = createWorld();
      world.world.runsUnfiltered = true;
      world.world.runs = () => [manual(world, { head_sha: newSha() })];

      const result = await production(world, argsFor(world));

      expectRefused(result, world, "no deploy run of v0.12.0 at that sha was found");
    });

    it("does not take a manual run on the production tag for the run that tag starts", async () => {
      const world = createWorld();
      world.world.productionRunOverrides = { event: "workflow_dispatch" };

      const result = await production(world, argsFor(world), { boundMs: 30_000 });

      expect(result.code).toBe(2);
      expect(has(result.err.join("\n"), "production/v0.12.0 IS made")).toBe(true);
    });
  });

  it("matches a run's path that carries a ref after an at sign", async () => {
    const world = createWorld();
    world.world.runs = () => [deployRun(world.releaseTag, world.sha, { path: ".github/workflows/deploy.yml@refs/tags/v0.12.0" })];

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(0);
  });

  // Two runs of the release tag, as GitHub lists them: one entry per run. A re-run keeps its
  // run number and created_at, and only run_started_at moves to when it was tried again.
  const earlier = { run_number: 3, created_at: "2026-12-22T10:00:00Z", run_started_at: "2026-12-22T10:00:07Z" };
  const later = { run_number: 4, created_at: "2026-12-22T11:00:00Z", run_started_at: "2026-12-22T11:00:06Z" };
  const rerunLater = { ...earlier, run_attempt: 2, run_started_at: "2026-12-22T12:30:41Z" };

  it("lets the run that started last decide: a later success covers an earlier failure, and a later failure beats an earlier success", async () => {
    const recovered = createWorld();
    recovered.world.runs = () => [
      deployRun(recovered.releaseTag, recovered.sha, { ...earlier, conclusion: "failure" }),
      deployRun(recovered.releaseTag, recovered.sha, later),
    ];
    expect((await production(recovered, argsFor(recovered))).code).toBe(0);

    const regressed = createWorld();
    regressed.world.runs = () => [
      deployRun(regressed.releaseTag, regressed.sha, earlier),
      deployRun(regressed.releaseTag, regressed.sha, { ...later, conclusion: "failure" }),
    ];
    expectRefused(await production(regressed, argsFor(regressed)), regressed, "did not succeed (failure)");
  });

  it("refuses when an older run was re-run to a failure after a newer run succeeded, which a higher run number would hide", async () => {
    const world = createWorld();
    world.world.runs = () => [
      deployRun(world.releaseTag, world.sha, { ...rerunLater, conclusion: "failure" }),
      deployRun(world.releaseTag, world.sha, later),
    ];

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "did not succeed (failure)");
  });

  it("goes ahead when an older run was re-run to a success after a newer run failed", async () => {
    const world = createWorld();
    world.world.runs = () => [
      deployRun(world.releaseTag, world.sha, rerunLater),
      deployRun(world.releaseTag, world.sha, { ...later, conclusion: "failure" }),
    ];

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(world.writes()).toEqual(["POST /git/refs"]);
  });

  it("refuses when an older run was re-run and is still going, after a newer run succeeded", async () => {
    const world = createWorld();
    world.world.runs = () => [
      deployRun(world.releaseTag, world.sha, { ...rerunLater, status: "in_progress", conclusion: null }),
      deployRun(world.releaseTag, world.sha, later),
    ];

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "has not finished (in_progress)");
  });

  it("compares the times as times, not as text: 13:00 at +05:00 is 08:00 UTC, earlier than 11:00 UTC, though it sorts after it", async () => {
    const world = createWorld();
    world.world.runs = () => [
      deployRun(world.releaseTag, world.sha, { ...earlier, conclusion: "failure", run_started_at: "2026-12-22T13:00:00+05:00" }),
      deployRun(world.releaseTag, world.sha, later),
    ];

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(0);
  });

  it("falls back to created_at for a run that lists no run_started_at", async () => {
    const world = createWorld();
    // By created_at the failed run is the later one. Run numbers alone would pick the success.
    world.world.runs = () => [
      deployRun(world.releaseTag, world.sha, { run_number: 3, created_at: "2026-12-22T11:00:00Z", run_started_at: undefined, conclusion: "failure" }),
      deployRun(world.releaseTag, world.sha, { run_number: 4, created_at: "2026-12-22T10:00:00Z", run_started_at: undefined }),
    ];

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "did not succeed (failure)");
  });

  it("treats a time it cannot read as the oldest, so the run with a readable time decides", async () => {
    const world = createWorld();
    world.world.runs = () => [
      deployRun(world.releaseTag, world.sha, { run_number: 9, run_started_at: "not a time", created_at: "also not a time", conclusion: "failure" }),
      deployRun(world.releaseTag, world.sha, { run_number: 3 }),
    ];

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(0);
  });

  it("breaks a tie in time by the run number, then by the attempt", async () => {
    const same = { created_at: "2026-12-22T10:00:00Z", run_started_at: "2026-12-22T10:00:05Z" };
    const byNumber = createWorld();
    byNumber.world.runs = () => [
      deployRun(byNumber.releaseTag, byNumber.sha, { ...same, run_number: 4, conclusion: "failure" }),
      deployRun(byNumber.releaseTag, byNumber.sha, { ...same, run_number: 3 }),
    ];
    expectRefused(await production(byNumber, argsFor(byNumber)), byNumber, "did not succeed (failure)");

    const byAttempt = createWorld();
    byAttempt.world.runs = () => [
      deployRun(byAttempt.releaseTag, byAttempt.sha, { ...same, run_number: 3, run_attempt: 2, conclusion: "failure" }),
      deployRun(byAttempt.releaseTag, byAttempt.sha, { ...same, run_number: 3, run_attempt: 1 }),
    ];
    expectRefused(await production(byAttempt, argsFor(byAttempt)), byAttempt, "did not succeed (failure)");
  });

  it("a production tag that already exists at this same commit, saying so", async () => {
    const world = createWorld();
    world.world.tags[world.productionTag] = { type: "commit", sha: world.sha };

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "already exists, at this same commit");
  });

  it("a production tag that already exists somewhere else, saying where, and never moves it", async () => {
    const world = createWorld();
    const elsewhere = newSha();
    world.world.tags[world.productionTag] = { type: "commit", sha: elsewhere };

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "not at this sha");
    expect(has(result.err.join("\n"), elsewhere)).toBe(true);
    expect(world.world.tags[world.productionTag]?.sha).toBe(elsewhere);
  });

  it("a production tag that is annotated, which it follows to its commit", async () => {
    const world = createWorld();
    const tagObject = newSha();
    world.world.tags[world.productionTag] = { type: "tag", sha: tagObject };
    world.world.annotated[tagObject] = { type: "commit", sha: world.sha };

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "at this same commit");
  });

  it("when GitHub refuses a read, naming the step and never what it said", async () => {
    const marker = newMarker();
    for (const path of ["/git/ref/tags/v0.12.0", "/contents/CHANGELOG.md", "/actions/workflows/deploy.yml/runs"]) {
      const world = createWorld();
      world.world.intercept = (request) =>
        request.path === path ? new Response(JSON.stringify({ message: marker }), { status: 403 }) : undefined;

      const result = await production(world, argsFor(world));

      expect(result.code).toBe(1);
      expect(world.writes()).toEqual([]);
      expect(leaks(result.printed, [marker, result.token])).toBe(false);
      expect(has(result.err.join("\n"), "HTTP 403")).toBe(true);
    }
  });

  it("when a read gets no answer, naming the step", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.path === "/git/ref/tags/v0.12.0" ? new TypeError("fetch failed") : undefined);

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "looking for the tag failed: no answer");
  });
});

describe("bot production and a changelog that says another release must be live first", () => {
  const withHold = () => {
    const world = createWorld();
    world.world.files[world.sha] = { "CHANGELOG.md": CHANGELOG(world.version, true) };
    return world;
  };

  it("refuses without the option, saying it must be live on production and that a yes for staging does not cover it", async () => {
    const world = withHold();

    const result = await production(world, argsFor(world));

    expectRefused(result, world, "Release order");
    const said = result.err.join("\n");
    expect(has(said, "live on production")).toBe(true);
    expect(has(said, "staging")).toBe(true);
    expect(has(said, "--release-order-done")).toBe(true);
  });

  it("goes ahead with the option given after the arguments, before them or between them", async () => {
    for (const make of [
      (w: World) => [w.version, w.sha, "--release-order-done"],
      (w: World) => ["--release-order-done", w.version, w.sha],
      (w: World) => [w.version, "--release-order-done", w.sha],
    ]) {
      const world = withHold();

      const result = await production(world, make(world));

      expect(result.code).toBe(0);
      expect(world.writes()).toEqual(["POST /git/refs"]);
    }
  });

  it("refuses the option when the version's section has no such heading, because it would mean nothing", async () => {
    const world = createWorld();

    const result = await production(world, argsFor(world, ["--release-order-done"]));

    expectRefused(result, world, "means nothing");
  });

  it("does not take the unreleased section's heading for the version's", async () => {
    const world = createWorld();
    world.world.files[world.sha] = { "CHANGELOG.md": "## Unreleased\n\n### Release order\n\nfirst.\n\n## 0.12.0 - 2026-12-22\n\n### Added\n" };

    expect((await production(world, argsFor(world))).code).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// The one write.
// ---------------------------------------------------------------------------

describe("bot production, when everything is in order", () => {
  it("creates exactly refs/tags/production/v<version> at that sha, and nothing else is written", async () => {
    const world = createWorld();

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(world.writes()).toEqual(["POST /git/refs"]);
    expect(world.writeRequests()[0]?.body).toEqual({ ref: "refs/tags/production/v0.12.0", sha: world.sha });
    expect(world.world.tags[world.productionTag]).toEqual({ type: "commit", sha: world.sha });
    expect(world.world.tags[world.releaseTag]).toEqual({ type: "commit", sha: world.sha });
  });

  it("reads everything first and writes last", async () => {
    const world = createWorld();

    await production(world, argsFor(world));

    const log = world.world.requests.map((request) => `${request.method} ${request.path}`);
    const write = log.indexOf("POST /git/refs");
    for (const read of ["GET /git/ref/tags/v0.12.0", "GET /contents/CHANGELOG.md", "GET /actions/workflows/deploy.yml/runs", "GET /git/ref/tags/production/v0.12.0"]) {
      const at = log.indexOf(read);
      expect(at, read).toBeGreaterThanOrEqual(0);
      expect(at).toBeLessThan(write);
    }
  });

  it("asks for the deploy runs of the release tag's branch, and then of the production tag's", async () => {
    const world = createWorld();

    await production(world, argsFor(world));

    const asked = world.world.requests.filter((request) => request.path === "/actions/workflows/deploy.yml/runs");
    expect(asked[0]?.query.get("branch")).toBe("v0.12.0");
    expect(asked[0]?.query.get("per_page")).toBe("100");
    expect(asked.at(-1)?.query.get("branch")).toBe("production/v0.12.0");
  });

  it("asks for the permissions it needs and no more, in particular no pull requests", async () => {
    const world = createWorld();

    const result = await production(world, argsFor(world));

    expect(result.mint.mock.calls[0]?.[0]).toEqual({ permissions: { contents: "write", workflows: "write", actions: "read" } });
    expect(PRODUCTION_PERMISSIONS).toEqual({ contents: "write", workflows: "write", actions: "read" });
    expect("pull_requests" in PRODUCTION_PERMISSIONS).toBe(false);
    expect(DEPLOY_PATH).toBe(".github/workflows/deploy.yml");
  });

  it("sends the token as a bearer credential on every request, follows no redirect, and prints it nowhere", async () => {
    const world = createWorld();

    const result = await production(world, argsFor(world));

    for (const request of world.world.requests) {
      expect(request.headers.authorization === `Bearer ${result.token}`).toBe(true);
      expect(request.redirect).toBe("manual");
      expect(leaks(`${request.url}${JSON.stringify(request.body)}`, [result.token])).toBe(false);
    }
    expect(leaks(result.printed, [result.token])).toBe(false);
  });

  it("prints the run's id and an address built from the repository and that id, not the answer's own address", async () => {
    const world = createWorld();
    world.world.productionRunId = 7_123_456;
    world.world.productionRunOverrides = { html_url: "https://evil.example/phish" };

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(has(result.printed, "7123456")).toBe(true);
    expect(has(result.printed, "https://github.com/cogdepot/mcp-server/actions/runs/7123456")).toBe(true);
    expect(has(result.printed, "evil.example")).toBe(false);
  });

  it("says it did not wait for the deploy to finish", async () => {
    const world = createWorld();

    const result = await production(world, argsFor(world));

    expect(has(result.printed, "did not wait for the deploy to finish")).toBe(true);
  });

  it("waits, polling, for the run the tag starts, and stops at the first look that sees it", async () => {
    const world = createWorld();
    world.world.productionRunAppearsAfterMs = 25_000;

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(result.sleeps).toEqual([10_000, 10_000, 10_000]);
  });

  it("does not take the release tag's own run for the production tag's", async () => {
    const world = createWorld();
    world.world.productionRunAppearsAfterMs = undefined;
    world.world.runsUnfiltered = true;

    const result = await production(world, argsFor(world), { boundMs: 30_000 });

    expect(result.code).toBe(2);
  });
});

describe("bot production, after the tag is made", () => {
  it("exits 2 when the run is not seen in the bound, saying the tag IS made, and does not suggest running it again", async () => {
    const world = createWorld();
    world.world.productionRunAppearsAfterMs = undefined;

    const result = await production(world, argsFor(world), { boundMs: 30_000 });

    expect(result.code).toBe(2);
    const said = result.err.join("\n");
    expect(has(said, "production/v0.12.0 IS made")).toBe(true);
    expect(has(said, "no deploy run")).toBe(true);
    expect(has(said, "again")).toBe(false);
    expect(world.writes()).toEqual(["POST /git/refs"]);
  });

  it("holds to the bound: it sleeps no longer than what is left", async () => {
    const world = createWorld();
    world.world.productionRunAppearsAfterMs = undefined;

    const result = await production(world, argsFor(world), { boundMs: 25_000, intervalMs: 10_000 });

    expect(result.code).toBe(2);
    expect(result.sleeps).toEqual([10_000, 10_000, 5_000]);
    expect(RUN_BOUND_MS).toBe(120_000);
  });

  it("counts a network error while looking as not yet", async () => {
    const world = createWorld();
    let looks = 0;
    world.world.intercept = (request) => {
      if (request.path === "/actions/workflows/deploy.yml/runs" && request.query.get("branch") === "production/v0.12.0" && looks++ < 2) {
        return new TypeError("fetch failed");
      }
      return undefined;
    };

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(0);
    expect(result.sleeps).toEqual([10_000, 10_000]);
  });

  it("exits 2, saying the tag IS made, when looking for the run fails with an HTTP error", async () => {
    const world = createWorld();
    world.world.intercept = (request) =>
      request.path === "/actions/workflows/deploy.yml/runs" && request.query.get("branch") === "production/v0.12.0"
        ? new Response("{}", { status: 500 })
        : undefined;

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(2);
    expect(has(result.err.join("\n"), "production/v0.12.0 IS made")).toBe(true);
    expect(has(result.err.join("\n"), "HTTP 500")).toBe(true);
  });

  it.each([["a text id", "12/../x"], ["zero", 0], ["a negative id", -4], ["a fractional id", 1.5], ["no id", undefined]])(
    "exits 2, saying the tag IS made, when the run has %s, and prints no address",
    async (_name, id) => {
      const world = createWorld();
      world.world.productionRunId = id;

      const result = await production(world, argsFor(world));

      expect(result.code).toBe(2);
      expect(has(result.err.join("\n"), "production/v0.12.0 IS made")).toBe(true);
      expect(has(result.printed, "/actions/runs/")).toBe(false);
    },
  );
});

describe("bot production when the tag call does not go as hoped", () => {
  it("exits 2 when it gets no answer, saying the outcome is unknown and to run the same command again", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.method === "POST" ? new TypeError("fetch failed") : undefined);

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(2);
    const said = result.err.join("\n");
    expect(has(said, "not known whether it was made")).toBe(true);
    expect(has(said, "Run the same command again")).toBe(true);
    expect(has(said, "already exists")).toBe(true);
  });

  it("then says, when run again after the tag was in fact made, that it exists at this same commit", async () => {
    const world = createWorld();
    world.world.dropAnswerAfterTagging = true;
    const first = await production(world, argsFor(world));
    expect(first.code).toBe(2);
    expect(world.world.tags[world.productionTag]?.sha).toBe(world.sha);

    world.world.dropAnswerAfterTagging = false;
    const second = await production(world, argsFor(world));

    expect(second.code).toBe(1);
    expect(has(second.err.join("\n"), "already exists, at this same commit")).toBe(true);
    expect(world.writes()).toHaveLength(1);
  });

  it("exits 1 on a 422, saying it could not be created and may exist now", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.method === "POST" ? new Response("{}", { status: 422 }) : undefined);

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), "could not create production/v0.12.0")).toBe(true);
    expect(has(result.err.join("\n"), "may exist now")).toBe(true);
  });

  it.each([401, 403, 404])("exits 1 on a %i, naming the step and the status", async (status) => {
    const world = createWorld();
    world.world.intercept = (request) => (request.method === "POST" ? new Response("{}", { status }) : undefined);

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), `creating the production tag failed: HTTP ${status}`)).toBe(true);
  });

  it.each([500, 502, 504])("exits 2 on a %i, since a server error does not say the tag was not made", async (status) => {
    const world = createWorld();
    world.world.intercept = (request) => (request.method === "POST" ? new Response("{}", { status }) : undefined);

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(2);
    const said = result.err.join("\n");
    expect(has(said, `creating the production tag failed: HTTP ${status}`)).toBe(true);
    expect(has(said, "not known whether production/v0.12.0 was made")).toBe(true);
    expect(has(said, "Run the same command again")).toBe(true);
  });

  it.each([
    ["a body that is not JSON", "not json"],
    ["a body that is a list", "[]"],
  ])("exits 2 on a 201 with %s, since a 201 says the tag was made", async (_name, body) => {
    const world = createWorld();
    world.world.intercept = (request) => (request.method === "POST" ? new Response(body, { status: 201 }) : undefined);

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(2);
    const said = result.err.join("\n");
    expect(has(said, "GitHub answered that it made production/v0.12.0 (HTTP 201)")).toBe(true);
    expect(has(said, "could not be read")).toBe(true);
    expect(has(said, "Run the same command again")).toBe(true);
    expect(has(said, "failed")).toBe(false);
  });

  it("exits 1 when GitHub says it made the tag at some other commit", async () => {
    const world = createWorld();
    world.world.intercept = (request) =>
      request.method === "POST" ? new Response(JSON.stringify({ object: { type: "commit", sha: newSha() } }), { status: 201 }) : undefined;

    const result = await production(world, argsFor(world));

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), "different commit")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The token.
// ---------------------------------------------------------------------------

describe("bot production and its token", () => {
  it.each([
    ["an empty token", ""],
    ["a token of spaces", "   "],
    ["no token", undefined],
    ["a token with a line break", "abc\ndef"],
  ])("refuses to start with %s, before anything reaches GitHub", async (_name, token) => {
    const world = createWorld();
    const err: string[] = [];

    const code = await runProduction({
      args: argsFor(world),
      mint: vi.fn(async () => ({ token })),
      fetch: world.fetch,
      out: () => undefined,
      fail: (line: string) => err.push(line),
    });

    expect(code).toBe(1);
    expect(world.world.requests).toEqual([]);
    expect(has(err.join("\n"), "usable token")).toBe(true);
  });

  it("passes on what the mint says when it refuses, and nothing else when it fails otherwise", async () => {
    const world = createWorld();
    const err: string[] = [];
    await runProduction({
      args: argsFor(world),
      mint: async () => {
        throw new BotTokenError("the release App key file .cogdepot/release-app-key.dpapi was not found in your home folder");
      },
      fetch: world.fetch,
      out: () => undefined,
      fail: (line: string) => err.push(line),
    });
    expect(has(err.join("\n"), "release-app-key.dpapi was not found")).toBe(true);

    const marker = newMarker();
    const other: string[] = [];
    await runProduction({
      args: argsFor(world),
      mint: async () => {
        throw new Error(marker);
      },
      fetch: world.fetch,
      out: () => undefined,
      fail: (line: string) => other.push(line),
    });
    expect(leaks(other.join("\n"), [marker])).toBe(false);
    expect(world.world.requests).toEqual([]);
  });

  it("names itself, not the release, when it stops on an unexpected error, and never prints that error's text", async () => {
    const world = createWorld();
    const marker = newMarker();
    const err: string[] = [];

    await runProduction({
      args: argsFor(world),
      mint: vi.fn(async () => ({ token: newToken() })),
      fetch: world.fetch,
      out: (line: string) => {
        if (line.startsWith("bot: tagged")) throw new TypeError(marker);
      },
      fail: (line: string) => err.push(line),
    });

    expect(err).toEqual(["bot: the production verb stopped on an unexpected error."]);
    expect(leaks(err.join("\n"), [marker])).toBe(false);
  });
});

describe("bot production, through the bot command", () => {
  it("is the production verb, and gets the dependencies the command was given", async () => {
    const world = createWorld();
    const mint = vi.fn(async () => ({ token: newToken() }));

    const code = await main(["production", ...argsFor(world)], {
      mint,
      fetch: world.fetch,
      now: () => world.world.elapsed,
      sleep: async (ms: number) => {
        world.world.elapsed += ms;
      },
      out: () => undefined,
      fail: () => undefined,
    });

    expect(code).toBe(0);
    expect(mint).toHaveBeenCalledTimes(1);
    expect(world.world.tags[world.productionTag]).toBeDefined();
  });

  it("refuses a bad command line without a token", async () => {
    const mint = vi.fn();

    const code = await main(["production", "0.12.0"], { mint, fetch: vi.fn(), fail: () => undefined });

    expect(code).toBe(1);
    expect(mint).not.toHaveBeenCalled();
  });
});
