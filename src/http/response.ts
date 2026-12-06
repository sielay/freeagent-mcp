import type { ReadableStreamDefaultReader, ReadableStreamReadResult } from "node:stream/web";
import { sha256, toBase64, utf8 } from "../crypto/encoding.js";

/** Headers on every response. */
const BASE_HEADERS: Record<string, string> = {
  "Strict-Transport-Security": "max-age=63072000; includeSubDomains",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "X-Frame-Options": "DENY",
  "Cross-Origin-Resource-Policy": "same-origin",
};

export function withSecurityHeaders(response: Response): Response {
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(BASE_HEADERS)) {
    if (!headers.has(name)) headers.set(name, value);
  }
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

export function json(body: unknown, status = 200, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

/** Token, registration, and authorization responses must never be cached. */
export const NO_STORE = { "Cache-Control": "no-store", Pragma: "no-cache" };

export function oauthError(error: string, description: string, status = 400, headers: Record<string, string> = {}): Response {
  return json({ error, error_description: description }, status, { ...NO_STORE, ...headers });
}

export function redirect(location: string, headers: Record<string, string> = {}): Response {
  return new Response(null, { status: 302, headers: { Location: location, ...NO_STORE, ...headers } });
}

/**
 * Ends a form submission with a page that moves on by itself. Browsers apply
 * form-action to every redirect after a submission, and FreeAgent's sign-in
 * redirects through hosts that cannot be listed in advance (each company has
 * its own subdomain). A navigation started by this page is not part of the
 * submission, so form-action can stay 'self'.
 */
export async function continuePage(location: string, message: string, cookies: readonly string[] = []): Promise<Response> {
  const href = escapeHtml(location);
  const response = await html(
    message,
    `<h1>${escapeHtml(message)}</h1><p><a id="continue" href="${href}">Continue</a> if nothing happens.</p>`,
    200,
    { "Referrer-Policy": "no-referrer" },
    `<meta http-equiv="refresh" content="0;url=${href}">`,
  );
  for (const value of cookies) response.headers.append("Set-Cookie", value);
  return response;
}

export function methodNotAllowed(allow: string): Response {
  return new Response(null, { status: 405, headers: { Allow: allow } });
}

export function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

const STYLE =
  "body{font:16px/1.5 system-ui,sans-serif;max-width:34rem;margin:3rem auto;padding:0 1rem;color:#1a1a1a}" +
  "code{background:#f2f2f2;padding:0 .25rem}button{font:inherit;padding:.5rem 1rem;margin-right:.5rem}";

/** HTML page with a strict CSP: no scripts, one hashed inline style, no framing. */
export async function html(
  title: string,
  bodyHtml: string,
  status = 200,
  headers: Record<string, string> = {},
  /** Extra trusted markup for <head>, such as a meta refresh. */
  headHtml = "",
): Promise<Response> {
  const styleHash = toBase64(await sha256(utf8(STYLE)));
  const csp = [
    "default-src 'none'",
    `style-src 'sha256-${styleHash}'`,
    "form-action 'self'",
    "frame-ancestors 'none'",
    "base-uri 'none'",
  ].join("; ");
  const page = `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(title)}</title><style>${STYLE}</style>${headHtml}</head><body>${bodyHtml}</body></html>`;
  return new Response(page, {
    status,
    headers: { "Content-Type": "text/html; charset=utf-8", "Content-Security-Policy": csp, ...NO_STORE, ...headers },
  });
}

export function parseCookies(header: string | null): Map<string, string> {
  const out = new Map<string, string>();
  for (const part of (header ?? "").split(";")) {
    const index = part.indexOf("=");
    if (index > 0) out.set(part.slice(0, index).trim(), part.slice(index + 1).trim());
  }
  return out;
}

/**
 * `__Host-` cookie: Secure, path /, no Domain. `secure` is false only for
 * http://localhost development, where browsers reject the prefix.
 */
export function cookie(name: string, value: string, options: { maxAge: number; sameSite: "Strict" | "Lax"; secure: boolean; path: string }): string {
  const prefix = options.secure ? "__Host-" : "";
  return `${prefix}${name}=${value}; Path=${options.secure ? "/" : options.path}; Max-Age=${options.maxAge}; HttpOnly; SameSite=${options.sameSite}${options.secure ? "; Secure" : ""}`;
}

export function cookieName(name: string, secure: boolean): string {
  return secure ? `__Host-${name}` : name;
}

export class BodyTooLargeError extends Error {
  override name = "BodyTooLargeError";
}

/** Reads a request body as text, refusing more than `maxBytes`. */
export async function readBody(request: Request, maxBytes: number): Promise<string> {
  const declared = request.headers.get("content-length");
  if (declared !== null && (!/^\d+$/.test(declared) || Number(declared) > maxBytes)) throw new BodyTooLargeError();
  if (!request.body) return "";
  const reader = request.body.getReader() as ReadableStreamDefaultReader<Uint8Array>;
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const chunk: ReadableStreamReadResult<Uint8Array> = await reader.read();
    if (chunk.done) break;
    const value = chunk.value;
    total += value.length;
    if (total > maxBytes) {
      await reader.cancel();
      throw new BodyTooLargeError();
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    all.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder().decode(all);
}
