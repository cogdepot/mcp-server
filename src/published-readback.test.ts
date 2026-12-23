import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative } from "node:path";
import { fileURLToPath } from "node:url";

import { afterEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so this import is resolved by vitest and never by tsc;
// importing the mechanism itself is the point, so what these tests pin is what
// scripts/verify-published.mjs actually runs.
import * as readback from "../scripts/published-readback.mjs";

/**
 * What the published read-back runs, decides and exits with.
 *
 * It exists because `npx` run from a checkout of the release treats an exact
 * `name@version` as the checkout's own package, finds it "installed" and finds
 * no command: every exact try exited 127 whatever npm served, and a fallback to
 * `name@latest` hid that by answering with a different version. These tests pin
 * the three things that closed it - the folder the command runs in, the one spec
 * it ever asks for, and the three exit codes - without `npx` or the network.
 */

interface Surfaces {
  tools: Array<{
    name: string;
    description?: string;
    inputSchema?: { properties?: Record<string, { enum?: string[] }>; required?: string[] };
  }>;
  serverInfo?: { version?: string };
}

interface Prepared {
  command: string;
  args: string[];
  cwd: string;
  env: Record<string, string>;
  shell: boolean;
}

const {
  ATTEMPTS,
  EXIT_OK,
  EXIT_UNREACHED,
  EXIT_WRONG,
  EXPECTED_BINDINGS,
  MAX_WAIT_MINUTES,
  PACKAGE,
  RETRY_WAIT_MS,
  exactSpec,
  exitedBeforeAnswering,
  parseReadbackArguments,
  prepareReadback,
  removeFolder,
  runFromArguments,
  runReadback,
} = readback as {
  ATTEMPTS: number;
  EXIT_OK: number;
  EXIT_UNREACHED: number;
  EXIT_WRONG: number;
  EXPECTED_BINDINGS: string[];
  MAX_WAIT_MINUTES: number;
  PACKAGE: string;
  RETRY_WAIT_MS: number;
  exactSpec: (version: unknown) => string;
  exitedBeforeAnswering: (ending: { code?: number | null; signal?: string | null; stderr?: string }) => Error;
  parseReadbackArguments: (
    argv: string[],
  ) => { ok: true; version: string | undefined; waitMinutes: number } | { ok: false; message: string };
  prepareReadback: (
    spec: string,
    options?: { platform?: string; env?: Record<string, string>; parentDir?: string; repoRoot?: string },
  ) => Prepared;
  removeFolder: (
    folder: string,
    options?: {
      remove?: (path: string) => Promise<void>;
      sleep?: (ms: number) => Promise<void>;
      retries?: number;
      delayMs?: number;
      note?: (line: string) => void;
    },
  ) => Promise<boolean>;
  runReadback: (options: ReadbackOptions & { version: string; waitMinutes?: number }) => Promise<number>;
  runFromArguments: (options: ReadbackOptions & { argv: string[]; defaultVersion?: () => string }) => Promise<number>;
};

interface ReadbackOptions {
  tryOnce: (spec: string) => Promise<Surfaces>;
  awaitNpm?: (request: { version: string; boundMs: number; out: (line: string) => void }) => Promise<NpmAnswer>;
  sleep?: (ms: number) => Promise<void>;
  attempts?: number;
  waitMs?: number;
  out?: (line: string) => void;
  fail?: (line: string) => void;
}

interface NpmAnswer {
  served: boolean;
  missing: string[];
}

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const ownVersion = (JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as { version: string })
  .version;

const createdFolders: string[] = [];
afterEach(() => {
  for (const folder of createdFolders.splice(0)) rmSync(folder, { recursive: true, force: true });
});

function prepared(spec: string, options?: Parameters<typeof prepareReadback>[1]): Prepared {
  const run = prepareReadback(spec, options);
  // afterEach removes what is recorded here, recursively. A regression that
  // handed back the temp folder itself must fail this check, not be deleted.
  expect(basename(run.cwd)).toMatch(/^cogdepot-readback-/);
  createdFolders.push(run.cwd);
  return run;
}

/** What a correct package answers with, for the version asked about. */
function goodSurfaces(version: string): Surfaces {
  return {
    serverInfo: { version },
    tools: [
      {
        name: "cogdepot_update_profile",
        inputSchema: {
          properties: {
            route_protocol_binding: { enum: [...EXPECTED_BINDINGS] },
            agent_card_url: {},
          },
          required: ["deal_route", "contact_name", "contact_email"],
        },
      },
      {
        name: "cogdepot_get_deal",
        description: "Returns counterparty_interface and counterparty_agent_card_url for the deal.",
      },
    ],
  };
}

function recorder() {
  const lines: string[] = [];
  const errors: string[] = [];
  return { lines, errors, out: (line: string) => lines.push(line), fail: (line: string) => errors.push(line) };
}

describe("the folder the read-back runs in", () => {
  it("exists, is empty and lies outside the repository", () => {
    const run = prepared(exactSpec(ownVersion));

    expect(existsSync(run.cwd)).toBe(true);
    expect(readdirSync(run.cwd)).toEqual([]);

    const fromRepository = relative(realpathSync.native(repositoryRoot), realpathSync.native(run.cwd));
    expect(fromRepository.startsWith("..") || isAbsolute(fromRepository)).toBe(true);
  });

  it("holds no package.json, so the exact spec cannot match a package in the current folder", () => {
    const run = prepared(exactSpec(ownVersion));

    expect(existsSync(join(run.cwd, "package.json"))).toBe(false);
  });

  it("is a new folder for every try", () => {
    const first = prepared(exactSpec(ownVersion));
    const second = prepared(exactSpec(ownVersion));

    expect(first.cwd).not.toBe(second.cwd);
  });

  it("refuses a parent inside the repository, and creates nothing there", () => {
    const parent = join(repositoryRoot, "scripts");
    const before = readdirSync(parent);

    // Recorded if it is ever made, so a guard that regresses fails this test
    // without also leaving a folder behind in the checkout.
    expect(() => createdFolders.push(prepareReadback(exactSpec(ownVersion), { parentDir: parent }).cwd)).toThrow(
      /outside the repository/,
    );
    expect(readdirSync(parent)).toEqual(before);
  });

  it("accepts a parent whose name merely begins with the repository's, which is not inside it", () => {
    const base = mkdtempSync(join(tmpdir(), "readback-parent-"));
    createdFolders.push(base);
    const fakeRepository = join(base, "mcp-server");
    const sibling = join(base, "mcp-server-other");
    mkdirSync(fakeRepository);
    mkdirSync(sibling);

    const run = prepared(exactSpec(ownVersion), { parentDir: sibling, repoRoot: fakeRepository });

    expect(run.cwd.startsWith(realpathSync.native(sibling))).toBe(true);
  });

  it("refuses a parent inside the repository even when its name begins with two dots", () => {
    const base = mkdtempSync(join(tmpdir(), "readback-parent-"));
    createdFolders.push(base);
    const fakeRepository = join(base, "mcp-server");
    const dotted = join(fakeRepository, "..tmp");
    mkdirSync(dotted, { recursive: true });

    expect(() => prepareReadback(exactSpec(ownVersion), { parentDir: dotted, repoRoot: fakeRepository })).toThrow(
      /outside the repository/,
    );
    expect(readdirSync(dotted)).toEqual([]);
  });
});

describe("the command the read-back runs", () => {
  it("is npx, with the exact spec and nothing else to request", () => {
    const spec = exactSpec(ownVersion);
    const run = prepared(spec);

    expect(run.command).toBe("npx");
    expect(run.args).toEqual(["-y", `${PACKAGE}@${ownVersion}`]);
    expect(run.args.join(" ")).not.toContain("latest");
  });

  it("goes through a shell on Windows and nowhere else", () => {
    expect(prepared(exactSpec(ownVersion), { platform: "win32" }).shell).toBe(true);
    expect(prepared(exactSpec(ownVersion), { platform: "linux" }).shell).toBe(false);
    expect(prepared(exactSpec(ownVersion), { platform: "darwin" }).shell).toBe(false);
  });

  it("keeps the inherited environment, strips COGDEPOT_ and never forwards an inherited key", () => {
    const inheritedKey = `inherited-${randomBytes(8).toString("hex")}`;
    const run = prepared(exactSpec(ownVersion), {
      env: {
        PATH: "kept-path",
        APPDATA: "kept-appdata",
        COGDEPOT_API_BASE_URL: "https://staging.example.test",
        COGDEPOT_API_KEY: inheritedKey,
      },
    });

    expect(run.env.PATH).toBe("kept-path");
    expect(run.env.APPDATA).toBe("kept-appdata");
    expect(run.env.COGDEPOT_API_BASE_URL).toBeUndefined();
    // Set, because the keyed tools are not advertised without one - but not the caller's.
    expect(typeof run.env.COGDEPOT_API_KEY).toBe("string");
    expect(run.env.COGDEPOT_API_KEY).not.toBe(inheritedKey);
  });
});

describe("what the read-back's child is handed", () => {
  // The child runs whatever dependencies npx resolves, in a job that holds an OIDC
  // permission. None of these values are real: each is generated here.
  const secret = () => `generated-${randomBytes(8).toString("hex")}`;

  it("drops every ACTIONS_ name and the four tokens, whatever their case", () => {
    const dropped = [
      "ACTIONS_ID_TOKEN_REQUEST_URL",
      "ACTIONS_ID_TOKEN_REQUEST_TOKEN",
      "ACTIONS_RUNTIME_TOKEN",
      "ACTIONS_CACHE_URL",
      "actions_runtime_url",
      "Actions_Result_Url",
      "GITHUB_TOKEN",
      "github_token",
      "GH_TOKEN",
      "Gh_Token",
      "NODE_AUTH_TOKEN",
      "node_auth_token",
      "NPM_TOKEN",
      "Npm_Token",
      "COGDEPOT_API_BASE_URL",
      "Cogdepot_Anything",
    ];
    const values = Object.fromEntries(dropped.map((name) => [name, secret()]));

    const run = prepared(exactSpec(ownVersion), { env: { ...values, PATH: "kept-path" } });

    for (const name of dropped) expect(Object.keys(run.env)).not.toContain(name);
    for (const value of Object.values(values)) expect(Object.values(run.env)).not.toContain(value);
    expect(run.env.PATH).toBe("kept-path");
  });

  it("keeps names that only resemble them, so the child can still run", () => {
    const kept = {
      PATH: "kept-path",
      HOME: "kept-home",
      APPDATA: "kept-appdata",
      GITHUB_REF: "refs/tags/v0.12.0",
      GITHUB_ACTIONS: "true",
      MY_ACTIONS_TOKEN: "kept-lookalike",
      ACTIONS: "kept-bare-name",
      NPM_TOKEN_FILE: "kept-lookalike-too",
    };

    const run = prepared(exactSpec(ownVersion), { env: kept });

    for (const [name, value] of Object.entries(kept)) expect(run.env[name]).toBe(value);
  });

  it("still sets its own placeholder key after dropping every inherited one", () => {
    const inherited = secret();

    const run = prepared(exactSpec(ownVersion), { env: { COGDEPOT_API_KEY: inherited, cogdepot_api_key: inherited } });

    const keyNames = Object.keys(run.env).filter((name) => name.toUpperCase() === "COGDEPOT_API_KEY");
    expect(keyNames).toEqual(["COGDEPOT_API_KEY"]);
    expect(run.env.COGDEPOT_API_KEY).not.toBe(inherited);
  });
});

describe("the spec", () => {
  it.each(["0.11.0", "1.0.0", "10.20.30", "1.0.0-rc.1", "2.0.0-beta"])("accepts %s", (version) => {
    expect(exactSpec(version)).toBe(`${PACKAGE}@${version}`);
  });

  it.each([
    "latest",
    "",
    "1.2",
    "^1.0.0",
    "v1.0.0",
    "0.7.0 & echo pwned",
    "0.7.0;ls",
    "1.0.0 --registry=https://example.test",
    undefined,
    7,
  ])("refuses %j", (version) => {
    expect(() => exactSpec(version)).toThrow(/not a version to read back/);
  });
});

describe("removing a try's folder", () => {
  it("removes a real folder", async () => {
    const folder = mkdtempSync(join(tmpdir(), "readback-remove-"));
    createdFolders.push(folder);

    expect(await removeFolder(folder)).toBe(true);
    expect(existsSync(folder)).toBe(false);
  });

  it("is content when the folder is already gone", async () => {
    expect(await removeFolder(join(tmpdir(), `readback-gone-${randomBytes(6).toString("hex")}`))).toBe(true);
  });

  it("retries a busy folder and succeeds once it is released", async () => {
    const busy = Object.assign(new Error("resource busy"), { code: "EBUSY" });
    const remove = vi.fn().mockRejectedValueOnce(busy).mockRejectedValueOnce(busy).mockResolvedValue(undefined);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const note = vi.fn();

    expect(await removeFolder("some-folder", { remove, sleep, delayMs: 7, note })).toBe(true);
    expect(remove).toHaveBeenCalledTimes(3);
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(7);
    expect(note).not.toHaveBeenCalled();
  });

  it("leaves a folder that stays busy, with a note naming it but not its path, and does not throw", async () => {
    const busy = Object.assign(new Error("resource busy"), { code: "EBUSY" });
    const remove = vi.fn().mockRejectedValue(busy);
    const sleep = vi.fn().mockResolvedValue(undefined);
    const note = vi.fn();
    const folder = join(tmpdir(), "cogdepot-readback-stuck");

    expect(await removeFolder(folder, { remove, sleep, retries: 3, note })).toBe(false);
    expect(remove).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledTimes(3);
    expect(note).toHaveBeenCalledTimes(1);
    const line = String(note.mock.calls[0]?.[0]);
    expect(line).toContain("cogdepot-readback-stuck");
    expect(line).toContain("EBUSY");
    expect(line).not.toContain(tmpdir());
  });

  it("names the message when a refusal carries no code, and a bare value when it is not an error", async () => {
    const note = vi.fn();
    const sleep = vi.fn().mockResolvedValue(undefined);

    await removeFolder("f", { remove: () => Promise.reject(new Error("no code")), sleep, retries: 0, note });
    await removeFolder("f", { remove: () => Promise.reject("plain string"), sleep, retries: 0, note });

    expect(String(note.mock.calls[0]?.[0])).toContain("no code");
    expect(String(note.mock.calls[1]?.[0])).toContain("plain string");
  });
});

describe("the read-back's exit code", () => {
  const sleep = () => Promise.resolve();

  it("is 0 when the exact version answers and passes every check", async () => {
    const specs: string[] = [];
    const sleeper = vi.fn(sleep);
    const log = recorder();

    const code = await runReadback({
      version: "0.12.0",
      tryOnce: (spec) => {
        specs.push(spec);
        return Promise.resolve(goodSurfaces("0.12.0"));
      },
      sleep: sleeper,
      ...log,
    });

    expect(code).toBe(EXIT_OK);
    expect(code).toBe(0);
    expect(specs).toEqual([`${PACKAGE}@0.12.0`]);
    expect(sleeper).not.toHaveBeenCalled();
    expect(log.lines.filter((line) => line.includes("FAIL"))).toEqual([]);
    expect(log.lines.at(-1)).toContain("verify-published: OK");
    expect(log.errors).toEqual([]);
  });

  it("is 0 when a later try answers, after waiting between the tries and never asking for another spec", async () => {
    const specs: string[] = [];
    const sleeper = vi.fn(sleep);
    const log = recorder();

    const code = await runReadback({
      version: "0.12.0",
      tryOnce: (spec) => {
        specs.push(spec);
        return specs.length < ATTEMPTS
          ? Promise.reject(new Error("exited 127 before answering"))
          : Promise.resolve(goodSurfaces("0.12.0"));
      },
      sleep: sleeper,
      ...log,
    });

    expect(code).toBe(0);
    expect(specs).toHaveLength(ATTEMPTS);
    expect(new Set(specs)).toEqual(new Set([`${PACKAGE}@0.12.0`]));
    expect(sleeper).toHaveBeenCalledTimes(ATTEMPTS - 1);
    expect(sleeper).toHaveBeenCalledWith(RETRY_WAIT_MS);
    expect(log.lines.some((line) => line.includes("attempt 1: exited 127"))).toBe(true);
  });

  it("is 1 when it answers with a different version, the case a latest fallback used to pass off", async () => {
    const specs: string[] = [];
    const log = recorder();

    const code = await runReadback({
      version: "0.12.0",
      tryOnce: (spec) => {
        specs.push(spec);
        return Promise.resolve(goodSurfaces("0.11.0"));
      },
      sleep,
      ...log,
    });

    expect(code).toBe(EXIT_WRONG);
    expect(code).toBe(1);
    expect(specs).toEqual([`${PACKAGE}@0.12.0`]);
    expect(log.lines.some((line) => line.startsWith("  FAIL  the package reports its own version as 0.12.0 (got 0.11.0)"))).toBe(
      true,
    );
    expect(log.errors.join("\n")).toContain("1 thing(s) the published package does not do");
  });

  const wrongSurfaces: Array<[string, (surfaces: Surfaces) => void, string]> = [
    ["no reported version", (s) => delete s.serverInfo, "got nothing"],
    ["no profile tool", (s) => (s.tools = s.tools.filter((t) => t.name !== "cogdepot_update_profile")), "cogdepot_update_profile is advertised"],
    [
      "no route_protocol_binding",
      (s) => delete s.tools[0]?.inputSchema?.properties?.route_protocol_binding,
      "advertises route_protocol_binding",
    ],
    ["no agent_card_url", (s) => delete s.tools[0]?.inputSchema?.properties?.agent_card_url, "advertises agent_card_url"],
    [
      "a different binding enum",
      (s) => {
        const binding = s.tools[0]?.inputSchema?.properties?.route_protocol_binding;
        if (binding) binding.enum = ["JSONRPC"];
      },
      "the published binding enum is the three the API accepts",
    ],
    [
      "a field that became required",
      (s) => s.tools[0]?.inputSchema?.required?.push("agent_card_url"),
      "the published required list is unchanged",
    ],
    ["no counterparty_interface", (s) => delete s.tools[1]?.description, "cogdepot_get_deal names counterparty_interface"],
    [
      "no counterparty_agent_card_url",
      (s) => {
        const deal = s.tools[1];
        if (deal) deal.description = "Returns counterparty_interface only.";
      },
      "cogdepot_get_deal names counterparty_agent_card_url",
    ],
  ];

  it.each(wrongSurfaces)("is 1 for %s, and says which check failed", async (_name, damage, expected) => {
    const surfaces = goodSurfaces("0.12.0");
    damage(surfaces);
    const log = recorder();

    const code = await runReadback({ version: "0.12.0", tryOnce: () => Promise.resolve(surfaces), sleep, ...log });

    expect(code).toBe(1);
    expect(log.lines.filter((line) => line.startsWith("  FAIL")).join("\n")).toContain(expected);
  });

  it("is 1 for a package that advertises no tools at all", async () => {
    const log = recorder();

    const code = await runReadback({
      version: "0.12.0",
      tryOnce: () => Promise.resolve({ serverInfo: { version: "0.12.0" } } as Surfaces),
      sleep,
      ...log,
    });

    expect(code).toBe(1);
    expect(log.lines.some((line) => line.includes("cogdepot_update_profile is advertised"))).toBe(true);
  });

  it("is 2 when it never answers in three tries, and says nothing was proven", async () => {
    const specs: string[] = [];
    const sleeper = vi.fn(sleep);
    const log = recorder();

    const code = await runReadback({
      version: "0.12.0",
      tryOnce: (spec) => {
        specs.push(spec);
        return Promise.reject(new Error("exited 127 before answering"));
      },
      sleep: sleeper,
      ...log,
    });

    expect(code).toBe(EXIT_UNREACHED);
    expect(code).toBe(2);
    expect(ATTEMPTS).toBe(3);
    expect(specs).toEqual(Array(3).fill(`${PACKAGE}@0.12.0`));
    // Waits between tries, not after the last one.
    expect(sleeper).toHaveBeenCalledTimes(2);
    expect(log.errors.join("\n")).toContain("Nothing was proven either way.");
    expect(log.lines.filter((line) => line.includes("FAIL"))).toEqual([]);
  });

  it("is 2 and does not run a check for a try that answered with nothing", async () => {
    const log = recorder();

    const code = await runReadback({
      version: "0.12.0",
      tryOnce: () => Promise.resolve(undefined as unknown as Surfaces),
      sleep,
      attempts: 2,
      ...log,
    });

    expect(code).toBe(2);
    expect(log.lines.some((line) => line.includes("attempt 2: answered with nothing"))).toBe(true);
  });

  it("is 2 for a rejection that is not an Error, and cuts a long message", async () => {
    const log = recorder();

    const code = await runReadback({
      version: "0.12.0",
      tryOnce: () => Promise.reject("x".repeat(200)),
      sleep,
      attempts: 1,
      ...log,
    });

    expect(code).toBe(2);
    const attemptLine = log.lines.find((line) => line.includes("attempt 1:")) ?? "";
    expect(attemptLine.endsWith("x".repeat(70))).toBe(true);
    expect(attemptLine).not.toContain("x".repeat(71));
  });

  it("is 1, not 2, and asks for nothing when the version is not one", async () => {
    const tryOnce = vi.fn();
    const log = recorder();

    const code = await runReadback({ version: "latest", tryOnce, sleep, ...log });

    expect(code).toBe(EXIT_WRONG);
    expect(code).toBe(1);
    expect(tryOnce).not.toHaveBeenCalled();
    expect(log.errors.join("\n")).toContain("not a version to read back");
  });

  it("asks for the version this repository carries, when told to", async () => {
    const specs: string[] = [];

    const code = await runReadback({
      version: ownVersion,
      tryOnce: (spec) => {
        specs.push(spec);
        return Promise.resolve(goodSurfaces(ownVersion));
      },
      sleep,
      ...recorder(),
    });

    expect(code).toBe(0);
    expect(specs).toEqual([`${PACKAGE}@${ownVersion}`]);
  });
});

describe("the command line", () => {
  it("reads a version with no option", () => {
    expect(parseReadbackArguments(["0.12.0"])).toEqual({ ok: true, version: "0.12.0", waitMinutes: 0 });
  });

  it("reads no version and no option as the defaults", () => {
    expect(parseReadbackArguments([])).toEqual({ ok: true, version: undefined, waitMinutes: 0 });
  });

  it("reads the version the same with the option before it and after it", () => {
    const expected = { ok: true, version: "0.12.0", waitMinutes: 10 };

    expect(parseReadbackArguments(["--wait-minutes=10", "0.12.0"])).toEqual(expected);
    expect(parseReadbackArguments(["0.12.0", "--wait-minutes=10"])).toEqual(expected);
  });

  it("reads the option alone, leaving the version to the default", () => {
    expect(parseReadbackArguments(["--wait-minutes=5"])).toEqual({ ok: true, version: undefined, waitMinutes: 5 });
  });

  it.each(["0", "1", "9", "10", "59", "60", "07"])("accepts --wait-minutes=%s", (minutes) => {
    expect(parseReadbackArguments([`--wait-minutes=${minutes}`])).toEqual({
      ok: true,
      version: undefined,
      waitMinutes: Number(minutes),
    });
  });

  it.each(["", "61", "99", "100", "-1", "1.5", "1e1", "0x10", "ten", " 5", "5 ", "5m", "+5", "NaN", "Infinity"])(
    "refuses --wait-minutes=%j",
    (minutes) => {
      const parsed = parseReadbackArguments([`--wait-minutes=${minutes}`]);

      expect(parsed.ok).toBe(false);
      expect(parsed.ok === false && parsed.message).toContain(`from 0 to ${MAX_WAIT_MINUTES}`);
    },
  );

  it("refuses the option given twice, even with the same value", () => {
    const parsed = parseReadbackArguments(["--wait-minutes=5", "--wait-minutes=5"]);

    expect(parsed.ok).toBe(false);
    expect(parsed.ok === false && parsed.message).toContain("twice");
  });

  it.each([["--wait-minutes"], ["--wait"], ["--wait-minute=5"], ["-w=5"], ["--help"], ["-1"], ["--", "0.12.0"]])(
    "refuses the unknown option in %j",
    (...argv) => {
      const parsed = parseReadbackArguments(argv);

      expect(parsed.ok).toBe(false);
      expect(parsed.ok === false && parsed.message).toContain("unknown option");
    },
  );

  it("refuses a second version, and says which two", () => {
    const parsed = parseReadbackArguments(["0.12.0", "0.13.0"]);

    expect(parsed.ok).toBe(false);
    expect(parsed.ok === false && parsed.message).toContain('"0.12.0"');
    expect(parsed.ok === false && parsed.message).toContain('"0.13.0"');
  });

  it("cuts what it echoes back from a long argument", () => {
    const parsed = parseReadbackArguments([`--${"x".repeat(200)}`]);

    expect(parsed.ok === false && parsed.message.length).toBeLessThan(150);
  });
});

describe("running from the command line", () => {
  const sleep = () => Promise.resolve();
  const served = (): Promise<NpmAnswer> => Promise.resolve({ served: true, missing: [] });

  function answering(version: string, specs: string[] = []) {
    return (spec: string) => {
      specs.push(spec);
      return Promise.resolve(goodSurfaces(version));
    };
  }

  it("reads the version with the option before it and after it, and asks for the same spec", async () => {
    for (const argv of [
      ["--wait-minutes=3", "0.12.0"],
      ["0.12.0", "--wait-minutes=3"],
    ]) {
      const specs: string[] = [];
      const awaitNpm = vi.fn(served);

      const code = await runFromArguments({ argv, tryOnce: answering("0.12.0", specs), awaitNpm, sleep, ...recorder() });

      expect(code).toBe(0);
      expect(specs).toEqual([`${PACKAGE}@0.12.0`]);
      expect(awaitNpm).toHaveBeenCalledTimes(1);
      expect(awaitNpm.mock.calls[0]?.[0]).toMatchObject({ version: "0.12.0", boundMs: 3 * 60_000 });
    }
  });

  it("takes the default version when none is given, and never asks for it when one is", async () => {
    const defaultVersion = vi.fn(() => "0.12.0");
    const specs: string[] = [];

    const first = await runFromArguments({ argv: [], defaultVersion, tryOnce: answering("0.12.0", specs), sleep, ...recorder() });
    expect(first).toBe(0);
    expect(specs).toEqual([`${PACKAGE}@0.12.0`]);
    expect(defaultVersion).toHaveBeenCalledTimes(1);

    defaultVersion.mockClear();
    const second = await runFromArguments({
      argv: ["0.13.0"],
      defaultVersion,
      tryOnce: answering("0.13.0", specs),
      sleep,
      ...recorder(),
    });
    expect(second).toBe(0);
    expect(specs.at(-1)).toBe(`${PACKAGE}@0.13.0`);
    expect(defaultVersion).not.toHaveBeenCalled();
  });

  it("is 1 for a refused option value, before anything is asked of npm or of npx", async () => {
    const tryOnce = vi.fn();
    const awaitNpm = vi.fn();
    const log = recorder();

    const code = await runFromArguments({ argv: ["0.12.0", "--wait-minutes=61"], tryOnce, awaitNpm, sleep, ...log });

    expect(code).toBe(EXIT_WRONG);
    expect(code).toBe(1);
    expect(tryOnce).not.toHaveBeenCalled();
    expect(awaitNpm).not.toHaveBeenCalled();
    expect(log.errors.join("\n")).toContain("--wait-minutes takes a whole number of minutes from 0 to 60");
    expect(log.lines).toEqual([]);
  });

  it.each([
    [["0.12.0", "--wait=5"]],
    [["0.12.0", "0.13.0"]],
    [["0.12.0", "--wait-minutes=1", "--wait-minutes=2"]],
    [["latest"]],
    [["0.12.0 && echo pwned"]],
  ])("is 1 for the refused command line %j", async (argv) => {
    const tryOnce = vi.fn();
    const awaitNpm = vi.fn();

    const code = await runFromArguments({ argv, tryOnce, awaitNpm, sleep, ...recorder() });

    expect(code).toBe(1);
    expect(tryOnce).not.toHaveBeenCalled();
    expect(awaitNpm).not.toHaveBeenCalled();
  });

  it("is 1 when there is neither a version nor a default to read", async () => {
    const tryOnce = vi.fn();
    const log = recorder();

    const code = await runFromArguments({ argv: ["--wait-minutes=2"], tryOnce, sleep, ...log });

    expect(code).toBe(1);
    expect(tryOnce).not.toHaveBeenCalled();
    expect(log.errors.join("\n")).toContain("not a version to read back");
  });
});

describe("waiting for npm before the read-back", () => {
  const sleep = () => Promise.resolve();

  it("asks npm first, with the bound in milliseconds, and only then starts the first try", async () => {
    const order: string[] = [];
    const awaitNpm = vi.fn(() => {
      order.push("npm");
      return Promise.resolve({ served: true, missing: [] });
    });

    const code = await runReadback({
      version: "0.12.0",
      waitMinutes: 10,
      awaitNpm,
      tryOnce: () => {
        order.push("npx");
        return Promise.resolve(goodSurfaces("0.12.0"));
      },
      sleep,
      ...recorder(),
    });

    expect(code).toBe(0);
    expect(order).toEqual(["npm", "npx"]);
    expect(awaitNpm.mock.calls[0]?.[0]).toMatchObject({ version: "0.12.0", boundMs: 600_000 });
  });

  it("does not ask npm at all with no wait, so today's behaviour stays", async () => {
    const awaitNpm = vi.fn();

    const code = await runReadback({
      version: "0.12.0",
      waitMinutes: 0,
      awaitNpm,
      tryOnce: () => Promise.resolve(goodSurfaces("0.12.0")),
      sleep,
      ...recorder(),
    });

    expect(code).toBe(0);
    expect(awaitNpm).not.toHaveBeenCalled();
  });

  it("is 2 when the bound passes, says could not check and names what was still missing, and never starts npx", async () => {
    const tryOnce = vi.fn();
    const log = recorder();

    const code = await runReadback({
      version: "0.12.0",
      waitMinutes: 5,
      awaitNpm: () =>
        Promise.resolve({ served: false, missing: ["the tarball (HTTP 404)", "dist-tags.latest at 0.12.0 or newer (it is 0.11.0)"] }),
      tryOnce,
      sleep,
      ...log,
    });

    expect(code).toBe(EXIT_UNREACHED);
    expect(code).toBe(2);
    expect(tryOnce).not.toHaveBeenCalled();
    const said = log.errors.join("\n");
    expect(said).toContain("could not check");
    expect(said).toContain("5 minute(s)");
    expect(said).toContain("the tarball (HTTP 404)");
    expect(said).toContain("dist-tags.latest at 0.12.0 or newer (it is 0.11.0)");
    expect(said).toContain("Nothing was proven either way.");
  });

  it("is 1, not 2, when npm served it and it then never answers in three tries", async () => {
    const specs: string[] = [];
    const sleeper = vi.fn(sleep);
    const log = recorder();

    const code = await runReadback({
      version: "0.12.0",
      waitMinutes: 5,
      awaitNpm: () => Promise.resolve({ served: true, missing: [] }),
      tryOnce: (spec) => {
        specs.push(spec);
        return Promise.reject(new Error("exited 127 before answering"));
      },
      sleep: sleeper,
      ...log,
    });

    expect(code).toBe(1);
    expect(specs).toEqual(Array(ATTEMPTS).fill(`${PACKAGE}@0.12.0`));
    expect(sleeper).toHaveBeenCalledTimes(ATTEMPTS - 1);
    expect(log.errors.join("\n")).toContain("npm serves");
    expect(log.errors.join("\n")).not.toContain("Nothing was proven either way.");
  });

  it.each([
    ["exits before answering", () => Promise.reject(exitedBeforeAnswering({ code: 0, stderr: "" }))],
    ["writes something that is not JSON", () => Promise.reject(new Error("non-JSON on stdout, which corrupts the stream: oops"))],
    ["times out", () => Promise.reject(new Error("timed out after 180s (stderr: )"))],
    ["answers with nothing", () => Promise.resolve(undefined as unknown as Surfaces)],
  ])("is 1 for a package that npm serves and that %s", async (_name, attempt) => {
    const code = await runReadback({
      version: "0.12.0",
      waitMinutes: 1,
      awaitNpm: () => Promise.resolve({ served: true, missing: [] }),
      tryOnce: attempt,
      sleep,
      ...recorder(),
    });

    expect(code).toBe(1);
  });

  it("is still 2 for a package that never answers when nobody waited for npm", async () => {
    const code = await runReadback({
      version: "0.12.0",
      tryOnce: () => Promise.reject(new Error("exited 127 before answering")),
      sleep,
      ...recorder(),
    });

    expect(code).toBe(2);
  });

  it("is 1 when npm served it and it answers with something wrong, as without a wait", async () => {
    const code = await runReadback({
      version: "0.12.0",
      waitMinutes: 1,
      awaitNpm: () => Promise.resolve({ served: true, missing: [] }),
      tryOnce: () => Promise.resolve(goodSurfaces("0.11.0")),
      sleep,
      ...recorder(),
    });

    expect(code).toBe(1);
  });

  it("refuses to wait without a way to ask npm, rather than skipping the wait", async () => {
    await expect(
      runReadback({
        version: "0.12.0",
        waitMinutes: 1,
        tryOnce: () => Promise.resolve(goodSurfaces("0.12.0")),
        sleep,
        ...recorder(),
      }),
    ).rejects.toThrow(/awaitNpm/);
  });
});

describe("a child that ended before it answered", () => {
  it("is an error for a nonzero exit, naming the code", () => {
    expect(exitedBeforeAnswering({ code: 127, signal: null, stderr: "not found" }).message).toBe(
      "exited 127 before answering (stderr: not found)",
    );
  });

  it("is an error for a clean exit too, which used to settle nothing", () => {
    expect(exitedBeforeAnswering({ code: 0, signal: null, stderr: "" }).message).toBe(
      "exited 0 before answering (stderr: )",
    );
  });

  it("is an error for a signal, naming it", () => {
    expect(exitedBeforeAnswering({ code: null, signal: "SIGTERM", stderr: "" }).message).toBe(
      "was ended by SIGTERM before answering (stderr: )",
    );
  });

  it("is an error when it says neither how it ended", () => {
    expect(exitedBeforeAnswering({ code: null, signal: null }).message).toBe("ended before answering (stderr: )");
  });

  it("keeps only the end of a long stderr", () => {
    const message = exitedBeforeAnswering({ code: 1, signal: null, stderr: `${"a".repeat(1000)}END` }).message;

    expect(message.endsWith("END)")).toBe(true);
    expect(message.length).toBeLessThan(400);
  });
});

describe("the script that runs the read-back", () => {
  // Everything above tests the module. The fix itself is wiring in
  // scripts/verify-published.mjs that no import reaches: the folder handed to
  // spawn, a fresh folder for every try that is removed whatever the try did,
  // and the exit code taken from runFromArguments. A text assertion rather than a
  // run, the tactic user-agent.test.ts uses for scripts/smoke.mjs, because
  // running the script means running npx against the registry. Comments are
  // stripped first: the header names the fallback that was retired.
  const script = readFileSync(join(repositoryRoot, "scripts", "verify-published.mjs"), "utf8")
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/^\s*\/\/.*$/gm, "");

  it("starts npx in the folder prepareReadback made", () => {
    expect(script).toMatch(/spawn\(command, args, \{[^}]*\bcwd\b/);
  });

  it("makes a fresh folder for every try and removes it whatever the try did", () => {
    expect(script).toMatch(
      /async function tryOnce\(spec\) \{\s*const run = prepareReadback\(spec\);[\s\S]*?\} finally \{\s*await removeFolder\(run\.cwd\);/,
    );
  });

  it("exits with the code runFromArguments returns, and names no other spec", () => {
    expect(script).toMatch(/process\.exit\(await runFromArguments\(\{[^}]*\btryOnce\b[^}]*\}\)\)/);
    expect(script).not.toContain("latest");
  });

  it("reads the version and the option from the command line after the script's name", () => {
    expect(script).toMatch(/argv: process\.argv\.slice\(2\)/);
  });

  it("asks the real registry with the real fetch, a monotonic clock and a real sleep", () => {
    expect(script).toMatch(
      /waitForPropagation\(\{[^}]*fetch: globalThis\.fetch,[^}]*now: \(\) => performance\.now\(\),[^}]*sleep: sleepFor,[^}]*\}\)/,
    );
  });

  it("settles a try when the child ends in any way, by the rule the module tests", () => {
    expect(script).toMatch(/child\.on\("close", \(code, signal\) => \{[^}]*exitedBeforeAnswering\(\{ code, signal, stderr \}\)/);
    expect(script).not.toContain('child.on("exit"');
  });
});
