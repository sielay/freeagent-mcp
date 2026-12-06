import { describe, expect, it } from "vitest";
import { ConfigError, loadLocalConfig } from "../src/config/env.js";

const KEYS = `v1:${Buffer.alloc(32, 7).toString("base64")}`;
const valid = {
  FREEAGENT_CLIENT_ID: "client-id",
  FREEAGENT_CLIENT_SECRET: "super-secret-value",
  ALLOWED_FREEAGENT_COMPANY_ID: "424242",
  TOKEN_ENCRYPTION_KEYS: KEYS,
  HOME: "/tmp/home",
};

function errorFor(env: Record<string, string | undefined>): ConfigError {
  try {
    loadLocalConfig(env);
  } catch (error) {
    if (error instanceof ConfigError) return error;
    throw error;
  }
  throw new Error("expected ConfigError");
}

describe("fail-closed configuration", () => {
  it("defaults to the sandbox", () => {
    expect(loadLocalConfig(valid).freeagent.environment).toBe("sandbox");
  });

  it("uses production only when set explicitly", () => {
    expect(loadLocalConfig({ ...valid, FREEAGENT_ENV: "production" }).freeagent.environment).toBe("production");
  });

  it("write tools are off by default", () => {
    const config = loadLocalConfig(valid);
    expect(config.enableWriteTools).toBe(false);
    expect(config.enableClientFacingWrites).toBe(false);
  });

  it("client-facing writes stay off unless write tools are on", () => {
    expect(loadLocalConfig({ ...valid, ENABLE_CLIENT_FACING_WRITES: "true" }).enableClientFacingWrites).toBe(false);
  });

  it.each([
    ["FREEAGENT_CLIENT_ID", { FREEAGENT_CLIENT_ID: undefined }],
    ["FREEAGENT_CLIENT_SECRET", { FREEAGENT_CLIENT_SECRET: undefined }],
    ["ALLOWED_FREEAGENT_COMPANY_ID", { ALLOWED_FREEAGENT_COMPANY_ID: undefined }],
    ["ALLOWED_FREEAGENT_COMPANY_ID", { ALLOWED_FREEAGENT_COMPANY_ID: "https://api.freeagent.com/v2/company" }],
    ["FREEAGENT_ENV", { FREEAGENT_ENV: "prod" }],
    ["ENABLE_WRITE_TOOLS", { ENABLE_WRITE_TOOLS: "yes" }],
    ["TOKEN_ENCRYPTION_KEYS", { TOKEN_ENCRYPTION_KEYS: undefined }],
    ["FREEAGENT_REFRESH_TOKEN", { FREEAGENT_ACCESS_TOKEN: "abc" }],
    ["FREEAGENT_TIMEOUT_MS", { FREEAGENT_TIMEOUT_MS: "5" }],
  ])("refuses to start when %s is invalid", (name, patch) => {
    const error = errorFor({ ...valid, ...patch });
    expect(error.message).toContain(name);
  });

  it("never echoes values in the error", () => {
    const error = errorFor({ ...valid, FREEAGENT_ENV: "super-secret-env", ALLOWED_FREEAGENT_COMPANY_ID: "secret-company" });
    expect(error.message).not.toContain("super-secret-env");
    expect(error.message).not.toContain("secret-company");
    expect(error.message).not.toContain("super-secret-value");
  });

  it("selects env-token mode when a refresh token is supplied", () => {
    const config = loadLocalConfig({ ...valid, TOKEN_ENCRYPTION_KEYS: undefined, FREEAGENT_REFRESH_TOKEN: "r" });
    expect(config.tokens.mode).toBe("env");
  });
});
