import type { ToolDefinition } from "../tool.js";
import { listBankAccounts } from "./bank-accounts.js";
import { listBankTransactions } from "./bank-transactions.js";
import { getCompany } from "./company.js";

/** Every tool the package defines. `selectTools` applies the write flags. */
export const ALL_TOOLS: readonly ToolDefinition[] = [
  getCompany,
  listBankAccounts,
  listBankTransactions,
];
