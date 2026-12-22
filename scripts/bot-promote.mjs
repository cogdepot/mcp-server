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
 *     has no tag yet, and no higher version is tagged (publishing makes the newest
 *     tag the latest release, so an old commit is never tagged over a newer one);
 *   - the sha is the current develop on GitHub, and CHANGELOG.md at that sha has a
 *     level 2 heading for the version (the push hook that asks for one cannot see
 *     this tool's own push);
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
 * Exit codes: 0 done, 1 refused or failed, 2 could not check (the wait ran out, the
 * tags were too many to read them all, or the merge call or the tag call got no
 * answer, a server error or a success whose answer could not be read, so what it
 * did is not known).
 */

import { EXIT_DONE, EXIT_FAILED, EXIT_UNCHECKED } from "./bot-git.mjs";
import { GitHubError, REPOSITORY, assertPositiveInteger, assertSha } from "./bot-github.mjs";
import {
  RELEASE_ORDER_OPTION,
  Stop,
  isHigherVersion,
  parseVersionAndSha,
  readText,
  releaseOrderState,
  runVerb,
  shown,
  sleepFor,
  tagTarget,
  versionNumbers,
  versionSectionAt,
  word,
} from "./bot-verb.mjs";
import { REPOSITORY_OWNER } from "./bot-token.mjs";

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

/** Reads the command line: `<version> <sha>` and, before or after them, `--release-order-done`. */
export function parseReleaseArguments(args) {
  return parseVersionAndSha({ args, verb: "release", usage: RELEASE_USAGE });
}

/** Whether a pull request goes from develop to main, as a promotion does. */
const isPromotion = (pull) => pull?.base?.ref === "main" && pull?.head?.ref === "develop";

/** How many tags one look at the list may span before it is too many to be sure of. */
const TAG_PAGES = 20;

/**
 * The highest `v<MAJOR.MINOR.PATCH>` tag, or undefined if there is none. The answer is
 * ordered as text, so the versions are compared as numbers; a ref that is not exactly
 * `refs/tags/v` and three numbers is ignored. It reads page after page until one brings
 * nothing new, so it is right whether the API pages its answer or sends it whole.
 */
async function highestTag(github) {
  const seen = new Set();
  let highest;
  for (let page = 1; page <= TAG_PAGES; page += 1) {
    const { body } = await github.call({
      step: "listing the tags",
      path: "/git/matching-refs/tags/v",
      query: { per_page: "100", page: String(page) },
      shape: "array",
    });
    let fresh = 0;
    for (const entry of body) {
      const ref = entry?.ref;
      if (typeof ref !== "string" || seen.has(ref)) continue;
      seen.add(ref);
      fresh += 1;
      const version = /^refs\/tags\/v(.+)$/.exec(ref)?.[1];
      if (versionNumbers(version) !== undefined && (highest === undefined || isHigherVersion(version, highest))) highest = version;
    }
    if (fresh === 0) return highest === undefined ? undefined : `v${highest}`;
  }
  throw new Stop(EXIT_UNCHECKED, "there are more tags than this tool will read, so it cannot be sure that no higher version is tagged. Nothing was changed.");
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
    // A server error is an answer, but not one that says the merge did not happen.
    if (error instanceof GitHubError && Number.isInteger(error.status) && error.status >= 500) {
      throw new Stop(
        EXIT_UNCHECKED,
        `${error.message}, so it is not known whether it merged. Run the same command again: it carries on from what exists.`,
      );
    }
    // A 2xx says the merge happened, even when the rest of the answer cannot be read.
    if (error instanceof GitHubError && Number.isInteger(error.status) && error.status >= 200 && error.status < 300) {
      throw new Stop(
        EXIT_UNCHECKED,
        `GitHub answered that it merged the pull request (HTTP ${error.status}), but the answer could not be read, so the merge commit is not known and nothing was tagged. Run the same command again: it carries on from the merge.`,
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

  const section = await versionSectionAt({
    github,
    sha,
    version,
    missing: `CHANGELOG.md was not found at that sha, so it has no entry for ${version}.`,
  });
  if (section === undefined) {
    throw new Stop(
      EXIT_FAILED,
      `CHANGELOG.md at that sha has no heading for ${version} at level 2, as in "## ${version}". Write its entry and push it first: nothing else checks for one when this tool pushes.`,
    );
  }
  const hold = releaseOrderState(section, releaseOrderDone);
  if (hold.state === "held") {
    throw new Stop(
      EXIT_FAILED,
      `CHANGELOG.md's section for ${version} has the heading ${shown(hold.heading)}: this release depends on something that must be live first. When it is, run the same command again with ${RELEASE_ORDER_OPTION}.`,
    );
  }
  if (hold.state === "meaningless") {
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

  // Whatever else is true of the sha, an older version is never tagged over a newer one:
  // publishing makes the newest tag npm's latest, so tagging an old commit now would
  // ship old code as the latest release. This holds for a sha that is already merged too.
  const higher = await highestTag(github);
  if (higher !== undefined && isHigherVersion(higher.slice(1), version)) {
    throw new Stop(
      EXIT_FAILED,
      `the tag ${higher} already exists and is a higher version than ${version}, so tagging ${tag} would make an older commit the latest release. Nothing was changed.`,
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

  // The checks of the merge are reads, so a failure there means no tag was made.
  try {
    await checkMerge({ github, sha, mergeSha });
  } catch (error) {
    if (error instanceof GitHubError) {
      throw new Stop(EXIT_FAILED, `${error.message}. The merge is done as ${mergeSha}; run the same command again to carry on.`);
    }
    throw error;
  }

  let created;
  try {
    created = await github.call({
      step: "creating the tag",
      method: "POST",
      path: "/git/refs",
      body: { ref: `refs/tags/${tag}`, sha: mergeSha },
      ok: [201],
    });
  } catch (error) {
    // No answer, or a server error, does not say the tag was not made.
    if (error instanceof GitHubError && (error.noAnswer || (Number.isInteger(error.status) && error.status >= 500))) {
      throw new Stop(
        EXIT_UNCHECKED,
        `${error.message}, so it is not known whether ${tag} was made. The merge is done as ${mergeSha}. Run the same command again: if the tag was made, it will say the release is already tagged there.`,
      );
    }
    // A 2xx says the tag was made, even when the rest of the answer cannot be read.
    if (error instanceof GitHubError && Number.isInteger(error.status) && error.status >= 200 && error.status < 300) {
      throw new Stop(
        EXIT_UNCHECKED,
        `GitHub answered that it made ${tag} (HTTP ${error.status}), but the answer could not be read, so where it points was not checked. The merge is done as ${mergeSha}. Run the same command again: it will say whether the release is tagged there.`,
      );
    }
    if (error instanceof GitHubError) {
      throw new Stop(EXIT_FAILED, `${error.message}. The merge is done as ${mergeSha}; run the same command again to carry on.`);
    }
    throw error;
  }
  if (created.body.object?.sha !== undefined && created.body.object.sha !== mergeSha) {
    throw new Stop(EXIT_FAILED, `GitHub made the tag ${tag} at a different commit than ${mergeSha}. Look at it before doing anything else.`);
  }

  out(`bot: released ${version}.`);
  out(`  tag:           ${tag}`);
  out(`  merge commit:  ${mergeSha}`);
  out(
    `  next:          check staging, then run \`npm run bot -- production ${version} ${mergeSha}\` (until deploy.yml deploys on a production/v* tag, that command starts nothing: deploy production the way you did before instead)`,
  );
  return EXIT_DONE;
}

/**
 * Runs the release. `mint`, `fetch`, `now`, `sleep`, `out` and `fail` are arguments
 * so a test runs it against an in-memory GitHub, with a fake clock and no network.
 */
export async function runRelease({
  args,
  mint,
  fetch,
  now = () => performance.now(),
  sleep = sleepFor,
  boundMs = CHECK_BOUND_MS,
  intervalMs = POLL_INTERVAL_MS,
  timeoutMs,
  out = console.log,
  fail = console.error,
}) {
  return runVerb({
    args,
    parse: parseReleaseArguments,
    permissions: RELEASE_PERMISSIONS,
    mint,
    fetch,
    timeoutMs,
    fail,
    name: "the release",
    run: (github, parsed) => promote({ parsed, github, now, sleep, boundMs, intervalMs, out }),
  });
}
