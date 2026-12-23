/**
 * `bot push <sha>`: pushes one commit to origin's develop as the release bot.
 *
 *   npm run bot -- push <sha>
 *
 * The commit must be the local develop, must contain origin's develop (so the push
 * moves develop forward and never rewrites it), and origin must be this repository
 * over https. A sha that is not the local develop, an origin that is not this
 * repository and a configured http extraHeader are refused before the bot's token is
 * asked for. Whether the commit contains origin's develop is known only after the
 * fetch, which uses the token, so that refusal comes after it. A force push is never
 * made: the refspec is exactly `<sha>:refs/heads/develop`, with no `+` and no force
 * flag.
 *
 * Exit codes: 0 pushed, or there was nothing to push; 1 refused or failed; 2 a
 * bound passed before it could be known whether origin's develop is current or the
 * push went through.
 */

import {
  BotGitError,
  EXIT_DONE,
  EXIT_FAILED,
  EXIT_UNCHECKED,
  NETWORK_TIMEOUT_MS,
  ORIGIN_URL,
  openGit,
} from "./bot-git.mjs";
import { BotTokenError, mintInstallationToken, releaseToken } from "./bot-token.mjs";

/**
 * What a push needs and nothing more. `workflows` is there because a pushed commit
 * may change a workflow file, which GitHub refuses a token without it.
 */
export const PUSH_PERMISSIONS = Object.freeze({ contents: "write", workflows: "write" });

/** A commit is named by all 40 of its lowercase hex digits, never by a prefix or a ref. */
export const SHA_PATTERN = /^[0-9a-f]{40}$/;

export const PUSH_USAGE = "push <sha>   push the 40-character sha, which must be the local develop, to origin develop as the bot";

/** The lines of what git printed, without the trailing newline's empty last line. */
function linesOf(text) {
  const lines = text.split("\n").map((line) => line.replace(/\r$/, ""));
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

/** A token that cannot be sent as it is: empty, or holding a character that would break the credential protocol. */
function unusableToken(token) {
  return typeof token !== "string" || token.trim() === "" || /[\u0000-\u001f\u007f]/.test(token);
}

/**
 * Runs the push. `mint`, `open`, `out` and `fail` are arguments so a test runs it
 * with a mocked git and a mocked token and no network.
 */
export async function runPush({
  args,
  mint = mintInstallationToken,
  open = openGit,
  gitOptions = {},
  out = console.log,
  fail = console.error,
}) {
  if (args.length !== 1) {
    fail(`bot: push takes exactly one argument.\n  ${PUSH_USAGE}`);
    return EXIT_FAILED;
  }
  const sha = args[0];
  if (!SHA_PATTERN.test(sha)) {
    fail("bot: push needs the sha as exactly 40 lowercase hex characters, not a branch, a tag or an abbreviation.");
    return EXIT_FAILED;
  }

  let git;
  try {
    git = open(gitOptions);
  } catch (error) {
    // Which git to run is settled here, and a refusal says so in its own plain words.
    fail(error instanceof BotGitError ? `bot: ${error.message}` : "bot: could not prepare a clean environment to run git in.");
    return EXIT_FAILED;
  }
  try {
    return await pushWith({ git, sha, mint, out, fail });
  } finally {
    git.close();
  }
}

/** Shows what git printed, which `run` has already stripped of the token. */
function show(fail, result) {
  for (const line of linesOf(`${result.stdout}${result.stderr}`)) {
    if (line.trim() !== "") fail(`  git: ${line}`);
  }
}

async function pushWith({ git, sha, mint, out, fail }) {
  // Everything that needs no token comes first, so a wrong sha or a wrong remote
  // is refused without a token having been made.
  const develop = git.run(["rev-parse", "--verify", "--quiet", "refs/heads/develop^{commit}"]);
  if (develop.notRun) {
    fail("bot: git could not be run.");
    return EXIT_FAILED;
  }
  // 1 is git's answer for a develop that does not exist; anything else is git failing
  // to read the repository at all, which is shown as git said it.
  if (develop.status !== 0 && develop.status !== 1) {
    fail("bot: git could not read the local develop.");
    show(fail, develop);
    return EXIT_FAILED;
  }
  if (develop.status !== 0 || develop.stdout.trim() !== sha) {
    fail("bot: that sha is not the local develop. Check develop out, commit there, and push that commit.");
    return EXIT_FAILED;
  }

  for (const [flags, which] of [
    [[], "fetch"],
    [["--push"], "push"],
  ]) {
    // `get-url` prints the address after any `insteadOf` rewriting, which is the one
    // that would be used. It must be exactly one line, and exactly this repository.
    const urls = git.run(["remote", "get-url", "--all", ...flags, "origin"]);
    const lines = linesOf(urls.stdout);
    if (urls.status !== 0 || lines.length !== 1 || lines[0] !== ORIGIN_URL) {
      fail(
        `bot: origin's ${which} URL is not ${ORIGIN_URL}. A push to anything else would not use the bot's credential.`,
      );
      return EXIT_FAILED;
    }
  }

  // An extra header configured for http would carry another identity past the helper.
  // 1 is git's answer for "none set"; anything else refuses.
  const headers = git.run(["config", "--get-regexp", "extraheader$"], { plain: true });
  if (headers.status === 0) {
    fail("bot: git is configured with an http extraHeader, which could carry another identity. Remove it first.");
    return EXIT_FAILED;
  }
  if (headers.status !== 1) {
    fail("bot: could not read git's configuration to check it for an http extraHeader.");
    // Only what git said went wrong: its output would be header values, which may
    // hold somebody's credential.
    show(fail, { stdout: "", stderr: headers.stderr });
    return EXIT_FAILED;
  }

  let minted;
  try {
    minted = await mint({ permissions: { ...PUSH_PERMISSIONS } });
  } catch (error) {
    fail(`bot: ${error instanceof BotTokenError ? error.message : "could not get a token"}`);
    return EXIT_FAILED;
  }
  // The token is revoked on the way out, whatever happens to the push (see `releaseToken`).
  try {
    return await pushWithToken({ git, sha, token: minted?.token, out, fail });
  } finally {
    await releaseToken(minted, fail);
  }
}

/** The part of the push that holds the token: the fetch, the comparison and the push itself. */
async function pushWithToken({ git, sha, token, out, fail }) {
  if (unusableToken(token)) {
    fail("bot: refusing to start without a usable token.");
    return EXIT_FAILED;
  }

  // origin/develop must be current when it is compared.
  const fetched = git.run(
    ["fetch", "--no-tags", "--no-recurse-submodules", "origin", "refs/heads/develop:refs/remotes/origin/develop"],
    { token, timeoutMs: NETWORK_TIMEOUT_MS },
  );
  if (fetched.timedOut) {
    fail("bot: could not check origin's develop: the fetch timed out. Nothing was pushed.");
    return EXIT_UNCHECKED;
  }
  if (fetched.status !== 0) {
    fail("bot: fetching origin's develop failed. Nothing was pushed.");
    show(fail, fetched);
    return EXIT_FAILED;
  }

  const remote = git.run(["rev-parse", "--verify", "--quiet", "refs/remotes/origin/develop^{commit}"]);
  const remoteSha = remote.stdout.trim();
  if (remote.status !== 0 || !SHA_PATTERN.test(remoteSha)) {
    fail("bot: could not read origin's develop after fetching it. Nothing was pushed.");
    return EXIT_FAILED;
  }
  if (remoteSha === sha) {
    out(`bot: nothing to push; origin's develop is already ${sha}.`);
    return EXIT_DONE;
  }

  const descends = git.run(["merge-base", "--is-ancestor", remoteSha, sha]);
  if (descends.status !== 0) {
    fail(
      descends.status === 1
        ? "bot: that sha does not contain origin's develop, so pushing it would rewrite develop. A force push is never made."
        : "bot: could not tell whether that sha contains origin's develop. Nothing was pushed.",
    );
    return EXIT_FAILED;
  }

  // Exactly this, with no `+` and no force flag: the server refuses anything that
  // is not a fast-forward, and so does this tool before it asks.
  const refspec = `${sha}:refs/heads/develop`;
  const pushed = git.run(["push", "origin", refspec], { token, timeoutMs: NETWORK_TIMEOUT_MS });
  if (pushed.timedOut) {
    fail("bot: could not check the push: it timed out. Look at origin's develop before trying again.");
    return EXIT_UNCHECKED;
  }
  if (pushed.status !== 0) {
    fail("bot: the push failed.");
    show(fail, pushed);
    return EXIT_FAILED;
  }
  show(out, pushed);
  out(`bot: pushed ${sha} to origin's develop.`);
  return EXIT_DONE;
}
