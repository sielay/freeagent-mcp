import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { LocalConfig } from "../config/env.js";
import { createFreeAgentServer } from "../core/server.js";
import { KeyRing } from "../crypto/keyring.js";
import { FreeAgentClient } from "../freeagent/client.js";
import { assertAllowedCompany, CompanyNotAllowedError } from "../freeagent/company.js";
import type { FreeAgentOAuthOptions, FreeAgentTokens } from "../freeagent/oauth.js";
import type { Logger } from "../logging/logger.js";
import { TokenFile, TokenFileError } from "../store/token-file.js";
import { LocalTokenSource } from "./token-source.js";

export interface LocalRuntime {
  client: FreeAgentClient;
  tokenFile: TokenFile | undefined;
}

/** Builds the FreeAgent client for stdio and checks the company before any tool runs. */
export async function prepareLocalRuntime(
  config: LocalConfig,
  options: { fetch?: typeof fetch; now?: () => number } = {},
): Promise<LocalRuntime> {
  const oauth: FreeAgentOAuthOptions = {
    environment: config.freeagent.environment,
    clientId: config.freeagent.clientId,
    clientSecret: config.freeagent.clientSecret,
    timeoutMs: config.freeagent.timeoutMs,
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.now ? { now: options.now } : {}),
  };
  let initial: FreeAgentTokens;
  let tokenFile: TokenFile | undefined;
  if (config.tokens.mode === "env") {
    initial = {
      accessToken: config.tokens.accessToken ?? "",
      refreshToken: config.tokens.refreshToken,
      // Unknown expiry: treat a supplied access token as fresh for 30 minutes.
      accessExpiresAt: config.tokens.accessToken ? (options.now ?? Date.now)() + 30 * 60 * 1000 : 0,
    };
  } else {
    tokenFile = new TokenFile(config.tokens.path, await KeyRing.parse(config.encryptionKeys));
    const stored = await tokenFile.read(config.freeagent.environment, config.freeagent.allowedCompanyId);
    if (!stored) {
      throw new TokenFileError(`No FreeAgent tokens at ${config.tokens.path}. Run: npx @sielay/freeagent-mcp login`);
    }
    initial = stored;
  }
  const file = tokenFile;
  const source = new LocalTokenSource({
    oauth,
    initial,
    ...(file
      ? { persist: (t: FreeAgentTokens) => file.write(config.freeagent.environment, config.freeagent.allowedCompanyId, t) }
      : {}),
    ...(options.now ? { now: options.now } : {}),
  });
  const client = new FreeAgentClient({
    environment: config.freeagent.environment,
    tokens: source,
    timeoutMs: config.freeagent.timeoutMs,
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
  try {
    await assertAllowedCompany(client, config.freeagent.allowedCompanyId);
  } catch (error) {
    if (error instanceof CompanyNotAllowedError) await file?.delete();
    throw error;
  }
  return { client, tokenFile: file };
}

export async function runStdio(config: LocalConfig, logger: Logger): Promise<void> {
  const { client } = await prepareLocalRuntime(config);
  const server = createFreeAgentServer({
    client,
    enableWriteTools: config.enableWriteTools,
    enableClientFacingWrites: config.enableClientFacingWrites,
    logger,
  });
  await server.connect(new StdioServerTransport());
  logger.info("stdio server ready", { environment: config.freeagent.environment });
}
