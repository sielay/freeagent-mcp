import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeyRing } from "../src/crypto/keyring.js";
import { DbTokenSource } from "../src/http/db-token-source.js";
import { decryptGrantTokens } from "../src/http/grants.js";
import { createTestDb, hasDatabase, type TestDb } from "./helpers/db.js";
import { connectClaude, harness, KEYS, mcpCall } from "./helpers/http.js";
import { mockFreeAgent } from "./helpers/mock-freeagent.js";

describe.skipIf(!hasDatabase)("FreeAgent refresh across serverless instances", () => {
  let db: TestDb;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(async () => { await db.close(); });
  beforeEach(async () => {
    await db.pool.query("DELETE FROM freeagent_grants");
    await db.pool.query("DELETE FROM rate_limits");
  });

  async function onlyGrantId(): Promise<string> {
    const { rows } = await db.pool.query<{ id: string }>("SELECT id FROM freeagent_grants");
    expect(rows).toHaveLength(1);
    return rows[0]?.id ?? "";
  }

  it("concurrent refresh: 20 parallel instances make one FreeAgent refresh call", async () => {
    const fa = mockFreeAgent();
    const h = harness(db, fa);
    await connectClaude(h);
    const grantId = await onlyGrantId();
    await db.pool.query("UPDATE freeagent_grants SET access_expires_at = now() - interval '1 minute'");
    const keys = await KeyRing.parse(KEYS);
    // Separate sources stand in for separate serverless instances sharing one database.
    const sources = Array.from({ length: 20 }, () =>
      new DbTokenSource({
        store: db.store,
        keys,
        grantId,
        oauth: { environment: "sandbox", clientId: "fa-client-id", clientSecret: "x", timeoutMs: 2000, fetch: fa.fetch },
        sleep: (ms) => new Promise((r) => setTimeout(r, Math.min(ms, 20))),
      }),
    );
    const tokens = await Promise.all(sources.map((s) => s.getAccessToken()));
    expect(fa.refreshCount).toBe(1);
    expect(new Set(tokens)).toEqual(new Set(["fa-access-2"]));
    const grant = await db.store.getGrant(grantId);
    expect(grant && (await decryptGrantTokens(keys, grant)).refreshToken).toBe("fa-refresh-2");
  });

  it("concurrent tool calls through the HTTP handler share one refresh", async () => {
    const fa = mockFreeAgent();
    const h = harness(db, fa, { RATE_LIMIT_PER_MINUTE: "100" });
    const { tokens } = await connectClaude(h);
    await db.pool.query("UPDATE freeagent_grants SET access_expires_at = now() - interval '1 minute'");
    const results = await Promise.all(
      Array.from({ length: 10 }, () => h.handler(mcpCall(tokens.access_token, "tools/call", { name: "get_company", arguments: {} }))),
    );
    expect(results.map((r) => r.status)).toEqual(Array(10).fill(200));
    expect(fa.refreshCount).toBe(1);
  });

  it("FreeAgent rejecting the refresh token deletes the grant, so the client must reconnect", async () => {
    const fa = mockFreeAgent();
    const h = harness(db, fa);
    const { tokens } = await connectClaude(h);
    await db.pool.query("UPDATE freeagent_grants SET access_expires_at = now() - interval '1 minute'");
    fa.on("POST", "/v2/token_endpoint", () => new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }));
    const res = await h.handler(mcpCall(tokens.access_token, "tools/call", { name: "get_company", arguments: {} }));
    const body = (await res.json()) as { result: { isError: boolean; content: { text: string }[] } };
    expect(body.result.isError).toBe(true);
    expect(body.result.content[0]?.text).toMatch(/Reconnect/);
    expect((await db.pool.query("SELECT 1 FROM freeagent_grants")).rowCount).toBe(0);
    expect((await h.handler(mcpCall(tokens.access_token, "tools/list"))).status).toBe(401);
  });

  it("no secrets in logs or audit rows across a full connection, refresh, and tool calls", async () => {
    const fa = mockFreeAgent();
    const h = harness(db, fa);
    const { clientId, tokens } = await connectClaude(h);
    await db.pool.query("UPDATE freeagent_grants SET access_expires_at = now() - interval '1 minute'");
    await h.handler(mcpCall(tokens.access_token, "tools/call", { name: "get_company", arguments: {} }));
    const { refreshForm } = await import("./helpers/http.js");
    const refreshed = (await (await h.handler(refreshForm(clientId, tokens.refresh_token))).json()) as { access_token: string; refresh_token: string };
    const all = h.logs.join("\n") + JSON.stringify((await db.pool.query("SELECT * FROM audit_log")).rows);
    expect(h.logs.length).toBeGreaterThan(5);
    for (const secret of [
      tokens.access_token, tokens.refresh_token, refreshed.access_token, refreshed.refresh_token,
      "fa-access-1", "fa-access-2", "fa-refresh-1", "fa-refresh-2", "fa-client-secret-value", "good-code", "Test Ltd", "Bearer ",
    ]) {
      expect(all).not.toContain(secret);
    }
    expect(all).toContain('"tool":"get_company"');
  });
});
