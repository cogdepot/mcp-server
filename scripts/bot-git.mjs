/**
 * Runs git as the release bot, and only as the release bot.
 *
 * A push made by the release tool must carry the bot's installation token and
 * nothing else. Git is built to find a credential from many places, and on a
 * machine where a person is signed in, most of them lead to that person: a
 * credential helper in the global config (the GitHub CLI can install itself as
 * one), an askpass program in the environment (a VS Code terminal sets one for its
 * own GitHub sign-in), a `.netrc` in the home folder, an SSH key,
 * an `http.extraHeader` in a config file, a rewritten URL. Each of those is closed
 * here, so that when the token is wrong git asks nobody and fails, except two that
 * the verb refuses before git is given a token: a rewritten URL, and an extraHeader
 * set for a longer URL than the one cleared here.
 *
 *   - Config: every inherited helper is cleared, then one helper of ours is set. It
 *     answers only `get`, only for https on github.com, with the user name
 *     `x-access-token` and the token it reads from one environment variable.
 *     `core.askPass`, `http.extraHeader`, `http.cookieFile` are emptied, the hooks
 *     directory is an empty one (a hook would be handed the token), and tags are
 *     never pushed along.
 *   - Environment: every `GIT_`, `GCM_`, `GH_`, `GITHUB_`, `SSH_` and `VSCODE_GIT_`
 *     variable is dropped, in any case, and only our own few are set. `GIT_TERMINAL_PROMPT=0`
 *     keeps git from asking at a terminal.
 *   - Home: HOME is a fresh empty folder, removed afterwards. curl reads `.netrc`
 *     from the home folder before it asks any helper, and git reads the global
 *     config from it. This takes both away, which is wanted. The repository itself
 *     still opens: it is found from the working directory, not from HOME.
 *
 * The token is in the environment of the one git process that needs it (fetch and
 * push) and in no other, and never in an argument. What git prints is shown only
 * after the token, and the Basic credential made from it, are replaced.
 *
 * This narrows where git can get a credential. It is not a sandbox for the
 * machine: the process still runs as the person who started it.
 */

import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** The only address a fetch or a push may use. */
export const ORIGIN_URL = "https://github.com/cogdepot/mcp-server.git";

/** The one environment variable that carries the token, to the git child that needs it. */
export const TOKEN_VARIABLE = "RELEASE_BOT_TOKEN";
/** The user name an installation token is used with. */
export const TOKEN_USERNAME = "x-access-token";

/** Exit codes for the whole release tool. */
export const EXIT_DONE = 0;
export const EXIT_FAILED = 1;
/** Could not check: a bound passed, or whether a write happened is unknown. The message says what is known. */
export const EXIT_UNCHECKED = 2;

export const LOCAL_TIMEOUT_MS = 30_000;
export const NETWORK_TIMEOUT_MS = 120_000;

export const REPOSITORY_ROOT = fileURLToPath(new URL("..", import.meta.url));

/** Variables whose names start with these never reach git, whatever their case. */
const DROPPED_PREFIXES = ["GIT_", "GCM_", "GH_", "GITHUB_", "SSH_", "VSCODE_GIT_"];
/**
 * Variables dropped by name: where git or curl look for a home, and a netrc.
 * The token's own variable is here too, so that one inherited from outside can
 * never make the helper answer.
 */
const DROPPED_NAMES = new Set([
  "HOME",
  "USERPROFILE",
  "HOMEDRIVE",
  "HOMEPATH",
  "XDG_CONFIG_HOME",
  "NETRC",
  "CURL_HOME",
  TOKEN_VARIABLE,
]);

function isDropped(name) {
  const upper = name.toUpperCase();
  return DROPPED_NAMES.has(upper) || DROPPED_PREFIXES.some((prefix) => upper.startsWith(prefix));
}

/**
 * The credential helper, as git runs it: a shell snippet that git calls with the
 * action appended (`f get`). The credential protocol is `key=value` lines on
 * stdin and on stdout. It prints a credential only for `get`, only when git asked
 * about https and github.com exactly, and only when the token is set; for anything
 * else it prints nothing, which leaves git with nothing to use.
 *
 * Written for POSIX sh with no quotes around the case subject, so it runs the same
 * in the sh that ships with Git for Windows and on Linux.
 */
export const CREDENTIAL_HELPER = [
  "!f() {",
  "case $1 in get) ;; *) exit 0;; esac;",
  `test -n "$${TOKEN_VARIABLE}" || exit 0;`,
  "p=; h=;",
  "while IFS= read -r l; do case $l in protocol=https) p=1;; host=github.com) h=1;; esac; done;",
  'test "$p$h" = 11 || exit 0;',
  `printf 'username=${TOKEN_USERNAME}\\npassword=%s\\n' "$${TOKEN_VARIABLE}";`,
  "}; f",
].join(" ");

const slashes = (path) => path.replace(/\\/g, "/");

/**
 * The `-c` options every git call of the release tool starts with. The empty
 * helpers come first, so that ours is the only one in the list git ends up with.
 */
export function guardedConfigArguments({ hooksPath }) {
  const settings = [
    // Clears the generic list, then the github.com list, then sets ours.
    "credential.helper=",
    "credential.https://github.com.helper=",
    `credential.https://github.com.helper=${CREDENTIAL_HELPER}`,
    // git asks an askpass program before it asks a terminal.
    "core.askPass=",
    "http.extraHeader=",
    "http.https://github.com/.extraHeader=",
    "http.cookieFile=",
    // A hook is run with git's environment, and so would be handed the token.
    `core.hooksPath=${slashes(hooksPath)}`,
    "push.followTags=false",
  ];
  return settings.flatMap((setting) => ["-c", setting]);
}

/**
 * git's environment: the caller's, without anything that could name another
 * identity or another home, plus our own few variables, plus the token when the
 * call needs it.
 */
export function guardedEnvironment(inherited, { home, gitconfig, token }) {
  const env = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (value !== undefined && !isDropped(name)) env[name] = value;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.GIT_CONFIG_GLOBAL = slashes(gitconfig);
  env.GIT_TERMINAL_PROMPT = "0";
  if (token !== undefined) env[TOKEN_VARIABLE] = token;
  return env;
}

/** The forms the token can take in what git prints: itself and the Basic credential made from it. */
function tokenForms(token) {
  const base64 = (text) => Buffer.from(text).toString("base64");
  return [
    base64(`${TOKEN_USERNAME}:${token}`),
    base64(token),
    encodeURIComponent(token),
    token,
  ].filter((form, index, all) => form !== "" && all.indexOf(form) === index);
}

/** Replaces the token, and the Basic credential made from it, wherever they appear. */
export function redact(text, token) {
  if (typeof text !== "string" || typeof token !== "string" || token === "") return text;
  let result = text;
  for (const form of tokenForms(token)) result = result.split(form).join("[redacted]");
  return result;
}

/** Runs git with an argument array and no shell. */
export function spawnGit(args, { env, cwd, timeoutMs }) {
  const result = spawnSync("git", args, {
    env,
    cwd,
    encoding: "utf8",
    timeout: timeoutMs,
    windowsHide: true,
    stdio: ["ignore", "pipe", "pipe"],
    maxBuffer: 16 * 1024 * 1024,
  });
  const timedOut = result.error?.code === "ETIMEDOUT";
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    timedOut,
    notRun: result.error !== undefined && !timedOut,
  };
}

/** A fresh empty home: no global config, no netrc, and an empty hooks directory. */
export function makeHome() {
  const directory = mkdtempSync(join(tmpdir(), "bot-git-"));
  const hooks = join(directory, "hooks");
  mkdirSync(hooks);
  const gitconfig = join(directory, "gitconfig");
  writeFileSync(gitconfig, "");
  return { directory, hooks, gitconfig };
}

/** Removes the home. A folder that will not go is left for the system's temp cleanup. */
export function removeHome(home) {
  try {
    rmSync(home.directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  } catch {
    // Nothing in it is secret: it holds an empty config and an empty directory.
  }
}

/**
 * Opens a guarded git. `run(args, { token, plain, timeoutMs })` runs one git
 * command and returns `{ status, stdout, stderr, timedOut, notRun }`; `close()`
 * removes the home.
 *
 *   token  given only for the calls that talk to GitHub; it is then in that
 *          call's environment, and removed from what comes back
 *   plain  without the `-c` options, to read the configuration as the files hold
 *          it (the options would show up in it)
 */
export function openGit({
  runner = spawnGit,
  environment = process.env,
  repoRoot = REPOSITORY_ROOT,
  home = makeHome(),
  remove = removeHome,
} = {}) {
  return {
    run(args, { token, plain = false, timeoutMs = LOCAL_TIMEOUT_MS } = {}) {
      const argv = plain ? [...args] : [...guardedConfigArguments({ hooksPath: home.hooks }), ...args];
      const env = guardedEnvironment(environment, { home: home.directory, gitconfig: home.gitconfig, token });
      const raw = runner(argv, { env, cwd: repoRoot, timeoutMs });
      return {
        status: raw.status ?? null,
        stdout: redact(raw.stdout ?? "", token),
        stderr: redact(raw.stderr ?? "", token),
        timedOut: raw.timedOut === true,
        notRun: raw.notRun === true,
      };
    },
    close() {
      remove(home);
    },
  };
}
