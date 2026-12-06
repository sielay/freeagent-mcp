export type FreeAgentEnvironment = "sandbox" | "production";

export interface FreeAgentEndpoints {
  apiBase: string;
  authorizeUrl: string;
  tokenUrl: string;
}

const ENDPOINTS: Record<FreeAgentEnvironment, FreeAgentEndpoints> = {
  sandbox: {
    apiBase: "https://api.sandbox.freeagent.com/v2",
    authorizeUrl: "https://api.sandbox.freeagent.com/v2/approve_app",
    tokenUrl: "https://api.sandbox.freeagent.com/v2/token_endpoint",
  },
  production: {
    apiBase: "https://api.freeagent.com/v2",
    authorizeUrl: "https://api.freeagent.com/v2/approve_app",
    tokenUrl: "https://api.freeagent.com/v2/token_endpoint",
  },
};

export function endpointsFor(environment: FreeAgentEnvironment): FreeAgentEndpoints {
  return ENDPOINTS[environment];
}

export const USER_AGENT = "freeagent-mcp (+https://www.npmjs.com/package/@sielay/freeagent-mcp)";
