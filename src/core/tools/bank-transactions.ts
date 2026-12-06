import { z } from "zod";
import { collect } from "../pagination.js";
import { formatDecimal, idFromUrl, output, parseDecimal, plural, table } from "../format.js";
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
