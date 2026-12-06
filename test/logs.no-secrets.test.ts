import { describe, expect, it } from "vitest";
import { createLogger, redact } from "../src/logging/logger.js";
import { mockFreeAgent, servePagedTransactions } from "./helpers/mock-freeagent.js";
import { connect, staticClient } from "./helpers/mcp.js";

describe("logging", () => {
  it("no secrets in logs: tool calls log no tokens, headers, or amounts", async () => {
    const lines: string[] = [];
    const logger = createLogger({ level: "debug", sink: (l) => lines.push(l) });
    const fa = mockFreeAgent();
    servePagedTransactions(fa, 5);
    fa.on("GET", "/v2/company", () => new Response("boom", { status: 500 }));
    const mcp = await connect({ client: staticClient(fa), logger });
    await mcp.callTool({ name: "list_bank_transactions", arguments: { bank_account_id: "7" } });
    await mcp.callTool({ name: "get_company", arguments: {} });
    const all = lines.join("\n");
    expect(lines.length).toBeGreaterThan(0);
    for (const forbidden of ["fa-access-1", "Bearer", "100.25", "-10.50", "Txn 1", "boom"]) {
      expect(all).not.toContain(forbidden);
    }
    expect(all).toContain('"tool":"list_bank_transactions"');
  });

  it("the redactor drops sensitive keys and token-like strings", () => {
    const out = JSON.stringify(
      redact({
        authorization: "Bearer abc",
        refresh_token: "r",
        client_secret: "s",
        amount: "12.00",
        note: "header was Bearer xyz and fam_at_abcdef",
        nested: { password: "p", status_code: 500 },
        error: new Error("Basic Y2lkOnNlY3JldA=="),
      }),
    );
    for (const forbidden of ["abc", '"r"', '"s"', "12.00", "xyz", "fam_at_abcdef", '"p"', "Y2lkOnNlY3JldA"]) {
      expect(out).not.toContain(forbidden);
    }
    expect(out).toContain('"status_code":500');
  });
});
