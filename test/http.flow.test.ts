import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { CLAUDE_CALLBACK } from "../src/config/http.js";
import { createTestDb, hasDatabase, type TestDb } from "./helpers/db.js";
import { BASE, connectClaude, harness, mcpCall, req, RESOURCE } from "./helpers/http.js";
import { mockFreeAgent } from "./helpers/mock-freeagent.js";

describe.skipIf(!hasDatabase)("HTTP: connecting Claude end to end", () => {
  let db: TestDb;
  beforeAll(async () => { db = await createTestDb(); });
  afterAll(async () => { await db.close(); });

  it("publishes protected resource and authorization server metadata", async () => {
    const h = harness(db, mockFreeAgent());
    const prm = (await (await h.handler(req("/.well-known/oauth-protected-resource"))).json()) as Record<string, unknown>;
    expect(prm).toMatchObject({ resource: RESOURCE, authorization_servers: [BASE] });
    const asm = (await (await h.handler(req("/.well-known/oauth-authorization-server"))).json()) as Record<string, unknown>;
    expect(asm).toMatchObject({
      issuer: BASE,
      code_challenge_methods_supported: ["S256"],
      token_endpoint_auth_methods_supported: ["none"],
      authorization_response_iss_parameter_supported: true,
    });
  });

  it("asks for authorisation with a 401 that points at the metadata", async () => {
    const h = harness(db, mockFreeAgent());
    const res = await h.handler(mcpCall(undefined, "tools/list"));
    expect(res.status).toBe(401);
    expect(res.headers.get("www-authenticate")).toContain(`resource_metadata="${BASE}/.well-known/oauth-protected-resource"`);
  });

  it("registers, authorises, exchanges the code, and calls a tool", async () => {
    const h = harness(db, mockFreeAgent());
    const { tokens } = await connectClaude(h);
    expect(tokens.access_token).toMatch(/^fam_at_[A-Za-z0-9_-]{43}$/);
    expect(tokens.refresh_token).toMatch(/^fam_rt_[A-Za-z0-9_-]{43}$/);
    expect(tokens.token_type).toBe("Bearer");
    expect(tokens.expires_in).toBeGreaterThan(3500);
    expect(tokens.expires_in).toBeLessThanOrEqual(3600);

    const res = await h.handler(mcpCall(tokens.access_token, "tools/call", { name: "get_company", arguments: {} }));
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result: { content: { text: string }[] } };
    expect(body.result.content[0]?.text).toContain("Company: Test Ltd");

    const list = (await (await h.handler(mcpCall(tokens.access_token, "tools/list"))).json()) as { result: { tools: { annotations: { readOnlyHint: boolean } }[] } };
    expect(list.result.tools.length).toBeGreaterThan(0);
    expect(list.result.tools.every((t) => t.annotations.readOnlyHint)).toBe(true);
  });

  it("returns to Claude with the code, the client state, and the issuer", async () => {
    const h = harness(db, mockFreeAgent());
    const { registerClient, approveAndReturn, authorizeUrl } = await import("./helpers/http.js");
    const clientId = await registerClient(h);
    const back = await approveAndReturn(h, await authorizeUrl({ clientId, verifier: "v".repeat(43) }));
    expect(`${back.origin}${back.pathname}`).toBe(CLAUDE_CALLBACK);
    expect(back.searchParams.get("code")).toMatch(/^fam_ac_/);
    expect(back.searchParams.get("state")).toBe("client-state-123");
    expect(back.searchParams.get("iss")).toBe(BASE);
  });

  it("stores FreeAgent tokens encrypted, never in plain text", async () => {
    const h = harness(db, mockFreeAgent());
    await connectClaude(h);
    const { rows } = await db.pool.query<{ access_ct: Buffer; refresh_ct: Buffer }>("SELECT access_ct, refresh_ct FROM freeagent_grants");
    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(row.access_ct.toString("latin1")).not.toContain("fa-access");
      expect(row.refresh_ct.toString("latin1")).not.toContain("fa-refresh");
    }
    const dump = JSON.stringify((await db.pool.query("SELECT * FROM access_tokens")).rows);
    expect(dump).not.toContain("fam_at_");
  });
});
