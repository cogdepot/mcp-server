import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { createRequire } from "node:module";
import { delimiter, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";

import { afterAll, describe, expect, it } from "vitest";

/**
 * The publish workflow.
 *
 * Three things are pinned here, and all of them are about what a release can do once
 * it is past the point of no return.
 *
 * WHO CAN PUBLISH. npm trusted publishing and the MCP Registry both trust an OIDC
 * token that any step of a job holding `id-token: write` can mint. So the jobs that
 * hold it must run nothing that came from a dependency: the install, the tests, the
 * build and the read-back, which runs the published package and its dependencies, are
 * jobs of their own with no token. The tests below read the workflow's text for that
 * shape.
 *
 * WHAT THEY ARE HANDED. The publishing jobs are given a tarball made by a job that ran
 * dependency code, so they hold it to what that job cannot decide: the committed
 * package.json and server.json, digested by a job that ran no package code, and a
 * tarball that is a plain list of regular files. Their own scripts are run here, in
 * bash, against tarballs made for the purpose (a manifest with a publishConfig, a
 * second manifest under another folder, a link, a name that climbs) and one made by
 * the real `npm pack`, because a shell fragment that reads right can still pass a file
 * it should have refused.
 *
 * THE READ-BACK. The step runs after `npm publish`, which cannot be undone, and
 * before the MCP Registry publish, which stranded 0.8.0's entry when the step failed
 * on timing. What matters about it is not that it names a command but what each exit
 * code of that command does to the job: only 2 ("npm was never seen serving it") may
 * continue, and every other non-zero code must still stop the registry job. The text
 * of the step is pinned, and its own script is executed with a stub `npm` that exits
 * with each code, because a shell fragment that reads right can still swallow a code
 * under `bash -e`.
 */

const repositoryRoot = fileURLToPath(new URL("..", import.meta.url));
const workflow = readFileSync(join(repositoryRoot, ".github", "workflows", "publish.yml"), "utf8");
const packageJson = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as {
  scripts: Record<string, string>;
};

const CHECKS = "checks";
const PACKAGE = "package";
const SOURCE = "source";
const NPM = "publish-npm";
const READBACK = "readback";
const REGISTRY = "publish-registry";

const VERIFY_STEP = "The published package must advertise what was built";
const PUBLISH_STEP = "Publish to npm";
const INSTALL_STEP = "Install mcp-publisher";
const TARBALL_STEP = "The tarball must be the one built from this tag, and the one that was tested";
const SERVER_JSON_STEP = "server.json must be the committed one, for this tag";
const PACK_STEP = "Pack the tarball that will be published";
const COMPARE_STEP = "Pack what was tested, to be compared with the tarball package makes";
const GATES_STEP = "Record when the gates passed";
const DIGEST_STEP = "Digest the committed package.json and server.json";
const VERSIONS_STEP = "Version must match the tag in all three places";
const NPM_STEP = "Ensure npm can do trusted publishing";
const REF_STEP = "The ref must be a v* tag";

interface Step {
  readonly name: string | undefined;
  readonly lines: readonly string[];
}

interface Job {
  readonly id: string;
  readonly lines: readonly string[];
  readonly steps: readonly Step[];
}

/** A job's steps, cut by their `      - ` markers; comments stay with the step they sit in. */
function stepsOf(jobLines: readonly string[]): Step[] {
  const steps: Step[] = [];
  let current: string[] | undefined;
  let inSteps = false;
  for (const line of jobLines) {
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

/** The workflow's jobs, cut by their two-space `  <id>:` headings. No YAML library is needed for that. */
function jobsOf(text: string): Job[] {
  const lines = text.split(/\r?\n/);
  const start = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  if (start < 0) throw new Error("publish.yml has no jobs:");
  const cut: Array<{ id: string; lines: string[] }> = [];
  for (const line of lines.slice(start + 1)) {
    const heading = /^ {2}([A-Za-z0-9_-]+):\s*$/.exec(line);
    if (heading?.[1] !== undefined) cut.push({ id: heading[1], lines: [line] });
    else cut.at(-1)?.lines.push(line);
  }
  return cut.map((job) => ({ ...job, steps: stepsOf(job.lines) }));
}

/** What a step's `run:` holds, dedented as the runner would see it. */
function runScriptOf(step: Step): string {
  const at = step.lines.findIndex((line) => /^ {8}run:/.test(line) || /^ {6}- run:/.test(line));
  if (at < 0) throw new Error(`the step ${step.name ?? "(unnamed)"} has no run:`);
  const inline = (step.lines[at] ?? "").replace(/^ {8}run:\s*|^ {6}- run:\s*/, "");
  if (!/^[|>][+-]?$/.test(inline)) return inline;
  const body: string[] = [];
  for (const line of step.lines.slice(at + 1)) {
    if (line.trim() !== "" && !/^ {10}/.test(line)) break;
    body.push(line.slice(10));
  }
  return `${body.join("\n").trimEnd()}\n`;
}

/** The variables a step's `env:` sets, quotes and trailing comments removed. */
function envOf(step: Step): Record<string, string> {
  const at = step.lines.findIndex((line) => /^ {8}env:\s*$/.test(line));
  const env: Record<string, string> = {};
  if (at < 0) return env;
  for (const line of step.lines.slice(at + 1)) {
    const entry = /^ {10}([A-Za-z_][A-Za-z0-9_]*):\s*(.*?)\s*$/.exec(line);
    if (entry === null) break;
    env[entry[1] ?? ""] = (entry[2] ?? "").replace(/\s+#.*$/, "").replace(/^"(.*)"$/, "$1");
  }
  return env;
}

const jobs = jobsOf(workflow);
const jobNamed = (id: string): Job => {
  const job = jobs.find((candidate) => candidate.id === id);
  if (!job) throw new Error(`publish.yml has no job named ${JSON.stringify(id)}`);
  return job;
};
const stepNamed = (id: string, name: string): Step => {
  const step = jobNamed(id).steps.find((candidate) => candidate.name === name);
  if (!step) throw new Error(`the job ${id} has no step named ${JSON.stringify(name)}`);
  return step;
};
const withoutComments = (lines: readonly string[]) => lines.filter((line) => !/^\s*#/.test(line)).join("\n");
const nonComment = (step: Step) => withoutComments(step.lines);
const jobText = (job: Job) => withoutComments(job.lines);
const hasRun = (step: Step) => withoutComments(step.lines).includes("run:");
const stepNames = (id: string) => jobNamed(id).steps.map((step) => step.name);

/** A job's `permissions:` block as written, or undefined if it has none. */
function permissionsOf(job: Job): Record<string, string> | undefined {
  const at = job.lines.findIndex((line) => /^ {4}permissions:\s*$/.test(line));
  if (at < 0) return undefined;
  const permissions: Record<string, string> = {};
  for (const line of job.lines.slice(at + 1)) {
    if (/^\s*#/.test(line)) continue;
    const entry = /^ {6}([a-z-]+):\s*(\S+)/.exec(line);
    if (entry === null) break;
    permissions[entry[1] ?? ""] = entry[2] ?? "";
  }
  return permissions;
}

/** The workflow's own top-level `permissions:` block. */
function topLevelPermissions(): Record<string, string> {
  const lines = workflow.split(/\r?\n/);
  const at = lines.findIndex((line) => /^permissions:\s*$/.test(line));
  if (at < 0) throw new Error("publish.yml has no top-level permissions:");
  const permissions: Record<string, string> = {};
  for (const line of lines.slice(at + 1)) {
    if (/^\s*#/.test(line)) continue;
    const entry = /^ {2}([a-z-]+):\s*(\S+)/.exec(line);
    if (entry === null) break;
    permissions[entry[1] ?? ""] = entry[2] ?? "";
  }
  return permissions;
}

/** The jobs a job names in `needs:`, as a list. */
function needsOf(job: Job): string[] {
  const line = job.lines.find((candidate) => /^ {4}needs:/.test(candidate));
  if (line === undefined) return [];
  const value = line.replace(/^ {4}needs:\s*/, "").replace(/\s+#.*$/, "");
  return value
    .replace(/^\[|\]$/g, "")
    .split(",")
    .map((name) => name.trim())
    .filter((name) => name !== "");
}

/** Every `uses:` of a job, exactly as written, without the comment after it. */
function usesOf(job: Job): string[] {
  return job.lines
    .filter((line) => !/^\s*#/.test(line))
    .map((line) => /^\s*(?:- )?uses:\s*(\S+)/.exec(line)?.[1])
    .filter((value): value is string => value !== undefined);
}

// ---------------------------------------------------------------------------
// Who can publish.
// ---------------------------------------------------------------------------

describe("which jobs of publish.yml can ask for an OIDC token", () => {
  it("has the six jobs, in the order they are written", () => {
    expect(jobs.map((job) => job.id)).toEqual([CHECKS, PACKAGE, SOURCE, NPM, READBACK, REGISTRY]);
  });

  it("grants the workflow itself no more than reading the repository", () => {
    expect(topLevelPermissions()).toEqual({ contents: "read" });
  });

  it("names its permissions in every job, because a job without a block would inherit the workflow's", () => {
    for (const job of jobs) expect(permissionsOf(job), job.id).toBeDefined();
  });

  it("gives id-token: write to the npm job and the registry job and to no other", () => {
    const holders = jobs.filter((job) => permissionsOf(job)?.["id-token"] === "write").map((job) => job.id);

    expect(holders).toEqual([NPM, REGISTRY]);
    // Anywhere in the file, in any job or at the top: only these two lines, one each.
    const everywhere = withoutComments(workflow.split(/\r?\n/)).match(/id-token\s*:/g) ?? [];
    expect(everywhere).toHaveLength(2);
  });

  it("gives the two publishing jobs that and nothing else, since they check nothing out", () => {
    expect(permissionsOf(jobNamed(NPM))).toEqual({ "id-token": "write" });
    expect(permissionsOf(jobNamed(REGISTRY))).toEqual({ "id-token": "write" });
  });

  it("gives every other job read access to the repository and nothing else", () => {
    for (const id of [CHECKS, PACKAGE, SOURCE, READBACK]) expect(permissionsOf(jobNamed(id)), id).toEqual({ contents: "read" });
  });

  it("runs the install, the tests, the build and the read-back in jobs with no token", () => {
    const text = [CHECKS, PACKAGE, READBACK].map((id) => jobText(jobNamed(id))).join("\n");

    for (const command of ["npm ci", "npm run typecheck", "npm run coverage", "npm run build", "node scripts/smoke.mjs", "npm run verify:published"]) {
      expect(text, command).toContain(command);
    }
  });

  it("chains the jobs: three that need nothing, then the npm publish, the read-back, and the registry", () => {
    for (const id of [CHECKS, PACKAGE, SOURCE]) expect(needsOf(jobNamed(id)), id).toEqual([]);
    expect(needsOf(jobNamed(NPM)).sort()).toEqual([CHECKS, PACKAGE, SOURCE]);
    expect(needsOf(jobNamed(READBACK))).toEqual([NPM]);
    // The registry job also names the source job, to read its digest.
    expect(needsOf(jobNamed(REGISTRY)).sort()).toEqual([READBACK, SOURCE]);
  });

  it("refuses a ref that is not a v* tag in every job that checks out or publishes", () => {
    for (const id of [CHECKS, PACKAGE, SOURCE, NPM, REGISTRY]) {
      const step = stepNamed(id, REF_STEP);
      expect(runScriptOf(step), id).toContain("refs/tags/v*) echo");
      expect(runScriptOf(step), id).toContain("exit 1");
    }
  });

  it("makes every job that checks out take the commit the run started on, not what the tag names by then", () => {
    for (const job of jobs) {
      const checkouts = job.lines.filter((line) => /uses: actions\/checkout@/.test(line));
      if (checkouts.length === 0) continue;
      const text = jobText(job);
      expect(text, job.id).toMatch(/actions\/checkout@[0-9a-f]{40} # v[\d.]+\n\s+with:\n\s+ref: \$\{\{ github\.sha \}\}/);
    }
    expect(jobs.filter((job) => jobText(job).includes("actions/checkout")).map((job) => job.id)).toEqual([CHECKS, PACKAGE, SOURCE, READBACK]);
  });
});

describe("what the two publishing jobs run", () => {
  const privileged = [NPM, REGISTRY].map((id) => jobNamed(id));

  it("only ever use the actions they need, each pinned to a full commit", () => {
    for (const job of privileged) {
      for (const used of usesOf(job)) {
        expect(used, `${job.id}: ${used}`).toMatch(/^actions\/(setup-node|download-artifact)@[0-9a-f]{40}$/);
      }
    }
    expect(usesOf(jobNamed(REGISTRY)).map((used) => used.split("@")[0])).toEqual(["actions/download-artifact"]);
  });

  it("check nothing out, and install nothing from the repository or from the package", () => {
    for (const job of privileged) {
      const text = jobText(job);

      expect(text, job.id).not.toMatch(/actions\/checkout/);
      expect(text, job.id).not.toMatch(/\bnpm (ci|run|test|exec|pack|rebuild|start)\b/);
      expect(text, job.id).not.toMatch(/\bnpx\b/);
      expect(text, job.id).not.toMatch(/node scripts\//);
      expect(text, job.id).not.toMatch(/\bnode_modules\b/);
      expect(text, job.id).not.toMatch(/working-directory/);
    }
  });

  it("install one thing with npm, and it is npm at the pinned version", () => {
    for (const job of privileged) {
      const installs = jobText(job)
        .split("\n")
        .filter((line) => /\bnpm (install|i|add)\b/.test(line))
        .map((line) => line.trim());
      expect(installs, job.id).toEqual(job.id === NPM ? ['npm install -g "npm@${NPM_VERSION}" --ignore-scripts'] : []);
    }
  });

  it("do not cache anything, which needs a lockfile they do not have", () => {
    for (const job of privileged) expect(jobText(job), job.id).not.toMatch(/\bcache:/);
  });

  it("are the only jobs that publish: no other job calls npm publish or mcp-publisher", () => {
    for (const job of jobs) {
      const text = jobText(job);
      if (job.id !== NPM) expect(text, job.id).not.toMatch(/npm publish/);
      if (job.id !== REGISTRY) expect(text, job.id).not.toMatch(/mcp-publisher/);
    }
    expect(withoutComments(workflow.split(/\r?\n/)).match(/npm publish/g) ?? []).toHaveLength(1);
  });

  it("reach what the other jobs said through env, never by putting an expression into a script", () => {
    for (const job of jobs) {
      for (const step of job.steps) {
        if (!hasRun(step)) continue;
        expect(runScriptOf(step), `${job.id}: ${step.name}`).not.toContain("${{");
      }
    }
  });
});

describe("every action in publish.yml", () => {
  it("is pinned to a full commit sha, with the version it is in a comment", () => {
    const lines = workflow.split(/\r?\n/).filter((line) => /^\s*(?:- )?uses:/.test(line));

    expect(lines.length).toBeGreaterThanOrEqual(10);
    for (const line of lines) expect(line, line).toMatch(/uses: [\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });
});

// ---------------------------------------------------------------------------
// The jobs with no token.
// ---------------------------------------------------------------------------

describe("the checks job", () => {
  const checks = jobNamed(CHECKS);

  it("runs every check that prepublishOnly would have run, before anything is recorded or packed", () => {
    // `npm publish` of a tarball runs no lifecycle script, so what prepublishOnly holds
    // has to be here. Both sides are expanded to the commands they come to.
    const atomsOf = (command: string): string[] =>
      command
        .split("&&")
        .map((part) => part.trim())
        .filter((part) => part !== "")
        .flatMap((part) => {
          const named = /^npm run ([\w:-]+)$/.exec(part)?.[1];
          const body = named === undefined ? undefined : packageJson.scripts[named];
          return body === undefined ? [part] : atomsOf(body);
        });
    const required = atomsOf(packageJson.scripts.prepublishOnly ?? "");
    expect(required.length).toBeGreaterThanOrEqual(4);

    const recordAt = stepNames(CHECKS).indexOf(GATES_STEP);
    expect(recordAt).toBeGreaterThan(0);
    const ran = checks.steps
      .slice(0, recordAt)
      .flatMap((step) =>
        hasRun(step)
          ? runScriptOf(step)
              .split("\n")
              .flatMap((line) => atomsOf(line.trim()))
          : [],
      );
    for (const atom of required) expect(ran, atom).toContain(atom);
  });

  it("installs with the install scripts on, which is why nothing it makes is published", () => {
    expect(jobText(checks)).toMatch(/- run: npm ci\n/);
    expect(jobText(checks)).not.toContain("upload-artifact");
    expect(jobText(checks)).not.toMatch(/npm publish/);
  });

  it("records when the gates passed, after both of them and after nothing else that reads production", () => {
    const names = stepNames(CHECKS);
    const script = runScriptOf(stepNamed(CHECKS, GATES_STEP));

    expect(names.indexOf(GATES_STEP)).toBeGreaterThan(names.indexOf("Drift - the API and the bundled snapshot must still agree"));
    expect(names.indexOf(GATES_STEP)).toBeGreaterThan(names.indexOf("The production API must understand what this package sends"));
    expect(script).toContain('echo "gates_passed_at=$(date +%s)" >> "$GITHUB_OUTPUT"');
    expect(jobText(checks)).toContain("gates_passed_at: ${{ steps.gates.outputs.gates_passed_at }}");
  });

  it("packs what it tested, with scripts off, and only hands on its digest", () => {
    const script = runScriptOf(stepNamed(CHECKS, COMPARE_STEP));

    expect(stepNames(CHECKS).indexOf(COMPARE_STEP)).toBeGreaterThan(stepNames(CHECKS).indexOf("Smoke the built artefact before it is published"));
    expect(script).toContain("npm pack --ignore-scripts --json --pack-destination");
    expect(script).toContain('echo "tarball_sha256=');
    expect(jobText(checks)).toContain("tarball_sha256: ${{ steps.compare.outputs.tarball_sha256 }}");
  });
});

describe("the Node that makes the two tarballs that are compared", () => {
  const nodeOf = (id: string) => /node-version:\s*"([^"]+)"/.exec(jobText(jobNamed(id)))?.[1];

  it("is one exact version in both jobs, since another Node may pack the same files into other bytes", () => {
    expect(nodeOf(CHECKS)).toMatch(/^\d+\.\d+\.\d+$/);
    expect(nodeOf(PACKAGE)).toBe(nodeOf(CHECKS));
  });
});

describe("the package job", () => {
  const job = jobNamed(PACKAGE);
  const text = jobText(job);

  it("starts from nothing: a fresh checkout, no cache, and an install that runs no script of any dependency", () => {
    expect(text).toMatch(/- run: npm ci --ignore-scripts\n/);
    expect(text).not.toMatch(/npm ci(?! --ignore-scripts)/);
    expect(text).not.toMatch(/\bcache:/);
  });

  it("builds and packs, and runs no test, no smoke and no gate that reads production", () => {
    expect(text).toContain("npm run build");
    expect(text).toContain("npm pack --ignore-scripts --json --pack-destination release");
    expect(text).not.toMatch(/coverage|vitest|npm test|typecheck|smoke|drift|route-ready|version:check/);
  });

  it("packs with scripts off, checks the name of the file, and prints its digest as an output", () => {
    const script = runScriptOf(stepNamed(PACKAGE, PACK_STEP));

    expect(script).toContain('[ "$TARBALL" = "cogdepot-mcp-server-${VERSION}.tgz" ]');
    for (const name of ["tarball", "tarball_sha256"]) {
      expect(script, name).toContain(`echo "${name}=`);
      expect(text, name).toContain(`${name}: \${{ steps.pack.outputs.${name} }}`);
    }
  });

  it("uploads the folder, fails if it is empty, and can be run again under the same name", () => {
    expect(text).toContain("name: release-package");
    expect(text).toContain("path: release/");
    expect(text).toContain("if-no-files-found: error");
    expect(text).toContain("overwrite: true");
    expect(text).toMatch(/retention-days: 30\b/);
  });

  it("is the only job that runs npm ci with install scripts off, and checks is the only one with them on", () => {
    for (const other of jobs.filter((candidate) => candidate.id !== CHECKS && candidate.id !== PACKAGE)) {
      expect(jobText(other), other.id).not.toContain("npm ci");
    }
  });
});

describe("the source job", () => {
  const job = jobNamed(SOURCE);
  const text = jobText(job);

  it("runs no npm and nothing from the package: it reads two committed JSON files with node", () => {
    expect(text).not.toMatch(/\bnpm\b|\bnpx\b|node scripts\/|node_modules|setup-node/);
    expect(text).toContain("node -p");
  });

  it("digests the committed package.json and server.json, and hands the digests on", () => {
    const script = runScriptOf(stepNamed(SOURCE, DIGEST_STEP));

    expect(script).toContain("sha256sum package.json");
    for (const name of ["package_json_sha256", "server_json_sha256"]) {
      expect(script, name).toContain(`echo "${name}=`);
      expect(text, name).toContain(`${name}: \${{ steps.digests.outputs.${name} }}`);
    }
  });

  it("is where server.json comes from for the registry: it uploads that file and no other", () => {
    expect(text).toContain("name: server-json");
    expect(text).toContain("path: server.json");
  });
});

// ---------------------------------------------------------------------------
// npm.
// ---------------------------------------------------------------------------

describe("the npm that publishes", () => {
  const step = stepNamed(NPM, NPM_STEP);
  const pinned = envOf(step).NPM_VERSION ?? "";

  it("is an exact version, never a moving tag, and the word for the moving tag is nowhere in the file", () => {
    expect(workflow).not.toContain("npm@latest");
    expect(pinned).toMatch(/^\d+\.\d+\.\d+$/);
    expect(nonComment(step)).toContain('npm install -g "npm@${NPM_VERSION}"');
  });

  it("is new enough for trusted publishing, which needs 11.5.1", () => {
    const [major = 0, minor = 0, patch = 0] = pinned.split(".").map(Number);

    expect(major > 11 || (major === 11 && (minor > 5 || (minor === 5 && patch >= 1)))).toBe(true);
  });

  it("is checked after it is installed, so a different npm fails the job before the publish", () => {
    const script = runScriptOf(step);

    expect(script).toContain('[ "$VERSION" = "$NPM_VERSION" ]');
    expect(script.indexOf("npm install -g")).toBeLessThan(script.indexOf('[ "$VERSION" = "$NPM_VERSION" ]'));
  });

  it("is installed before the step that publishes, and after the tarball is checked", () => {
    const names = stepNames(NPM);

    expect(names.indexOf(NPM_STEP)).toBeGreaterThan(-1);
    expect(names.indexOf(NPM_STEP)).toBeLessThan(names.indexOf(PUBLISH_STEP));
    expect(names.indexOf(TARBALL_STEP)).toBeLessThan(names.indexOf(NPM_STEP));
  });
});

describe("the publish step", () => {
  const step = stepNamed(NPM, PUBLISH_STEP);
  const script = runScriptOf(step);

  it("publishes the checked tarball by its path, with provenance asked for and no scripts", () => {
    expect(script).toContain(
      'npm publish "./release/cogdepot-mcp-server-${VERSION}.tgz" --access public --provenance --ignore-scripts',
    );
    expect(script).not.toMatch(/npm publish\s+(\.|--)/);
  });

  it("skips the publish, and only the publish, when npm already serves the version", () => {
    expect(script).toContain('if npm view "@cogdepot/mcp-server@$VERSION" version >/dev/null 2>&1; then');
    expect(script.indexOf("npm view")).toBeLessThan(script.indexOf("npm publish"));
    expect(script.match(/exit 0/g)).toHaveLength(1);
  });

  it("refuses gates that are old, and asks that only after the skip, so a re-run for the registry still works", () => {
    expect(envOf(step)).toEqual({
      GATES_PASSED_AT: "${{ needs.checks.outputs.gates_passed_at }}",
      MAX_GATE_AGE_SECONDS: "3600",
    });
    expect(script.indexOf("exit 0")).toBeLessThan(script.indexOf("date +%s"));
    expect(script.indexOf("date +%s")).toBeLessThan(script.indexOf("npm publish"));
    expect(script).toContain("Start the publish workflow by hand from the tag");
  });

  it("does not describe a token: trusted publishing is the only credential", () => {
    expect(nonComment(step)).not.toMatch(/NODE_AUTH_TOKEN|NPM_TOKEN|secrets\./);
  });
});

// ---------------------------------------------------------------------------
// What the publishing jobs are handed.
// ---------------------------------------------------------------------------

describe("the publishing jobs' checks of what they were handed", () => {
  it("npm: the tarball is held to the package job's digest, the checks job's digest and the committed manifest", () => {
    const step = stepNamed(NPM, TARBALL_STEP);
    const script = runScriptOf(step);

    expect(envOf(step)).toEqual({
      TARBALL: "${{ needs.package.outputs.tarball }}",
      TARBALL_SHA256: "${{ needs.package.outputs.tarball_sha256 }}",
      TESTED_TARBALL_SHA256: "${{ needs.checks.outputs.tarball_sha256 }}",
      PACKAGE_JSON_SHA256: "${{ needs.source.outputs.package_json_sha256 }}",
    });
    expect(script).toContain('[ "$TARBALL" = "cogdepot-mcp-server-${VERSION}.tgz" ]');
    expect(script).toContain("sha256sum --check --strict -");
    expect(script).toContain('[ "$TARBALL_SHA256" = "$TESTED_TARBALL_SHA256" ]');
    expect(script).toContain("node - <<'NODE'");
    expect(script).toContain('createHash("sha256").update(manifest)');
  });

  it("npm: the tarball is read by the node program in the step, whose headers must equal the ones it rebuilds", () => {
    const script = runScriptOf(stepNamed(NPM, TARBALL_STEP));

    expect(script).not.toMatch(/\btar -x|\btar x|\btar -t|\btar t/);
    for (const part of ["header(name, size).equals(head)", "TOP_LEVEL.includes(rest) || DIST.test(rest)", "two entries have the same name", "two empty blocks", "bytesWritten", "crc32(archive)", "committed one"]) {
      expect(script, part).toContain(part);
    }
  });

  it("registry: server.json is held to the source job's digest and to the tag", () => {
    const step = stepNamed(REGISTRY, SERVER_JSON_STEP);
    const script = runScriptOf(step);

    expect(envOf(step)).toEqual({ SERVER_JSON_SHA256: "${{ needs.source.outputs.server_json_sha256 }}" });
    expect(script).toContain("sha256sum --check --strict -");
    expect(script).toContain('[ "$SRV_VERSION" = "$VERSION" ]');
    expect(script).toContain('[ "$PKG_INNER" = "$VERSION" ]');
  });

  it("both: download the artifact their input job uploaded, by name, before they check it", () => {
    for (const [id, name] of [
      [NPM, "release-package"],
      [REGISTRY, "server-json"],
    ] as const) {
      const job = jobNamed(id);
      const names = job.steps.map((step) => step.name ?? step.lines[0] ?? "");
      const download = names.findIndex((candidate) => candidate.includes("actions/download-artifact"));
      const checks = names.findIndex((candidate) => candidate === TARBALL_STEP || candidate === SERVER_JSON_STEP);

      expect(download, id).toBeGreaterThan(-1);
      expect(download, id).toBeLessThan(checks);
      expect(jobText(job), id).toContain(`name: ${name}`);
    }
  });
});

describe("the MCP Registry publisher", () => {
  const step = stepNamed(REGISTRY, INSTALL_STEP);
  const env = envOf(step);

  it("is a pinned release of one asset, and the asset has a sha256 that is checked before it is unpacked", () => {
    const script = runScriptOf(step);

    expect(env.MCP_PUBLISHER_VERSION).toMatch(/^v\d+\.\d+\.\d+$/);
    expect(env.MCP_PUBLISHER_ASSET).toBe("mcp-publisher_linux_amd64.tar.gz");
    expect(env.MCP_PUBLISHER_SHA256).toMatch(/^[0-9a-f]{64}$/);
    expect(script).toContain("sha256sum --check --strict -");
    expect(script.indexOf("sha256sum --check")).toBeGreaterThan(script.indexOf("curl"));
    expect(script.indexOf("sha256sum --check")).toBeLessThan(script.indexOf("tar xzf"));
  });

  it("refuses any machine but the one the digest is of, rather than fetching another asset", () => {
    expect(runScriptOf(step)).toContain('[ "$(uname -s)-$(uname -m)" = "Linux-x86_64" ]');
  });

  it("is installed before it is used, and the login and the publish stay retried", () => {
    const names = stepNames(REGISTRY);

    expect(names).toContain(INSTALL_STEP);
    expect(names.indexOf(INSTALL_STEP)).toBeLessThan(names.indexOf("Authenticate to the MCP Registry"));
    expect(names.indexOf("Authenticate to the MCP Registry")).toBeLessThan(names.indexOf("Publish to the MCP Registry"));
    expect(runScriptOf(stepNamed(REGISTRY, "Authenticate to the MCP Registry"))).toContain("./mcp-publisher login github-oidc");
    expect(runScriptOf(stepNamed(REGISTRY, "Publish to the MCP Registry"))).toContain("./mcp-publisher publish");
  });
});

// ---------------------------------------------------------------------------
// The read-back.
// ---------------------------------------------------------------------------

describe("the read-back step in publish.yml", () => {
  it("is the one step that runs the published package, in a job of its own between the npm publish and the registry", () => {
    const readback = jobNamed(READBACK);

    expect(readback.steps.map((step) => step.name)).toEqual([undefined, undefined, VERIFY_STEP]);
    expect(needsOf(readback)).toEqual([NPM]);
    expect(needsOf(jobNamed(REGISTRY))).toContain(READBACK);
    expect(jobNamed(NPM).steps.at(-1)?.name).toBe(PUBLISH_STEP);
  });

  it("is what the registry job waits for, so what it lets through is what the registry publishes", () => {
    expect(needsOf(jobNamed(REGISTRY))).toContain(READBACK);
    expect(stepNames(REGISTRY)).toContain("Publish to the MCP Registry");
  });

  it("asks for a 15 minute wait on the tag's version, and keeps the -- that hands the option to the script", () => {
    const script = runScriptOf(stepNamed(READBACK, VERIFY_STEP));

    expect(script).toContain('npm run verify:published -- "${GITHUB_REF#refs/tags/v}" --wait-minutes=15');
    // Without the `--`, npm takes the option for its own setting and the script never sees it.
    expect(packageJson.scripts["verify:published"]).toBe("node scripts/verify-published.mjs");
  });

  it("warns and continues on exit 2 only, and passes every other code on", () => {
    const script = runScriptOf(stepNamed(READBACK, VERIFY_STEP));

    expect(script).toMatch(/if \[ "\$code" -eq 2 \]; then/);
    expect(script).toContain("::warning::");
    expect(script).toMatch(/\nexit "\$code"\n$/);
    // The only `exit 0` is the one inside the code-2 branch.
    expect(script.match(/exit 0/g)).toHaveLength(1);
    expect(script).not.toMatch(/-eq (?!2\b)\d/);
  });

  it("names in its warning the same wait it asks npm for", () => {
    const script = runScriptOf(stepNamed(READBACK, VERIFY_STEP));
    const minutes = /--wait-minutes=(\d+)/.exec(script)?.[1];
    const warning = script.split("\n").find((line) => line.includes("::warning::"));

    expect(minutes).toBeDefined();
    expect(warning).toContain(`within ${minutes ?? "?"} minutes`);
  });

  it("is a plain step: it is never skipped and never allowed to fail quietly", () => {
    const step = nonComment(stepNamed(READBACK, VERIFY_STEP));

    expect(step).not.toMatch(/continue-on-error/);
    expect(step).not.toMatch(/^ {8}if:/m);
    expect(step).not.toMatch(/\|\| true/);
    expect(jobText(jobNamed(READBACK))).not.toMatch(/continue-on-error|^ {4}if:/m);
  });

  it("does not describe the old fallback or a single-shot check any more", () => {
    const step = stepNamed(READBACK, VERIFY_STEP).lines.join("\n");

    expect(step).not.toContain("@latest");
    expect(step).toContain("--wait-minutes=15");
  });
});

// ---------------------------------------------------------------------------
// The scripts, run.
// ---------------------------------------------------------------------------

const sandbox = mkdtempSync(join(tmpdir(), "publish-workflow-"));
afterAll(() => rmSync(sandbox, { recursive: true, force: true }));

const binDirectory = join(sandbox, "bin");
mkdirSync(binDirectory);
const stub = join(binDirectory, "npm");
// A stand-in for npm: it records its arguments and exits with the code it is told to.
writeFileSync(stub, `#!/bin/sh\nprintf '%s\\n' "$*" >> "$STUB_LOG"\nexit "\${STUB_EXIT:-0}"\n`);
chmodSync(stub, 0o755);

// A stand-in that tells `npm view` from `npm publish`, for the publish step.
const viewBinDirectory = join(sandbox, "view-bin");
mkdirSync(viewBinDirectory);
const viewStub = join(viewBinDirectory, "npm");
writeFileSync(
  viewStub,
  `#!/bin/sh\nprintf '%s\\n' "$*" >> "$STUB_LOG"\nif [ "$1" = "view" ]; then exit "\${STUB_VIEW_EXIT:-1}"; fi\nexit "\${STUB_EXIT:-0}"\n`,
);
chmodSync(viewStub, 0o755);

let runs = 0;

interface Ran {
  status: number | null;
  stdout: string;
  stderr: string;
  npmArguments: string[];
}

/** The environment with `directory` in front of PATH; Windows names the variable Path or PATH, so set whichever is there. */
function environmentWith(directory: string, extra: Record<string, string>): Record<string, string | undefined> {
  const env: Record<string, string | undefined> = { ...process.env };
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH") ?? "PATH";
  env[pathKey] = `${directory}${delimiter}${env[pathKey] ?? ""}`;
  return { ...env, ...extra };
}

const slashed = (path: string) => path.replace(/\\/g, "/");

/** Runs `script` the way a GitHub step does on Linux with no `shell:` set, which is `bash -e {0}`, in `cwd`. */
function runStepIn(
  cwd: string,
  script: string,
  options: { stubDirectory?: string; env?: Record<string, string> } = {},
): Ran {
  runs += 1;
  const logFile = join(sandbox, `npm-calls-${runs}.log`);
  writeFileSync(join(cwd, "step.sh"), script);

  const env = environmentWith(options.stubDirectory ?? binDirectory, {
    STUB_LOG: slashed(logFile),
    ...(options.env ?? {}),
  });
  const result = spawnSync("bash", ["-e", "step.sh"], { cwd, env, encoding: "utf8", timeout: 60_000 });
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

/** The read-back's way of running a script: in the sandbox, with the stub npm that exits as told. */
function runInBash(script: string, npmExit: number, githubRef: string): Ran {
  return runStepIn(sandbox, script, { env: { STUB_EXIT: String(npmExit), GITHUB_REF: githubRef } });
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

/** Whether the tools the publishing jobs' scripts use are there: sha256sum and node, under the bash that is usable. */
function toolsAreUsable(): boolean {
  if (!bashUsable) return false;
  const ran = runInBash("command -v sha256sum node >/dev/null && echo tools-here\n", 0, "refs/tags/v0.0.0");
  return ran.status === 0 && ran.stdout.includes("tools-here");
}

const toolsUsable = toolsAreUsable();

describe("running the read-back step's own script", () => {
  it("has a usable bash wherever CI runs it, so the executed half is never skipped there", () => {
    if (process.platform === "linux") {
      expect(bashUsable).toBe(true);
      expect(toolsUsable).toBe(true);
    }
  });

  describe.skipIf(!bashUsable)("with a stub npm", () => {
    const script = runScriptOf(stepNamed(READBACK, VERIFY_STEP));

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

// ---------------------------------------------------------------------------
// Tarballs, written by hand and by npm.
// ---------------------------------------------------------------------------

/**
 * One entry of a tar archive as npm writes it, byte for byte (a test below proves it
 * against a real `npm pack`). The fields a test needs to bend are options: `edit` bends
 * the header before its checksum is made, `afterSum` after, `padWith` fills the body's
 * padding with a byte that is not zero.
 */
interface TarEntry {
  name: string;
  body?: Buffer | string;
  type?: string;
  linkname?: string;
  prefix?: string;
  mode?: string;
  edit?: (header: Buffer) => void;
  afterSum?: (header: Buffer) => void;
  padWith?: number;
}

function tarEntry(entry: TarEntry): Buffer {
  const body = Buffer.from(entry.body ?? "");
  const header = Buffer.alloc(512);
  header.write(entry.name, 0, "latin1");
  header.write(entry.mode ?? "000644 \0", 100, "latin1");
  header.write(`${body.length.toString(8).padStart(10, "0")} \0`, 124, "latin1");
  header.write("3560116604 \0", 136, "latin1");
  header.write(entry.type ?? "0", 156, "latin1");
  if (entry.linkname !== undefined) header.write(entry.linkname, 157, "latin1");
  header.write("ustar\u000000", 257, "latin1");
  header.write("000000 \0", 329, "latin1");
  header.write("000000 \0", 337, "latin1");
  if (entry.prefix !== undefined) header.write(entry.prefix, 345, "latin1");
  entry.edit?.(header);
  header.fill(0x20, 148, 156);
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")} \0`, 148, "latin1");
  entry.afterSum?.(header);
  const padded = Buffer.alloc(Math.ceil(body.length / 512) * 512);
  if (entry.padWith !== undefined) padded.fill(entry.padWith);
  body.copy(padded);
  return Buffer.concat([header, padded]);
}

/** The two empty blocks that end an archive. */
const TRAILER = Buffer.alloc(1024);

/** The tar archive of the entries, with the trailer npm writes unless a test gives another. */
const tarBytes = (entries: Buffer[], trailer: Buffer = TRAILER): Buffer => Buffer.concat([...entries, trailer]);

/** A gzip file of a tar archive, in the form npm writes. */
const tarball = (entries: Buffer[], trailer?: Buffer): Buffer => gzipSync(tarBytes(entries, trailer), { level: 9 });

const sha256Of = (data: Buffer | string) => createHash("sha256").update(data).digest("hex");

const VERSION = "0.12.0";
const FILE = `cogdepot-mcp-server-${VERSION}.tgz`;
const TAG = `refs/tags/v${VERSION}`;

/** The committed manifest the honest tarballs carry, with CRLF line endings, which npm must keep. */
const MANIFEST = `${JSON.stringify({ name: "@cogdepot/mcp-server", version: VERSION, files: ["dist"] }, null, 2).replace(/\n/g, "\r\n")}\r\n`;

/** The entries of an honest tarball. */
const honest = (manifest: string = MANIFEST): Buffer[] => [
  tarEntry({ name: "package/package.json", body: manifest }),
  tarEntry({ name: "package/dist/index.js", body: "export {};\n" }),
  tarEntry({ name: "package/README.md", body: "# readme\n" }),
];

/** A manifest that is not the committed one, as a hostile build would write it. */
const evilManifest = JSON.stringify({
  name: "@cogdepot/mcp-server",
  version: VERSION,
  publishConfig: { "https-proxy": "http://127.0.0.1:1", "strict-ssl": false },
});

/** The entries of a real tar archive, in the order npm wrote them: for npm's own output, which is plain. */
function entriesOf(archive: Buffer): Array<{ name: string; body: Buffer; header: Buffer }> {
  const entries: Array<{ name: string; body: Buffer; header: Buffer }> = [];
  let at = 0;
  while (at + 1024 < archive.length) {
    const header = archive.subarray(at, at + 512);
    const stop = header.indexOf(0);
    const name = header.toString("latin1", 0, stop < 0 ? 100 : Math.min(stop, 100));
    const size = parseInt(header.toString("latin1", 124, 134), 8);
    entries.push({ name, header, body: archive.subarray(at + 512, at + 512 + size) });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return entries;
}

const npmCommand = process.platform === "win32" ? "npm.cmd" : "npm";
const runNpm = (args: string[], cwd: string) =>
  spawnSync(npmCommand, args, { cwd, encoding: "utf8", timeout: 120_000, shell: process.platform === "win32" });
/** Whether `npm` can be run from the tests: a few need the real `npm pack`. */
const npmUsable = runNpm(["--version"], repositoryRoot).status === 0;

/** Where npm's own pacote lives, if it is beside this node: it is what reads the manifest npm publishes. */
const npmModules = [
  join(dirname(process.execPath), "node_modules", "npm", "node_modules"),
  join(dirname(dirname(process.execPath)), "lib", "node_modules", "npm", "node_modules"),
].find((folder) => existsSync(join(folder, "pacote", "package.json")));

/** Packs a folder with the real npm and returns the tarball's bytes. */
function realPack(folder: string): Buffer {
  const out = mkdtempSync(join(sandbox, "pack-out-"));
  const packed = runNpm(["pack", "--ignore-scripts", "--json", "--pack-destination", out], folder);
  expect(packed.status, packed.stderr).toBe(0);
  const made = JSON.parse(packed.stdout) as Array<{ filename: string }>;
  return readFileSync(join(out, made[0]?.filename ?? "none"));
}

describe.skipIf(!toolsUsable)("running the publishing jobs' own scripts", () => {
  /** A folder as the downloaded artifact leaves it: release/ holding the files given. */
  function world(files: Record<string, Buffer | string>) {
    const folder = mkdtempSync(join(sandbox, "artifact-"));
    mkdirSync(join(folder, "release"));
    for (const [name, content] of Object.entries(files)) writeFileSync(join(folder, "release", name), content);
    return folder;
  }

  describe("the npm job's check of the tarball", () => {
    const script = runScriptOf(stepNamed(NPM, TARBALL_STEP));

    /** Runs the check on a tarball, with the digests an honest run would be handed unless a test says otherwise. */
    function check(
      archive: Buffer,
      options: { committed?: string; sha256?: string; tested?: string; tarball?: string; ref?: string } = {},
    ) {
      const folder = world({ [options.tarball ?? FILE]: archive });
      const digest = options.sha256 ?? sha256Of(archive);
      return runStepIn(folder, script, {
        env: {
          GITHUB_REF: options.ref ?? TAG,
          TARBALL: options.tarball ?? FILE,
          TARBALL_SHA256: digest,
          TESTED_TARBALL_SHA256: options.tested ?? digest,
          PACKAGE_JSON_SHA256: options.committed ?? sha256Of(MANIFEST),
        },
      });
    }
    /**
     * Runs the reader, the node program inside the step, on a tarball in this process: the text
     * is taken out of the workflow as it stands, so it is the same code, with process.exit made
     * to throw. A few cases below go through the shell as well; the many do not, since a shell
     * and a node for each would make this file slow.
     */
    const readerText = (() => {
      const from = script.indexOf("<<'NODE'\n") + "<<'NODE'\n".length;
      return script.slice(from, script.lastIndexOf("\nNODE"));
    })();
    const requireHere = createRequire(import.meta.url);
    function read(archive: Buffer, options: { committed?: string } = {}): Ran {
      const folder = mkdtempSync(join(sandbox, "reader-"));
      writeFileSync(join(folder, "t.tgz"), archive);
      const out: string[] = [];
      const err: string[] = [];
      class Exit extends Error {
        constructor(readonly code: number) {
          super("exit");
        }
      }
      const fakeProcess = {
        env: { TARBALL_PATH: join(folder, "t.tgz"), PACKAGE_JSON_SHA256: options.committed ?? sha256Of(MANIFEST) },
        exit: (code: number) => {
          throw new Exit(code);
        },
      };
      const fakeConsole = { log: (...parts: unknown[]) => out.push(parts.join(" ")), error: (...parts: unknown[]) => err.push(parts.join(" ")) };
      let status: number | null = 0;
      try {
        new Function("require", "process", "console", readerText)(requireHere, fakeProcess, fakeConsole);
      } catch (error) {
        if (!(error instanceof Exit)) throw error;
        status = error.code;
      }
      return { status, stdout: out.join("\n"), stderr: err.join("\n"), npmArguments: [] };
    }
    const refused = (ran: Ran, why: string) => {
      expect(ran.status, ran.stdout + ran.stderr).not.toBe(0);
      expect(ran.stdout + ran.stderr).toContain(why);
    };
    const accepted = (ran: Ran) => expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    let repositoryPack: Buffer | undefined;
    const packOfRepository = () => (repositoryPack ??= realPack(repositoryRoot));

    it("lets an honest tarball through, with its manifest the committed one byte for byte, line endings included", () => {
      const ran = check(tarball(honest()));

      accepted(ran);
      expect(ran.stdout).toContain("ok: 3 files, every header the one npm writes");
    });

    describe("through the shell, as the step runs it", () => {
      it("refuses a manifest with a publishConfig, a smuggled second manifest and a byte after the gzip member, and says so on the log", () => {
        const smuggled = tarBytes([tarEntry({ name: "package/package.json", body: evilManifest })], Buffer.alloc(0));
        const archives = [
          tarball(honest(evilManifest)),
          tarball([...honest(), tarEntry({ name: "package/PRIVACY.md", linkname: "x", body: smuggled })]),
          Buffer.concat([tarball(honest()), Buffer.from([0])]),
        ];

        for (const archive of archives) {
          const ran = check(archive);

          expect(ran.status, ran.stdout + ran.stderr).not.toBe(0);
          expect(ran.stdout + ran.stderr).toContain("::error::the tarball is refused");
        }
      });
    });

    describe("against what the real npm writes", () => {
      it.skipIf(!npmUsable)(
        "lets the tarball a real `npm pack` makes of a package through, so npm copies package.json as it is",
        () => {
          const source = mkdtempSync(join(sandbox, "npm-pack-"));
          mkdirSync(join(source, "dist"));
          writeFileSync(join(source, "package.json"), MANIFEST);
          writeFileSync(join(source, "dist", "index.js"), "export {};\n");
          writeFileSync(join(source, "README.md"), "# readme\n");

          accepted(check(realPack(source)));
        },
        120_000,
      );

      it.skipIf(!npmUsable)(
        "lets through the tarball a real `npm pack` makes of this repository, whatever is built in it, and it is far below the size cap",
        () => {
          const real = packOfRepository();
          const committed = sha256Of(readFileSync(join(repositoryRoot, "package.json")));

          accepted(check(real, { committed }));
          expect(real.length).toBeLessThan(1024 * 1024);
        },
        120_000,
      );

      it.skipIf(!npmUsable)(
        "is written as the reader rebuilds it: this writer reproduces the real archive byte for byte",
        () => {
          const real = gunzipSync(packOfRepository());
          const entries = entriesOf(real);

          const rebuilt = tarBytes(entries.map((entry) => tarEntry({ name: entry.name, body: entry.body })));

          expect(entries.length).toBeGreaterThanOrEqual(6);
          expect(rebuilt.equals(real)).toBe(true);
        },
        120_000,
      );

      it.skipIf(!npmUsable)(
        "writes the constants the reader holds every header to, and nothing else in a header",
        () => {
          const first = entriesOf(gunzipSync(packOfRepository()))[0]?.header ?? Buffer.alloc(512);
          const field = (from: number, to: number) => first.toString("latin1", from, to);

          expect(field(100, 108)).toBe("000644 \0");
          expect(field(108, 124)).toBe("\0".repeat(16));
          expect(field(136, 148)).toBe("3560116604 \0");
          expect(new Date(parseInt("3560116604", 8) * 1000).toISOString()).toBe("1985-10-26T08:15:00.000Z");
          expect(field(156, 157)).toBe("0");
          expect(field(157, 257)).toBe("\0".repeat(100));
          expect(field(257, 265)).toBe("ustar\u000000");
          expect(field(265, 329)).toBe("\0".repeat(64));
          expect(field(329, 345)).toBe("000000 \0" + "000000 \0");
          expect(field(345, 512)).toBe("\0".repeat(167));
        },
        120_000,
      );

      it.skipIf(!npmUsable)(
        "ends the archive with exactly two empty blocks and starts the gzip file with a header that has no optional field",
        () => {
          const file = packOfRepository();
          const archive = gunzipSync(file);
          const used = entriesOf(archive).reduce((total, entry) => total + 512 + Math.ceil(entry.body.length / 512) * 512, 0);

          expect(archive.length - used).toBe(1024);
          expect(archive.subarray(used).every((byte) => byte === 0)).toBe(true);
          expect([...file.subarray(0, 4)]).toEqual([0x1f, 0x8b, 8, 0]);
        },
        120_000,
      );
    });

    describe("what this package ships, derived from the package and not copied", () => {
      const read = (() => {
        const topLevel = JSON.parse(/const TOP_LEVEL = (\[[^\]]*\]);/.exec(script)?.[1] ?? "[]") as string[];
        const distSource = /const DIST = \/(.*)\/;/.exec(script)?.[1] ?? "$^";
        return { topLevel, dist: new RegExp(distSource), distSource };
      })();
      const shipped = JSON.parse(readFileSync(join(repositoryRoot, "package.json"), "utf8")) as { files: string[]; bin: Record<string, string> };

      it("lists exactly the top-level files package.json ships and what npm always adds, and dist/ for the rest", () => {
        expect(shipped.files).toContain("dist");
        const expected = new Set(["package.json", "README.md", "LICENSE", ...shipped.files.filter((entry) => entry !== "dist")]);

        expect(new Set(read.topLevel)).toEqual(expected);
        expect(read.topLevel).toHaveLength(expected.size);
      });

      it.skipIf(!npmUsable)(
        "accepts every name a real `npm pack --dry-run` of this repository lists, with the mode the reader holds them to",
        () => {
          const listed = runNpm(["pack", "--dry-run", "--json", "--ignore-scripts"], repositoryRoot);
          expect(listed.status, listed.stderr).toBe(0);
          const files = (JSON.parse(listed.stdout) as Array<{ files: Array<{ path: string; mode: number }> }>)[0]?.files ?? [];

          expect(files.length).toBeGreaterThanOrEqual(6);
          for (const file of files) {
            expect(read.topLevel.includes(file.path) || read.dist.test(file.path), file.path).toBe(true);
            expect(file.mode, file.path).toBe(0o644);
          }
        },
        120_000,
      );

      it("makes in dist/ the extensions tsconfig.json asks for, and the reader accepts exactly those", () => {
        const options = (JSON.parse(readFileSync(join(repositoryRoot, "tsconfig.json"), "utf8")) as { compilerOptions: Record<string, unknown> })
          .compilerOptions;
        const hasJson = (folder: string): boolean =>
          readdirSync(folder, { withFileTypes: true }).some((item) => (item.isDirectory() ? hasJson(join(folder, item.name)) : item.name.endsWith(".json")));
        const extensions = ["js"];
        if (options.sourceMap === true) extensions.push("js.map");
        if (options.declaration === true) extensions.push("d.ts");
        if (options.declarationMap === true) extensions.push("d.ts.map");
        if (options.resolveJsonModule === true && hasJson(join(repositoryRoot, "src"))) extensions.push("json");
        const accepts = /\\\.\(\?:([^)]*)\)\$$/.exec(read.distSource)?.[1]?.split("|").map((extension) => extension.replace(/\\\./g, "."));

        expect([...(accepts ?? [])].sort()).toEqual([...extensions].sort());
      });

      it("takes the name of every module of the source: each is plain enough for dist/ to carry what it builds", () => {
        const source = join(repositoryRoot, "src");
        const modules = (folder: string): string[] =>
          readdirSync(folder, { withFileTypes: true }).flatMap((item) =>
            item.isDirectory() ? modules(join(folder, item.name)) : item.name.endsWith(".test.ts") ? [] : [join(folder, item.name)],
          );
        const built = modules(source).map((path) => `dist/${path.slice(source.length + 1).replace(/\\/g, "/").replace(/\.ts$/, ".js")}`);

        expect(built.length).toBeGreaterThan(10);
        for (const name of built) expect(read.dist.test(name), name).toBe(true);
      });

      it("has the bin file inside dist/, as a plain file with no mode of its own", () => {
        expect(Object.values(shipped.bin).every((target) => read.dist.test(target))).toBe(true);
      });
    });

    describe("refuses what npm would act on", () => {
      it("a manifest with a publishConfig, which npm copies into its options and uses for the exchange of the OIDC token", () => {
        refused(read(tarball(honest(evilManifest))), "its package.json is not the committed one");
      });

      it("a manifest with a dependency or a postinstall added, however small the change", () => {
        for (const extra of [{ dependencies: { "left-pad": "1.3.0" } }, { scripts: { postinstall: "node x.js" } }]) {
          const manifest = `${JSON.stringify({ name: "@cogdepot/mcp-server", version: VERSION, files: ["dist"], ...extra }, null, 2).replace(/\n/g, "\r\n")}\r\n`;

          refused(read(tarball(honest(manifest))), "its package.json is not the committed one");
        }
      });

      it("a manifest whose line endings were changed, since the digest is of the bytes", () => {
        refused(read(tarball(honest(MANIFEST.replace(/\r\n/g, "\n")))), "its package.json is not the committed one");
      });

      it("a tarball with no manifest at all", () => {
        refused(read(tarball([tarEntry({ name: "package/dist/index.js", body: "x" })])), "it holds no package.json");
      });

      it("a second manifest after the real one, in the same folder", () => {
        refused(read(tarball([...honest(), tarEntry({ name: "package/package.json", body: evilManifest })])), "two entries have the same name");
      });

      it.each([
        ["a manifest under another top folder, which npm's strip of the first folder would let replace the real one", "x/package.json"],
        ["the manifest of a folder spelled in capitals", "Package/package.json"],
        ["a manifest spelled in capitals", "package/Package.json"],
        ["a manifest with a dot in the path", "package/./package.json"],
        ["a manifest with a doubled slash", "package//package.json"],
        ["a manifest that climbs", "package/dist/../package.json"],
        ["a name node-tar rewrites onto package.json: a drive letter, C:package.json", "package/C:package.json"],
        ["a name node-tar rewrites onto package.json: the same in lower case", "package/c:package.json"],
        ["a name node-tar rewrites onto package.json: a backslash", "package/\\package.json"],
        ["a name node-tar rewrites onto package.json: a drive and a root", "package/C:\\package.json"],
      ])("%s", (_name, name) => {
        refused(read(tarball([...honest(), tarEntry({ name, body: evilManifest })])), "not a file this package ships");
      });

      it.each([
        ["package/binding.gyp", "npm adds an install script for it, without touching package.json"],
        ["package/npm-shrinkwrap.json", "npm takes the dependency versions from it, without touching package.json"],
        ["package/.npmrc", "a config file"],
        ["package/.npmignore", "a file that changes what npm packs"],
        ["package/bin/evil.js", "a file outside dist/"],
        ["package/scripts/postinstall.js", "a script"],
        ["package/dist/evil.node", "a native module, whose extension the build does not make"],
        ["package/dist/evil.sh", "a script in dist/"],
        ["package/dist/.hidden.js", "a hidden file in dist/"],
        ["package/dist/a b.js", "a name with a space"],
        ["package/dist/", "a folder"],
        ["package/dist/a.js.map.js", "a doubled extension"],
        ["package/node_modules/x/index.js", "a bundled dependency"],
      ])("a file npm acts on or that is not shipped: %s (%s)", (name) => {
        refused(read(tarball([...honest(), tarEntry({ name, body: "{}" })])), "not a file this package ships");
      });

      it.each([
        ["package/../evil.js"],
        ["package/a/../../evil.js"],
        ["/package/package.json"],
        ["package"],
        ["evil.js"],
        ["package-two/package.json"],
        ["package/dist/caf\u00e9.js"],
        ["package/dist/a\nb.js"],
      ])("a name outside the list: %j", (name) => {
        refused(read(tarball([...honest(), tarEntry({ name, body: "x" })])), "not a file this package ships");
      });
    });

    describe("refuses what the header gets wrong, so that npm's reader and this one cannot take it differently", () => {
      const smuggled = tarBytes([tarEntry({ name: "package/package.json", body: evilManifest })], Buffer.alloc(0));
      const bend = (at: number) => (header: Buffer) => {
        header[at] = 0x81;
      };

      it.each<[string, Partial<TarEntry>]>([
        ["a link name on a regular file, which node-tar rejects with only a warning and then reads the body as headers", { linkname: "x", body: smuggled }],
        ["the byte 0x81 first in the mode", { body: smuggled, edit: bend(100) }],
        ["the byte 0x81 first in the owner id", { body: smuggled, edit: bend(108) }],
        ["the byte 0x81 first in the group id", { body: smuggled, edit: bend(116) }],
        ["the byte 0x81 first in the modification time", { body: smuggled, edit: bend(136) }],
        ["the byte 0x81 first in the device major", { body: smuggled, edit: bend(329) }],
        ["the byte 0x81 first in the device minor", { body: smuggled, edit: bend(337) }],
        [
          "a checksum of eight octal digits with no terminator",
          { body: smuggled, afterSum: (h) => h.write(h.toString("latin1", 148, 154).padStart(8, "0"), 148, "latin1") && undefined },
        ],
        ["a checksum that is wrong", { body: smuggled, afterSum: (h) => h.write("000000 \0", 148, "latin1") && undefined }],
        ["a mode other than 644, which npm writes only for what is executable on disk", { mode: "000755 \0", body: "x" }],
        ["a mode written as seven digits and a NUL, as another tar writes it", { mode: "0000644\0", body: "x" }],
        ["a size written another way", { body: "x", afterSum: (h) => h.write("00000000001\0", 124, "latin1") && undefined }],
        ["an owner", { body: "x", edit: (h) => h.write("0000001\0", 108, "latin1") && undefined }],
        ["an owner's name", { body: "x", edit: (h) => h.write("root", 265, "latin1") && undefined }],
        ["a time that is not the one npm gives every file", { body: "x", edit: (h) => h.write("3560116605 \0", 136, "latin1") && undefined }],
        ["a prefix, which splits a name another reader joins", { body: "x", prefix: "package" }],
        ["text after the name's end", { body: "x", edit: (h) => h.write("junk", 60, "latin1") && undefined }],
        ["the GNU form of the format", { body: "x", edit: (h) => h.write("ustar  \0", 257, "latin1") && undefined }],
        ["no magic at all", { body: "x", edit: (h) => h.fill(0, 257, 265) && undefined }],
        ["a type of a link", { body: "x", type: "2", linkname: "../../../etc/passwd" }],
        ["a type of a hard link", { body: "x", type: "1", linkname: "package/package.json" }],
        ["a type of a folder", { type: "5" }],
        ["a type of a pax extended header, which can rename the entry after it", { type: "x", body: "30 path=package/package.json\n" }],
        ["a type of a global pax header", { type: "g", body: "20 comment=hello\n" }],
        ["a type of a GNU long name", { type: "L", body: "package/package.json\0" }],
        ["a type of a device", { type: "3" }],
        ["a type that is a NUL, as an old tar writes a file", { body: "x", edit: (h) => (h[156] = 0) && undefined }],
      ])("%s", (_name, options) => {
        const entry = tarEntry({ name: "package/PRIVACY.md", ...options });

        refused(read(tarball([...honest(), entry])), "is not the one npm writes for it");
      });

      it("a body padded with anything but zeros", () => {
        refused(read(tarball([tarEntry({ name: "package/package.json", body: MANIFEST, padWith: 0x41 }), ...honest().slice(1)])), "padded with more than zeros");
      });

      it("a name of more than a hundred bytes, which a prefix or an extended header would have to carry", () => {
        refused(read(tarball([...honest(), tarEntry({ name: `package/dist/${"a".repeat(100)}.js`, body: "x" })])), "not a file this package ships");
      });

      it("a body that runs past the end of the archive", () => {
        const entry = tarEntry({ name: "package/dist/big.js", body: "x".repeat(2000) });

        refused(read(gzipSync(Buffer.concat([...honest(), entry.subarray(0, 600)]), { level: 9 })), "cut short");
      });
    });

    describe("refuses an archive that does not end as npm's does", () => {
      it.each<[string, Buffer]>([
        ["one empty block", Buffer.alloc(512)],
        ["three empty blocks", Buffer.alloc(1536)],
        ["two empty blocks and then anything", Buffer.concat([Buffer.alloc(1024), Buffer.from("x")])],
        ["two empty blocks and then another entry", Buffer.concat([Buffer.alloc(1024), tarEntry({ name: "package/package.json", body: evilManifest })])],
        ["no empty block", Buffer.alloc(0)],
        ["two blocks, one of them not empty", Buffer.concat([Buffer.alloc(512), Buffer.from("x".repeat(512))])],
      ])("%s", (_name, trailer) => {
        const ran = read(tarball(honest(), trailer));

        expect(ran.status, ran.stdout + ran.stderr).not.toBe(0);
        expect(ran.stdout + ran.stderr).toContain("::error::the tarball is refused");
      });

      it("a trailer of two blocks with one byte changed, in either", () => {
        for (const at of [0, 511, 512, 1023]) {
          const trailer = Buffer.alloc(1024);
          trailer[at] = 1;

          expect(read(tarball(honest(), trailer)).status, `byte ${at}`).not.toBe(0);
        }
      });
    });

    describe("refuses a gzip file that is not one member filling the file", () => {
      const member = tarball(honest());
      const second = gzipSync(tarBytes([tarEntry({ name: "package/package.json", body: evilManifest })]));

      it.each<[string, Buffer]>([
        ["a byte after the member", Buffer.concat([member, Buffer.from([1])])],
        ["a zero byte after the member", Buffer.concat([member, Buffer.from([0])])],
        ["a zero byte and then a second member", Buffer.concat([member, Buffer.from([0]), second])],
        ["a second member straight after the first", Buffer.concat([member, second])],
        ["a second member after three zero bytes", Buffer.concat([member, Buffer.from([0, 0, 0]), second])],
        ["the member cut short in its trailer", member.subarray(0, member.length - 3)],
        ["the member cut short in its data", member.subarray(0, member.length - 40)],
        ["nothing but a header", member.subarray(0, 10)],
        ["nothing", Buffer.alloc(0)],
      ])("%s", (_name, file) => {
        const ran = read(file);

        expect(ran.status, ran.stdout + ran.stderr).not.toBe(0);
        expect(ran.stdout + ran.stderr).toContain("::error::the tarball is refused");
      });

      it("a gzip header with an optional field, such as a name, which the reader does not read", () => {
        const named = Buffer.from(member);
        named[3] = 0x08;

        refused(read(named), "no optional header field");
      });

      it.each([
        ["a wrong CRC", 8],
        ["a wrong length", 4],
      ])("%s", (_name, fromEnd) => {
        const wrong = Buffer.from(member);
        wrong[wrong.length - fromEnd] ^= 0xff;

        refused(read(wrong), "its gzip trailer is not that of what it inflates to");
      });

      it("a file that is not gzip at all", () => {
        refused(read(Buffer.from("not an archive that is long enough to be one")), "no optional header field");
      });

      it("a file over the size this reads, which is many times the real one", () => {
        const big = tarball([...honest(), tarEntry({ name: "package/dist/big.js", body: randomBytes(4 * 1024 * 1024 + 1024) })]);

        refused(read(big), "find out what grew");
      }, 30_000);

      it("a file that inflates to more than this reads, however small it is", () => {
        const bomb = tarball([...honest(), tarEntry({ name: "package/dist/bomb.js", body: Buffer.alloc(40 * 1024 * 1024) })]);

        expect(bomb.length).toBeLessThan(4 * 1024 * 1024);
        refused(read(bomb), "inflates to more than this reads");
      }, 30_000);
    });

    describe("holds the archive to the bytes npm reads: where the installed npm reads another manifest, this refuses the archive", () => {
      const nested = (name: string, extra: Partial<TarEntry> = {}) =>
        tarEntry({ name, ...extra, body: tarBytes([tarEntry({ name: "package/package.json", body: evilManifest })], Buffer.alloc(0)) });
      const cases: Array<[string, Buffer[]]> = [
        ["a second manifest under another top folder", [...honest(), tarEntry({ name: "x/package.json", body: evilManifest })]],
        ["a manifest named with a drive letter", [...honest(), tarEntry({ name: "package/C:package.json", body: evilManifest })]],
        ["a second manifest in the same folder", [...honest(), tarEntry({ name: "package/package.json", body: evilManifest })]],
        ["a regular file with a link name, whose body holds the manifest", [...honest(), nested("package/README.md", { linkname: "x" })]],
        ["a header with 0x81 in its mode, whose body holds the manifest", [...honest(), nested("package/README.md", { edit: (h) => (h[100] = 0x81) && undefined })]],
      ];

      it.skipIf(npmModules === undefined)("npm's pacote reads the evil manifest for %s, and this refuses it", async () => {
        for (const [name, entries] of cases) {
          const folder = mkdtempSync(join(sandbox, "pacote-"));
          const file = join(folder, "evil.tgz");
          writeFileSync(file, tarball(entries));
          const reader = `const pacote = require(require("node:path").join(process.argv[1], "pacote"));
pacote.manifest("file:" + process.argv[2], { cache: process.argv[3] }).then((manifest) => console.log(JSON.stringify(manifest.publishConfig ?? null)));`;

          const reading = spawnSync(process.execPath, ["-e", reader, npmModules ?? "", file, join(folder, "cache")], { encoding: "utf8", timeout: 60_000 });

          expect(reading.status, `${name}: ${reading.stderr}`).toBe(0);
          expect(JSON.parse(reading.stdout.trim().split("\n").at(-1) ?? "null"), name).toEqual(JSON.parse(evilManifest).publishConfig);
          expect(read(tarball(entries)).status, name).not.toBe(0);
        }
      }, 120_000);
    });

    describe("refuses what was not what the jobs before it made", () => {
      it("a tarball whose sha256 is not the package job's", () => {
        const ran = check(tarball(honest()), { sha256: sha256Of("another file"), tested: sha256Of("another file") });

        expect(ran.status).not.toBe(0);
      });

      it("a digest that is empty, which is what an output that was never set comes to", () => {
        expect(check(tarball(honest()), { sha256: "", tested: "" }).status).not.toBe(0);
      });

      it("a tarball that is not the one the checks job tested, even with the package job's digest right", () => {
        refused(check(tarball(honest()), { tested: sha256Of("the tested one") }), "not the one the checks job tested");
      });

      it("a tested digest that is empty", () => {
        refused(check(tarball(honest()), { tested: "" }), "not the one the checks job tested");
      });

      it("no digest of the committed manifest, or one that is not a digest", () => {
        for (const committed of ["", "zz", sha256Of(MANIFEST).toUpperCase(), `${sha256Of(MANIFEST)}0`]) {
          refused(check(tarball(honest()), { committed }), "the committed package.json has no digest");
        }
      });

      it("a tarball named for another version than the tag's", () => {
        refused(check(tarball(honest()), { tarball: "cogdepot-mcp-server-0.11.0.tgz" }), "not the tarball of");
      });

      it("an artifact with no tarball in it", () => {
        const folder = world({});

        const ran = runStepIn(folder, script, {
          env: { GITHUB_REF: TAG, TARBALL: FILE, TARBALL_SHA256: "0".repeat(64), TESTED_TARBALL_SHA256: "0".repeat(64), PACKAGE_JSON_SHA256: sha256Of(MANIFEST) },
        });

        expect(ran.status).not.toBe(0);
      });
    });
  });

  describe("the registry job's check of server.json", () => {
    const script = runScriptOf(stepNamed(REGISTRY, SERVER_JSON_STEP));
    const committedServerJson = JSON.stringify({
      name: "io.github.cogdepot/cogdepot",
      version: VERSION,
      packages: [{ registryType: "npm", identifier: "@cogdepot/mcp-server", version: VERSION }],
      remotes: [{ type: "streamable-http", url: "https://mcp.cogdepot.com" }],
    });
    const check = (content: string, digest: string = sha256Of(committedServerJson)) => {
      const folder = world({ "server.json": content });
      const ran = runStepIn(folder, script, { env: { GITHUB_REF: TAG, SERVER_JSON_SHA256: digest } });
      return { ran, copy: join(folder, "server.json") };
    };

    it("lets the committed file through and puts a copy where mcp-publisher looks", () => {
      const { ran, copy } = check(committedServerJson);

      expect(ran.status, ran.stdout + ran.stderr).toBe(0);
      expect(readFileSync(copy, "utf8")).toBe(committedServerJson);
    });

    it.each([
      ["a remote that points somewhere else", (value: Record<string, unknown>) => ({ ...value, remotes: [{ type: "streamable-http", url: "https://mcp.example.test" }] })],
      ["a package identifier that names another package", (value: Record<string, unknown>) => ({ ...value, packages: [{ registryType: "npm", identifier: "left-pad", version: VERSION }] })],
      ["a name in another namespace", (value: Record<string, unknown>) => ({ ...value, name: "io.github.elsewhere/cogdepot" })],
    ])("refuses %s, and copies nothing", (_name, change) => {
      const { ran, copy } = check(JSON.stringify(change(JSON.parse(committedServerJson) as Record<string, unknown>)));

      expect(ran.status).not.toBe(0);
      expect(() => readFileSync(copy)).toThrow();
    });

    it("refuses a file that is not the one the source job digested, and copies nothing to where the publisher looks", () => {
      const folder = world({ "server.json": `${committedServerJson} ` });

      const ran = runStepIn(folder, script, { env: { GITHUB_REF: TAG, SERVER_JSON_SHA256: sha256Of(committedServerJson) } });

      expect(ran.status).not.toBe(0);
      expect(() => readFileSync(join(folder, "server.json"))).toThrow();
    });

    it("refuses an empty digest", () => {
      expect(check(committedServerJson, "").ran.status).not.toBe(0);
    });

    it("refuses a file whose version is not the tag's, even with the right digest", () => {
      const old = committedServerJson.replaceAll(VERSION, "0.11.0");

      const { ran } = check(old, sha256Of(old));

      expect(ran.status).not.toBe(0);
      expect(ran.stdout).toContain("does not match the tag");
    });
  });

  describe("the publish step", () => {
    const script = runScriptOf(stepNamed(NPM, PUBLISH_STEP));
    const nowSeconds = () => Math.floor(Date.now() / 1000);
    const publish = (env: Record<string, string>) => {
      const folder = world({ [FILE]: "a tarball" });
      return runStepIn(folder, script, { stubDirectory: viewBinDirectory, env: { GITHUB_REF: TAG, MAX_GATE_AGE_SECONDS: "3600", ...env } });
    };
    const viewCall = `view @cogdepot/mcp-server@${VERSION} version`;
    const publishCall = `publish ./release/${FILE} --access public --provenance --ignore-scripts`;

    it("publishes the tarball, with provenance and no scripts, when npm does not serve the version and the gates are fresh", () => {
      const ran = publish({ STUB_VIEW_EXIT: "1", GATES_PASSED_AT: String(nowSeconds() - 120) });

      expect(ran.status, ran.stdout + ran.stderr).toBe(0);
      expect(ran.npmArguments).toEqual([viewCall, publishCall]);
      expect(ran.stdout).toMatch(/the gates passed \d+ seconds ago/);
    });

    it("takes gates that are close to the limit, and reads a number with leading zeros as a decimal", () => {
      expect(publish({ STUB_VIEW_EXIT: "1", GATES_PASSED_AT: String(nowSeconds() - 3500) }).npmArguments).toEqual([viewCall, publishCall]);
      expect(publish({ STUB_VIEW_EXIT: "1", GATES_PASSED_AT: `00${nowSeconds() - 60}` }).npmArguments).toEqual([viewCall, publishCall]);
    });

    it.each([
      ["older than the limit", () => String(nowSeconds() - 7200), "passed 7"],
      ["older than the limit by a month", () => String(nowSeconds() - 30 * 24 * 3600), "seconds ago, and the limit is 3600"],
      ["just over the limit", () => String(nowSeconds() - 3700), "seconds ago, and the limit is 3600"],
      ["in the future", () => String(nowSeconds() + 3600), "passed in the future"],
      ["missing", () => "", "no recorded time"],
      ["not a number", () => "yesterday", "no recorded time"],
      ["a number with something after it", () => `${nowSeconds()}x`, "no recorded time"],
      ["negative", () => `-${nowSeconds()}`, "no recorded time"],
      ["a fraction", () => `${nowSeconds()}.5`, "no recorded time"],
      ["in exponent form", () => "1.7e9", "no recorded time"],
      ["with a space", () => ` ${nowSeconds() - 60}`, "no recorded time"],
      ["with a line break", () => `${nowSeconds() - 60}\n`, "no recorded time"],
      ["too long to be a time", () => "1".repeat(13), "not a time"],
      ["zero", () => "0", "seconds ago"],
    ])("refuses to publish on gates that are %s, and publishes nothing", (_name, value, why) => {
      const ran = publish({ STUB_VIEW_EXIT: "1", GATES_PASSED_AT: value() });

      expect(ran.status, ran.stdout + ran.stderr).not.toBe(0);
      expect(ran.npmArguments).toEqual([viewCall]);
      expect(ran.stdout).toContain("::error::the checks that gate this publish");
      expect(ran.stdout).toContain(why);
      expect(ran.stdout).toContain("by hand from the tag v0.12.0");
    });

    it("does not echo what the checks job sent back into the log", () => {
      const ran = publish({ STUB_VIEW_EXIT: "1", GATES_PASSED_AT: "::add-mask::hello" });

      expect(ran.status).not.toBe(0);
      expect(ran.stdout).not.toContain("add-mask");
    });

    it.each([
      ["old", () => String(nowSeconds() - 30 * 24 * 3600)],
      ["missing", () => ""],
      ["garbage", () => "yesterday"],
      ["in the future", () => String(nowSeconds() + 3600)],
    ])("lets a re-run reach the registry job when npm already serves the version, whatever the gates' time is: %s", (_name, value) => {
      const ran = publish({ STUB_VIEW_EXIT: "0", GATES_PASSED_AT: value() });

      expect(ran.status).toBe(0);
      expect(ran.npmArguments).toEqual([viewCall]);
      expect(ran.stdout).toContain("Skipping publish");
    });

    it("fails when the publish does, so the registry job never runs", () => {
      const ran = publish({ STUB_VIEW_EXIT: "1", STUB_EXIT: "1", GATES_PASSED_AT: String(nowSeconds() - 60) });

      expect(ran.status).not.toBe(0);
    });
  });

  describe("the source job's steps", () => {
    /** A checkout of a tag: the two committed files, as the step reads them. */
    function checkout(options: { packageVersion?: string; serverVersion?: string; inner?: string; mcpName?: string; serverName?: string } = {}) {
      const folder = mkdtempSync(join(sandbox, "checkout-"));
      writeFileSync(join(folder, "package.json"), JSON.stringify({ name: "@cogdepot/mcp-server", version: options.packageVersion ?? VERSION, mcpName: options.mcpName ?? "io.github.cogdepot/cogdepot" }));
      writeFileSync(
        join(folder, "server.json"),
        JSON.stringify({ name: options.serverName ?? "io.github.cogdepot/cogdepot", version: options.serverVersion ?? VERSION, packages: [{ version: options.inner ?? VERSION }] }),
      );
      return folder;
    }
    const versions = runScriptOf(stepNamed(SOURCE, VERSIONS_STEP));

    it("lets a checkout through whose files all carry the tag's version and one name", () => {
      const ran = runStepIn(checkout(), versions, { env: { GITHUB_REF: TAG } });

      expect(ran.status, ran.stdout + ran.stderr).toBe(0);
    });

    it.each([
      ["package.json", { packageVersion: "0.11.0" }, "package.json version"],
      ["server.json", { serverVersion: "0.11.0" }, "server.json version"],
      ["the package inside server.json", { inner: "0.11.0" }, "packages[0].version"],
      ["the name the registry checks", { mcpName: "io.github.cogdepot/other" }, "mcpName"],
    ])("refuses a checkout where %s is not what the tag or the others say", (_name, options, why) => {
      const ran = runStepIn(checkout(options), versions, { env: { GITHUB_REF: TAG } });

      expect(ran.status).not.toBe(0);
      expect(ran.stdout).toContain(why);
    });

    it("hands on the sha256 of the two committed files as outputs, and prints them", () => {
      const folder = checkout();
      const output = join(folder, "github-output");
      writeFileSync(output, "");

      const ran = runStepIn(folder, runScriptOf(stepNamed(SOURCE, DIGEST_STEP)), { env: { GITHUB_OUTPUT: slashed(output) } });

      expect(ran.status, ran.stdout + ran.stderr).toBe(0);
      expect(readFileSync(output, "utf8").trim().split("\n")).toEqual([
        `package_json_sha256=${sha256Of(readFileSync(join(folder, "package.json")))}`,
        `server_json_sha256=${sha256Of(readFileSync(join(folder, "server.json")))}`,
      ]);
    });
  });

  describe("the checks job's record of the gates", () => {
    it("writes the time as a plain number of seconds, which is what the publish step reads", () => {
      const folder = mkdtempSync(join(sandbox, "gates-"));
      const output = join(folder, "github-output");
      writeFileSync(output, "");
      const before = Math.floor(Date.now() / 1000);

      const ran = runStepIn(folder, runScriptOf(stepNamed(CHECKS, GATES_STEP)), { env: { GITHUB_OUTPUT: slashed(output) } });

      expect(ran.status, ran.stdout + ran.stderr).toBe(0);
      const written = /^gates_passed_at=(\d+)$/.exec(readFileSync(output, "utf8").trim());
      expect(written).not.toBeNull();
      expect(Number(written?.[1])).toBeGreaterThanOrEqual(before);
      expect(Number(written?.[1])).toBeLessThanOrEqual(before + 60);
    });
  });
});
