import { randomBytes, sha256, toBase64Url, utf8 } from "./encoding.js";

/**
 * Opaque tokens: 32 random bytes, base64url, behind a type prefix. The
 * prefix lets the server reject a wrong-type token before any lookup and
 * lets secret scanners spot leaks. Only SHA-256 hashes reach the database.
 */
export const TOKEN_PREFIX = {
  access: "fam_at_",
  refresh: "fam_rt_",
  code: "fam_ac_",
} as const;

export type TokenKind = keyof typeof TOKEN_PREFIX;

export function randomToken(kind: TokenKind): string {
  return TOKEN_PREFIX[kind] + toBase64Url(randomBytes(32));
}

/** Random value with no prefix, for state, CSRF, and client IDs. */
export function randomId(bytes = 32): string {
  return toBase64Url(randomBytes(bytes));
}

const BODY = /^[A-Za-z0-9_-]{43}$/;

/** True when `token` has the prefix for `kind` and a well-formed body. */
export function isTokenOfKind(token: string, kind: TokenKind): boolean {
  const prefix = TOKEN_PREFIX[kind];
  return token.startsWith(prefix) && BODY.test(token.slice(prefix.length));
}

export function hashToken(token: string): Promise<Uint8Array<ArrayBuffer>> {
  return sha256(utf8(token));
}

/** PKCE S256: base64url(SHA-256(verifier)). */
export async function pkceChallenge(verifier: string): Promise<string> {
  return toBase64Url(await sha256(utf8(verifier)));
}
