/**
 * Loads the OAuth relay's state key from SSM Parameter Store.
 *
 * The hosted server takes the parameter's NAME (COGDEPOT_OAUTH_STATE_KEY_PARAM),
 * never the key, so the key stays out of the function's configuration, the same
 * rule as the stage key (stage-key-ssm.ts). A local remote server takes the key
 * as a value instead (COGDEPOT_OAUTH_STATE_KEY, read in remote.ts).
 *
 * One difference from the stage key, on purpose: a failed read never fails the
 * request. Without the key, relay mode is off and the published-identity
 * allowlist with it, which leaves a working server (own-client OAuth and the
 * keyless tools); a
 * stage key's absence, by contrast, breaks every call. So a failure is logged
 * (the parameter's name and the error, never a value) and retried after a pause.
 */

import { GetParameterCommand, SSMClient } from "@aws-sdk/client-ssm";

import { oauthStateKey, setOAuthStateKey } from "./oauth-relay.js";
import type { ParameterReader } from "./stage-key-ssm.js";

/** How long after a failed read the next request tries again, in milliseconds. */
export const STATE_KEY_RETRY_MS = 60_000;

/**
 * Reads the named SecureString and returns its value, or undefined when it has
 * none. Throws on a failed read.
 */
export async function readStateKeyParameter(
  parameterName: string,
  reader: ParameterReader = new SSMClient({}),
): Promise<string | undefined> {
  const result = await reader.send(new GetParameterCommand({ Name: parameterName, WithDecryption: true }));
  return result.Parameter?.Value;
}

/**
 * Returns a function that loads the state key once and then remembers it.
 *
 * It never throws. A success is remembered for the container's life. A failure
 * is written to stderr and leaves relay mode off; the next request after
 * STATE_KEY_RETRY_MS tries again, so a permission granted later takes effect
 * without a redeploy. A parameter that reads but holds no usable key (empty, the
 * Terraform placeholder, too short) counts as a success with relay mode off, and
 * says so on stderr (the parameter's name, never its value): a key written there
 * later reaches only containers that start after it.
 */
export function stateKeyLoader(
  parameterName: string | undefined,
  read: (name: string) => Promise<string | undefined> = (name) => readStateKeyParameter(name),
  now: () => number = Date.now,
): () => Promise<void> {
  const name = parameterName?.trim();
  if (!name) return async () => {};
  let loaded = false;
  let retryAfter = 0;
  return async () => {
    if (loaded || now() < retryAfter) return;
    try {
      setOAuthStateKey(await read(name));
      loaded = true;
      if (oauthStateKey() === undefined) {
        process.stderr.write(
          `mcp: the OAuth state key parameter ${name} holds no usable key (empty, the placeholder, or under 32 characters); relay mode stays off until the function restarts\n`,
        );
      }
    } catch (error) {
      retryAfter = now() + STATE_KEY_RETRY_MS;
      const cause = error instanceof Error ? error.name : "unknown error";
      process.stderr.write(`mcp: could not read the OAuth state key parameter ${name} (${cause}); relay mode stays off\n`);
    }
  };
}
