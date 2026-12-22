/**
 * Waits, within a bound, until the npm registry serves a release.
 *
 * `npm publish` returns before npm's CDN does: for a short while after it the
 * version is not there to install, or `latest` still names the previous release.
 * A read-back that runs `npx` in that window fails for a reason that has nothing
 * to do with the package. This asks the registry, and only the registry, whether
 * it serves the version yet, so the read-back that follows can treat a package
 * that does not start as the package's fault.
 *
 * Served means both of these, in one poll:
 *   - the version's tarball answers 200, at the address the registry's own entry
 *     for the version gives (and only if that is an https address on
 *     registry.npmjs.org: an entry is data, and it does not get to send this
 *     script anywhere else), and
 *   - `dist-tags.latest` is the version, or a newer one, so a late re-run of an
 *     older release does not wait for a tag that has already moved past it.
 *
 * Nothing here touches the network or the clock by itself: `fetch`, `now` and
 * `sleep` are arguments, so a test drives every path with fakes and no waiting.
 */

import { PACKAGE, exactSpec } from "./published-readback.mjs";

export const REGISTRY_HOST = "registry.npmjs.org";
/** The registry's entry for the package: its dist-tags and, per version, the tarball address. */
export const REGISTRY_ENTRY_URL = `https://${REGISTRY_HOST}/${PACKAGE.replace("/", "%2f")}`;

/** Between two polls. */
export const POLL_INTERVAL_MS = 20_000;
/** What one poll may spend on the network, however slow the registry is. */
export const REQUEST_TIMEOUT_MS = 15_000;

const VERSION_PARTS = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/;

function parseVersion(text) {
  const match = typeof text === "string" ? VERSION_PARTS.exec(text) : null;
  if (!match) return null;
  return {
    core: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])],
    prerelease: match[4] === undefined ? null : match[4].split("."),
  };
}

function compareIdentifiers(left, right) {
  const leftNumeric = /^\d+$/.test(left);
  const rightNumeric = /^\d+$/.test(right);
  if (leftNumeric && rightNumeric) {
    const difference = BigInt(left) - BigInt(right);
    return difference === 0n ? 0 : difference < 0n ? -1 : 1;
  }
  // A numeric identifier ranks below an alphanumeric one.
  if (leftNumeric) return -1;
  if (rightNumeric) return 1;
  return left === right ? 0 : left < right ? -1 : 1;
}

/**
 * Orders two versions by semver precedence: major, minor and patch compared as
 * numbers (0.10.0 is newer than 0.9.1, which a string comparison gets wrong),
 * then a prerelease below the release it precedes. Returns -1, 0 or 1; throws on
 * text that is not a version.
 */
export function compareVersions(left, right) {
  const parsedLeft = parseVersion(left);
  const parsedRight = parseVersion(right);
  if (!parsedLeft || !parsedRight) {
    throw new Error(`cannot compare ${JSON.stringify(left)} with ${JSON.stringify(right)}: not versions`);
  }
  for (let part = 0; part < 3; part += 1) {
    const difference = parsedLeft.core[part] - parsedRight.core[part];
    if (difference !== 0n) return difference < 0n ? -1 : 1;
  }
  if (parsedLeft.prerelease === null && parsedRight.prerelease === null) return 0;
  if (parsedLeft.prerelease === null) return 1;
  if (parsedRight.prerelease === null) return -1;
  const shared = Math.min(parsedLeft.prerelease.length, parsedRight.prerelease.length);
  for (let index = 0; index < shared; index += 1) {
    const order = compareIdentifiers(parsedLeft.prerelease[index], parsedRight.prerelease[index]);
    if (order !== 0) return order;
  }
  const lengthDifference = parsedLeft.prerelease.length - parsedRight.prerelease.length;
  return lengthDifference === 0 ? 0 : lengthDifference < 0 ? -1 : 1;
}

/** Whether `latest` is the version or a newer one. Text that is not a version is not. */
export function latestCovers(latest, version) {
  return parseVersion(latest) !== null && compareVersions(latest, version) >= 0;
}

/**
 * The address a tarball may be fetched from, or undefined. The registry's entry
 * supplies it, and only an https address on the registry's own host, with no
 * credentials and no other port, is followed.
 */
export function tarballAddress(candidate) {
  if (typeof candidate !== "string") return undefined;
  let address;
  try {
    address = new URL(candidate);
  } catch {
    return undefined;
  }
  const allowed =
    address.protocol === "https:" &&
    address.hostname === REGISTRY_HOST &&
    address.port === "" &&
    address.username === "" &&
    address.password === "";
  return allowed ? address.href : undefined;
}

/** Names why a request produced nothing, without echoing anything the other side said. */
function reasonOf(error) {
  if (error?.name === "TimeoutError" || error?.name === "AbortError") return "timed out";
  if (error instanceof SyntaxError) return "not JSON";
  return "network error";
}

/**
 * A signal that aborts after `milliseconds`. The clock is fractional
 * (`performance.now()`), and `AbortSignal.timeout` throws on anything that is not
 * a whole number of at least one, so the time is rounded up.
 */
export function signalFor(milliseconds) {
  return AbortSignal.timeout(Math.max(1, Math.ceil(milliseconds)));
}

/**
 * One poll: asks the registry for its entry, then the tarball it names, and
 * returns whether both conditions hold and, if not, what is still missing.
 *
 * The two requests share `checkDeadline`, so a poll never spends more than one
 * request timeout, and each request's own timeout is cut to what is left of it.
 */
async function pollOnce({ version, fetch: fetchFn, makeSignal, now, requestTimeoutMs, checkDeadline }) {
  const missing = [];
  const timeoutNow = () => Math.min(requestTimeoutMs, checkDeadline - now());

  let entry;
  // The signal is made before the try: a failure to make one is a defect in this
  // file, and it should stop the job rather than read as the network being down.
  const entrySignal = makeSignal(timeoutNow());
  try {
    const response = await fetchFn(REGISTRY_ENTRY_URL, {
      method: "GET",
      headers: { accept: "application/vnd.npm.install-v1+json" },
      redirect: "manual",
      signal: entrySignal,
    });
    if (response.status === 200) {
      const body = await response.json();
      if (body !== null && typeof body === "object") {
        entry = body;
      } else {
        missing.push(`the registry's entry for ${PACKAGE} (not an object)`);
      }
    } else {
      missing.push(`the registry's entry for ${PACKAGE} (HTTP ${response.status})`);
    }
  } catch (error) {
    missing.push(`the registry's entry for ${PACKAGE} (${reasonOf(error)})`);
  }

  const latest = entry?.["dist-tags"]?.latest;
  if (entry !== undefined) {
    const versions = entry.versions;
    const listed = typeof versions === "object" && versions !== null && Object.hasOwn(versions, version);
    if (!listed) {
      missing.push(`${version} in the registry's entry`);
    } else {
      const address = tarballAddress(versions[version]?.dist?.tarball);
      if (address === undefined) {
        missing.push(`a tarball address on ${REGISTRY_HOST} for ${version}`);
      } else if (timeoutNow() <= 0) {
        missing.push("the tarball (no time left to ask)");
      } else {
        const tarballSignal = makeSignal(timeoutNow());
        try {
          const response = await fetchFn(address, {
            method: "HEAD",
            redirect: "manual",
            signal: tarballSignal,
          });
          if (response.status !== 200) missing.push(`the tarball (HTTP ${response.status})`);
        } catch (error) {
          missing.push(`the tarball (${reasonOf(error)})`);
        }
      }
    }
    if (!latestCovers(latest, version)) {
      const shown = typeof latest === "string" ? latest.slice(0, 40) : "unset";
      missing.push(`dist-tags.latest at ${version} or newer (it is ${shown})`);
    }
  }

  return { served: missing.length === 0, missing, latest };
}

/**
 * Polls until the registry serves `version`, or `boundMs` has passed.
 *
 * Resolves `{ served: true, waitedMs }`, or `{ served: false, missing, waitedMs }`
 * naming what the last poll still lacked. It never rejects over the network: a
 * request that fails, times out or answers nonsense is "not yet".
 *
 * The bound holds to within one request timeout. A poll's requests are cut to
 * what is left of the bound, and so is each sleep; the one poll made when the
 * bound arrives (so a release that lands in the last interval is still seen) is
 * given a full request timeout, and is the only time the bound can be passed.
 *
 *   fetch  the WHATWG fetch, or a fake
 *   now    a monotonic clock in milliseconds
 *   sleep  (milliseconds) => Promise
 */
export async function waitForPropagation({
  version,
  boundMs,
  fetch: fetchFn,
  now,
  sleep,
  makeSignal = signalFor,
  intervalMs = POLL_INTERVAL_MS,
  requestTimeoutMs = REQUEST_TIMEOUT_MS,
  out = () => {},
}) {
  exactSpec(version);
  for (const [name, value] of Object.entries({ boundMs, intervalMs, requestTimeoutMs })) {
    if (!Number.isFinite(value) || value <= 0) {
      throw new RangeError(`${name} must be a positive number of milliseconds, got ${value}`);
    }
  }
  for (const [name, value] of Object.entries({ fetch: fetchFn, now, sleep })) {
    if (typeof value !== "function") throw new TypeError(`${name} must be a function`);
  }

  const start = now();
  const deadline = start + boundMs;
  let lastPollDue = false;

  for (;;) {
    const left = deadline - now();
    const isLast = lastPollDue || left <= 0;
    const budget = isLast ? requestTimeoutMs : Math.min(requestTimeoutMs, left);
    const result = await pollOnce({
      version,
      fetch: fetchFn,
      makeSignal,
      now,
      requestTimeoutMs,
      checkDeadline: now() + budget,
    });

    if (result.served) {
      out(`  ..    npm serves ${version} (its tarball answers 200 and latest is ${result.latest})`);
      return { served: true, missing: [], waitedMs: now() - start };
    }
    out(`  ..    npm does not serve ${version} yet - missing: ${result.missing.join("; ")}`);

    if (isLast) {
      return { served: false, missing: result.missing, waitedMs: now() - start };
    }
    const remaining = deadline - now();
    if (remaining <= 0) {
      // This poll was cut to what was left of the bound and ran into it. The poll
      // owed at the bound, with a full request timeout, has not been made yet.
      lastPollDue = true;
    } else if (remaining <= intervalMs) {
      await sleep(remaining);
      lastPollDue = true;
    } else {
      await sleep(intervalMs);
    }
  }
}
