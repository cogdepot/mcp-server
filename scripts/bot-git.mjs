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
 * Which git runs is settled once, here, before any of it. On Windows a program
 * started by its bare name is looked for in the working directory first, so a
 * `git.exe` left in this repository (the working directory of every call) would be
 * run with the token in its environment. `resolveGit` finds git on PATH instead,
 * from folders that are full paths and are neither this repository, nor anything in
 * it, nor the folder the tool was started from, nor any `node_modules/.bin` (`npm run`
 * puts the one of every folder from here up to the root on PATH, and a dependency can
 * put a bin in any of them). Relative and empty entries are
 * never looked in, and only `git.exe` counts on Windows, because a `.cmd` cannot be
 * started without a shell. The file it finds is what every call runs, by its full
 * path, and git itself is given the same cleaned PATH to find its own helpers with
 * (the credential helper above runs through `sh`). When there is no such git the
 * tool stops and says so.
 *
 * The only other program the release tool starts is Windows PowerShell, to decrypt
 * the App key, and `bot-token.mjs` starts it by its full path under SystemRoot. It
 * starts no gh, npm or node.
 *
 * This narrows where git can get a credential and which git gets it. It is not a
 * sandbox for the machine: the process still runs as the person who started it.
 */

import { spawnSync } from "node:child_process";
import { accessSync, constants, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, posix, win32 } from "node:path";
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
 *
 * `searchPath`, when given, replaces PATH (under whatever case the caller spelled
 * it): the folders `resolveGit` kept, so that what git starts by name, `sh` for the
 * credential helper, is not looked for in a relative or an empty entry either.
 * `NoDefaultCurrentDirectoryInExePath` is the setting Windows reads to keep the
 * working directory out of the first place it searches for a program started by a
 * bare name. It is set as one more layer for what git starts itself; it is shown to
 * work for programs started through cmd.exe, and it was not shown for git's own lookup
 * of `sh`, so the cleaned PATH is what is relied on. It does nothing elsewhere.
 */
export function guardedEnvironment(inherited, { home, gitconfig, token, searchPath }) {
  const env = {};
  for (const [name, value] of Object.entries(inherited)) {
    if (value !== undefined && !isDropped(name)) env[name] = value;
  }
  if (searchPath !== undefined) {
    for (const name of Object.keys(env)) {
      if (name.toUpperCase() === "PATH") delete env[name];
    }
    env.PATH = searchPath;
  }
  env.HOME = home;
  env.USERPROFILE = home;
  env.GIT_CONFIG_GLOBAL = slashes(gitconfig);
  env.GIT_TERMINAL_PROMPT = "0";
  env.NoDefaultCurrentDirectoryInExePath = "1";
  if (token !== undefined) env[TOKEN_VARIABLE] = token;
  return env;
}

/**
 * Raised when git cannot be found where it may be looked for. The message is the
 * whole refusal, safe to print as it is.
 */
export class BotGitError extends Error {
  constructor(message) {
    super(message);
    this.name = "BotGitError";
  }
}

const WINDOWS_FULL_PATH = /^(?:[A-Za-z]:[\\/]|[\\/]{2}[^\\/]+[\\/][^\\/]+)/;

/** Whether the path names one place whatever the working directory is: a drive and a root, or a share; on POSIX, a root. */
function isFullPath(path, platform) {
  return platform === "win32" ? WINDOWS_FULL_PATH.test(path) : typeof path === "string" && path.startsWith("/");
}

function environmentValue(environment, name, platform) {
  if (platform !== "win32") return environment[name];
  const key = Object.keys(environment).find((candidate) => candidate.toUpperCase() === name);
  return key === undefined ? undefined : environment[key];
}

/** A real path, or the path as given when it cannot be resolved (a folder PATH names that does not exist). */
function realOrSame(path, realpath) {
  try {
    return realpath(path);
  } catch {
    return path;
  }
}

/** Whether `child` is `parent` or in it. Windows paths are compared without regard to case, which `win32.relative` does. */
function isInside(child, parent, api) {
  const relation = api.relative(parent, child);
  if (relation === "") return true;
  return relation !== ".." && !relation.startsWith(`..${api.sep}`) && !api.isAbsolute(relation);
}

/** Whether the folder is a `node_modules/.bin`, wherever it is: the folders `npm run` adds to PATH, which a dependency can write to. */
function isNpmBinFolder(folder, api, platform) {
  const same = (name, wanted) => (platform === "win32" ? name.toLowerCase() === wanted : name === wanted);
  return same(api.basename(folder), ".bin") && same(api.basename(api.dirname(folder)), "node_modules");
}

/** Whether the file is one this tool may start: a regular file and, off Windows, one that can be executed. */
function isStartable(file, platform) {
  try {
    if (!statSync(file).isFile()) return false;
    if (platform !== "win32") accessSync(file, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/**
 * Finds git on PATH, and the cleaned PATH to run it with. Resolves
 * `{ file, searchPath }`, or throws a `BotGitError`.
 *
 * A PATH entry is looked in only when it is a full path (not empty, not `.`, not
 * relative, not a drive-relative `C:tools`), is not the working directory, is not
 * the repository or in it, and is not a `node_modules/.bin`, by its own name and by
 * where it really points (a junction or a link into the repository does not get round
 * it). Surrounding quotes, which
 * Windows allows in PATH, are removed first. On Windows the file is `git.exe` and on
 * the rest `git`, and the real path of the file found must be outside the repository too.
 *
 * Everything that touches the machine is an argument, so a test runs the Windows
 * rules on Linux and the Linux rules on Windows.
 */
export function resolveGit({
  environment = process.env,
  platform = process.platform,
  cwd = process.cwd(),
  repoRoot = REPOSITORY_ROOT,
  isStartableFile = (file) => isStartable(file, platform),
  realpath = realpathSync.native,
} = {}) {
  const api = platform === "win32" ? win32 : posix;
  const name = platform === "win32" ? "git.exe" : "git";
  const raw = environmentValue(environment, "PATH", platform);
  const realRepository = realOrSame(repoRoot, realpath);
  const realCwd = realOrSame(cwd, realpath);
  const refusedPlace = (path) =>
    isInside(path, repoRoot, api) || isInside(path, realRepository, api) || api.relative(cwd, path) === "" || api.relative(realCwd, path) === "";

  const folders = [];
  for (const piece of typeof raw === "string" ? raw.split(api.delimiter) : []) {
    let entry = piece.trim();
    if (entry.length >= 2 && entry.startsWith('"') && entry.endsWith('"')) entry = entry.slice(1, -1).trim();
    if (entry === "" || !isFullPath(entry, platform)) continue;
    const folder = api.resolve(entry);
    const real = realOrSame(folder, realpath);
    if (refusedPlace(folder) || refusedPlace(real)) continue;
    if (isNpmBinFolder(folder, api, platform) || isNpmBinFolder(real, api, platform)) continue;
    if (!folders.includes(folder)) folders.push(folder);
  }

  for (const folder of folders) {
    const file = api.join(folder, name);
    if (isStartableFile(file) && !refusedPlace(realOrSame(file, realpath))) {
      return { file, searchPath: folders.join(api.delimiter) };
    }
  }
  throw new BotGitError(
    "git was not found, so nothing was run. It is looked for only in the folders of PATH that are full paths outside this repository and are not the folder this was started from, as " +
      `${name}; a ${name} in the repository, or in a relative or an empty PATH entry, is never run. Put the folder of the real git on PATH.`,
  );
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

/**
 * Runs the git at `file` with an argument array and no shell. `file` must be the full
 * path `resolveGit` found: a bare name would be looked for in `cwd` first on Windows,
 * so anything that is not a full path is not run, and is reported as git not run.
 */
export function spawnGit(args, { env, cwd, timeoutMs, file }) {
  if (typeof file !== "string" || !isFullPath(file, process.platform)) {
    return { status: null, stdout: "", stderr: "", timedOut: false, notRun: true };
  }
  const result = spawnSync(file, args, {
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
 *
 * Which git runs is found here, once, by `resolve`, before the home is made, and
 * throws a `BotGitError` when there is none. A `runner` of a test is its own git:
 * nothing is resolved for it, and it is handed no file.
 */
export function openGit({
  runner,
  environment = process.env,
  repoRoot = REPOSITORY_ROOT,
  home,
  remove = removeHome,
  resolve = resolveGit,
} = {}) {
  let file;
  let searchPath;
  if (runner === undefined) ({ file, searchPath } = resolve({ environment, repoRoot }));
  const run = runner ?? spawnGit;
  const folder = home ?? makeHome();
  return {
    run(args, { token, plain = false, timeoutMs = LOCAL_TIMEOUT_MS } = {}) {
      const argv = plain ? [...args] : [...guardedConfigArguments({ hooksPath: folder.hooks }), ...args];
      const env = guardedEnvironment(environment, { home: folder.directory, gitconfig: folder.gitconfig, token, searchPath });
      const raw = run(argv, { env, cwd: repoRoot, timeoutMs, file });
      return {
        status: raw.status ?? null,
        stdout: redact(raw.stdout ?? "", token),
        stderr: redact(raw.stderr ?? "", token),
        timedOut: raw.timedOut === true,
        notRun: raw.notRun === true,
      };
    },
    close() {
      remove(folder);
    },
  };
}
