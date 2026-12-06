import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { timingSafeEqual, utf8 } from "../crypto/encoding.js";

const PAGE_HEADERS = {
  "Content-Type": "text/html; charset=utf-8",
  "Content-Security-Policy": "default-src 'none'; frame-ancestors 'none'; base-uri 'none'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

function page(message: string): string {
  return `<!doctype html><meta charset="utf-8"><title>FreeAgent MCP</title><p>${message}</p>`;
}

/**
 * Listens on 127.0.0.1 for FreeAgent's redirect, checks `state` in constant
 * time, and resolves with the authorisation code. Gives up after `timeoutMs`.
 */
export function waitForLoopbackCode(redirectUri: string, state: string, timeoutMs = 5 * 60 * 1000): Promise<string> {
  const expected = new URL(redirectUri);
  return new Promise((resolve, reject) => {
    const server = createServer((req, res) => {
      const url = new URL(req.url ?? "/", expected.origin);
      if (req.method !== "GET" || url.pathname !== expected.pathname) {
        res.writeHead(404, PAGE_HEADERS).end(page("Not found."));
        return;
      }
      const gotState = url.searchParams.get("state") ?? "";
      if (!timingSafeEqual(utf8(gotState), utf8(state))) {
        res.writeHead(400, PAGE_HEADERS).end(page("The sign-in state did not match. Start again."));
        finish(new Error("State mismatch on the FreeAgent callback"));
        return;
      }
      const code = url.searchParams.get("code");
      if (url.searchParams.has("error") || !code) {
        res.writeHead(400, PAGE_HEADERS).end(page("FreeAgent did not grant access. You can close this tab."));
        finish(new Error("FreeAgent did not grant access"));
        return;
      }
      res.writeHead(200, PAGE_HEADERS).end(page("Done. You can close this tab and return to the terminal."));
      finish(undefined, code);
    });
    const timer = setTimeout(() => {
      finish(new Error("Timed out waiting for FreeAgent approval"));
    }, timeoutMs);
    function finish(error: Error | undefined, code?: string): void {
      clearTimeout(timer);
      server.close();
      if (error) reject(error);
      else if (code !== undefined) resolve(code);
    }
    server.on("error", (error) => { finish(error); });
    server.listen(Number(expected.port), "127.0.0.1");
  });
}

/** Opens a URL in the default browser on macOS and Linux. Elsewhere, the printed URL is enough. */
export function openInBrowser(url: string): void {
  const command = process.platform === "darwin" ? "open" : process.platform === "linux" ? "xdg-open" : undefined;
  if (!command) return;
  const child = spawn(command, [url], { stdio: "ignore", detached: true });
  child.on("error", () => undefined);
  child.unref();
}
