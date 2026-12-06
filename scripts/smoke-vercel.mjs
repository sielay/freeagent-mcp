#!/usr/bin/env node
// Smoke test for examples/vercel.
//
// 1. Packs this package as npm would publish it.
// 2. Installs the tarball into a temporary copy of the Vercel example.
// 3. Loads the example's function entry point and drives it with Web
//    Requests: metadata, health, method rules, the 401 challenge, and
//    fail-closed start-up.
// 4. With --vercel-build, also runs `vercel build` on the copy to check
//    Vercel accepts the function and its routes. This runs locally only
//    and creates nothing on any Vercel account.
//
// No network access to FreeAgent or a database is needed.

import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

const root = resolve(import.meta.dirname, "..");
const work = mkdtempSync(join(tmpdir(), "famcp-smoke-"));
const app = join(work, "app");
const vercelBuild = process.argv.includes("--vercel-build");
let failures = 0;

function check(name, ok) {
  process.stdout.write(`${ok ? "ok  " : "FAIL"} ${name}\n`);
  if (!ok) failures += 1;
}

function run(cmd, args, cwd) {
  return execFileSync(cmd, args, { cwd, stdio: ["ignore", "pipe", "inherit"], encoding: "utf8" });
}

try {
  const tarball = run("npm", ["pack", "--silent", "--pack-destination", work], root).trim().split("\n").pop();
  cpSync(join(root, "examples", "vercel"), app, { recursive: true });
  const pkg = JSON.parse(readFileSync(join(app, "package.json"), "utf8"));
  pkg.dependencies["@sielay/freeagent-mcp"] = `file:${join(work, tarball)}`;
  writeFileSync(join(app, "package.json"), JSON.stringify(pkg, null, 2));
  run("npm", ["install", "--no-audit", "--no-fund", "--loglevel=error"], app);

  const installed = join(app, "node_modules", "@sielay", "freeagent-mcp");
  check("package ships migrations", existsSync(join(installed, "migrations", "001_init.sql")));
  check("package ships no tests or sources", !existsSync(join(installed, "test")) && !existsSync(join(installed, "src")));

  const env = {
    PUBLIC_BASE_URL: "https://books.example.test",
    FREEAGENT_CLIENT_ID: "smoke",
    FREEAGENT_CLIENT_SECRET: "smoke",
    ALLOWED_FREEAGENT_COMPANY_ID: "1",
    TOKEN_ENCRYPTION_KEYS: `v1:${Buffer.alloc(32, 1).toString("base64")}`,
    DATABASE_URL: "postgres://u:p@db.example.test/smoke?sslmode=require",
    CRON_SECRET: "s".repeat(40),
  };

  // Fail closed: loading the function without configuration must throw.
  const entry = pathToFileURL(join(app, "api", "index.ts")).href;
  let threw = false;
  try {
    await import(`${entry}?empty`);
  } catch (error) {
    threw = error?.name === "ConfigError";
  }
  check("refuses to start without configuration", threw);

  Object.assign(process.env, env);
  const fn = await import(`${entry}?configured`);
  check("exports GET, POST, and DELETE handlers", ["GET", "POST", "DELETE"].every((m) => typeof fn[m] === "function"));
  const base = env.PUBLIC_BASE_URL;
  const call = (method, path, init = {}) => fn[method](new Request(`${base}${path}`, { method, ...init }));

  const prm = await call("GET", "/.well-known/oauth-protected-resource");
  check("protected resource metadata", prm.status === 200 && (await prm.json()).resource === `${base}/mcp`);
  const asm = await call("GET", "/.well-known/oauth-authorization-server");
  const meta = await asm.json();
  check("authorization server metadata: S256 only", JSON.stringify(meta.code_challenge_methods_supported) === '["S256"]');
  check("security headers", asm.headers.get("strict-transport-security") !== null && asm.headers.get("x-content-type-options") === "nosniff");
  check("health", (await call("GET", "/healthz")).status === 200);
  check("GET /mcp is 405", (await call("GET", "/mcp")).status === 405);
  check("DELETE /mcp is 405", (await call("DELETE", "/mcp")).status === 405);
  const challenge = await call("POST", "/mcp", { headers: { "Content-Type": "application/json" }, body: "{}" });
  check(
    "POST /mcp without a token is 401 with resource_metadata",
    challenge.status === 401 && (challenge.headers.get("www-authenticate") ?? "").includes(`resource_metadata="${base}/.well-known/oauth-protected-resource"`),
  );
  check("cron without the secret is 401", (await call("GET", "/api/cron/cleanup")).status === 401);

  const vercelJson = JSON.parse(readFileSync(join(app, "vercel.json"), "utf8"));
  check("region pinned to lhr1", JSON.stringify(vercelJson.regions) === '["lhr1"]');
  const routed = new Set(vercelJson.rewrites.map((r) => r.source));
  check(
    "every public route is rewritten to the function",
    ["/mcp", "/.well-known/oauth-protected-resource", "/.well-known/oauth-authorization-server", "/register", "/authorize", "/authorize/consent", "/oauth/callback", "/token", "/revoke", "/api/cron/cleanup"].every((p) => routed.has(p)),
  );

  if (vercelBuild) {
    // A local project file lets `vercel build` run without linking to an account.
    mkdirSync(join(app, ".vercel"), { recursive: true });
    writeFileSync(join(app, ".vercel", "project.json"), JSON.stringify({ projectId: "smoke", orgId: "smoke", settings: { framework: null, nodeVersion: "22.x" } }));
    run("vercel", ["build", "--yes"], app);
    const config = JSON.parse(readFileSync(join(app, ".vercel", "output", "config.json"), "utf8"));
    const functionsDir = join(app, ".vercel", "output", "functions");
    const funcs = readdirSync(functionsDir, { recursive: true }).filter((p) => String(p).endsWith(".func"));
    process.stdout.write(`     functions: ${funcs.join(", ")}\n`);
    const apiFunc = funcs.find((p) => String(p).startsWith("api"));
    const fnConfig = apiFunc ? JSON.parse(readFileSync(join(functionsDir, String(apiFunc), ".vc-config.json"), "utf8")) : {};
    check("vercel build produced the api function on Node.js 22", String(fnConfig.runtime) === "nodejs22.x");
    check("vercel build kept the rewrites", JSON.stringify(config.routes).includes("/oauth/callback"));
    check("vercel build kept the cron", JSON.stringify(config.crons ?? []).includes("/api/cron/cleanup"));
  }
} finally {
  rmSync(work, { recursive: true, force: true });
}

if (failures > 0) {
  process.stdout.write(`${failures} smoke check(s) failed\n`);
  process.exit(1);
}
process.stdout.write("smoke test passed\n");
