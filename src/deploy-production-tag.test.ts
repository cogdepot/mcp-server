import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

/**
 * Production deploys from a tag of its own.
 *
 * deploy.yml deploys staging from the release tag `v<version>` and production from
 * `production/v<version>`. What makes that safe is not that the triggers are listed
 * but what each job refuses: the production job runs only for its own tag and only
 * when the bot started the run, and its first step refuses unless the release tag is
 * at the same commit and staging serves that version, before any credential is
 * issued. The text of the workflow is pinned, and that first step's own script is
 * executed against a throwaway repository, because a shell fragment that reads right
 * can still pass what it should refuse.
 */

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const WORKFLOW = readFileSync(join(repositoryRoot, ".github", "workflows", "deploy.yml"), "utf8").replace(/\r\n/g, "\n");

const STEP = "The tag must name a release staging already serves";

interface Step {
  readonly name: string | undefined;
  readonly lines: readonly string[];
}

/** A job's text and its steps, cut by their `      - ` markers; comments stay with the step they sit in. */
const jobs = WORKFLOW.split(/\n {2}(?=staging:|production:)/).slice(1);
const jobNamed = (name: string): string => {
  const job = jobs.find((candidate) => candidate.startsWith(`${name}:`));
  if (job === undefined) throw new Error(`deploy.yml has no job ${name}`);
  return job;
};

function stepsOf(job: string): Step[] {
  const steps: Step[] = [];
  let current: string[] | undefined;
  let inSteps = false;
  for (const line of job.split("\n")) {
    if (/^ {4}steps:\s*$/.test(line)) {
      inSteps = true;
      continue;
    }
    if (!inSteps) continue;
    if (/^ {6}- /.test(line)) {
      current = [line];
      steps.push({ name: /^ {6}- name: (.+)$/.exec(line)?.[1]?.trim(), lines: current });
    } else if (current !== undefined) {
      current.push(line);
    }
  }
  return steps;
}

/** What a step's `run:` holds, dedented as the runner would see it. */
function runScriptOf(step: Step): string {
  const at = step.lines.findIndex((line) => /^ {8}run:/.test(line));
  if (at < 0) throw new Error(`the step ${step.name ?? "(unnamed)"} has no run:`);
  const inline = (step.lines[at] ?? "").replace(/^ {8}run:\s*/, "");
  if (!/^[|>][+-]?$/.test(inline)) return inline;
  const body: string[] = [];
  for (const line of step.lines.slice(at + 1)) {
    if (line.trim() !== "" && !/^ {10}/.test(line)) break;
    body.push(line.slice(10));
  }
  return `${body.join("\n").trimEnd()}\n`;
}

/** The variables a step's `env:` sets, which the runner would put in the script's environment. */
function envOf(step: Step): Record<string, string> {
  const env: Record<string, string> = {};
  let inEnv = false;
  for (const line of step.lines) {
    if (/^ {8}env:\s*$/.test(line)) {
      inEnv = true;
      continue;
    }
    if (!inEnv) continue;
    const entry = /^ {10}(\w+): (.+)$/.exec(line);
    if (entry === null) break;
    env[entry[1] ?? ""] = entry[2] ?? "";
  }
  return env;
}

const withoutComments = (text: string) =>
  text
    .split("\n")
    .filter((line) => !/^\s*#/.test(line))
    .join("\n");

const staging = jobNamed("staging");
const production = jobNamed("production");
const productionSteps = stepsOf(production);
const firstLine = (step: Step) => step.lines[0] ?? "";
const indexOfStep = (needle: string) => productionSteps.findIndex((step) => step.lines.join("\n").includes(needle));
const gate = productionSteps.find((step) => step.name === STEP);

// ---------------------------------------------------------------------------
// The text of the workflow.
// ---------------------------------------------------------------------------

describe("deploy.yml's triggers", () => {
  it("listen for the release tag and the production tag, both patterns, because * does not match a slash", () => {
    expect(withoutComments(WORKFLOW)).toMatch(/\n {2}push:\n {4}tags: \["v\*", "production\/v\*"\]\n/);
    expect(WORKFLOW).toMatch(/in a tag filter `\*` does not\n#\s+match `\/`/);
  });

  it("can still be started by hand, and says what that does from each kind of ref", () => {
    expect(withoutComments(WORKFLOW)).toMatch(/\n {2}workflow_dispatch:\n/);
    expect(WORKFLOW).toContain("A hand-started run from a `v*` tag deploys staging only");
    expect(WORKFLOW).toContain("From a\n  # `production/v*` tag it deploys nothing unless the bot started it");
    expect(WORKFLOW).toContain("From a branch both jobs\n  # are skipped");
    expect(WORKFLOW).toContain("npm run bot -- retry <run id>");
  });

  it("has exactly the two jobs", () => {
    expect(jobs.map((job) => job.slice(0, job.indexOf(":")))).toEqual(["staging", "production"]);
  });
});

describe("deploy.yml's job conditions", () => {
  it("runs staging for the release tag only", () => {
    expect(withoutComments(staging)).toMatch(/\n {4}if: startsWith\(github\.ref, 'refs\/tags\/v'\)\n/);
    expect(withoutComments(staging)).not.toContain("triggering_actor");
  });

  it("runs production for the production tag only, and only when the bot started the run", () => {
    expect(withoutComments(production)).toMatch(
      /\n {4}if: startsWith\(github\.ref, 'refs\/tags\/production\/v'\) && github\.triggering_actor == 'cogdepot-bot\[bot\]'\n/,
    );
  });

  it("does not make production wait on staging, which does not run for its tag", () => {
    expect(WORKFLOW).not.toContain("needs: staging");
    expect(withoutComments(WORKFLOW)).not.toMatch(/^\s+needs:/m);
  });

  it("keeps each job in its own environment, and never reads a secret", () => {
    expect(withoutComments(staging)).toContain("environment: staging");
    expect(withoutComments(production)).toContain("environment: production");
    expect(withoutComments(WORKFLOW)).not.toMatch(/secrets\./);
  });

  it("does not say production waits for a reviewer, or claim a setting has been changed", () => {
    // The comments as running text, with the line breaks and the comment markers gone.
    const comments = WORKFLOW.split("\n")
      .filter((line) => /^\s*#/.test(line))
      .map((line) => line.replace(/^\s*#\s?/, "").trim())
      .join(" ")
      .replace(/\s+/g, " ");

    expect(comments).not.toMatch(/requires a reviewer|pauses for approval|waits for approval/i);
    expect(comments).toContain("it has to cover `production/v*` in the same way");
    expect(comments).toContain("has to admit the tags its job runs on and no others");
  });

  it("explains the triggering actor and why it can be trusted here", () => {
    expect(WORKFLOW).toContain("github.triggering_actor");
    expect(WORKFLOW).toContain("only the bot can create\n#      the tag");
  });
});

describe("the production job's first step", () => {
  it("is there, after checkout and setup-node and before npm ci, the build and the credentials", () => {
    const checkout = indexOfStep("actions/checkout@");
    const setupNode = indexOfStep("actions/setup-node@");
    const gateAt = productionSteps.findIndex((step) => step.name === STEP);
    const install = indexOfStep("run: npm ci");
    const build = indexOfStep("run: npm run build:lambda");
    const credentials = indexOfStep("aws-actions/configure-aws-credentials@");

    expect(gate).toBeDefined();
    expect(checkout).toBe(0);
    expect(setupNode).toBe(1);
    expect(gateAt).toBe(2);
    expect(install).toBeGreaterThan(gateAt);
    expect(build).toBeGreaterThan(install);
    expect(credentials).toBeGreaterThan(build);
  });

  it("never touches AWS, and never pastes an expression into its script", () => {
    const script = runScriptOf(gate as Step);

    expect(script).not.toMatch(/\baws\b/);
    expect(script).not.toContain("${{");
    expect(script).toContain("GITHUB_REF");
    expect(envOf(gate as Step)).toEqual({ MCP_URL: "https://staging.mcp.cogdepot.com" });
  });

  it("asks staging, by the assertion script, for the version in the ref", () => {
    expect(runScriptOf(gate as Step)).toContain('node scripts/assert-deployed-version.mjs "$MCP_URL" "$VERSION"');
  });

  it("takes the version from the production tag, with no leading zeros", () => {
    const script = runScriptOf(gate as Step);

    expect(script).toContain('VERSION="${GITHUB_REF#refs/tags/production/v}"');
    expect(script).toContain("^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$");
  });

  it("asks the remote for the release tag and its peeled form, and lets a failed ask fail the step", () => {
    const script = runScriptOf(gate as Step);

    expect(script).toContain('git ls-remote origin "refs/tags/v$VERSION" "refs/tags/v$VERSION^{}"');
    expect(script).toContain("could not ask the remote");
    expect(script).toContain('RELEASE_SHA="${PEELED:-$DIRECT}"');
    expect(script).toContain('git rev-parse HEAD');
  });
});

describe("the production job never takes its version from the release tag's name", () => {
  it("strips refs/tags/production/v wherever it reads the version out of the ref", () => {
    const stripped = [...withoutComments(production).matchAll(/GITHUB_REF#([^}]*)}/g)].map((match) => match[1]);

    expect(stripped.length).toBeGreaterThanOrEqual(2);
    for (const prefix of stripped) expect(prefix).toBe("refs/tags/production/v");
    expect(withoutComments(production)).not.toContain("GITHUB_REF#refs/tags/v}");
  });

  it("ends by asking production for the version in the production tag", () => {
    const last = productionSteps.at(-1) as Step;

    expect(last.name).toBe("The deployed server must answer with this tag");
    expect(runScriptOf(last)).toContain('"${GITHUB_REF#refs/tags/production/v}"');
    expect(envOf(last)).toEqual({ MCP_URL: "https://mcp.cogdepot.com" });
  });

  it("leaves staging reading its version from the release tag", () => {
    const last = stepsOf(staging).at(-1) as Step;

    expect(runScriptOf(last)).toContain('"${GITHUB_REF#refs/tags/v}"');
    expect(envOf(last)).toEqual({ MCP_URL: "https://staging.mcp.cogdepot.com" });
  });

  it("keeps both jobs complete copies: the same packaging and SSM reads, each for its own stage", () => {
    for (const stage of ["staging", "production"]) {
      const job = jobNamed(stage);
      expect(job).toContain(`STACK: cogdepot-mcp-${stage}`);
      expect(job).toContain(`STAGE: ${stage}`);
      expect(job).toContain("aws cloudformation package");
      expect(job).toContain('--name "/cogdepot/$STAGE/cognito_agent_public_client_id"');
      expect(job).toContain('--name "/cogdepot/$STAGE/cognito_agent_chatgpt_client_id"');
      expect(job).toContain("grep -v '^OAuthStateKey='");
    }
    expect(firstLine(productionSteps[0] as Step)).toContain("actions/checkout@");
  });
});

// ---------------------------------------------------------------------------
// The step's own script, run against a throwaway repository.
// ---------------------------------------------------------------------------

const sandbox = mkdtempSync(join(tmpdir(), "deploy-production-tag-"));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

const slashes = (path: string) => path.replace(/\\/g, "/");

const binDirectory = join(sandbox, "bin");
mkdirSync(binDirectory);
// Stand-ins that record what they were asked and, for node, exit as told. git is the real
// git behind a wrapper that records the call, so "no git call" can be asserted.
writeFileSync(join(binDirectory, "node"), `#!/bin/sh\nprintf 'node %s\\n' "$*" >> "$STUB_LOG"\nexit "\${STUB_EXIT:-0}"\n`);
writeFileSync(join(binDirectory, "git"), `#!/bin/sh\nprintf 'git %s\\n' "$*" >> "$STUB_LOG"\nexec "$REAL_GIT" "$@"\n`);
chmodSync(join(binDirectory, "node"), 0o755);
chmodSync(join(binDirectory, "git"), 0o755);

const emptyGitConfig = join(sandbox, "empty-gitconfig");
writeFileSync(emptyGitConfig, "");

/** The environment git is run in to build the throwaway repositories: nobody's config but its own. */
const isolatedEnvironment = (): Record<string, string | undefined> => ({
  ...process.env,
  GIT_CONFIG_GLOBAL: slashes(emptyGitConfig),
  GIT_CONFIG_NOSYSTEM: "1",
});

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, env: isolatedEnvironment(), encoding: "utf8", timeout: 60_000 });
  if (result.status !== 0) throw new Error(`git ${args[0]} failed in the test repository`);
  return (result.stdout ?? "").trim();
}

let counter = 0;

interface Checkout {
  work: string;
  remote: string;
  /** The commit the checkout is at. */
  head: string;
  /** An earlier commit. */
  earlier: string;
}

const COMMIT = ["-c", "user.name=test", "-c", "user.email=test@example.test", "-c", "commit.gpgsign=false", "-c", "tag.gpgsign=false"];

/** A work tree at its second commit, with a bare remote it is the origin of. */
function checkout(): Checkout {
  counter += 1;
  const root = join(sandbox, `repo-${counter}`);
  mkdirSync(root);
  const remote = join(root, "remote.git");
  const work = join(root, "work");
  git(root, ["init", "--bare", "--quiet", remote]);
  git(root, ["init", "--quiet", work]);
  git(work, [...COMMIT, "commit", "--quiet", "--allow-empty", "-m", "first"]);
  const earlier = git(work, ["rev-parse", "HEAD"]);
  git(work, [...COMMIT, "commit", "--quiet", "--allow-empty", "-m", "second"]);
  const head = git(work, ["rev-parse", "HEAD"]);
  git(work, ["remote", "add", "origin", slashes(remote)]);
  return { work, remote, head, earlier };
}

/** Puts a tag on the remote: lightweight, or annotated, at the commit. */
function publishTag(repository: Checkout, name: string, commit: string, annotated = false) {
  git(repository.work, [...COMMIT, "tag", ...(annotated ? ["-a", "-m", "release"] : []), name, commit]);
  git(repository.work, ["push", "--quiet", "origin", `refs/tags/${name}`]);
}

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
  calls: string[];
}

let realGit = "";

/** Runs the step's script the way a GitHub step does on Linux with no `shell:` set, which is `bash -e {0}`. */
function runStep(script: string, cwd: string, ref: string, nodeExit = 0): Ran {
  counter += 1;
  const logFile = join(sandbox, `calls-${counter}.log`);
  writeFileSync(join(sandbox, "step.sh"), script);

  // Windows names the variable Path or PATH; set whichever is there, so there is one.
  const env: Record<string, string | undefined> = { ...isolatedEnvironment(), ...envOf(gate as Step) };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = `${binDirectory}${delimiter}${env[pathKey] ?? ""}`;
  env.STUB_EXIT = String(nodeExit);
  env.STUB_LOG = slashes(logFile);
  env.REAL_GIT = realGit;
  env.GITHUB_REF = ref;

  const result = spawnSync("bash", ["-e", slashes(join(sandbox, "step.sh"))], { cwd, env, encoding: "utf8", timeout: 60_000 });
  let calls = "";
  try {
    calls = readFileSync(logFile, "utf8");
  } catch {
    // Nothing was called.
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    calls: calls.split("\n").filter((line) => line !== ""),
  };
}

/**
 * Whether there is a bash that can run the script with the stubs on PATH and the real git
 * behind the wrapper. On Windows `bash` may resolve to WSL, which sees none of this, so it
 * is asked by running something rather than assumed from the name.
 */
function bashIsUsable(): boolean {
  try {
    const found = spawnSync("bash", ["-c", "command -v git"], { encoding: "utf8", timeout: 30_000 });
    realGit = (found.stdout ?? "").trim();
    if (found.status !== 0 || realGit === "") return false;
    const ran = runStep("node probe\ngit --version >/dev/null\necho stubs-ran\n", sandbox, "refs/tags/production/v0.0.0");
    return ran.status === 0 && ran.stdout.includes("stubs-ran") && ran.calls.length === 2;
  } catch {
    return false;
  }
}

const bashUsable = bashIsUsable();

describe("running the production job's first step", () => {
  it("has a usable bash wherever CI runs it, so the executed half is never skipped there", () => {
    if (process.platform === "linux") expect(bashUsable).toBe(true);
  });

  describe.skipIf(!bashUsable)("against a throwaway repository", () => {
    const script = runScriptOf(gate as Step);
    const REF = "refs/tags/production/v1.2.3";

    it("passes, and asks staging for that version, when the release tag is at this commit", () => {
      const repository = checkout();
      publishTag(repository, "v1.2.3", repository.head);

      const ran = runStep(script, repository.work, REF);

      expect(ran.status).toBe(0);
      expect(ran.calls.filter((call) => call.startsWith("node "))).toEqual([
        "node scripts/assert-deployed-version.mjs https://staging.mcp.cogdepot.com 1.2.3",
      ]);
      expect(ran.stdout).not.toContain("::error::");
    });

    it("passes when the release tag is annotated and its commit is this one, because the peeled form wins", () => {
      const repository = checkout();
      publishTag(repository, "v1.2.3", repository.head, true);

      const ran = runStep(script, repository.work, REF);

      expect(ran.status).toBe(0);
      expect(ran.calls.filter((call) => call.startsWith("node "))).toHaveLength(1);
    });

    it("refuses an annotated release tag whose commit is another, though the tag object itself is a different id", () => {
      const repository = checkout();
      publishTag(repository, "v1.2.3", repository.earlier, true);

      const ran = runStep(script, repository.work, REF);

      expect(ran.status).not.toBe(0);
      expect(ran.stdout).toContain("a different commit");
      expect(ran.calls.some((call) => call.startsWith("node "))).toBe(false);
    });

    it("refuses when there is no release tag, and does not ask staging", () => {
      const repository = checkout();

      const ran = runStep(script, repository.work, REF);

      expect(ran.status).not.toBe(0);
      expect(ran.stdout).toContain("::error::the release tag v1.2.3 does not exist");
      expect(ran.calls.some((call) => call.startsWith("node "))).toBe(false);
    });

    it("refuses when the release tag is at another commit, and does not ask staging", () => {
      const repository = checkout();
      publishTag(repository, "v1.2.3", repository.earlier);

      const ran = runStep(script, repository.work, REF);

      expect(ran.status).not.toBe(0);
      expect(ran.stdout).toContain("a different commit");
      expect(ran.calls.some((call) => call.startsWith("node "))).toBe(false);
    });

    it("does not take another release for this one: v1.2.30 and v1.2.3-rc.1 are not v1.2.3", () => {
      const repository = checkout();
      publishTag(repository, "v1.2.30", repository.head);
      publishTag(repository, "v1.2.3-rc.1", repository.head);
      publishTag(repository, "xv1.2.3", repository.head);

      const ran = runStep(script, repository.work, REF);

      expect(ran.status).not.toBe(0);
      expect(ran.stdout).toContain("does not exist");
    });

    it("fails, and does not say the tag is missing, when the remote cannot be asked", () => {
      const repository = checkout();
      git(repository.work, ["remote", "set-url", "origin", slashes(join(repository.remote, "does-not-exist"))]);

      const ran = runStep(script, repository.work, REF);

      expect(ran.status).not.toBe(0);
      expect(ran.stdout).toContain("could not ask the remote");
      expect(ran.stdout).not.toContain("does not exist");
      expect(ran.calls.some((call) => call.startsWith("node "))).toBe(false);
    });

    it("fails when staging serves something else, which is the assertion script's refusal passed on", () => {
      const repository = checkout();
      publishTag(repository, "v1.2.3", repository.head);

      const ran = runStep(script, repository.work, REF, 1);

      expect(ran.status).toBe(1);
      expect(ran.calls.filter((call) => call.startsWith("node "))).toHaveLength(1);
    });

    it.each([
      ["a version with two parts", "refs/tags/production/v1.2"],
      ["a version with four parts", "refs/tags/production/v1.2.3.4"],
      ["a prerelease", "refs/tags/production/v1.2.3-rc.1"],
      ["a leading zero", "refs/tags/production/v01.2.3"],
      ["a leading zero in the last part", "refs/tags/production/v1.2.03"],
      ["a version that is not a number", "refs/tags/production/vx"],
      ["no version at all", "refs/tags/production/v"],
      ["text after the version", "refs/tags/production/v1.2.3 now"],
      ["a path after the version", "refs/tags/production/v1.2.3/extra"],
      ["a build suffix", "refs/tags/production/v1.2.3+build"],
      ["a command in place of the version", "refs/tags/production/v1.2.3;echo-pwned"],
      ["a release tag, which is not a production tag", "refs/tags/v1.2.3"],
      ["a branch", "refs/heads/main"],
      ["nothing", ""],
    ])("refuses %s before any git or node call", (_name, ref) => {
      const repository = checkout();
      publishTag(repository, "v1.2.3", repository.head);

      const ran = runStep(script, repository.work, ref);

      expect(ran.status).not.toBe(0);
      expect(ran.stdout).toContain("::error::");
      expect(ran.calls).toEqual([]);
    });

    it("asks for the version of the production tag, not of anything else on the remote", () => {
      const repository = checkout();
      publishTag(repository, "v1.2.3", repository.head);
      publishTag(repository, "v9.9.9", repository.earlier);

      const ran = runStep(script, repository.work, REF);

      expect(ran.status).toBe(0);
      expect(ran.calls.filter((call) => call.startsWith("node ")).join("\n")).toContain(" 1.2.3");
      expect(ran.calls.join("\n")).not.toContain("9.9.9");
    });
  });
});
