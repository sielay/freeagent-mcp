import type { ToolDefinition } from "../tool.js";
import {
  getBalanceSheet,
  getProfitAndLoss,
  getTrialBalance,
  getVatReturn,
  listCategories,
  listVatReturns,
} from "./accounting.js";
import { listBankAccounts } from "./bank-accounts.js";
import { getBankTransaction, listBankTransactionExplanations, listBankTransactions } from "./bank-transactions.js";
import { getCompany } from "./company.js";
import { getContact, listContacts } from "./contacts.js";
import { getBill, getInvoice, listBills, listExpenses, listInvoices } from "./invoices-bills.js";

/** Every tool the package defines. `selectTools` applies the write flags. */
export const ALL_TOOLS: readonly ToolDefinition[] = [
  getCompany,
  listBankAccounts,
  listBankTransactions,
  getBankTransaction,
  listBankTransactionExplanations,
  listContacts,
  getContact,
  listInvoices,
  getInvoice,
  listBills,
  getBill,
  listExpenses,
  listCategories,
  getProfitAndLoss,
  getBalanceSheet,
  getTrialBalance,
  listVatReturns,
  getVatReturn,
];
