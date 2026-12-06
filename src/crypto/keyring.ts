import type { webcrypto } from "node:crypto";
import { fromBase64, randomBytes, utf8, fromUtf8 } from "./encoding.js";

/**
 * AES-256-GCM key ring.
 *
 * `TOKEN_ENCRYPTION_KEYS` holds `v<N>:<base64 32 bytes>` entries separated by
 * commas. The highest version encrypts; any listed version decrypts.
 */

export interface EncryptedValue {
  keyVersion: string;
  /** 96-bit random IV. */
  iv: Uint8Array<ArrayBuffer>;
  /** Ciphertext with the 128-bit GCM tag appended. */
  ciphertext: Uint8Array<ArrayBuffer>;
}

export class KeyRingError extends Error {
  override name = "KeyRingError";
}

export class DecryptionError extends Error {
  override name = "DecryptionError";
}

interface Entry {
  version: string;
  number: number;
  key: webcrypto.CryptoKey;
}

export class KeyRing {
  readonly #entries: Map<string, Entry>;
  readonly #current: Entry;

  private constructor(entries: Entry[]) {
    this.#entries = new Map(entries.map((e) => [e.version, e]));
    const sorted = [...entries].sort((a, b) => b.number - a.number);
    const newest = sorted[0];
    if (!newest) throw new KeyRingError("TOKEN_ENCRYPTION_KEYS holds no keys");
    this.#current = newest;
  }

  /** Checks the env value's format without importing keys. Throws KeyRingError. */
  static check(value: string | undefined): void {
    for (const entry of parseEntries(value)) entry.raw.fill(0);
  }

  /** Parses the env value. Error messages never include key material. */
  static async parse(value: string | undefined): Promise<KeyRing> {
    const entries: Entry[] = [];
    for (const { version, number, raw } of parseEntries(value)) {
      const key = await crypto.subtle.importKey("raw", raw, { name: "AES-GCM" }, false, [
        "encrypt",
        "decrypt",
      ]);
      raw.fill(0);
      entries.push({ version, number, key });
    }
    return new KeyRing(entries);
  }

  get currentVersion(): string {
    return this.#current.version;
  }

  get versions(): string[] {
    return [...this.#entries.keys()];
  }

  async encrypt(plaintext: string, aad: string): Promise<EncryptedValue> {
    const iv = randomBytes(12);
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: utf8(aad), tagLength: 128 },
        this.#current.key,
        utf8(plaintext),
      ),
    );
    return { keyVersion: this.#current.version, iv, ciphertext };
  }

  async decrypt(value: EncryptedValue, aad: string): Promise<string> {
    const entry = this.#entries.get(value.keyVersion);
    if (!entry) throw new DecryptionError(`No key for version ${value.keyVersion}`);
    if (value.iv.length !== 12) throw new DecryptionError("IV must be 12 bytes");
    try {
      const plain = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: value.iv, additionalData: utf8(aad), tagLength: 128 },
        entry.key,
        value.ciphertext,
      );
      return fromUtf8(new Uint8Array(plain));
    } catch {
      throw new DecryptionError("Ciphertext failed authentication");
    }
  }
}

function parseEntries(value: string | undefined): { version: string; number: number; raw: Uint8Array<ArrayBuffer> }[] {
  if (value === undefined || value.trim() === "") {
    throw new KeyRingError("TOKEN_ENCRYPTION_KEYS is missing");
  }
  const out: { version: string; number: number; raw: Uint8Array<ArrayBuffer> }[] = [];
  const parts = value.split(",").map((p) => p.trim()).filter((p) => p !== "");
  for (const [index, part] of parts.entries()) {
    const match = /^(v(\d{1,6})):(.+)$/.exec(part);
    if (!match?.[1] || !match[2] || !match[3]) {
      throw new KeyRingError(
        `TOKEN_ENCRYPTION_KEYS entry ${index + 1} must look like v1:<base64 of 32 bytes>`,
      );
    }
    const version = match[1];
    if (out.some((e) => e.version === version)) {
      throw new KeyRingError(`TOKEN_ENCRYPTION_KEYS lists version ${version} twice`);
    }
    const raw = fromBase64(match[3]);
    if (raw?.length !== 32) {
      throw new KeyRingError(`TOKEN_ENCRYPTION_KEYS version ${version} must decode to exactly 32 bytes`);
    }
    out.push({ version, number: Number(match[2]), raw });
  }
  if (out.length === 0) throw new KeyRingError("TOKEN_ENCRYPTION_KEYS holds no keys");
  return out;
}
