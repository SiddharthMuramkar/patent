import assert from "node:assert/strict";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { createHmac, randomBytes } from "node:crypto";
import net from "node:net";
import path from "node:path";
import test from "node:test";
import { Client } from "pg";

const adminUrl = process.env.PATENT_TEST_ADMIN_DATABASE_URL;
const repoRoot = path.resolve(import.meta.dirname, "../..");
const webDir = path.join(repoRoot, "web");
const workerDir = path.join(repoRoot, "worker");

function getFreePort(): Promise<number> {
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

function makeE2eCookie(
  secret: string,
  user: { id: string; email: string; firstName?: string; lastName?: string },
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(
    JSON.stringify({
      aud: "patent-e2e-session",
      sub: user.id,
      email: user.email,
      emailVerified: true,
      firstName: user.firstName ?? "Test",
      lastName: user.lastName ?? "User",
      iat: nowSec,
      exp: nowSec + 3600,
    }),
  ).toString("base64url");
  const sig = createHmac("sha256", secret).update(`${h}.${p}`).digest("base64url");
  return `ps_e2e_session=${h}.${p}.${sig}`;
}

async function waitForOk(url: string, timeoutMs = 45_000): Promise<void> {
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

test("Live HTTP routes: health, 308 /privacy, auth 401, CSRF 403, cross-tenant RLS, Word Add-in CSP, ICS, and Worker RPC PDF/A", async (t) => {
  if (!adminUrl) {
    throw new Error("PATENT_TEST_ADMIN_DATABASE_URL is required for live HTTP route tests.");
  }

  const dbName = `http_routes_${randomBytes(4).toString("hex")}`;
  const parsedAdmin = new URL(adminUrl);
  const dbUrlFor = (user: string, pass?: string) => {
    const u = new URL(adminUrl);
    u.pathname = `/${dbName}`;
    u.username = user;
    if (pass) u.password = pass;
    return u.toString();
  };

  const adminClient = new Client({ connectionString: adminUrl });
  await adminClient.connect();
  await adminClient.query(`CREATE DATABASE ${dbName}`);
  await adminClient.end();

  let workerProc: ChildProcess | null = null;
  let nextProc: ChildProcess | null = null;

  t.after(async () => {
    for (const proc of [nextProc, workerProc]) {
      if (proc && !proc.killed) {
        proc.kill("SIGTERM");
        await new Promise((r) => setTimeout(r, 400));
        if (!proc.killed) proc.kill("SIGKILL");
      }
    }
    const dropClient = new Client({ connectionString: adminUrl });
    await dropClient.connect();
    await dropClient.query(
      `SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()`,
      [dbName],
    );
    await dropClient.query(`DROP DATABASE IF EXISTS ${dbName}`);
    await dropClient.end();
  });

  // Migrate disposable database and assign local passwords for least-privilege roles.
  execFileSync(process.execPath, [path.join(repoRoot, "db/migrate.mjs"), "--bootstrap"], {
    cwd: repoRoot,
    env: { ...process.env, PATENT_MIGRATE_DATABASE_URL: dbUrlFor(parsedAdmin.username || "postgres") },
    stdio: "pipe",
  });
  const roleClient = new Client({ connectionString: dbUrlFor(parsedAdmin.username || "postgres") });
  await roleClient.connect();
  await roleClient.query(
    "ALTER ROLE patent_web WITH LOGIN PASSWORD 'patent_web_local'; ALTER ROLE patent_worker WITH LOGIN PASSWORD 'patent_worker_local'; ALTER ROLE search_worker WITH LOGIN PASSWORD 'search_worker_local';",
  );
  await roleClient.end();

  const nextPort = await getFreePort();
  const rpcPort = await getFreePort();
  const e2eSecret = "http_routes_e2e_secret_at_least_32_characters_long";
  const rpcSecret = "http_routes_rpc_secret_at_least_32_characters_long";
  const base = `http://127.0.0.1:${nextPort}`;

  workerProc = spawn(
    "uv",
    ["run", "--locked", "--directory", workerDir, "python", "-m", "patent_worker", "--mode", "all", "--poll-interval-ms", "200", "--rpc-port", String(rpcPort)],
    {
      cwd: repoRoot,
      env: {
        ...process.env,
        PATENT_ALLOW_LOCAL_DB: "1",
        PATENT_LLM_PROVIDER: "synthetic",
        PATENT_WORKER_DATABASE_URL: dbUrlFor("patent_worker", "patent_worker_local"),
        PATENT_WORKER_RPC_SECRET: rpcSecret,
      },
      stdio: "ignore",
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
        PATENT_E2E_TEST_AUTH_SECRET: e2eSecret,
        PATENT_WEB_DATABASE_URL: dbUrlFor("patent_web", "patent_web_local"),
        PATENT_DATABASE_URL: dbUrlFor("patent_web", "patent_web_local"),
        PATENT_SEARCH_DATABASE_URL: dbUrlFor("search_worker", "search_worker_local"),
        PATENT_WORKER_RPC_URL: `http://127.0.0.1:${rpcPort}`,
        PATENT_WORKER_RPC_SECRET: rpcSecret,
        PATENT_ORIGIN: base,
        PATENT_APP_ORIGIN: base,
        WORKOS_CLIENT_ID: "client_http_test",
        WORKOS_API_KEY: "sk_http_test",
        WORKOS_COOKIE_PASSWORD: "http_routes_cookie_password_at_least_32_chars",
      },
      stdio: "ignore",
    },
  );

  await Promise.all([
    waitForOk(`${base}/api/health`),
    waitForOk(`http://127.0.0.1:${rpcPort}/health`),
  ]);

  // 1. Health & Runtime status
  const health = await fetch(`${base}/api/health`);
  assert.equal(health.status, 200);
  const rt = await fetch(`${base}/api/runtime/status`);
  assert.equal(rt.status, 200);
  const rtJson = (await rt.json()) as { syntheticDemo: boolean; engineMode: string };
  assert.equal(rtJson.syntheticDemo, true);
  assert.equal(rtJson.engineMode, "synthetic_demo");

  // 2. /privacy 308 permanent redirect
  const redir = await fetch(`${base}/privacy`, { redirect: "manual" });
  assert.equal(redir.status, 308);
  assert.ok(String(redir.headers.get("location")).endsWith("/legal/privacy"));

  // 3. Unauthenticated 401
  assert.equal((await fetch(`${base}/api/tenancy/matters`)).status, 401);
  assert.equal((await fetch(`${base}/api/docket`)).status, 401);
  assert.equal((await fetch(`${base}/api/enterprise/governance`)).status, 401);

  const cookieA = makeE2eCookie(e2eSecret, { id: "user_http_a", email: "usera@patentxts.online" });
  const cookieB = makeE2eCookie(e2eSecret, { id: "user_http_b", email: "userb@patentxts.online" });

  // 4. Cross-origin CSRF 403
  const csrf = await fetch(`${base}/api/tenancy/matters`, {
    method: "POST",
    headers: { cookie: cookieA, origin: "https://evil.example", "content-type": "application/json" },
    body: JSON.stringify({ title: "CSRF Blocked" }),
  });
  assert.equal(csrf.status, 403);

  // 5. User A creates a matter; User B is strictly isolated (404 across every matter endpoint)
  const headersA = { cookie: cookieA, origin: base, "content-type": "application/json" };
  const matRes = await fetch(`${base}/api/tenancy/matters`, {
    method: "POST",
    headers: headersA,
    body: JSON.stringify({ title: "HTTP Route Isolation Matter" }),
  });
  assert.equal(matRes.status, 201);
  const { matterId } = (await matRes.json()) as { matterId: string };

  for (const suffix of ["", "/draft", "/packages", "/docket", "/governance", "/word-addin", "/ids/submissions"]) {
    const denied = await fetch(`${base}/api/tenancy/matters/${matterId}${suffix}`, {
      headers: { cookie: cookieB },
    });
    assert.equal(denied.status, 404, `Cross-tenant GET ${suffix} must be 404`);
  }

  // 6. Real .ics download
  const icsRes = await fetch(`${base}/api/docket/ics`, { headers: { cookie: cookieA } });
  assert.equal(icsRes.status, 200);
  assert.match(String(icsRes.headers.get("content-type")), /text\/calendar/);
  const icsText = await icsRes.text();
  assert.ok(icsText.includes("BEGIN:VCALENDAR"));

  // 7. Hosted Word Add-in CSP + memory-only bearer token mint
  const tpRes = await fetch(`${base}/word-addin/taskpane.html`);
  assert.equal(tpRes.status, 200);
  assert.match(String(tpRes.headers.get("content-security-policy")), /appsforoffice\.microsoft\.com/);
  const tokRes = await fetch(`${base}/api/word-addin/token`, {
    method: "POST",
    headers: headersA,
    body: JSON.stringify({ matterId }),
  });
  assert.equal(tokRes.status, 201);

  // 8. Real Track A drawing via live Python Worker HTTP RPC -> real %PDF- download
  const drawRes = await fetch(`${base}/api/tenancy/matters/${matterId}/drawings`, {
    method: "POST",
    headers: headersA,
    body: JSON.stringify({
      template: "layered_stack",
      profile: "US",
      title: "HTTP Test Sorter",
      catchword: "Test Sorter",
      applicant: "Test Applicant",
      nodes: [
        { id: "n1", label: "Feed Ramp", binding: { kgNodeIds: ["KG.N0001"], claimElementIds: ["C1.E1"], paragraphAnchors: ["P.0001"], figureIds: ["FIG.1"] } },
        { id: "n2", label: "Optical Sensor", binding: { kgNodeIds: ["KG.N0002"], claimElementIds: ["C1.E2"], paragraphAnchors: ["P.0002"], figureIds: ["FIG.1"] } },
      ],
      edges: [{ from: "n1", to: "n2" }],
    }),
  });
  assert.equal(drawRes.status, 201);
  const drawJson = (await drawRes.json()) as { revisionId: string };
  const pdfRes = await fetch(`${base}/api/tenancy/matters/${matterId}/drawings/${drawJson.revisionId}/pdf`, {
    headers: { cookie: cookieA },
  });
  assert.equal(pdfRes.status, 200);
  const pdfBuf = Buffer.from(await pdfRes.arrayBuffer());
  assert.equal(pdfBuf.subarray(0, 5).toString("ascii"), "%PDF-");
  assert.ok(pdfBuf.byteLength > 1000);
});
