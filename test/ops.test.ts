import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { KeyRing } from "../src/crypto/keyring.js";
import { rotateGrantKeys } from "../src/ops.js";
import { createTestDb, hasDatabase, type TestDb } from "./helpers/db.js";
import { connectClaude, harness, KEYS, mcpCall } from "./helpers/http.js";
import { mockFreeAgent } from "./helpers/mock-freeagent.js";

const V2 = `v2:${Buffer.alloc(32, 8).toString("base64")}`;

describe.skipIf(!hasDatabase)("operations", () => {
  let db: TestDb;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(async () => { await db.close(); });
  beforeEach(async () => {
    await db.pool.query("DELETE FROM freeagent_grants");
    await db.pool.query("DELETE FROM rate_limits");
  });

  const getCompany = (token: string) => mcpCall(token, "tools/call", { name: "get_company", arguments: {} });
  const companyText = async (res: Response) => ((await res.json()) as { result: { content: { text: string }[] } }).result.content[0]?.text ?? "";

  it("key rotation round-trip: re-encrypts every grant, then the old key can be removed", async () => {
    const fa = mockFreeAgent();
    const before = harness(db, fa, { TOKEN_ENCRYPTION_KEYS: KEYS });
    const sessions = [await connectClaude(before), await connectClaude(before)];
    const both = await KeyRing.parse(`${V2},${KEYS}`);

    const report = await rotateGrantKeys(db.store, both, 1);
    expect(report).toEqual({ rotated: 2, alreadyCurrent: 0, conflicts: 0 });
    expect((await db.pool.query("SELECT DISTINCT key_version FROM freeagent_grants")).rows).toEqual([{ key_version: "v2" }]);
    expect(await rotateGrantKeys(db.store, both)).toEqual({ rotated: 0, alreadyCurrent: 2, conflicts: 0 });

    // With only the new key, every session still reads FreeAgent.
    const after = harness(db, fa, { TOKEN_ENCRYPTION_KEYS: V2 });
    for (const { tokens } of sessions) expect(await companyText(await after.handler(getCompany(tokens.access_token)))).toContain("Test Ltd");
    // With only the old key, nothing decrypts.
    const old = harness(db, fa, { TOKEN_ENCRYPTION_KEYS: KEYS });
    const res = await old.handler(getCompany(sessions[0]?.tokens.access_token ?? ""));
    expect(await companyText(res)).toMatch(/internal error/);
  });

  it("key rotation never overwrites a grant refreshed during the run", async () => {
    const fa = mockFreeAgent();
    await connectClaude(harness(db, fa));
    const keys = await KeyRing.parse(`${V2},${KEYS}`);
    const [grant] = await db.store.listGrants(null, 10);
    if (!grant) throw new Error("no grant");
    await db.pool.query("UPDATE freeagent_grants SET updated_at = clock_timestamp()");
    const ok = await db.store.replaceGrantCiphertext(grant.id, grant.updatedAt, {
      keyVersion: "v2", accessIv: grant.accessIv, accessCt: grant.accessCt, refreshIv: grant.refreshIv, refreshCt: grant.refreshCt, accessExpiresAt: grant.accessExpiresAt,
    });
    expect(ok).toBe(false);
    expect(await rotateGrantKeys(db.store, keys)).toEqual({ rotated: 1, alreadyCurrent: 0, conflicts: 0 });
  });

  it("revoke-all: every session stops working and no FreeAgent tokens remain", async () => {
    const h = harness(db, mockFreeAgent());
    const a = await connectClaude(h);
    const b = await connectClaude(h);
    expect(await db.store.revokeAll()).toBe(2);
    for (const s of [a, b]) expect((await h.handler(mcpCall(s.tokens.access_token, "tools/list"))).status).toBe(401);
    for (const table of ["freeagent_grants", "token_families", "access_tokens", "refresh_tokens", "auth_codes"]) {
      expect((await db.pool.query(`SELECT 1 FROM ${table}`)).rowCount).toBe(0);
    }
  });
});
