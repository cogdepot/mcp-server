import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

import { afterAll, describe, expect, it } from "vitest";

/**
 * The publish workflow's read-back step.
 *
 * The step runs after `npm publish`, which cannot be undone, and before the MCP
 * Registry publish, which stranded 0.8.0's entry when the step failed on timing.
 * What matters about it is not that it names a command but what each exit code of
 * that command does to the job: only 2 ("npm was never seen serving it") may
 * continue, and every other non-zero code must still stop the registry steps. The
 * text of the step is pinned, and its own script is executed with a stub `npm`
 * that exits with each code, because a shell fragment that reads right can still
 * swallow a code under `bash -e`.
 */

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const workflow = readFileSync(join(repositoryRoot, ".github", "workflows", "publish.yml"), "utf8");

const VERIFY_STEP = "The published package must advertise what was built";
const PUBLISH_STEP = "Publish to npm";
const INSTALL_STEP = "Install mcp-publisher";

interface Step {
  readonly name: string | undefined;
  readonly lines: readonly string[];
}

/** The job's steps, cut by their `      - ` markers; comments stay with the step they sit in. */
function stepsOf(text: string): Step[] {
  const lines = text.split(/\r?\n/);
  const steps: Step[] = [];
  let current: string[] | undefined;
  let inSteps = false;
  for (const line of lines) {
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

const steps = stepsOf(workflow);
const stepNamed = (name: string): Step => {
  const step = steps.find((candidate) => candidate.name === name);
  if (!step) throw new Error(`publish.yml has no step named ${JSON.stringify(name)}`);
  return step;
};
const nonComment = (step: Step) => step.lines.filter((line) => !/^\s*#/.test(line)).join("\n");

describe("the read-back step in publish.yml", () => {
  it("sits directly between publishing to npm and installing the registry publisher", () => {
    const names = steps.map((step) => step.name);
    const at = names.indexOf(VERIFY_STEP);

    expect(at).toBeGreaterThan(0);
    expect(names[at - 1]).toBe(PUBLISH_STEP);
    expect(names[at + 1]).toBe(INSTALL_STEP);
  });

  it("is followed by the registry steps, so what it lets through is what they publish", () => {
    const names = steps.map((step) => step.name);

    expect(names.indexOf(VERIFY_STEP)).toBeLessThan(names.indexOf("Authenticate to the MCP Registry"));
    expect(names.indexOf("Authenticate to the MCP Registry")).toBeLessThan(names.indexOf("Publish to the MCP Registry"));
  });

  it("asks for a 15 minute wait on the tag's version, and keeps the -- that hands the option to the script", () => {
    const script = runScriptOf(stepNamed(VERIFY_STEP));

    expect(script).toContain('npm run verify:published -- "${GITHUB_REF#refs/tags/v}" --wait-minutes=15');
    // Without the `--`, npm takes the option for its own setting and the script never sees it.
    const packageJson = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as {
      scripts: Record<string, string>;
    };
    expect(packageJson.scripts["verify:published"]).toBe("node scripts/verify-published.mjs");
  });

  it("warns and continues on exit 2 only, and passes every other code on", () => {
    const script = runScriptOf(stepNamed(VERIFY_STEP));

    expect(script).toMatch(/if \[ "\$code" -eq 2 \]; then/);
    expect(script).toContain("::warning::");
    expect(script).toMatch(/\nexit "\$code"\n$/);
    // The only `exit 0` is the one inside the code-2 branch.
    expect(script.match(/exit 0/g)).toHaveLength(1);
    expect(script).not.toMatch(/-eq (?!2\b)\d/);
  });

  it("names in its warning the same wait it asks npm for", () => {
    const script = runScriptOf(stepNamed(VERIFY_STEP));
    const minutes = /--wait-minutes=(\d+)/.exec(script)?.[1];
    const warning = script.split("\n").find((line) => line.includes("::warning::"));

    expect(minutes).toBeDefined();
    expect(warning).toContain(`within ${minutes ?? "?"} minutes`);
  });

  it("is a plain step: it is never skipped and never allowed to fail quietly", () => {
    const step = nonComment(stepNamed(VERIFY_STEP));

    expect(step).not.toMatch(/continue-on-error/);
    expect(step).not.toMatch(/^ {8}if:/m);
    expect(step).not.toMatch(/\|\| true/);
  });

  it("does not describe the old fallback or a single-shot check any more", () => {
    const step = stepNamed(VERIFY_STEP).lines.join("\n");

    expect(step).not.toContain("@latest");
    expect(step).toContain("--wait-minutes=15");
  });
});

// ---------------------------------------------------------------------------
// The step's own script, run.
// ---------------------------------------------------------------------------

const sandbox = mkdtempSync(join(tmpdir(), "publish-workflow-"));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

const binDirectory = join(sandbox, "bin");
mkdirSync(binDirectory);
const stub = join(binDirectory, "npm");
// A stand-in for npm: it records its arguments and exits with the code it is told to.
writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$STUB_LOG"\nexit "\${STUB_EXIT:-0}"\n`);
chmodSync(stub, 0o755);

let runs = 0;

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
  npmArguments: string[];
}

/** Runs `script` the way a GitHub step does on Linux with no `shell:` set, which is `bash -e {0}`. */
function runInBash(script: string, npmExit: number, githubRef: string): Ran {
  runs += 1;
  const logFile = join(sandbox, `npm-calls-${runs}.log`);
  writeFileSync(join(sandbox, "step.sh"), script);

  // Windows names the variable Path or PATH; set whichever is there, so there is one.
  const env: Record<string, string | undefined> = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = `${binDirectory}${delimiter}${env[pathKey] ?? ""}`;
  env.STUB_EXIT = String(npmExit);
  env.STUB_LOG = logFile.replace(/\\/g, "/");
  env.GITHUB_REF = githubRef;

  const result = spawnSync("bash", ["-e", "step.sh"], { cwd: sandbox, env, encoding: "utf8", timeout: 30_000 });
  let calls = "";
  try {
    calls = readFileSync(logFile, "utf8");
  } catch {
    // The stub never ran.
  }
  return {
    status: result.status,
    stdout: result.stdout ?? "",
    stderr: result.stderr ?? "",
    npmArguments: calls.split("\n").filter((line) => line !== ""),
  };
}

/**
 * Whether there is a bash that can run the script with the stub on PATH. On
 * Windows `bash` may resolve to WSL, which does not see the stub, so this is
 * asked by running something rather than assumed from the name.
 */
function bashIsUsable(): boolean {
  try {
    const ran = runInBash("npm run probe\necho stub-ran\n", 0, "refs/tags/v0.0.0");
    return ran.status === 0 && ran.stdout.includes("stub-ran") && ran.npmArguments.length === 1;
  } catch {
    return false;
  }
}

const bashUsable = bashIsUsable();

describe("running the read-back step's own script", () => {
  it("has a usable bash wherever CI runs it, so the executed half is never skipped there", () => {
    if (process.platform === "linux") expect(bashUsable).toBe(true);
  });

  describe.skipIf(!bashUsable)("with a stub npm", () => {
    const script = runScriptOf(stepNamed(VERIFY_STEP));

    it("hands npm the tag's version and the 15 minute wait", () => {
      const ran = runInBash(script, 0, "refs/tags/v0.12.0");

      expect(ran.npmArguments).toEqual(["run verify:published -- 0.12.0 --wait-minutes=15"]);
    });

    it("continues on 0 without a warning", () => {
      const ran = runInBash(script, 0, "refs/tags/v0.12.0");

      expect(ran.status).toBe(0);
      expect(ran.stdout).not.toContain("::warning::");
    });

    it("warns that the package could not be checked, and continues, on 2 and only 2", () => {
      const ran = runInBash(script, 2, "refs/tags/v0.12.0");

      expect(ran.status).toBe(0);
      const warnings = ran.stdout.split("\n").filter((line) => line.startsWith("::warning::"));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toContain("could not be checked");
      expect(warnings[0]).toContain("nothing was proven either way");
    });

    it.each([1, 3, 4, 126, 127, 128, 130, 137, 143, 255])("fails with %i, as it came, and does not warn", (code) => {
      const ran = runInBash(script, code, "refs/tags/v0.12.0");

      expect(ran.status).toBe(code);
      expect(ran.stdout).not.toContain("::warning::");
    });

    it("runs npm once, whatever it answers", () => {
      for (const code of [0, 1, 2]) {
        expect(runInBash(script, code, "refs/tags/v0.12.0").npmArguments).toHaveLength(1);
      }
    });
  });
});
