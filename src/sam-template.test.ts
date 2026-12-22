import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

import {
  OAUTH_AUTHORIZATION_SERVER_PATH,
  OAUTH_AUTHORIZE_PATH,
  OAUTH_CALLBACK_PATH,
  OAUTH_PROTECTED_RESOURCE_PATH,
  OAUTH_TOKEN_PATH,
} from "./strings.js";

/**
 * Ties the SAM template's OAuth throttle buckets to the paths this server serves.
 *
 * The five sign-in routes have their own route keys and RouteSettings so a
 * flood on the MCP catch-all cannot 429 an operator's sign-in (cogDepot
 * api-check M1). Nothing else checks that wiring: `sam validate` sees a valid
 * template whether or not its paths match the handler, and a renamed path
 * constant would leave the throttled route on a path nothing calls while the
 * real one rode the catch-all again. A RouteSettings key with no matching route
 * fails the stage update outright. The template is read as text: it carries
 * CloudFormation tags (!Ref, !GetAtt) a plain YAML parser rejects.
 */

const TEMPLATE = readFileSync("infra/sam/template.yaml", "utf8").replace(/\r\n/g, "\n");

/** "METHOD /path" for every HttpApi event in the template. */
function eventRouteKeys(): string[] {
  const keys: string[] = [];
  for (const match of TEMPLATE.matchAll(
    /\n\s+Type: HttpApi\n\s+Properties:\n(?:\s+ApiId: [^\n]+\n)?\s+Path: (\S+)\n\s+Method: (\S+)/g,
  )) {
    keys.push(`${(match[2] ?? "").toUpperCase()} ${match[1] ?? ""}`);
  }
  return keys;
}

/** The RouteSettings keys, each with whether it sets both throttle limits. */
function routeSettings(): Map<string, boolean> {
  const block = /\n(\s+)RouteSettings:\n((?:\1\s+[^\n]*\n)+)/.exec(TEMPLATE);
  const settings = new Map<string, boolean>();
  if (!block) return settings;
  const body = block[2] ?? "";
  const entries = body.split(/\n(?=\s+"[A-Z]+ \/)/);
  for (const entry of entries) {
    const key = /"([A-Z]+ \/[^"]*)":/.exec(entry)?.[1];
    if (!key) continue;
    settings.set(key, /ThrottlingRateLimit: \d+/.test(entry) && /ThrottlingBurstLimit: \d+/.test(entry));
  }
  return settings;
}

describe("SAM template OAuth routes", () => {
  const oauthPaths = [
    OAUTH_PROTECTED_RESOURCE_PATH,
    OAUTH_AUTHORIZATION_SERVER_PATH,
    OAUTH_AUTHORIZE_PATH,
    OAUTH_TOKEN_PATH,
    OAUTH_CALLBACK_PATH,
  ];

  it("declares a route and a throttle bucket for every OAuth path the server serves", () => {
    const routes = eventRouteKeys();
    const settings = routeSettings();
    for (const path of oauthPaths) {
      const key = `ANY ${path}`;
      expect(routes, `no HttpApi event for ${key}`).toContain(key);
      expect(settings.get(key), `no throttled RouteSettings entry for ${key}`).toBe(true);
    }
  });

  it("has no RouteSettings entry for a route the template does not declare", () => {
    const routes = new Set(eventRouteKeys());
    const orphans = [...routeSettings().keys()].filter((key) => !routes.has(key));
    expect(orphans).toEqual([]);
  });

  it("reads the template it checks", () => {
    // Guards the two readers above: a layout change that made them return
    // nothing would otherwise pass the orphan check vacuously.
    expect(eventRouteKeys()).toEqual(expect.arrayContaining(["ANY /", "ANY /{proxy+}"]));
    expect(routeSettings().size).toBe(oauthPaths.length);
  });
});

describe("the public agent client id reaches the function", () => {
  // Without these, the relay's allowlist stays off in the deployment whatever
  // the code does: the variable is optional and an absent one is not an error.
  const WORKFLOW = readFileSync(".github/workflows/deploy.yml", "utf8").replace(/\r\n/g, "\n");
  const SSM_NAME = "/cogdepot/$STAGE/cognito_agent_public_client_id";

  it("declares OAuthPublicClientId as a plain String defaulting empty, so a stack deploys before the parameter exists", () => {
    expect(TEMPLATE).toMatch(/\n {2}OAuthPublicClientId:\n {4}Type: String\n {4}Default: ""\n/);
  });

  it("hands it to the function as COGDEPOT_OAUTH_PUBLIC_CLIENT_ID", () => {
    expect(TEMPLATE).toMatch(/\n\s+COGDEPOT_OAUTH_PUBLIC_CLIENT_ID: !Ref OAuthPublicClientId\n/);
  });

  it("reads it from each stage's SSM parameter in both deploy jobs, tolerating a missing one", () => {
    expect(WORKFLOW).toContain("STAGE: staging\n");
    expect(WORKFLOW).toContain("STAGE: production\n");
    expect(WORKFLOW.split(`--name "${SSM_NAME}"`)).toHaveLength(3);
    expect(WORKFLOW.split('OVERRIDES+=("OAuthPublicClientId=$PUBLIC_CLIENT_ID")')).toHaveLength(3);
    // A carried-forward value is dropped before the fresh one is added, so the
    // key never appears twice.
    expect(WORKFLOW.split("grep -v '^OAuthPublicClientId='")).toHaveLength(3);
    expect(WORKFLOW.split("grep -q ParameterNotFound ssm-error.txt")).toHaveLength(3);
  });
});

describe("the deploy log stays free of the account id", () => {
  const WORKFLOW = readFileSync(".github/workflows/deploy.yml", "utf8").replace(/\r\n/g, "\n");

  it("classifies a failed SSM read without printing the CLI's error, which names the account", () => {
    // An AccessDenied message carries the role and parameter ARNs, account id
    // included, and this repository's Actions logs are public. Two reads per job
    // (the public client's id and ChatGPT's), each with its own error file.
    for (const file of ["ssm-error.txt", "ssm-chatgpt-error.txt"]) {
      for (const line of WORKFLOW.split("\n").filter((l) => /\becho\b/.test(l))) {
        expect(line).not.toContain(file);
      }
      expect(WORKFLOW).not.toMatch(new RegExp(`cat ${file.replace(".", "\\.")}|head -c \\d+ ${file.replace(".", "\\.")}`));
      expect(WORKFLOW.split(`grep -q AccessDenied ${file}`)).toHaveLength(3);
    }
  });
});

describe("ChatGPT's own Cognito client reaches the function", () => {
  // Without these, ChatGPT is refused in the deployment whatever the code does:
  // the id is optional, and an absent one is not an error. And attaching a policy
  // that does not exist rolls the stack back, so everything below is conditional.
  const WORKFLOW = readFileSync(".github/workflows/deploy.yml", "utf8").replace(/\r\n/g, "\n");
  const ID_PARAM = "/cogdepot/$STAGE/cognito_agent_chatgpt_client_id";

  it("declares OAuthChatGptClientId as a plain String defaulting empty, so a stack deploys before the parameter exists", () => {
    expect(TEMPLATE).toMatch(/\n {2}OAuthChatGptClientId:\n {4}Type: String\n {4}Default: ""\n/);
    expect(TEMPLATE).toContain('HasChatGptClient: !Not [!Equals [!Ref OAuthChatGptClientId, ""]]');
  });

  it("hands the id to the function as COGDEPOT_OAUTH_CHATGPT_CLIENT_ID", () => {
    expect(TEMPLATE).toMatch(/\n\s+COGDEPOT_OAUTH_CHATGPT_CLIENT_ID: !Ref OAuthChatGptClientId\n/);
  });

  it("names the SecureString, not its value, and only when the client id is set", () => {
    expect(TEMPLATE).toMatch(
      /COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET_PARAM: !If\n\s+- HasChatGptClient\n\s+- !Sub \/cogdepot\/\$\{Stage\}\/cognito_agent_chatgpt_client_secret\n\s+- ""\n/,
    );
    // The value variable is for a local server; the template never sets it, and
    // no stack parameter carries the secret.
    expect(TEMPLATE).not.toMatch(/COGDEPOT_OAUTH_CHATGPT_CLIENT_SECRET:/);
    expect(TEMPLATE).not.toMatch(/\n {2}OAuthChatGptClientSecret/i);
  });

  it("attaches the secret's read policy only when the client id is set", () => {
    expect(TEMPLATE).toMatch(
      /- !If\n\s+- HasChatGptClient\n\s+- !Sub arn:\$\{AWS::Partition\}:iam::\$\{AWS::AccountId\}:policy\/cogdepot-mcp-\$\{Stage\}-chatgpt-client-secret-read\n\s+- !Ref AWS::NoValue\n/,
    );
  });

  it("reads the id from each stage's SSM parameter in both deploy jobs, with the public id's tolerance", () => {
    expect(WORKFLOW.split(`--name "${ID_PARAM}"`)).toHaveLength(3);
    expect(WORKFLOW.split('OVERRIDES+=("OAuthChatGptClientId=$CHATGPT_CLIENT_ID")')).toHaveLength(3);
    // A carried-forward value is dropped before the fresh one is added.
    expect(WORKFLOW.split("grep -v '^OAuthChatGptClientId='")).toHaveLength(3);
    expect(WORKFLOW.split("grep -q ParameterNotFound ssm-chatgpt-error.txt")).toHaveLength(3);
    expect(WORKFLOW.split("grep -q AccessDenied ssm-chatgpt-error.txt")).toHaveLength(3);
    expect(WORKFLOW.split("2>ssm-chatgpt-error.txt")).toHaveLength(3);
    const jobs = WORKFLOW.split(/\n {2}(?=staging:|production:)/).slice(1);
    for (const job of jobs) {
      const drop = job.indexOf("grep -v '^OAuthChatGptClientId='");
      expect(drop, job.slice(0, 12)).toBeGreaterThan(-1);
      expect(drop).toBeLessThan(job.indexOf('OVERRIDES+=("OAuthChatGptClientId='));
      expect(job.indexOf('OVERRIDES+=("OAuthChatGptClientId=')).toBeLessThan(job.indexOf("aws cloudformation deploy"));
    }
  });

  it("never reads the secret, and never puts a client id on a line that prints", () => {
    expect(WORKFLOW).not.toContain("cognito_agent_chatgpt_client_secret");
    expect(WORKFLOW).not.toMatch(/--with-decryption/);
    for (const line of WORKFLOW.split("\n").filter((l) => /\becho\b/.test(l))) {
      expect(line).not.toContain("$CHATGPT_CLIENT_ID");
      expect(line).not.toContain("$PUBLIC_CLIENT_ID");
    }
  });
});

describe("the OAuth relay's state key", () => {
  // Off by default, so a deploy before cogDepot's Terraform creates the read
  // policy attaches nothing that does not exist and the stack does not roll back.
  it("is a switch that defaults to disabled", () => {
    expect(TEMPLATE).toMatch(
      /\n {2}OAuthStateKey:\n {4}Type: String\n {4}Default: disabled\n {4}AllowedValues: \[disabled, enabled\]\n/,
    );
    expect(TEMPLATE).toContain("HasOAuthStateKey: !Equals [!Ref OAuthStateKey, enabled]");
  });

  it("attaches the read policy and names the parameter only when enabled, never the key itself", () => {
    expect(TEMPLATE).toMatch(
      /- !If\n\s+- HasOAuthStateKey\n\s+- !Sub arn:\$\{AWS::Partition\}:iam::\$\{AWS::AccountId\}:policy\/cogdepot-mcp-\$\{Stage\}-oauth-state-key-read\n\s+- !Ref AWS::NoValue\n/,
    );
    expect(TEMPLATE).toMatch(
      /COGDEPOT_OAUTH_STATE_KEY_PARAM: !If\n\s+- HasOAuthStateKey\n\s+- !Sub \/cogdepot\/\$\{Stage\}\/mcp_oauth_state_key\n\s+- ""\n/,
    );
    expect(TEMPLATE).not.toMatch(/COGDEPOT_OAUTH_STATE_KEY:/);
  });
});

describe("the deploy workflow turns the relay's state key switch on", () => {
  const WORKFLOW = readFileSync(".github/workflows/deploy.yml", "utf8").replace(/\r\n/g, "\n");

  it("passes OAuthStateKey=enabled in both jobs, dropping any carried-forward value first", () => {
    // Nothing else sets it, and a carried "disabled" would otherwise win.
    const drop = "grep -v '^OAuthStateKey='";
    const set = 'OVERRIDES+=("OAuthStateKey=enabled")';
    expect(WORKFLOW.split(set)).toHaveLength(3);
    expect(WORKFLOW.split(drop)).toHaveLength(3);
    const jobs = WORKFLOW.split(/\n {2}(?=staging:|production:)/).slice(1);
    expect(jobs.map((job) => job.slice(0, job.indexOf(":")))).toEqual(["staging", "production"]);
    for (const job of jobs) {
      expect(job.indexOf(drop), job.slice(0, 12)).toBeGreaterThan(-1);
      expect(job.indexOf(drop)).toBeLessThan(job.indexOf(set));
      expect(job.indexOf(set)).toBeLessThan(job.indexOf("aws cloudformation deploy"));
    }
  });
});
