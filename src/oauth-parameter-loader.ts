/**
 * The loader the hosted server's OAuth relay uses for each secret it keeps in SSM
 * Parameter Store: the state key (oauth-state-key-ssm.ts) and ChatGPT's client
 * secret (oauth-chatgpt-secret-ssm.ts).
 *
 * The hosted server takes a parameter's NAME in its environment, never the value,
 * so the value stays out of the function's configuration, where anyone who can
 * read the function could read it too (the same rule as the stage key, in
 * stage-key-ssm.ts). A local remote server takes the value itself instead.
 *
 * The rule both secrets share, and the reason this is not the stage key's
 * loader: a failed read never fails the request. Without the state key, relay
 * mode is off and the published-identity allowlist with it; without ChatGPT's
 * secret, ChatGPT is refused; either leaves a working server (own-client OAuth
 * and the keyless tools), while a stage key's absence breaks every call. So a
 * failure is logged (the parameter's name and the error's name, never a value)
 * and retried after a pause.
 */

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

import type { ParameterReader } from "./stage-key-ssm.js";

/** How long after a failed read the next request tries again, in milliseconds. */
export const PARAMETER_RETRY_MS = 60_000;

/**
 * Reads the named SecureString and returns its value, or undefined when it has
 * none. Throws on a failed read.
 */
export async function readSecureParameter(
  parameterName: string,
  reader: ParameterReader = new SSMClient({}),
): Promise<string | undefined> {
  const result = await reader.send(new GetParameterCommand({ Name: parameterName, WithDecryption: true }));
  return result.Parameter?.Value;
}

/** What a loader says on stderr. Neither line may carry the value read. */
export interface ParameterLoaderMessages {
  /** The parameter read fine but holds nothing usable. */
  readonly unusable: (parameterName: string) => string;
  /** The read itself failed; `cause` is the error's name, never its message. */
  readonly failed: (parameterName: string, cause: string) => string;
}

export interface ParameterLoaderOptions {
  /** The parameter's name from the environment; unset or blank loads nothing. */
  readonly parameterName: string | undefined;
  readonly read: (name: string) => Promise<string | undefined>;
  readonly now: () => number;
  /** Stores what was read, however the secret's own rules normalise it. */
  readonly apply: (value: string | undefined) => void;
  /** True when what `apply` stored is usable. */
  readonly isUsable: () => boolean;
  readonly messages: ParameterLoaderMessages;
}

/**
 * Returns a function that loads the parameter once and then remembers it.
 *
 * It never throws. A success is remembered for the container's life. A failure
 * is written to stderr; the next request after PARAMETER_RETRY_MS tries again,
 * so a permission granted later takes effect without a redeploy. A parameter
 * that reads but holds nothing usable counts as a success, and says so on stderr
 * (the parameter's name, never its value): a value written there later reaches
 * only containers that start after it.
 */
export function parameterLoader(options: ParameterLoaderOptions): () => Promise<void> {
  const name = options.parameterName?.trim();
  if (!name) return async () => {};
  let loaded = false;
  let retryAfter = 0;
  return async () => {
    if (loaded || options.now() < retryAfter) return;
    try {
      options.apply(await options.read(name));
      loaded = true;
      if (!options.isUsable()) process.stderr.write(options.messages.unusable(name));
    } catch (error) {
      retryAfter = options.now() + PARAMETER_RETRY_MS;
      const cause = error instanceof Error ? error.name : "unknown error";
      process.stderr.write(options.messages.failed(name, cause));
    }
  };
}
