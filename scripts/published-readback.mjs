/**
 * The published read-back's building blocks, with nothing in this file that
 * starts `npx` or reaches the network, so a test can drive every path of it.
 *
 * scripts/verify-published.mjs is the thin caller: it supplies the one function
 * that really runs `npx` and a real sleep, and exits with the answer
 * `runReadback` returns. What the read-back DECIDES lives here - how many tries
 * it makes, what it checks on an answer, which of three exit codes it returns -
 * and so does everything that builds the command it runs.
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
/** The read-back answered and at least one thing it found is wrong. */
export const EXIT_WRONG = 1;
/** The read-back never got an answer, so nothing was proven either way. */
export const EXIT_UNREACHED = 2;

/** Tries at the exact spec. npm's CDN serves a new version a little after publish returns. */
export const ATTEMPTS = 3;
/** Between two tries, never after the last. */
export const RETRY_WAIT_MS = 20_000;

const REPOSITORY_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** A published version: three numbers and an optional prerelease, nothing a shell would read. */
const VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

const FOLDER_PREFIX = "cogdepot-readback-";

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

function isInside(parent, candidate) {
  const path = relative(parent, candidate);
  return path === "" || (path !== ".." && !path.startsWith(`..${sep}`) && !isAbsolute(path));
}

/**
 * Builds what a try runs: the command, its arguments, the empty folder it runs
 * in, its environment and whether it needs a shell. Creates the folder, which is
 * the caller's to remove (see removeFolder).
 *
 * The environment is the full one with COGDEPOT_ stripped. A minimal env does NOT
 * work: npx on Windows needs APPDATA, TEMP and SystemRoot, and the failure mode
 * is a spawn that hangs until the timeout rather than an error naming the cause.
 * Stripping COGDEPOT_ matters for a different reason - a developer with a staging
 * base URL exported would otherwise be checking a different deployment than the
 * one this asserts.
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
    Object.entries(env).filter(([name]) => !name.startsWith("COGDEPOT_")),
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
 *   EXIT_WRONG     it answered and a check failed
 *   EXIT_UNREACHED it never answered in `attempts` tries, or `version` is not one
 *
 * `tryOnce` and `sleep` are the only things that touch the outside, so a test
 * passes fakes for both and asserts each code without `npx` or the network.
 */
export async function runReadback({
  version,
  tryOnce,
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
    return EXIT_UNREACHED;
  }
  out(`\nverify-published: ${spec}\n`);

  const surfaces = await awaitAnswer({ spec, tryOnce, sleep, attempts, waitMs, out });
  if (surfaces === undefined) {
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
