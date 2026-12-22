/**
 * Checks that the version npm actually serves is the one this repository meant
 * to ship.
 *
 *   node scripts/verify-published.mjs                          # version from package.json
 *   node scripts/verify-published.mjs 0.7.0
 *   node scripts/verify-published.mjs 0.7.0 --wait-minutes=10  # in either order
 *
 * Everything else in this repository tests the SOURCE. This installs the
 * published tarball by name and version, the way a stranger's client does, and
 * asks it what it advertises. The gap it closes is real and has happened here
 * before in the neighbouring form: the hosted server served 0.3.0 for six days
 * while npm served 0.4.0, because nothing checked the artefact after the fact.
 *
 * A publish can succeed and still ship the wrong thing - a stale dist/ in the
 * tarball, a files list that omits a module, a build that emitted last commit's
 * output. `npm publish` reports none of that; it reports that an upload
 * happened.
 *
 * Read-only and keyless against the API: a key is set only because the keyed
 * tools are not advertised without one, and every assertion here reads a
 * tools/list response, which is built before any request leaves the process.
 *
 * `--wait-minutes=<n>` (a whole number from 0 to 60, default 0) first polls the
 * npm registry until it serves the version, for at most that long, before any
 * `npx` is started. See scripts/npm-propagation.mjs.
 *
 * Exit codes: 0 the published package is what was intended; 1 it is not, or the
 * wait saw npm serve it and it does not start, or the command line was refused;
 * 2 nothing was proven either way: npm did not serve it within the wait or, with
 * no wait, it never answered.
 *
 * The decision (the arguments, the wait, the tries, the checks, the exit code) and
 * the command that is run live in scripts/published-readback.mjs; this file
 * starts the real `npx`, asks the real registry and exits with the answer.
 *
 * Only the exact `name@version` is ever requested, and it is requested from an
 * empty temporary folder, never from here. In a checkout of the release `npx`
 * mistakes the exact spec for the package in the current folder, finds it
 * "installed" and finds no command, so every try would exit 127 while npm served
 * the release without trouble. A `name@latest` fallback was once added for that
 * misreading; it could only ever report a different version than the one asked
 * about, and it turned "not there yet" into "wrong".
 */

import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

import { waitForPropagation } from "./npm-propagation.mjs";
import {
  exitedBeforeAnswering,
  prepareReadback,
  removeFolder,
  runFromArguments,
  sleepFor,
} from "./published-readback.mjs";

const TRY_TIMEOUT_MS = 180_000;

/**
 * Starts the published package and returns its tools plus its own version.
 *
 * Raw JSON-RPC over stdio rather than the client SDK, so this keeps working if
 * the SDK is ever a devDependency only. The framing is newline-delimited JSON,
 * which is the whole of what the stdio transport needs.
 */
function listTools({ command, args, cwd, env, shell }) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell,
      stdio: ["pipe", "pipe", "pipe"],
    });

    let stdout = "";
    let stderr = "";
    let serverInfo;
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error(`timed out after ${TRY_TIMEOUT_MS / 1000}s (stderr: ${stderr.slice(-300)})`));
    }, TRY_TIMEOUT_MS);

    const send = (msg) => child.stdin.write(`${JSON.stringify(msg)}\n`);

    child.stdout.on("data", (chunk) => {
      stdout += chunk;
      const lines = stdout.split("\n");
      stdout = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        let msg;
        try {
          msg = JSON.parse(line);
        } catch {
          clearTimeout(timer);
          child.kill();
          reject(new Error(`non-JSON on stdout, which corrupts the stream: ${line.slice(0, 120)}`));
          return;
        }
        if (msg.id === 1) {
          serverInfo = msg.result?.serverInfo;
          send({ jsonrpc: "2.0", method: "notifications/initialized" });
          send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
        }
        if (msg.id === 2) {
          clearTimeout(timer);
          child.kill();
          if (msg.error) {
            reject(new Error(`tools/list failed: ${JSON.stringify(msg.error)}`));
            return;
          }
          resolve({ tools: msg.result?.tools ?? [], serverInfo });
          return;
        }
      }
    });

    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      reject(err);
    });
    // `close`, not `exit`: it follows the last of the child's output, so an answer
    // that arrived just before the end is not lost to this. Whatever way the child
    // ended, if it has not answered by now the try is over (a no-op once settled).
    child.on("close", (code, signal) => {
      clearTimeout(timer);
      reject(exitedBeforeAnswering({ code, signal, stderr }));
    });

    send({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "verify-published", version: "1.0.0" },
      },
    });
  });
}

/** One try: a fresh empty folder, the real `npx` in it, and the folder removed afterwards. */
async function tryOnce(spec) {
  const run = prepareReadback(spec);
  try {
    return await listTools(run);
  } finally {
    await removeFolder(run.cwd);
  }
}

function readOwnVersion() {
  return JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
}

/** Asks the real registry, with the real clock. `performance.now()` is monotonic. */
function awaitNpm({ version, boundMs, out }) {
  return waitForPropagation({
    version,
    boundMs,
    fetch: globalThis.fetch,
    now: () => performance.now(),
    sleep: sleepFor,
    out,
  });
}

process.exit(await runFromArguments({ argv: process.argv.slice(2), defaultVersion: readOwnVersion, tryOnce, awaitNpm }));
