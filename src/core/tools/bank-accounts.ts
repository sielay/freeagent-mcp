import { z } from "zod";
import { idFromUrl, output, plural, table } from "../format.js";
import { readTool } from "../tool.js";

const VIEWS = {
  standard: "standard_bank_accounts",
  credit_card: "credit_card_accounts",
  paypal: "paypal_accounts",
} as const;

interface BankAccount {
  url?: string;
  name?: string;
  type?: string;
  currency?: string;
  current_balance?: string;
  is_primary?: boolean;
  status?: string;
}

export const listBankAccounts = readTool({
  name: "list_bank_accounts",
  title: "Bank accounts",
  description:
    "List the company's bank, credit card, and PayPal accounts with current balances. Use the ID column with list_bank_transactions.",
  inputSchema: z
    .object({
      type: z.enum(["standard", "credit_card", "paypal"]).optional().describe("Only this kind of account."),
    })
    .strict(),
  handler: async ({ type }, { client }) => {
    const page = await client.getPage<BankAccount>(
      "/bank_accounts",
      "bank_accounts",
      { view: type ? VIEWS[type] : undefined },
      1,
      100,
    );
    const rows = page.items.map((a) => [
      idFromUrl(a.url),
      a.name,
      a.type,
      a.currency,
      a.current_balance,
      a.is_primary ? "yes" : "no",
      a.status,
    ]);
    return output([
      `${plural(rows.length, "account")}${page.hasMore ? " (first 100 shown)" : ""}.`,
      table(["id", "name", "type", "currency", "balance", "primary", "status"], rows),
    ]);
  },
});
