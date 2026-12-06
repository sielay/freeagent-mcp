#!/usr/bin/env node
import { rm } from "node:fs/promises";
import { ConfigError, defaultTokenFilePath, loadDiscoveryConfig, loadLocalConfig } from "../config/env.js";
import { DecryptionError, KeyRing, KeyRingError } from "../crypto/keyring.js";
import { CompanyNotAllowedError } from "../freeagent/company.js";
import { runLogin } from "../local/login.js";
import { openInBrowser, waitForLoopbackCode } from "../local/loopback.js";
import { runStdio } from "../local/stdio.js";
import { createLogger } from "../logging/logger.js";
import { rotateGrantKeys } from "../ops.js";
import { runMigrations } from "../store/migrate.js";
import { PostgresTokenStore } from "../store/postgres.js";
import { TokenFile, TokenFileError } from "../store/token-file.js";
import { loadMigrations, openSql } from "./db.js";

const HELP = `Usage: freeagent-mcp [command]

Commands:
  stdio              Run the MCP server over stdio (default)
  login              Approve access in FreeAgent and save encrypted tokens
  login --discover   Print your FreeAgent company ID, store nothing
  migrate            Apply database migrations to DATABASE_URL
  rotate-keys        Re-encrypt stored FreeAgent tokens with the newest key
  revoke-all --yes   Emergency: revoke every session and delete every stored token
  cleanup            Delete expired tokens and old audit rows

rotate-keys, revoke-all, and cleanup use DATABASE_URL when it is set,
otherwise the local encrypted token file.
  help               Show this help

Configuration comes from environment variables. See the README.`;

function print(line: string): void {
  // stderr: stdout is reserved for the MCP protocol.
  process.stderr.write(`${line}\n`);
}

async function main(argv: string[]): Promise<number> {
  const [command = "stdio", ...rest] = argv;
  switch (command) {
    case "stdio": {
      const config = loadLocalConfig();
      await runStdio(config, createLogger({ level: config.logLevel }));
      return -1; // keep running
    }
    case "login": {
      const discover = rest.includes("--discover");
      const unknown = rest.filter((a) => a !== "--discover");
      if (unknown.length > 0) {
        print(`Unknown option: ${unknown.join(" ")}\n\n${HELP}`);
        return 2;
      }
      if (discover) {
        const config = loadDiscoveryConfig();
        await runLogin({
          oauth: { ...config.freeagent },
          environment: config.freeagent.environment,
          port: config.localPort,
          discover: true,
          waitForCode: (uri, state) => waitForLoopbackCode(uri, state),
          openUrl: openInBrowser,
          print,
        });
        return 0;
      }
      const config = loadLocalConfig();
      if (config.tokens.mode === "env") {
        print("FREEAGENT_REFRESH_TOKEN is set, so the token file is not used. Unset it to log in.");
        return 2;
      }
      const tokenFile = new TokenFile(config.tokens.path, await KeyRing.parse(config.encryptionKeys));
      await runLogin({
        oauth: { ...config.freeagent },
        environment: config.freeagent.environment,
        port: config.localPort,
        allowedCompanyId: config.freeagent.allowedCompanyId,
        discover: false,
        tokenFile,
        waitForCode: (uri, state) => waitForLoopbackCode(uri, state),
        openUrl: openInBrowser,
        print,
      });
      return 0;
    }
    case "migrate": {
      const { sql, close } = await openSql(process.env["DATABASE_URL"]);
      try {
        const applied = await runMigrations(sql, await loadMigrations());
        print(applied.length > 0 ? `Applied: ${applied.join(", ")}` : "Database is up to date.");
      } finally {
        await close();
      }
      return 0;
    }
    case "rotate-keys": {
      const keys = await KeyRing.parse(process.env["TOKEN_ENCRYPTION_KEYS"]);
      if (process.env["DATABASE_URL"]) {
        const { sql, close } = await openSql(process.env["DATABASE_URL"]);
        try {
          const report = await rotateGrantKeys(new PostgresTokenStore(sql), keys);
          print(`Re-encrypted ${report.rotated} grants with ${keys.currentVersion}; ${report.alreadyCurrent} already current; ${report.conflicts} changed during the run.`);
          if (report.conflicts > 0) {
            print("Run rotate-keys again to finish the changed grants.");
            return 1;
          }
          print(`When every grant is current, remove the old keys from TOKEN_ENCRYPTION_KEYS.`);
        } finally {
          await close();
        }
        return 0;
      }
      const config = loadLocalConfig();
      if (config.tokens.mode !== "file") {
        print("Nothing to rotate: tokens come from environment variables.");
        return 0;
      }
      const file = new TokenFile(config.tokens.path, keys);
      const tokens = await file.read(config.freeagent.environment, config.freeagent.allowedCompanyId);
      if (!tokens) {
        print(`No token file at ${config.tokens.path}.`);
        return 0;
      }
      await file.write(config.freeagent.environment, config.freeagent.allowedCompanyId, tokens);
      print(`Re-encrypted ${config.tokens.path} with ${keys.currentVersion}.`);
      return 0;
    }
    case "revoke-all": {
      if (!rest.includes("--yes")) {
        print("revoke-all deletes every session and every stored FreeAgent token. Every user must reconnect.\nRun again with --yes to confirm.");
        return 2;
      }
      if (process.env["DATABASE_URL"]) {
        const { sql, close } = await openSql(process.env["DATABASE_URL"]);
        try {
          const count = await new PostgresTokenStore(sql).revokeAll();
          await new PostgresTokenStore(sql).audit({ event: "revoke_all", ok: true });
          print(`Revoked ${count} sessions and deleted their FreeAgent tokens.`);
        } finally {
          await close();
        }
      } else {
        const path = process.env["FREEAGENT_TOKEN_FILE"] ?? defaultTokenFilePath(process.env);
        await rm(path, { force: true });
        print(`Deleted ${path}.`);
      }
      print("Next: remove the app's access in FreeAgent settings (FreeAgent has no revoke API), then rotate TOKEN_ENCRYPTION_KEYS and, if leaked, the FreeAgent client secret.");
      return 0;
    }
    case "cleanup": {
      const { sql, close } = await openSql(process.env["DATABASE_URL"]);
      try {
        const days = Number(process.env["AUDIT_RETENTION_DAYS"] ?? "90");
        if (!Number.isInteger(days) || days < 1 || days > 3650) throw new ConfigError(["AUDIT_RETENTION_DAYS must be a whole number from 1 to 3650"]);
        const counts = await new PostgresTokenStore(sql).cleanup(days);
        print(Object.entries(counts).map(([table, n]) => `${table}: ${n}`).join("\n"));
      } finally {
        await close();
      }
      return 0;
    }
    case "help":
    case "--help":
    case "-h":
      print(HELP);
      return 0;
    default:
      print(`Unknown command: ${command}\n\n${HELP}`);
      return 2;
  }
}

main(process.argv.slice(2)).then(
  (code) => {
    if (code >= 0) process.exitCode = code;
  },
  (error: unknown) => {
    const known =
      error instanceof ConfigError ||
      error instanceof KeyRingError ||
      error instanceof DecryptionError ||
      error instanceof TokenFileError ||
      error instanceof CompanyNotAllowedError;
    print(known ? error.message : `Failed: ${error instanceof Error ? error.name : "unknown error"}${error instanceof Error ? `: ${error.message}` : ""}`);
    process.exitCode = 1;
  },
);
