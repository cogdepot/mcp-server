import { spawnSync } from "node:child_process";
import {
  createHash,
  generateKeyPairSync,
  randomBytes,
  verify,
  type KeyObject,
} from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

// @ts-expect-error - a .mjs script outside rootDir, with no types. Tests are
// excluded from tsconfig, so this import is resolved by vitest and never by tsc.
import * as botToken from "../scripts/bot-token.mjs";

/**
 * The release tool's token minting.
 *
 * What matters here is what must not happen. The App's private key can act as
 * the release bot for as long as it exists, so these tests pin that it is read
 * only through the one reader, that neither it nor a token nor a signed request
 * reaches an error, a log line or a spawned argument, and that a token is only
 * ever asked for with named permissions and for one repository. Every key and
 * token below is generated inside this file and none is committed; the Windows
 * round trip writes its throwaway key to a temporary folder and deletes it.
 */

const {
  API_ORIGIN,
  APP_ID,
  CLOCK_SKEW_SECONDS,
  KEY_FILE_LABEL,
  KEY_FILE_VARIABLE,
  BotTokenError,
  checkPermissions,
  describeUnrevoked,
  mintInstallationToken,
  parseAppKey,
  readAppKey,
  releaseToken,
  revokeInstallationToken,
  signAppJwt,
} = botToken as {
  API_ORIGIN: string;
  APP_ID: number;
  CLOCK_SKEW_SECONDS: number;
  KEY_FILE_LABEL: string;
  KEY_FILE_VARIABLE: string;
  BotTokenError: new (message: string) => Error;
  checkPermissions: (permissions: unknown) => Record<string, string>;
  mintInstallationToken: (options: {
    permissions: unknown;
    readKey?: () => unknown;
    fetch?: unknown;
    now?: () => number;
    timeoutMs?: number;
  }) => Promise<{
    token: string;
    expiresAt: string | undefined;
    permissions: Record<string, string>;
    repository: string;
    revoke: () => Promise<{ revoked: boolean; reason?: string }>;
  }>;
  describeUnrevoked: (reason: unknown, expiresAt: unknown) => string;
  releaseToken: (minted: unknown, report: (line: string) => void) => Promise<void>;
  revokeInstallationToken: (options?: {
    token?: unknown;
    fetch?: unknown;
    timeoutMs?: number;
  }) => Promise<{ revoked: boolean; reason?: string }>;
  parseAppKey: (text: unknown) => KeyObject;
  readAppKey: (options?: {
    platform?: string;
    home?: string;
    env?: Record<string, string>;
    execute?: (file: string, args: string[], options: Record<string, unknown>) => unknown;
    exists?: (path: string) => boolean;
  }) => KeyObject;
  signAppJwt: (key: unknown, nowMs: number) => string;
};

// ---------------------------------------------------------------------------
// Throwaway keys and helpers. Nothing here is a real credential.
// ---------------------------------------------------------------------------

const { privateKey, publicKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pkcs1Pem = privateKey.export({ type: "pkcs1", format: "pem" }) as string;
const pkcs8Pem = privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const weakKeyPem = generateKeyPairSync("rsa", { modulusLength: 1024 }).privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const ellipticKeyPem = generateKeyPairSync("ec", { namedCurve: "P-256" }).privateKey.export({
  type: "pkcs8",
  format: "pem",
}) as string;
const publicPem = publicKey.export({ type: "spki", format: "pem" }) as string;

/** A fingerprint to compare keys by, so a failure prints a boolean and never a key. */
const fingerprint = (key: KeyObject): string =>
  createHash("sha256")
    .update(key.export({ type: "pkcs8", format: "der" }))
    .digest("hex");
const sameKey = (left: KeyObject, right: KeyObject): boolean => fingerprint(left) === fingerprint(right);

/** Whether any secret is in the text. Booleans only: a failing assertion must not print the secret. */
const leaks = (text: string, secrets: string[]): boolean =>
  secrets.some((secret) => secret !== "" && text.includes(secret));
const has = (text: string, part: string): boolean => text.includes(part);

const newMarker = () => `marker-${randomBytes(12).toString("hex")}`;
const newToken = () => randomBytes(27).toString("base64url");

/** Everything an error can show: its text, its stack, every own property and its cause. */
function surfaceOf(error: unknown): string {
  const failure = error as Error & { cause?: unknown };
  return [
    String(failure),
    failure.stack ?? "",
    JSON.stringify(failure, Object.getOwnPropertyNames(failure)),
    String(failure.cause),
  ].join("\n");
}

async function failureOf(promise: Promise<unknown>): Promise<Error> {
  try {
    await promise;
  } catch (error) {
    return error as Error;
  }
  throw new Error("expected a failure, and there was none");
}

// The pieces of the key that must never be seen: the whole PEM and a stretch of its body.
const keySecrets = [pkcs1Pem, pkcs8Pem, pkcs1Pem.split("\n")[2] ?? "", pkcs8Pem.split("\n")[3] ?? ""];

const NOW = Date.UTC(2026, 11, 22, 12, 0, 0);
const NOW_SECONDS = NOW / 1000;
const INSTALLATION_ID = 98_765_432;
const ASKED = { contents: "write", pull_requests: "write" };

afterEach(() => {
  vi.restoreAllMocks();
});

// ---------------------------------------------------------------------------
// Reading the key.
// ---------------------------------------------------------------------------

const windowsEnvironment = () => ({
  SystemRoot: "C:\\Windows",
  Path: "C:\\planted;C:\\Windows\\System32",
  PSModulePath: "C:\\Program Files\\PowerShell\\7\\Modules",
  PSMODULEPATH: "upper",
  psmodulepath: "lower",
  TEMP: "C:\\Temp",
});
const HOME = "C:\\Users\\operator";
const KEY_PATH = `${HOME}\\.cogdepot\\release-app-key.dpapi`;
const POWERSHELL = "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe";

function readingWith(result: string | Error, overrides: Parameters<typeof readAppKey>[0] = {}) {
  const execute = vi.fn((_file: string, _args: string[], _options: Record<string, unknown>) => {
    if (result instanceof Error) throw result;
    return result;
  });
  const exists = vi.fn(() => true);
  const read = () =>
    readAppKey({ platform: "win32", home: HOME, env: windowsEnvironment(), execute, exists, ...overrides });
  return { execute, exists, read };
}

describe("reading the release App's key", () => {
  it("runs Windows PowerShell from the system folder, with the file's path in the environment", () => {
    const { execute, read } = readingWith(pkcs1Pem);

    read();

    const [file, args, options] = execute.mock.calls[0] ?? [];
    expect(file).toBe(POWERSHELL);
    expect(args?.slice(0, 3)).toEqual(["-NoProfile", "-NonInteractive", "-Command"]);
    expect(args).toHaveLength(4);
    const script = String(args?.[3]);
    expect(has(script, `$env:${KEY_FILE_VARIABLE}`)).toBe(true);
    // The path is handed over in the environment, never built into the script.
    expect(has(script, ".dpapi")).toBe(false);
    expect(has(script, "operator")).toBe(false);
    expect((options?.env as Record<string, string>)[KEY_FILE_VARIABLE]).toBe(KEY_PATH);
  });

  it("captures the child's output, gives the call a timeout and hides its window", () => {
    const { execute, read } = readingWith(pkcs1Pem);

    read();

    const options = execute.mock.calls[0]?.[2] ?? {};
    expect(options.encoding).toBe("utf8");
    expect(options.stdio).toEqual(["ignore", "pipe", "pipe"]);
    expect(options.windowsHide).toBe(true);
    expect(typeof options.timeout === "number" && options.timeout > 0 && options.timeout <= 60_000).toBe(true);
  });

  it("finds powershell.exe under SystemRoot in any case, and never on PATH", () => {
    const first = readingWith(pkcs1Pem, { env: { SYSTEMROOT: "D:\\Win" } });
    first.read();
    expect(first.execute.mock.calls[0]?.[0]).toBe("D:\\Win\\System32\\WindowsPowerShell\\v1.0\\powershell.exe");

    const planted = readingWith(pkcs1Pem, { env: { SystemRoot: "C:\\Windows", Path: "C:\\planted" } });
    planted.read();
    expect(has(String(planted.execute.mock.calls[0]?.[0]), "planted")).toBe(false);
  });

  it("refuses to look for powershell.exe on PATH when SystemRoot is missing or not a full path", () => {
    for (const env of [{}, { SystemRoot: "Windows" }, { SystemRoot: "" }, { Path: "C:\\planted" }]) {
      const { execute, read } = readingWith(pkcs1Pem, { env });

      expect(read).toThrow(BotTokenError);
      expect(execute).not.toHaveBeenCalled();
    }
  });

  it("stops when Windows PowerShell is not where Windows keeps it", () => {
    const { execute, read } = readingWith(pkcs1Pem, { exists: (path: string) => path.endsWith(".dpapi") });

    expect(read).toThrow(/Windows PowerShell is not where Windows keeps it/);
    expect(execute).not.toHaveBeenCalled();
  });

  it("drops PSModulePath in every case and keeps the rest", () => {
    const { execute, read } = readingWith(pkcs1Pem);

    read();

    const env = (execute.mock.calls[0]?.[2] ?? {}).env as Record<string, string>;
    expect(Object.keys(env).filter((name) => name.toUpperCase() === "PSMODULEPATH")).toEqual([]);
    expect(env.SystemRoot).toBe("C:\\Windows");
    expect(env.TEMP).toBe("C:\\Temp");
    expect(env.Path).toBe("C:\\planted;C:\\Windows\\System32");
  });

  it("passes the key to no argument and no environment variable it spawns", () => {
    const { execute, read } = readingWith(pkcs1Pem);

    read();

    expect(leaks(JSON.stringify(execute.mock.calls), keySecrets)).toBe(false);
  });

  it.each([
    ["LF, as GitHub hands it out", pkcs1Pem],
    ["CRLF", pkcs1Pem.replace(/\n/g, "\r\n")],
    ["PKCS#8", pkcs8Pem],
    ["with the line breaks Set-Content adds, and spaces", `  ${pkcs1Pem}\r\n\r\n`],
  ])("returns the key it decrypted, %s", (_name, decrypted) => {
    const key = readingWith(decrypted).read();

    expect(sameKey(key, privateKey)).toBe(true);
  });

  it("stops off Windows, with a clear message and without trying", () => {
    for (const platform of ["linux", "darwin"]) {
      const { execute, exists, read } = readingWith(pkcs1Pem, { platform });

      const error = (() => {
        try {
          read();
        } catch (caught) {
          return caught as Error;
        }
        throw new Error("expected a failure");
      })();

      expect(error).toBeInstanceOf(BotTokenError);
      expect(has(error.message, "only be read on Windows")).toBe(true);
      expect(has(error.message, platform)).toBe(true);
      expect(execute).not.toHaveBeenCalled();
      expect(exists).not.toHaveBeenCalled();
    }
  });

  it("stops when there is no home folder to look in", () => {
    const { execute, read } = readingWith(pkcs1Pem, { home: "" });

    expect(read).toThrow(BotTokenError);
    expect(execute).not.toHaveBeenCalled();
  });

  it("names the file, and only the file, when it is missing", () => {
    const { execute, read } = readingWith(pkcs1Pem, { exists: () => false });

    let message = "";
    try {
      read();
    } catch (error) {
      message = (error as Error).message;
    }

    expect(message).toBe(`the release App key file ${KEY_FILE_LABEL} was not found in your home folder`);
    expect(has(message, "operator")).toBe(false);
    expect(execute).not.toHaveBeenCalled();
  });

  describe("when the decryption fails", () => {
    it.each([
      ["exits with a status", Object.assign(new Error("Command failed"), { status: 1 }), "exit status 1"],
      ["times out", Object.assign(new Error("spawnSync powershell.exe ETIMEDOUT"), { code: "ETIMEDOUT" }), "timed out"],
      ["cannot be started", Object.assign(new Error("spawnSync powershell.exe ENOENT"), { code: "ENOENT" }), "could not run"],
    ])("names the file and the kind of failure, and drops what the child printed, when it %s", (_name, base, kind) => {
      const marker = newMarker();
      const failure = Object.assign(base, {
        message: `${base.message}: ${marker}`,
        stdout: Buffer.from(marker),
        stderr: Buffer.from(marker),
        output: [null, marker, marker],
      });

      let error: Error | undefined;
      try {
        readingWith(failure).read();
      } catch (caught) {
        error = caught as Error;
      }

      expect(error).toBeInstanceOf(BotTokenError);
      expect(has(error?.message ?? "", KEY_FILE_LABEL)).toBe(true);
      expect(has(error?.message ?? "", kind)).toBe(true);
      expect(leaks(surfaceOf(error), [marker])).toBe(false);
      expect(error && "cause" in error).toBe(false);
      // Nothing of the child's error was copied on: no status, code, stdout or stderr.
      expect(Object.keys(error ?? {}).filter((name) => name !== "name")).toEqual([]);
      expect(error?.stack?.includes("Command failed")).toBe(false);
    });
  });

  describe("when what it decrypts is not a usable RSA private key", () => {
    const marker = newMarker();
    it.each([
      ["nothing", ""],
      ["only spaces", "   \r\n"],
      ["some other text", `this is not a key ${marker}`],
      ["a public key", publicPem],
      ["an elliptic curve key", ellipticKeyPem],
      ["an RSA key that is too small", weakKeyPem],
      ["a truncated key", pkcs1Pem.slice(0, 120)],
      [
        "a key body that is not base64",
        `${pkcs1Pem.split("\n").at(0)}\n${marker}\n${pkcs1Pem.trim().split("\n").at(-1)}`,
      ],
    ])("refuses %s, naming the file only", (_name, decrypted) => {
      let error: Error | undefined;
      try {
        readingWith(decrypted).read();
      } catch (caught) {
        error = caught as Error;
      }

      expect(error).toBeInstanceOf(BotTokenError);
      expect(error?.message === `the value in ${KEY_FILE_LABEL} is not a usable RSA private key`).toBe(true);
      expect(leaks(surfaceOf(error), [marker, ...keySecrets])).toBe(false);
      expect(error && "cause" in error).toBe(false);
    });

    it("refuses what is not text at all", () => {
      expect(() => parseAppKey(Buffer.from(pkcs1Pem))).toThrow(BotTokenError);
      expect(() => parseAppKey(undefined)).toThrow(BotTokenError);
    });
  });
});

// ---------------------------------------------------------------------------
// Signing the token request.
// ---------------------------------------------------------------------------

function decodeJwt(jwt: string) {
  const [header = "", claims = "", signature = ""] = jwt.split(".");
  return {
    header,
    claims,
    signature,
    parsedHeader: JSON.parse(Buffer.from(header, "base64url").toString("utf8")) as Record<string, unknown>,
    parsedClaims: JSON.parse(Buffer.from(claims, "base64url").toString("utf8")) as Record<string, number>,
  };
}

describe("the signed token request", () => {
  it("is an RS256 JWT with exactly the claims GitHub reads", () => {
    const { parsedHeader, parsedClaims } = decodeJwt(signAppJwt(privateKey, NOW));

    expect(parsedHeader).toEqual({ alg: "RS256", typ: "JWT" });
    expect(Object.keys(parsedClaims).sort()).toEqual(["exp", "iat", "iss"]);
    expect(parsedClaims.iss).toBe(4538527);
    expect(APP_ID).toBe(4538527);
  });

  it("is backdated for clock skew and lives under ten minutes", () => {
    const { parsedClaims } = decodeJwt(signAppJwt(privateKey, NOW));

    expect(parsedClaims.iat).toBe(NOW_SECONDS - 60);
    expect(CLOCK_SKEW_SECONDS).toBe(60);
    expect((parsedClaims.exp ?? 0) - (parsedClaims.iat ?? 0)).toBeLessThan(600);
    expect((parsedClaims.exp ?? 0) - NOW_SECONDS).toBeLessThanOrEqual(600);
    expect(parsedClaims.exp).toBeGreaterThan(NOW_SECONDS);
  });

  it("carries a signature that verifies against the key's public half, and nothing else does", () => {
    const { header, claims, signature } = decodeJwt(signAppJwt(privateKey, NOW));
    const signingInput = Buffer.from(`${header}.${claims}`);

    expect(verify("RSA-SHA256", signingInput, publicKey, Buffer.from(signature, "base64url"))).toBe(true);

    const tampered = Buffer.from(`${header}.${Buffer.from(JSON.stringify({ iss: 1 })).toString("base64url")}`);
    expect(verify("RSA-SHA256", tampered, publicKey, Buffer.from(signature, "base64url"))).toBe(false);

    const other = generateKeyPairSync("rsa", { modulusLength: 2048 }).publicKey;
    expect(verify("RSA-SHA256", signingInput, other, Buffer.from(signature, "base64url"))).toBe(false);
  });

  it("is made of unpadded base64url segments", () => {
    const jwt = signAppJwt(privateKey, NOW);

    expect(jwt.split(".")).toHaveLength(3);
    expect(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(jwt)).toBe(true);
  });

  it("refuses a key that is not an RSA private key", () => {
    const elliptic = generateKeyPairSync("ec", { namedCurve: "P-256" });

    for (const key of [publicKey, elliptic.privateKey, elliptic.publicKey, pkcs1Pem, undefined, null]) {
      expect(() => signAppJwt(key, NOW)).toThrow(BotTokenError);
    }
  });
});

// ---------------------------------------------------------------------------
// Asking GitHub for the token.
// ---------------------------------------------------------------------------

interface Call {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: string | undefined;
  redirect: string | undefined;
  signal: unknown;
}

const jsonResponse = (status: number, body: unknown) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

const installationAnswer = (body: unknown = { id: INSTALLATION_ID, app_id: APP_ID }) => jsonResponse(200, body);

function grantedAnswer(token: string, overrides: Record<string, unknown> = {}, status = 201) {
  return jsonResponse(status, {
    token,
    expires_at: "2026-12-22T13:00:00Z",
    permissions: { ...ASKED },
    repository_selection: "selected",
    repositories: [{ name: "mcp-server", full_name: "cogdepot/mcp-server" }],
    ...overrides,
  });
}

type Reply = Response | Error | (() => Response | Error);

const noContent = () => new Response(null, { status: 204 });

/**
 * A GitHub that answers the requests of a mint from three replies, by what each asks
 * for (the installation, the token, and the token's revocation), and records every
 * request it was asked. The revocation is answered 204 unless the test says otherwise.
 */
function github(options: { installation?: Reply; access?: Reply; revoke?: Reply } = {}) {
  const calls: Call[] = [];
  const token = newToken();
  const replies: Record<string, Reply> = {
    GET: options.installation ?? installationAnswer(),
    POST: options.access ?? grantedAnswer(token),
    DELETE: options.revoke ?? noContent(),
  };
  const fetchFake = async (url: string, init: RequestInit): Promise<Response> => {
    const method = init.method ?? "GET";
    calls.push({
      url,
      method,
      headers: init.headers as Record<string, string>,
      body: init.body as string | undefined,
      redirect: init.redirect,
      signal: init.signal,
    });
    const reply = replies[method];
    const answer = typeof reply === "function" ? reply() : reply;
    if (answer instanceof Error) throw answer;
    return answer ?? jsonResponse(500, {});
  };
  return { calls, token, fetch: fetchFake };
}

function mint(world: ReturnType<typeof github>, overrides: Partial<Parameters<typeof mintInstallationToken>[0]> = {}) {
  return mintInstallationToken({
    permissions: ASKED,
    readKey: () => privateKey,
    fetch: world.fetch,
    now: () => NOW,
    ...overrides,
  });
}

const authorizationOf = (call: Call | undefined) => (call?.headers.authorization ?? "").replace(/^Bearer /, "");

describe("minting an installation token", () => {
  it("finds the installation on this repository, then asks for a token limited to it and the named permissions", async () => {
    const world = github();

    const minted = await mint(world);

    expect(world.calls).toHaveLength(2);
    expect(world.calls[0]?.method).toBe("GET");
    expect(world.calls[0]?.url).toBe(`${API_ORIGIN}/repos/cogdepot/mcp-server/installation`);
    expect(world.calls[1]?.method).toBe("POST");
    expect(world.calls[1]?.url).toBe(`${API_ORIGIN}/app/installations/${INSTALLATION_ID}/access_tokens`);
    expect(JSON.parse(world.calls[1]?.body ?? "null")).toEqual({
      repositories: ["mcp-server"],
      permissions: ASKED,
    });
    expect(minted.token === world.token).toBe(true);
    expect(minted.repository).toBe("cogdepot/mcp-server");
    expect(minted.permissions).toEqual(ASKED);
    expect(minted.expiresAt).toBe("2026-12-22T13:00:00Z");
  });

  it("asks for exactly the permissions it is given, whatever they are", async () => {
    const world = github({ access: grantedAnswer(newToken(), { permissions: { contents: "read" } }) });

    await mint(world, { permissions: { contents: "read" } });

    expect(JSON.parse(world.calls[1]?.body ?? "null").permissions).toEqual({ contents: "read" });
  });

  it("sends the signed request on both calls, and it verifies with the right claims", async () => {
    const world = github();

    await mint(world);

    const jwt = authorizationOf(world.calls[0]);
    expect(authorizationOf(world.calls[1]) === jwt).toBe(true);
    expect(world.calls[0]?.headers.authorization.startsWith("Bearer ")).toBe(true);
    const { header, claims, signature, parsedClaims } = decodeJwt(jwt);
    expect(verify("RSA-SHA256", Buffer.from(`${header}.${claims}`), publicKey, Buffer.from(signature, "base64url"))).toBe(
      true,
    );
    expect(parsedClaims.iss).toBe(4538527);
    expect(parsedClaims.iat).toBe(NOW_SECONDS - 60);
    expect((parsedClaims.exp ?? 0) - (parsedClaims.iat ?? 0)).toBeLessThan(600);
  });

  it("sends the headers GitHub asks for and a generic user agent, follows no redirect and times out", async () => {
    const world = github();

    await mint(world);

    for (const call of world.calls) {
      expect(call.headers.accept).toBe("application/vnd.github+json");
      expect(call.headers["x-github-api-version"]).toBe("2022-11-28");
      expect(call.headers["user-agent"]).toBe("release-tool");
      expect(call.redirect).toBe("manual");
      expect(call.signal).toBeInstanceOf(AbortSignal);
      expect((call.signal as AbortSignal).aborted).toBe(false);
    }
    expect(world.calls[1]?.headers["content-type"]).toBe("application/json");
  });

  it("accepts a token of any length or format", async () => {
    for (const token of ["x", randomBytes(5).toString("hex"), randomBytes(300).toString("base64url"), randomBytes(1500).toString("base64")]) {
      const world = github({ access: grantedAnswer(token) });

      const minted = await mint(world);

      expect(minted.token === token).toBe(true);
    }
  });

  it("accepts either success status for the token", async () => {
    for (const status of [200, 201]) {
      const world = github({ access: grantedAnswer(newToken(), {}, status) });

      await expect(mint(world)).resolves.toMatchObject({ repository: "cogdepot/mcp-server" });
    }
  });

  describe("refuses to ask without limits", () => {
    it.each([
      ["no permissions", undefined],
      ["null", null],
      ["an empty object", {}],
      ["an array", ["contents"]],
      ["a string", "contents"],
      ["a level that is not one", { contents: "owner" }],
      ["a level that is not text", { contents: 1 }],
      ["a name in capitals", { Contents: "read" }],
      ["a name with a space", { "contents write": "read" }],
      ["an empty name", { "": "read" }],
    ])("for %s, before the key is read or GitHub is asked", async (_name, permissions) => {
      const world = github();
      const readKey = vi.fn(() => privateKey);

      const error = await failureOf(mint(world, { permissions, readKey }));

      expect(error).toBeInstanceOf(BotTokenError);
      expect(readKey).not.toHaveBeenCalled();
      expect(world.calls).toEqual([]);
    });

    it("checks the permissions it is given and returns them as a plain object", () => {
      expect(checkPermissions({ contents: "write", administration: "read", actions: "admin" })).toEqual({
        contents: "write",
        administration: "read",
        actions: "admin",
      });
    });
  });

  describe("refuses an installation answer it cannot use", () => {
    it.each([
      ["a missing id", {}],
      ["a text id", { id: "98765432" }],
      ["a zero id", { id: 0 }],
      ["a negative id", { id: -3 }],
      ["a fractional id", { id: 1.5 }],
      ["an id too big to be exact", { id: 9007199254740993 }],
      ["a null id", { id: null }],
      ["a true id", { id: true }],
      ["an object id", { id: {} }],
    ])("with %s, and never builds a path from it", async (_name, answer) => {
      const world = github({ installation: installationAnswer(answer) });

      const error = await failureOf(mint(world));

      expect(error).toBeInstanceOf(BotTokenError);
      expect(has(error.message, "usable installation id")).toBe(true);
      expect(world.calls).toHaveLength(1);
    });

    it("that belongs to another App", async () => {
      const world = github({ installation: installationAnswer({ id: INSTALLATION_ID, app_id: APP_ID + 1 }) });

      const error = await failureOf(mint(world));

      expect(has(error.message, "another App")).toBe(true);
      expect(world.calls).toHaveLength(1);
    });
  });

  describe("names the step and the status, and never what came back", () => {
    const marker = newMarker();

    it.each([401, 403, 404, 422, 500, 302])("when finding the installation answers %i", async (status) => {
      const world = github({ installation: jsonResponse(status, { message: marker }) });

      const error = await failureOf(mint(world));

      expect(error).toBeInstanceOf(BotTokenError);
      expect(error.message === `finding the installation failed: HTTP ${status}`).toBe(true);
      expect(leaks(surfaceOf(error), [marker])).toBe(false);
      expect(world.calls).toHaveLength(1);
    });

    it.each([401, 403, 404, 422, 500, 302])("when creating the token answers %i", async (status) => {
      const world = github({ access: jsonResponse(status, { message: marker, token: marker }) });

      const error = await failureOf(mint(world));

      expect(error.message === `creating the installation token failed: HTTP ${status}`).toBe(true);
      expect(leaks(surfaceOf(error), [marker])).toBe(false);
    });

    it("when an answer is not JSON or not an object", async () => {
      const notJson = () => new Response(`<html>${marker}</html>`, { status: 200 });
      for (const [installation, access, step] of [
        [notJson, undefined, "finding the installation failed: the answer was not JSON"],
        [jsonResponse(200, [marker]), undefined, "finding the installation failed: the answer was not an object"],
        [undefined, notJson, "creating the installation token failed: the answer was not JSON"],
        [undefined, jsonResponse(201, marker), "creating the installation token failed: the answer was not an object"],
      ] as const) {
        const world = github({ ...(installation ? { installation } : {}), ...(access ? { access } : {}) });

        const error = await failureOf(mint(world));

        expect(error.message === step).toBe(true);
        expect(leaks(surfaceOf(error), [marker])).toBe(false);
      }
    });
  });

  describe("never lets a failed request carry the signed token out", () => {
    it.each([
      ["finding the installation", 0],
      ["creating the installation token", 1],
    ])("when %s gets no answer", async (step, at) => {
      const captured: string[] = [];
      const base = github();
      const failing = async (url: string, init: RequestInit): Promise<Response> => {
        captured.push((init.headers as Record<string, string>).authorization ?? "");
        if (base.calls.length === at) {
          const jwt = captured.at(-1) ?? "";
          // The error a real fetch can raise holds the request, and the request holds the token.
          throw Object.assign(new TypeError(`fetch failed: ${jwt}`), { cause: new Error(jwt), request: jwt });
        }
        return base.fetch(url, init);
      };
      // Count calls only for the requests the base saw.
      const world = { ...base, fetch: failing };

      const error = await failureOf(mint(world));

      expect(error).toBeInstanceOf(BotTokenError);
      expect(error.message === `${step} failed: no answer`).toBe(true);
      expect(leaks(surfaceOf(error), captured.map((header) => header.replace(/^Bearer /, "")))).toBe(false);
      expect("cause" in error).toBe(false);
    });

    it("and says it timed out when the request did", async () => {
      const timeout = Object.assign(new Error("The operation was aborted due to timeout"), { name: "TimeoutError" });
      const world = github({ installation: timeout });

      const error = await failureOf(mint(world));

      expect(error.message).toBe("finding the installation failed: timed out");
    });
  });

  describe("refuses a token that is not there", () => {
    it.each([
      ["missing", {}],
      ["null", { token: null }],
      ["empty", { token: "" }],
      ["only spaces", { token: "   " }],
      ["a number", { token: 12345 }],
      ["an object", { token: { value: "x" } }],
    ])("when it is %s", async (_name, body) => {
      const world = github({
        access: jsonResponse(201, {
          ...body,
          permissions: ASKED,
          repository_selection: "selected",
          repositories: [{ name: "mcp-server" }],
        }),
      });

      const error = await failureOf(mint(world));

      expect(error.message).toBe("creating the installation token failed: the answer carried no token");
    });
  });

  describe("refuses a token that is not limited the way it was asked to be", () => {
    const marker = newMarker();
    const narrower = { contents: "read", pull_requests: "write" };
    const broader = { ...ASKED, administration: "write" };

    it.each([
      ["broader permissions", { permissions: broader }, "administration"],
      ["a lower level", { permissions: narrower }, "contents"],
      ["a higher level", { permissions: { contents: "admin", pull_requests: "write" } }, "contents"],
      ["a missing permission", { permissions: { contents: "write" } }, "pull_requests"],
      ["metadata above read", { permissions: { ...ASKED, metadata: "write" } }, "metadata"],
      ["a permission with an odd name", { permissions: { ...ASKED, [marker]: "read" } }, "(an unrecognised name)"],
    ])("when the answer holds %s", async (_name, overrides, named) => {
      const token = newToken();
      const answering = github({ access: grantedAnswer(token, overrides) });

      const error = await failureOf(mint(answering));

      expect(error).toBeInstanceOf(BotTokenError);
      expect(has(error.message, "permissions differ from those asked for")).toBe(true);
      expect(has(error.message, named)).toBe(true);
      expect(leaks(surfaceOf(error), [marker, token])).toBe(false);
    });

    it.each([
      ["no permissions field", { permissions: undefined }],
      ["a null permissions field", { permissions: null }],
      ["a permissions array", { permissions: ["contents"] }],
      ["a permissions string", { permissions: "contents" }],
    ])("when the answer carries %s, because it cannot be checked", async (_name, overrides) => {
      const answering = github({ access: grantedAnswer(newToken(), overrides) });

      const error = await failureOf(mint(answering));

      expect(error.message).toBe("the answer did not say which permissions the token holds");
    });

    it.each([
      ["every repository", { repository_selection: "all" }],
      ["no repository selection", { repository_selection: undefined }],
      ["no repositories", { repositories: undefined }],
      ["an empty list of repositories", { repositories: [] }],
      ["two repositories", { repositories: [{ name: "mcp-server" }, { name: "another" }] }],
      ["another repository", { repositories: [{ name: "another", full_name: "cogdepot/another" }] }],
      ["another owner's repository of the same name", { repositories: [{ name: "mcp-server", full_name: "elsewhere/mcp-server" }] }],
      ["a repositories value that is not a list", { repositories: { name: "mcp-server" } }],
      ["a repository entry that is null", { repositories: [null] }],
      ["a repository entry that is only a name", { repositories: ["mcp-server"] }],
    ])("when the answer holds %s", async (_name, overrides) => {
      const token = newToken();
      const answering = github({ access: grantedAnswer(token, overrides) });

      const error = await failureOf(mint(answering));

      expect(error.message).toBe("the token was not confirmed as limited to cogdepot/mcp-server");
      expect(leaks(surfaceOf(error), [token])).toBe(false);
    });

    it("but allows the metadata permission GitHub grants every installation token", async () => {
      const answering = github({ access: grantedAnswer(newToken(), { permissions: { ...ASKED, metadata: "read" } }) });

      const minted = await mint(answering);

      expect(minted.permissions).toEqual({ ...ASKED, metadata: "read" });
    });

    it("and holds a caller who names metadata to the level it named", async () => {
      const asked = { metadata: "read", contents: "read" };
      const fine = github({ access: grantedAnswer(newToken(), { permissions: asked }) });
      await expect(mint(fine, { permissions: asked })).resolves.toMatchObject({ repository: "cogdepot/mcp-server" });

      const refused = github({ access: grantedAnswer(newToken(), { permissions: { metadata: "write", contents: "read" } }) });
      await expect(mint(refused, { permissions: asked })).rejects.toThrow(/differ from those asked for/);
    });
  });

  describe("when the key cannot be read", () => {
    it("passes on the words of the reader's own refusal in a fresh error, and nothing else it carried, without asking GitHub", async () => {
      const world = github();
      const marker = newMarker();
      const refusal = Object.assign(new BotTokenError("the release App key file is missing"), {
        stdout: marker,
        cause: new Error(marker),
      });

      const error = await failureOf(mint(world, { readKey: () => { throw refusal; } }));

      expect(error).toBeInstanceOf(BotTokenError);
      expect(error === refusal).toBe(false);
      expect(error.message).toBe("the release App key file is missing");
      expect(leaks(surfaceOf(error), [marker])).toBe(false);
      expect("cause" in error).toBe(false);
      expect(world.calls).toEqual([]);
    });

    it("replaces any other failure with its own text, so what it held is lost on purpose", async () => {
      const world = github();
      const marker = newMarker();

      const error = await failureOf(
        mint(world, { readKey: () => { throw Object.assign(new Error(marker), { stdout: marker, cause: new Error(marker) }); } }),
      );

      expect(error).toBeInstanceOf(BotTokenError);
      expect(error.message).toBe("reading the release App key failed");
      expect(leaks(surfaceOf(error), [marker])).toBe(false);
      expect("cause" in error).toBe(false);
      expect(world.calls).toEqual([]);
    });

    it("refuses a key that is not an RSA private key before asking GitHub", async () => {
      const world = github();

      await expect(mint(world, { readKey: () => publicKey })).rejects.toThrow(BotTokenError);
      expect(world.calls).toEqual([]);
    });

    it("refuses to ask at all when there is no fetch", async () => {
      await expect(mintInstallationToken({ permissions: ASKED, readKey: () => privateKey, fetch: null })).rejects.toThrow(
        /no fetch/,
      );
    });
  });

  it("writes neither the key, the signed request nor the token to any output, on success or on failure", async () => {
    const written: string[] = [];
    for (const name of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, name).mockImplementation((...parts: unknown[]) => {
        written.push(parts.map(String).join(" "));
      });
    }
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });

    const fine = github();
    const minted = await mint(fine);
    const refused = github({ access: grantedAnswer(newToken(), { repository_selection: "all" }) });
    const error = await failureOf(mint(refused));

    const secrets = [
      ...keySecrets,
      minted.token,
      authorizationOf(fine.calls[0]),
      refused.token,
      authorizationOf(refused.calls[0]),
    ];
    expect(leaks(written.join("\n"), secrets)).toBe(false);
    expect(leaks(surfaceOf(error), secrets)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Ending a token that is refused, and one that is no longer needed.
// ---------------------------------------------------------------------------

describe("a token that GitHub made and the check refuses", () => {
  const refusals: Array<[string, Record<string, unknown>, string]> = [
    ["broader permissions", { permissions: { ...ASKED, administration: "write" } }, "permissions differ from those asked for"],
    ["every repository", { repository_selection: "all" }, "not confirmed as limited to cogdepot/mcp-server"],
    ["no permissions field", { permissions: undefined }, "did not say which permissions"],
  ];
  const deleteCalls = (world: ReturnType<typeof github>) => world.calls.filter((call) => call.method === "DELETE");

  it.each(refusals)("is revoked before the refusal for %s is thrown, with the refused token as the only credential", async (_name, overrides, words) => {
    const token = newToken();
    const world = github({ access: grantedAnswer(token, overrides) });

    const error = await failureOf(mint(world));

    expect(error).toBeInstanceOf(BotTokenError);
    expect(has(error.message, words)).toBe(true);
    const revoking = deleteCalls(world);
    expect(revoking).toHaveLength(1);
    expect(world.calls.at(-1)).toBe(revoking[0]);
    expect(revoking[0]?.url).toBe(`${API_ORIGIN}/installation/token`);
    expect(authorizationOf(revoking[0]) === token).toBe(true);
    expect(revoking[0]?.body).toBeUndefined();
  });

  it("is revoked with the same headers, no redirect and a timeout, like every other request", async () => {
    const world = github({ access: grantedAnswer(newToken(), { repository_selection: "all" }) });

    await failureOf(mint(world));

    const call = deleteCalls(world)[0];
    expect(call?.headers.accept).toBe("application/vnd.github+json");
    expect(call?.headers["x-github-api-version"]).toBe("2022-11-28");
    expect(call?.headers["user-agent"]).toBe("release-tool");
    expect(call?.redirect).toBe("manual");
    expect(call?.signal).toBeInstanceOf(AbortSignal);
  });

  it("keeps the refusal's own words, exactly, when the revoke worked", async () => {
    const world = github({ access: grantedAnswer(newToken(), { repository_selection: "all" }) });

    const error = await failureOf(mint(world));

    expect(error.message).toBe("the token was not confirmed as limited to cogdepot/mcp-server");
    expect("cause" in error).toBe(false);
  });

  describe("when the revoke fails too", () => {
    const marker = newMarker();
    const refusal = "the token was not confirmed as limited to cogdepot/mcp-server";
    const expiry = "2026-12-22T13:00:00Z";

    it.each([
      ["answers 500", () => jsonResponse(500, { message: marker }), "HTTP 500"],
      ["answers 401", () => jsonResponse(401, { message: marker }), "HTTP 401"],
      ["answers 200, not the 204 that says it is done", () => jsonResponse(200, { message: marker }), "HTTP 200"],
      ["answers with a redirect", () => new Response(null, { status: 302, headers: { location: `https://${marker}.example/` } }), "HTTP 302"],
      ["gets no answer", () => new TypeError(`fetch failed: ${marker}`), "no answer"],
      ["times out", () => Object.assign(new Error(marker), { name: "TimeoutError" }), "timed out"],
    ])("and %s, the refusal is still what is thrown, followed by that and by when the token expires", async (_name, revoke, reason) => {
      const token = newToken();
      const world = github({ access: grantedAnswer(token, { repository_selection: "all" }), revoke });

      const error = await failureOf(mint(world));

      expect(error).toBeInstanceOf(BotTokenError);
      expect(
        error.message ===
          `${refusal}. The token it refused could not be revoked (${reason}), so it stays valid until it expires, at ${expiry}.`,
      ).toBe(true);
      expect(leaks(surfaceOf(error), [token, marker, authorizationOf(world.calls[0])])).toBe(false);
      expect("cause" in error).toBe(false);
    });

    it("and says it stays valid for the hour, not until a time it was not told, when the answer gave none", async () => {
      const world = github({
        access: grantedAnswer(newToken(), { repository_selection: "all", expires_at: undefined }),
        revoke: () => jsonResponse(500, {}),
      });

      const error = await failureOf(mint(world));

      expect(error.message).toBe(
        `${refusal}. The token it refused could not be revoked (HTTP 500), so it stays valid until it expires, within the hour.`,
      );
    });

    it("and never prints an expiry time that does not look like one", async () => {
      const world = github({
        access: grantedAnswer(newToken(), { repository_selection: "all", expires_at: marker }),
        revoke: () => jsonResponse(500, {}),
      });

      const error = await failureOf(mint(world));

      expect(has(error.message, marker)).toBe(false);
      expect(has(error.message, "within the hour")).toBe(true);
    });
  });

  it("is not revoked when GitHub sent no token to revoke, or the refusal came before one was made", async () => {
    const noToken = github({ access: jsonResponse(201, { permissions: ASKED }) });
    await failureOf(mint(noToken));
    const refusedInstallation = github({ installation: jsonResponse(404, {}) });
    await failureOf(mint(refusedInstallation));
    const wrongApp = github({ installation: installationAnswer({ id: INSTALLATION_ID, app_id: APP_ID + 1 }) });
    await failureOf(mint(wrongApp));

    for (const world of [noToken, refusedInstallation, wrongApp]) expect(deleteCalls(world)).toEqual([]);
  });

  it("is not revoked when the check lets it through, which is then the caller's to end", async () => {
    const world = github();

    await mint(world);

    expect(deleteCalls(world)).toEqual([]);
  });
});

describe("the revoke a mint hands back", () => {
  it("ends that one token, once, however often it is called, and says so", async () => {
    const world = github();
    const minted = await mint(world);

    const first = await minted.revoke();
    const second = await minted.revoke();

    expect(first).toEqual({ revoked: true });
    expect(second).toEqual({ revoked: true });
    const revoking = world.calls.filter((call) => call.method === "DELETE");
    expect(revoking).toHaveLength(1);
    expect(authorizationOf(revoking[0]) === minted.token).toBe(true);
  });

  it("says why it could not, without the token or anything GitHub said", async () => {
    const marker = newMarker();
    const world = github({ revoke: () => jsonResponse(403, { message: marker }) });
    const minted = await mint(world);

    const result = await minted.revoke();

    expect(result).toEqual({ revoked: false, reason: "HTTP 403" });
    expect(leaks(JSON.stringify(result), [marker, minted.token])).toBe(false);
  });

  it("is not part of what is printed of the minted token", async () => {
    const minted = await mint(github());

    expect(JSON.stringify(minted)).not.toContain("revoke");
  });
});

describe("revoking an installation token", () => {
  const ask = (reply: Reply, token: unknown = newToken(), extra: Record<string, unknown> = {}) => {
    const world = github({ revoke: reply });
    return { world, run: () => revokeInstallationToken({ token, fetch: world.fetch, ...extra }) };
  };

  it("is done only by a 204, and by no other status", async () => {
    for (const status of [200, 201, 202, 205, 301, 302, 400, 401, 403, 404, 422, 500, 503]) {
      const { run } = ask(() => new Response(null, { status }));

      expect(await run(), String(status)).toEqual({ revoked: false, reason: `HTTP ${status}` });
    }
    expect(await ask(noContent).run()).toEqual({ revoked: true });
  });

  it("asks GitHub with DELETE, to the installation token's own address, with that token and no body", async () => {
    const token = newToken();
    const { world, run } = ask(noContent, token);

    await run();

    expect(world.calls).toHaveLength(1);
    expect(world.calls[0]?.method).toBe("DELETE");
    expect(world.calls[0]?.url).toBe(`${API_ORIGIN}/installation/token`);
    expect(authorizationOf(world.calls[0]) === token).toBe(true);
    expect(world.calls[0]?.body).toBeUndefined();
  });

  it("never throws: a network error, a timeout, no fetch and no token each come back as a reason", async () => {
    expect(await ask(new TypeError("fetch failed")).run()).toEqual({ revoked: false, reason: "no answer" });
    expect(await ask(Object.assign(new Error("x"), { name: "AbortError" })).run()).toEqual({ revoked: false, reason: "timed out" });
    expect(await revokeInstallationToken({ token: newToken(), fetch: null })).toEqual({
      revoked: false,
      reason: "there was no fetch to ask GitHub with",
    });
    for (const token of [undefined, null, "", "   ", 12345]) {
      expect(await revokeInstallationToken({ token, fetch: vi.fn() })).toEqual({ revoked: false, reason: "there was no token to revoke" });
    }
    expect(await revokeInstallationToken()).toEqual({ revoked: false, reason: "there was no token to revoke" });
  });

  it("does not let a token that cannot be sent as a header carry itself out in what it says", async () => {
    const token = `${newToken()}\n${newToken()}`;
    const fetchFake = async (_url: string, init: RequestInit): Promise<Response> => {
      // What a real fetch does with a header value holding a line break.
      throw new TypeError(`Headers.append: ${JSON.stringify((init.headers as Record<string, string>).authorization)} is an invalid header value`);
    };

    const result = await revokeInstallationToken({ token, fetch: fetchFake });

    expect(result).toEqual({ revoked: false, reason: "no answer" });
    expect(leaks(JSON.stringify(result), [token, ...token.split("\n")])).toBe(false);
  });

  it("gives up after the timeout it was given", async () => {
    const hanging = (_url: string, init: RequestInit) =>
      new Promise<Response>((_resolve, reject) => {
        (init.signal as AbortSignal).addEventListener("abort", () => reject((init.signal as AbortSignal).reason));
      });

    const result = await revokeInstallationToken({ token: newToken(), fetch: hanging, timeoutMs: 20 });

    expect(result).toEqual({ revoked: false, reason: "timed out" });
  });
});

describe("what is said of a token that could not be revoked", () => {
  it("is a fixed shape: why, and until when", () => {
    expect(describeUnrevoked("HTTP 500", "2026-12-22T13:00:00Z")).toBe(
      "could not be revoked (HTTP 500), so it stays valid until it expires, at 2026-12-22T13:00:00Z",
    );
    expect(describeUnrevoked("timed out", undefined)).toBe(
      "could not be revoked (timed out), so it stays valid until it expires, within the hour",
    );
  });

  it("repeats a reason only if it is a few plain words, and a time only if it looks like one", () => {
    const marker = newMarker();
    for (const reason of [undefined, null, 5, "", marker.repeat(10), `HTTP 500\n${marker}`, `<${marker}>`]) {
      expect(has(describeUnrevoked(reason, undefined), "no reason was given")).toBe(true);
    }
    for (const expiresAt of [undefined, null, 5, "", marker, `2026-12-22T13:00:00Z\n${marker}`]) {
      const said = describeUnrevoked("HTTP 500", expiresAt);
      expect(has(said, "within the hour")).toBe(true);
      expect(has(said, marker)).toBe(false);
    }
  });
});

describe("releasing a token when a command is done with it", () => {
  it("revokes it and says nothing when that worked", async () => {
    const report = vi.fn();
    const revoke = vi.fn(async () => ({ revoked: true }));

    await releaseToken({ token: newToken(), revoke }, report);

    expect(revoke).toHaveBeenCalledTimes(1);
    expect(report).not.toHaveBeenCalled();
  });

  it("says, in one line with no token, that it could not, and when the token expires", async () => {
    const token = newToken();
    const report = vi.fn();

    await releaseToken({ token, expiresAt: "2026-12-22T13:00:00Z", revoke: async () => ({ revoked: false, reason: "HTTP 500" }) }, report);

    expect(report).toHaveBeenCalledTimes(1);
    expect(report).toHaveBeenCalledWith(
      "bot: the installation token could not be revoked (HTTP 500), so it stays valid until it expires, at 2026-12-22T13:00:00Z.",
    );
    expect(leaks(String(report.mock.calls[0]?.[0]), [token])).toBe(false);
  });

  it("says so when the revoke throws, and never what it threw", async () => {
    const marker = newMarker();
    const report = vi.fn();

    await releaseToken({ token: newToken(), revoke: async () => { throw new Error(marker); } }, report);

    expect(report).toHaveBeenCalledTimes(1);
    expect(leaks(String(report.mock.calls[0]?.[0]), [marker])).toBe(false);
    expect(has(String(report.mock.calls[0]?.[0]), "could not be revoked")).toBe(true);
  });

  it("does nothing for a token with no revoke, which is a test's, or for no token at all", async () => {
    const report = vi.fn();

    await releaseToken({ token: newToken() }, report);
    await releaseToken(undefined, report);
    await releaseToken(null, report);

    expect(report).not.toHaveBeenCalled();
  });
});

describe("nothing a revoke does reaches an output", () => {
  it("not the token, on success, on a refusal that was revoked, or on one that was not", async () => {
    const written: string[] = [];
    for (const name of ["log", "info", "warn", "error", "debug"] as const) {
      vi.spyOn(console, name).mockImplementation((...parts: unknown[]) => {
        written.push(parts.map(String).join(" "));
      });
    }
    vi.spyOn(process.stdout, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });
    vi.spyOn(process.stderr, "write").mockImplementation((chunk: unknown) => {
      written.push(String(chunk));
      return true;
    });

    const refusedAndRevoked = github({ access: grantedAnswer(newToken(), { repository_selection: "all" }) });
    const refusedNotRevoked = github({
      access: grantedAnswer(newToken(), { repository_selection: "all" }),
      revoke: new TypeError("fetch failed"),
    });
    const errors = [await failureOf(mint(refusedAndRevoked)), await failureOf(mint(refusedNotRevoked))];
    const fine = github();
    const minted = await mint(fine);
    await releaseToken(minted, (line) => written.push(line));

    const secrets = [
      refusedAndRevoked.token,
      refusedNotRevoked.token,
      minted.token,
      authorizationOf(refusedAndRevoked.calls[0]),
    ];
    expect(leaks(written.join("\n"), secrets)).toBe(false);
    for (const error of errors) expect(leaks(surfaceOf(error), secrets)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// The real thing, on Windows only.
// ---------------------------------------------------------------------------

const onWindows = process.platform === "win32";

/** A PowerShell 7 terminal's PSModulePath stops Windows PowerShell 5.1 loading its cmdlets. */
function withoutModulePath(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => name.toUpperCase() !== "PSMODULEPATH"));
}

/** The shells the operator may have written the file with: Windows PowerShell 5.1, and PowerShell 7 if present. */
function writingShells(): Array<{ name: string; executable: string }> {
  if (!onWindows) return [];
  const shells = [
    {
      name: "Windows PowerShell 5.1",
      executable: join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe"),
    },
  ];
  const seven = spawnSync("pwsh", ["-NoProfile", "-NonInteractive", "-Command", "exit 0"], { timeout: 30_000 });
  if (seven.status === 0) shells.push({ name: "PowerShell 7", executable: "pwsh" });
  return shells;
}

describe.skipIf(!onWindows)("on Windows, the real reader", () => {
  it.each(writingShells().map((shell) => [shell.name, shell.executable] as const))(
    "reads back a key written with the documented command by %s",
    (_name, executable) => {
      const folder = mkdtempSync(join(tmpdir(), "bot-token-"));
      try {
        // What GitHub hands out is PKCS#1, and a Windows download may have CRLF line breaks.
        const pemFile = join(folder, "app.pem");
        writeFileSync(pemFile, pkcs1Pem.replace(/\n/g, "\r\n"));

        // The operator's commands, the folder's creation included, since a new
        // machine has no .cogdepot folder and Set-Content does not make one. The
        // two paths are read from the environment.
        const written = spawnSync(
          executable,
          [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "New-Item -ItemType Directory -Force (Join-Path $env:ROUND_TRIP_HOME '.cogdepot') | Out-Null; ConvertTo-SecureString (Get-Content -Raw $env:ROUND_TRIP_PEM) -AsPlainText -Force | ConvertFrom-SecureString | Set-Content (Join-Path $env:ROUND_TRIP_HOME '.cogdepot\\release-app-key.dpapi')",
          ],
          { env: { ...withoutModulePath(process.env), ROUND_TRIP_PEM: pemFile, ROUND_TRIP_HOME: folder }, timeout: 60_000, encoding: "utf8" },
        );
        expect(written.status).toBe(0);

        const key = readAppKey({ home: folder });

        expect(sameKey(key, privateKey)).toBe(true);
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
    90_000,
  );

  it("stops with the file's name when the file is missing", () => {
    const folder = mkdtempSync(join(tmpdir(), "bot-token-"));
    try {
      expect(() => readAppKey({ home: folder })).toThrow(/release-app-key\.dpapi was not found/);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  });

  it("stops with the file's name when the file holds something DPAPI did not write", () => {
    const folder = mkdtempSync(join(tmpdir(), "bot-token-"));
    try {
      mkdirSync(join(folder, ".cogdepot"));
      const marker = newMarker();
      writeFileSync(join(folder, ".cogdepot", "release-app-key.dpapi"), `${marker}\r\n`);

      let error: Error | undefined;
      try {
        readAppKey({ home: folder });
      } catch (caught) {
        error = caught as Error;
      }

      expect(error).toBeInstanceOf(BotTokenError);
      expect(has(error?.message ?? "", KEY_FILE_LABEL)).toBe(true);
      expect(leaks(surfaceOf(error), [marker])).toBe(false);
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }, 60_000);
});
