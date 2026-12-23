/**
 * The release tool: acts on GitHub as the release bot instead of as a person.
 *
 *   npm run bot -- <verb> [arguments]
 *
 * Each verb lives in its own `scripts/bot-*.mjs` and is listed in `VERBS` below;
 * the usage text is built from that list, so it names only verbs that exist.
 * Importing this file does nothing: the tool runs only when node was started with
 * this file.
 *
 * Exit codes, for every verb: 0 done, 1 refused or failed, 2 could not check (a
 * bound passed, or whether a write happened is unknown). The message says what is
 * known: after `production`, a 2 can also mean its tag IS made and only the deploy
 * run that tag started was not seen.
 */

import { realpathSync } from "node:fs";
import { win32 } from "node:path";
import { fileURLToPath } from "node:url";

import { EXIT_FAILED } from "./bot-git.mjs";
import { PRODUCTION_USAGE, runProduction } from "./bot-production.mjs";
import { RELEASE_USAGE, runRelease } from "./bot-promote.mjs";
import { PUSH_USAGE, runPush } from "./bot-push.mjs";
import { RETRY_USAGE, runRetry } from "./bot-retry.mjs";

/** Verb name to its handler and its line of usage. */
export const VERBS = Object.freeze({
  push: Object.freeze({ usage: PUSH_USAGE, run: runPush }),
  release: Object.freeze({ usage: RELEASE_USAGE, run: runRelease }),
  production: Object.freeze({ usage: PRODUCTION_USAGE, run: runProduction }),
  retry: Object.freeze({ usage: RETRY_USAGE, run: runRetry }),
});

export function usageText() {
  const lines = Object.values(VERBS).map((verb) => `  ${verb.usage}`);
  return ["usage: npm run bot -- <verb> [arguments]", ...lines].join("\n");
}

/**
 * Runs one verb. `deps` (a mocked token, git and output, in a test) is passed on to
 * the verb as it is.
 */
export async function main(argv, deps = {}) {
  const [verb, ...args] = argv;
  if (typeof verb !== "string" || !Object.hasOwn(VERBS, verb)) {
    (deps.fail ?? console.error)(
      verb === undefined
        ? `bot: name a verb.\n${usageText()}`
        : `bot: unknown verb ${JSON.stringify(String(verb).slice(0, 40))}.\n${usageText()}`,
    );
    return EXIT_FAILED;
  }
  return VERBS[verb].run({ args, ...deps });
}

/**
 * Whether this file is the script node was started with, comparing real paths so a
 * symlink or a different spelling of the same file still counts. On Windows paths
 * are compared with one kind of separator and without regard to case, since
 * `C:\Repo\bot.mjs`, `c:/repo/bot.mjs` and a file URL name one file.
 */
export function isEntryPoint({
  moduleUrl = import.meta.url,
  entry = process.argv[1],
  platform = process.platform,
  realpath = realpathSync,
} = {}) {
  if (typeof entry !== "string" || entry === "") return false;
  const resolved = (path) => {
    try {
      return realpath(path);
    } catch {
      return path;
    }
  };
  const normal = (path) => (platform === "win32" ? win32.normalize(path).toLowerCase() : path);
  const own = fileURLToPath(moduleUrl, { windows: platform === "win32" });
  return normal(resolved(entry)) === normal(resolved(own));
}

if (isEntryPoint()) {
  process.exit(await main(process.argv.slice(2)));
}
