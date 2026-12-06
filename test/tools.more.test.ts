import { describe, expect, it } from "vitest";
import { json, mockFreeAgent, SANDBOX, type MockFreeAgent } from "./helpers/mock-freeagent.js";
import { connect, staticClient, textOf } from "./helpers/mcp.js";

const V2 = `${SANDBOX}/v2`;

async function call(fa: MockFreeAgent, name: string, args: Record<string, unknown> = {}) {
  const mcp = await connect({ client: staticClient(fa) });
  const result = await mcp.callTool({ name, arguments: args });
  return { result, text: textOf(result) };
}

function lastQuery(fa: MockFreeAgent, path: string): URLSearchParams | undefined {
  return [...fa.calls].reverse().find((c) => c.url.pathname === path)?.url.searchParams;
}

describe("bank transaction detail and explanations", () => {
  it("get_bank_transaction lists embedded explanations, including entry_type and sub-account codes", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/bank_transactions/55", () =>
      json({
        bank_transaction: {
          url: `${V2}/bank_transactions/55`,
          bank_account: `${V2}/bank_accounts/7`,
          dated_on: "2026-10-02",
          amount: "-120.00",
          unexplained_amount: "0.0",
          description: "AWS",
          bank_transaction_explanations: [
            { url: `${V2}/bank_transaction_explanations/9`, dated_on: "2026-10-02", entry_type: "Payment", gross_value: "-120.00", category: `${V2}/categories/602-1`, description: "Hosting" },
            { url: `${V2}/bank_transaction_explanations/10`, dated_on: "2026-10-02", type: "Bill Payment", gross_value: "0.00", paid_bill: `${V2}/bills/33` },
          ],
        },
      }),
    );
    const { text } = await call(fa, "get_bank_transaction", { id: "55" });
    expect(text.split("\n")[0]).toBe("Bank transaction 55 on account 7: 2 explanations.");
    expect(text).toContain("9 | 2026-10-02 | Payment | -120.00 | 602-1 | - | Hosting");
    expect(text).toContain("| bill 33 |");
  });

  it("list_bank_transaction_explanations sends the account URL and dates", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/bank_transaction_explanations", () => json({ bank_transaction_explanations: [{ url: `${V2}/bank_transaction_explanations/1`, gross_value: "10.00" }, { url: `${V2}/bank_transaction_explanations/2`, gross_value: "-2.50" }] }));
    const { text } = await call(fa, "list_bank_transaction_explanations", { bank_account_id: "7", from: "2026-01-01", to: "2026-03-31" });
    const q = lastQuery(fa, "/v2/bank_transaction_explanations");
    expect(q?.get("bank_account")).toBe(`${V2}/bank_accounts/7`);
    expect(q?.get("from_date")).toBe("2026-01-01");
    expect(text.split("\n")[0]).toBe("2 explanations for account 7. Net gross value 7.50.");
  });
});

describe("contacts", () => {
  it("list_contacts passes the view and shows organisation or personal names", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/contacts", () =>
      json({ contacts: [{ url: `${V2}/contacts/1`, organisation_name: "Acme Ltd", email: "a@acme.test" }, { url: `${V2}/contacts/2`, first_name: "Ada", last_name: "Lovelace" }] }, { headers: { "X-Total-Count": "2" } }),
    );
    const { text } = await call(fa, "list_contacts", { view: "open_clients" });
    expect(lastQuery(fa, "/v2/contacts")?.get("view")).toBe("open_clients");
    expect(text.split("\n")[0]).toBe("2 contacts of 2 (open_clients).");
    expect(text).toContain("1 | Acme Ltd | a@acme.test");
    expect(text).toContain("2 | Ada Lovelace");
  });

  it("list_contacts rejects an unknown view", async () => {
    const { result } = await call(mockFreeAgent(), "list_contacts", { view: "everyone" });
    expect(result.isError).toBe(true);
  });

  it("get_contact shows details", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/contacts/1", () => json({ contact: { organisation_name: "Acme Ltd", town: "Leeds", default_payment_terms_in_days: 30 } }));
    const { text } = await call(fa, "get_contact", { id: "1" });
    expect(text).toContain("Contact 1: Acme Ltd.");
    expect(text).toContain("Payment terms (days): 30");
  });
});

describe("invoices, bills, and expenses", () => {
  const invoices = [
    { url: `${V2}/invoices/1`, reference: "INV-1", dated_on: "2026-09-15", currency: "GBP", total_value: "100.00", due_value: "100.00", status: "Open", contact: `${V2}/contacts/1` },
    { url: `${V2}/invoices/2`, reference: "INV-2", dated_on: "2026-10-15", currency: "EUR", total_value: "50.00", due_value: "0.00", status: "Paid", contact: `${V2}/contacts/1` },
    { url: `${V2}/invoices/3`, reference: "INV-3", dated_on: "2026-10-20", currency: "GBP", total_value: "25.50", due_value: "25.50", status: "Open", contact: `${V2}/contacts/2` },
  ];

  it("list_invoices totals per currency, never mixing currencies", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/invoices", () => json({ invoices }));
    const { text } = await call(fa, "list_invoices", {});
    expect(text.split("\n")[0]).toBe("3 invoices (all). Total GBP 125.50, EUR 50.00. Still due GBP 125.50, EUR 0.00.");
  });

  it("list_invoices filters dates locally because FreeAgent cannot", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/invoices", () => json({ invoices }));
    const { text } = await call(fa, "list_invoices", { from: "2026-10-01", to: "2026-10-31", contact_id: "1" });
    const q = lastQuery(fa, "/v2/invoices");
    expect(q?.get("from_date")).toBeNull();
    expect(q?.get("contact")).toBe(`${V2}/contacts/1`);
    expect(text).toContain("INV-2");
    expect(text).not.toContain("INV-1");
  });

  it("get_invoice shows line items", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/invoices/1", () =>
      json({ invoice: { ...invoices[0], net_value: "83.33", sales_tax_value: "16.67", invoice_items: [{ description: "Consulting", item_type: "Hours", quantity: "2.0", price: "41.67", sales_tax_rate: "20.0" }] } }),
    );
    const { text } = await call(fa, "get_invoice", { id: "1" });
    expect(text.split("\n")[0]).toBe("Invoice 1 (INV-1) for contact 1: Open.");
    expect(text).toContain("Consulting | Hours | 2.0 | 41.67 | 20.0");
  });

  it("list_bills sends FreeAgent's own date filter", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/bills", () => json({ bills: [{ url: `${V2}/bills/4`, currency: "GBP", total_value: "60.00", due_value: "60.00", status: "Open" }] }));
    const { text } = await call(fa, "list_bills", { view: "open_or_overdue", from: "2026-10-01" });
    const q = lastQuery(fa, "/v2/bills");
    expect(q?.get("from_date")).toBe("2026-10-01");
    expect(q?.get("view")).toBe("open_or_overdue");
    expect(text.split("\n")[0]).toMatch(/^1 bill .*Total GBP 60.00\. Still due GBP 60.00\.$/);
  });

  it("get_bill shows items with category codes", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/bills/4", () => json({ bill: { reference: "B-4", status: "Open", contact: `${V2}/contacts/9`, bill_items: [{ description: "Laptop", category: `${V2}/categories/602`, total_value: "1200.00" }] } }));
    const { text } = await call(fa, "get_bill", { id: "4" });
    expect(text).toContain("Bill 4 (B-4) from contact 9: Open.");
    expect(text).toContain("Laptop | 602 |");
  });

  it("list_expenses totals per currency", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/expenses", () => json({ expenses: [{ url: `${V2}/expenses/1`, currency: "GBP", gross_value: "-12.40", category: `${V2}/categories/285`, user: `${V2}/users/3` }] }));
    const { text } = await call(fa, "list_expenses", { from: "2026-10-01" });
    expect(text.split("\n")[0]).toBe("1 expense, dated 2026-10-01 to today. Total GBP -12.40.");
    expect(text).toContain("1 | - | 3 | 285 | GBP | -12.40");
  });
});

describe("accounting reports", () => {
  it("list_categories filters by group and can include sub-accounts", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/categories", () =>
      json({
        admin_expenses_categories: [{ nominal_code: "285", description: "Accommodation and Meals", allowable_for_tax: true }],
        income_categories: [{ nominal_code: "001", description: "Sales" }],
        general_categories: [{ nominal_code: "750", description: "Bank" }],
      }),
    );
    const { text } = await call(fa, "list_categories", { group: "admin_expenses", include_sub_accounts: true });
    expect(lastQuery(fa, "/v2/categories")?.get("sub_accounts")).toBe("true");
    expect(text).toContain("285 | Accommodation and Meals | admin_expenses | yes");
    expect(text).not.toContain("Sales");
  });

  it("get_profit_and_loss summarises and lists deductions", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/accounting/profit_and_loss/summary", () =>
      json({ profit_and_loss_summary: { from: "2026-04-01", to: "2026-10-31", income: "50000.0", expenses: "20000.0", operating_profit: "30000.0", less: [{ title: "Corporation Tax", total: "5700.0" }], retained_profit: "24300.0" } }),
    );
    const { text } = await call(fa, "get_profit_and_loss", { from: "2026-04-01", to: "2026-10-31" });
    expect(text.split("\n")[0]).toBe("Profit and loss, 2026-04-01 to 2026-10-31: operating profit 30000.0, retained profit 24300.0.");
    expect(text).toContain("Less Corporation Tax: 5700.0");
  });

  it.each([
    ["more than 12 months", { from: "2025-01-01", to: "2026-01-01" }],
    ["period and dates together", { accounting_period: "2025/26", from: "2025-04-01" }],
    ["malformed period", { accounting_period: "2025-26" }],
  ])("get_profit_and_loss rejects %s before calling FreeAgent", async (_label, args) => {
    const fa = mockFreeAgent();
    const { result } = await call(fa, "get_profit_and_loss", args);
    expect(result.isError).toBe(true);
    expect(fa.calls).toHaveLength(0);
  });

  it("get_balance_sheet lists accounts by section", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/accounting/balance_sheet", () =>
      json({
        balance_sheet: {
          as_at_date: "2026-10-31",
          currency: "GBP",
          capital_assets: { accounts: [{ name: "Computer Equipment", nominal_code: "602", total_debit_value: "1200" }], net_book_value: "1000" },
          current_assets: { accounts: [{ name: "Bank", nominal_code: "750", total_debit_value: "9000" }] },
          current_liabilities: { accounts: [{ name: "VAT", nominal_code: "817", total_debit_value: "-1500" }] },
          owners_equity: { accounts: [], retained_profit: "-8500" },
          net_current_assets: "7500",
          total_assets: "8500",
          total_owners_equity: "-8500",
        },
      }),
    );
    const { text } = await call(fa, "get_balance_sheet", { as_at: "2026-10-31" });
    expect(lastQuery(fa, "/v2/accounting/balance_sheet")?.get("as_at_date")).toBe("2026-10-31");
    expect(text.split("\n")[0]).toBe("Balance sheet as at 2026-10-31 (GBP): net assets 8500.00, net current assets 7500.00, equity 8500.00.");
    expect(text).toContain("Retained earnings: retained profit 8500.00");
    expect(text).toContain("current liabilities | 817 | VAT | -1500");
  });

  it("get_balance_sheet states a deficit in plain words, as FreeAgent's debit-positive totals mean", async () => {
    const fa = mockFreeAgent();
    // Shape seen from a real company with accumulated losses.
    fa.on("GET", "/v2/accounting/balance_sheet", () =>
      json({
        balance_sheet: {
          as_at_date: "2026-12-06",
          currency: "GBP",
          capital_assets: { accounts: [], net_book_value: "0" },
          current_assets: { accounts: [{ name: "VAT", nominal_code: "817", total_debit_value: "16" }] },
          owners_equity: { accounts: [], retained_profit: "7058" },
          net_current_assets: "-7058",
          total_assets: "-7058",
          total_owners_equity: "7058",
        },
      }),
    );
    const { text } = await call(fa, "get_balance_sheet", {});
    expect(text.split("\n")[0]).toBe(
      "Balance sheet as at 2026-12-06 (GBP): net liabilities 7058.00, net current liabilities 7058.00, equity deficit 7058.00.",
    );
    expect(text).toContain("Retained earnings: accumulated losses 7058.00");
    expect(text).not.toMatch(/owners' equity 7058/);
  });

  it("get_trial_balance hides zero rows and tolerates FreeAgent's key variants", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/accounting/trial_balance/summary", () =>
      json({
        trial_balance_summary: [
          { name: "Sales", nominal_code: "001", display_nominal_code: "001", total: "-500.0" },
          { name: "Bank", nominal_code: "750", "display_nominal_code:": "750-1", total: "500.0" },
          { name: "Unused", nominal_code: "999", display_nominal_code: "999", total: "0.0" },
        ],
      }),
    );
    const { text } = await call(fa, "get_trial_balance", {});
    expect(text.split("\n")[0]).toBe("Trial balance: 2 accounts shown of 3. Net of all totals 0.00 (0.00 when balanced).");
    expect(text).toContain("750-1 | Bank | 500.0");
    expect(text).not.toContain("Unused");
  });

  const vatReturns = [
    { period_starts_on: "2026-04-01", period_ends_on: "2026-06-30", filing_status: "filed", filing_due_on: "2026-08-07", payments: [{ amount_due: "1500.0", due_on: "2026-08-07", status: "paid" }] },
    { period_starts_on: "2026-07-01", period_ends_on: "2026-09-30", filing_status: "unfiled", filing_due_on: "2026-11-07", payments: [{ amount_due: "-200.0", due_on: "2026-11-07" }] },
  ];

  it("list_vat_returns filters by status and shows payments", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/vat_returns", () => json({ vat_returns: vatReturns }));
    const { text } = await call(fa, "list_vat_returns", { status: "unfiled" });
    expect(text.split("\n")[0]).toBe("1 VAT return (unfiled). 1 unfiled in total.");
    expect(text).toContain("2026-07-01 | 2026-09-30 | unfiled | 2026-11-07 | -200.0 due 2026-11-07");
  });

  it("get_vat_return shows the nine boxes", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/vat_returns/2026-09-30", () =>
      json({ vat_return: { ...vatReturns[1], breakdown: { title: "VAT", rows: [{ box_number: 1, key: "vatDueSales", title: "VAT due on sales", value: "1000.0" }, { box_number: 5, key: "netVatDue", title: "Net VAT", value: "-200.0" }] } } }),
    );
    const { text } = await call(fa, "get_vat_return", { period_ends_on: "2026-09-30" });
    expect(text).toContain("1 | VAT due on sales | 1000.0");
    expect(text).toContain("5 | Net VAT | -200.0");
  });

  it("get_vat_return rejects a malformed date without calling FreeAgent", async () => {
    const fa = mockFreeAgent();
    const { result } = await call(fa, "get_vat_return", { period_ends_on: "../company" });
    expect(result.isError).toBe(true);
    expect(fa.calls).toHaveLength(0);
  });
});

describe("local date filtering limits", () => {
  it("stops after 10 pages, says so, and binds the cursor to the date range", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/invoices", ({ url }) => {
      const page = Number(url.searchParams.get("page"));
      const items = Array.from({ length: 100 }, (_, i) => ({ url: `${V2}/invoices/${page * 100 + i}`, dated_on: "2020-01-01", currency: "GBP", total_value: "1.00" }));
      return json({ invoices: items }, { headers: { "X-Total-Count": "5000" } });
    });
    const mcp = await connect({ client: staticClient(fa) });
    const first = textOf(await mcp.callTool({ name: "list_invoices", arguments: { from: "2026-01-01" } }));
    expect(fa.calls.filter((c) => c.url.pathname === "/v2/invoices")).toHaveLength(10);
    expect(first.split("\n")[0]).toMatch(/^0 invoices/);
    expect(first).toMatch(/Scanned 10 pages without filling the limit\. next_cursor: \S+/);
    const cursor = /next_cursor: (\S+)/.exec(first)?.[1];
    const other = await mcp.callTool({ name: "list_invoices", arguments: { from: "2025-01-01", cursor } });
    expect(other.isError).toBe(true);
    const same = await mcp.callTool({ name: "list_invoices", arguments: { from: "2026-01-01", cursor } });
    expect(same.isError).toBeFalsy();
    expect(lastQuery(fa, "/v2/invoices")?.get("page")).toBe("20");
  });
});
