/**
 * `bot release <version> <sha>`: promotes one named commit from develop to main and
 * tags it, as the release bot.
 *
 *   npm run bot -- release <version> <sha> [--release-order-done]
 *
 * It does what the `release` workflow does, with guards the workflow cannot have,
 * and through GitHub's API alone (no local git), so it needs no checkout of the
 * commit:
 *
 *   - the version is MAJOR.MINOR.PATCH, is the one in package.json at that sha, and
 *     has no tag yet;
 *   - the sha is the current develop on GitHub, and CHANGELOG.md at that sha has a
 *     heading for the version (the push hook that asks for one cannot see this
 *     tool's own push);
 *   - if the version's own section has a "Release order" heading, the release
 *     depends on something that must be live first, and it is refused until
 *     `--release-order-done` says that it is;
 *   - it opens the promotion pull request, or reuses the open one, and waits (at
 *     most ten minutes) until the `verify`, `verify-authorship` and
 *     `verify-publishable` runs of the pull request for that sha have succeeded;
 *   - it merges with a merge commit, naming the sha, so GitHub refuses if develop
 *     moved; and it tags `v<version>` on the merge commit only if that commit's tree
 *     is the sha's tree.
 *
 * Every read comes before the first write, so a refusal changes nothing on GitHub.
 * Run again after a failure part way, it carries on from what exists: an open pull
 * request is reused, a merged one is not merged again, and a missing tag is made.
 *
 * Exit codes: 0 done, 1 refused or failed, 2 could not check (the wait ran out, or
 * the merge call got no answer so its outcome is unknown).
 */

import { EXIT_DONE, EXIT_FAILED, EXIT_UNCHECKED } from "./bot-git.mjs";
import {
  GitHubError,
  REPOSITORY,
  SHA_PATTERN,
  assertPositiveInteger,
  assertSha,
  createGitHub,
  decodeFile,
  isUsableToken,
} from "./bot-github.mjs";
import { BotTokenError, REPOSITORY_OWNER, mintInstallationToken } from "./bot-token.mjs";
import { findVersionSection, releaseOrderHeading } from "./changelog.mjs";

/**
 * What a release needs and nothing more: `contents` to merge and to tag,
 * `pull_requests` to open and merge the pull request, `workflows` because the merge
 * and the tag may carry a changed workflow file, and `actions` to read the runs.
 */
export const RELEASE_PERMISSIONS = Object.freeze({
  contents: "write",
  pull_requests: "write",
  workflows: "write",
  actions: "read",
});

/** The runs that must have succeeded, by the workflow file that makes them. */
export const REQUIRED_WORKFLOWS = Object.freeze([
  Object.freeze({ name: "verify", path: ".github/workflows/verify.yml" }),
  Object.freeze({ name: "verify-authorship", path: ".github/workflows/verify-authorship.yml" }),
  Object.freeze({ name: "verify-publishable", path: ".github/workflows/verify-publishable.yml" }),
]);

/** The title and body the `release` workflow gives the promotion pull request. */
export const PROMOTION_TITLE = "release: promote develop to main";
export const PROMOTION_BODY =
  "Automated promotion. Merged by the release app so the public trail is not a personal account.";

export const CHECK_BOUND_MS = 10 * 60_000;
export const POLL_INTERVAL_MS = 15_000;

export const RELEASE_USAGE =
  "release <version> <sha> [--release-order-done]   promote the sha, which must be the current develop, to main and tag v<version>";

const VERSION_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
const RELEASE_ORDER_OPTION = "--release-order-done";

/** Stops the release with an exit code and a message that is safe to print. */
class Stop extends Error {
  constructor(code, message) {
    super(message);
    this.name = "Stop";
    this.code = code;
  }
}

const shown = (value) => JSON.stringify(String(value).slice(0, 40));
/** A word from GitHub that is only printed if it is a plain lowercase word. */
const word = (value) => (typeof value === "string" && /^[a-z_]{1,30}$/.test(value) ? value : "unknown");
const sleepFor = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));

/**
 * Reads the command line: `<version> <sha>` and, before or after them,
 * `--release-order-done`. Returns `{ ok: true, version, sha, releaseOrderDone }` or
 * `{ ok: false, message }`.
 */
export function parseReleaseArguments(args) {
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
    return { ok: false, message: `release takes a version and a sha.\n  ${RELEASE_USAGE}` };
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
async function readText(github, path, sha, missing) {
  const step = `reading ${path} at that sha`;
  const answer = await github.call({ step, path: `/contents/${path}`, query: { ref: sha }, ok: [200, 404] });
  if (answer.status === 404) throw new Stop(EXIT_FAILED, missing);
  return decodeFile(answer.body, step);
}

/** Whether a pull request goes from develop to main, as a promotion does. */
const isPromotion = (pull) => pull?.base?.ref === "main" && pull?.head?.ref === "develop";

/** The commit a tag points at (an annotated tag is followed once), or undefined if there is no such tag. */
async function tagTarget(github, tag) {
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

/**
 * Looks at the runs of the pull request for `sha` and says where they stand:
 * `{ state: "ok" }`, `{ state: "failed", workflow, conclusion }`,
 * `{ state: "closed" }`, `{ state: "merged" }` (by someone else, while this
 * waited), `{ state: "retargeted" }` (it no longer goes from develop to main) or
 * `{ state: "waiting", waiting: [...] }`. Runs are matched
 * by workflow file, event, head sha, head branch and head repository, because a
 * pull request run lists no pull requests of its own, and the newest run of a
 * workflow decides.
 */
async function lookOnce({ github, sha, number }) {
  const waiting = [];
  try {
    if (number !== undefined) {
      const pull = (await github.call({ step: "reading the pull request", path: `/pulls/${number}` })).body;
      if (pull.state !== "open") return { state: typeof pull.merged_at === "string" ? "merged" : "closed" };
      if (!isPromotion(pull)) return { state: "retargeted" };
      if (pull.head?.sha !== sha) waiting.push("the pull request's head to be that sha");
    }
    const answer = await github.call({
      step: "reading the workflow runs",
      path: "/actions/runs",
      query: { event: "pull_request", head_sha: sha, per_page: "100" },
    });
    const runs = Array.isArray(answer.body.workflow_runs) ? answer.body.workflow_runs : [];
    for (const { name, path } of REQUIRED_WORKFLOWS) {
      const matching = runs
        .filter(
          (run) =>
            run !== null &&
            typeof run === "object" &&
            typeof run.path === "string" &&
            run.path.split("@")[0] === path &&
            run.event === "pull_request" &&
            run.head_sha === sha &&
            run.head_branch === "develop" &&
            run.head_repository?.full_name === REPOSITORY,
        )
        .sort(
          (left, right) =>
            (Number(right.run_number) || 0) - (Number(left.run_number) || 0) ||
            String(right.created_at).localeCompare(String(left.created_at)),
        );
      const newest = matching[0];
      if (newest === undefined) {
        waiting.push(`${name} (no run yet)`);
      } else if (newest.status !== "completed") {
        waiting.push(`${name} (${word(newest.status)})`);
      } else if (newest.conclusion !== "success") {
        return { state: "failed", workflow: name, conclusion: word(newest.conclusion) };
      }
    }
  } catch (error) {
    // A network error while polling is "not yet"; an HTTP error is not.
    if (!(error instanceof GitHubError && error.noAnswer)) throw error;
    waiting.push("an answer from GitHub");
  }
  return waiting.length === 0 ? { state: "ok" } : { state: "waiting", waiting };
}

/** Polls `lookOnce` until it is settled or `boundMs` has passed. One last look is made at the bound. */
async function awaitChecks({ github, sha, number, now, sleep, boundMs, intervalMs }) {
  const deadline = now() + boundMs;
  for (;;) {
    const result = await lookOnce({ github, sha, number });
    if (result.state !== "waiting") return result;
    const left = deadline - now();
    if (left <= 0) return { state: "unchecked", waiting: result.waiting };
    await sleep(Math.min(intervalMs, left));
  }
}

/** Opens the promotion pull request, or reuses the open one. Resolves its number. */
async function pullRequestNumber({ github, open, out }) {
  if (open !== undefined) {
    const number = assertPositiveInteger(open.number, "the open pull request's number");
    out(`bot: reusing the open promotion pull request #${number}.`);
    return number;
  }
  const created = await github.call({
    step: "opening the promotion pull request",
    method: "POST",
    path: "/pulls",
    body: { title: PROMOTION_TITLE, head: "develop", base: "main", body: PROMOTION_BODY },
    ok: [201],
  });
  const number = assertPositiveInteger(created.body.number, "the new pull request's number");
  out(`bot: opened the promotion pull request #${number}.`);
  return number;
}

/** Merges with a merge commit, naming the sha so GitHub refuses if develop moved. Resolves the merge commit's sha. */
async function merge({ github, number, sha }) {
  let answer;
  try {
    answer = await github.call({
      step: "merging the pull request",
      method: "PUT",
      path: `/pulls/${number}/merge`,
      body: { merge_method: "merge", sha },
      ok: [200, 405, 409],
    });
  } catch (error) {
    if (error instanceof GitHubError && error.noAnswer) {
      throw new Stop(
        EXIT_UNCHECKED,
        `merging the pull request got no answer, so it is not known whether it merged. Run the same command again: it carries on from what exists.`,
      );
    }
    throw error;
  }
  if (answer.status === 409) {
    throw new Stop(EXIT_FAILED, "GitHub refused the merge because the pull request's head is no longer that sha: develop moved. Nothing was merged.");
  }
  if (answer.status === 405) {
    throw new Stop(EXIT_FAILED, "GitHub says the pull request cannot be merged (a check or a rule has not passed). Nothing was merged.");
  }
  if (answer.body.merged !== true) throw new Stop(EXIT_FAILED, "GitHub did not say the pull request was merged. Nothing was tagged.");
  return assertSha(answer.body.sha, "the merge commit");
}

/** The commit's tree, and the shas of its parents. */
async function commitOf(github, sha, step) {
  const { body } = await github.call({ step, path: `/git/commits/${assertSha(sha, "the commit")}` });
  const parents = Array.isArray(body.parents) ? body.parents.map((parent) => parent?.sha) : [];
  return { tree: assertSha(body.tree?.sha, "the commit's tree"), parents };
}

/**
 * Whether the merge commit is the sha merged in, with the sha's own tree. The tag is
 * made only if both hold: a merge commit whose tree differs means main holds
 * something develop does not.
 */
async function checkMerge({ github, sha, mergeSha }) {
  const merged = await commitOf(github, mergeSha, "reading the merge commit");
  if (!merged.parents.includes(sha)) {
    throw new Stop(
      EXIT_FAILED,
      `the pull request is merged as ${mergeSha}, but that commit does not have the sha as a parent, so nothing was tagged.`,
    );
  }
  const released = await commitOf(github, sha, "reading the sha's commit");
  if (merged.tree !== released.tree) {
    throw new Stop(
      EXIT_FAILED,
      `the pull request is merged as ${mergeSha}, but main's tree there differs from the tree of the sha, so nothing was tagged. Main holds something develop does not.`,
    );
  }
}

async function promote({ parsed, github, now, sleep, boundMs, intervalMs, out }) {
  const { version, sha, releaseOrderDone } = parsed;
  const tag = `v${version}`;

  // Reads first, so that every refusal leaves GitHub as it was.
  let packageVersion;
  try {
    const missing = "package.json was not found at that sha, so it is not a commit of this repository";
    packageVersion = JSON.parse(await readText(github, "package.json", sha, missing))?.version;
  } catch (error) {
    if (error instanceof SyntaxError) throw new Stop(EXIT_FAILED, "package.json at that sha is not JSON");
    throw error;
  }
  if (packageVersion !== version) {
    throw new Stop(EXIT_FAILED, `package.json at that sha says ${shown(packageVersion)}, not ${version}. Bump the version first.`);
  }

  const changelog = await readText(github, "CHANGELOG.md", sha, `CHANGELOG.md was not found at that sha, so it has no entry for ${version}.`);
  const section = findVersionSection(changelog, version);
  if (section === undefined) {
    throw new Stop(
      EXIT_FAILED,
      `CHANGELOG.md at that sha has no heading for ${version}. Write its entry and push it first: nothing else checks for one when this tool pushes.`,
    );
  }
  const hold = releaseOrderHeading(section);
  if (hold !== undefined && !releaseOrderDone) {
    throw new Stop(
      EXIT_FAILED,
      `CHANGELOG.md's section for ${version} has the heading ${shown(hold)}: this release depends on something that must be live first. When it is, run the same command again with ${RELEASE_ORDER_OPTION}.`,
    );
  }
  if (hold === undefined && releaseOrderDone) {
    throw new Stop(EXIT_FAILED, `${RELEASE_ORDER_OPTION} was given, but CHANGELOG.md's section for ${version} has no "Release order" heading, so it means nothing.`);
  }

  const { body: pulls } = await github.call({
    step: "listing the promotion pull requests",
    path: "/pulls",
    query: { state: "all", base: "main", head: `${REPOSITORY_OWNER}:develop`, sort: "created", direction: "desc", per_page: "100" },
    shape: "array",
  });
  const mergedPull = pulls.find((pull) => isPromotion(pull) && typeof pull.merged_at === "string" && pull.head.sha === sha);
  const openPull = pulls.find((pull) => isPromotion(pull) && pull.state === "open");
  const mergedAs = mergedPull === undefined ? undefined : assertSha(mergedPull.merge_commit_sha, "the merged pull request's merge commit");

  const existing = await tagTarget(github, tag);
  if (existing !== undefined) {
    throw new Stop(
      EXIT_FAILED,
      existing === mergedAs
        ? `the release is already tagged there: ${tag} is the merge commit ${mergedAs} of this sha.`
        : `the tag ${tag} already exists, so ${version} cannot be released again.`,
    );
  }

  // Develop may have moved on after a merge, which is done and fixed, so the check
  // that the sha is the current develop applies to a sha that is not merged yet.
  if (mergedAs === undefined) {
    const develop = await github.call({ step: "reading develop", path: "/git/ref/heads/develop" });
    if (assertSha(develop.body.object?.sha, "develop's commit") !== sha) {
      throw new Stop(EXIT_FAILED, "that sha is not the current develop on GitHub. Push first, then release the develop that is there.");
    }
  }

  // Writes start here.
  let number;
  if (mergedAs === undefined) {
    number = await pullRequestNumber({ github, open: openPull, out });
  } else {
    out(`bot: that sha is already merged as ${mergedAs}; carrying on from there.`);
  }

  out("bot: waiting for verify, verify-authorship and verify-publishable to succeed for that sha.");
  const checks = await awaitChecks({ github, sha, number, now, sleep, boundMs, intervalMs });
  const nothing = mergedAs === undefined ? "Nothing was merged." : "Nothing was tagged.";
  if (checks.state === "failed") {
    throw new Stop(EXIT_FAILED, `the ${checks.workflow} run for that sha did not succeed (${checks.conclusion}). ${nothing}`);
  }
  if (checks.state === "closed") {
    throw new Stop(EXIT_FAILED, `the promotion pull request #${number} is no longer open. Nothing was merged. Run the command again.`);
  }
  if (checks.state === "merged") {
    throw new Stop(
      EXIT_FAILED,
      `the promotion pull request #${number} was merged while this waited, and not by this run, so nothing was tagged. If it was merged at that sha, run the same command again: it carries on from the merge.`,
    );
  }
  if (checks.state === "retargeted") {
    throw new Stop(EXIT_FAILED, `the promotion pull request #${number} no longer goes from develop to main. Nothing was merged.`);
  }
  if (checks.state === "unchecked") {
    throw new Stop(
      EXIT_UNCHECKED,
      `could not check: after ${Math.round(boundMs / 60_000)} minute(s) still waiting for ${checks.waiting.join(", ")}. ${nothing} Run the command again to carry on.`,
    );
  }

  const mergeSha = mergedAs ?? (await merge({ github, number, sha }));
  if (mergedAs === undefined) out(`bot: merged the pull request as ${mergeSha}.`);

  try {
    await checkMerge({ github, sha, mergeSha });
    const created = await github.call({
      step: "creating the tag",
      method: "POST",
      path: "/git/refs",
      body: { ref: `refs/tags/${tag}`, sha: mergeSha },
      ok: [201],
    });
    if (created.body.object?.sha !== undefined && created.body.object.sha !== mergeSha) {
      throw new Stop(EXIT_FAILED, `GitHub made the tag ${tag} at a different commit than ${mergeSha}. Look at it before doing anything else.`);
    }
  } catch (error) {
    if (error instanceof GitHubError) {
      throw new Stop(EXIT_FAILED, `${error.message}. The merge is done as ${mergeSha}; run the same command again to carry on.`);
    }
    throw error;
  }

  out(`bot: released ${version}.`);
  out(`  tag:           ${tag}`);
  out(`  merge commit:  ${mergeSha}`);
  out(
    `  next:          check staging, then run \`npm run bot -- production ${version} ${mergeSha}\` (the production verb comes in a later change to this tool; until it is there, deploy production the way you did before)`,
  );
  return EXIT_DONE;
}

/**
 * Runs the release. `mint`, `fetch`, `now`, `sleep`, `out` and `fail` are arguments
 * so a test runs it against an in-memory GitHub, with a fake clock and no network.
 */
export async function runRelease({
  args,
  mint = mintInstallationToken,
  fetch = globalThis.fetch,
  now = () => performance.now(),
  sleep = sleepFor,
  boundMs = CHECK_BOUND_MS,
  intervalMs = POLL_INTERVAL_MS,
  timeoutMs,
  out = console.log,
  fail = console.error,
}) {
  const parsed = parseReleaseArguments(args);
  if (!parsed.ok) {
    fail(`bot: ${parsed.message}`);
    return EXIT_FAILED;
  }

  let minted;
  try {
    minted = await mint({ permissions: { ...RELEASE_PERMISSIONS } });
  } catch (error) {
    fail(`bot: ${error instanceof BotTokenError ? error.message : "could not get a token"}`);
    return EXIT_FAILED;
  }
  if (!isUsableToken(minted?.token)) {
    fail("bot: refusing to start without a usable token.");
    return EXIT_FAILED;
  }

  try {
    const github = createGitHub({ token: minted.token, fetch, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
    return await promote({ parsed, github, now, sleep, boundMs, intervalMs, out });
  } catch (error) {
    if (error instanceof Stop) {
      fail(`bot: ${error.message}`);
      return error.code;
    }
    if (error instanceof GitHubError) {
      fail(`bot: ${error.message}.`);
      return EXIT_FAILED;
    }
    fail("bot: the release stopped on an unexpected error.");
    return EXIT_FAILED;
  }
}
