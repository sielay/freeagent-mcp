import { chmod, mkdtemp, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { loadLocalConfig } from "../src/config/env.js";
import { KeyRing } from "../src/crypto/keyring.js";
import { CompanyNotAllowedError } from "../src/freeagent/company.js";
import { runLogin, type LoginDependencies } from "../src/local/login.js";
import { prepareLocalRuntime } from "../src/local/stdio.js";
import { LocalTokenSource } from "../src/local/token-source.js";
import { TokenFile, TokenFileError } from "../src/store/token-file.js";
import { COMPANY_ID, mockFreeAgent, OTHER_COMPANY_ID, type MockFreeAgent } from "./helpers/mock-freeagent.js";

const KEYS = `v1:${Buffer.alloc(32, 9).toString("base64")}`;
let dir: string;
let path: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), "famcp-"));
  path = join(dir, "nested", "tokens.enc");
});

const oauth = (fa: MockFreeAgent) => ({
  environment: "sandbox" as const,
  clientId: "cid",
  clientSecret: "csecret",
  timeoutMs: 2000,
  fetch: fa.fetch,
});

function loginDeps(fa: MockFreeAgent, file: TokenFile, extra: Partial<LoginDependencies> = {}): LoginDependencies {
  return {
    oauth: oauth(fa),
    environment: "sandbox",
    port: 53682,
    allowedCompanyId: COMPANY_ID,
    discover: false,
    tokenFile: file,
    waitForCode: () => Promise.resolve("good-code"),
    openUrl: () => undefined,
    print: () => undefined,
    ...extra,
  };
}

describe("encrypted token file", () => {
  it("writes mode 0600 and round-trips", async () => {
    const file = new TokenFile(path, await KeyRing.parse(KEYS));
    await file.write("sandbox", COMPANY_ID, { accessToken: "a", refreshToken: "r", accessExpiresAt: 1 });
    expect((await stat(path)).mode & 0o777).toBe(0o600);
    expect(await readFile(path, "utf8")).not.toContain('"r"');
    expect(await file.read("sandbox", COMPANY_ID)).toEqual({ accessToken: "a", refreshToken: "r", accessExpiresAt: 1 });
  });

  it("refuses a file other users can read", async () => {
    const file = new TokenFile(path, await KeyRing.parse(KEYS));
    await file.write("sandbox", COMPANY_ID, { accessToken: "a", refreshToken: "r", accessExpiresAt: 1 });
    await chmod(path, 0o644);
    await expect(file.read("sandbox", COMPANY_ID)).rejects.toThrow(/other users/);
  });

  it("wrong company: a file edited to claim another company fails authentication", async () => {
    const file = new TokenFile(path, await KeyRing.parse(KEYS));
    await file.write("sandbox", COMPANY_ID, { accessToken: "a", refreshToken: "r", accessExpiresAt: 1 });
    const tampered = (await readFile(path, "utf8")).replace(`"companyId":"${COMPANY_ID}"`, `"companyId":"${OTHER_COMPANY_ID}"`);
    await writeFile(path, tampered, { mode: 0o600 });
    await expect(file.read("sandbox", OTHER_COMPANY_ID)).rejects.toThrow(/authentication/);
    await expect(file.read("sandbox", COMPANY_ID)).rejects.toThrow(TokenFileError);
  });
});

describe("local login", () => {
  it("stores tokens for the allowed company", async () => {
    const fa = mockFreeAgent();
    const file = new TokenFile(path, await KeyRing.parse(KEYS));
    let printed = "";
    await runLogin(loginDeps(fa, file, { print: (l) => { printed += l; } }));
    expect((await file.read("sandbox", COMPANY_ID))?.refreshToken).toBe("fa-refresh-1");
    expect(printed).not.toContain("fa-refresh-1");
    expect(printed).not.toContain("fa-access-1");
  });

  it("wrong company: refuses and never writes tokens", async () => {
    const fa = mockFreeAgent({ companyId: OTHER_COMPANY_ID });
    const file = new TokenFile(path, await KeyRing.parse(KEYS));
    await expect(runLogin(loginDeps(fa, file))).rejects.toThrow(CompanyNotAllowedError);
    await expect(stat(path)).rejects.toThrow();
  });

  it("discover prints the company ID and stores nothing", async () => {
    const fa = mockFreeAgent();
    const file = new TokenFile(path, await KeyRing.parse(KEYS));
    const lines: string[] = [];
    await runLogin(loginDeps(fa, file, { discover: true, allowedCompanyId: undefined, print: (l) => lines.push(l) }));
    expect(lines.join("\n")).toContain(`ALLOWED_FREEAGENT_COMPANY_ID=${COMPANY_ID}`);
    await expect(stat(path)).rejects.toThrow();
  });

  it("uses a loopback redirect and a random state", async () => {
    const fa = mockFreeAgent();
    const file = new TokenFile(path, await KeyRing.parse(KEYS));
    const seen: { uri: string; state: string }[] = [];
    const deps = loginDeps(fa, file, {
      waitForCode: (uri, state) => {
        seen.push({ uri, state });
        return Promise.resolve("good-code");
      },
    });
    await runLogin(deps);
    await runLogin(deps);
    expect(seen[0]?.uri).toBe("http://127.0.0.1:53682/callback");
    expect(seen[0]?.state).toHaveLength(43);
    expect(seen[0]?.state).not.toBe(seen[1]?.state);
  });
});

describe("stdio runtime", () => {
  const env = (extra: Record<string, string> = {}) => ({
    FREEAGENT_CLIENT_ID: "cid",
    FREEAGENT_CLIENT_SECRET: "csecret",
    ALLOWED_FREEAGENT_COMPANY_ID: COMPANY_ID,
    TOKEN_ENCRYPTION_KEYS: KEYS,
    FREEAGENT_TOKEN_FILE: path,
    ...extra,
  });

  it("wrong company at start-up: refuses and deletes the token file", async () => {
    const fa = mockFreeAgent({ companyId: OTHER_COMPANY_ID });
    const file = new TokenFile(path, await KeyRing.parse(KEYS));
    await file.write("sandbox", COMPANY_ID, { accessToken: "fa-access-1", refreshToken: "fa-refresh-1", accessExpiresAt: Date.now() + 3600_000 });
    await expect(prepareLocalRuntime(loadLocalConfig(env()), { fetch: fa.fetch })).rejects.toThrow(CompanyNotAllowedError);
    await expect(stat(path)).rejects.toThrow();
  });

  it("refreshes an expired token and saves the rotated one", async () => {
    const fa = mockFreeAgent();
    const file = new TokenFile(path, await KeyRing.parse(KEYS));
    await file.write("sandbox", COMPANY_ID, { accessToken: "old", refreshToken: "fa-refresh-1", accessExpiresAt: 0 });
    await prepareLocalRuntime(loadLocalConfig(env()), { fetch: fa.fetch });
    expect(fa.refreshCount).toBe(1);
    expect((await file.read("sandbox", COMPANY_ID))?.refreshToken).toBe("fa-refresh-2");
  });

  it("tells you to log in when no token file exists", async () => {
    const fa = mockFreeAgent();
    await expect(prepareLocalRuntime(loadLocalConfig(env()), { fetch: fa.fetch })).rejects.toThrow(/login/);
  });
});

describe("local token source", () => {
  it("concurrent refresh: 20 parallel callers cause one FreeAgent refresh", async () => {
    const fa = mockFreeAgent();
    const source = new LocalTokenSource({
      oauth: oauth(fa),
      initial: { accessToken: "old", refreshToken: "fa-refresh-1", accessExpiresAt: 0 },
    });
    const tokens = await Promise.all(Array.from({ length: 20 }, () => source.getAccessToken()));
    expect(new Set(tokens)).toEqual(new Set(["fa-access-2"]));
    expect(fa.refreshCount).toBe(1);
  });

  it("does not refresh twice when a stale token is rejected after a refresh", async () => {
    const fa = mockFreeAgent();
    const source = new LocalTokenSource({
      oauth: oauth(fa),
      initial: { accessToken: "old", refreshToken: "fa-refresh-1", accessExpiresAt: Date.now() + 3600_000 },
    });
    const first = await source.refreshAfterRejection("old");
    const second = await source.refreshAfterRejection("old");
    expect(first).toBe(second);
    expect(fa.refreshCount).toBe(1);
  });
});
