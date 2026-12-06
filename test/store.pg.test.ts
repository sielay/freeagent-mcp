import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { loadHttpConfig, normalisePem } from "../src/config/http.js";
import { createHttpHandler } from "../src/http/handler.js";
import { pgConnection } from "../src/store/pg.js";
import { createTestDb, hasDatabase, TEST_DATABASE_URL, type TestDb } from "./helpers/db.js";

const PEM = "-----BEGIN CERTIFICATE-----\nMIIBszCCAVmgAwIBAgIUQ\n-----END CERTIFICATE-----";

describe("TCP Postgres TLS settings", () => {
  it("verify-full verifies the certificate with the given CA, and strips sslmode from the URL", () => {
    const c = pgConnection("postgresql://u:p@db.example.com:6543/postgres?sslmode=verify-full", PEM);
    expect(c.ssl).toEqual({ rejectUnauthorized: true, ca: PEM });
    expect(c.connectionString).not.toContain("sslmode");
  });

  it("require encrypts without verifying, as libpq does", () => {
    expect(pgConnection("postgresql://u:p@db.example.com/postgres?sslmode=require").ssl).toEqual({ rejectUnauthorized: false });
  });

  it("no sslmode means no TLS, which configuration allows only for loopback hosts", () => {
    expect(pgConnection("postgresql://u:p@127.0.0.1/postgres").ssl).toBe(false);
  });

  it("accepts a PEM with escaped line breaks and rejects anything else", () => {
    expect(normalisePem(PEM.replace(/\n/g, "\\n"))).toBe(`${PEM}\n`);
    expect(normalisePem("not a certificate")).toBeUndefined();
  });

  it("fail closed: a malformed DATABASE_CA_CERT stops start-up", () => {
    const env = {
      PUBLIC_BASE_URL: "https://books.example.test",
      FREEAGENT_CLIENT_ID: "id",
      FREEAGENT_CLIENT_SECRET: "secret",
      ALLOWED_FREEAGENT_COMPANY_ID: "1",
      TOKEN_ENCRYPTION_KEYS: `v1:${Buffer.alloc(32, 1).toString("base64")}`,
      DATABASE_URL: "postgresql://u:p@db.example.com/postgres?sslmode=verify-full",
      DATABASE_CA_CERT: "oops",
    };
    expect(() => loadHttpConfig(env, { requireDatabase: true })).toThrow(/DATABASE_CA_CERT/);
  });
});

describe.skipIf(!hasDatabase)("handler over TCP Postgres", () => {
  let db: TestDb;
  let schema: string;
  beforeAll(async () => {
    db = await createTestDb();
    const result = await db.pool.query<{ s: string }>("SELECT current_schema() AS s");
    schema = result.rows[0]?.s ?? "";
  });
  afterAll(async () => db.close());

  it("a non-Neon DATABASE_URL stores data through pg", async () => {
    const url = new URL(TEST_DATABASE_URL ?? "");
    url.searchParams.set("options", `-c search_path=${schema}`);
    const handler = createHttpHandler({
      env: {
        PUBLIC_BASE_URL: "https://books.example.test",
        FREEAGENT_CLIENT_ID: "id",
        FREEAGENT_CLIENT_SECRET: "secret",
        ALLOWED_FREEAGENT_COMPANY_ID: "1",
        TOKEN_ENCRYPTION_KEYS: `v1:${Buffer.alloc(32, 1).toString("base64")}`,
        DATABASE_URL: url.toString(),
      },
    });
    const response = await handler(
      new Request("https://books.example.test/register", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ client_name: "pg test", redirect_uris: ["https://claude.ai/api/mcp/auth_callback"] }),
      }),
    );
    expect(response.status).toBe(201);
    const { rows } = await db.pool.query("SELECT client_name FROM oauth_clients");
    expect(rows.map((r: Record<string, unknown>) => r["client_name"])).toContain("pg test");
  });
});
