import { randomBytes } from "node:crypto";

import { describe, expect, it, vi } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so this import is resolved by vitest and never by tsc.
import * as botGithub from "../scripts/bot-github.mjs";

/**
 * The release tool's GitHub client.
 *
 * What it must hold to: the origin and the repository are fixed, a caller can only
 * name a plain path under the repository, every request has a timeout and follows
 * no redirect, an answer's body is read only for the statuses the caller expects,
 * and an error says the step and the status and nothing else. The token is
 * generated here and never printed by a failing assertion.
 */

const { GitHubError, REPOSITORY, assertPositiveInteger, assertSha, createGitHub, decodeFile, isUsableToken } = botGithub as {
  GitHubError: new (message: string, options?: { status?: number; noAnswer?: boolean }) => Error & { status?: number; noAnswer: boolean };
  REPOSITORY: string;
  assertPositiveInteger: (value: unknown, what: string) => number;
  assertSha: (value: unknown, what: string) => string;
  createGitHub: (options: { token: unknown; fetch?: unknown; timeoutMs?: number }) => {
    call: (request: {
      step: string;
      method?: string;
      path: unknown;
      query?: Record<string, string>;
      body?: unknown;
      ok?: number[];
      shape?: string;
    }) => Promise<{ status: number; body: unknown }>;
  };
  decodeFile: (answer: unknown, step: string) => string;
  isUsableToken: (token: unknown) => boolean;
};

const newToken = () => randomBytes(24).toString("base64url");
const newMarker = () => `marker-${randomBytes(8).toString("hex")}`;
const has = (text: string, part: string) => text.includes(part);

interface Seen {
  url: string;
  init: RequestInit & { headers: Record<string, string> };
}

function client(respond: (seen: Seen) => Response | Promise<Response>, token = newToken(), timeoutMs?: number) {
  const seen: Seen[] = [];
  const fetchFake = vi.fn(async (url: string, init: Seen["init"]) => {
    const entry = { url, init };
    seen.push(entry);
    return respond(entry);
  });
  const github = createGitHub({ token, fetch: fetchFake, ...(timeoutMs === undefined ? {} : { timeoutMs }) });
  return { github, seen, token, fetchFake };
}

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status });

async function failureOf(promise: Promise<unknown>) {
  try {
    await promise;
  } catch (error) {
    return error as InstanceType<typeof GitHubError>;
  }
  throw new Error("expected a failure, and there was none");
}

describe("making the client", () => {
  it("refuses a token that is empty, not text, or holds a control character, and no fetch", () => {
    for (const token of ["", "   ", undefined, null, 12, `${newToken()}\n`, `a\0b`]) {
      expect(() => createGitHub({ token, fetch: vi.fn() })).toThrow(GitHubError);
    }
    expect(() => createGitHub({ token: newToken(), fetch: null })).toThrow(GitHubError);
  });

  it("knows what a usable token is", () => {
    expect(isUsableToken("x")).toBe(true);
    expect(isUsableToken(newToken())).toBe(true);
    expect(isUsableToken("")).toBe(false);
    expect(isUsableToken("a b c")).toBe(true);
    expect(isUsableToken("a\tb")).toBe(false);
    expect(isUsableToken("a\rb")).toBe(false);
  });
});

describe("a request", () => {
  it("goes to the fixed origin and repository, and carries the token only as a bearer credential", async () => {
    const { github, seen, token } = client(() => json(200, {}));

    await github.call({ step: "a step", path: "/pulls", query: { state: "all", head: "cogdepot:develop" } });

    // Counted as a number: a failing length assertion would print the request, token and all.
    expect(seen.length).toBe(1);
    expect(seen[0]?.url).toBe(`https://api.github.com/repos/${REPOSITORY}/pulls?state=all&head=cogdepot%3Adevelop`);
    expect(REPOSITORY).toBe("cogdepot/mcp-server");
    const { headers, ...rest } = seen[0]?.init ?? { headers: {} };
    expect(headers.authorization === `Bearer ${token}`).toBe(true);
    expect(headers.accept).toBe("application/vnd.github+json");
    expect(headers["x-github-api-version"]).toBe("2022-11-28");
    expect(headers["user-agent"]).toBe("release-tool");
    expect("content-type" in headers).toBe(false);
    expect(has(JSON.stringify(rest) + (seen[0]?.url ?? ""), token)).toBe(false);
  });

  it("is a GET with no body unless told otherwise, follows no redirect and has a timeout signal", async () => {
    const { github, seen } = client(() => json(200, {}));

    await github.call({ step: "a step", path: "/pulls" });

    expect(seen[0]?.init.method).toBe("GET");
    expect(seen[0]?.init.body).toBeUndefined();
    expect(seen[0]?.init.redirect).toBe("manual");
    expect(seen[0]?.init.signal).toBeInstanceOf(AbortSignal);
    expect((seen[0]?.init.signal as AbortSignal).aborted).toBe(false);
  });

  it("sends a body as JSON with its content type", async () => {
    const { github, seen } = client(() => json(201, {}));

    await github.call({ step: "a step", method: "POST", path: "/git/refs", body: { ref: "refs/tags/v1.0.0", sha: "a".repeat(40) }, ok: [201] });

    expect(seen[0]?.init.method).toBe("POST");
    expect(seen[0]?.init.headers["content-type"]).toBe("application/json");
    expect(JSON.parse(String(seen[0]?.init.body))).toEqual({ ref: "refs/tags/v1.0.0", sha: "a".repeat(40) });
  });

  it("gives the timeout it was made with to every request", async () => {
    const { github, seen } = client(() => json(200, {}), newToken(), 4321);
    const spy = vi.spyOn(AbortSignal, "timeout");
    try {
      await github.call({ step: "a step", path: "/pulls" });

      expect(spy).toHaveBeenCalledWith(4321);
      expect(seen.length).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  describe("only names a plain path", () => {
    it.each([
      ["pulls", "no leading slash"],
      ["/", "nothing after the slash"],
      ["//pulls", "an empty segment"],
      ["/pulls/", "a trailing slash"],
      ["/../../../user", "a climb out of the repository"],
      ["/pulls/../x", "a climb inside it"],
      ["/./pulls", "a dot segment"],
      ["/pulls?state=all", "a query in the path"],
      ["/pulls#x", "a fragment"],
      ["/pulls x", "a space"],
      ["/pulls\\x", "a backslash"],
      ["/%2e%2e/x", "an encoded dot segment"],
      ["/@x", "an at sign"],
      ["https://example.test/x", "a whole address"],
      ["/pulls\n/x", "a line break"],
      ["", "an empty path"],
      [undefined, "no path"],
      [7, "a number"],
    ])("refuses %j, which is %s", async (path) => {
      const { github, fetchFake } = client(() => json(200, {}));

      const error = await failureOf(github.call({ step: "a step", path }));

      expect(error).toBeInstanceOf(GitHubError);
      expect(error.message).toBe("a step failed: the path is not a plain one");
      // A count, not the spy itself: a failing spy assertion would print its calls' headers.
      expect(fetchFake.mock.calls.length).toBe(0);
    });

    it.each(["/git/ref/tags/v0.12.0", "/contents/CHANGELOG.md", "/contents/package.json", "/pulls/12/merge", "/git/ref/heads/develop"])(
      "accepts %s",
      async (path) => {
        const { github, seen } = client(() => json(200, {}));

        await github.call({ step: "a step", path });

        expect(seen[0]?.url).toBe(`https://api.github.com/repos/${REPOSITORY}${path}`);
      },
    );
  });
});

describe("an answer", () => {
  it("is returned with its status and its parsed body", async () => {
    const { github } = client(() => json(200, { a: 1 }));

    expect(await github.call({ step: "a step", path: "/pulls" })).toEqual({ status: 200, body: { a: 1 } });
  });

  it("is a list when the caller says it expects one", async () => {
    const { github } = client(() => json(200, [{ a: 1 }]));

    expect((await github.call({ step: "a step", path: "/pulls", shape: "array" })).body).toEqual([{ a: 1 }]);
  });

  it.each([
    ["a list where an object is expected", [1], undefined, "was not an object"],
    ["a null where an object is expected", null, undefined, "was not an object"],
    ["a string where an object is expected", "x", undefined, "was not an object"],
    ["an object where a list is expected", { a: 1 }, "array", "was not a list"],
    ["a null where a list is expected", null, "array", "was not a list"],
  ])("refuses %s", async (_name, answer, shape, said) => {
    const { github } = client(() => json(200, answer));

    const error = await failureOf(github.call({ step: "a step", path: "/pulls", ...(shape ? { shape } : {}) }));

    expect(has(error.message, said)).toBe(true);
    expect(has(error.message, "a step failed")).toBe(true);
  });

  it("is refused when it is not JSON, without saying what it was", async () => {
    const marker = newMarker();
    const { github } = client(() => new Response(`<html>${marker}</html>`, { status: 200 }));

    const error = await failureOf(github.call({ step: "a step", path: "/pulls" }));

    expect(error.message).toBe("a step failed: the answer was not JSON");
    expect(has(`${error.message}${error.stack}`, marker)).toBe(false);
  });

  it("is not read at all for a status the caller expects but that carries no data", async () => {
    const jsonSpy = vi.fn(async () => ({}));
    const response = { status: 404, json: jsonSpy } as unknown as Response;
    const { github } = client(() => response);

    const answer = await github.call({ step: "a step", path: "/git/ref/tags/v1.0.0", ok: [200, 404] });

    expect(answer).toEqual({ status: 404, body: undefined });
    expect(jsonSpy).not.toHaveBeenCalled();
  });

  describe("when the caller says it is its status and nothing more (shape none)", () => {
    it("is a success on an empty 201, which GitHub may send, and is never read", async () => {
      const { github } = client(() => new Response(null, { status: 201 }));

      expect(await github.call({ step: "a step", method: "POST", path: "/actions/runs/1/rerun-failed-jobs", ok: [201], shape: "none" })).toEqual({
        status: 201,
        body: undefined,
      });
    });

    it("is a success on a 201 whose body is not JSON, or is JSON of any shape", async () => {
      for (const body of ["<html>no</html>", "{}", "[]", "null", "42"]) {
        const { github } = client(() => new Response(body, { status: 201 }));

        const answer = await github.call({ step: "a step", method: "POST", path: "/x", ok: [201], shape: "none" });

        expect(answer).toEqual({ status: 201, body: undefined });
      }
    });

    it("does not read the body of any status, and hands back an accepted refusal as its status", async () => {
      const jsonSpy = vi.fn(async () => ({}));
      const { github } = client(() => ({ status: 409, json: jsonSpy }) as unknown as Response);

      expect(await github.call({ step: "a step", method: "POST", path: "/x", ok: [201, 409], shape: "none" })).toEqual({
        status: 409,
        body: undefined,
      });
      expect(jsonSpy).not.toHaveBeenCalled();
    });

    it("still refuses a status the caller did not accept, naming it", async () => {
      const { github } = client(() => new Response(null, { status: 500 }));

      const error = await failureOf(github.call({ step: "a step", method: "POST", path: "/x", ok: [201], shape: "none" }));

      expect(error.message).toBe("a step failed: HTTP 500");
      expect(error.status).toBe(500);
    });

    it("lets go of the body, and is not troubled if that fails", async () => {
      const cancel = vi.fn(async () => undefined);
      const first = client(() => ({ status: 201, body: { cancel } }) as unknown as Response);
      await first.github.call({ step: "a step", method: "POST", path: "/x", ok: [201], shape: "none" });
      expect(cancel).toHaveBeenCalledTimes(1);

      const second = client(
        () =>
          ({
            status: 201,
            body: {
              cancel: async () => {
                throw new Error("already closed");
              },
            },
          }) as unknown as Response,
      );
      expect((await second.github.call({ step: "a step", method: "POST", path: "/x", ok: [201], shape: "none" })).status).toBe(201);
    });
  });

  it("is not read for a 204", async () => {
    const jsonSpy = vi.fn(async () => ({}));
    const { github } = client(() => ({ status: 204, json: jsonSpy }) as unknown as Response);

    expect(await github.call({ step: "a step", path: "/pulls", ok: [204] })).toEqual({ status: 204, body: undefined });
    expect(jsonSpy).not.toHaveBeenCalled();
  });
});

describe("an error", () => {
  it.each([301, 302, 400, 401, 403, 404, 409, 422, 429, 500, 502])("names the step and the status %i, and reads no body", async (status) => {
    const marker = newMarker();
    const jsonSpy = vi.fn(async () => ({ message: marker }));
    const { github, token } = client(() => ({ status, json: jsonSpy }) as unknown as Response);

    const error = await failureOf(github.call({ step: "listing things", path: "/pulls" }));

    expect(error).toBeInstanceOf(GitHubError);
    expect(error.message).toBe(`listing things failed: HTTP ${status}`);
    expect(error.status).toBe(status);
    expect(error.noAnswer).toBe(false);
    expect(jsonSpy).not.toHaveBeenCalled();
    expect(has(`${error.message}${error.stack}`, marker)).toBe(false);
    expect(has(`${error.message}${error.stack}`, token)).toBe(false);
  });

  it("is a no-answer error, without the network error's own words, when the request gets no answer", async () => {
    const token = newToken();
    const { github } = client(() => {
      // The error a real fetch raises can hold the request, which holds the token.
      throw Object.assign(new TypeError(`fetch failed: Bearer ${token}`), { cause: new Error(token) });
    }, token);

    const error = await failureOf(github.call({ step: "listing things", path: "/pulls" }));

    expect(error.message).toBe("listing things failed: no answer");
    expect(error.noAnswer).toBe(true);
    expect(error.status).toBeUndefined();
    expect("cause" in error).toBe(false);
    expect(has(`${error.message}${error.stack}${JSON.stringify(error, Object.getOwnPropertyNames(error))}`, token)).toBe(false);
  });

  it.each(["TimeoutError", "AbortError"])("says it timed out for a %s", async (name) => {
    const { github } = client(() => {
      throw Object.assign(new Error("aborted"), { name });
    });

    const error = await failureOf(github.call({ step: "listing things", path: "/pulls" }));

    expect(error.message).toBe("listing things failed: timed out");
    expect(error.noAnswer).toBe(true);
  });

  it("says it timed out when the body is what ran out of time", async () => {
    const { github } = client(
      () =>
        ({
          status: 200,
          json: async () => {
            throw Object.assign(new Error("aborted"), { name: "TimeoutError" });
          },
        }) as unknown as Response,
    );

    const error = await failureOf(github.call({ step: "listing things", path: "/pulls" }));

    expect(error.message).toBe("listing things failed: timed out");
    expect(error.noAnswer).toBe(true);
  });

  it("is a no-answer error when the body is cut off on the way, not an answer that is not JSON", async () => {
    const marker = newMarker();
    const { github } = client(
      () =>
        ({
          status: 200,
          json: async () => {
            throw new TypeError(`terminated ${marker}`);
          },
        }) as unknown as Response,
    );

    const error = await failureOf(github.call({ step: "listing things", path: "/pulls" }));

    expect(error.message).toBe("listing things failed: no answer");
    expect(error.noAnswer).toBe(true);
    expect(has(`${error.message}${error.stack}`, marker)).toBe(false);
  });
});

describe("what is taken from an answer", () => {
  it("is a sha only if it is 40 lowercase hex characters", () => {
    expect(assertSha("a".repeat(40), "x")).toBe("a".repeat(40));
    for (const value of ["", "A".repeat(40), "a".repeat(39), "a".repeat(41), `${"a".repeat(39)}g`, undefined, null, 5, `${"a".repeat(40)}\n`]) {
      expect(() => assertSha(value, "the thing")).toThrow("the thing is not a commit sha");
    }
  });

  it("is a number only if it is a positive whole one", () => {
    expect(assertPositiveInteger(12, "x")).toBe(12);
    for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, 2 ** 53, "12", null, undefined]) {
      expect(() => assertPositiveInteger(value, "the number")).toThrow("the number is not a positive whole number");
    }
  });

  it("is a file's text, decoded from base64 with the line breaks GitHub adds", () => {
    const text = "line one\nline two with é\n";
    const encoded = Buffer.from(text).toString("base64").replace(/(.{12})/g, "$1\n");

    expect(decodeFile({ type: "file", encoding: "base64", content: encoded, size: text.length }, "reading")).toBe(text);
  });

  it("is refused when it is not a file, not base64, or too large for GitHub to send", () => {
    for (const answer of [
      { type: "dir", encoding: "base64", content: "" },
      { type: "file", encoding: "none", content: "x" },
      { type: "file", encoding: "base64", content: 5 },
      { type: "file", encoding: "base64", content: "", size: 2_000_000 },
      null,
      undefined,
    ]) {
      expect(() => decodeFile(answer, "reading the file")).toThrow(/reading the file failed/);
    }
  });

  it("allows an empty file", () => {
    expect(decodeFile({ type: "file", encoding: "base64", content: "", size: 0 }, "reading")).toBe("");
  });
});
