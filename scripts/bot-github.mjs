/**
 * The release tool's client for GitHub's REST API, as the release bot.
 *
 * Everything the release verbs read or write on GitHub goes through `call`, with
 * the bot's installation token, so that what a verb may do is bounded in one
 * place:
 *
 *   - The origin is fixed (api.github.com) and so is the repository. A caller
 *     gives a path under the repository, made only of plain segments; nothing a
 *     caller gives can name another host, another repository or climb out of the
 *     path. Anything taken from an answer and put into a path is checked first
 *     with `assertSha` and `assertPositiveInteger`.
 *   - Every request has its own timeout and follows no redirect.
 *   - An error names the step and the HTTP status, and nothing else: never a body,
 *     a header, a URL or the token. The body of an answer is read only for the
 *     statuses the caller said it expects to read, and its JSON is checked to be an
 *     object or a list before it is used.
 *
 * The token is only ever in the Authorization header of a request.
 */

import { API_ORIGIN, REPOSITORY_NAME, REPOSITORY_OWNER } from "./bot-token.mjs";

export const REPOSITORY = `${REPOSITORY_OWNER}/${REPOSITORY_NAME}`;
export const REQUEST_TIMEOUT_MS = 15_000;

/** A commit is named by all 40 of its lowercase hex digits. */
export const SHA_PATTERN = /^[0-9a-f]{40}$/;

/** One path segment: starts with a letter or digit, then only those, dots, underscores and hyphens. */
const SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * A failure talking to GitHub. `status` is the HTTP status when there was one;
 * `noAnswer` is true when there was no whole answer (a network error or a
 * timeout, before the answer or while its body was on the way), which a caller
 * that is polling may treat as "not yet".
 */
export class GitHubError extends Error {
  constructor(message, { status, noAnswer = false } = {}) {
    super(message);
    this.name = "GitHubError";
    this.status = status;
    this.noAnswer = noAnswer;
  }
}

/** A token that can be put in a header: text, not empty, with no control character. */
export function isUsableToken(token) {
  return typeof token === "string" && token.trim() !== "" && !/[\u0000-\u001f\u007f]/.test(token);
}

/** Returns the value if it is a commit sha, or refuses; `what` names it in the message. */
export function assertSha(value, what) {
  if (typeof value !== "string" || !SHA_PATTERN.test(value)) {
    throw new GitHubError(`${what} is not a commit sha`);
  }
  return value;
}

/** Returns the value if it is a positive whole number, or refuses. */
export function assertPositiveInteger(value, what) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new GitHubError(`${what} is not a positive whole number`);
  }
  return value;
}

/** Reads a file out of a contents answer: its text, or a refusal. */
export function decodeFile(answer, step) {
  if (answer?.type !== "file" || answer.encoding !== "base64" || typeof answer.content !== "string") {
    throw new GitHubError(`${step} failed: the answer was not a file`);
  }
  if (answer.content === "" && answer.size !== 0) {
    // GitHub leaves `content` empty for a file over 1 MB.
    throw new GitHubError(`${step} failed: the file is too large to read this way`);
  }
  return Buffer.from(answer.content.replace(/\s/g, ""), "base64").toString("utf8");
}

function timedOut(error) {
  return error?.name === "TimeoutError" || error?.name === "AbortError";
}

/**
 * Makes the client for one token.
 *
 *   call({ step, method, path, query, body, ok, shape })
 *
 * `step` names the request in an error. `ok` lists the statuses the caller accepts
 * (default 200); any other status is an error naming it. For an accepted status
 * below 300 other than 204 the body is read as JSON and must be an `object` (the
 * default) or an `array`, per `shape`; for any other accepted status (a 404 the
 * caller expects, say) the body is not read at all. Resolves `{ status, body }`.
 *
 * `shape: "none"` is for a call whose answer is its status: the body is never read,
 * whatever the status, so an empty one (a 201 that says nothing) is not an error.
 */
export function createGitHub({ token, fetch: fetchFn = globalThis.fetch, timeoutMs = REQUEST_TIMEOUT_MS }) {
  if (!isUsableToken(token)) throw new GitHubError("there is no usable token to ask GitHub with");
  if (typeof fetchFn !== "function") throw new GitHubError("there is no fetch to ask GitHub with");

  async function call({ step, method = "GET", path, query, body, ok = [200], shape = "object" }) {
    if (
      typeof path !== "string" ||
      !path.startsWith("/") ||
      !path
        .slice(1)
        .split("/")
        .every((segment) => SEGMENT.test(segment))
    ) {
      throw new GitHubError(`${step} failed: the path is not a plain one`);
    }
    const search = query === undefined ? "" : `?${new URLSearchParams(query).toString()}`;
    const url = `${API_ORIGIN}/repos/${REPOSITORY}${path}${search}`;
    const headers = {
      accept: "application/vnd.github+json",
      authorization: `Bearer ${token}`,
      "x-github-api-version": "2022-11-28",
      "user-agent": "release-tool",
    };
    if (body !== undefined) headers["content-type"] = "application/json";

    let response;
    try {
      response = await fetchFn(url, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: "manual",
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch (error) {
      throw new GitHubError(`${step} failed: ${timedOut(error) ? "timed out" : "no answer"}`, { noAnswer: true });
    }

    const status = response.status;
    if (!ok.includes(status)) throw new GitHubError(`${step} failed: HTTP ${status}`, { status });
    if (status >= 300 || status === 204 || shape === "none") {
      if (shape === "none") {
        // Nothing is read, so let the connection go rather than hold a body nobody wants.
        try {
          await response.body?.cancel();
        } catch {
          // Not being able to cancel it changes nothing about the answer.
        }
      }
      return { status, body: undefined };
    }

    let parsed;
    try {
      parsed = await response.json();
    } catch (error) {
      // Only a body that arrived and does not parse is "not JSON". A body cut off on
      // the way (a dropped connection, a timeout) is no answer: the status line came,
      // but what GitHub did is not known from it.
      if (error instanceof SyntaxError) throw new GitHubError(`${step} failed: the answer was not JSON`, { status });
      throw new GitHubError(`${step} failed: ${timedOut(error) ? "timed out" : "no answer"}`, { noAnswer: true });
    }
    const isList = Array.isArray(parsed);
    const isObject = parsed !== null && typeof parsed === "object" && !isList;
    if (shape === "array" ? !isList : !isObject) {
      throw new GitHubError(`${step} failed: the answer was not ${shape === "array" ? "a list" : "an object"}`, { status });
    }
    return { status, body: parsed };
  }

  return { call };
}
