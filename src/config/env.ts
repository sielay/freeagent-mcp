import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { FreeAgentEnvironment } from "../freeagent/endpoints.js";
import type { LogLevel } from "../logging/logger.js";

/**
 * Fail-closed configuration. Any missing or invalid variable stops start-up
 * with a message that names the variable and never echoes its value.
 */

export class ConfigError extends Error {
  override name = "ConfigError";
  constructor(readonly problems: string[]) {
    super(`Invalid configuration, refusing to start:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  }
}

type Env = Record<string, string | undefined>;

const boolFlag = z.enum(["true", "false"]).default("false").transform((v) => v === "true");

const common = {
  FREEAGENT_CLIENT_ID: z.string().min(1, "is required"),
  FREEAGENT_CLIENT_SECRET: z.string().min(1, "is required"),
  FREEAGENT_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
  ALLOWED_FREEAGENT_COMPANY_ID: z
    .string({ error: "is required" })
    .regex(/^\d{1,20}$/, "must be the numeric FreeAgent company ID (run `login --discover`)"),
  FREEAGENT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(60000).default(15000),
  ENABLE_WRITE_TOOLS: boolFlag,
  ENABLE_CLIENT_FACING_WRITES: boolFlag,
  LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
};

const localSchema = z
  .object({
    ...common,
    TOKEN_ENCRYPTION_KEYS: z.string().optional(),
    FREEAGENT_ACCESS_TOKEN: z.string().min(1).optional(),
    FREEAGENT_REFRESH_TOKEN: z.string().min(1).optional(),
    FREEAGENT_TOKEN_FILE: z.string().min(1).optional(),
    FREEAGENT_LOCAL_PORT: z.coerce.number().int().min(1024).max(65535).default(53682),
  })
  .superRefine((env, ctx) => {
    if (env.FREEAGENT_ACCESS_TOKEN && !env.FREEAGENT_REFRESH_TOKEN) {
      ctx.addIssue({
        code: "custom",
        path: ["FREEAGENT_REFRESH_TOKEN"],
        message: "is required when FREEAGENT_ACCESS_TOKEN is set",
      });
    }
    if (!env.FREEAGENT_REFRESH_TOKEN && !env.TOKEN_ENCRYPTION_KEYS) {
      ctx.addIssue({
        code: "custom",
        path: ["TOKEN_ENCRYPTION_KEYS"],
        message: "is required for the encrypted token file (or set FREEAGENT_REFRESH_TOKEN)",
      });
    }
  });

export interface CommonConfig {
  freeagent: {
    clientId: string;
    clientSecret: string;
    environment: FreeAgentEnvironment;
    allowedCompanyId: string;
    timeoutMs: number;
  };
  enableWriteTools: boolean;
  enableClientFacingWrites: boolean;
  logLevel: LogLevel;
}

export interface LocalConfig extends CommonConfig {
  /** Raw key ring value; parsed by KeyRing.parse. */
  encryptionKeys: string | undefined;
  tokens:
    | { mode: "env"; accessToken: string | undefined; refreshToken: string }
    | { mode: "file"; path: string };
  tokenFilePath: string;
  localPort: number;
}

export function defaultTokenFilePath(env: Env): string {
  const base = env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config");
  return join(base, "freeagent-mcp", "tokens.enc");
}

function fail(error: z.ZodError): never {
  const problems = error.issues.map((issue) => {
    const name = issue.path.join(".") || "environment";
    // zod messages describe the rule, not the input value.
    const message = issue.code === "invalid_value" || issue.code === "invalid_type"
      ? describeInvalid(issue)
      : issue.message;
    return `${name} ${message}`;
  });
  throw new ConfigError(problems);
}

function describeInvalid(issue: z.core.$ZodIssue): string {
  if (issue.code === "invalid_value") {
    return `must be one of: ${issue.values.map(String).join(", ")}`;
  }
  return issue.message === "is required" ? issue.message : "is required";
}

export function loadLocalConfig(env: Env = process.env): LocalConfig {
  const parsed = localSchema.safeParse(env);
  if (!parsed.success) fail(parsed.error);
  const e = parsed.data;
  const tokenFilePath = e.FREEAGENT_TOKEN_FILE ?? defaultTokenFilePath(env);
  return {
    freeagent: {
      clientId: e.FREEAGENT_CLIENT_ID,
      clientSecret: e.FREEAGENT_CLIENT_SECRET,
      environment: e.FREEAGENT_ENV,
      allowedCompanyId: e.ALLOWED_FREEAGENT_COMPANY_ID,
      timeoutMs: e.FREEAGENT_TIMEOUT_MS,
    },
    enableWriteTools: e.ENABLE_WRITE_TOOLS,
    enableClientFacingWrites: e.ENABLE_WRITE_TOOLS && e.ENABLE_CLIENT_FACING_WRITES,
    logLevel: e.LOG_LEVEL,
    encryptionKeys: e.TOKEN_ENCRYPTION_KEYS,
    tokens: e.FREEAGENT_REFRESH_TOKEN
      ? { mode: "env", accessToken: e.FREEAGENT_ACCESS_TOKEN, refreshToken: e.FREEAGENT_REFRESH_TOKEN }
      : { mode: "file", path: tokenFilePath },
    tokenFilePath,
    localPort: e.FREEAGENT_LOCAL_PORT,
  };
}

/** Subset needed by `login --discover`, which has no allowed company yet. */
export function loadDiscoveryConfig(env: Env = process.env): Omit<CommonConfig, "freeagent"> & {
  freeagent: Omit<CommonConfig["freeagent"], "allowedCompanyId">;
  localPort: number;
} {
  const schema = z.object({
    FREEAGENT_CLIENT_ID: common.FREEAGENT_CLIENT_ID,
    FREEAGENT_CLIENT_SECRET: common.FREEAGENT_CLIENT_SECRET,
    FREEAGENT_ENV: common.FREEAGENT_ENV,
    FREEAGENT_TIMEOUT_MS: common.FREEAGENT_TIMEOUT_MS,
    LOG_LEVEL: common.LOG_LEVEL,
    FREEAGENT_LOCAL_PORT: z.coerce.number().int().min(1024).max(65535).default(53682),
  });
  const parsed = schema.safeParse(env);
  if (!parsed.success) fail(parsed.error);
  const e = parsed.data;
  return {
    freeagent: {
      clientId: e.FREEAGENT_CLIENT_ID,
      clientSecret: e.FREEAGENT_CLIENT_SECRET,
      environment: e.FREEAGENT_ENV,
      timeoutMs: e.FREEAGENT_TIMEOUT_MS,
    },
    enableWriteTools: false,
    enableClientFacingWrites: false,
    logLevel: e.LOG_LEVEL,
    localPort: e.FREEAGENT_LOCAL_PORT,
  };
}
