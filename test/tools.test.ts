import { describe, expect, it } from "vitest";
import { json, mockFreeAgent, SANDBOX, servePagedTransactions } from "./helpers/mock-freeagent.js";
import { connect, staticClient, textOf } from "./helpers/mcp.js";

describe("tools", () => {
  it("get_company returns a compact summary", async () => {
    const fa = mockFreeAgent();
    const mcp = await connect({ client: staticClient(fa) });
    const text = textOf(await mcp.callTool({ name: "get_company", arguments: {} }));
    expect(text).toContain("Company: Test Ltd (sandbox)");
    expect(text).toContain("Company ID: 424242");
  });

  it("list_bank_accounts maps the type filter to FreeAgent's view", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/bank_accounts", ({ url }) => {
      expect(url.searchParams.get("view")).toBe("credit_card_accounts");
      return json({ bank_accounts: [{ url: `${SANDBOX}/v2/bank_accounts/7`, name: "Card", type: "CreditCardAccount", currency: "GBP", current_balance: "-12.00", is_primary: false }] });
    });
    const mcp = await connect({ client: staticClient(fa) });
    const text = textOf(await mcp.callTool({ name: "list_bank_accounts", arguments: { type: "credit_card" } }));
    expect(text.split("\n")[0]).toBe("1 account.");
    expect(text).toContain("7 | Card | CreditCardAccount | GBP | -12.00 | no");
  });

  it("list_bank_transactions sends filters as FreeAgent expects", async () => {
    const fa = mockFreeAgent();
    servePagedTransactions(fa, 3);
    const mcp = await connect({ client: staticClient(fa) });
    await mcp.callTool({
      name: "list_bank_transactions",
      arguments: { bank_account_id: "7", from: "2026-10-01", to: "2026-10-31", unexplained_only: true },
    });
    const params = fa.calls.find((c) => c.url.pathname === "/v2/bank_transactions")?.url.searchParams;
    expect(params?.get("bank_account")).toBe(`${SANDBOX}/v2/bank_accounts/7`);
    expect(params?.get("from_date")).toBe("2026-10-01");
    expect(params?.get("to_date")).toBe("2026-10-31");
    expect(params?.get("view")).toBe("unexplained");
    expect(params?.get("per_page")).toBe("100");
  });

  it("list_bank_transactions puts a summary first and sums money exactly", async () => {
    const fa = mockFreeAgent();
    servePagedTransactions(fa, 4); // +100.25, -10.50, +100.25 (unexplained), -10.50
    const mcp = await connect({ client: staticClient(fa) });
    const text = textOf(await mcp.callTool({ name: "list_bank_transactions", arguments: { bank_account_id: "7" } }));
    expect(text.split("\n")[0]).toBe("4 transactions of 4 for account 7. In 200.50, out -21.00, 1 with an unexplained amount.");
    expect(text).not.toContain("next_cursor");
  });

  it("paginates across FreeAgent pages with a cursor", async () => {
    const fa = mockFreeAgent();
    servePagedTransactions(fa, 230);
    const mcp = await connect({ client: staticClient(fa) });
    const first = textOf(await mcp.callTool({ name: "list_bank_transactions", arguments: { bank_account_id: "7", limit: 150 } }));
    expect(first).toMatch(/\| Txn 150$/m);
    expect(first).not.toMatch(/\| Txn 151$/m);
    const cursor = /next_cursor: (\S+)/.exec(first)?.[1];
    expect(cursor).toBeDefined();
    const second = textOf(await mcp.callTool({ name: "list_bank_transactions", arguments: { bank_account_id: "7", limit: 200, cursor } }));
    expect(second.split("\n")[0]).toMatch(/^80 transactions of 230/);
    expect(second).toMatch(/\| Txn 151$/m);
    expect(second).toMatch(/\| Txn 230$/m);
    expect(second).not.toContain("next_cursor");
  });

  it("rejects a cursor reused with different filters", async () => {
    const fa = mockFreeAgent();
    servePagedTransactions(fa, 230);
    const mcp = await connect({ client: staticClient(fa) });
    const first = textOf(await mcp.callTool({ name: "list_bank_transactions", arguments: { bank_account_id: "7", limit: 10 } }));
    const cursor = /next_cursor: (\S+)/.exec(first)?.[1];
    const result = await mcp.callTool({ name: "list_bank_transactions", arguments: { bank_account_id: "8", cursor } });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("different query");
  });

  it.each([
    ["unknown key", { bank_account_id: "7", extra: 1 }],
    ["non-numeric id", { bank_account_id: "../company" }],
    ["impossible date", { bank_account_id: "7", from: "2026-02-30" }],
    ["reversed range", { bank_account_id: "7", from: "2026-10-31", to: "2026-10-01" }],
    ["limit too high", { bank_account_id: "7", limit: 5000 }],
  ])("strict input validation rejects %s", async (_label, args) => {
    const fa = mockFreeAgent();
    servePagedTransactions(fa, 3);
    const mcp = await connect({ client: staticClient(fa) });
    const result = await mcp.callTool({ name: "list_bank_transactions", arguments: args });
    expect(result.isError).toBe(true);
    expect(fa.calls.filter((c) => c.url.pathname === "/v2/bank_transactions")).toHaveLength(0);
  });

  it("maps FreeAgent errors to safe messages without FreeAgent's body", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/company", () => new Response("internal detail: acct 12345678", { status: 403 }));
    const mcp = await connect({ client: staticClient(fa) });
    const result = await mcp.callTool({ name: "get_company", arguments: {} });
    expect(result.isError).toBe(true);
    expect(textOf(result)).toContain("access level");
    expect(textOf(result)).not.toContain("12345678");
  });
});
