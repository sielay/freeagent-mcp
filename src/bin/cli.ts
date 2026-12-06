#!/usr/bin/env node
import { ConfigError, loadDiscoveryConfig, loadLocalConfig } from "../config/env.js";
import { KeyRing, KeyRingError } from "../crypto/keyring.js";
import { CompanyNotAllowedError } from "../freeagent/company.js";
import { runLogin } from "../local/login.js";
import { openInBrowser, waitForLoopbackCode } from "../local/loopback.js";
import { runStdio } from "../local/stdio.js";
import { createLogger } from "../logging/logger.js";
import { runMigrations } from "../store/migrate.js";
import { TokenFile, TokenFileError } from "../store/token-file.js";
import { loadMigrations, openSql } from "./db.js";

const HELP = `Usage: freeagent-mcp [command]

Commands:
  stdio              Run the MCP server over stdio (default)
  login              Approve access in FreeAgent and save encrypted tokens
  login --discover   Print your FreeAgent company ID, store nothing
  migrate            Apply database migrations to DATABASE_URL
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
      error instanceof TokenFileError ||
      error instanceof CompanyNotAllowedError;
    print(known ? error.message : `Failed: ${error instanceof Error ? error.name : "unknown error"}${error instanceof Error ? `: ${error.message}` : ""}`);
    process.exitCode = 1;
  },
);
