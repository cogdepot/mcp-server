/**
 * What the release verbs that act on GitHub through its API have in common: reading
 * the command line, reading a file or a tag at a commit, the hold that a changelog
 * can put on a release, the version a tag carries, and the one wrapper that mints
 * the token, builds the client and turns what a verb throws into an exit code.
 *
 * A verb throws a `Stop` when it has a refusal to report, with the exit code and
 * a message that is safe to print; a `GitHubError` is reported with its own message,
 * which names a step and a status and nothing else; anything else is reported as
 * unexpected, without its text.
 */

import { EXIT_FAILED, EXIT_UNCHECKED } from "./bot-git.mjs";
import { GitHubError, SHA_PATTERN, assertSha, createGitHub, decodeFile, isUsableToken } from "./bot-github.mjs";
import { BotTokenError, mintInstallationToken, releaseToken } from "./bot-token.mjs";
import { findVersionSection, releaseOrderHeading } from "./changelog.mjs";

/** MAJOR.MINOR.PATCH, with no leading zeros and nothing after it. */
export const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;

/** The one option the verbs that read a changelog take: the release order it names is done. */
export const RELEASE_ORDER_OPTION = "--release-order-done";

/** Stops a verb with an exit code and a message that is safe to print. */
export class Stop extends Error {
  constructor(code, message) {
    super(message);
    this.name = "Stop";
    this.code = code;
  }
}

/** A short, quoted piece of text, for a message that echoes what the caller typed or what a file held. */
export const shown = (value) => JSON.stringify(String(value).slice(0, 40));
/** A word from GitHub that is only printed if it is a plain lowercase word. */
export const word = (value) => (typeof value === "string" && /^[a-z_]{1,30}$/.test(value) ? value : "unknown");
export const sleepFor = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * Reads the command line of a verb that takes `<version> <sha>` and, before or after
 * them, `--release-order-done`. Returns `{ ok: true, version, sha, releaseOrderDone }`
 * or `{ ok: false, message }`; `verb` and `usage` are for the message.
 */
export function parseVersionAndSha({ args, verb, usage }) {
  const positional = [];
  let releaseOrderDone = false;
  for (const raw of args) {
    const argument = String(raw);
    if (argument === RELEASE_ORDER_OPTION) {
      if (releaseOrderDone) return { ok: false, message: `${RELEASE_ORDER_OPTION} was given twice` };
      releaseOrderDone = true;
    } else if (argument.startsWith("-")) {
      return { ok: false, message: `unknown option ${shown(argument)}; the only option is ${RELEASE_ORDER_OPTION}` };
    } else {
      positional.push(argument);
    }
  }
  if (positional.length !== 2) {
    return { ok: false, message: `${verb} takes a version and a sha.\n  ${usage}` };
  }
  const [version, sha] = positional;
  if (!VERSION_PATTERN.test(version)) {
    return { ok: false, message: `${shown(version)} is not a version as MAJOR.MINOR.PATCH, with nothing after it` };
  }
  if (!SHA_PATTERN.test(sha)) {
    return { ok: false, message: "the sha must be exactly 40 lowercase hex characters, not a branch, a tag or an abbreviation" };
  }
  return { ok: true, version, sha, releaseOrderDone };
}

/** The text of a file of the repository at a commit; `missing` is what to say if it is not there. */
export async function readText(github, path, sha, missing) {
  const step = `reading ${path} at that sha`;
  const answer = await github.call({ step, path: `/contents/${path}`, query: { ref: sha }, ok: [200, 404] });
  if (answer.status === 404) throw new Stop(EXIT_FAILED, missing);
  return decodeFile(answer.body, step);
}

/** The commit a tag points at (an annotated tag is followed once), or undefined if there is no such tag. */
export async function tagTarget(github, tag) {
  const found = await github.call({ step: "looking for the tag", path: `/git/ref/tags/${tag}`, ok: [200, 404] });
  if (found.status === 404) return undefined;
  let kind = found.body.object?.type;
  let target = assertSha(found.body.object?.sha, "the tag's object");
  if (kind === "tag") {
    const annotated = await github.call({ step: "reading the annotated tag", path: `/git/tags/${target}` });
    kind = annotated.body.object?.type;
    target = assertSha(annotated.body.object?.sha, "the annotated tag's object");
  }
  if (kind !== "commit") throw new Stop(EXIT_FAILED, `the tag ${tag} exists and points at something that is not a commit`);
  return target;
}

/** The numbers of a MAJOR.MINOR.PATCH version, or undefined. Compared as numbers: 0.10.0 is above 0.9.1. */
export function versionNumbers(text) {
  const match = typeof text === "string" ? VERSION_PATTERN.exec(text) : null;
  return match === null ? undefined : [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])];
}

/** Whether version `left` is above version `right`; both are MAJOR.MINOR.PATCH. */
export function isHigherVersion(left, right) {
  const a = versionNumbers(left);
  const b = versionNumbers(right);
  if (a === undefined || b === undefined) return false;
  for (let index = 0; index < 3; index += 1) {
    if (a[index] !== b[index]) return a[index] > b[index];
  }
  return false;
}

/** How many pages of the tag list one look may span before it is too many to be sure of. */
const TAG_PAGES = 20;
/** The kinds of version tag there are: the release's, and the one that deploys it to production. */
const TAG_PREFIXES = Object.freeze(["v", "production/v"]);

/**
 * The highest tag of a kind: `{ tag, version }` for the highest `<prefix><MAJOR.MINOR.PATCH>`
 * tag, or undefined if there is none. `prefix` is `v` or `production/v`. The answer is
 * ordered as text, so the versions are compared as numbers; a ref that is not exactly the
 * prefix and three numbers is ignored. It reads page after page until one brings nothing
 * new, so it is right whether the API pages its answer or sends it whole.
 */
export async function highestTag(github, prefix = "v") {
  if (!TAG_PREFIXES.includes(prefix)) throw new GitHubError("listing the tags failed: that kind of tag is not one to list");
  const seen = new Set();
  let highest;
  for (let page = 1; page <= TAG_PAGES; page += 1) {
    const { body } = await github.call({
      step: "listing the tags",
      path: `/git/matching-refs/tags/${prefix}`,
      query: { per_page: "100", page: String(page) },
      shape: "array",
    });
    let fresh = 0;
    for (const entry of body) {
      const ref = entry?.ref;
      if (typeof ref !== "string" || seen.has(ref)) continue;
      seen.add(ref);
      fresh += 1;
      const version = ref.startsWith(`refs/tags/${prefix}`) ? ref.slice(`refs/tags/${prefix}`.length) : undefined;
      if (versionNumbers(version) !== undefined && (highest === undefined || isHigherVersion(version, highest))) highest = version;
    }
    if (fresh === 0) return highest === undefined ? undefined : { tag: `${prefix}${highest}`, version: highest };
  }
  throw new Stop(EXIT_UNCHECKED, "there are more tags than this tool will read, so it cannot be sure that no higher version is tagged. Nothing was changed.");
}

/**
 * When a run last started, as a time, or the oldest time if it cannot be read. GitHub
 * lists one entry per run, at its latest attempt, and a re-run keeps the run's number
 * and `created_at` while `run_started_at` moves to the re-run, so only that says which
 * run was last tried; `created_at` stands in when it is missing.
 */
export function startedAt(run) {
  const time = Date.parse(run.run_started_at ?? run.created_at);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/** A sort comparison that puts the run that started last first; the run number and then the attempt break a tie. */
export function newestRunFirst(left, right) {
  // `Number.NEGATIVE_INFINITY` for an unreadable time, so compare, never subtract.
  const leftStarted = startedAt(left);
  const rightStarted = startedAt(right);
  if (leftStarted !== rightStarted) return leftStarted > rightStarted ? -1 : 1;
  return (
    (Number(right.run_number) || 0) - (Number(left.run_number) || 0) ||
    (Number(right.run_attempt) || 0) - (Number(left.run_attempt) || 0)
  );
}

/**
 * Reads CHANGELOG.md at the commit and returns the section for the version, or
 * undefined if the file has no level 2 heading for it. A changelog that is not there
 * at all is a refusal, worded by `missing`.
 */
export async function versionSectionAt({ github, sha, version, missing }) {
  return findVersionSection(await readText(github, "CHANGELOG.md", sha, missing), version);
}

/**
 * Where the section stands on the hold a "Release order" heading puts on a release:
 * `{ state: "held", heading }` (there is one, and the caller has not said it is
 * done), `{ state: "meaningless" }` (the caller said it is done, and there is none)
 * or `{ state: "clear" }`.
 */
export function releaseOrderState(section, releaseOrderDone) {
  const heading = releaseOrderHeading(section);
  if (heading !== undefined && !releaseOrderDone) return { state: "held", heading };
  if (heading === undefined && releaseOrderDone) return { state: "meaningless" };
  return { state: "clear" };
}

/**
 * Runs a verb: reads its command line, mints the token with the permissions it
 * needs, makes the client and calls `run(github, parsed)`, which resolves an exit
 * code. What `run` throws becomes an exit code and a message here; `name` is what
 * the message for an unexpected error says stopped ("the release", say).
 *
 * Once the token is minted it is revoked on the way out, whatever the verb did: it
 * finished, refused, failed or threw. A token that GitHub would keep valid for an hour
 * is not left lying about by a command that took a minute. A revoke that fails is
 * reported after the verb's own message and changes neither it nor the exit code.
 */
export async function runVerb({
  args,
  parse,
  permissions,
  mint = mintInstallationToken,
  fetch = globalThis.fetch,
  timeoutMs,
  fail = console.error,
  name = "the command",
  run,
}) {
  const parsed = parse(args);
  if (!parsed.ok) {
    fail(`bot: ${parsed.message}`);
    return EXIT_FAILED;
  }

  let minted;
  try {
    minted = await mint({ permissions: { ...permissions } });
  } catch (error) {
    fail(`bot: ${error instanceof BotTokenError ? error.message : "could not get a token"}`);
    return EXIT_FAILED;
  }

  try {
    if (!isUsableToken(minted?.token)) {
      fail("bot: refusing to start without a usable token.");
      return EXIT_FAILED;
    }
    const github = createGitHub({ token: minted.token, fetch, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    return await run(github, parsed);
  } catch (error) {
    if (error instanceof Stop) {
      fail(`bot: ${error.message}`);
      return error.code;
    }
    if (error instanceof GitHubError) {
      fail(`bot: ${error.message}.`);
      return EXIT_FAILED;
    }
    fail(`bot: ${name} stopped on an unexpected error.`);
    return EXIT_FAILED;
  } finally {
    await releaseToken(minted, fail);
  }
}
