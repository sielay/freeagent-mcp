/**
 * In-process FreeAgent fake. Routes by method and path, records every call,
 * and never touches the network.
 */

export const SANDBOX = "https://api.sandbox.freeagent.com";
export const COMPANY_ID = "424242";
export const OTHER_COMPANY_ID = "999";

export interface RecordedCall {
  method: string;
  url: URL;
  headers: Headers;
  body: string | undefined;
}

export type Handler = (call: RecordedCall) => Response | Promise<Response>;

export function json(body: unknown, init: ResponseInit = {}): Response {
  return new Response(JSON.stringify(body), {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers as Record<string, string> | undefined) },
  });
}

export interface MockFreeAgent {
  fetch: typeof fetch;
  calls: RecordedCall[];
  on(method: string, path: string, handler: Handler): void;
  /** Access tokens FreeAgent currently accepts. */
  validAccessTokens: Set<string>;
  refreshCount: number;
  companyId: string;
}

export function mockFreeAgent(options: { companyId?: string } = {}): MockFreeAgent {
  const routes = new Map<string, Handler>();
  const state: MockFreeAgent = {
    calls: [],
    validAccessTokens: new Set(["fa-access-1"]),
    refreshCount: 0,
    companyId: options.companyId ?? COMPANY_ID,
    on(method, path, handler) {
      routes.set(`${method} ${path}`, handler);
    },
    fetch: (async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
      const method = (init?.method ?? "GET").toUpperCase();
      const headers = new Headers(init?.headers);
      const body = typeof init?.body === "string" ? init.body : undefined;
      const call = { method, url, headers, body };
      state.calls.push(call);
      if (init?.signal?.aborted) throw init.signal.reason as Error;
      const route = routes.get(`${method} ${url.pathname}`);
      const run = async (): Promise<Response> => {
        if (route) return route(call);
        if (url.pathname === "/v2/token_endpoint") return tokenEndpoint(state, call);
        const auth = headers.get("authorization") ?? "";
        if (!state.validAccessTokens.has(auth.replace(/^Bearer /, ""))) {
          return new Response("bad token", { status: 401 });
        }
        if (method === "GET" && url.pathname === "/v2/company") {
          return json({ company: { url: `${SANDBOX}/v2/company`, id: Number(state.companyId), name: "Test Ltd", subdomain: "testltd", type: "UkLimitedCompany", currency: "GBP" } });
        }
        return new Response("not found", { status: 404 });
      };
      if (init?.signal) {
        const signal = init.signal;
        return Promise.race([
          run(),
          new Promise<never>((_, reject) => {
            signal.addEventListener("abort", () => { reject(signal.reason as Error); }, { once: true });
          }),
        ]);
      }
      return run();
    }),
  };
  return state;
}

function tokenEndpoint(state: MockFreeAgent, call: RecordedCall): Response {
  const form = new URLSearchParams(call.body ?? "");
  const grant = form.get("grant_type");
  if (grant === "authorization_code" && form.get("code") === "good-code") {
    state.validAccessTokens.add("fa-access-1");
    return json({ access_token: "fa-access-1", refresh_token: "fa-refresh-1", expires_in: 3600, token_type: "bearer" });
  }
  if (grant === "refresh_token" && /^fa-refresh-\d+$/.test(form.get("refresh_token") ?? "")) {
    state.refreshCount += 1;
    const n = state.refreshCount + 1;
    state.validAccessTokens.add(`fa-access-${n}`);
    return json({ access_token: `fa-access-${n}`, refresh_token: `fa-refresh-${n}`, expires_in: 3600 });
  }
  return json({ error: "invalid_grant" }, { status: 400 });
}

export function transactions(count: number, start = 1): Record<string, string>[] {
  return Array.from({ length: count }, (_, i) => {
    const n = start + i;
    return {
      url: `${SANDBOX}/v2/bank_transactions/${n}`,
      dated_on: "2026-10-01",
      amount: n % 2 === 0 ? "-10.50" : "100.25",
      unexplained_amount: n % 3 === 0 ? "5.00" : "0.0",
      description: `Txn ${n}`,
    };
  });
}

/** Serves `total` transactions in pages, with X-Total-Count and a Link header. */
export function servePagedTransactions(fa: MockFreeAgent, total: number): void {
  fa.on("GET", "/v2/bank_transactions", ({ url, headers }) => {
    if (!fa.validAccessTokens.has((headers.get("authorization") ?? "").replace(/^Bearer /, ""))) {
      return new Response("", { status: 401 });
    }
    const page = Number(url.searchParams.get("page") ?? "1");
    const perPage = Number(url.searchParams.get("per_page") ?? "25");
    const first = (page - 1) * perPage + 1;
    const count = Math.max(0, Math.min(perPage, total - first + 1));
    const hasNext = first + count - 1 < total;
    const link = hasNext ? `<${SANDBOX}/v2/bank_transactions?page=${page + 1}>; rel="next"` : "";
    return json(
      { bank_transactions: transactions(count, first) },
      { headers: { "X-Total-Count": String(total), ...(link ? { Link: link } : {}) } },
    );
  });
}
