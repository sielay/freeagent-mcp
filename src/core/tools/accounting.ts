import { z } from "zod";
import { arrayField, cell, field, formatDecimal, output, parseDecimal, plural, sumDecimals, table } from "../format.js";
import { fromBeforeTo, isoDate, withinOneYear } from "../schemas.js";
import { readTool } from "../tool.js";

const CATEGORY_GROUPS = {
  admin_expenses: "admin_expenses_categories",
  cost_of_sales: "cost_of_sales_categories",
  income: "income_categories",
  general: "general_categories",
} as const;

export const listCategories = readTool({
  name: "list_categories",
  title: "Accounting categories",
  description:
    "List the chart of accounts: nominal code, name, group, and whether it is allowable for tax. Other tools show categories by nominal code.",
  inputSchema: z
    .object({
      group: z.enum(["admin_expenses", "cost_of_sales", "income", "general"]).optional().describe("Only this group."),
      include_sub_accounts: z.boolean().default(false).describe("Include sub-accounts such as 602-1."),
    })
    .strict(),
  handler: async (args, { client }) => {
    const body = await client.get("/categories", { sub_accounts: args.include_sub_accounts ? "true" : undefined });
    const groups = args.group ? [args.group] : (Object.keys(CATEGORY_GROUPS) as (keyof typeof CATEGORY_GROUPS)[]);
    const rows: unknown[][] = [];
    for (const group of groups) {
      for (const c of arrayField(body, CATEGORY_GROUPS[group])) {
        const allowable = field(c, "allowable_for_tax");
        rows.push([field(c, "nominal_code"), field(c, "description"), group, allowable === undefined ? undefined : allowable === true ? "yes" : "no"]);
      }
    }
    return output([`${plural(rows.length, "category", "categories")}${args.group ? ` in ${args.group}` : ""}.`, table(["code", "name", "group", "allowable for tax"], rows)]);
  },
});

export const getProfitAndLoss = readTool({
  name: "get_profit_and_loss",
  title: "Profit and loss",
  description:
    "Get the profit and loss summary: income, expenses, operating profit, deductions, and retained profit. Give from and to (at most 12 months), or an accounting_period such as 2025/26. With neither, returns the current accounting year to date.",
  inputSchema: z
    .object({
      from: isoDate.optional().describe("First date, YYYY-MM-DD."),
      to: isoDate.optional().describe("Last date, YYYY-MM-DD."),
      accounting_period: z.string().regex(/^\d{4}\/\d{2}$/, "Use the form 2025/26").optional().describe("Accounting year, such as 2025/26."),
    })
    .strict()
    .refine(fromBeforeTo, { error: "`from` must be on or before `to`", path: ["from"] })
    .refine(withinOneYear, { error: "FreeAgent allows at most 12 months", path: ["to"] })
    .refine((v) => v.accounting_period === undefined || (v.from === undefined && v.to === undefined), {
      error: "Give either accounting_period or from and to, not both",
      path: ["accounting_period"],
    }),
  handler: async (args, { client }) => {
    const pnl = field(
      await client.get("/accounting/profit_and_loss/summary", { from_date: args.from, to_date: args.to, accounting_period: args.accounting_period }),
      "profit_and_loss_summary",
    );
    const less = arrayField(pnl, "less");
    const line = (label: string, key: string): string => `${label}: ${cell(field(pnl, key))}`;
    return output([
      `Profit and loss, ${cell(field(pnl, "from"))} to ${cell(field(pnl, "to"))}: operating profit ${cell(field(pnl, "operating_profit"))}, retained profit ${cell(field(pnl, "retained_profit"))}.`,
      line("Income", "income"),
      line("Expenses", "expenses"),
      line("Operating profit", "operating_profit"),
      ...less.map((l) => `Less ${cell(field(l, "title"))}: ${cell(field(l, "total"))}`),
      line("Retained profit", "retained_profit"),
      line("Retained profit brought forward", "retained_profit_brought_forward"),
      line("Retained profit carried forward", "retained_profit_carried_forward"),
    ]);
  },
});

const BALANCE_SECTIONS: [key: string, label: string][] = [
  ["capital_assets", "capital assets"],
  ["current_assets", "current assets"],
  ["current_liabilities", "current liabilities"],
  ["owners_equity", "owners' equity"],
];

/**
 * States a balance-sheet total in plain words. FreeAgent reports totals
 * debit-positive, so equity-side figures flip sign: a debit equity total
 * is a deficit.
 */
function describeBalance(value: unknown, creditSide: boolean, positive: string, negative: string): string {
  const parsed = parseDecimal(value);
  if (parsed === null) return `${positive} unknown`;
  const natural = creditSide ? -parsed : parsed;
  return natural < 0n ? `${negative} ${formatDecimal(-natural)}` : `${positive} ${formatDecimal(natural)}`;
}

export const getBalanceSheet = readTool({
  name: "get_balance_sheet",
  title: "Balance sheet",
  description: "Get the balance sheet as at a date (default today): assets, liabilities, and owners' equity by account.",
  inputSchema: z.object({ as_at: isoDate.optional().describe("Balance sheet date, YYYY-MM-DD.") }).strict(),
  handler: async (args, { client }) => {
    const bs = field(await client.get("/accounting/balance_sheet", { as_at_date: args.as_at }), "balance_sheet");
    const rows: unknown[][] = [];
    for (const [key, label] of BALANCE_SECTIONS) {
      for (const a of arrayField(bs, key, "accounts")) rows.push([label, field(a, "nominal_code"), field(a, "name"), field(a, "total_debit_value")]);
    }
    const currency = cell(field(bs, "currency"));
    return output([
      `Balance sheet as at ${cell(field(bs, "as_at_date") ?? args.as_at)} (${currency}): ${describeBalance(field(bs, "total_assets"), false, "net assets", "net liabilities")}, ${describeBalance(field(bs, "net_current_assets"), false, "net current assets", "net current liabilities")}, ${describeBalance(field(bs, "total_owners_equity"), true, "equity", "equity deficit")}.`,
      `Capital assets net book value: ${cell(field(bs, "capital_assets", "net_book_value"))}`,
      `Retained earnings: ${describeBalance(field(bs, "owners_equity", "retained_profit"), true, "retained profit", "accumulated losses")}`,
      "The summary above uses plain signs. In the account rows below, values are debit-positive: credits (liabilities, equity) show as negative.",
      rows.length > 0 ? table(["section", "code", "account", "value"], rows) : undefined,
    ]);
  },
});

export const getTrialBalance = readTool({
  name: "get_trial_balance",
  title: "Trial balance",
  description: "Get the trial balance for a period: every account's total. Hides zero balances unless asked.",
  inputSchema: z
    .object({
      from: isoDate.optional().describe("First date, YYYY-MM-DD."),
      to: isoDate.optional().describe("Last date, YYYY-MM-DD. Alone, it means the period containing this date."),
      include_zero: z.boolean().default(false).describe("Include accounts with a zero total."),
    })
    .strict()
    .refine(fromBeforeTo, { error: "`from` must be on or before `to`", path: ["from"] }),
  handler: async (args, { client }) => {
    const items = arrayField(await client.get("/accounting/trial_balance/summary", { from_date: args.from, to_date: args.to }), "trial_balance_summary");
    // FreeAgent advises display_nominal_code; its docs also show a stray "display_nominal_code:" key.
    const code = (i: unknown): unknown => field(i, "display_nominal_code") ?? field(i, "display_nominal_code:") ?? field(i, "nominal_code");
    const shown = args.include_zero ? items : items.filter((i) => (parseDecimal(field(i, "total")) ?? 0n) !== 0n);
    const net = sumDecimals(items.map((i) => field(i, "total")));
    return output([
      `Trial balance${args.from || args.to ? `, ${args.from ?? "period start"} to ${args.to ?? "today"}` : ""}: ${plural(shown.length, "account")} shown of ${items.length}. Net of all totals ${formatDecimal(net)} (0.00 when balanced).`,
      shown.length > 0 ? table(["code", "account", "total"], shown.map((i) => [code(i), field(i, "name"), field(i, "total")])) : undefined,
    ]);
  },
});

function paymentsText(r: unknown): string {
  const payments = arrayField(r, "payments");
  if (payments.length === 0) return "-";
  return payments.map((p) => `${cell(field(p, "amount_due"))} due ${cell(field(p, "due_on"))}${field(p, "status") ? ` (${cell(field(p, "status"))})` : ""}`).join("; ");
}

export const listVatReturns = readTool({
  name: "list_vat_returns",
  title: "VAT returns",
  description: "List VAT returns with their periods, filing status, filing deadline, and payments.",
  inputSchema: z
    .object({
      status: z.enum(["unfiled", "pending", "rejected", "filed", "marked_as_filed"]).optional().describe("Only returns with this filing status."),
    })
    .strict(),
  handler: async (args, { client }) => {
    const all = arrayField(await client.get("/vat_returns"), "vat_returns");
    const returns = args.status ? all.filter((r) => field(r, "filing_status") === args.status) : all;
    const unfiled = all.filter((r) => field(r, "filing_status") === "unfiled").length;
    return output([
      `${plural(returns.length, "VAT return")}${args.status ? ` (${args.status})` : ""}. ${unfiled} unfiled in total.`,
      returns.length > 0
        ? table(
            ["period start", "period end", "status", "filing due", "payments"],
            returns.map((r) => [field(r, "period_starts_on"), field(r, "period_ends_on"), field(r, "filing_status"), field(r, "filing_due_on"), paymentsText(r)]),
          )
        : undefined,
    ]);
  },
});

export const getVatReturn = readTool({
  name: "get_vat_return",
  title: "VAT return detail",
  description: "Get one VAT return's nine boxes, filing status, and payments. Identify it by its period end date.",
  inputSchema: z.object({ period_ends_on: isoDate.describe("Period end date from list_vat_returns, YYYY-MM-DD.") }).strict(),
  handler: async ({ period_ends_on }, { client }) => {
    const r = field(await client.get(`/vat_returns/${period_ends_on}`), "vat_return");
    const rows = arrayField(r, "breakdown", "rows");
    return output([
      `VAT return ${cell(field(r, "period_starts_on"))} to ${cell(field(r, "period_ends_on"))}: ${cell(field(r, "filing_status"))}, filing due ${cell(field(r, "filing_due_on"))}.`,
      `Payments: ${paymentsText(r)}`,
      field(r, "filed_at") ? `Filed ${cell(field(r, "filed_at"))}, reference ${cell(field(r, "filed_reference"))}` : undefined,
      rows.length > 0 ? table(["box", "title", "value"], rows.map((row) => [field(row, "box_number"), field(row, "title"), field(row, "value")])) : undefined,
    ]);
  },
});
