/**
 * `bot retry <run id>`: re-runs the failed jobs of one failed run, as the release bot,
 * so that a failed publish or deploy never needs a personal login to be tried again.
 *
 *   npm run bot -- retry <run id>
 *
 * It re-runs only what is plainly a release's own, and refuses anything else:
 *
 *   - the run is of this repository and of its own code (not a fork's), from
 *     `publish.yml` or `deploy.yml`, started by a push or by hand;
 *   - it ran on `v<x.y.z>`, or on `production/v<x.y.z>` (`deploy.yml` only), and that
 *     tag exists at the commit the run used;
 *   - it finished and did not succeed (failure, timed out or cancelled);
 *   - it started within the last 30 days, which is as long as GitHub lets a run be
 *     re-run; after that the remedy is a new patch version;
 *   - no higher version of the same kind is tagged, because a retried publish would
 *     make npm's latest an older version again, and a retried deploy would put an old
 *     version on a stage.
 *
 * Every read comes before the one write, so a refusal changes nothing on GitHub. It
 * does not wait for the result of the re-run.
 *
 * A re-run of a publish repeats only the failed jobs and the ones after them, so the checks of
 * its first job are not repeated: the job that publishes to npm refuses, in its own words, if
 * they passed more than an hour before, and then the way on is a run started by hand from the
 * tag. The output says so. A re-run that only has to reach the registry is not affected, since
 * that job's check comes after its skip for a version npm already serves.
 *
 * A re-run made here is made by the bot, which is what deploy.yml's production job
 * needs: it runs only when the bot started the run, so a production deploy cannot be
 * repeated by anyone else. Its first step still asks staging, so a production re-run
 * fails again once staging serves a later release.
 *
 * Exit codes: 0 re-run started; 1 refused or failed; 2 the call got no answer, a
 * server error or a success it could not read, or the tags were too many to read, so
 * what it did is not known.
 */

import { EXIT_DONE, EXIT_FAILED, EXIT_UNCHECKED } from "./bot-git.mjs";
import { GitHubError, REPOSITORY, assertSha } from "./bot-github.mjs";
import { Stop, VERSION_PATTERN, highestTag, isHigherVersion, runVerb, shown, tagTarget, word } from "./bot-verb.mjs";

/** What a re-run needs and nothing more: `actions` to re-run, `contents` to read the tag. */
export const RETRY_PERMISSIONS = Object.freeze({ actions: "write", contents: "read" });

export const RETRY_USAGE =
  "retry <run id>   re-run the failed jobs of one failed publish or deploy run of a release tag or a production tag";

/** GitHub lets a run be re-run for 30 days after it first started. */
export const RERUN_WINDOW_DAYS = 30;
export const RERUN_WINDOW_MS = RERUN_WINDOW_DAYS * 24 * 60 * 60 * 1000;

/** The workflows a retry may touch, by file, and which kinds of tag each runs on. */
const WORKFLOWS = Object.freeze({
  ".github/workflows/publish.yml": Object.freeze({ name: "publish", kinds: Object.freeze(["release"]) }),
  ".github/workflows/deploy.yml": Object.freeze({ name: "deploy", kinds: Object.freeze(["release", "production"]) }),
});
const EVENTS = Object.freeze(["push", "workflow_dispatch"]);
const FAILED_CONCLUSIONS = Object.freeze(["failure", "timed_out", "cancelled"]);
const TAG_PREFIX = Object.freeze({ release: "v", production: "production/v" });

/** Reads the command line: one run id, digits only. */
export function parseRetryArguments(args) {
  if (args.length !== 1) return { ok: false, message: `retry takes one argument, the run id.\n  ${RETRY_USAGE}` };
  const argument = String(args[0]);
  if (!/^[1-9]\d*$/.test(argument) || !Number.isSafeInteger(Number(argument))) {
    return { ok: false, message: `${shown(argument)} is not a run id: digits only, with no leading zero, no sign and no address` };
  }
  return { ok: true, id: Number(argument) };
}

/** The kind and version a tag name carries, or undefined if it is not exactly `v<x.y.z>` or `production/v<x.y.z>`. */
function refOf(branch) {
  const match = typeof branch === "string" ? /^(production\/)?v(.+)$/.exec(branch) : null;
  if (match === null || !VERSION_PATTERN.test(match[2])) return undefined;
  return { kind: match[1] === undefined ? "release" : "production", version: match[2] };
}

const refuse = (message) => new Stop(EXIT_FAILED, message);

async function retry({ parsed, github, now, out }) {
  const { id } = parsed;
  const page = `https://github.com/${REPOSITORY}/actions/runs/${id}`;

  // Reads first: the one write comes after every one of them.
  const found = await github.call({ step: "reading the run", path: `/actions/runs/${id}`, ok: [200, 404] });
  if (found.status === 404) throw refuse("no run with that id was found in this repository.");
  const run = found.body;

  if (run.id !== id) throw refuse("GitHub answered with a different run than the one asked for.");
  if (run.repository?.full_name !== REPOSITORY) throw refuse(`that run is not of ${REPOSITORY}.`);
  if (run.head_repository?.full_name !== REPOSITORY) throw refuse(`that run is of code from outside ${REPOSITORY}, a fork's, which is not re-run here.`);

  // Only the table's own entries: a name such as `constructor` is not a workflow.
  const file = typeof run.path === "string" ? run.path.split("@")[0] : undefined;
  const workflow = file !== undefined && Object.hasOwn(WORKFLOWS, file) ? WORKFLOWS[file] : undefined;
  if (workflow === undefined) throw refuse("only runs of publish.yml and deploy.yml are re-run.");
  if (!EVENTS.includes(run.event)) throw refuse(`only a run started by a push or by hand is re-run, not one started by ${shown(run.event)}.`);

  const ref = refOf(run.head_branch);
  if (ref === undefined) {
    throw refuse(`that run is of ${shown(run.head_branch)}, which is neither v<x.y.z> nor production/v<x.y.z>.`);
  }
  if (!workflow.kinds.includes(ref.kind)) {
    throw refuse(`${workflow.name}.yml is only re-run from v<x.y.z>, not from ${run.head_branch}.`);
  }

  if (run.status !== "completed") throw refuse(`that run has not finished (${word(run.status)}), so there is nothing failed to re-run yet.`);
  if (!FAILED_CONCLUSIONS.includes(run.conclusion)) {
    throw refuse(`that run did not fail (${word(run.conclusion)}), so there is nothing to re-run.`);
  }

  if (typeof run.created_at !== "string" || Number.isNaN(Date.parse(run.created_at))) {
    throw refuse("that run's start time cannot be read, so it is not known whether GitHub still allows a re-run.");
  }
  if (now() - Date.parse(run.created_at) > RERUN_WINDOW_MS) {
    throw refuse(
      `that run started more than ${RERUN_WINDOW_DAYS} days ago. GitHub allows a re-run for ${RERUN_WINDOW_DAYS} days, so the remedy is a new patch version.`,
    );
  }

  const sha = assertSha(run.head_sha, "the run's commit");
  const tagged = await tagTarget(github, run.head_branch);
  if (tagged === undefined) throw refuse(`the tag ${run.head_branch} does not exist, so there is no release to re-run.`);
  if (tagged !== sha) throw refuse(`the tag ${run.head_branch} is at ${tagged}, not at the commit ${sha} that run used.`);

  const higher = await highestTag(github, TAG_PREFIX[ref.kind]);
  if (higher !== undefined && isHigherVersion(higher.version, ref.version)) {
    throw refuse(
      `the tag ${higher.tag} already exists and is a higher version than ${ref.version}, so re-running ${run.head_branch} would bring the older one back. Nothing was re-run.`,
    );
  }

  // The one write. Its answer is its status: GitHub says nothing in the body of a 201.
  let answer;
  try {
    answer = await github.call({
      step: "re-running the failed jobs",
      method: "POST",
      path: `/actions/runs/${id}/rerun-failed-jobs`,
      ok: [201, 403, 404, 409, 422],
      shape: "none",
    });
  } catch (error) {
    const status = error instanceof GitHubError ? error.status : undefined;
    const unknown =
      error instanceof GitHubError && (error.noAnswer || (Number.isInteger(status) && (status >= 500 || (status >= 200 && status < 300))));
    if (unknown) {
      throw new Stop(
        EXIT_UNCHECKED,
        `${error.message}, so it is not known whether the failed jobs were re-run. Look at ${page} before trying again.`,
      );
    }
    throw error;
  }
  if (answer.status !== 201) {
    throw refuse(`GitHub refused to re-run the failed jobs (HTTP ${answer.status}); as far as GitHub says, nothing was re-run.`);
  }

  out(`bot: re-ran the failed jobs of run ${id} (${workflow.name}, ${run.head_branch}).`);
  out(`  run:   ${id}`);
  out(`  url:   ${page}`);
  out("  This did not wait for the result: watch the run.");
  if (workflow.name === "publish") {
    // The job that publishes to npm refuses gates that passed more than an hour before
    // (MAX_GATE_AGE_SECONDS in publish.yml), and a re-run does not repeat them.
    out("  Only the failed jobs, and the jobs that wait for them, run again. If publish-npm is one of them and the");
    out("  checks passed more than an hour ago, it refuses on purpose: start publish.yml by hand from the tag instead,");
    out("  which runs every job again.");
  }
  return EXIT_DONE;
}

/**
 * Runs the retry. `mint`, `fetch`, `now` (wall time, in milliseconds), `out` and `fail`
 * are arguments so a test runs it against an in-memory GitHub and no network.
 */
export async function runRetry({ args, mint, fetch, now = () => Date.now(), timeoutMs, out = console.log, fail = console.error }) {
  return runVerb({
    args,
    parse: parseRetryArguments,
    permissions: RETRY_PERMISSIONS,
    mint,
    fetch,
    timeoutMs,
    fail,
    name: "the retry",
    run: (github, parsed) => retry({ parsed, github, now, out }),
  });
}
