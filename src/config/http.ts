import { z } from "zod";
import { KeyRing, KeyRingError } from "../crypto/keyring.js";
import type { FreeAgentEnvironment } from "../freeagent/endpoints.js";
import type { LogLevel } from "../logging/logger.js";
import { ConfigError } from "./errors.js";

/** Claude's hosted-app callback, verified against Anthropic's connector docs on 2026-12-06. */
export const CLAUDE_CALLBACK = "https://claude.ai/api/mcp/auth_callback";

type Env = Record<string, string | undefined>;

export interface HttpConfig {
  baseUrl: string;
  issuer: string;
  /** The MCP endpoint URL. Tokens are bound to it (audience). */
  resource: string;
  freeagent: {
    clientId: string;
    clientSecret: string;
    environment: FreeAgentEnvironment;
    allowedCompanyId: string;
    timeoutMs: number;
  };
  encryptionKeys: string;
  databaseUrl: string | undefined;
  /** PEM bundle that verifies the database's TLS certificate. */
  databaseCaCert: string | undefined;
  allowedRedirectUris: string[];
  allowedOrigins: string[];
  enableWriteTools: boolean;
  enableClientFacingWrites: boolean;
  auditRetentionDays: number;
  rateLimitPerMinute: number;
  cronSecret: string | undefined;
  maxClients: number;
  logLevel: LogLevel;
}

function isLoopback(url: URL): boolean {
  return url.hostname === "localhost" || url.hostname === "127.0.0.1" || url.hostname === "[::1]";
}

function parseUrl(value: string): URL | null {
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

const boolFlag = z.enum(["true", "false"]).default("false").transform((v) => v === "true");

const list = (value: string | undefined): string[] =>
  (value ?? "").split(",").map((v) => v.trim()).filter((v) => v !== "");

const schema = z
  .object({
    PUBLIC_BASE_URL: z.string({ error: "is required" }).min(1, "is required"),
    FREEAGENT_CLIENT_ID: z.string({ error: "is required" }).min(1, "is required"),
    FREEAGENT_CLIENT_SECRET: z.string({ error: "is required" }).min(1, "is required"),
    FREEAGENT_ENV: z.enum(["sandbox", "production"]).default("sandbox"),
    ALLOWED_FREEAGENT_COMPANY_ID: z
      .string({ error: "is required" })
      .regex(/^\d{1,20}$/, "must be the numeric FreeAgent company ID"),
    TOKEN_ENCRYPTION_KEYS: z.string({ error: "is required" }).min(1, "is required"),
    DATABASE_URL: z.string().optional(),
    DATABASE_CA_CERT: z.string().optional(),
    ALLOWED_REDIRECT_URIS: z.string().optional(),
    ALLOWED_ORIGINS: z.string().optional(),
    ENABLE_WRITE_TOOLS: boolFlag,
    ENABLE_CLIENT_FACING_WRITES: boolFlag,
    AUDIT_RETENTION_DAYS: z.coerce.number().int().min(1).max(3650).default(90),
    RATE_LIMIT_PER_MINUTE: z.coerce.number().int().min(1).max(120).default(60),
    FREEAGENT_TIMEOUT_MS: z.coerce.number().int().min(1000).max(25000).default(15000),
    MAX_CLIENTS: z.coerce.number().int().min(1).max(1000).default(50),
    CRON_SECRET: z.string().min(32, "must be at least 32 characters").optional(),
    LOG_LEVEL: z.enum(["debug", "info", "warn", "error"]).default("info"),
    VERCEL: z.string().optional(),
  });

/**
 * Parses and validates HTTP deployment settings. Throws ConfigError, naming
 * each bad variable without its value. `requireDatabase` is false only when
 * the caller supplies its own TokenStore.
 */
export function loadHttpConfig(env: Env, options: { requireDatabase: boolean }): HttpConfig {
  const parsed = schema.safeParse(env);
  const problems: string[] = [];
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      const name = issue.path.join(".");
      problems.push(
        `${name} ${issue.code === "invalid_value" ? `must be one of: ${issue.values.map(String).join(", ")}` : issue.code === "invalid_type" ? "is required" : issue.message}`,
      );
    }
    throw new ConfigError(problems);
  }
  const e = parsed.data;

  const base = parseUrl(e.PUBLIC_BASE_URL);
  if (!base || (base.protocol !== "https:" && !(base.protocol === "http:" && isLoopback(base)))) {
    problems.push("PUBLIC_BASE_URL must be an https:// URL (http:// only for localhost)");
  } else if (base.pathname !== "/" || base.search !== "" || base.hash !== "") {
    problems.push("PUBLIC_BASE_URL must be an origin with no path, such as https://books.example.com");
  }

  try {
    KeyRing.check(e.TOKEN_ENCRYPTION_KEYS);
  } catch (error) {
    if (error instanceof KeyRingError) problems.push(error.message);
    else throw error;
  }

  if (options.requireDatabase) {
    const db = e.DATABASE_URL ? parseUrl(e.DATABASE_URL) : null;
    if (!db || (db.protocol !== "postgres:" && db.protocol !== "postgresql:")) {
      problems.push("DATABASE_URL must be a postgres:// URL");
    } else if (!isLoopback(db) && db.searchParams.get("sslmode") !== "require" && db.searchParams.get("sslmode") !== "verify-full") {
      problems.push("DATABASE_URL must set sslmode=require (or verify-full) for a remote database");
    }
  }
  const caCert = normalisePem(e.DATABASE_CA_CERT);
  if (e.DATABASE_CA_CERT !== undefined && caCert === undefined) {
    problems.push("DATABASE_CA_CERT must be a PEM certificate");
  }

  const redirects = e.ALLOWED_REDIRECT_URIS === undefined ? [CLAUDE_CALLBACK] : list(e.ALLOWED_REDIRECT_URIS);
  if (redirects.length === 0) problems.push("ALLOWED_REDIRECT_URIS must list at least one URI");
  for (const [index, uri] of redirects.entries()) {
    const url = parseUrl(uri);
    if (!url || url.hash !== "" || (url.protocol !== "https:" && !(url.protocol === "http:" && isLoopback(url)))) {
      problems.push(`ALLOWED_REDIRECT_URIS entry ${index + 1} must be an https:// URL (or http:// loopback) with no fragment`);
    }
  }

  const origins = e.ALLOWED_ORIGINS === undefined ? ["https://claude.ai", "https://claude.com"] : list(e.ALLOWED_ORIGINS);
  for (const [index, origin] of origins.entries()) {
    const url = parseUrl(origin);
    if (url?.origin !== origin) problems.push(`ALLOWED_ORIGINS entry ${index + 1} must be a bare origin such as https://claude.ai`);
  }

  if (e.VERCEL && !e.CRON_SECRET) problems.push("CRON_SECRET is required on Vercel (at least 32 characters)");

  if (problems.length > 0 || !base) throw new ConfigError(problems);

  const baseUrl = base.origin;
  return {
    baseUrl,
    issuer: baseUrl,
    resource: `${baseUrl}/mcp`,
    freeagent: {
      clientId: e.FREEAGENT_CLIENT_ID,
      clientSecret: e.FREEAGENT_CLIENT_SECRET,
      environment: e.FREEAGENT_ENV,
      allowedCompanyId: e.ALLOWED_FREEAGENT_COMPANY_ID,
      timeoutMs: e.FREEAGENT_TIMEOUT_MS,
    },
    encryptionKeys: e.TOKEN_ENCRYPTION_KEYS,
    databaseUrl: e.DATABASE_URL,
    databaseCaCert: caCert,
    allowedRedirectUris: redirects,
    allowedOrigins: [...new Set([baseUrl, ...origins])],
    enableWriteTools: e.ENABLE_WRITE_TOOLS,
    enableClientFacingWrites: e.ENABLE_WRITE_TOOLS && e.ENABLE_CLIENT_FACING_WRITES,
    auditRetentionDays: e.AUDIT_RETENTION_DAYS,
    rateLimitPerMinute: e.RATE_LIMIT_PER_MINUTE,
    cronSecret: e.CRON_SECRET,
    maxClients: e.MAX_CLIENTS,
    logLevel: e.LOG_LEVEL,
  };
}

/** Accepts a PEM with real or escaped (`\\n`) line breaks, as dashboards often store it. */
export function normalisePem(value: string | undefined): string | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const pem = value.replace(/\\n/g, "\n").trim();
  return /^-----BEGIN CERTIFICATE-----\n[\s\S]+\n-----END CERTIFICATE-----$/.test(pem) ? `${pem}\n` : undefined;
}
