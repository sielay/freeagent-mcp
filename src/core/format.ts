/**
 * Compact, token-efficient text output: a summary line, a header, then one
 * pipe-separated row per item. Money stays as decimal strings; sums use
 * integer arithmetic, never floats.
 */

const SCALE_DIGITS = 4;
const SCALE = 10n ** BigInt(SCALE_DIGITS);

/** Parses a FreeAgent decimal string. Returns null for anything else. */
export function parseDecimal(value: unknown): bigint | null {
  if (typeof value === "number" && Number.isFinite(value)) value = String(value);
  if (typeof value !== "string") return null;
  const match = /^(-)?(\d{1,15})(?:\.(\d{1,12}))?$/.exec(value.trim());
  if (!match?.[2]) return null;
  const fraction = (match[3] ?? "").padEnd(SCALE_DIGITS, "0").slice(0, SCALE_DIGITS);
  const magnitude = BigInt(match[2]) * SCALE + BigInt(fraction);
  return match[1] ? -magnitude : magnitude;
}

export function formatDecimal(value: bigint): string {
  const negative = value < 0n;
  const abs = negative ? -value : value;
  const whole = abs / SCALE;
  let fraction = (abs % SCALE).toString().padStart(SCALE_DIGITS, "0");
  while (fraction.length > 2 && fraction.endsWith("0")) fraction = fraction.slice(0, -1);
  return `${negative ? "-" : ""}${whole.toString()}.${fraction}`;
}

export function sumDecimals(values: unknown[]): bigint {
  let total = 0n;
  for (const v of values) total += parseDecimal(v) ?? 0n;
  return total;
}

/** Makes one table cell safe: no newlines, no pipes, no control characters, bounded length. */
export function cell(value: unknown, max = 80): string {
  if (value === undefined || value === null || value === "") return "-";
  let text: string;
  if (typeof value === "string") text = value;
  else if (typeof value === "number" || typeof value === "boolean" || typeof value === "bigint") {
    text = String(value);
  } else return "-";
  // eslint-disable-next-line no-control-regex
  text = text.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/\|/g, "/").trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}

export function table(columns: string[], rows: unknown[][]): string {
  const lines = [columns.join(" | ")];
  for (const row of rows) lines.push(row.map((v) => cell(v)).join(" | "));
  return lines.join("\n");
}

/** Last numeric path segment of a FreeAgent resource URL. */
export function idFromUrl(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  const match = /\/(\d{1,20})\/?$/.exec(url);
  return match?.[1];
}

export function plural(count: number, singular: string, pluralForm = `${singular}s`): string {
  return `${count} ${count === 1 ? singular : pluralForm}`;
}

export function output(parts: (string | undefined)[]): string {
  return parts.filter((p): p is string => p !== undefined && p !== "").join("\n");
}

/** Sums a money field per currency. Never adds amounts in different currencies. */
export function totalsByCurrency<T>(items: T[], value: (item: T) => unknown, currency: (item: T) => unknown): string {
  const sums = new Map<string, bigint>();
  for (const item of items) {
    const amount = parseDecimal(value(item));
    if (amount === null) continue;
    const code = typeof currency(item) === "string" ? (currency(item) as string) : "?";
    sums.set(code, (sums.get(code) ?? 0n) + amount);
  }
  if (sums.size === 0) return "0.00";
  return [...sums.entries()].map(([code, sum]) => `${code} ${formatDecimal(sum)}`).join(", ");
}

/** Reads a nested field from an unknown FreeAgent object. */
export function field(object: unknown, ...path: string[]): unknown {
  let current: unknown = object;
  for (const key of path) {
    if (current === null || typeof current !== "object") return undefined;
    current = (current as Record<string, unknown>)[key];
  }
  return current;
}

/** Reads an array field, or an empty array. */
export function arrayField(object: unknown, ...path: string[]): unknown[] {
  const value = field(object, ...path);
  return Array.isArray(value) ? value : [];
}

/** `key: value` lines for the fields that are present. */
export function details(object: unknown, fields: [key: string, label: string][]): string[] {
  return fields
    .filter(([key]) => {
      const v = field(object, key);
      return v !== undefined && v !== null && v !== "";
    })
    .map(([key, label]) => `${label}: ${cell(field(object, key), 200)}`);
}

export function contactName(contact: unknown): string | undefined {
  const org = field(contact, "organisation_name");
  if (typeof org === "string" && org.trim() !== "") return org;
  const name = [field(contact, "first_name"), field(contact, "last_name")].filter((p) => typeof p === "string" && p !== "").join(" ");
  return name === "" ? undefined : name;
}

export function moreLine(nextCursor: string | undefined, scanCapped = false): string | undefined {
  if (!nextCursor) return undefined;
  return scanCapped ? `Scanned 10 pages without filling the limit. next_cursor: ${nextCursor}` : `next_cursor: ${nextCursor}`;
}
