import { z } from "zod";
import { collect } from "../pagination.js";
import { arrayField, details, field, formatDecimal, idFromUrl, moreLine, output, parseDecimal, plural, sumDecimals, table } from "../format.js";
import { cursor, freeAgentId, fromBeforeTo, isoDate, limit } from "../schemas.js";
import { readTool } from "../tool.js";

interface BankTransaction {
  url?: string;
  dated_on?: string;
  amount?: string;
  unexplained_amount?: string;
  description?: string;
}

export const listBankTransactions = readTool({
  name: "list_bank_transactions",
  title: "Bank transactions",
  description:
    "List transactions for one bank account, in FreeAgent's order. Starts with a summary (money in, money out, unexplained count). Filter by date range or unexplained only. Get account IDs from list_bank_accounts.",
  inputSchema: z
    .object({
      bank_account_id: freeAgentId.describe("Bank account ID from list_bank_accounts."),
      from: isoDate.optional().describe("First date, YYYY-MM-DD."),
      to: isoDate.optional().describe("Last date, YYYY-MM-DD."),
      unexplained_only: z.boolean().default(false).describe("Only transactions not yet explained."),
      limit,
      cursor: cursor.optional(),
    })
    .strict()
    .refine(fromBeforeTo, { error: "`from` must be on or before `to`", path: ["from"] }),
  handler: async (args, { client }) => {
    const result = await collect<BankTransaction>(
      client,
      "/bank_transactions",
      "bank_transactions",
      {
        bank_account: client.resourceUrl("bank_accounts", args.bank_account_id),
        from_date: args.from,
        to_date: args.to,
        view: args.unexplained_only ? "unexplained" : undefined,
      },
      args.limit,
      args.cursor,
    );
    let moneyIn = 0n;
    let moneyOut = 0n;
    let unexplained = 0;
    for (const t of result.items) {
      const amount = parseDecimal(t.amount) ?? 0n;
      if (amount >= 0n) moneyIn += amount;
      else moneyOut += amount;
      const left = parseDecimal(t.unexplained_amount);
      if (left !== null && left !== 0n) unexplained += 1;
    }
    const range = args.from || args.to ? `, ${args.from ?? "start"} to ${args.to ?? "today"}` : "";
    const total = result.totalCount !== undefined ? ` of ${result.totalCount}` : "";
    const rows = result.items.map((t) => [
      idFromUrl(t.url),
      t.dated_on,
      t.amount,
      t.unexplained_amount,
      t.description,
    ]);
    return output([
      `${plural(rows.length, "transaction")}${total} for account ${args.bank_account_id}${range}${args.unexplained_only ? " (unexplained only)" : ""}. ` +
        `In ${formatDecimal(moneyIn)}, out ${formatDecimal(moneyOut)}, ${unexplained} with an unexplained amount.`,
      rows.length > 0 ? table(["id", "date", "amount", "unexplained", "description"], rows) : undefined,
      result.nextCursor ? `next_cursor: ${result.nextCursor}` : undefined,
    ]);
  },
});

const TRANSACTION_FIELDS: [string, string][] = [
  ["dated_on", "Date"],
  ["amount", "Amount"],
  ["unexplained_amount", "Unexplained"],
  ["description", "Description"],
  ["full_description", "Full description"],
  ["is_manual", "Manual entry"],
  ["uploaded_at", "Uploaded"],
];

function explanationRow(e: unknown): unknown[] {
  return [
    idFromUrl(field(e, "url")),
    field(e, "dated_on"),
    field(e, "type") ?? field(e, "entry_type"),
    field(e, "gross_value"),
    categoryCode(field(e, "category")),
    paidRecord(e),
    field(e, "description"),
  ];
}

function paidRecord(e: unknown): string | undefined {
  const invoice = idFromUrl(field(e, "paid_invoice"));
  if (invoice) return `invoice ${invoice}`;
  const bill = idFromUrl(field(e, "paid_bill"));
  if (bill) return `bill ${bill}`;
  const transfer = idFromUrl(field(e, "transfer_bank_account"));
  return transfer ? `transfer to account ${transfer}` : undefined;
}

/** Category URLs end in a nominal code such as `285` or `602-1`. */
export function categoryCode(url: unknown): string | undefined {
  if (typeof url !== "string") return undefined;
  return /\/categories\/([0-9-]{1,12})\/?$/.exec(url)?.[1];
}

const EXPLANATION_COLUMNS = ["id", "date", "type", "gross", "category", "pays", "description"];

export const getBankTransaction = readTool({
  name: "get_bank_transaction",
  title: "Bank transaction detail",
  description: "Get one bank transaction with its explanations (category, invoice or bill paid, amounts).",
  inputSchema: z.object({ id: freeAgentId.describe("Transaction ID from list_bank_transactions.") }).strict(),
  handler: async ({ id }, { client }) => {
    const body = await client.get(`/bank_transactions/${id}`);
    const t = field(body, "bank_transaction");
    const explanations = arrayField(t, "bank_transaction_explanations").filter((e) => typeof e === "object");
    return output([
      `Bank transaction ${id} on account ${idFromUrl(field(t, "bank_account")) ?? "-"}: ${plural(explanations.length, "explanation")}.`,
      ...details(t, TRANSACTION_FIELDS),
      explanations.length > 0 ? table(EXPLANATION_COLUMNS, explanations.map(explanationRow)) : undefined,
    ]);
  },
});

export const listBankTransactionExplanations = readTool({
  name: "list_bank_transaction_explanations",
  title: "Bank transaction explanations",
  description: "List explanations for one bank account: how each transaction was categorised or matched to an invoice or bill.",
  inputSchema: z
    .object({
      bank_account_id: freeAgentId.describe("Bank account ID from list_bank_accounts."),
      from: isoDate.optional().describe("First date, YYYY-MM-DD."),
      to: isoDate.optional().describe("Last date, YYYY-MM-DD."),
      limit,
      cursor: cursor.optional(),
    })
    .strict()
    .refine(fromBeforeTo, { error: "`from` must be on or before `to`", path: ["from"] }),
  handler: async (args, { client }) => {
    const result = await collect<unknown>(
      client,
      "/bank_transaction_explanations",
      "bank_transaction_explanations",
      { bank_account: client.resourceUrl("bank_accounts", args.bank_account_id), from_date: args.from, to_date: args.to },
      args.limit,
      args.cursor,
    );
    const total = sumDecimals(result.items.map((e) => field(e, "gross_value")));
    return output([
      `${plural(result.items.length, "explanation")} for account ${args.bank_account_id}. Net gross value ${formatDecimal(total)}.`,
      result.items.length > 0 ? table(EXPLANATION_COLUMNS, result.items.map(explanationRow)) : undefined,
      moreLine(result.nextCursor),
    ]);
  },
});
