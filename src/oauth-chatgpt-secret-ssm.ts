/**
 * Loads ChatGPT's Cognito client secret from SSM Parameter Store.
 *
 * The hosted server takes the parameter's NAME
 * (COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET_PARAM), never the secret, so the secret
 * stays out of the function's configuration. A local remote server takes the
 * secret as a value instead (COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET, read in
 * remote.ts).
 *
 * Same rule as the state key (oauth-state-key-ssm.ts): a failed read never fails
 * the request. Without the secret, ChatGPT's own client is unusable, so ChatGPT
 * is refused as temporarily unavailable (503) on both legs, and nothing else
 * changes: Claude, own-client OAuth and the keyless tools answer as before. The
 * failure is logged with the parameter's name and the error's name, never a
 * value, and the next request a minute later tries again.
 */

import { oauthChatGptClientSecret, setOAuthChatGptClientSecret } from "./oauth-relay.js";
import { parameterLoader, readSecureParameter } from "./oauth-parameter-loader.js";

/**
 * Reads the named SecureString and returns its value, or undefined when it has
 * none. Throws on a failed read.
 */
export const readChatGptSecretParameter = readSecureParameter;

/**
 * Returns a function that loads ChatGPT's client secret once and then remembers
 * it. It never throws; see oauth-parameter-loader.ts for what a failure and an
 * empty read do. A parameter that reads but holds nothing usable (empty, the
 * Terraform placeholder) counts as a success with ChatGPT's client unusable, and
 * says so on stderr: a secret written there later reaches only containers that
 * start after it.
 */
export function chatGptSecretLoader(
  parameterName: string | undefined,
  read: (name: string) => Promise<string | undefined> = (name) => readChatGptSecretParameter(name),
  now: () => number = Date.now,
): () => Promise<void> {
  return parameterLoader({
    parameterName,
    read,
    now,
    apply: setOAuthChatGptClientSecret,
    isUsable: () => oauthChatGptClientSecret() !== undefined,
    messages: {
      unusable: (name) =>
        `mcp: the ChatGPT client secret parameter ${name} holds no usable secret (empty or the placeholder); ChatGPT sign-in stays refused until the function restarts\n`,
      failed: (name, cause) =>
        `mcp: could not read the ChatGPT client secret parameter ${name} (${cause}); ChatGPT sign-in stays refused\n`,
    },
  });
}
