import { chmod, mkdir, open, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import { z } from "zod";
import { fromBase64, toBase64Url } from "../crypto/encoding.js";
import type { KeyRing } from "../crypto/keyring.js";
import type { FreeAgentEnvironment } from "../freeagent/endpoints.js";
import type { FreeAgentTokens } from "../freeagent/oauth.js";

/**
 * Encrypted local token file for stdio mode.
 *
 * - Mode 0600, in a 0700 directory. Reading refuses a file others can read.
 * - AES-256-GCM, AAD = "local|<environment>|<company id>", so a file cannot
 *   be moved to another company or environment.
 * - Written atomically through a temporary file and rename.
 */

const RECORD_ID = "local";

const fileShape = z
  .object({
    format: z.literal(1),
    environment: z.enum(["sandbox", "production"]),
    companyId: z.string().regex(/^\d{1,20}$/),
    keyVersion: z.string(),
    iv: z.string(),
    ciphertext: z.string(),
  })
  .strict();

const plainShape = z
  .object({ accessToken: z.string(), refreshToken: z.string(), accessExpiresAt: z.number() })
  .strict();

export class TokenFileError extends Error {
  override name = "TokenFileError";
}

export function tokenFileAad(environment: FreeAgentEnvironment, companyId: string): string {
  return `${RECORD_ID}|${environment}|${companyId}`;
}

export class TokenFile {
  constructor(
    readonly path: string,
    private readonly keys: KeyRing,
  ) {}

  async write(environment: FreeAgentEnvironment, companyId: string, tokens: FreeAgentTokens): Promise<void> {
    const encrypted = await this.keys.encrypt(
      JSON.stringify({
        accessToken: tokens.accessToken,
        refreshToken: tokens.refreshToken,
        accessExpiresAt: tokens.accessExpiresAt,
      }),
      tokenFileAad(environment, companyId),
    );
    const body = JSON.stringify({
      format: 1,
      environment,
      companyId,
      keyVersion: encrypted.keyVersion,
      iv: toBase64Url(encrypted.iv),
      ciphertext: toBase64Url(encrypted.ciphertext),
    });
    const dir = dirname(this.path);
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const temp = `${this.path}.${process.pid}.tmp`;
    const handle = await open(temp, "w", 0o600);
    try {
      await handle.writeFile(body, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    await chmod(temp, 0o600);
    await rename(temp, this.path);
  }

  /** Returns null when the file does not exist. */
  async read(environment: FreeAgentEnvironment, companyId: string): Promise<FreeAgentTokens | null> {
    let info;
    try {
      info = await stat(this.path);
    } catch (error) {
      if (isNotFound(error)) return null;
      throw error;
    }
    if (process.platform !== "win32" && (info.mode & 0o077) !== 0) {
      throw new TokenFileError(
        `Refusing to read ${this.path}: other users can access it. Run: chmod 600 "${this.path}"`,
      );
    }
    const handle = await open(this.path, "r");
    let raw: string;
    try {
      raw = await handle.readFile("utf8");
    } finally {
      await handle.close();
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      throw new TokenFileError("The token file is not valid JSON. Run `login` again.");
    }
    const parsed = fileShape.safeParse(json);
    if (!parsed.success) throw new TokenFileError("The token file has an unknown format. Run `login` again.");
    const file = parsed.data;
    if (file.environment !== environment || file.companyId !== companyId) {
      throw new TokenFileError(
        "The token file belongs to a different FreeAgent company or environment. Run `login` again.",
      );
    }
    const iv = fromBase64(file.iv);
    const ciphertext = fromBase64(file.ciphertext);
    if (!iv || !ciphertext) throw new TokenFileError("The token file is damaged. Run `login` again.");
    const plain = await this.keys.decrypt({ keyVersion: file.keyVersion, iv, ciphertext }, tokenFileAad(environment, companyId));
    const tokens = plainShape.safeParse(JSON.parse(plain));
    if (!tokens.success) throw new TokenFileError("The token file is damaged. Run `login` again.");
    return tokens.data;
  }

  async delete(): Promise<void> {
    await rm(this.path, { force: true });
  }
}

function isNotFound(error: unknown): boolean {
  return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
