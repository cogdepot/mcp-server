/**
 * Mints a short-lived GitHub App installation token for the release tool.
 *
 * The App's private key can act as the release bot. The copy this module reads
 * is not in the parameter store or in an environment variable. It sits on the
 * operator's own machine, encrypted with Windows DPAPI so that only that Windows
 * user can decrypt it, in the file `.cogdepot/release-app-key.dpapi` under the
 * home folder. It is not the only way to act as the bot: the release workflow in
 * CI signs in as the bot from the repository secret `RELEASE_APP_PRIVATE_KEY`,
 * so a rotation or a revocation has to account for both. The operator wrote the
 * file once with:
 *
 *   New-Item -ItemType Directory -Force "$HOME\.cogdepot" | Out-Null
 *   ConvertTo-SecureString (Get-Content -Raw '<pem>') -AsPlainText -Force |
 *     ConvertFrom-SecureString | Set-Content "$HOME\.cogdepot\release-app-key.dpapi"
 *
 * and then deleted the downloaded `<pem>` file, which holds the key in plain text.
 *
 * This module is the only code that reads that file. It decrypts it in memory,
 * signs a request for a token with it, and trades the request for an installation
 * token that is limited to this one repository and to the permissions the caller
 * names. The key is never written, logged or put in an argument, and neither is
 * the token: an error here names the step that failed and the HTTP status, and
 * nothing else that came back.
 *
 * A token lives an hour whether or not anyone still needs it, so what is minted
 * here can be revoked: the result carries a `revoke()` that asks GitHub to end that
 * one token (DELETE /installation/token, with the token itself). A token whose
 * permissions are not what was asked for is revoked before the refusal is thrown,
 * and `releaseToken` is what a command calls when it is done with a token, however
 * it ended. A revoke that fails never replaces what happened before it: it is
 * reported beside it, without the token, and with the time the token expires.
 *
 * Nothing here runs by itself. Importing it does nothing, and it has no command.
 */

import { execFileSync } from "node:child_process";
import { createPrivateKey, sign } from "node:crypto";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { win32 } from "node:path";

/** The release App's public id. Not a secret: it is in every token request. */
export const APP_ID = 4538527;
export const REPOSITORY_OWNER = "cogdepot";
export const REPOSITORY_NAME = "mcp-server";
export const API_ORIGIN = "https://api.github.com";

const KEY_FILE_SEGMENTS = [".cogdepot", "release-app-key.dpapi"];
/** How messages name the key file: the file, and where it is, never its full path. */
export const KEY_FILE_LABEL = KEY_FILE_SEGMENTS.join("/");
/** The variable that carries the key file's path to the decrypting child. */
export const KEY_FILE_VARIABLE = "RELEASE_APP_KEY_FILE";

/** GitHub allows a token request up to ten minutes ahead of its own clock. */
export const CLOCK_SKEW_SECONDS = 60;
export const REQUEST_LIFETIME_SECONDS = 8 * 60;

const DECRYPT_TIMEOUT_MS = 30_000;
const REQUEST_TIMEOUT_MS = 15_000;
const MINIMUM_KEY_BITS = 2048;
const PERMISSION_LEVELS = new Set(["read", "write", "admin"]);
const PERMISSION_NAME = /^[a-z][a-z_]{0,63}$/;

/**
 * Every failure here is one of these, built fresh with text written in this file.
 * The error that caused it (a child process's, which carries its stdout and
 * stderr; a crypto error on a malformed key; a fetch error whose request held the
 * signed token) is never rethrown and never attached as a cause.
 */
export class BotTokenError extends Error {
  constructor(message) {
    super(message);
    this.name = "BotTokenError";
  }
}

function lookup(env, name) {
  const key = Object.keys(env).find((candidate) => candidate.toUpperCase() === name.toUpperCase());
  return key === undefined ? undefined : env[key];
}

/**
 * Reads the decrypted text as an RSA private key and returns the key object, or
 * refuses it with the file's name only. Anything crypto says about why is dropped.
 */
export function parseAppKey(text) {
  const refusal = () => new BotTokenError(`the value in ${KEY_FILE_LABEL} is not a usable RSA private key`);
  if (typeof text !== "string" || text.trim() === "") throw refusal();
  let key;
  try {
    key = createPrivateKey({ key: text.trim(), format: "pem" });
  } catch {
    throw refusal();
  }
  if (key.asymmetricKeyType !== "rsa" || (key.asymmetricKeyDetails?.modulusLength ?? 0) < MINIMUM_KEY_BITS) {
    throw refusal();
  }
  return key;
}

function windowsPowerShell(env, exists) {
  const root = lookup(env, "SystemRoot") ?? lookup(env, "windir");
  if (typeof root !== "string" || !win32.isAbsolute(root)) {
    throw new BotTokenError(`cannot find the Windows folder to decrypt ${KEY_FILE_LABEL} with`);
  }
  const executable = win32.join(root, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (!exists(executable)) {
    throw new BotTokenError(`Windows PowerShell is not where Windows keeps it, so ${KEY_FILE_LABEL} cannot be decrypted`);
  }
  return executable;
}

/**
 * The child's environment: the caller's, without PSModulePath in any case, plus
 * the key file's path. A PowerShell 7 terminal's PSModulePath makes the Windows
 * PowerShell 5.1 started here fail to load the cmdlet that decrypts.
 */
function childEnvironment(env, keyPath) {
  const child = {};
  for (const [name, value] of Object.entries(env)) {
    if (name.toUpperCase() !== "PSMODULEPATH") child[name] = value;
  }
  child[KEY_FILE_VARIABLE] = keyPath;
  return child;
}

// The path is read from the environment, not built into this text. The decrypted
// value is written to stdout without a trailing newline and the unmanaged copy of
// it is freed; the file is trimmed because Set-Content ends it with a line break.
const DECRYPT_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  `$secure = ConvertTo-SecureString -String ((Get-Content -Raw -LiteralPath $env:${KEY_FILE_VARIABLE}).Trim())`,
  "$bstr = [Runtime.InteropServices.Marshal]::SecureStringToBSTR($secure)",
  "try { [Console]::Out.Write([Runtime.InteropServices.Marshal]::PtrToStringBSTR($bstr)) } finally { [Runtime.InteropServices.Marshal]::ZeroFreeBSTR($bstr) }",
].join("; ");

/** What can be said about a failed child without saying what it printed. */
function failureOf(error) {
  if (error?.code === "ETIMEDOUT") return "timed out";
  if (typeof error?.status === "number") return `exit status ${error.status}`;
  return "could not run";
}

/**
 * Returns the release App's private key as a key object.
 *
 * Windows only, because DPAPI is. The decrypting child is Windows PowerShell 5.1,
 * run from the system folder rather than found on PATH, so a planted
 * powershell.exe is never handed the job; its output is captured and its key is
 * only ever in this process's memory.
 */
export function readAppKey({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  execute = execFileSync,
  exists = existsSync,
} = {}) {
  if (platform !== "win32") {
    throw new BotTokenError(`the release App key can only be read on Windows, where DPAPI decrypts ${KEY_FILE_LABEL}; this is ${platform}`);
  }
  if (typeof home !== "string" || home === "") {
    throw new BotTokenError(`cannot tell which home folder ${KEY_FILE_LABEL} is in`);
  }
  const keyPath = win32.join(home, ...KEY_FILE_SEGMENTS);
  if (!exists(keyPath)) {
    throw new BotTokenError(`the release App key file ${KEY_FILE_LABEL} was not found in your home folder`);
  }
  const powershell = windowsPowerShell(env, exists);

  let decrypted;
  try {
    decrypted = execute(powershell, ["-NoProfile", "-NonInteractive", "-Command", DECRYPT_SCRIPT], {
      env: childEnvironment(env, keyPath),
      encoding: "utf8",
      timeout: DECRYPT_TIMEOUT_MS,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 1024 * 1024,
    });
  } catch (error) {
    throw new BotTokenError(
      `could not decrypt ${KEY_FILE_LABEL} (${failureOf(error)}); it must be written by this Windows user with the command at the top of scripts/bot-token.mjs`,
    );
  }
  return parseAppKey(decrypted);
}

const encodeSegment = (value) => Buffer.from(JSON.stringify(value)).toString("base64url");

/**
 * Signs the request for a token: a JWT with RS256, issued by the App, backdated
 * 60 seconds for clock skew and valid for 8 minutes from `nowMs`, so it lives 9
 * minutes in all, under the 10 GitHub allows.
 */
export function signAppJwt(key, nowMs) {
  if (key?.type !== "private" || key.asymmetricKeyType !== "rsa") {
    throw new BotTokenError("the key to sign the token request with is not an RSA private key");
  }
  const nowSeconds = Math.floor(nowMs / 1000);
  const claims = {
    iat: nowSeconds - CLOCK_SKEW_SECONDS,
    exp: nowSeconds + REQUEST_LIFETIME_SECONDS,
    iss: APP_ID,
  };
  const signingInput = `${encodeSegment({ alg: "RS256", typ: "JWT" })}.${encodeSegment(claims)}`;
  let signature;
  try {
    signature = sign("RSA-SHA256", Buffer.from(signingInput), key);
  } catch {
    throw new BotTokenError("signing the token request failed");
  }
  return `${signingInput}.${signature.toString("base64url")}`;
}

/**
 * Returns the permissions as a plain object of name to level, or refuses. A token
 * is never asked for without them: an installation token with no `permissions`
 * holds everything the installation was granted.
 */
export function checkPermissions(permissions) {
  if (permissions === null || typeof permissions !== "object" || Array.isArray(permissions)) {
    throw new BotTokenError("name the permissions the token needs, as an object of permission name to level");
  }
  const named = Object.entries(permissions);
  if (named.length === 0) {
    throw new BotTokenError("no permissions were named, and a token is never asked for without limits");
  }
  const checked = {};
  for (const [name, level] of named) {
    if (!PERMISSION_NAME.test(name)) {
      throw new BotTokenError("a permission name is not a lowercase name with underscores");
    }
    if (typeof level !== "string" || !PERMISSION_LEVELS.has(level)) {
      throw new BotTokenError(`the level asked for ${name} is not read, write or admin`);
    }
    checked[name] = level;
  }
  return checked;
}

function githubHeaders(credential) {
  return {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${credential}`,
    "x-github-api-version": "2022-11-28",
    "user-agent": "release-tool",
  };
}

/**
 * One request to GitHub. A failure to get an answer is reported as one of two
 * things, not as the error the request raised, which can hold the signed token.
 */
async function ask(step, fetchFn, url, init, timeoutMs) {
  try {
    return await fetchFn(url, { ...init, redirect: "manual", signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    const cause = error?.name === "TimeoutError" || error?.name === "AbortError" ? "timed out" : "no answer";
    throw new BotTokenError(`${step} failed: ${cause}`);
  }
}

async function answerOf(step, response, accepted) {
  if (!accepted.includes(response.status)) {
    throw new BotTokenError(`${step} failed: HTTP ${response.status}`);
  }
  let body;
  try {
    body = await response.json();
  } catch {
    throw new BotTokenError(`${step} failed: the answer was not JSON`);
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) {
    throw new BotTokenError(`${step} failed: the answer was not an object`);
  }
  return body;
}

function printable(name) {
  return PERMISSION_NAME.test(name) ? name : "(an unrecognised name)";
}

/**
 * Checks what GitHub says the token holds against what was asked for. The answer
 * must say, and what it says must be exactly one repository and exactly the
 * permissions asked for. The one allowance is `metadata: read`, which GitHub
 * grants every installation token whether or not it is named.
 */
function checkGrant(body, asked) {
  const repositories = body.repositories;
  const only = Array.isArray(repositories) && repositories.length === 1 ? repositories[0] : undefined;
  const fullName = `${REPOSITORY_OWNER}/${REPOSITORY_NAME}`;
  if (
    body.repository_selection !== "selected" ||
    only === null ||
    typeof only !== "object" ||
    only.name !== REPOSITORY_NAME ||
    (only.full_name !== undefined && only.full_name !== fullName)
  ) {
    throw new BotTokenError(`the token was not confirmed as limited to ${fullName}`);
  }

  const granted = body.permissions;
  if (granted === null || typeof granted !== "object" || Array.isArray(granted)) {
    throw new BotTokenError("the answer did not say which permissions the token holds");
  }
  const names = new Set([...Object.keys(asked), ...Object.keys(granted)]);
  const differing = [...names].filter((name) =>
    Object.hasOwn(asked, name)
      ? granted[name] !== asked[name]
      : !(name === "metadata" && granted[name] === "read"),
  );
  if (differing.length > 0) {
    throw new BotTokenError(
      `the token's permissions differ from those asked for, in: ${differing.map(printable).join(", ")}`,
    );
  }
  return { ...granted };
}

const ISO_TIME = /^\d{4}-\d{2}-\d{2}T[\d:.]{8,12}(?:Z|[+-]\d{2}:\d{2})$/;
const PLAIN_REASON = /^[A-Za-z0-9 .,()-]{1,60}$/;

/**
 * Asks GitHub to end an installation token now, with the token itself as the
 * credential. Resolves `{ revoked: true }` on the 204 GitHub answers with, and
 * otherwise `{ revoked: false, reason }` where the reason is one of a few fixed
 * phrases ("HTTP 500", "timed out", "no answer"). It never throws, never follows a
 * redirect, and never puts the token or anything GitHub said into what it returns:
 * a revoke that fails must not be able to hide what it was revoking for.
 */
export async function revokeInstallationToken({
  token,
  fetch: fetchFn = globalThis.fetch,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  if (typeof token !== "string" || token.trim() === "") return { revoked: false, reason: "there was no token to revoke" };
  if (typeof fetchFn !== "function") return { revoked: false, reason: "there was no fetch to ask GitHub with" };
  let response;
  try {
    response = await fetchFn(`${API_ORIGIN}/installation/token`, {
      method: "DELETE",
      headers: githubHeaders(token),
      redirect: "manual",
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    return { revoked: false, reason: error?.name === "TimeoutError" || error?.name === "AbortError" ? "timed out" : "no answer" };
  }
  try {
    await response?.body?.cancel();
  } catch {
    // The answer is its status; not being able to drop the body changes nothing.
  }
  if (response?.status === 204) return { revoked: true };
  return { revoked: false, reason: Number.isInteger(response?.status) ? `HTTP ${response.status}` : "no answer" };
}

/**
 * What to say of a token that could not be revoked, to follow "the token" or "the
 * installation token": why not, and until when it can still be used. Only text from
 * this file or one of a few plain characters reaches it, and the time is shown only
 * if it looks like a time.
 */
export function describeUnrevoked(reason, expiresAt) {
  const why = typeof reason === "string" && PLAIN_REASON.test(reason) ? reason : "no reason was given";
  const until = typeof expiresAt === "string" && ISO_TIME.test(expiresAt) ? `it expires, at ${expiresAt}` : "it expires, within the hour";
  return `could not be revoked (${why}), so it stays valid until ${until}`;
}

/**
 * What a command calls when it is done with the token `mintInstallationToken` gave
 * it, however it ended: revokes it, and says through `report` if that did not work.
 * It changes nothing about how the command ends, and does nothing for a token that
 * carries no `revoke` (a test's).
 */
export async function releaseToken(minted, report) {
  if (typeof minted?.revoke !== "function") return;
  let result;
  try {
    result = await minted.revoke();
  } catch {
    result = { revoked: false, reason: "revoking failed" };
  }
  if (result?.revoked === true) return;
  report(`bot: the installation token ${describeUnrevoked(result?.reason, minted.expiresAt)}.`);
}

/**
 * Finds the App's installation on this repository and returns an installation
 * token for it, limited to this repository and to `permissions`.
 *
 * Resolves `{ token, expiresAt, permissions, repository, revoke }`. The token's
 * length and format are not assumed: only that it is a non-empty string. `revoke`
 * ends that token (see `revokeInstallationToken`) with the same fetch and timeout
 * that made it, and asks GitHub once however often it is called.
 *
 * A token whose answer does not match what was asked for is revoked before the
 * refusal is thrown. The refusal keeps its own words; if the revoke failed too, they
 * are followed by that, and by when the token expires.
 *
 * `readKey`, `fetch` and `now` are arguments so a test runs this with a throwaway
 * key and no network.
 */
export async function mintInstallationToken({
  permissions,
  readKey = readAppKey,
  fetch: fetchFn = globalThis.fetch,
  now = Date.now,
  timeoutMs = REQUEST_TIMEOUT_MS,
} = {}) {
  const asked = checkPermissions(permissions);
  if (typeof fetchFn !== "function") throw new BotTokenError("there is no fetch to ask GitHub with");

  let key;
  try {
    key = await readKey();
  } catch (error) {
    // The reader's own refusal keeps its words, in a fresh error: nothing else it
    // carried (a property, a cause, a stack) comes along.
    if (error instanceof BotTokenError) throw new BotTokenError(error.message);
    throw new BotTokenError("reading the release App key failed");
  }
  const jwt = signAppJwt(key, now());

  const findStep = "finding the installation";
  const found = await answerOf(
    findStep,
    await ask(
      findStep,
      fetchFn,
      `${API_ORIGIN}/repos/${REPOSITORY_OWNER}/${REPOSITORY_NAME}/installation`,
      { method: "GET", headers: githubHeaders(jwt) },
      timeoutMs,
    ),
    [200],
  );
  const installationId = found.id;
  if (!Number.isSafeInteger(installationId) || installationId <= 0) {
    throw new BotTokenError(`${findStep} failed: the answer carried no usable installation id`);
  }
  if (found.app_id !== undefined && found.app_id !== APP_ID) {
    throw new BotTokenError(`${findStep} failed: the installation belongs to another App`);
  }

  const createStep = "creating the installation token";
  const created = await answerOf(
    createStep,
    await ask(
      createStep,
      fetchFn,
      `${API_ORIGIN}/app/installations/${installationId}/access_tokens`,
      {
        method: "POST",
        headers: { ...githubHeaders(jwt), "content-type": "application/json" },
        body: JSON.stringify({ repositories: [REPOSITORY_NAME], permissions: asked }),
      },
      timeoutMs,
    ),
    [200, 201],
  );
  if (typeof created.token !== "string" || created.token.trim() === "") {
    throw new BotTokenError(`${createStep} failed: the answer carried no token`);
  }
  const token = created.token;
  const expiresAt = typeof created.expires_at === "string" ? created.expires_at : undefined;
  let revoking;
  const revoke = () => (revoking ??= revokeInstallationToken({ token, fetch: fetchFn, timeoutMs }));

  let granted;
  try {
    granted = checkGrant(created, asked);
  } catch (error) {
    // The token exists and is refused: it would be valid for an hour, to anyone who
    // had seen it, so it ends here.
    const refusal = error instanceof BotTokenError ? error.message : "the token's permissions could not be checked";
    const revoked = await revoke();
    throw new BotTokenError(revoked.revoked ? refusal : `${refusal}. The token it refused ${describeUnrevoked(revoked.reason, expiresAt)}.`);
  }

  return {
    token,
    expiresAt,
    permissions: granted,
    repository: `${REPOSITORY_OWNER}/${REPOSITORY_NAME}`,
    revoke,
  };
}
