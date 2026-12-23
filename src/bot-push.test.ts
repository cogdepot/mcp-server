import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it, vi } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so these imports are resolved by vitest and never by tsc.
import * as bot from "../scripts/bot.mjs";
// @ts-expect-error - see above.
import * as botGit from "../scripts/bot-git.mjs";
// @ts-expect-error - see above.
import * as botPush from "../scripts/bot-push.mjs";
// @ts-expect-error - see above.
import { BotTokenError } from "../scripts/bot-token.mjs";

/**
 * `bot push <sha>`.
 *
 * The verb pushes one commit to origin's develop as the release bot, and what has
 * to hold is what it refuses: a sha that is not the local develop, one that would
 * rewrite develop, an origin that is not this repository over https, a token that
 * is empty, and anything else on the command line. Git and the token are mocked
 * throughout, so the arguments and the environment of every git call are plain
 * data to check, and nothing here reaches GitHub.
 */

const { VERBS, isEntryPoint, main, usageText } = bot as {
  VERBS: Record<string, { usage: string; run: (options: Record<string, unknown>) => Promise<number> }>;
  isEntryPoint: (options: { moduleUrl?: string; entry?: string; platform?: string; realpath?: (path: string) => string }) => boolean;
  main: (argv: string[], deps?: Record<string, unknown>) => Promise<number>;
  usageText: () => string;
};
const {
  BotGitError,
  EXIT_DONE,
  EXIT_FAILED,
  EXIT_UNCHECKED,
  ORIGIN_URL,
  TOKEN_USERNAME,
  TOKEN_VARIABLE,
  guardedConfigArguments,
  openGit,
} = botGit as {
  BotGitError: new (message: string) => Error;
  EXIT_DONE: number;
  EXIT_FAILED: number;
  EXIT_UNCHECKED: number;
  ORIGIN_URL: string;
  TOKEN_USERNAME: string;
  TOKEN_VARIABLE: string;
  guardedConfigArguments: (options: { hooksPath: string }) => string[];
  openGit: (options: Record<string, unknown>) => unknown;
};
const { PUSH_PERMISSIONS, SHA_PATTERN, runPush } = botPush as {
  PUSH_PERMISSIONS: Record<string, string>;
  SHA_PATTERN: RegExp;
  runPush: (options: Record<string, unknown>) => Promise<number>;
};

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));

const repositories: string[] = [];
afterAll(() => {
  for (const path of repositories) rmSync(path, { recursive: true, force: true });
});

const newSha = () => randomBytes(20).toString("hex");
const newToken = () => randomBytes(24).toString("base64url");
const leaks = (text: string, secrets: string[]) => secrets.some((secret) => secret !== "" && text.includes(secret));

const HOME = { directory: "/guarded/home", hooks: "/guarded/home/hooks", gitconfig: "/guarded/home/gitconfig" };
const PREFIX = guardedConfigArguments({ hooksPath: HOME.hooks });

// What a developer's machine holds that would name somebody else.
const HOSTILE_ENVIRONMENT = {
  PATH: "kept-path",
  GIT_ASKPASS: "askpass-of-an-ide",
  SSH_ASKPASS: "ssh-askpass",
  GIT_DIR: "elsewhere",
  GIT_SSH_COMMAND: "ssh -i personal-key",
  GIT_CONFIG_COUNT: "1",
  GH_TOKEN: "a-personal-token",
  HOME: "C:\\Users\\someone",
};

interface World {
  develop?: string | null;
  fetchUrls?: string[];
  pushUrls?: string[];
  headers?: number | null;
  headerOutput?: { stdout?: string; stderr?: string };
  remote?: string | null;
  ancestor?: number;
  fetch?: { status?: number | null; stdout?: string; stderr?: string; timedOut?: boolean; notRun?: boolean };
  push?: { status?: number | null; stdout?: string; stderr?: string; timedOut?: boolean; notRun?: boolean };
  notRunAt?: string;
}

interface Call {
  args: string[];
  sub: string[];
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
}

/** A git that answers the commands the verb runs from a description of the repository, and records them. */
function fakeGit(sha: string, world: World = {}) {
  const calls: Call[] = [];
  const remote = world.remote === undefined ? newSha() : world.remote;
  const runner = (args: string[], options: { env: Record<string, string>; cwd: string; timeoutMs: number }) => {
    let index = 0;
    while (args[index] === "-c") index += 2;
    const sub = args.slice(index);
    calls.push({ args, sub, env: options.env, cwd: options.cwd, timeoutMs: options.timeoutMs });
    const ok = (stdout = "") => ({ status: 0, stdout, stderr: "" });
    switch (sub[0]) {
      case "rev-parse": {
        const ref = sub.at(-1) ?? "";
        const value = ref.startsWith("refs/remotes/") ? remote : world.develop === undefined ? sha : world.develop;
        return value === null ? { status: 1, stdout: "", stderr: "" } : ok(`${value}\n`);
      }
      case "remote": {
        const urls = sub.includes("--push") ? (world.pushUrls ?? [ORIGIN_URL]) : (world.fetchUrls ?? [ORIGIN_URL]);
        return ok(urls.length === 0 ? "" : `${urls.join("\n")}\n`);
      }
      case "config":
        return {
          status: world.headers === undefined ? 1 : world.headers,
          stdout: world.headerOutput?.stdout ?? "",
          stderr: world.headerOutput?.stderr ?? "",
        };
      case "fetch":
        return { status: 0, stdout: "", stderr: "", ...world.fetch };
      case "merge-base":
        return { status: world.ancestor ?? 0, stdout: "", stderr: "" };
      case "push":
        return { status: 0, stdout: "", stderr: "", ...world.push };
      default:
        return { status: 1, stdout: "", stderr: `unexpected git ${sub[0]}` };
    }
  };
  const remove = vi.fn();
  const open = () => openGit({ runner, environment: HOSTILE_ENVIRONMENT, repoRoot: "/the/repo", home: HOME, remove });
  return { calls, open, remove };
}

async function push(sha: string, world: World = {}, options: { argv?: string[]; mint?: unknown } = {}) {
  const git = fakeGit(sha, world);
  const token = newToken();
  const mint = options.mint ?? vi.fn(async () => ({ token }));
  const out: string[] = [];
  const err: string[] = [];
  const code = await runPush({
    args: options.argv ?? [sha],
    mint,
    open: git.open,
    out: (line: string) => out.push(line),
    fail: (line: string) => err.push(line),
  });
  return { code, token, mint: mint as ReturnType<typeof vi.fn>, out, err, printed: [...out, ...err].join("\n"), ...git };
}

const subs = (calls: Call[]) => calls.map((call) => call.sub[0]);

// ---------------------------------------------------------------------------
// What is refused before anything else happens.
// ---------------------------------------------------------------------------

describe("bot push refuses a command line it does not understand", () => {
  const sha = newSha();

  it.each([
    ["no argument", []],
    ["two arguments", [sha, sha]],
    ["an option", ["--force", sha]],
    ["an option after the sha", [sha, "--force"]],
    ["a branch name", ["develop"]],
    ["HEAD", ["HEAD"]],
    ["a remote branch", ["origin/develop"]],
    ["an abbreviated sha", [sha.slice(0, 12)]],
    ["a sha one character short", [sha.slice(0, 39)]],
    ["a sha one character long", [`${sha}a`]],
    ["a sha in capitals", [sha.toUpperCase()]],
    ["a sha with a space", [` ${sha.slice(1)}`]],
    ["a sha that is not hex", [`${sha.slice(0, 39)}g`]],
    ["an empty argument", [""]],
    ["a refspec", [`+${sha}:refs/heads/develop`]],
  ])("with %s, before git or a token is touched", async (_name, argv) => {
    const result = await push(sha, {}, { argv });

    expect(result.code).toBe(EXIT_FAILED);
    expect(result.code).toBe(1);
    expect(result.calls).toEqual([]);
    expect(result.mint).not.toHaveBeenCalled();
    expect(result.err.length).toBeGreaterThan(0);
  });

  it("accepts exactly 40 lowercase hex characters", () => {
    expect(SHA_PATTERN.test(sha)).toBe(true);
    expect(SHA_PATTERN.test("0".repeat(40))).toBe(true);
    expect(SHA_PATTERN.test("f".repeat(40))).toBe(true);
    expect(SHA_PATTERN.test(`${sha}\n`)).toBe(false);
  });
});

describe("bot push refuses, without a token, what is not safe to push", () => {
  it("a sha that is not the local develop", async () => {
    const sha = newSha();

    const result = await push(sha, { develop: newSha() });

    expect(result.code).toBe(1);
    expect(subs(result.calls)).toEqual(["rev-parse"]);
    expect(result.mint).not.toHaveBeenCalled();
    expect(result.err.join("\n").includes("not the local develop")).toBe(true);
  });

  it("when there is no local develop at all", async () => {
    const result = await push(newSha(), { develop: null });

    expect(result.code).toBe(1);
    expect(result.mint).not.toHaveBeenCalled();
  });

  it("when git cannot be run", async () => {
    const sha = newSha();
    const runner = vi.fn(() => ({ status: null, stdout: "", stderr: "", notRun: true }));
    const mint = vi.fn();
    const err: string[] = [];

    const code = await runPush({
      args: [sha],
      mint,
      open: () => openGit({ runner, environment: {}, home: HOME, remove: vi.fn() }),
      out: () => undefined,
      fail: (line: string) => err.push(line),
    });

    expect(code).toBe(1);
    expect(err.join("\n").includes("git could not be run")).toBe(true);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(mint).not.toHaveBeenCalled();
  });

  it("when git cannot read the repository, saying what git said and not blaming the sha", async () => {
    const sha = newSha();
    const runner = vi.fn(() => ({ status: 128, stdout: "", stderr: "fatal: detected dubious ownership in repository\n" }));
    const mint = vi.fn();
    const err: string[] = [];

    const code = await runPush({
      args: [sha],
      mint,
      open: () => openGit({ runner, environment: {}, home: HOME, remove: vi.fn() }),
      out: () => undefined,
      fail: (line: string) => err.push(line),
    });

    const said = err.join("\n");
    expect(code).toBe(1);
    expect(runner).toHaveBeenCalledTimes(1);
    expect(mint).not.toHaveBeenCalled();
    expect(said.includes("git could not read the local develop")).toBe(true);
    expect(said.includes("dubious ownership")).toBe(true);
    expect(said.includes("not the local develop")).toBe(false);
  });

  describe("an origin that is not this repository over https", () => {
    const marker = randomBytes(8).toString("hex");

    it.each([
      ["an SSH address, which would use the personal key", ["git@github.com:cogdepot/mcp-server.git"]],
      ["an ssh:// address", ["ssh://git@github.com/cogdepot/mcp-server.git"]],
      ["another repository", ["https://github.com/cogdepot/another.git"]],
      ["another owner", ["https://github.com/elsewhere/mcp-server.git"]],
      ["plain http", ["http://github.com/cogdepot/mcp-server.git"]],
      ["no .git suffix", ["https://github.com/cogdepot/mcp-server"]],
      ["credentials in the address", [`https://someone:${marker}@github.com/cogdepot/mcp-server.git`]],
      ["another host", ["https://example.test/cogdepot/mcp-server.git"]],
      ["two addresses", [ORIGIN_URL, ORIGIN_URL]],
      ["an address and another", [ORIGIN_URL, "https://example.test/x.git"]],
      ["no address", []],
      ["a trailing space", [`${ORIGIN_URL} `]],
    ])("refuses %s as the fetch address", async (_name, fetchUrls) => {
      const sha = newSha();

      const result = await push(sha, { fetchUrls });

      expect(result.code).toBe(1);
      expect(result.mint).not.toHaveBeenCalled();
      expect(subs(result.calls).includes("fetch")).toBe(false);
      expect(subs(result.calls).includes("push")).toBe(false);
      expect(result.err.join("\n").includes("fetch URL")).toBe(true);
      // What it found is not echoed: an address can hold a credential.
      expect(leaks(result.printed, [marker])).toBe(false);
    });

    it.each([
      ["an SSH address", ["git@github.com:cogdepot/mcp-server.git"]],
      ["another repository", ["https://github.com/cogdepot/another.git"]],
      ["credentials in the address", [`https://someone:${marker}@github.com/cogdepot/mcp-server.git`]],
      ["two addresses", [ORIGIN_URL, ORIGIN_URL]],
      ["no address", []],
    ])("refuses %s as the push address, which can differ from the fetch address", async (_name, pushUrls) => {
      const result = await push(newSha(), { pushUrls });

      expect(result.code).toBe(1);
      expect(result.mint).not.toHaveBeenCalled();
      expect(result.err.join("\n").includes("push URL")).toBe(true);
      expect(leaks(result.printed, [marker])).toBe(false);
    });

    it("reads the address after any rewriting, by asking for every fetch and push address of origin", async () => {
      const result = await push(newSha());

      const remotes = result.calls.filter((call) => call.sub[0] === "remote").map((call) => call.sub);
      expect(remotes).toEqual([
        ["remote", "get-url", "--all", "origin"],
        ["remote", "get-url", "--all", "--push", "origin"],
      ]);
    });

    it("accepts the address with the line ending Windows git may print", async () => {
      const result = await push(newSha(), { fetchUrls: [`${ORIGIN_URL}\r`], pushUrls: [`${ORIGIN_URL}\r`] });

      expect(result.code).toBe(0);
    });
  });

  it("a git configured with an http extra header, which would carry another identity past the helper", async () => {
    for (const headers of [0, 2, 128, null]) {
      const result = await push(newSha(), { headers });
      const said = result.err.join("\n");

      expect(result.code).toBe(1);
      expect(result.mint).not.toHaveBeenCalled();
      expect(said.includes("extraHeader")).toBe(true);
      // Found is told apart from a configuration git could not read.
      expect(said.includes("is configured with")).toBe(headers === 0);
      expect(said.includes("could not read git's configuration")).toBe(headers !== 0);
    }
  });

  it("shows why git could not read its configuration, and never a header value it printed", async () => {
    const marker = randomBytes(8).toString("hex");

    const result = await push(newSha(), {
      headers: 3,
      headerOutput: { stdout: `http.extraheader AUTHORIZATION: bearer ${marker}\n`, stderr: "fatal: bad config line 3\n" },
    });

    expect(result.code).toBe(1);
    expect(result.mint).not.toHaveBeenCalled();
    expect(result.err.join("\n").includes("bad config line 3")).toBe(true);
    expect(leaks(result.printed, [marker])).toBe(false);
  });

  it("reads that configuration as the files hold it, without the guard's own options in the way", async () => {
    const result = await push(newSha());

    const config = result.calls.find((call) => call.sub[0] === "config");
    expect(config?.args).toEqual(["config", "--get-regexp", "extraheader$"]);
  });
});

// ---------------------------------------------------------------------------
// The token.
// ---------------------------------------------------------------------------

describe("bot push and its token", () => {
  it("asks for contents and workflows write, and nothing else", async () => {
    const result = await push(newSha());

    expect(result.mint).toHaveBeenCalledTimes(1);
    expect(result.mint.mock.calls[0]?.[0]).toEqual({ permissions: { contents: "write", workflows: "write" } });
    expect(PUSH_PERMISSIONS).toEqual({ contents: "write", workflows: "write" });
  });

  it("asks for it after the checks that need none, and before the first call that reaches GitHub", async () => {
    const order: string[] = [];
    const sha = newSha();
    const git = fakeGit(sha);
    const open = () => {
      const opened = git.open() as { run: (args: string[], options?: Record<string, unknown>) => unknown; close: () => void };
      return {
        run: (args: string[], options?: Record<string, unknown>) => {
          order.push(args[0] ?? "");
          return opened.run(args, options);
        },
        close: () => opened.close(),
      };
    };

    await runPush({
      args: [sha],
      mint: async () => {
        order.push("mint");
        return { token: newToken() };
      },
      open,
      out: () => undefined,
      fail: () => undefined,
    });

    expect(order).toEqual(["rev-parse", "remote", "remote", "config", "mint", "fetch", "rev-parse", "merge-base", "push"]);
  });

  it.each([
    ["an empty token", ""],
    ["a token of spaces", "   "],
    ["no token", undefined],
    ["a token that is null", null],
    ["a token that is not text", 12345],
    ["a token with a line break, which would add lines to the credential", `${newToken()}\nusername=somebody`],
    ["a token with a carriage return", `${newToken()}\r`],
    ["a token with a NUL", `${newToken()}\0`],
  ])("refuses to start with %s", async (_name, token) => {
    const result = await push(newSha(), {}, { mint: vi.fn(async () => ({ token })) });

    expect(result.code).toBe(1);
    expect(subs(result.calls).includes("fetch")).toBe(false);
    expect(subs(result.calls).includes("push")).toBe(false);
    expect(result.err.join("\n").includes("usable token")).toBe(true);
  });

  it("refuses when the mint answers with nothing at all", async () => {
    const result = await push(newSha(), {}, { mint: vi.fn(async () => undefined) });

    expect(result.code).toBe(1);
    expect(subs(result.calls).includes("fetch")).toBe(false);
  });

  it("passes on what the mint says when it refuses, and nothing else when it fails otherwise", async () => {
    const refused = await push(newSha(), {}, {
      mint: vi.fn(async () => {
        throw new BotTokenError("the release App key file .cogdepot/release-app-key.dpapi was not found in your home folder");
      }),
    });
    expect(refused.code).toBe(1);
    expect(refused.err.join("\n").includes("release-app-key.dpapi was not found")).toBe(true);

    const marker = randomBytes(8).toString("hex");
    const other = await push(newSha(), {}, {
      mint: vi.fn(async () => {
        throw new Error(`boom ${marker}`);
      }),
    });
    expect(other.code).toBe(1);
    expect(leaks(other.printed, [marker])).toBe(false);
    expect(subs(other.calls).includes("fetch")).toBe(false);
  });

  it("is in the environment of the fetch and of the push, in the one variable, and in no other call", async () => {
    const result = await push(newSha());

    const withToken = result.calls.filter((call) => TOKEN_VARIABLE in call.env);
    expect(withToken.map((call) => call.sub[0])).toEqual(["fetch", "push"]);
    for (const call of withToken) expect(call.env[TOKEN_VARIABLE] === result.token).toBe(true);
    expect(
      result.calls.some((call) => Object.entries(call.env).some(([name, value]) => value === result.token && name !== TOKEN_VARIABLE)),
    ).toBe(false);
  });

  it("is in no git argument and in nothing the tool prints", async () => {
    const result = await push(newSha());

    expect(leaks(JSON.stringify(result.calls.map((call) => call.args)), [result.token])).toBe(false);
    expect(leaks(result.printed, [result.token])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Git itself.
// ---------------------------------------------------------------------------

describe("every git call of bot push", () => {
  it("starts with the guarded options, except the one that reads the configuration", async () => {
    const result = await push(newSha());

    for (const call of result.calls) {
      if (call.sub[0] === "config") continue;
      expect(call.args.slice(0, PREFIX.length)).toEqual(PREFIX);
    }
  });

  it("clears the inherited helpers before it sets its own, and sets an empty core.askPass", async () => {
    const result = await push(newSha());

    const fetch = result.calls.find((call) => call.sub[0] === "fetch");
    const settings = (fetch?.args ?? []).filter((_arg, index) => index % 2 === 1 && index < PREFIX.length);
    const empty = settings.indexOf("credential.https://github.com.helper=");
    const ours = settings.findIndex((setting) => setting.startsWith("credential.https://github.com.helper=!"));
    expect(empty).toBeGreaterThanOrEqual(0);
    expect(ours).toBeGreaterThan(empty);
    expect(settings.indexOf("credential.helper=")).toBeGreaterThanOrEqual(0);
    expect(settings.indexOf("credential.helper=")).toBeLessThan(ours);
    expect(settings).toContain("core.askPass=");
  });

  it("runs in an environment with no askpass program, no GIT_ variable of the machine's and an empty home", async () => {
    const result = await push(newSha());

    for (const call of result.calls) {
      const names = Object.keys(call.env);
      expect(names.filter((name) => /askpass/i.test(name))).toEqual([]);
      expect(names.filter((name) => /^GIT_/i.test(name)).sort()).toEqual(["GIT_CONFIG_GLOBAL", "GIT_TERMINAL_PROMPT"]);
      expect(call.env.GIT_TERMINAL_PROMPT).toBe("0");
      expect("GH_TOKEN" in call.env).toBe(false);
      expect(call.env.HOME).toBe(HOME.directory);
      expect(call.env.USERPROFILE).toBe(HOME.directory);
      expect(call.env.PATH).toBe("kept-path");
      expect(call.cwd).toBe("/the/repo");
    }
  });

  it("gives every call a timeout, and a long one only to the two that talk to GitHub", async () => {
    const result = await push(newSha());

    for (const call of result.calls) expect(call.timeoutMs).toBeGreaterThan(0);
    const long = result.calls.filter((call) => call.timeoutMs > 60_000).map((call) => call.sub[0]);
    expect(long).toEqual(["fetch", "push"]);
  });

  it("is never told to force: no + and no force flag in any argument", async () => {
    const result = await push(newSha());

    for (const call of result.calls) {
      for (const arg of call.sub) {
        expect(arg.startsWith("+")).toBe(false);
        expect(/^--?(f|force|force-with-lease|force-if-includes|mirror|delete|prune)\b/.test(arg)).toBe(false);
      }
    }
  });

  it("removes its home when it is done, whether it pushed or refused", async () => {
    const pushed = await push(newSha());
    const refused = await push(newSha(), { develop: newSha() });

    expect(pushed.remove).toHaveBeenCalledTimes(1);
    expect(refused.remove).toHaveBeenCalledTimes(1);
  });

  it("stops cleanly when it cannot even prepare a home", async () => {
    const err: string[] = [];

    const code = await runPush({
      args: [newSha()],
      mint: vi.fn(),
      open: () => {
        throw new Error("no temp folder");
      },
      out: () => undefined,
      fail: (line: string) => err.push(line),
    });

    expect(code).toBe(1);
    expect(err.join("\n").includes("clean environment")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// The push.
// ---------------------------------------------------------------------------

describe("bot push, when everything is in order", () => {
  it("fetches origin's develop to its remote-tracking ref, with an explicit refspec and no tags", async () => {
    const result = await push(newSha());

    const fetch = result.calls.find((call) => call.sub[0] === "fetch");
    expect(fetch?.sub).toEqual([
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "origin",
      "refs/heads/develop:refs/remotes/origin/develop",
    ]);
  });

  it("pushes exactly <sha>:refs/heads/develop to origin, as the last thing it does", async () => {
    const sha = newSha();

    const result = await push(sha);

    expect(result.code).toBe(EXIT_DONE);
    expect(result.code).toBe(0);
    const pushes = result.calls.filter((call) => call.sub[0] === "push");
    expect(pushes).toHaveLength(1);
    expect(pushes[0]?.sub).toEqual(["push", "origin", `${sha}:refs/heads/develop`]);
    expect(result.calls.at(-1)?.sub[0]).toBe("push");
    expect(result.out.join("\n").includes(sha)).toBe(true);
  });

  it("compares with the origin/develop it has just fetched, which it asks whether the sha contains", async () => {
    const sha = newSha();
    const remote = newSha();

    const result = await push(sha, { remote });

    const order = subs(result.calls);
    expect(order.indexOf("fetch")).toBeLessThan(order.lastIndexOf("rev-parse"));
    const ancestor = result.calls.find((call) => call.sub[0] === "merge-base");
    expect(ancestor?.sub).toEqual(["merge-base", "--is-ancestor", remote, sha]);
  });

  it("says there is nothing to push, and does not push, when origin's develop is already the sha", async () => {
    const sha = newSha();

    const result = await push(sha, { remote: sha });

    expect(result.code).toBe(0);
    expect(subs(result.calls).includes("push")).toBe(false);
    expect(subs(result.calls).includes("merge-base")).toBe(false);
    expect(result.out.join("\n").includes("nothing to push")).toBe(true);
  });

  it("refuses a sha that does not contain origin's develop, saying a force push is never made", async () => {
    const result = await push(newSha(), { ancestor: 1 });

    expect(result.code).toBe(1);
    expect(subs(result.calls).includes("push")).toBe(false);
    expect(result.err.join("\n").includes("force push is never made")).toBe(true);
  });

  it("refuses when it cannot tell whether the sha contains origin's develop", async () => {
    const result = await push(newSha(), { ancestor: 128 });

    expect(result.code).toBe(1);
    expect(subs(result.calls).includes("push")).toBe(false);
  });

  it("refuses when origin's develop cannot be read after the fetch", async () => {
    for (const remote of [null, "not-a-sha"]) {
      const result = await push(newSha(), { remote });

      expect(result.code).toBe(1);
      expect(subs(result.calls).includes("push")).toBe(false);
    }
  });
});

describe("bot push, when GitHub does not cooperate", () => {
  it("exits 2 and pushes nothing when the fetch times out", async () => {
    const result = await push(newSha(), { fetch: { status: null, timedOut: true } });

    expect(result.code).toBe(EXIT_UNCHECKED);
    expect(result.code).toBe(2);
    expect(subs(result.calls).includes("push")).toBe(false);
    expect(result.err.join("\n").includes("could not check")).toBe(true);
  });

  it("exits 1, shows git's complaint without the token, and pushes nothing when the fetch fails", async () => {
    const token = newToken();
    const basic = Buffer.from(`${TOKEN_USERNAME}:${token}`).toString("base64");
    const sha = newSha();

    const result = await push(sha, {
      fetch: { status: 128, stderr: `fatal: Authentication failed for ${token}\nAuthorization: Basic ${basic}\n` },
    }, { mint: vi.fn(async () => ({ token })) });

    expect(result.code).toBe(1);
    expect(subs(result.calls).includes("push")).toBe(false);
    expect(result.err.join("\n").includes("Authentication failed")).toBe(true);
    expect(leaks(result.printed, [token, basic])).toBe(false);
  });

  it("exits 1 and shows git's reason, without the token, when the push is rejected", async () => {
    const token = newToken();
    const basic = Buffer.from(`${TOKEN_USERNAME}:${token}`).toString("base64");
    const sha = newSha();

    const result = await push(sha, {
      push: { status: 1, stderr: ` ! [remote rejected] ${sha} -> develop (protected branch hook declined)\nerror: ${token} ${basic}\n` },
    }, { mint: vi.fn(async () => ({ token })) });

    expect(result.code).toBe(1);
    expect(result.err.join("\n").includes("remote rejected")).toBe(true);
    expect(leaks(result.printed, [token, basic])).toBe(false);
  });

  it("exits 2 when the push times out, because it cannot be known whether it landed", async () => {
    const result = await push(newSha(), { push: { status: null, timedOut: true } });

    expect(result.code).toBe(2);
    expect(result.err.join("\n").includes("Look at origin's develop")).toBe(true);
  });

  it("shows what git says about a push that went through, without the token", async () => {
    const token = newToken();
    const sha = newSha();

    const result = await push(sha, {
      push: { status: 0, stderr: `To ${ORIGIN_URL}\n   abc..${sha.slice(0, 7)}  ${sha} -> develop ${token}\n` },
    }, { mint: vi.fn(async () => ({ token })) });

    expect(result.code).toBe(0);
    expect(result.out.join("\n").includes("-> develop")).toBe(true);
    expect(leaks(result.printed, [token])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The checks that need no token, against a real repository. The mint stops the
// run before anything that could reach GitHub, so nothing here has a network.
// ---------------------------------------------------------------------------

describe("bot push's local checks, with the real git", () => {
  function repository(configure: (git: (args: string[]) => void) => void = () => undefined) {
    const directory = mkdtempSync(join(tmpdir(), "bot-push-repo-"));
    repositories.push(directory);
    // In a folder of its own, so nobody else can make or change it first.
    const configFolder = mkdtempSync(join(tmpdir(), "bot-push-config-"));
    repositories.push(configFolder);
    const emptyConfig = join(configFolder, "gitconfig");
    writeFileSync(emptyConfig, "");
    // Without the machine's GIT_ variables: a GIT_DIR or GIT_INDEX_FILE exported by a
    // hook would send this setup's init and commit to the real repository.
    const inherited = Object.fromEntries(
      Object.entries(process.env as Record<string, string>).filter(([name]) => !/^GIT_/i.test(name)),
    );
    const git = (args: string[]) => {
      const result = spawnSync("git", args, {
        cwd: directory,
        encoding: "utf8",
        env: { ...inherited, GIT_CONFIG_GLOBAL: emptyConfig.replace(/\\/g, "/") },
      });
      if (result.status !== 0) throw new Error(`git ${args[0]} failed in the test repository`);
      return (result.stdout ?? "").trim();
    };
    git(["init", "--quiet", "-b", "develop"]);
    git(["-c", "commit.gpgsign=false", "-c", "user.name=test", "-c", "user.email=test@example.test", "commit", "--quiet", "--allow-empty", "-m", "x"]);
    git(["remote", "add", "origin", ORIGIN_URL]);
    configure(git);
    return { directory, sha: git(["rev-parse", "HEAD"]) };
  }

  /** Runs the verb on the repository, with a mint that stops it before it could fetch. */
  async function run(directory: string, sha: string) {
    const mint = vi.fn(async () => {
      throw new BotTokenError("stopped here, before GitHub");
    });
    const err: string[] = [];
    const code = await runPush({
      args: [sha],
      mint,
      open: () => openGit({ repoRoot: directory, environment: process.env }),
      out: () => undefined,
      fail: (line: string) => err.push(line),
    });
    return { code, mint, said: err.join("\n") };
  }

  it("passes a repository whose origin is this one, and gets as far as the token", async () => {
    const { directory, sha } = repository();

    const result = await run(directory, sha);

    expect(result.mint).toHaveBeenCalledTimes(1);
    expect(result.said.includes("stopped here, before GitHub")).toBe(true);
  });

  it("refuses a sha that is not the local develop", async () => {
    const { directory } = repository();

    const result = await run(directory, newSha());

    expect(result.mint).not.toHaveBeenCalled();
    expect(result.said.includes("not the local develop")).toBe(true);
  });

  it("refuses an origin that an insteadOf rule sends over SSH, which would use the personal key", async () => {
    const { directory, sha } = repository((git) =>
      git(["config", "url.git@github.com:.insteadOf", "https://github.com/"]),
    );

    const result = await run(directory, sha);

    expect(result.mint).not.toHaveBeenCalled();
    expect(result.said.includes("fetch URL")).toBe(true);
  });

  it("refuses a push address that a pushInsteadOf rule or a pushurl sends elsewhere", async () => {
    for (const configure of [
      (git: (args: string[]) => void) => git(["config", "url.git@github.com:.pushInsteadOf", "https://github.com/"]),
      (git: (args: string[]) => void) => git(["remote", "set-url", "--push", "origin", "git@github.com:cogdepot/mcp-server.git"]),
    ]) {
      const { directory, sha } = repository(configure);

      const result = await run(directory, sha);

      expect(result.mint).not.toHaveBeenCalled();
      expect(result.said.includes("push URL")).toBe(true);
    }
  });

  it("refuses an origin with a second address", async () => {
    const { directory, sha } = repository((git) => git(["remote", "set-url", "--add", "origin", "https://example.test/x.git"]));

    const result = await run(directory, sha);

    expect(result.mint).not.toHaveBeenCalled();
    expect(result.said.includes("fetch URL")).toBe(true);
  });

  it("refuses a repository configured with an http extra header", async () => {
    for (const key of ["http.extraHeader", "http.https://github.com/.extraHeader"]) {
      const { directory, sha } = repository((git) => git(["config", key, "AUTHORIZATION: bearer personal"]));

      const result = await run(directory, sha);

      expect(result.mint).not.toHaveBeenCalled();
      expect(result.said.includes("extraHeader")).toBe(true);
    }
  });
});

// ---------------------------------------------------------------------------
// The dispatcher.
// ---------------------------------------------------------------------------

describe("the bot command", () => {
  it("lists in its usage only verbs that exist, each with its own file", () => {
    const verbs = Object.keys(VERBS);

    // The file each verb lives in: `release` is in the promotion module.
    const files: Record<string, string> = {
      push: "bot-push.mjs",
      release: "bot-promote.mjs",
      production: "bot-production.mjs",
      retry: "bot-retry.mjs",
    };
    expect(verbs).toEqual(Object.keys(files));
    for (const verb of verbs) {
      expect(existsSync(join(repositoryRoot, "scripts", files[verb] ?? "missing"))).toBe(true);
      expect(usageText().includes(`  ${VERBS[verb]?.usage}`)).toBe(true);
    }
    const listed = usageText().split("\n").slice(1);
    expect(listed).toHaveLength(verbs.length);
  });

  it("refuses no verb and an unknown one, with the usage, and exits 1", async () => {
    for (const argv of [[], ["frob"], ["PUSH"], ["Release"], ["Production"], ["deploy"], ["__proto__"], ["constructor"], ["toString"]]) {
      const err: string[] = [];
      // Should one of these names become a verb, it still gets no real token or git.
      const mint = vi.fn(async () => {
        throw new Error("a refused verb asked for a token");
      });
      const open = vi.fn(() => {
        throw new Error("a refused verb opened git");
      });

      const code = await main(argv, { mint, open, fail: (line: string) => err.push(line) });

      expect(code).toBe(1);
      expect(err.join("\n").includes("usage: npm run bot")).toBe(true);
      expect(mint).not.toHaveBeenCalled();
      expect(open).not.toHaveBeenCalled();
    }
  });

  it("hands the rest of the command line to the verb, with the dependencies it was given", async () => {
    const sha = newSha();
    const git = fakeGit(sha);
    const mint = vi.fn(async () => ({ token: newToken() }));
    const out: string[] = [];

    const code = await main(["push", sha], { mint, open: git.open, out: (line: string) => out.push(line), fail: () => undefined });

    expect(code).toBe(0);
    expect(mint).toHaveBeenCalledTimes(1);
    expect(out.join("\n").includes(sha)).toBe(true);
  });

  it("refuses extra arguments to a verb that exists", async () => {
    const sha = newSha();
    const git = fakeGit(sha);

    const code = await main(["push", sha, "extra"], { mint: vi.fn(), open: git.open, fail: () => undefined });

    expect(code).toBe(1);
    expect(git.calls).toEqual([]);
  });

  it("is a package script, and nothing else in package.json runs it", () => {
    const manifest = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as { scripts: Record<string, string> };

    expect(manifest.scripts.bot).toBe("node scripts/bot.mjs");
    // A push is made only when somebody asks for one: no other script, `verify`,
    // `prepublishOnly` and the lifecycle scripts included, starts the tool.
    const starters = Object.entries(manifest.scripts)
      .filter(([name, command]) => name !== "bot" && /\bbot(-[a-z]+)?\.mjs\b|\brun\s+bot\b/.test(command))
      .map(([name]) => name);
    expect(starters).toEqual([]);
  });
});

describe("telling whether bot.mjs is the script node was started with", () => {
  const identity = (path: string) => path;

  it("is, for the same file", () => {
    expect(
      isEntryPoint({ moduleUrl: "file:///repo/scripts/bot.mjs", entry: "/repo/scripts/bot.mjs", platform: "linux", realpath: identity }),
    ).toBe(true);
  });

  it("is not, for another file, or when node was started with no script", () => {
    const base = { moduleUrl: "file:///repo/scripts/bot.mjs", platform: "linux", realpath: identity };

    expect(isEntryPoint({ ...base, entry: "/repo/scripts/bot-push.mjs" })).toBe(false);
    expect(isEntryPoint({ ...base, entry: "/repo/scripts/Bot.mjs" })).toBe(false);
    expect(isEntryPoint({ ...base, entry: "" })).toBe(false);
    expect(isEntryPoint({ ...base, entry: undefined })).toBe(false);
  });

  it("follows a symbolic link to the real file", () => {
    const realpath = (path: string) => (path === "/link/bot.mjs" ? "/repo/scripts/bot.mjs" : path);

    expect(isEntryPoint({ moduleUrl: "file:///repo/scripts/bot.mjs", entry: "/link/bot.mjs", platform: "linux", realpath })).toBe(true);
  });

  it("falls back to the paths as given when one cannot be resolved", () => {
    const realpath = () => {
      throw new Error("ENOENT");
    };

    expect(isEntryPoint({ moduleUrl: "file:///repo/scripts/bot.mjs", entry: "/repo/scripts/bot.mjs", platform: "linux", realpath })).toBe(true);
    expect(isEntryPoint({ moduleUrl: "file:///repo/scripts/bot.mjs", entry: "/repo/other.mjs", platform: "linux", realpath })).toBe(false);
  });

  describe("with Windows paths", () => {
    const moduleUrl = "file:///C:/Users/someone/repo/scripts/bot.mjs";

    it.each([
      ["backslashes, as node reports them", "C:\\Users\\someone\\repo\\scripts\\bot.mjs"],
      ["forward slashes", "C:/Users/someone/repo/scripts/bot.mjs"],
      ["another case, which Windows does not tell apart", "c:\\users\\SOMEONE\\Repo\\Scripts\\BOT.MJS"],
      ["a path with dot segments", "C:\\Users\\someone\\repo\\scripts\\..\\scripts\\bot.mjs"],
    ])("is the same file spelled with %s", (_name, entry) => {
      expect(isEntryPoint({ moduleUrl, entry, platform: "win32", realpath: identity })).toBe(true);
    });

    it.each([
      ["another file", "C:\\Users\\someone\\repo\\scripts\\bot-push.mjs"],
      ["another drive", "D:\\Users\\someone\\repo\\scripts\\bot.mjs"],
      ["another folder", "C:\\Users\\someone\\other\\scripts\\bot.mjs"],
    ])("is not %s", (_name, entry) => {
      expect(isEntryPoint({ moduleUrl, entry, platform: "win32", realpath: identity })).toBe(false);
    });
  });

  it("does nothing when imported, and runs when started", () => {
    const imported = spawnSync(
      process.execPath,
      ["--input-type=module", "-e", "const bot = await import('./scripts/bot.mjs'); console.log(typeof bot.main)"],
      { cwd: repositoryRoot, encoding: "utf8", timeout: 60_000 },
    );

    expect(imported.status).toBe(0);
    expect(imported.stdout.trim()).toBe("function");
    expect(imported.stderr).toBe("");

    // No verb, so nothing is asked of git, a token or GitHub: it only prints its usage.
    const started = spawnSync(process.execPath, [join(repositoryRoot, "scripts", "bot.mjs")], {
      cwd: repositoryRoot,
      encoding: "utf8",
      timeout: 60_000,
    });
    expect(started.status).toBe(1);
    expect(started.stderr.includes("usage: npm run bot")).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Which git, and the token's end.
// ---------------------------------------------------------------------------

describe("bot push when git cannot be resolved", () => {
  it("says so in the resolver's own plain words, runs nothing and asks for no token", async () => {
    const mint = vi.fn();
    const err: string[] = [];

    const code = await runPush({
      args: [newSha()],
      mint,
      open: () => {
        throw new BotGitError("git was not found, so nothing was run. It is looked for only in a few places.");
      },
      out: () => undefined,
      fail: (line: string) => err.push(line),
    });

    expect(code).toBe(EXIT_FAILED);
    expect(err).toEqual(["bot: git was not found, so nothing was run. It is looked for only in a few places."]);
    expect(mint).not.toHaveBeenCalled();
  });

  it("keeps the old generic words for any other failure to open git, and never prints what it threw", async () => {
    const marker = randomBytes(8).toString("hex");
    const err: string[] = [];

    const code = await runPush({
      args: [newSha()],
      mint: vi.fn(),
      open: () => {
        throw new Error(marker);
      },
      out: () => undefined,
      fail: (line: string) => err.push(line),
    });

    expect(code).toBe(EXIT_FAILED);
    expect(err).toEqual(["bot: could not prepare a clean environment to run git in."]);
  });

  it("refuses with the real resolver when PATH holds nothing but a dot, an empty entry and the repository", async () => {
    const folder = mkdtempSync(join(tmpdir(), "bot-push-nogit-"));
    repositories.push(folder);
    const err: string[] = [];
    const mint = vi.fn();

    const code = await runPush({
      args: [newSha()],
      mint,
      gitOptions: { repoRoot: folder, environment: { PATH: ["", ".", folder].join(process.platform === "win32" ? ";" : ":") } },
      out: () => undefined,
      fail: (line: string) => err.push(line),
    });

    expect(code).toBe(EXIT_FAILED);
    expect(err.join("\n")).toContain("git was not found, so nothing was run");
    expect(mint).not.toHaveBeenCalled();
  });
});

describe("bot push and the end of its token", () => {
  /** A mint whose token can be revoked, recording when, and how many git calls had been made by then. */
  function revocable(options: { result?: unknown; throws?: boolean; token?: unknown; expiresAt?: string } = {}) {
    const token = options.token === undefined ? newToken() : options.token;
    const when: number[] = [];
    const calls: { current: Call[] } = { current: [] };
    const revoke = vi.fn(async () => {
      when.push(calls.current.length);
      if (options.throws) throw new Error("revoke blew up");
      return options.result ?? { revoked: true };
    });
    const mint = vi.fn(async () => ({ token, expiresAt: options.expiresAt, revoke }));
    return { token, revoke, mint, when, calls };
  }

  async function pushWith(world: World, token: ReturnType<typeof revocable>) {
    const sha = newSha();
    const git = fakeGit(sha, world);
    token.calls.current = git.calls;
    const out: string[] = [];
    const err: string[] = [];
    const code = await runPush({
      args: [sha],
      mint: token.mint,
      open: git.open,
      out: (line: string) => out.push(line),
      fail: (line: string) => err.push(line),
    });
    return { code, out, err, printed: [...out, ...err].join("\n"), ...git };
  }

  it("is revoked once the push is done, after the last git call, and nothing is said about it", async () => {
    const token = revocable();

    const result = await pushWith({}, token);

    expect(result.code).toBe(EXIT_DONE);
    expect(token.revoke).toHaveBeenCalledTimes(1);
    expect(token.when).toEqual([result.calls.length]);
    expect(subs(result.calls).at(-1)).toBe("push");
    expect(result.err).toEqual([]);
  });

  it.each([
    ["the fetch fails", { fetch: { status: 128, stderr: "fatal: no" } }, EXIT_FAILED],
    ["the fetch times out", { fetch: { status: null, timedOut: true } }, EXIT_UNCHECKED],
    ["origin's develop is the sha already", {}, EXIT_DONE],
    ["the sha does not contain origin's develop", { ancestor: 1 }, EXIT_FAILED],
    ["git cannot tell whether it does", { ancestor: 128 }, EXIT_FAILED],
    ["the push fails", { push: { status: 1, stderr: "rejected" } }, EXIT_FAILED],
    ["the push times out", { push: { status: null, timedOut: true } }, EXIT_UNCHECKED],
  ])("is revoked when %s, and the exit code is the one it would have been", async (name, world: World, expected) => {
    const token = revocable();
    const sha = newSha();
    // origin's develop is the sha already for the one case that says so.
    const arranged = name === "origin's develop is the sha already" ? { ...world, remote: sha, develop: sha } : world;
    const git = fakeGit(sha, arranged);
    token.calls.current = git.calls;
    const err: string[] = [];

    const code = await runPush({ args: [sha], mint: token.mint, open: git.open, out: () => undefined, fail: (line: string) => err.push(line) });

    expect(code).toBe(expected);
    expect(token.revoke).toHaveBeenCalledTimes(1);
    expect(token.when).toEqual([git.calls.length]);
  });

  it.each([
    ["an empty token", ""],
    ["a token with a line break", `${newToken()}\nusername=somebody`],
  ])("is still handed to be revoked when it is refused as unusable: %s", async (_name, value) => {
    const token = revocable({ token: value });

    const result = await pushWith({}, token);

    expect(result.code).toBe(EXIT_FAILED);
    expect(token.revoke).toHaveBeenCalledTimes(1);
    expect(subs(result.calls).includes("fetch")).toBe(false);
  });

  it("is never asked for, so never revoked, when a check that needs none refuses first", async () => {
    const token = revocable();

    const result = await pushWith({ develop: newSha() }, token);

    expect(result.code).toBe(EXIT_FAILED);
    expect(token.mint).not.toHaveBeenCalled();
    expect(token.revoke).not.toHaveBeenCalled();
  });

  it("is reported when it cannot be revoked, with when it expires and without the token, and the exit code stays what it was", async () => {
    const token = revocable({ result: { revoked: false, reason: "HTTP 500" }, expiresAt: "2026-12-22T13:00:00Z" });

    const done = await pushWith({}, token);
    const failed = await pushWith({ push: { status: 1, stderr: "rejected" } }, revocable({ result: { revoked: false, reason: "no answer" } }));

    expect(done.code).toBe(EXIT_DONE);
    expect(done.err).toEqual([
      "bot: the installation token could not be revoked (HTTP 500), so it stays valid until it expires, at 2026-12-22T13:00:00Z.",
    ]);
    expect(leaks(done.printed, [String(token.token)])).toBe(false);
    expect(failed.code).toBe(EXIT_FAILED);
    expect(failed.err.at(-1)).toContain("could not be revoked (no answer)");
  });

  it("is reported, and nothing more, when revoking throws", async () => {
    const token = revocable({ throws: true });

    const result = await pushWith({}, token);

    expect(result.code).toBe(EXIT_DONE);
    expect(result.err).toHaveLength(1);
    expect(result.err[0]).toContain("could not be revoked");
    expect(leaks(result.printed, ["revoke blew up", String(token.token)])).toBe(false);
  });
});
