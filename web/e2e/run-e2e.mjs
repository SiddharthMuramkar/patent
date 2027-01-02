#!/usr/bin/env node
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
import { Client } from "pg";

const adminUrl = process.env.PATENT_TEST_ADMIN_DATABASE_URL || "postgresql://postgres@127.0.0.1:55437/postgres";
const webDir = path.resolve(import.meta.dirname, "..");
const repoRoot = path.resolve(webDir, "..");
const workerDir = path.join(repoRoot, "worker");

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (addr && typeof addr === "object") {
        const port = addr.port;
        srv.close(() => resolve(port));
      } else {
        srv.close(() => reject(new Error("no_free_port")));
      }
    });
  });
}

async function waitForOk(url, timeoutMs = 45_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(url);
      if (res.ok) return;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 300));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

const dbName = `e2e_suite_${randomBytes(4).toString("hex")}`;
const parsedAdmin = new URL(adminUrl);
if (!["127.0.0.1", "localhost", "[::1]"].includes(parsedAdmin.hostname)) {
  throw new Error("E2E requires a disposable local PostgreSQL cluster.");
}
const dbUrlFor = (user, pass) => {
  const u = new URL(adminUrl);
  u.pathname = `/${dbName}`;
  u.username = user;
  if (pass) u.password = pass;
  return u.toString();
};

const admin = new Client({ connectionString: adminUrl });
await admin.connect();
await admin.query(`CREATE DATABASE ${dbName}`);
await admin.end();

let workerProc = null;
let nextProc = null;
const custodyDir = fs.mkdtempSync(path.join(os.tmpdir(), "patent-e2e-custody-"));
const kmsMasterHex = randomBytes(32).toString("hex");
let exitCode = 1;

try {
  execFileSync(process.execPath, [path.join(repoRoot, "db/migrate.mjs"), "--bootstrap"], {
    cwd: repoRoot,
    env: { ...process.env, PATENT_MIGRATE_DATABASE_URL: dbUrlFor(parsedAdmin.username || "postgres") },
    stdio: "inherit",
  });
  const roleClient = new Client({ connectionString: dbUrlFor(parsedAdmin.username || "postgres") });
  await roleClient.connect();
  await roleClient.query(
    "ALTER ROLE patent_web WITH LOGIN PASSWORD 'patent_web_local'; ALTER ROLE patent_worker WITH LOGIN PASSWORD 'patent_worker_local'; ALTER ROLE search_worker WITH LOGIN PASSWORD 'search_worker_local';",
  );
  await roleClient.end();

  const nextPort = await getFreePort();
  const rpcPort = await getFreePort();
  const e2eSecret = "playwright_e2e_secret_at_least_32_characters_long";
  const rpcSecret = "playwright_rpc_secret_at_least_32_characters_long";
  const baseUrl = `http://127.0.0.1:${nextPort}`;

  workerProc = spawn(
    "uv",
    ["run", "--locked", "--directory", workerDir, "python", "-m", "patent_worker", "--mode", "all", "--poll-interval-ms", "200", "--rpc-port", String(rpcPort)],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        PATENT_ALLOW_LOCAL_DB: "1",
        PATENT_LLM_PROVIDER: "synthetic",
        PATENT_LOCAL_KEY_CUSTODY_DIR: custodyDir,
        PATENT_LOCAL_KMS_MASTER_KEY_HEX: kmsMasterHex,
        PATENT_WORKER_DATABASE_URL: dbUrlFor("patent_worker", "patent_worker_local"),
        PATENT_WORKER_RPC_SECRET: rpcSecret,
        PATENT_SEARCH_DATABASE_URL: dbUrlFor("search_worker", "search_worker_local"),
      },
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    },
  );

  nextProc = spawn(
    path.join(webDir, "node_modules/.bin/next"),
    ["dev", "--hostname", "127.0.0.1", "--port", String(nextPort)],
    {
      cwd: webDir,
      env: {
        ...process.env,
        NODE_ENV: "development",
        PATENT_ALLOW_LOCAL_DB: "1",
        PATENT_ACCESS_MODE: "open",
        PATENT_LLM_PROVIDER: "synthetic",
        PATENT_LOCAL_KEY_CUSTODY_DIR: custodyDir,
        PATENT_LOCAL_KMS_MASTER_KEY_HEX: kmsMasterHex,
        PATENT_E2E_TEST_AUTH_SECRET: e2eSecret,
        PATENT_WEB_DATABASE_URL: dbUrlFor("patent_web", "patent_web_local"),
        PATENT_DATABASE_URL: dbUrlFor("patent_web", "patent_web_local"),
        PATENT_SEARCH_DATABASE_URL: dbUrlFor("search_worker", "search_worker_local"),
        PATENT_WORKER_RPC_URL: `http://127.0.0.1:${rpcPort}`,
        PATENT_WORKER_RPC_SECRET: rpcSecret,
        PATENT_ORIGIN: baseUrl,
        PATENT_APP_ORIGIN: baseUrl,
        WORKOS_CLIENT_ID: "client_e2e_pw",
        WORKOS_API_KEY: "sk_e2e_pw",
        WORKOS_COOKIE_PASSWORD: "playwright_cookie_password_at_least_32_chars",
      },
      detached: true,
      stdio: ["ignore", "inherit", "inherit"],
    },
  );

  await Promise.all([
    waitForOk(`${baseUrl}/api/health`),
    waitForOk(`http://127.0.0.1:${rpcPort}/health`),
  ]);

  execFileSync(
    path.join(webDir, "node_modules/.bin/playwright"),
    ["test", "--config", path.join(webDir, "playwright.config.ts"), ...process.argv.slice(2)],
    {
      cwd: webDir,
      env: {
        ...process.env,
        PATENT_E2E_BASE_URL: baseUrl,
        PATENT_E2E_TEST_AUTH_SECRET: e2eSecret,
      },
      stdio: "inherit",
    },
  );
  exitCode = 0;
} finally {
  for (const proc of [nextProc, workerProc]) {
    if (!proc?.pid) continue;
    try { process.kill(-proc.pid, "SIGTERM"); } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
    await new Promise((r) => setTimeout(r, 400));
    try { process.kill(-proc.pid, "SIGKILL"); } catch (error) {
      if (error.code !== "ESRCH") throw error;
    }
  }
  fs.rmSync(custodyDir, { recursive: true, force: true });
  const dropClient = new Client({ connectionString: adminUrl });
  await dropClient.connect();
  await dropClient.query(
    `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
    [dbName],
  );
  await dropClient.query(`DROP DATABASE IF EXISTS ${dbName}`);
  await dropClient.end();
}
process.exit(exitCode);
