/**
 * Structured logger with a redactor in front of every sink.
 *
 * Rule: logs never carry tokens, auth headers, secrets, or financial
 * payloads. Callers pass small, known fields; the redactor is the backstop.
 */

export type LogLevel = "debug" | "info" | "warn" | "error";
export type LogFields = Record<string, unknown>;
export type LogSink = (line: string) => void;

export interface Logger {
  debug(message: string, fields?: LogFields): void;
  info(message: string, fields?: LogFields): void;
  warn(message: string, fields?: LogFields): void;
  error(message: string, fields?: LogFields): void;
}

const LEVELS: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 };

const SENSITIVE_KEY =
  /token|secret|authorization|auth_header|password|passphrase|cookie|code|key|verifier|challenge|amount|balance|total|body|payload|iban|sort_code|account_number/i;

const SENSITIVE_VALUE = [
  /Bearer\s+\S+/gi,
  /Basic\s+[A-Za-z0-9+/=]+/gi,
  /\bfam_(?:at|rt|ac)_[A-Za-z0-9_-]+/g,
  /\bv\d+:[A-Za-z0-9+/_-]{40,}={0,2}/g,
];

const MAX_STRING = 300;
const MAX_DEPTH = 4;

export const REDACTED = "[redacted]";

export function redact(value: unknown, depth = 0): unknown {
  if (depth > MAX_DEPTH) return "[depth]";
  if (typeof value === "string") {
    let out = value;
    for (const pattern of SENSITIVE_VALUE) out = out.replace(pattern, REDACTED);
    return out.length > MAX_STRING ? `${out.slice(0, MAX_STRING)}…` : out;
  }
  if (value === null || typeof value !== "object") return value;
  if (value instanceof Error) {
    return { name: value.name, message: redact(value.message, depth + 1) };
  }
  if (Array.isArray(value)) return value.slice(0, 20).map((v) => redact(v, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    out[k] = SENSITIVE_KEY.test(k) && !SAFE_KEYS.has(k) ? REDACTED : redact(v, depth + 1);
  }
  return out;
}

/** Field names that match the sensitive pattern but carry no secrets. */
const SAFE_KEYS = new Set(["status_code", "error_code", "key_version", "token_family_id"]);

export function createLogger(options: { level?: LogLevel; sink?: LogSink } = {}): Logger {
  const min = LEVELS[options.level ?? "info"];
  const sink: LogSink =
    options.sink ??
    ((line) => {
      // stderr only: stdout carries the MCP protocol in stdio mode.
      process.stderr.write(`${line}\n`);
    });
  const emit = (level: LogLevel, message: string, fields?: LogFields): void => {
    if (LEVELS[level] < min) return;
    const record = {
      time: new Date().toISOString(),
      level,
      msg: redact(message),
      ...(fields ? (redact(fields) as LogFields) : {}),
    };
    sink(JSON.stringify(record));
  };
  return {
    debug: (m, f) => { emit("debug", m, f); },
    info: (m, f) => { emit("info", m, f); },
    warn: (m, f) => { emit("warn", m, f); },
    error: (m, f) => { emit("error", m, f); },
  };
}

export const silentLogger: Logger = {
  debug: () => undefined,
  info: () => undefined,
  warn: () => undefined,
  error: () => undefined,
};
