/**
 * The published read-back's building blocks, with nothing in this file that
 * starts `npx` or reaches the network, so a test can drive every path of it.
 *
 * scripts/verify-published.mjs is the thin caller: it supplies the functions
 * that really run `npx` and ask the registry, and exits with the answer
 * `runFromArguments` returns. What the read-back DECIDES lives here - what its
 * arguments mean, whether it waits for npm first, how many tries it makes, what it
 * checks on an answer, which of three exit codes it returns - and so does
 * everything that builds the command it runs.
 *
 * Why the command runs in an empty folder of its own. `npx` treats an exact
 * `name@version` that equals the package in the CURRENT folder as already
 * installed (libnpmexec's `missingFromTree`), and then looks for the package's
 * bin in a tree that was never built. So in a checkout of the release, where
 * package.json says `@cogdepot/mcp-server` at the very version being read back,
 * every exact try exits 127 within a fraction of a second, whatever npm serves.
 * In an empty folder the same command resolves the name against the registry and
 * answers. The read-back therefore never runs in the checkout.
 */

import { mkdtempSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const PACKAGE = "@cogdepot/mcp-server";

/** Every binding an operator may declare, in the order the API lists them. */
export const EXPECTED_BINDINGS = ["JSONRPC", "HTTP+JSON", "https://cogdepot.com/bindings/webhook-v1"];

/** The read-back answered and what it found is what was meant to ship. */
export const EXIT_OK = 0;
/**
 * Something is wrong and the job must fail: the package answered and a check
 * failed, npm serves the version and it never answers, or the command line was
 * refused (a mistyped option must not become a warning).
 */
export const EXIT_WRONG = 1;
/**
 * Nothing was proven either way: npm was never seen serving the version. With a
 * wait, npm did not serve it within the bound, and a package that npm DOES serve
 * and that does not start is exit 1. With no wait nothing tells the two apart, so
 * a package that never answers is exit 2 whether or not npm served it.
 */
export const EXIT_UNREACHED = 2;

/** The most `--wait-minutes` accepts, so a typo cannot park a job for a day. */
export const MAX_WAIT_MINUTES = 60;
const WAIT_OPTION = "--wait-minutes";

/** Tries at the exact spec. npm's CDN serves a new version a little after publish returns. */
export const ATTEMPTS = 3;
/** Between two tries, never after the last. */
export const RETRY_WAIT_MS = 20_000;

const REPOSITORY_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** A published version: three numbers and an optional prerelease, nothing a shell would read. */
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const FOLDER_PREFIX = "cogdepot-readback-";

/**
 * Names the read-back's child never inherits, compared without regard to case
 * (Windows environment names are case-insensitive, and so is a careless export):
 * everything starting with one of these prefixes, and these exact names.
 */
const WITHHELD_PREFIXES = ["COGDEPOT_", "ACTIONS_"];
const WITHHELD_NAMES = new Set(["GITHUB_TOKEN", "GH_TOKEN", "NODE_AUTH_TOKEN", "NPM_TOKEN"]);

function isWithheld(name) {
  const upper = name.toUpperCase();
  return WITHHELD_NAMES.has(upper) || WITHHELD_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

export function sleepFor(milliseconds) {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

/**
 * The one spec the read-back ever asks npm for.
 *
 * The version arrives from a command line and ends up in a command that runs
 * through a shell on Windows, so it is checked here against what a version can
 * be rather than trusted.
 */
export function exactSpec(version) {
  if (typeof version !== "string" || !VERSION_PATTERN.test(version)) {
    throw new Error(`not a version to read back: ${JSON.stringify(version)}`);
  }
  return `${PACKAGE}@${version}`;
}

/**
 * Reads the command line: at most one version, and `--wait-minutes=<n>` before
 * or after it. Returns `{ ok: true, version, waitMinutes }` (the version is
 * undefined when none was given) or `{ ok: false, message }`.
 *
 * Strict on purpose. This runs in a release job where a mistyped option that is
 * quietly ignored is a check that did not run, so anything that is not exactly
 * one of the two accepted shapes is refused: an unknown option, the option twice,
 * a value that is not a whole number from 0 to 60, a second version.
 */
export function parseReadbackArguments(argv) {
  let version;
  let waitMinutes;
  for (const raw of argv) {
    const argument = String(raw);
    if (argument.startsWith(`${WAIT_OPTION}=`)) {
      const value = argument.slice(WAIT_OPTION.length + 1);
      if (waitMinutes !== undefined) {
        return { ok: false, message: `${WAIT_OPTION} was given twice` };
      }
      if (!/^\d{1,2}$/.test(value) || Number(value) > MAX_WAIT_MINUTES) {
        return {
          ok: false,
          message: `${WAIT_OPTION} takes a whole number of minutes from 0 to ${MAX_WAIT_MINUTES}, got ${JSON.stringify(value.slice(0, 40))}`,
        };
      }
      waitMinutes = Number(value);
    } else if (argument.startsWith("-")) {
      return {
        ok: false,
        message: `unknown option ${JSON.stringify(argument.slice(0, 40))}; the only option is ${WAIT_OPTION}=<n>`,
      };
    } else if (version !== undefined) {
      return {
        ok: false,
        message: `one version at most, got ${JSON.stringify(version.slice(0, 40))} and ${JSON.stringify(argument.slice(0, 40))}`,
      };
    } else {
      version = argument;
    }
  }
  return { ok: true, version, waitMinutes: waitMinutes ?? 0 };
}

/**
 * The error for a child that ended before it answered. Every way of ending
 * counts, a clean exit and a signal included: a child that exits 0 without ever
 * answering has not answered, and a try that never settles is a hung job.
 */
export function exitedBeforeAnswering({ code, signal, stderr }) {
  const tail = String(stderr ?? "").slice(-300);
  if (signal) return new Error(`was ended by ${signal} before answering (stderr: ${tail})`);
  if (typeof code === "number") return new Error(`exited ${code} before answering (stderr: ${tail})`);
  return new Error(`ended before answering (stderr: ${tail})`);
}

function isInside(parent, candidate) {
  const path = relative(parent, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/**
 * Builds what a try runs: the command, its arguments, the empty folder it runs
 * in, its environment and whether it needs a shell. Creates the folder, which is
 * the caller's to remove (see removeFolder).
 *
 * The environment is the full one minus what the child must not hold. A minimal
 * env does NOT work: npx on Windows needs APPDATA, TEMP and SystemRoot, and the
 * failure mode is a spawn that hangs until the timeout rather than an error
 * naming the cause.
 *
 * COGDEPOT_ is stripped because a developer with a staging base URL exported
 * would otherwise be checking a different deployment than the one this asserts.
 *
 * ACTIONS_ and the tokens GITHUB_TOKEN, GH_TOKEN, NODE_AUTH_TOKEN and NPM_TOKEN
 * are stripped for another reason. The child runs whatever dependencies npx
 * resolves at that moment, inside a job that holds an OIDC permission, and the
 * runner puts the means of using it (ACTIONS_ID_TOKEN_REQUEST_*) and its other
 * credentials in the environment. This narrows what a dependency is handed. It
 * is not a sandbox: the child still runs with the job's user, files and network.
 *
 * The key is set because the keyed tools are not advertised without one, and two
 * of the things asserted live on keyed tools. It is never sent anywhere: the
 * tools/list response is built before any request to the API.
 */
export function prepareReadback(
  spec,
  { platform = process.platform, env = process.env, parentDir = tmpdir(), repoRoot = REPOSITORY_ROOT } = {},
) {
  const parent = realpathSync.native(parentDir);
  if (isInside(realpathSync.native(repoRoot), parent)) {
    // npx finds its project by walking up from the folder it starts in, so a
    // folder inside the checkout would read the checkout's package.json again.
    throw new Error(`the read-back folder must lie outside the repository, and ${parentDir} does not`);
  }

  const readbackEnv = Object.fromEntries(
    Object.entries(env).filter(([name]) => !isWithheld(name)),
  );
  readbackEnv.COGDEPOT_API_KEY = "verify-published-not-a-real-key";

  return {
    command: "npx",
    args: ["-y", spec],
    cwd: mkdtempSync(join(parent, FOLDER_PREFIX)),
    env: readbackEnv,
    shell: platform === "win32",
  };
}

/**
 * Removes a try's folder. Never throws and never fails the check over it.
 *
 * On Windows a killed `npx` (started with shell: true) can outlive the kill and
 * keep the folder busy for a moment, so a refusal is retried before it is given
 * up on. A folder that is still busy is left behind with a note - it is empty
 * apart from what npx wrote, and the system's temp cleanup takes it.
 *
 * Returns whether the folder is gone.
 */
export async function removeFolder(
  folder,
  {
    remove = (path) => rm(path, { recursive: true, force: true }),
    sleep = sleepFor,
    retries = 5,
    delayMs = 500,
    note = console.log,
  } = {},
) {
  for (let refusals = 0; ; refusals += 1) {
    try {
      await remove(folder);
      return true;
    } catch (error) {
      if (refusals >= retries) {
        const reason = error?.code ?? error?.message ?? String(error);
        note(`  ..    left ${basename(folder)} in the temporary folder (${reason}); safe to delete`);
        return false;
      }
      await sleep(delayMs);
    }
  }
}

/**
 * Makes the tries at the exact spec and returns what the first answer carried,
 * or undefined when none of them answered.
 *
 * `tryOnce(spec)` resolves with `{ tools, serverInfo }` or rejects. Only `spec`
 * is ever passed to it: the exact spec is the only one that proves anything, so
 * there is no second name to fall back to. A try that fails is the CDN not
 * having the version yet, so it is waited out rather than reasoned about.
 */
export async function awaitAnswer({ spec, tryOnce, sleep, attempts, waitMs, out }) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      const surfaces = await tryOnce(spec);
      if (surfaces === null || typeof surfaces !== "object") throw new Error("answered with nothing");
      out(`  ..    resolved via ${spec}`);
      return surfaces;
    } catch (error) {
      out(`  ..    ${spec} attempt ${attempt}: ${String(error?.message ?? error).slice(0, 70)}`);
    }
    if (attempt < attempts) await sleep(waitMs);
  }
  return undefined;
}

/**
 * Runs the checks on what the package answered and returns the ones that failed.
 *
 * The package resolved by version could still BE a different build, and its own
 * reported version is the only thing that can say so.
 */
export function checkSurfaces(surfaces, version, out) {
  const failures = [];
  const check = (ok, message) => {
    out(`  ${ok ? "ok  " : "FAIL"}  ${message}`);
    if (!ok) failures.push(message);
  };

  const tools = surfaces.tools ?? [];
  const serverInfo = surfaces.serverInfo;

  check(
    serverInfo?.version === version,
    `the package reports its own version as ${version} (got ${serverInfo?.version ?? "nothing"})`,
  );

  const profile = tools.find((tool) => tool.name === "cogdepot_update_profile");
  if (!profile) {
    check(false, "cogdepot_update_profile is advertised");
  } else {
    const props = profile.inputSchema?.properties ?? {};
    check("route_protocol_binding" in props, "cogdepot_update_profile advertises route_protocol_binding");
    check("agent_card_url" in props, "cogdepot_update_profile advertises agent_card_url");
    check(
      JSON.stringify(props.route_protocol_binding?.enum) === JSON.stringify(EXPECTED_BINDINGS),
      `the published binding enum is the three the API accepts (got ${JSON.stringify(props.route_protocol_binding?.enum ?? null)})`,
    );
    // The required list is the half a caller feels first: a field that became
    // required by accident breaks every existing caller on upgrade.
    const required = [...(profile.inputSchema?.required ?? [])].sort();
    check(
      JSON.stringify(required) === JSON.stringify(["contact_email", "contact_name", "deal_route"]),
      `the published required list is unchanged (got ${JSON.stringify(required)})`,
    );
  }

  const deal = tools.find((tool) => tool.name === "cogdepot_get_deal");
  const dealText = deal?.description ?? "";
  check(/counterparty_interface/.test(dealText), "cogdepot_get_deal names counterparty_interface");
  check(/counterparty_agent_card_url/.test(dealText), "cogdepot_get_deal names counterparty_agent_card_url");

  return failures;
}

/**
 * The read-back, start to finish, as an exit code:
 *
 *   EXIT_OK        the exact version answered and passed every check
 *   EXIT_WRONG     it answered and a check failed; or npm was seen serving it and
 *                  it never answered in `attempts` tries; or `version` is not one
 *   EXIT_UNREACHED npm was never seen serving it: `waitMinutes` passed first, or
 *                  (with no wait, which cannot tell a release npm does not serve
 *                  yet from one that does not start) it never answered in
 *                  `attempts` tries
 *
 * With `waitMinutes` above 0, `awaitNpm({ version, boundMs, out })` is asked
 * first, before any `npx`, and resolves `{ served, missing }`. A version npm has
 * been seen serving is a fact the tries then cannot undo, which is what makes
 * "never answered" a defect of the package rather than of timing.
 *
 * `tryOnce`, `awaitNpm` and `sleep` are the only things that touch the outside,
 * so a test passes fakes for them and asserts each code without `npx` or the
 * network.
 */
export async function runReadback({
  version,
  tryOnce,
  waitMinutes = 0,
  awaitNpm,
  sleep = sleepFor,
  attempts = ATTEMPTS,
  waitMs = RETRY_WAIT_MS,
  out = console.log,
  fail = console.error,
}) {
  let spec;
  try {
    spec = exactSpec(version);
  } catch (error) {
    fail(`verify-published: ${error.message}`);
    return EXIT_WRONG;
  }
  if (waitMinutes > 0 && typeof awaitNpm !== "function") {
    throw new TypeError("waiting for npm needs an awaitNpm function");
  }
  out(`\nverify-published: ${spec}\n`);

  let npmServesIt = false;
  if (waitMinutes > 0) {
    out(`  ..    waiting up to ${waitMinutes} minute(s) for npm to serve it`);
    const waited = await awaitNpm({ version, boundMs: waitMinutes * 60_000, out });
    if (!waited.served) {
      fail(`verify-published: could not check ${spec}: npm did not serve it within ${waitMinutes} minute(s).`);
      fail(`Still missing: ${waited.missing.join("; ")}.`);
      fail("Nothing was proven either way.");
      return EXIT_UNREACHED;
    }
    npmServesIt = true;
  }

  const surfaces = await awaitAnswer({ spec, tryOnce, sleep, attempts, waitMs, out });
  if (surfaces === undefined) {
    if (npmServesIt) {
      fail(`verify-published: npm serves ${spec} and it did not answer in ${attempts} tries.`);
      fail("A package that is served and does not start is the defect this check exists for.");
      return EXIT_WRONG;
    }
    fail(`verify-published: ${spec} did not answer in ${attempts} tries.`);
    fail("Nothing was proven either way.");
    return EXIT_UNREACHED;
  }

  const failures = checkSurfaces(surfaces, version, out);
  out("");
  if (failures.length > 0) {
    fail(
      `${failures.length} thing(s) the published package does not do.\n` +
        "npm allows no free unpublish, so the remedy is a follow-up version, not a retraction.",
    );
    return EXIT_WRONG;
  }
  out(`verify-published: OK - ${spec} advertises what this repository built.`);
  return EXIT_OK;
}

/**
 * Reads `argv` (the arguments after the script's name) and runs the read-back.
 * A command line that is refused exits 1 before anything is asked of npm.
 *
 * `defaultVersion()` supplies the version when none was given; it is a function
 * so that a version on the command line never needs the file it reads.
 */
export async function runFromArguments({ argv, defaultVersion = () => undefined, fail = console.error, ...rest }) {
  const parsed = parseReadbackArguments(argv);
  if (!parsed.ok) {
    fail(`verify-published: ${parsed.message}`);
    return EXIT_WRONG;
  }
  return runReadback({
    version: parsed.version ?? defaultVersion(),
    waitMinutes: parsed.waitMinutes,
    fail,
    ...rest,
  });
}
