import { describe, expect, it } from "vitest";
import { toBase64Url } from "../src/crypto/encoding.js";
import { DecryptionError, KeyRing, KeyRingError } from "../src/crypto/keyring.js";

const key = (fill: number): string => Buffer.alloc(32, fill).toString("base64");

describe("key ring", () => {
  it("round-trips with the newest key and a random 96-bit IV", async () => {
    const ring = await KeyRing.parse(`v1:${key(1)},v2:${key(2)}`);
    expect(ring.currentVersion).toBe("v2");
    const a = await ring.encrypt("secret", "id|company|access");
    const b = await ring.encrypt("secret", "id|company|access");
    expect(a.iv).toHaveLength(12);
    expect(toBase64Url(a.iv)).not.toBe(toBase64Url(b.iv));
    expect(await ring.decrypt(a, "id|company|access")).toBe("secret");
  });

  it("key rotation round-trip: decrypts old records after a new key is added", async () => {
    const old = await KeyRing.parse(`v1:${key(1)}`);
    const record = await old.encrypt("refresh-token", "g1|42|refresh");
    const rotated = await KeyRing.parse(`v2:${key(2)},v1:${key(1)}`);
    expect(await rotated.decrypt(record, "g1|42|refresh")).toBe("refresh-token");
    const reencrypted = await rotated.encrypt("refresh-token", "g1|42|refresh");
    expect(reencrypted.keyVersion).toBe("v2");
    const newOnly = await KeyRing.parse(`v2:${key(2)}`);
    expect(await newOnly.decrypt(reencrypted, "g1|42|refresh")).toBe("refresh-token");
    await expect(newOnly.decrypt(record, "g1|42|refresh")).rejects.toThrow(DecryptionError);
  });

  it("AAD mismatch fails: ciphertext cannot move to another record, company, or field", async () => {
    const ring = await KeyRing.parse(`v1:${key(1)}`);
    const value = await ring.encrypt("token", "g1|42|access");
    await expect(ring.decrypt(value, "g2|42|access")).rejects.toThrow(DecryptionError);
    await expect(ring.decrypt(value, "g1|43|access")).rejects.toThrow(DecryptionError);
    await expect(ring.decrypt(value, "g1|42|refresh")).rejects.toThrow(DecryptionError);
  });

  it("detects tampered ciphertext", async () => {
    const ring = await KeyRing.parse(`v1:${key(1)}`);
    const value = await ring.encrypt("token", "aad");
    value.ciphertext[0] = (value.ciphertext[0] ?? 0) ^ 1;
    await expect(ring.decrypt(value, "aad")).rejects.toThrow(DecryptionError);
  });

  it.each([
    ["missing", undefined],
    ["empty", ""],
    ["no version", key(1)],
    ["short key", `v1:${Buffer.alloc(16, 1).toString("base64")}`],
    ["duplicate version", `v1:${key(1)},v1:${key(2)}`],
    ["bad base64", "v1:not*base64"],
  ])("rejects %s without echoing key material", async (_label, value) => {
    const error = await KeyRing.parse(value).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(KeyRingError);
    expect((error as Error).message).not.toContain(key(1));
    expect((error as Error).message).not.toContain(key(2));
  });
});
