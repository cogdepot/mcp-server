/**
 * `bot production <version> <sha>`: starts the production deploy of a release, as the
 * release bot, by creating the tag `production/v<version>`.
 *
 *   npm run bot -- production <version> <sha> [--release-order-done]
 *
 * The sha is the commit `v<version>` points at, which `release` prints. A deploy to
 * production is the one step here that cannot be undone by tidying, so this refuses
 * unless every earlier step is on record:
 *
 *   - `v<version>` exists, at that sha;
 *   - the newest `deploy.yml` run of that tag, at that sha, has succeeded, whether the
 *     tag push started it or somebody started it by hand from the tag, as the
 *     recovery path allows (a run that is missing, one that has not finished and one
 *     that did not succeed are three different refusals);
 *   - CHANGELOG.md at that sha has a level 2 heading for the version, and if the
 *     version's section has a "Release order" heading, what it names must be live on
 *     production (a yes given for staging does not cover it), said with
 *     `--release-order-done`;
 *   - `production/v<version>` does not exist yet.
 *
 * Then it creates `production/v<version>` at that commit, waits (at most two minutes)
 * for the deploy run that tag starts, and prints its id and address. It does not wait
 * for the deploy to finish. It never moves or deletes a tag.
 *
 * Every read comes before the one write, so a refusal changes nothing on GitHub.
 *
 * Exit codes: 0 tagged and the run seen; 1 refused or failed; 2 could not check: the
 * tag call got no answer or a server error, so it is not known whether it was made;
 * or GitHub answered that it was made and the answer could not be read; or it was
 * made and its run was not seen in time.
 */

import { EXIT_DONE, EXIT_FAILED, EXIT_UNCHECKED } from "./bot-git.mjs";
import { GitHubError, REPOSITORY } from "./bot-github.mjs";
import {
  RELEASE_ORDER_OPTION,
  Stop,
  parseVersionAndSha,
  releaseOrderState,
  runVerb,
  shown,
  sleepFor,
  tagTarget,
  versionSectionAt,
  word,
} from "./bot-verb.mjs";

/**
 * What the production tag needs and nothing more: `contents` to create the tag,
 * `workflows` because the tagged commit may carry a changed workflow file, and
 * `actions` to read the deploy runs.
 */
export const PRODUCTION_PERMISSIONS = Object.freeze({ contents: "write", workflows: "write", actions: "read" });

/** The workflow that deploys, by its file. */
export const DEPLOY_WORKFLOW = "deploy.yml";
export const DEPLOY_PATH = `.github/workflows/${DEPLOY_WORKFLOW}`;

export const RUN_BOUND_MS = 2 * 60_000;
export const RUN_POLL_INTERVAL_MS = 10_000;

export const PRODUCTION_USAGE =
  "production <version> <sha> [--release-order-done]   tag production/v<version> at the commit v<version> points at, which starts the production deploy";

/** Reads the command line: `<version> <sha>` and, before or after them, `--release-order-done`. */
export function parseProductionArguments(args) {
  return parseVersionAndSha({ args, verb: "production", usage: PRODUCTION_USAGE });
}

/** How a deploy of a tag is started: by pushing the tag, or by hand from the tag as the recovery path. */
const TAG_RUN_EVENTS = Object.freeze(["push", "workflow_dispatch"]);
/** The run a new tag starts is started by the push of that tag, and by nothing else. */
const PUSH_ONLY = Object.freeze(["push"]);

/**
 * When a run last started, as a time, or the oldest time if it cannot be read. GitHub
 * lists one entry per run, at its latest attempt, and a re-run keeps the run's number
 * and `created_at` while `run_started_at` moves to the re-run, so only that says which
 * run was last tried; `created_at` stands in when it is missing.
 */
function startedAt(run) {
  const time = Date.parse(run.run_started_at ?? run.created_at);
  return Number.isNaN(time) ? Number.NEGATIVE_INFINITY : time;
}

/**
 * The newest `deploy.yml` run of `branch` (a tag name) at `sha` that was started by one
 * of `events`, or undefined. The query narrows the answer, and every run is matched
 * again here by workflow file, event, branch and commit, because a query is not a
 * promise. Runs of every event in `events` compete, and the one that started last
 * decides; the run number and then the attempt break a tie.
 */
async function newestDeployRun({ github, branch, sha, events, step }) {
  const { body } = await github.call({
    step,
    path: `/actions/workflows/${DEPLOY_WORKFLOW}/runs`,
    query: { branch, per_page: "100" },
  });
  const runs = Array.isArray(body.workflow_runs) ? body.workflow_runs : [];
  return runs
    .filter(
      (run) =>
        run !== null &&
        typeof run === "object" &&
        typeof run.path === "string" &&
        run.path.split("@")[0] === DEPLOY_PATH &&
        events.includes(run.event) &&
        run.head_branch === branch &&
        run.head_sha === sha,
    )
    .sort((left, right) => {
      // `Number.NEGATIVE_INFINITY` for an unreadable time, so compare, never subtract.
      const leftStarted = startedAt(left);
      const rightStarted = startedAt(right);
      if (leftStarted !== rightStarted) return leftStarted > rightStarted ? -1 : 1;
      return (
        (Number(right.run_number) || 0) - (Number(left.run_number) || 0) ||
        (Number(right.run_attempt) || 0) - (Number(left.run_attempt) || 0)
      );
    })[0];
}

/** Waits, within the bound, for the deploy run the production tag starts. Resolves the run, or undefined. */
async function awaitDeployRun({ github, branch, sha, now, sleep, boundMs, intervalMs, tag }) {
  const deadline = now() + boundMs;
  for (;;) {
    try {
      const run = await newestDeployRun({ github, branch, sha, events: PUSH_ONLY, step: "looking for the deploy run" });
      if (run !== undefined) return run;
    } catch (error) {
      // The tag is made, so nothing here is a refusal. A network error is "not yet";
      // an HTTP error is reported as the run not being seen, with the tag named.
      if (!(error instanceof GitHubError)) throw error;
      if (!error.noAnswer) {
        throw new Stop(
          EXIT_UNCHECKED,
          `${tag} IS made at ${sha}, but looking for its deploy run failed (${error.message}). Look at the Actions page for it.`,
        );
      }
    }
    const left = deadline - now();
    if (left <= 0) return undefined;
    await sleep(Math.min(intervalMs, left));
  }
}

async function produce({ parsed, github, now, sleep, boundMs, intervalMs, out }) {
  const { version, sha, releaseOrderDone } = parsed;
  const releaseTag = `v${version}`;
  const productionTag = `production/v${version}`;

  // Reads first: the one write comes after every one of them.
  const released = await tagTarget(github, releaseTag);
  if (released === undefined) {
    throw new Stop(EXIT_FAILED, `the tag ${releaseTag} does not exist, so there is nothing to deploy. Release ${version} first.`);
  }
  if (released !== sha) {
    throw new Stop(EXIT_FAILED, `the tag ${releaseTag} does not point at that sha, but at ${released}. Name the commit the tag points at.`);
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
      `CHANGELOG.md at that sha has no heading for ${version} at level 2, as in "## ${version}", so what this release does is not on record.`,
    );
  }
  const hold = releaseOrderState(section, releaseOrderDone);
  if (hold.state === "held") {
    throw new Stop(
      EXIT_FAILED,
      `CHANGELOG.md's section for ${version} has the heading ${shown(hold.heading)}: this release depends on something that must be live on production first, and a yes given for staging does not cover it. When it is live on production, run the same command again with ${RELEASE_ORDER_OPTION}.`,
    );
  }
  if (hold.state === "meaningless") {
    throw new Stop(
      EXIT_FAILED,
      `${RELEASE_ORDER_OPTION} was given, but CHANGELOG.md's section for ${version} has no "Release order" heading, so it means nothing.`,
    );
  }

  const deployed = await newestDeployRun({
    github,
    branch: releaseTag,
    sha,
    events: TAG_RUN_EVENTS,
    step: "reading the deploy runs of the release tag",
  });
  if (deployed === undefined) {
    throw new Stop(EXIT_FAILED, `no deploy run of ${releaseTag} at that sha was found, so nothing says it deployed. Nothing was tagged.`);
  }
  if (deployed.status !== "completed") {
    throw new Stop(
      EXIT_FAILED,
      `the deploy run of ${releaseTag} has not finished (${word(deployed.status)}). Wait for it, then run the command again. Nothing was tagged.`,
    );
  }
  if (deployed.conclusion !== "success") {
    throw new Stop(EXIT_FAILED, `the deploy run of ${releaseTag} did not succeed (${word(deployed.conclusion)}). Nothing was tagged.`);
  }

  const existing = await tagTarget(github, productionTag);
  if (existing !== undefined) {
    throw new Stop(
      EXIT_FAILED,
      existing === sha
        ? `${productionTag} already exists, at this same commit, so its deploy was already started. Look at its run on the Actions page. Nothing was changed.`
        : `${productionTag} already exists, at ${existing} and not at this sha. Nothing was changed, and a tag is never moved.`,
    );
  }

  // The one write.
  let created;
  try {
    created = await github.call({
      step: "creating the production tag",
      method: "POST",
      path: "/git/refs",
      body: { ref: `refs/tags/${productionTag}`, sha },
      ok: [201, 422],
    });
  } catch (error) {
    if (error instanceof GitHubError && error.noAnswer) {
      throw new Stop(
        EXIT_UNCHECKED,
        `creating ${productionTag} got no answer, so it is not known whether it was made. Run the same command again: if it was made, it will say it already exists, and where.`,
      );
    }
    // A server error is an answer, but not one that says the tag was not made.
    if (error instanceof GitHubError && Number.isInteger(error.status) && error.status >= 500) {
      throw new Stop(
        EXIT_UNCHECKED,
        `${error.message}, so it is not known whether ${productionTag} was made. Run the same command again: if it was made, it will say it already exists, and where.`,
      );
    }
    // A 2xx says the tag was made, even when the rest of the answer cannot be read.
    if (error instanceof GitHubError && Number.isInteger(error.status) && error.status >= 200 && error.status < 300) {
      throw new Stop(
        EXIT_UNCHECKED,
        `GitHub answered that it made ${productionTag} (HTTP ${error.status}), but the answer could not be read, so where it points was not checked and its deploy run was not looked for. Run the same command again: it will say it already exists, and where.`,
      );
    }
    throw error;
  }
  if (created.status === 422) {
    throw new Stop(
      EXIT_FAILED,
      `GitHub could not create ${productionTag} (HTTP 422); it may exist now. Run the same command again to see.`,
    );
  }
  if (created.body.object?.sha !== undefined && created.body.object.sha !== sha) {
    throw new Stop(EXIT_FAILED, `GitHub made ${productionTag} at a different commit than ${sha}. Look at it before doing anything else.`);
  }
  out(`bot: tagged ${productionTag} at ${sha}.`);

  const run = await awaitDeployRun({ github, branch: productionTag, sha, now, sleep, boundMs, intervalMs, tag: productionTag });
  if (run === undefined) {
    throw new Stop(
      EXIT_UNCHECKED,
      `${productionTag} IS made at ${sha}, but no deploy run for it was seen within ${Math.round(boundMs / 60_000)} minute(s). Look at the Actions page for it.`,
    );
  }
  // The address is built from the repository and this number, never from what the answer
  // says its address is.
  if (!Number.isSafeInteger(run.id) || run.id <= 0) {
    throw new Stop(EXIT_UNCHECKED, `${productionTag} IS made at ${sha}, but the deploy run it started has no usable id. Look at the Actions page for it.`);
  }
  const id = run.id;
  out(`bot: the production deploy was started.`);
  out(`  run:   ${id}`);
  out(`  url:   https://github.com/${REPOSITORY}/actions/runs/${id}`);
  out("  This did not wait for the deploy to finish: watch the run.");
  return EXIT_DONE;
}

/**
 * Runs the production verb. `mint`, `fetch`, `now`, `sleep`, `out` and `fail` are
 * arguments so a test runs it against an in-memory GitHub, with a fake clock and no
 * network.
 */
export async function runProduction({
  args,
  mint,
  fetch,
  now = () => performance.now(),
  sleep = sleepFor,
  boundMs = RUN_BOUND_MS,
  intervalMs = RUN_POLL_INTERVAL_MS,
  timeoutMs,
  out = console.log,
  fail = console.error,
}) {
  return runVerb({
    args,
    parse: parseProductionArguments,
    permissions: PRODUCTION_PERMISSIONS,
    mint,
    fetch,
    timeoutMs,
    fail,
    name: "the production verb",
    run: (github, parsed) => produce({ parsed, github, now, sleep, boundMs, intervalMs, out }),
  });
}
