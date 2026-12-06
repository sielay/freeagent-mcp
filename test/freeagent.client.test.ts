import { describe, expect, it } from "vitest";
import { FreeAgentApiError, FreeAgentClient } from "../src/freeagent/client.js";
import { json, mockFreeAgent } from "./helpers/mock-freeagent.js";
import { staticClient } from "./helpers/mcp.js";

describe("FreeAgent client", () => {
  it("sends a bearer token, a User-Agent, and JSON accept", async () => {
    const fa = mockFreeAgent();
    await staticClient(fa).get("/company");
    const call = fa.calls[0];
    expect(call?.headers.get("authorization")).toBe("Bearer fa-access-1");
    expect(call?.headers.get("user-agent")).toMatch(/freeagent-mcp/);
    expect(call?.headers.get("accept")).toBe("application/json");
    expect(call?.url.origin).toBe("https://api.sandbox.freeagent.com");
  });

  it("times out slow FreeAgent calls", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/company", () => new Promise<Response>(() => undefined));
    const client = new FreeAgentClient({
      environment: "sandbox",
      fetch: fa.fetch,
      timeoutMs: 50,
      tokens: { getAccessToken: () => Promise.resolve("fa-access-1"), refreshAfterRejection: () => Promise.reject(new Error("x")) },
    });
    await expect(client.get("/company")).rejects.toMatchObject({ code: "timeout" });
  });

  it("maps 429 with Retry-After and drops the body", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/company", () => new Response("You must not exceed 15 requests", { status: 429, headers: { "Retry-After": "60" } }));
    const error = await staticClient(fa).get("/company").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(FreeAgentApiError);
    expect(error).toMatchObject({ code: "rate_limited", retryAfterSeconds: 60 });
    expect((error as Error).message).not.toContain("exceed");
  });

  it("refreshes once after a 401 and retries", async () => {
    const fa = mockFreeAgent();
    let refreshed = 0;
    const client = new FreeAgentClient({
      environment: "sandbox",
      fetch: fa.fetch,
      tokens: {
        getAccessToken: () => Promise.resolve("expired"),
        refreshAfterRejection: (stale) => {
          expect(stale).toBe("expired");
          refreshed += 1;
          return Promise.resolve("fa-access-1");
        },
      },
    });
    await expect(client.get("/company")).resolves.toBeTruthy();
    expect(refreshed).toBe(1);
  });

  it("rejects paths that could leave the FreeAgent API", async () => {
    const fa = mockFreeAgent();
    const client = staticClient(fa);
    for (const path of ["//evil.example/x", "/../approve_app", "https://evil.example", "/company?x=1", "company"]) {
      await expect(client.get(path)).rejects.toMatchObject({ code: "bad_request" });
    }
    expect(fa.calls).toHaveLength(0);
  });

  it("detects more pages from X-Total-Count when Link is missing", async () => {
    const fa = mockFreeAgent();
    fa.on("GET", "/v2/contacts", () => json({ contacts: [{}, {}] }, { headers: { "X-Total-Count": "5" } }));
    const page = await staticClient(fa).getPage("/contacts", "contacts", {}, 1, 2);
    expect(page.hasMore).toBe(true);
    expect(page.totalCount).toBe(5);
  });
});
