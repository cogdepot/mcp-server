import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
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
  spawnGit,
} = botGit as {
  CREDENTIAL_HELPER: string;
  ORIGIN_URL: string;
  TOKEN_USERNAME: string;
  TOKEN_VARIABLE: string;
  guardedConfigArguments: (options: { hooksPath: string }) => string[];
  guardedEnvironment: (
    inherited: Record<string, string | undefined>,
    options: { home: string; gitconfig: string; token?: string },
  ) => Record<string, string>;
  makeHome: () => Home;
  openGit: (options?: {
    runner?: (args: string[], options: RunOptions) => RawResult;
    environment?: Record<string, string>;
    repoRoot?: string;
    home?: Home;
    remove?: (home: Home) => void;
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

  it("holds the token in no argument it runs git with", () => {
    const token = newToken();
    const { config } = guarded(token);

    expect(leaks(JSON.stringify(config), [token])).toBe(false);
  });
});

describe("the repository the tool pushes to", () => {
  it("is this one, over https", () => {
    expect(ORIGIN_URL).toBe("https://github.com/cogdepot/mcp-server.git");
  });
});
