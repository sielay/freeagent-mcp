import { randomBytes, toBase64Url } from "../crypto/encoding.js";
import { FreeAgentClient, FreeAgentApiError } from "../freeagent/client.js";
import { CompanyNotAllowedError, fetchCompanyIdentity, type CompanyIdentity } from "../freeagent/company.js";
import type { FreeAgentEnvironment } from "../freeagent/endpoints.js";
import { buildAuthorizeUrl, exchangeCode, type FreeAgentOAuthOptions } from "../freeagent/oauth.js";
import type { TokenFile } from "../store/token-file.js";

export interface LoginDependencies {
  oauth: FreeAgentOAuthOptions;
  environment: FreeAgentEnvironment;
  port: number;
  /** Set for a normal login. Omit with `discover: true`. */
  allowedCompanyId?: string;
  discover: boolean;
  tokenFile?: TokenFile;
  /** Waits for FreeAgent's redirect and returns the code after checking `state`. */
  waitForCode: (redirectUri: string, state: string) => Promise<string>;
  openUrl: (url: string) => void;
  print: (line: string) => void;
}

/**
 * Runs the local FreeAgent OAuth flow. In discover mode it prints the
 * company ID and discards the tokens. Otherwise it stores tokens only when
 * the company matches the allowlist.
 */
export async function runLogin(deps: LoginDependencies): Promise<CompanyIdentity> {
  const state = toBase64Url(randomBytes(32));
  const redirectUri = `http://127.0.0.1:${deps.port}/callback`;
  const url = buildAuthorizeUrl(deps.environment, deps.oauth.clientId, redirectUri, state);
  deps.print(`Open this address to approve access in FreeAgent (${deps.environment}):\n${url}`);
  deps.openUrl(url);
  const code = await deps.waitForCode(redirectUri, state);
  const tokens = await exchangeCode(deps.oauth, code, redirectUri);

  const client = new FreeAgentClient({
    environment: deps.environment,
    timeoutMs: deps.oauth.timeoutMs,
    ...(deps.oauth.fetch ? { fetch: deps.oauth.fetch } : {}),
    tokens: {
      getAccessToken: () => Promise.resolve(tokens.accessToken),
      refreshAfterRejection: () => Promise.reject(new FreeAgentApiError("unauthorized", 401)),
    },
  });
  const company = await fetchCompanyIdentity(client);

  if (deps.discover) {
    deps.print(
      `Company: ${company.name}\nALLOWED_FREEAGENT_COMPANY_ID=${company.id}\nThe tokens from this check were discarded. Set the variable, then run login again.`,
    );
    return company;
  }
  if (deps.allowedCompanyId === undefined || company.id !== deps.allowedCompanyId) {
    throw new CompanyNotAllowedError();
  }
  if (!deps.tokenFile) throw new Error("No token file configured");
  await deps.tokenFile.write(deps.environment, company.id, tokens);
  deps.print(`Saved encrypted tokens for ${company.name} to ${deps.tokenFile.path}`);
  return company;
}
