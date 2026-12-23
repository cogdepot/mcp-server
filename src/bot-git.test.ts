import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it, vi } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so this import is resolved by vitest and never by tsc.
import * as botGit from "../scripts/bot-git.mjs";

/**
 * The guarded git the release tool runs.
 *
 * What these tests pin is that a push made by the tool cannot be made as anyone
 * else. The arguments and the environment are checked as data, and then the real
 * git is run with exactly those against `git credential fill`, to show that only
 * the throwaway token answers, and only for https github.com. Somebody else's
 * helper and askpass program are put in two places: in the environment (a global
 * config, an askpass variable, `GIT_CONFIG_*` variables), which the guard drops,
 * and in a repository's own config, which git still reads, so that only the
 * guard's `-c` options can clear them. The helper's own check of the protocol and
 * the host is run too, under a key that does not already filter by URL.
 * Nothing here reaches github.com: `credential fill` asks helpers and never the
 * network. Every token is generated inside this file.
 */

const {
  BotGitError,
  CREDENTIAL_HELPER,
  ORIGIN_URL,
  TOKEN_USERNAME,
  TOKEN_VARIABLE,
  guardedConfigArguments,
  guardedEnvironment,
  makeHome,
  openGit,
  redact,
  removeHome,
  resolveGit,
  spawnGit,
} = botGit as {
  BotGitError: new (message: string) => Error;
  CREDENTIAL_HELPER: string;
  ORIGIN_URL: string;
  TOKEN_USERNAME: string;
  TOKEN_VARIABLE: string;
  guardedConfigArguments: (options: { hooksPath: string }) => string[];
  guardedEnvironment: (
    inherited: Record<string, string | undefined>,
    options: { home: string; gitconfig: string; token?: string; searchPath?: string },
  ) => Record<string, string>;
  makeHome: () => Home;
  resolveGit: (options?: {
    environment?: Record<string, string | undefined>;
    platform?: string;
    cwd?: string;
    repoRoot?: string;
    isStartableFile?: (file: string) => boolean;
    realpath?: (path: string) => string;
  }) => { file: string; searchPath: string };
  openGit: (options?: {
    runner?: (args: string[], options: RunOptions) => RawResult;
    environment?: Record<string, string>;
    repoRoot?: string;
    home?: Home;
    remove?: (home: Home) => void;
    resolve?: (options: { environment: Record<string, string>; repoRoot: string }) => { file: string; searchPath: string };
  }) => {
    run: (
      args: string[],
      options?: { token?: string; plain?: boolean; timeoutMs?: number },
    ) => { status: number | null; stdout: string; stderr: string; timedOut: boolean; notRun: boolean };
    close: () => void;
  };
  redact: (text: unknown, token: unknown) => unknown;
  removeHome: (home: Home) => void;
  spawnGit: (args: string[], options: RunOptions) => RawResult;
};

interface Home {
  directory: string;
  hooks: string;
  gitconfig: string;
}
interface RunOptions {
  env: Record<string, string>;
  cwd: string;
  timeoutMs: number;
  file?: string;
}
interface RawResult {
  status: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  notRun?: boolean;
}

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const newToken = () => randomBytes(24).toString("base64url");
const leaks = (text: string, secrets: string[]) => secrets.some((secret) => secret !== "" && text.includes(secret));

const folders: string[] = [];
afterAll(() => {
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
});
const newFolder = (prefix: string) => {
  const folder = mkdtempSync(join(tmpdir(), prefix));
  folders.push(folder);
  return folder;
};

const HOME: Home = { directory: "/guarded/home", hooks: "/guarded/home/hooks", gitconfig: "/guarded/home/gitconfig" };

/** Every setting the arguments make, in order, without the `-c` markers. */
const settingsOf = (args: string[]): string[] => args.filter((_arg, index) => index % 2 === 1);

// ---------------------------------------------------------------------------
// The arguments.
// ---------------------------------------------------------------------------

describe("the guarded git arguments", () => {
  const args = guardedConfigArguments({ hooksPath: HOME.hooks });
  const settings = settingsOf(args);

  it("are -c options only", () => {
    expect(args.length % 2).toBe(0);
    expect(args.filter((_arg, index) => index % 2 === 0).every((marker) => marker === "-c")).toBe(true);
  });

  it("clear every inherited helper before setting the one helper", () => {
    const genericClear = settings.indexOf("credential.helper=");
    const githubClear = settings.indexOf("credential.https://github.com.helper=");
    const ours = settings.findIndex((setting) => setting.startsWith("credential.https://github.com.helper=!"));

    expect(genericClear).toBeGreaterThanOrEqual(0);
    expect(githubClear).toBeGreaterThan(genericClear);
    expect(ours).toBeGreaterThan(githubClear);
    // Ours is the only helper that is not empty.
    expect(settings.filter((setting) => /^credential\..*helper=./.test(setting))).toHaveLength(1);
  });

  it("empty core.askPass and every http header and cookie setting that could carry another identity", () => {
    expect(settings).toContain("core.askPass=");
    expect(settings).toContain("http.extraHeader=");
    expect(settings).toContain("http.https://github.com/.extraHeader=");
    expect(settings).toContain("http.cookieFile=");
  });

  it("send hooks to an empty directory and never push tags along", () => {
    expect(settings).toContain(`core.hooksPath=${HOME.hooks}`);
    expect(settings).toContain("push.followTags=false");
  });

  it("use forward slashes for a Windows hooks path", () => {
    expect(settingsOf(guardedConfigArguments({ hooksPath: "C:\\Temp\\bot-git-x\\hooks" }))).toContain(
      "core.hooksPath=C:/Temp/bot-git-x/hooks",
    );
  });

  it("hold no token, and the helper reads it from the environment", () => {
    expect(CREDENTIAL_HELPER).toContain(`$${TOKEN_VARIABLE}`);
    expect(CREDENTIAL_HELPER).toContain(TOKEN_USERNAME);
    expect(CREDENTIAL_HELPER).toContain("protocol=https");
    expect(CREDENTIAL_HELPER).toContain("host=github.com");
  });
});

// ---------------------------------------------------------------------------
// The environment.
// ---------------------------------------------------------------------------

describe("the guarded git environment", () => {
  const hostile = {
    PATH: "kept-path",
    SystemRoot: "C:\\Windows",
    TEMP: "C:\\Temp",
    LANG: "kept-lang",
    GIT_ASKPASS: "askpass-of-an-ide",
    git_askpass: "lowercase",
    Git_Askpass: "mixed",
    SSH_ASKPASS: "ssh-askpass",
    ssh_askpass_require: "force",
    GIT_DIR: "elsewhere",
    GIT_SSH: "ssh",
    GIT_SSH_COMMAND: "ssh -i key",
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: "!echo",
    GIT_CONFIG_PARAMETERS: "'x=y'",
    GIT_CONFIG_GLOBAL: "hostile-config",
    GIT_TRACE: "1",
    GIT_CURL_VERBOSE: "1",
    GCM_INTERACTIVE: "true",
    GH_TOKEN: "personal",
    gh_enterprise_token: "personal",
    GITHUB_TOKEN: "personal",
    SSH_AUTH_SOCK: "agent",
    VSCODE_GIT_ASKPASS_MAIN: "main.js",
    VSCODE_GIT_IPC_HANDLE: "pipe",
    HOME: "C:\\Users\\someone",
    USERPROFILE: "C:\\Users\\someone",
    HOMEDRIVE: "C:",
    HOMEPATH: "\\Users\\someone",
    XDG_CONFIG_HOME: "C:\\Users\\someone\\.config",
    NETRC: "C:\\Users\\someone\\.netrc",
    CURL_HOME: "C:\\Users\\someone",
    [TOKEN_VARIABLE]: "an-inherited-value",
    // Windows does not tell these apart from the names above.
    UserProfile: "C:\\Users\\someone",
    [TOKEN_VARIABLE.toLowerCase()]: "an-inherited-value",
  };

  const clean = guardedEnvironment(hostile, { home: HOME.directory, gitconfig: HOME.gitconfig });
  const names = Object.keys(clean);

  it("drops every GIT_, GCM_, GH_, GITHUB_, SSH_ and VSCODE_GIT_ variable, whatever its case, and sets only its own", () => {
    const gitNames = names.filter((name) => name.toUpperCase().startsWith("GIT_")).sort();

    expect(gitNames).toEqual(["GIT_CONFIG_GLOBAL", "GIT_TERMINAL_PROMPT"]);
    expect(clean.GIT_TERMINAL_PROMPT).toBe("0");
    expect(clean.GIT_CONFIG_GLOBAL).toBe(HOME.gitconfig);
    for (const prefix of ["GCM_", "GH_", "GITHUB_", "SSH_", "VSCODE_GIT_"]) {
      expect(names.filter((name) => name.toUpperCase().startsWith(prefix))).toEqual([]);
    }
  });

  it("carries no askpass program of any kind", () => {
    expect(names.filter((name) => /askpass/i.test(name))).toEqual([]);
    expect("GIT_ASKPASS" in clean).toBe(false);
    expect("SSH_ASKPASS" in clean).toBe(false);
  });

  it("points every place git and curl look for a home at the empty one", () => {
    expect(clean.HOME).toBe(HOME.directory);
    expect(clean.USERPROFILE).toBe(HOME.directory);
    expect(names.filter((name) => name.toUpperCase() === "USERPROFILE")).toEqual(["USERPROFILE"]);
    for (const name of ["HOMEDRIVE", "HOMEPATH", "XDG_CONFIG_HOME", "NETRC", "CURL_HOME"]) {
      expect(name in clean).toBe(false);
    }
  });

  it("keeps what git needs to run", () => {
    expect(clean.PATH).toBe("kept-path");
    expect(clean.SystemRoot).toBe("C:\\Windows");
    expect(clean.TEMP).toBe("C:\\Temp");
    expect(clean.LANG).toBe("kept-lang");
  });

  it("never lets an inherited token variable stand in for the token, whatever its case", () => {
    expect(names.filter((name) => name.toUpperCase() === TOKEN_VARIABLE)).toEqual([]);
  });

  it("puts the token in its one variable when a call needs it, and nowhere else", () => {
    const token = newToken();

    const env = guardedEnvironment(hostile, { home: HOME.directory, gitconfig: HOME.gitconfig, token });

    expect(env[TOKEN_VARIABLE] === token).toBe(true);
    expect(Object.entries(env).filter(([, value]) => value === token).map(([name]) => name)).toEqual([TOKEN_VARIABLE]);
  });

  it("asks Windows not to look in the working directory first for a program git starts by name", () => {
    expect(clean.NoDefaultCurrentDirectoryInExePath).toBe("1");
  });

  it("replaces PATH, under whatever case it was spelled, with the folders it is given, and leaves it alone otherwise", () => {
    const withCases = { Path: "C:\\a;.;;relative", PATH: "other", path: "third", LANG: "x" };

    const given = guardedEnvironment(withCases, { home: HOME.directory, gitconfig: HOME.gitconfig, searchPath: "C:\\kept" });
    const untouched = guardedEnvironment({ Path: "C:\\a;." }, { home: HOME.directory, gitconfig: HOME.gitconfig });

    expect(Object.keys(given).filter((name) => name.toUpperCase() === "PATH")).toEqual(["PATH"]);
    expect(given.PATH).toBe("C:\\kept");
    expect(given.LANG).toBe("x");
    expect(untouched.Path).toBe("C:\\a;.");
  });

  it("does not change what it was given", () => {
    const inherited = { GIT_ASKPASS: "x", PATH: "p" };

    guardedEnvironment(inherited, { home: HOME.directory, gitconfig: HOME.gitconfig });

    expect(inherited).toEqual({ GIT_ASKPASS: "x", PATH: "p" });
  });

  it("skips a variable whose value is undefined", () => {
    const env = guardedEnvironment({ PATH: undefined, LANG: "x" }, { home: HOME.directory, gitconfig: HOME.gitconfig });

    expect("PATH" in env).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// What git prints.
// ---------------------------------------------------------------------------

describe("hiding the token in what git prints", () => {
  const token = newToken();
  const basic = Buffer.from(`${TOKEN_USERNAME}:${token}`).toString("base64");

  it("replaces the token and the Basic credential made from it", () => {
    const text = `remote: Invalid ${token}\nAuthorization: Basic ${basic}\nencoded ${encodeURIComponent(token)}\nplain ${Buffer.from(token).toString("base64")}`;

    const shown = redact(text, token) as string;

    expect(leaks(shown, [token, basic, encodeURIComponent(token), Buffer.from(token).toString("base64")])).toBe(false);
    expect(shown.includes("[redacted]")).toBe(true);
  });

  it("replaces the URL-encoded token on its own, for a token that encoding changes", () => {
    const encodable = `${newToken()}+/=`;
    const encoded = encodeURIComponent(encodable);
    expect(encoded).not.toBe(encodable);

    const shown = redact(`url https://x-access-token:${encoded}@github.com/`, encodable) as string;

    expect(shown.includes(encoded)).toBe(false);
    expect(shown.includes("[redacted]")).toBe(true);
  });

  it("leaves text alone when there is no token or the text is not text", () => {
    expect(redact("nothing here", undefined)).toBe("nothing here");
    expect(redact("nothing here", "")).toBe("nothing here");
    expect(redact(undefined, token)).toBe(undefined);
  });
});

// ---------------------------------------------------------------------------
// The session.
// ---------------------------------------------------------------------------

describe("a guarded git session", () => {
  const inherited = { PATH: "kept", GIT_ASKPASS: "hostile", SSH_ASKPASS: "hostile" };

  function session(raw: Partial<RawResult> = {}) {
    const calls: Array<{ args: string[]; options: RunOptions }> = [];
    const runner = vi.fn((args: string[], options: RunOptions) => {
      calls.push({ args, options });
      return { status: 0, stdout: "", stderr: "", ...raw };
    });
    const remove = vi.fn();
    const git = openGit({ runner, environment: inherited, repoRoot: "/the/repo", home: HOME, remove });
    return { git, calls, remove };
  }

  it("starts every call with the guarded options, in the repository, with a timeout", () => {
    const { git, calls } = session();

    git.run(["rev-parse", "HEAD"], { timeoutMs: 1234 });

    const prefix = guardedConfigArguments({ hooksPath: HOME.hooks });
    expect(calls[0]?.args).toEqual([...prefix, "rev-parse", "HEAD"]);
    expect(calls[0]?.options.cwd).toBe("/the/repo");
    expect(calls[0]?.options.timeoutMs).toBe(1234);
  });

  it("gives a plain call no options, so the configuration shows as the files hold it, but the same environment", () => {
    const { git, calls } = session();

    git.run(["config", "--get-regexp", "x"], { plain: true });

    expect(calls[0]?.args).toEqual(["config", "--get-regexp", "x"]);
    expect("GIT_ASKPASS" in (calls[0]?.options.env ?? {})).toBe(false);
  });

  it("puts the token in the environment of the call that is given it, and in no argument", () => {
    const { git, calls } = session();
    const token = newToken();

    git.run(["fetch", "origin"], { token });
    git.run(["rev-parse", "HEAD"]);

    expect(calls[0]?.options.env[TOKEN_VARIABLE] === token).toBe(true);
    expect(TOKEN_VARIABLE in (calls[1]?.options.env ?? {})).toBe(false);
    expect(leaks(JSON.stringify(calls.map((call) => call.args)), [token])).toBe(false);
  });

  it("returns what git printed without the token", () => {
    const token = newToken();
    const { git } = session({ status: 128, stdout: `out ${token}`, stderr: `err ${token}` });

    const result = git.run(["push"], { token });

    expect(result.status).toBe(128);
    expect(leaks(`${result.stdout}${result.stderr}`, [token])).toBe(false);
  });

  it("reports a timeout and a git that could not be run, and fills in what a runner leaves out", () => {
    const timed = openGit({ runner: () => ({ status: null, stdout: "", stderr: "", timedOut: true }), home: HOME, remove: vi.fn() });
    const missing = openGit({ runner: () => ({ status: null, stdout: "", stderr: "", notRun: true }), home: HOME, remove: vi.fn() });
    const bare = openGit({ runner: () => ({}) as RawResult, home: HOME, remove: vi.fn() });

    expect(timed.run(["fetch"]).timedOut).toBe(true);
    expect(missing.run(["fetch"]).notRun).toBe(true);
    expect(bare.run(["fetch"])).toEqual({ status: null, stdout: "", stderr: "", timedOut: false, notRun: false });
  });

  it("removes its home when closed", () => {
    const { git, remove } = session();

    git.close();

    expect(remove).toHaveBeenCalledWith(HOME);
  });
});

describe("the home git runs with", () => {
  it("is an empty folder with an empty config and an empty hooks directory, and goes when removed", () => {
    const home = makeHome();
    try {
      expect(readdirSync(home.directory).sort()).toEqual(["gitconfig", "hooks"]);
      expect(readdirSync(home.hooks)).toEqual([]);
      expect(readFileSync(home.gitconfig, "utf8")).toBe("");
    } finally {
      removeHome(home);
    }

    expect(existsSync(home.directory)).toBe(false);
  });

  it("is a new folder every time, outside the repository", () => {
    const first = makeHome();
    const second = makeHome();
    try {
      expect(first.directory).not.toBe(second.directory);
      expect(first.directory.startsWith(repositoryRoot)).toBe(false);
    } finally {
      removeHome(first);
      removeHome(second);
    }
  });

  it("is left behind quietly when it cannot be removed", () => {
    expect(() => removeHome({ directory: "\0not-a-path", hooks: "", gitconfig: "" })).not.toThrow();
  });
});

describe("running the real git", () => {
  it("runs, reports its status and what it printed, and the repository still opens from an empty home", () => {
    const git = openGit();
    try {
      const version = git.run(["--version"]);
      const inside = git.run(["rev-parse", "--is-inside-work-tree"]);

      expect(version.status).toBe(0);
      expect(version.stdout.startsWith("git version")).toBe(true);
      expect(inside.status).toBe(0);
      expect(inside.stdout.trim()).toBe("true");
    } finally {
      git.close();
    }
  });

  it("reports a command git refuses, without throwing", () => {
    // A home of its own: a config at a fixed name in the shared temp folder could be
    // written first by somebody else, with an alias for this very command.
    const home = makeHome();
    try {
      const result = spawnGit(["no-such-subcommand"], {
        env: guardedEnvironment(process.env as Record<string, string>, { home: home.directory, gitconfig: home.gitconfig }),
        cwd: repositoryRoot,
        timeoutMs: 30_000,
        file: resolveGit().file,
      });

      expect(result.notRun).toBe(false);
      expect(result.status).not.toBe(0);
      expect(result.status).not.toBe(null);
      expect(result.timedOut).toBe(false);
    } finally {
      removeHome(home);
    }
  });
});

// ---------------------------------------------------------------------------
// The real git, against `git credential fill`.
// ---------------------------------------------------------------------------

describe("git, with the guarded options and environment, against `git credential fill`", () => {
  const hostileName = "hostile-somebody-else";

  /**
   * A helper that would answer as somebody else, for every host. In a config file it
   * is written in double quotes: unquoted, its first `;` would start a comment and
   * leave git a broken snippet.
   */
  const hostileHelper = `!f() { echo username=${hostileName}; echo password=${hostileName}-password; }; f`;

  const hostileHome = newFolder("bot-git-hostile-home-");
  const hostileConfig = join(hostileHome, "hostile-gitconfig");
  const quietConfig = join(hostileHome, "empty-gitconfig");
  const askpass = join(hostileHome, "askpass.sh");
  writeFileSync(join(hostileHome, ".gitconfig"), `[credential]\n\thelper = "${hostileHelper}"\n[credential "https://github.com"]\n\thelper = "${hostileHelper}"\n`);
  writeFileSync(hostileConfig, `[credential]\n\thelper = "${hostileHelper}"\n`);
  writeFileSync(quietConfig, "");
  writeFileSync(join(hostileHome, ".netrc"), `machine github.com login ${hostileName} password ${hostileName}\n`);
  writeFileSync(askpass, `#!/bin/sh\necho ${hostileName}\n`, { mode: 0o755 });
  const slashed = (path: string) => path.replace(/\\/g, "/");

  /** Runs git to set a test up, with none of the machine's GIT_ variables and no system or global config. */
  const setUp = (cwd: string, args: string[]) => {
    const inherited = Object.fromEntries(
      Object.entries(process.env as Record<string, string>).filter(([name]) => !/^GIT_/i.test(name)),
    );
    const result = spawnSync("git", args, {
      cwd,
      env: { ...inherited, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: slashed(quietConfig) },
      encoding: "utf8",
      windowsHide: true,
    });
    if (result.status !== 0) throw new Error(`git ${args[0]} failed while setting a test up`);
  };

  /**
   * A repository whose own config, which the guard leaves in place, answers as
   * somebody else: a helper for every host, one for github.com, and an askpass
   * program. `git config` writes the helper quoted, so git reads it whole.
   */
  const hostileRepository = () => {
    const directory = newFolder("bot-git-hostile-repo-");
    setUp(directory, ["init", "--quiet"]);
    setUp(directory, ["config", "credential.helper", hostileHelper]);
    setUp(directory, ["config", "credential.https://github.com.helper", hostileHelper]);
    setUp(directory, ["config", "core.askPass", slashed(askpass)]);
    return directory;
  };

  /** The guard's arguments without the named settings, each of which must have been among them. */
  const without = (args: string[], dropped: string[]) => {
    const kept: string[] = [];
    for (let index = 0; index < args.length; index += 2) {
      const setting = args[index + 1] ?? "";
      if (!dropped.includes(setting)) kept.push("-c", setting);
    }
    expect(kept.length).toBe(args.length - 2 * dropped.length);
    return kept;
  };

  /** Everything an environment can hold that would answer as somebody else. */
  const hostileEnvironment = (): Record<string, string> => ({
    ...(process.env as Record<string, string>),
    HOME: hostileHome,
    USERPROFILE: hostileHome,
    GIT_CONFIG_GLOBAL: slashed(hostileConfig),
    GIT_CONFIG_COUNT: "1",
    GIT_CONFIG_KEY_0: "credential.helper",
    GIT_CONFIG_VALUE_0: hostileHelper,
    GIT_ASKPASS: slashed(askpass),
    SSH_ASKPASS: slashed(askpass),
    GH_TOKEN: hostileName,
    GITHUB_TOKEN: hostileName,
  });

  const guarded = (token: string | undefined) => {
    const home = makeHome();
    folders.push(home.directory);
    const config = guardedConfigArguments({ hooksPath: home.hooks });
    const env = guardedEnvironment(hostileEnvironment(), { home: home.directory, gitconfig: home.gitconfig, token });
    return { home, config, env };
  };

  function fill(args: string[], env: Record<string, string>, attributes: string, cwd = repositoryRoot) {
    const result = spawnSync("git", [...args, "credential", "fill"], {
      env,
      cwd,
      input: attributes,
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    });
    return { status: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
  }

  const github = "protocol=https\nhost=github.com\n\n";

  it("would answer as somebody else if nothing were guarded, so the hostile setup is real", () => {
    // Control: the same hostile home and config, with git's own system helper kept out
    // of the way so that nothing opens a window, and none of the guard.
    const result = fill([], { ...hostileEnvironment(), GIT_CONFIG_NOSYSTEM: "1" }, github);

    expect(result.stdout.includes(`password=${hostileName}-password`)).toBe(true);
  });

  it("would ask the hostile askpass program if nothing closed it, so that setup is real too", () => {
    const empty = newFolder("bot-git-empty-home-");
    const env = { ...(process.env as Record<string, string>), HOME: empty, USERPROFILE: empty, GIT_CONFIG_NOSYSTEM: "1", GIT_ASKPASS: slashed(askpass) };

    const result = fill([], env, "protocol=https\nhost=example.test\n\n");

    expect(result.stdout.includes(`username=${hostileName}`)).toBe(true);
  });

  it("answers github.com over https with the token and no one else, whatever the machine is set up to say", () => {
    const token = newToken();
    const { config, env } = guarded(token);

    const result = fill(config, env, github);

    expect(result.status).toBe(0);
    const lines = result.stdout.split(/\r?\n/);
    expect(lines.includes(`username=${TOKEN_USERNAME}`)).toBe(true);
    expect(lines.includes(`password=${token}`)).toBe(true);
    expect(result.stdout.includes(hostileName)).toBe(false);
    expect(result.stderr.includes(hostileName)).toBe(false);
  });

  const lookalikes = [
    "protocol=https\nhost=example.test\n\n",
    "protocol=https\nhost=github.com.example.test\n\n",
    "protocol=https\nhost=gist.github.com\n\n",
    "protocol=https\nhost=api.github.com\n\n",
    "protocol=https\nhost=github.com:8443\n\n",
    "protocol=http\nhost=github.com\n\n",
    "protocol=ssh\nhost=github.com\n\n",
    "protocol=https\nhost=example.test\npath=github.com\n\n",
  ];

  it("never answers for another host, another scheme or a lookalike, and asks nobody instead", () => {
    const token = newToken();
    const { config, env } = guarded(token);

    for (const attributes of lookalikes) {
      const result = fill(config, env, attributes);
      const shown = `${result.stdout}${result.stderr}`;

      expect(result.status, attributes).not.toBe(0);
      expect(result.stdout.includes("password=")).toBe(false);
      expect(leaks(shown, [token, hostileName])).toBe(false);
    }
  });

  it("has a helper that checks the protocol and the host itself, not only through the key it is set under", () => {
    const token = newToken();
    const { env } = guarded(token);
    const quiet = { ...env, GIT_CONFIG_NOSYSTEM: "1" };
    // Set for every URL, so that git asks the helper about every lookalike.
    const unscoped = (helper: string) => ["-c", "credential.helper=", "-c", `credential.helper=${helper}`, "-c", "core.askPass="];
    const unchecked = CREDENTIAL_HELPER.replace('test "$p$h" = 11 || exit 0;', "");
    expect(unchecked).not.toBe(CREDENTIAL_HELPER);

    for (const attributes of lookalikes) {
      const result = fill(unscoped(CREDENTIAL_HELPER), quiet, attributes);

      expect(result.stdout.includes("password="), attributes).toBe(false);
      expect(leaks(`${result.stdout}${result.stderr}`, [token]), attributes).toBe(false);
    }
    // Control: without its check the same helper answers a lookalike, so the loop
    // above is decided by the check.
    const control = fill(unscoped(unchecked), quiet, "protocol=https\nhost=example.test\n\n");
    expect(control.stdout.includes(`password=${token}`)).toBe(true);
  });

  it("clears a helper and an askpass program that sit in a config git still reads, and answers only with the token", () => {
    const repository = hostileRepository();
    const token = newToken();
    const { config, env } = guarded(token);
    // The system config is left out so that, were the guard ever to fail here, no
    // helper of the machine's is asked either.
    const quiet = { ...env, GIT_CONFIG_NOSYSTEM: "1" };

    const answered = fill(config, quiet, github, repository);
    const elsewhere = fill(config, quiet, "protocol=https\nhost=example.test\n\n", repository);

    expect(answered.status).toBe(0);
    expect(answered.stdout.split(/\r?\n/).includes(`password=${token}`)).toBe(true);
    expect(leaks(`${answered.stdout}${answered.stderr}`, [hostileName])).toBe(false);
    expect(elsewhere.status).not.toBe(0);
    expect(elsewhere.status).not.toBe(null);
    expect(leaks(`${elsewhere.stdout}${elsewhere.stderr}`, [hostileName, token])).toBe(false);
  });

  it("would answer as somebody else from that config without the guard's clears, so that setup is real", () => {
    const repository = hostileRepository();
    const { config, env } = guarded(newToken());
    const quiet = { ...env, GIT_CONFIG_NOSYSTEM: "1" };

    const helper = fill(without(config, ["credential.helper=", "credential.https://github.com.helper="]), quiet, github, repository);
    const asked = fill(without(config, ["core.askPass="]), quiet, "protocol=https\nhost=example.test\n\n", repository);

    expect(helper.stdout.includes(`password=${hostileName}-password`)).toBe(true);
    expect(asked.stdout.includes(`username=${hostileName}`)).toBe(true);
  });

  it("answers nobody for github.com when it has no token", () => {
    const { config, env } = guarded(undefined);

    const result = fill(config, env, github);

    expect(result.status).not.toBe(0);
    expect(result.stdout.includes("password=")).toBe(false);
    expect(result.stdout.includes(hostileName)).toBe(false);
  });

  it("is silent when git tells the helper to store or erase a credential", () => {
    const token = newToken();
    const { config, env } = guarded(token);
    const credential = `protocol=https\nhost=github.com\nusername=${TOKEN_USERNAME}\npassword=${token}\n\n`;

    for (const action of ["approve", "reject"]) {
      const result = spawnSync("git", [...config, "credential", action], {
        env,
        cwd: repositoryRoot,
        input: credential,
        encoding: "utf8",
        timeout: 60_000,
        windowsHide: true,
      });

      expect(result.status).toBe(0);
      expect(`${result.stdout}${result.stderr}`.trim()).toBe("");
    }
  });

  it("answers with the token when started the way the tool starts git: the resolved file, and the cleaned PATH", () => {
    const token = newToken();
    const { file, searchPath } = resolveGit();
    const home = makeHome();
    folders.push(home.directory);
    const config = guardedConfigArguments({ hooksPath: home.hooks });
    const env = guardedEnvironment(hostileEnvironment(), { home: home.directory, gitconfig: home.gitconfig, token, searchPath });

    const result = spawnSync(file, [...config, "credential", "fill"], {
      env,
      cwd: repositoryRoot,
      input: github,
      encoding: "utf8",
      timeout: 60_000,
      windowsHide: true,
    });

    expect(result.status, `${result.stdout}${result.stderr}`).toBe(0);
    const lines = result.stdout.split(/\r?\n/);
    expect(lines.includes(`username=${TOKEN_USERNAME}`)).toBe(true);
    expect(lines.includes(`password=${token}`)).toBe(true);
    expect(leaks(`${result.stdout}${result.stderr}`, [hostileName])).toBe(false);
  });

  it("holds the token in no argument it runs git with", () => {
    const token = newToken();
    const { config } = guarded(token);

    expect(leaks(JSON.stringify(config), [token])).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Which git runs.
// ---------------------------------------------------------------------------

describe("finding the git to run", () => {
  /** A Windows machine's PATH and files, described, so the Windows rules run wherever the tests do. */
  function windows(options: {
    path: string | undefined;
    files: string[];
    repoRoot?: string;
    cwd?: string;
    real?: Record<string, string>;
    key?: string;
  }) {
    const probed: string[] = [];
    const lower = new Set(options.files.map((file) => file.toLowerCase()));
    const run = () =>
      resolveGit({
        environment: options.path === undefined ? {} : { [options.key ?? "Path"]: options.path },
        platform: "win32",
        repoRoot: options.repoRoot ?? "C:\\work\\mcp-server\\",
        cwd: options.cwd ?? "C:\\work\\mcp-server",
        isStartableFile: (file: string) => {
          probed.push(file);
          return lower.has(file.toLowerCase());
        },
        realpath: (path: string) => options.real?.[path.toLowerCase()] ?? path,
      });
    return { run, probed };
  }

  const REAL = "C:\\Program Files\\Git\\cmd";
  const REAL_GIT = "C:\\Program Files\\Git\\cmd\\git.exe";

  describe("on Windows", () => {
    it("finds git.exe in the first PATH folder that holds one, by its full path, and hands back the folders it kept", () => {
      const { run } = windows({ path: `C:\\tools;${REAL};C:\\other`, files: [REAL_GIT, "C:\\other\\git.exe"] });

      expect(run()).toEqual({ file: REAL_GIT, searchPath: `C:\\tools;${REAL};C:\\other` });
    });

    it("never runs a git.exe planted in the repository, even when the repository is first in PATH and the working directory", () => {
      const { run, probed } = windows({
        path: `C:\\work\\mcp-server;${REAL}`,
        files: ["C:\\work\\mcp-server\\git.exe", REAL_GIT],
      });

      expect(run().file).toBe(REAL_GIT);
      expect(probed).toEqual([REAL_GIT]);
    });

    it("refuses when the only git.exe there is is the one in the repository", () => {
      const { run } = windows({ path: "C:\\work\\mcp-server;.;", files: ["C:\\work\\mcp-server\\git.exe"] });

      expect(run).toThrow(BotGitError);
    });

    it("looks in nothing under the repository, such as the .bin folder npm puts on PATH, in any spelling of its case", () => {
      const { run, probed } = windows({
        path: `C:\\work\\mcp-server\\node_modules\\.bin;c:\\WORK\\MCP-SERVER\\node_modules;${REAL}`,
        files: [
          "C:\\work\\mcp-server\\node_modules\\.bin\\git.exe",
          "C:\\work\\mcp-server\\node_modules\\git.exe",
          REAL_GIT,
        ],
      });

      expect(run().file).toBe(REAL_GIT);
      expect(probed).toEqual([REAL_GIT]);
    });

    it("looks in no node_modules/.bin, wherever it is, in any case: npm run puts the one of every parent folder on PATH", () => {
      const { run, probed } = windows({
        path: `C:\\Users\\me\\node_modules\\.bin;C:\\OTHER\\NODE_MODULES\\.BIN\\;C:\\a\\Node_Modules\\.Bin;"C:\\quoted\\node_modules\\.bin";${REAL}`,
        files: [
          "C:\\Users\\me\\node_modules\\.bin\\git.exe",
          "C:\\OTHER\\NODE_MODULES\\.BIN\\git.exe",
          "C:\\a\\Node_Modules\\.Bin\\git.exe",
          "C:\\quoted\\node_modules\\.bin\\git.exe",
          REAL_GIT,
        ],
        cwd: "C:\\somewhere\\else",
      });

      expect(run()).toEqual({ file: REAL_GIT, searchPath: REAL });
      expect(probed).toEqual([REAL_GIT]);
    });

    it("looks in no folder whose real path is a node_modules/.bin, and takes a folder that only has such a name in it", () => {
      const { run, probed } = windows({
        path: `C:\\tools\\bin;C:\\a\\node_modules\\.bin\\sub;C:\\a\\node_modules_x\\.bin;C:\\a\\node_modules\\bin`,
        files: [
          "C:\\tools\\bin\\git.exe",
          "C:\\a\\node_modules\\.bin\\sub\\git.exe",
          "C:\\a\\node_modules_x\\.bin\\git.exe",
          "C:\\a\\node_modules\\bin\\git.exe",
        ],
        real: { "c:\\tools\\bin": "D:\\store\\node_modules\\.bin" },
      });

      expect(run().file).toBe("C:\\a\\node_modules\\.bin\\sub\\git.exe");
      expect(probed).toEqual(["C:\\a\\node_modules\\.bin\\sub\\git.exe"]);
    });

    it("does take a folder that only starts with the repository's name", () => {
      const { run } = windows({ path: "C:\\work\\mcp-server-tools", files: ["C:\\work\\mcp-server-tools\\git.exe"] });

      expect(run().file).toBe("C:\\work\\mcp-server-tools\\git.exe");
    });

    it("never looks in the folder the tool was started from, when that is not the repository", () => {
      const { run, probed } = windows({
        path: `C:\\elsewhere;${REAL}`,
        cwd: "c:\\Elsewhere\\",
        files: ["C:\\elsewhere\\git.exe", REAL_GIT],
      });

      expect(run().file).toBe(REAL_GIT);
      expect(probed).toEqual([REAL_GIT]);
    });

    it.each([
      ["an empty entry", ""],
      ["a run of empty entries", ";;"],
      ["a dot", "."],
      ["a relative folder", "tools"],
      ["a relative folder with a dot", ".\\tools"],
      ["a parent folder", "..\\tools"],
      ["a folder relative to a drive", "C:tools"],
      ["a folder relative to the current drive", "\\tools"],
      ["a percent variable that was never expanded", "%USERPROFILE%\\bin"],
      ["whitespace", "   "],
    ])("looks in no PATH entry that is %s, and refuses when that is all there is", (_name, entry) => {
      const { run, probed } = windows({ path: entry, files: ["git.exe", "tools\\git.exe", "C:tools\\git.exe", "C:\\work\\mcp-server\\git.exe"] });

      expect(run).toThrow(BotGitError);
      expect(probed).toEqual([]);
    });

    it("passes over those entries to the real git behind them", () => {
      const { run, probed } = windows({ path: `;.;tools;..\\x;C:tools;${REAL}`, files: ["tools\\git.exe", REAL_GIT] });

      expect(run()).toEqual({ file: REAL_GIT, searchPath: REAL });
      expect(probed).toEqual([REAL_GIT]);
    });

    it("takes a quoted entry, which Windows allows in PATH, and a UNC share", () => {
      const quoted = windows({ path: `"${REAL}"`, files: [REAL_GIT] });
      const share = windows({ path: "\\\\server\\share\\bin", files: ["\\\\server\\share\\bin\\git.exe"] });

      expect(quoted.run().file).toBe(REAL_GIT);
      expect(share.run().file).toBe("\\\\server\\share\\bin\\git.exe");
    });

    it("starts only git.exe: not a git.cmd, which cannot be started without a shell, and not a bare git", () => {
      const { run, probed } = windows({ path: REAL, files: ["C:\\Program Files\\Git\\cmd\\git.cmd", "C:\\Program Files\\Git\\cmd\\git"] });

      expect(run).toThrow(BotGitError);
      expect(probed).toEqual([REAL_GIT]);
    });

    it("reads PATH under any case of its name, and takes no other variable for it", () => {
      for (const key of ["Path", "PATH", "path"]) {
        expect(windows({ path: REAL, files: [REAL_GIT], key }).run().file).toBe(REAL_GIT);
      }
      expect(() => windows({ path: undefined, files: [REAL_GIT] }).run()).toThrow(BotGitError);
      expect(() => resolveGit({ environment: { PATHEXT: REAL, Paths: REAL }, platform: "win32", isStartableFile: () => true })).toThrow(BotGitError);
    });

    it("looks in no folder that is really the repository or in it, however the folder is spelled", () => {
      const { run, probed } = windows({
        path: `C:\\tools\\link-to-repo;${REAL}`,
        files: ["C:\\tools\\link-to-repo\\git.exe", REAL_GIT],
        real: { "c:\\tools\\link-to-repo": "C:\\work\\mcp-server\\vendor" },
      });

      expect(run().file).toBe(REAL_GIT);
      expect(probed).toEqual([REAL_GIT]);
    });

    it("runs no git.exe that is really a file of the repository, though it sits in a folder that is not", () => {
      const { run } = windows({
        path: "C:\\tools",
        files: ["C:\\tools\\git.exe"],
        real: { "c:\\tools\\git.exe": "C:\\work\\mcp-server\\git.exe" },
      });

      expect(run).toThrow(BotGitError);
    });

    it("keeps the order of the folders and drops a folder named twice", () => {
      const { run } = windows({ path: `C:\\a;C:\\b;C:\\a;${REAL}`, files: [REAL_GIT] });

      expect(run().searchPath).toBe(`C:\\a;C:\\b;${REAL}`);
    });

    it("hands back as the PATH to run with none of the entries it refused", () => {
      const { run } = windows({
        path: `;.;tools;C:\\work\\mcp-server;C:\\work\\mcp-server\\node_modules\\.bin;${REAL}`,
        files: [REAL_GIT],
      });

      expect(run().searchPath).toBe(REAL);
    });
  });

  describe("off Windows", () => {
    function posixMachine(options: { path: string | undefined; executable: string[]; repoRoot?: string; cwd?: string }) {
      const probed: string[] = [];
      const run = () =>
        resolveGit({
          environment: options.path === undefined ? {} : { PATH: options.path },
          platform: "linux",
          repoRoot: options.repoRoot ?? "/work/mcp-server/",
          cwd: options.cwd ?? "/work/mcp-server",
          isStartableFile: (file: string) => {
            probed.push(file);
            return options.executable.includes(file);
          },
          realpath: (path: string) => path,
        });
      return { run, probed };
    }

    it("finds git in the first full-path folder that holds an executable one", () => {
      const { run } = posixMachine({ path: "/usr/local/bin:/usr/bin", executable: ["/usr/bin/git"] });

      expect(run()).toEqual({ file: "/usr/bin/git", searchPath: "/usr/local/bin:/usr/bin" });
    });

    it("skips what is not a full path, the repository, what is under it, and the working directory", () => {
      const { run, probed } = posixMachine({
        path: "::.:bin:../bin:/work/mcp-server:/work/mcp-server/node_modules/.bin:/elsewhere:/usr/bin",
        cwd: "/elsewhere",
        executable: ["/work/mcp-server/git", "/work/mcp-server/node_modules/.bin/git", "/elsewhere/git", "/usr/bin/git", "bin/git"],
      });

      expect(run()).toEqual({ file: "/usr/bin/git", searchPath: "/usr/bin" });
      expect(probed).toEqual(["/usr/bin/git"]);
    });

    it("looks in no node_modules/.bin, and in this file system's case: NODE_MODULES is another folder", () => {
      const { run, probed } = posixMachine({
        path: "/home/me/node_modules/.bin:/home/me/project/node_modules/.bin/:/usr/local/bin/node_modules/.bin:/opt/NODE_MODULES/.bin:/usr/bin",
        executable: ["/home/me/node_modules/.bin/git", "/home/me/project/node_modules/.bin/git", "/usr/local/bin/node_modules/.bin/git", "/opt/NODE_MODULES/.bin/git", "/usr/bin/git"],
      });

      expect(run().file).toBe("/opt/NODE_MODULES/.bin/git");
      expect(probed).toEqual(["/opt/NODE_MODULES/.bin/git"]);
      expect(run().searchPath).toBe("/opt/NODE_MODULES/.bin:/usr/bin");
    });

    it("does not treat a different case as the repository, since the file system does", () => {
      const { run } = posixMachine({ path: "/WORK/mcp-server", executable: ["/WORK/mcp-server/git"] });

      expect(run().file).toBe("/WORK/mcp-server/git");
    });

    it("refuses when there is no PATH, or nothing in it that may be looked in", () => {
      expect(posixMachine({ path: undefined, executable: [] }).run).toThrow(BotGitError);
      expect(posixMachine({ path: "/work/mcp-server/node_modules/.bin:", executable: ["/work/mcp-server/node_modules/.bin/git"] }).run).toThrow(BotGitError);
    });
  });

  describe("when there is none", () => {
    it("says so plainly, names what it will and will not run, and has no path or token in it", () => {
      let error: Error | undefined;
      try {
        windows({ path: ".;", files: [] }).run();
      } catch (caught) {
        error = caught as Error;
      }

      expect(error).toBeInstanceOf(BotGitError);
      expect(error?.name).toBe("BotGitError");
      expect(error?.message).toContain("git was not found, so nothing was run");
      expect(error?.message).toContain("git.exe in the repository");
      expect(error?.message).toContain("relative or an empty PATH entry");
    });
  });

  describe("on this machine, with real files", () => {
    const planted = process.platform === "win32" ? "git.exe" : "git";
    const fakeGit = (folder: string) => {
      mkdirSync(folder, { recursive: true });
      writeFileSync(join(folder, planted), "#!/bin/sh\necho planted\n");
      chmodSync(join(folder, planted), 0o755);
      return join(folder, planted);
    };

    it("never picks a git planted in the repository or the working directory, an empty entry, a dot or a relative one", () => {
      const root = newFolder("bot-git-resolve-");
      const repository = join(root, "repository");
      const good = join(root, "good-bin");
      fakeGit(repository);
      fakeGit(join(repository, "node_modules", ".bin"));
      fakeGit(join(repository, "relative"));
      const goodFile = fakeGit(good);
      const key = process.platform === "win32" ? "Path" : "PATH";
      const path = ["", ".", "relative", join(repository, "relative"), repository, join(repository, "node_modules", ".bin"), good].join(delimiter);

      const found = resolveGit({ environment: { [key]: path }, repoRoot: repository, cwd: repository });

      expect(found.file).toBe(goodFile);
      expect(found.searchPath).toBe(good);
    });

    it("never picks a git in a node_modules/.bin that is outside the repository, such as a parent folder's", () => {
      const root = newFolder("bot-git-bin-");
      const repository = join(root, "repository");
      mkdirSync(repository);
      const parentBin = join(root, "node_modules", ".bin");
      fakeGit(parentBin);
      const good = join(root, "good-bin");
      const goodFile = fakeGit(good);
      const key = process.platform === "win32" ? "Path" : "PATH";

      const found = resolveGit({ environment: { [key]: [parentBin, good].join(delimiter) }, repoRoot: repository, cwd: repository });

      expect(found.file).toBe(goodFile);
      expect(found.searchPath).toBe(good);
    });

    it("finds the real git of this machine, outside this repository, by a full path", () => {
      const found = resolveGit();

      expect(found.file.toLowerCase().startsWith(repositoryRoot.toLowerCase())).toBe(false);
      expect(spawnSync(found.file, ["--version"], { encoding: "utf8", timeout: 30_000 }).stdout.startsWith("git version")).toBe(true);
    });
  });
});

describe("opening git", () => {
  const resolved = { file: "/found/git", searchPath: "/found" };

  it("resolves git once, from its own environment and repository, and runs the file it found, with the PATH it kept, on every call", () => {
    // The file found is node, which prints the PATH it was given: it can only do that if it,
    // and not a program called git, was started, and with the cleaned PATH.
    const resolve = vi.fn(() => ({ file: process.execPath, searchPath: "the-cleaned-path" }));
    const environment = { ...(process.env as Record<string, string>), PATH: "C:\\relative;." };
    const git = openGit({ resolve, environment, repoRoot: repositoryRoot });
    try {
      const first = git.run(["-p", "process.env.PATH"], { plain: true });
      const second = git.run(["-p", "process.env.PATH"], { plain: true });

      expect(resolve).toHaveBeenCalledTimes(1);
      expect(resolve).toHaveBeenCalledWith({ environment, repoRoot: repositoryRoot });
      expect(first.stdout.trim()).toBe("the-cleaned-path");
      expect(second.stdout.trim()).toBe("the-cleaned-path");
    } finally {
      git.close();
    }
  });

  it("starts nothing when git cannot be resolved, and says why in the resolver's own words", () => {
    const refusal = new BotGitError("git was not found, so nothing was run");
    const resolve = vi.fn(() => {
      throw refusal;
    });

    expect(() => openGit({ resolve, environment: {}, home: HOME, remove: vi.fn() })).toThrow(refusal);
  });

  it("does not resolve anything for a runner of a test, and gives it no file and the PATH as it was", () => {
    const resolve = vi.fn(() => resolved);
    const seen: RunOptions[] = [];
    const runner = (_args: string[], options: RunOptions) => {
      seen.push(options);
      return { status: 0, stdout: "", stderr: "" };
    };
    const git = openGit({ runner, resolve, environment: { PATH: "kept-path" }, home: HOME, remove: vi.fn() });

    git.run(["status"]);

    expect(resolve).not.toHaveBeenCalled();
    expect(seen[0]?.file).toBeUndefined();
    expect(seen[0]?.env.PATH).toBe("kept-path");
  });
});

describe("starting git", () => {
  it.each([
    ["no file", undefined],
    ["the bare name", "git"],
    ["the bare name with its extension", "git.exe"],
    ["a file in the working directory", "./git.exe"],
    ["a relative folder", "tools/git"],
    ["a folder relative to a drive", "C:git.exe"],
    ["an empty name", ""],
    ["something that is not text", 42],
  ])("refuses %s, and reports git as not run without starting anything", (_name, file) => {
    const folder = newFolder("bot-git-spawn-");
    writeFileSync(join(folder, "git.exe"), "not a program");
    writeFileSync(join(folder, "git"), "#!/bin/sh\necho planted\n");

    const result = spawnGit(["--version"], { env: {}, cwd: folder, timeoutMs: 10_000, file: file as string });

    expect(result).toEqual({ status: null, stdout: "", stderr: "", timedOut: false, notRun: true });
  });
});

describe("a git planted in the repository, against the real tool", () => {
  // The repository is every git call's working directory, and a git.exe in it is what
  // a call started by its bare name runs as soon as PATH has a dot in it, or the
  // repository, or a folder under it (npm run puts node_modules/.bin there): then it
  // runs with the token in its environment. Whether an older Node also looks in the
  // working directory first, with no help from PATH, was not checked: the libuv these
  // tests ran on (1.51) does not, with or without NoDefaultCurrentDirectoryInExePath.
  // Any real program stands in for the planted git.
  const plantedName = process.platform === "win32" ? "git.exe" : "git";
  const stand = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "hostname.exe");
  const canPlant = process.platform !== "win32" || existsSync(stand);

  function plant() {
    const repository = newFolder("bot-git-planted-");
    if (process.platform === "win32") copyFileSync(stand, join(repository, plantedName));
    else {
      writeFileSync(join(repository, plantedName), "#!/bin/sh\necho planted\n");
      chmodSync(join(repository, plantedName), 0o755);
    }
    return repository;
  }

  /** The environment of this machine with PATH made of the given entries first, then its own. */
  function withPath(entries: string[]): Record<string, string> {
    const env = Object.fromEntries(Object.entries(process.env as Record<string, string>).filter(([name]) => name.toUpperCase() !== "PATH"));
    const own = Object.entries(process.env).find(([name]) => name.toUpperCase() === "PATH")?.[1] ?? "";
    return { ...env, PATH: [...entries, own].join(delimiter) };
  }

  it.skipIf(!canPlant || process.platform !== "win32")("is what a call by the bare name runs when PATH has a dot in it, so the setup is real", () => {
    const repository = plant();

    const ran = spawnSync("git", ["--version"], { cwd: repository, env: withPath(["."]), encoding: "utf8", timeout: 30_000, windowsHide: true });

    expect(`${ran.stdout}${ran.stderr}`.startsWith("git version")).toBe(false);
  });

  it.skipIf(!canPlant || process.platform !== "win32")("is what a call by the bare name runs when the repository is in PATH, so that setup is real too", () => {
    const repository = plant();

    const ran = spawnSync("git", ["--version"], { cwd: repository, env: withPath([repository]), encoding: "utf8", timeout: 30_000, windowsHide: true });

    expect(`${ran.stdout}${ran.stderr}`.startsWith("git version")).toBe(false);
  });

  it.skipIf(!canPlant)("is never run: the tool's git is the real one, with an empty PATH entry, a dot and the repository in PATH", () => {
    const repository = plant();
    const git = openGit({ repoRoot: repository, environment: withPath(["", ".", repository]) });
    try {
      const version = git.run(["--version"], { plain: true });

      expect(version.notRun).toBe(false);
      expect(version.stdout.startsWith("git version")).toBe(true);
    } finally {
      git.close();
    }
  });

  it.skipIf(!canPlant || process.platform !== "win32")("is what cmd.exe runs from the working directory unless NoDefaultCurrentDirectoryInExePath is set, which the guarded environment sets", () => {
    const repository = newFolder("bot-git-cmd-");
    copyFileSync(stand, join(repository, "whoami.exe"));
    const withoutIt = Object.fromEntries(
      Object.entries(process.env as Record<string, string>).filter(([name]) => name.toUpperCase() !== "NODEFAULTCURRENTDIRECTORYINEXEPATH"),
    );
    const home = makeHome();
    folders.push(home.directory);
    const guardedEnv = guardedEnvironment(withoutIt, { home: home.directory, gitconfig: home.gitconfig });
    const run = (env: Record<string, string>) =>
      spawnSync(process.env.ComSpec ?? "cmd.exe", ["/d", "/s", "/c", "whoami"], { cwd: repository, env, encoding: "utf8", timeout: 30_000, windowsHide: true }).stdout.trim();
    const real = spawnSync("whoami", [], { encoding: "utf8", timeout: 30_000 }).stdout.trim();

    expect(run(withoutIt)).not.toBe(real);
    expect(run(guardedEnv)).toBe(real);
  });

  it.skipIf(!canPlant)("is not even a reason to start: with no other git on PATH the tool stops, and runs nothing", () => {
    const repository = plant();
    const noGit = { PATH: ["", ".", repository].join(delimiter) };

    expect(() => openGit({ repoRoot: repository, environment: noGit })).toThrow(BotGitError);
  });
});

describe("the repository the tool pushes to", () => {
  it("is this one, over https", () => {
    expect(ORIGIN_URL).toBe("https://github.com/cogdepot/mcp-server.git");
  });
});
