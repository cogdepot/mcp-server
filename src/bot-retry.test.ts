import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so these imports are resolved by vitest and never by tsc.
import * as bot from "../scripts/bot.mjs";
// @ts-expect-error - see above.
import * as botRetry from "../scripts/bot-retry.mjs";
// @ts-expect-error - see above.
import { BotTokenError } from "../scripts/bot-token.mjs";

/**
 * `bot retry <run id>`.
 *
 * The verb re-runs the failed jobs of one run so that a failed publish or deploy
 * never needs a personal login, which makes what it refuses the point: only a failed
 * run of publish.yml or deploy.yml, of this repository's own code, on a release tag
 * or a production tag that exists at the run's commit, started within the 30 days
 * GitHub allows, and with no higher version of the same kind tagged. The tests drive
 * it against a small in-memory GitHub that answers like the live API and records every
 * request, and assert for every refusal that nothing was written, and for the success
 * the one exact call. No request leaves the process. Every token and sha is generated
 * here.
 */

const { RERUN_WINDOW_MS, RETRY_PERMISSIONS, parseRetryArguments, runRetry } = botRetry as {
  RERUN_WINDOW_MS: number;
  RETRY_PERMISSIONS: Record<string, string>;
  parseRetryArguments: (args: string[]) => { ok: true; id: number } | { ok: false; message: string };
  runRetry: (options: Record<string, unknown>) => Promise<number>;
};
const { main } = bot as { main: (argv: string[], deps?: Record<string, unknown>) => Promise<number> };

const newSha = () => randomBytes(20).toString("hex");
const newToken = () => randomBytes(24).toString("base64url");
const newMarker = () => `marker-${randomBytes(8).toString("hex")}`;
const has = (text: string, part: string) => text.includes(part);
const leaks = (text: string, secrets: string[]) => secrets.some((secret) => secret !== "" && text.includes(secret));

const RUN_ID = 7_000_123;
const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const DAY = 24 * 60 * 60 * 1000;
const at = (millisecondsBeforeNow: number) => new Date(NOW - millisecondsBeforeNow).toISOString().replace(".000Z", "Z");

// ---------------------------------------------------------------------------
// An in-memory GitHub.
// ---------------------------------------------------------------------------

interface Run {
  id: unknown;
  repository: { full_name: unknown } | undefined;
  head_repository: { full_name: unknown } | undefined;
  path: unknown;
  event: unknown;
  head_branch: unknown;
  head_sha: unknown;
  status: unknown;
  conclusion: unknown;
  created_at: unknown;
  run_started_at: unknown;
  run_number: number;
  run_attempt: number;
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

/** A GitHub holding one failed run of one tag, and the tags that exist. */
function createWorld(options: { workflow?: "publish" | "deploy"; branch?: string; id?: number } = {}) {
  const sha = newSha();
  const branch = options.branch ?? "v0.12.0";
  const id = options.id ?? RUN_ID;
  const world = {
    id,
    sha,
    branch,
    requests: [] as Request[],
    run: {
      id,
      repository: { full_name: "cogdepot/mcp-server" },
      head_repository: { full_name: "cogdepot/mcp-server" },
      path: `.github/workflows/${options.workflow ?? "publish"}.yml`,
      event: "push",
      head_branch: branch,
      head_sha: sha,
      status: "completed",
      conclusion: "failure",
      created_at: at(2 * DAY),
      run_started_at: at(2 * DAY),
      run_number: 3,
      run_attempt: 1,
    } as Run,
    runExists: true,
    tags: { [branch]: { type: "commit", sha } } as Record<string, { type: string; sha: string }>,
    annotated: {} as Record<string, { type: string; sha: string }>,
    tagPageSize: undefined as number | undefined,
    endlessTags: false,
    // What the re-run call answers with: GitHub says nothing in the body of its 201.
    rerunBody: "" as string,
    intercept: undefined as undefined | ((request: Request) => Response | Error | undefined),
    violations: [] as string[],
  };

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
    if (method === "GET" && (match = path.match(/^\/actions\/runs\/(\d+)$/))) {
      return world.runExists && Number(match[1]) === world.id ? respond(200, world.run) : respond(404);
    }
    if (method === "GET" && (match = path.match(/^\/git\/ref\/tags\/(.+)$/))) {
      const tag = world.tags[match[1] ?? ""];
      return tag === undefined ? respond(404) : respond(200, { object: { type: tag.type, sha: tag.sha } });
    }
    if (method === "GET" && (match = path.match(/^\/git\/tags\/([0-9a-f]+)$/))) {
      const target = world.annotated[match[1] ?? ""];
      return target === undefined ? respond(404) : respond(200, { object: { type: target.type, sha: target.sha } });
    }
    if (method === "GET" && (match = path.match(/^\/git\/matching-refs\/tags\/(.+)$/))) {
      const tagPrefix = match[1] ?? "";
      const page = Number(request.query.get("page") ?? "1");
      if (world.endlessTags) return respond(200, [{ ref: `refs/tags/${tagPrefix}0.0.${page}`, object: { type: "commit", sha: newSha() } }]);
      const names = Object.keys(world.tags)
        .filter((name) => name.startsWith(tagPrefix))
        .sort();
      const size = world.tagPageSize;
      const slice = size === undefined ? (page === 1 ? names : []) : names.slice((page - 1) * size, page * size);
      return respond(
        200,
        slice.map((name) => ({ ref: `refs/tags/${name}`, object: { type: world.tags[name]?.type, sha: world.tags[name]?.sha } })),
      );
    }
    if (method === "POST" && (match = path.match(/^\/actions\/runs\/(\d+)\/rerun-failed-jobs$/))) {
      return new Response(world.rerunBody === "" ? null : world.rerunBody, { status: 201 });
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
}

async function retry(world: World, args: string[] = [String(world.id)], options: { now?: number } = {}): Promise<Outcome> {
  const token = newToken();
  const mint = vi.fn(async () => ({ token }));
  const out: string[] = [];
  const err: string[] = [];
  const code = await runRetry({
    args,
    mint,
    fetch: world.fetch,
    now: () => options.now ?? NOW,
    out: (line: string) => out.push(line),
    fail: (line: string) => err.push(line),
  });
  expect(world.world.violations).toEqual([]);
  // Whatever happened, the only thing the verb ever writes is the one re-run call.
  for (const write of world.writes()) expect(write).toBe(`POST /actions/runs/${world.id}/rerun-failed-jobs`);
  expect(world.writes().length).toBeLessThanOrEqual(1);
  return { code, out, err, printed: [...out, ...err].join("\n"), token, mint };
}

/** Every refusal leaves GitHub as it was. */
function expectRefused(result: Outcome, world: World, said: string) {
  expect(result.code).toBe(1);
  expect(world.writes()).toEqual([]);
  expect(has(result.err.join("\n"), said)).toBe(true);
}

const withRun = (world: World, overrides: Partial<Run>) => {
  world.world.run = { ...world.world.run, ...overrides };
};

// ---------------------------------------------------------------------------
// The command line.
// ---------------------------------------------------------------------------

describe("bot retry's command line", () => {
  it("reads one run id", () => {
    expect(parseRetryArguments(["7000123"])).toEqual({ ok: true, id: 7_000_123 });
    expect(parseRetryArguments(["1"])).toEqual({ ok: true, id: 1 });
  });

  it.each([
    ["nothing", []],
    ["two ids", ["1", "2"]],
    ["an id and an option", ["1", "--force"]],
    ["an option", ["--help"]],
    ["an option that looks like an id", ["-5"]],
    ["a plus sign", ["+5"]],
    ["a zero", ["0"]],
    ["a leading zero", ["012"]],
    ["a fraction", ["1.5"]],
    ["an exponent", ["1e3"]],
    ["hex", ["0x10"]],
    ["a space after the digits", ["12 "]],
    ["letters", ["abc"]],
    ["nothing at all, as an empty argument", [""]],
    ["a run's address", ["https://github.com/cogdepot/mcp-server/actions/runs/123"]],
    ["an address path", ["123/attempts/1"]],
    ["a number too big to be exact", ["9007199254740993"]],
    ["digits that are not ascii", ["١٢٣"]],
  ])("refuses %s", (_name, args) => {
    expect(parseRetryArguments(args).ok).toBe(false);
  });

  it("refuses each before a token is asked for or GitHub is touched", async () => {
    const world = createWorld();
    for (const args of [[], ["1", "2"], ["--help"], ["012"], ["https://github.com/cogdepot/mcp-server/actions/runs/123"], ["-1"]]) {
      const result = await retry(world, args);

      expect(result.code).toBe(1);
      expect(result.mint).not.toHaveBeenCalled();
    }
    expect(world.world.requests).toEqual([]);
  });

  it("echoes at most a short piece of what it refuses", async () => {
    const world = createWorld();

    const result = await retry(world, ["x".repeat(300)]);

    expect(result.code).toBe(1);
    expect(result.err.join("\n").length).toBeLessThan(300);
  });
});

// ---------------------------------------------------------------------------
// The refusals, one by one. Each leaves GitHub as it was.
// ---------------------------------------------------------------------------

describe("bot retry refuses, and writes nothing,", () => {
  it("a run that is not found", async () => {
    const world = createWorld();
    world.world.runExists = false;

    const result = await retry(world);

    expectRefused(result, world, "no run with that id");
  });

  it("an answer for a different run than the one asked for", async () => {
    const world = createWorld();
    withRun(world, { id: RUN_ID + 1 });

    const result = await retry(world);

    expectRefused(result, world, "a different run");
  });

  it.each([
    ["no id", undefined],
    ["a text id", String(RUN_ID)],
    ["a null id", null],
  ])("an answer that carries %s", async (_name, id) => {
    const world = createWorld();
    withRun(world, { id });

    expectRefused(await retry(world), world, "a different run");
  });

  it.each([
    ["another repository", { full_name: "someone/another" }],
    ["a lookalike repository", { full_name: "cogdepot/mcp-server-fork" }],
    ["no repository", undefined],
  ])("a run of %s", async (_name, repository) => {
    const world = createWorld();
    withRun(world, { repository });

    expectRefused(await retry(world), world, "is not of cogdepot/mcp-server");
  });

  it.each([
    ["a fork's code", { full_name: "someone/mcp-server" }],
    ["no head repository", undefined],
  ])("a run of %s", async (_name, headRepository) => {
    const world = createWorld();
    withRun(world, { head_repository: headRepository });

    expectRefused(await retry(world), world, "outside cogdepot/mcp-server");
  });

  it.each([
    [".github/workflows/verify.yml"],
    [".github/workflows/release.yml"],
    [".github/workflows/publish.yml.bak"],
    [".github/workflows/other/publish.yml"],
    ["publish.yml"],
    ["constructor"],
    ["__proto__"],
    ["toString@refs/tags/v0.12.0"],
    [undefined],
    [7],
  ])("a run of the workflow file %j", async (path) => {
    const world = createWorld();
    withRun(world, { path });

    expectRefused(await retry(world), world, "only runs of publish.yml and deploy.yml");
  });

  it.each(["pull_request", "schedule", "release", "workflow_run", "repository_dispatch", undefined])(
    "a run started by %s, which is neither a push nor a hand-started run",
    async (event) => {
      const world = createWorld();
      withRun(world, { event });

      expectRefused(await retry(world), world, "started by a push or by hand");
    },
  );

  it.each([
    ["main", "main"],
    ["develop", "develop"],
    ["two parts", "v1.2"],
    ["four parts", "v1.2.3.4"],
    ["a prerelease", "v1.2.3-rc.1"],
    ["a leading zero", "v01.2.3"],
    ["no v", "1.2.3"],
    ["a full ref", "refs/tags/v1.2.3"],
    ["a production tag without a version", "production/v1"],
    ["a prefix that only contains production", "xproduction/v1.2.3"],
    ["another folder", "staging/v1.2.3"],
    ["a version with text after it", "v1.2.3 now"],
    ["nothing", undefined],
    ["a number", 123],
  ])("a run of the ref %s", async (_name, branch) => {
    const world = createWorld();
    withRun(world, { head_branch: branch });

    expectRefused(await retry(world), world, "neither v<x.y.z> nor production/v<x.y.z>");
  });

  it("a publish run of a production tag, because publish.yml is only re-run from a release tag", async () => {
    const world = createWorld({ workflow: "publish", branch: "production/v0.12.0" });

    expectRefused(await retry(world), world, "publish.yml is only re-run from v<x.y.z>");
  });

  it.each(["queued", "in_progress", "waiting", "requested", "pending"])("a run that has not finished (%s)", async (status) => {
    const world = createWorld();
    withRun(world, { status, conclusion: null });

    expectRefused(await retry(world), world, `has not finished (${status})`);
  });

  it.each(["success", "skipped", "neutral", "action_required", "stale", "startup_failure", null, undefined])(
    "a run that did not fail (%s)",
    async (conclusion) => {
      const world = createWorld();
      withRun(world, { conclusion });

      expectRefused(await retry(world), world, "did not fail");
    },
  );

  it.each([
    ["no start time", undefined],
    ["a start time that is not a time", "not a time"],
    ["an empty start time", ""],
    ["a start time that is a number", 20261221],
    ["a null start time", null],
  ])("a run with %s, because it is not known whether GitHub still allows a re-run", async (_name, created) => {
    const world = createWorld();
    withRun(world, { created_at: created });

    expectRefused(await retry(world), world, "start time cannot be read");
  });

  it("a run that first started more than 30 days ago, saying GitHub allows 30 days and the remedy is a new patch version", async () => {
    const world = createWorld();
    withRun(world, { created_at: at(30 * DAY + 1000), run_started_at: at(30 * DAY + 1000) });

    const result = await retry(world);

    expectRefused(result, world, "more than 30 days ago");
    const said = result.err.join("\n");
    expect(has(said, "GitHub allows a re-run for 30 days")).toBe(true);
    expect(has(said, "new patch version")).toBe(true);
  });

  it("counts the 30 days from the run's first start, not from its last re-run", async () => {
    const old = createWorld();
    withRun(old, { created_at: at(40 * DAY), run_started_at: at(1 * DAY), run_attempt: 2 });
    expectRefused(await retry(old), old, "more than 30 days ago");

    const fresh = createWorld();
    withRun(fresh, { created_at: at(2 * DAY), run_started_at: at(40 * DAY) });
    expect((await retry(fresh)).code).toBe(0);
  });

  it("goes ahead just inside the 30 days", async () => {
    const world = createWorld();
    // A fixed age, not one taken from the window itself, so a shorter window fails here.
    withRun(world, { created_at: at(30 * DAY - 60_000) });

    expect(RERUN_WINDOW_MS).toBe(30 * DAY);
    expect((await retry(world)).code).toBe(0);
  });

  it("uses the clock it is given for the age, so an old run is old whenever it is looked at", async () => {
    const world = createWorld();

    const result = await retry(world, [String(world.id)], { now: NOW + 40 * DAY });

    expectRefused(result, world, "more than 30 days ago");
  });

  it("a run whose tag does not exist", async () => {
    const world = createWorld();
    delete world.world.tags[world.branch];

    expectRefused(await retry(world), world, "does not exist");
  });

  it("a run whose tag is at another commit than the run used", async () => {
    const world = createWorld();
    const elsewhere = newSha();
    world.world.tags[world.branch] = { type: "commit", sha: elsewhere };

    const result = await retry(world);

    expectRefused(result, world, "not at the commit");
    expect(has(result.err.join("\n"), elsewhere)).toBe(true);
  });

  it("a run with a commit that is not a sha, before the tag is looked for, and without echoing it", async () => {
    const world = createWorld();
    withRun(world, { head_sha: "../../x" });

    const result = await retry(world);

    expectRefused(result, world, "the run's commit is not a commit sha");
    expect(has(result.printed, "../../x")).toBe(false);
    expect(world.world.requests.map((request) => `${request.method} ${request.path}`)).toEqual([`GET /actions/runs/${RUN_ID}`]);
  });

  it("a tag that is annotated, which it follows to its commit", async () => {
    const world = createWorld();
    const tagObject = newSha();
    world.world.tags[world.branch] = { type: "tag", sha: tagObject };
    world.world.annotated[tagObject] = { type: "commit", sha: world.sha };

    const result = await retry(world);

    expect(result.code).toBe(0);
    expect(world.world.requests.some((request) => request.path === `/git/tags/${tagObject}`)).toBe(true);
  });

  it("a tag that points at something that is not a commit", async () => {
    const world = createWorld();
    const tagObject = newSha();
    world.world.tags[world.branch] = { type: "tag", sha: tagObject };
    world.world.annotated[tagObject] = { type: "tree", sha: newSha() };

    expectRefused(await retry(world), world, "not a commit");
  });
});

describe("bot retry and a version that is tagged higher", () => {
  const tagAt = (world: World, name: string) => {
    world.world.tags[name] = { type: "commit", sha: newSha() };
  };

  it("refuses a release run when a higher v tag exists, naming it, because a publish would bring the older version back", async () => {
    const world = createWorld({ workflow: "publish", branch: "v0.12.0" });
    tagAt(world, "v0.13.0");

    const result = await retry(world);

    expectRefused(result, world, "the tag v0.13.0 already exists and is a higher version than 0.12.0");
    expect(has(result.err.join("\n"), "Nothing was re-run")).toBe(true);
  });

  it("refuses a deploy run of a release tag too", async () => {
    const world = createWorld({ workflow: "deploy", branch: "v0.12.0" });
    tagAt(world, "v0.12.1");

    expectRefused(await retry(world), world, "the tag v0.12.1 already exists");
  });

  it("refuses a production run when a higher production tag exists", async () => {
    const world = createWorld({ workflow: "deploy", branch: "production/v0.12.0" });
    tagAt(world, "production/v0.12.1");

    expectRefused(await retry(world), world, "the tag production/v0.12.1 already exists and is a higher version than 0.12.0");
  });

  it("does not let a higher tag of the other kind stand in the way", async () => {
    const release = createWorld({ workflow: "deploy", branch: "v0.12.0" });
    tagAt(release, "production/v9.9.9");
    expect((await retry(release)).code).toBe(0);

    const production = createWorld({ workflow: "deploy", branch: "production/v0.12.0" });
    tagAt(production, "v9.9.9");
    expect((await retry(production)).code).toBe(0);
  });

  it("compares as numbers, not text: 0.10.0 is above 0.9.1", async () => {
    const refused = createWorld({ branch: "v0.9.2" });
    tagAt(refused, "v0.10.0");
    tagAt(refused, "v0.9.1");
    expectRefused(await retry(refused), refused, "the tag v0.10.0");

    const allowed = createWorld({ branch: "v0.10.1" });
    tagAt(allowed, "v0.10.0");
    tagAt(allowed, "v0.9.1");
    expect((await retry(allowed)).code).toBe(0);
  });

  it("goes ahead when its own version is the highest, or the others are lower", async () => {
    const world = createWorld({ branch: "v0.12.0" });
    for (const name of ["v0.11.0", "v0.1.0", "v0.9.9"]) tagAt(world, name);

    expect((await retry(world)).code).toBe(0);
  });

  it.each(["v0.13.0-rc.1", "v1", "v1.0", "v01.2.3", "v0.13.0.1", "vnext", "v0.13.0+build"])(
    "ignores a tag that is not exactly v and three numbers: %j",
    async (name) => {
      const world = createWorld({ branch: "v0.12.0" });
      tagAt(world, name);

      expect((await retry(world)).code).toBe(0);
    },
  );

  it("reads every page of the list when GitHub pages it", async () => {
    const world = createWorld({ branch: "v0.12.0" });
    world.world.tagPageSize = 2;
    for (const name of ["v0.1.0", "v0.2.0", "v0.3.0", "v0.4.0", "v0.5.0", "v0.99.0"]) tagAt(world, name);

    expectRefused(await retry(world), world, "the tag v0.99.0 already exists");
  });

  it("exits 2, changing nothing, when the list never ends, because it cannot be sure", async () => {
    const world = createWorld();
    world.world.endlessTags = true;

    const result = await retry(world);

    expect(result.code).toBe(2);
    expect(world.writes()).toEqual([]);
    expect(has(result.err.join("\n"), "more tags than this tool will read")).toBe(true);
  });
});

describe("bot retry, when GitHub refuses a read", () => {
  it.each([
    ["/actions/runs/7000123", "reading the run"],
    ["/git/ref/tags/v0.12.0", "looking for the tag"],
    ["/git/matching-refs/tags/v", "listing the tags"],
  ])(
    "names the step and the status, never what GitHub said, for %s",
    async (path, step) => {
      const marker = newMarker();
      const world = createWorld();
      world.world.intercept = (request) =>
        request.path === path ? new Response(JSON.stringify({ message: marker }), { status: 403 }) : undefined;

      const result = await retry(world);

      expect(result.code).toBe(1);
      expect(world.writes()).toEqual([]);
      expect(has(result.err.join("\n"), `${step} failed: HTTP 403`)).toBe(true);
      expect(leaks(result.printed, [marker, result.token])).toBe(false);
    },
  );

  it("names the step when a read gets no answer", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.path === `/actions/runs/${RUN_ID}` ? new TypeError("fetch failed") : undefined);

    expectRefused(await retry(world), world, "reading the run failed: no answer");
  });
});

// ---------------------------------------------------------------------------
// The one write.
// ---------------------------------------------------------------------------

describe("bot retry, when everything is in order", () => {
  it.each(["failure", "timed_out", "cancelled"])("re-runs a run whose conclusion is %s, each of which counts as failed", async (conclusion) => {
    const world = createWorld();
    withRun(world, { conclusion });

    const result = await retry(world);

    expect(result.code).toBe(0);
    expect(world.writes()).toEqual([`POST /actions/runs/${RUN_ID}/rerun-failed-jobs`]);
  });

  it("makes exactly one call: a POST to this run's rerun-failed-jobs, with no body, and nothing else is written", async () => {
    const world = createWorld();

    const result = await retry(world);

    expect(result.code).toBe(0);
    expect(world.writes()).toEqual([`POST /actions/runs/${RUN_ID}/rerun-failed-jobs`]);
    const write = world.writeRequests()[0];
    expect(write?.body).toBeUndefined();
    expect(write?.headers["content-type"]).toBeUndefined();
    expect(write?.url).toBe(`https://api.github.com/repos/cogdepot/mcp-server/actions/runs/${RUN_ID}/rerun-failed-jobs`);
    expect(write?.redirect).toBe("manual");
  });

  it("reads everything first and writes last", async () => {
    const world = createWorld();

    await retry(world);

    const log = world.world.requests.map((request) => `${request.method} ${request.path}`);
    const write = log.indexOf(`POST /actions/runs/${RUN_ID}/rerun-failed-jobs`);
    expect(write).toBe(log.length - 1);
    for (const read of [`GET /actions/runs/${RUN_ID}`, "GET /git/ref/tags/v0.12.0", "GET /git/matching-refs/tags/v"]) {
      const index = log.indexOf(read);
      expect(index, read).toBeGreaterThanOrEqual(0);
      expect(index).toBeLessThan(write);
    }
  });

  it("is done on a 201 whose body is empty, which GitHub may send, and on one that is {}", async () => {
    for (const body of ["", "{}"]) {
      const world = createWorld();
      world.world.rerunBody = body;

      expect((await retry(world)).code).toBe(0);
    }
  });

  it("is done on a 201 whose body is not JSON at all, because it does not read it", async () => {
    const world = createWorld();
    world.world.rerunBody = "<html>nothing</html>";

    expect((await retry(world)).code).toBe(0);
  });

  it("re-runs a deploy of a production tag, and a deploy of a release tag, and a publish of a release tag", async () => {
    for (const [workflow, branch] of [
      ["deploy", "production/v0.12.0"],
      ["deploy", "v0.12.0"],
      ["publish", "v0.12.0"],
    ] as const) {
      const world = createWorld({ workflow, branch });

      const result = await retry(world);

      expect(result.code, `${workflow} ${branch}`).toBe(0);
      expect(has(result.printed, `(${workflow}, ${branch})`)).toBe(true);
    }
  });

  it("accepts a run started by hand, and a path that carries a ref after an at sign", async () => {
    const world = createWorld();
    withRun(world, { event: "workflow_dispatch", path: ".github/workflows/publish.yml@refs/tags/v0.12.0" });

    expect((await retry(world)).code).toBe(0);
  });

  it("prints the run id, an address built from the repository and that id, the workflow and the ref, and that it did not wait", async () => {
    const world = createWorld();

    const result = await retry(world);

    expect(has(result.printed, String(RUN_ID))).toBe(true);
    expect(has(result.printed, `https://github.com/cogdepot/mcp-server/actions/runs/${RUN_ID}`)).toBe(true);
    expect(has(result.printed, "publish")).toBe(true);
    expect(has(result.printed, "v0.12.0")).toBe(true);
    expect(has(result.printed, "did not wait for the result")).toBe(true);
  });

  it("says, for a publish, what a re-run repeats and what to do when the npm job refuses old checks, and not for a deploy", async () => {
    const publish = createWorld();
    const deploy = createWorld();
    withRun(deploy, { path: ".github/workflows/deploy.yml@refs/tags/v0.12.0" });

    const published = await retry(publish);
    const deployed = await retry(deploy);

    expect(published.code).toBe(0);
    expect(has(published.printed, "Only the failed jobs, and the jobs that wait for them, run again.")).toBe(true);
    expect(has(published.printed, "start publish.yml by hand from the tag")).toBe(true);
    expect(has(published.printed, "more than an hour ago")).toBe(true);
    expect(deployed.code).toBe(0);
    expect(has(deployed.printed, "by hand from the tag")).toBe(false);
  });

  it("asks for the permissions it needs and no more", async () => {
    const world = createWorld();

    const result = await retry(world);

    expect(result.mint.mock.calls[0]?.[0]).toEqual({ permissions: { actions: "write", contents: "read" } });
    expect(RETRY_PERMISSIONS).toEqual({ actions: "write", contents: "read" });
  });

  it("sends the token as a bearer credential on every request, and prints it nowhere", async () => {
    const world = createWorld();

    const result = await retry(world);

    for (const request of world.world.requests) {
      expect(request.headers.authorization === `Bearer ${result.token}`).toBe(true);
      expect(leaks(`${request.url}${JSON.stringify(request.body)}`, [result.token])).toBe(false);
    }
    expect(leaks(result.printed, [result.token])).toBe(false);
  });
});

describe("bot retry when the re-run call does not go as hoped", () => {
  it("exits 2 when it gets no answer, saying the outcome is unknown and to look at the run's page before trying again", async () => {
    const world = createWorld();
    world.world.intercept = (request) => (request.method === "POST" ? new TypeError("fetch failed") : undefined);

    const result = await retry(world);

    expect(result.code).toBe(2);
    const said = result.err.join("\n");
    expect(has(said, "not known whether the failed jobs were re-run")).toBe(true);
    expect(has(said, `https://github.com/cogdepot/mcp-server/actions/runs/${RUN_ID}`)).toBe(true);
    expect(has(said, "before trying again")).toBe(true);
  });

  it.each([500, 502, 503, 504])("exits 2 on a server error (%i)", async (status) => {
    const world = createWorld();
    world.world.intercept = (request) => (request.method === "POST" ? new Response("{}", { status }) : undefined);

    const result = await retry(world);

    expect(result.code).toBe(2);
    expect(has(result.err.join("\n"), `HTTP ${status}`)).toBe(true);
    expect(has(result.err.join("\n"), "before trying again")).toBe(true);
  });

  it.each([200, 202, 204])("exits 2 on a success that is not the 201 it expects (%i), because it cannot be read as one", async (status) => {
    const world = createWorld();
    world.world.intercept = (request) => (request.method === "POST" ? new Response(status === 204 ? null : "{}", { status }) : undefined);

    const result = await retry(world);

    expect(result.code).toBe(2);
    expect(has(result.err.join("\n"), "before trying again")).toBe(true);
  });

  it.each([403, 404, 409, 422])("exits 1 on a %i, naming the status and saying that as far as GitHub says nothing was re-run", async (status) => {
    const world = createWorld();
    world.world.intercept = (request) => (request.method === "POST" ? new Response("{}", { status }) : undefined);

    const result = await retry(world);

    expect(result.code).toBe(1);
    const said = result.err.join("\n");
    expect(has(said, `HTTP ${status}`)).toBe(true);
    expect(has(said, "nothing was re-run")).toBe(true);
    expect(has(said, "before trying again")).toBe(false);
  });

  it.each([400, 401, 302])("exits 1 on a %i, naming the step and the status", async (status) => {
    const world = createWorld();
    world.world.intercept = (request) => (request.method === "POST" ? new Response("{}", { status }) : undefined);

    const result = await retry(world);

    expect(result.code).toBe(1);
    expect(has(result.err.join("\n"), `re-running the failed jobs failed: HTTP ${status}`)).toBe(true);
  });

  it("never prints what GitHub answered with", async () => {
    const marker = newMarker();
    const world = createWorld();
    world.world.intercept = (request) =>
      request.method === "POST" ? new Response(JSON.stringify({ message: marker }), { status: 403 }) : undefined;

    const result = await retry(world);

    expect(leaks(result.printed, [marker, result.token])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The token and the dispatcher.
// ---------------------------------------------------------------------------

describe("bot retry and its token", () => {
  it.each([
    ["an empty token", ""],
    ["a token of spaces", "   "],
    ["no token", undefined],
    ["a token with a line break", "abc\ndef"],
  ])("refuses to start with %s, before anything reaches GitHub", async (_name, token) => {
    const world = createWorld();
    const err: string[] = [];

    const code = await runRetry({
      args: [String(world.id)],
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
    const refused = await runRetry({
      args: [String(world.id)],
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
    const failed = await runRetry({
      args: [String(world.id)],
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
});

describe("bot retry, through the bot command", () => {
  it("is the retry verb, and gets the dependencies the command was given", async () => {
    const world = createWorld();
    const mint = vi.fn(async () => ({ token: newToken() }));

    const code = await main(["retry", String(world.id)], {
      mint,
      fetch: world.fetch,
      now: () => NOW,
      out: () => undefined,
      fail: () => undefined,
    });

    expect(code).toBe(0);
    expect(mint).toHaveBeenCalledTimes(1);
    expect(world.writes()).toHaveLength(1);
  });

  it("refuses a bad command line without a token", async () => {
    const mint = vi.fn();

    const code = await main(["retry", "https://example.test/1"], { mint, fetch: vi.fn(), fail: () => undefined });

    expect(code).toBe(1);
    expect(mint).not.toHaveBeenCalled();
  });
});
