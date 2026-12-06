// Public API. Core exports carry no framework or platform imports.
export { createFreeAgentServer, selectTools, describeError, type FreeAgentServerOptions, type ToolCallEvent } from "./core/server.js";
export { ALL_TOOLS } from "./core/tools/index.js";
export type { ToolDefinition, ToolAnnotations } from "./core/tool.js";
export {
  FreeAgentClient,
  FreeAgentApiError,
  type AccessTokenSource,
  type FreeAgentClientOptions,
} from "./freeagent/client.js";
export { endpointsFor, type FreeAgentEnvironment } from "./freeagent/endpoints.js";
export { assertAllowedCompany, CompanyNotAllowedError, type CompanyIdentity } from "./freeagent/company.js";
export { refreshTokens, exchangeCode, FreeAgentOAuthError, type FreeAgentTokens } from "./freeagent/oauth.js";
export { KeyRing, KeyRingError, DecryptionError, type EncryptedValue } from "./crypto/keyring.js";
export { createLogger, redact, type Logger, type LogLevel } from "./logging/logger.js";
