import { z } from "zod";

/** Calendar date, `YYYY-MM-DD`, that exists. */
export const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, "Use YYYY-MM-DD")
  .refine((value) => {
    const date = new Date(`${value}T00:00:00Z`);
    return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
  }, "Not a real calendar date");

export const freeAgentId = z
  .string()
  .regex(/^\d{1,20}$/, "Use the numeric FreeAgent ID shown in earlier results");

export const limit = z
  .number()
  .int()
  .min(1)
  .max(200)
  .default(50)
  .describe("Maximum rows to return (1–200, default 50).");

export const cursor = z
  .string()
  .max(200)
  .regex(/^[A-Za-z0-9_-]+$/)
  .describe("Opaque cursor from a previous call's next_cursor line.");

/** Rejects ranges where `from` is after `to`. Compare as strings: YYYY-MM-DD sorts correctly. */
export function fromBeforeTo(value: { from?: string | undefined; to?: string | undefined }): boolean {
  return value.from === undefined || value.to === undefined || value.from <= value.to;
}

/** At most one year, as FreeAgent requires for profit and loss. */
export function withinOneYear(value: { from?: string | undefined; to?: string | undefined }): boolean {
  if (value.from === undefined || value.to === undefined) return true;
  const from = new Date(`${value.from}T00:00:00Z`);
  const limit = new Date(Date.UTC(from.getUTCFullYear() + 1, from.getUTCMonth(), from.getUTCDate()));
  return new Date(`${value.to}T00:00:00Z`) < limit;
}

export const dateRange = {
  from: isoDate.optional().describe("First date, YYYY-MM-DD."),
  to: isoDate.optional().describe("Last date, YYYY-MM-DD."),
};
