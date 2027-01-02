import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import type { UserIdentity } from "../src/access";
import {
  checkCsrfOrigin,
  guardMutatingApi,
  signE2eTestSession,
  signWordAddinBearer,
  verifyE2eTestSession,
  verifyWordAddinBearer,
} from "../src/api-guard";
import { makeMatterWorkflowOperations } from "../src/matter-workflows";
import { validateSiemEndpointUrl } from "../src/siem";
import { makeTenancyOperations } from "../src/tenancy";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};

test("Wave 2 SSRF validation rejects loopback, metadata, RFC1918, IPv6 private, credentials, and HTTP", () => {
  const blocked = [
    "http://siem.example.com/events",
    "https://127.0.0.1/events",
    "https://localhost/events",
    "https://169.254.169.254/latest/meta-data/",
    "https://10.0.0.1/hook",
    "https://172.16.5.10/hook",
    "https://192.168.1.1/hook",
    "https://[::1]/hook",
    "https://[fe80::1]/hook",
    "https://[fd12:3456::1]/hook",
    "https://user:pass@siem.example.com/events",
    "https://metadata.internal/hook",
    "https://printer.local/hook",
  ];
  for (const url of blocked) {
    assert.equal(validateSiemEndpointUrl(url).ok, false, `Expected SSRF block for ${url}`);
  }
  assert.equal(validateSiemEndpointUrl("https://siem.example.com/v1/events").ok, true);
});

test("Wave 2 CSRF Origin, E2E test session, and Word Add-in bearer token guards", async () => {
  const prevEnv = {
    PATENT_ALLOW_LOCAL_DB: process.env.PATENT_ALLOW_LOCAL_DB,
    PATENT_E2E_TEST_AUTH_SECRET: process.env.PATENT_E2E_TEST_AUTH_SECRET,
    PATENT_WORD_ADDIN_TOKEN_SECRET: process.env.PATENT_WORD_ADDIN_TOKEN_SECRET,
    PATENT_ACCESS_MODE: process.env.PATENT_ACCESS_MODE,
    PATENT_ORIGIN: process.env.PATENT_ORIGIN,
  };
  const secret = "test-secret-0123456789abcdefghijklmnopqrstuvwxyz";
  process.env.PATENT_ALLOW_LOCAL_DB = "1";
  process.env.PATENT_E2E_TEST_AUTH_SECRET = secret;
  process.env.PATENT_WORD_ADDIN_TOKEN_SECRET = secret;
  process.env.PATENT_ACCESS_MODE = "open";
  process.env.PATENT_ORIGIN = "http://127.0.0.1:3000";

  try {
    // Missing or wrong Origin -> 403 CSRF_ORIGIN_MISMATCH
    const noOrigin = new Request("http://127.0.0.1:3000/api/tenancy/matters", { method: "POST" });
    const noOriginDenied = checkCsrfOrigin(noOrigin, "http://127.0.0.1:3000");
    assert.ok(noOriginDenied);
    assert.equal(noOriginDenied.status, 403);
    assert.equal((await noOriginDenied.json()).code, "CSRF_ORIGIN_MISMATCH");

    const evilOrigin = new Request("http://127.0.0.1:3000/api/tenancy/matters", {
      method: "POST",
      headers: { origin: "https://attacker.example" },
    });
    const evilDenied = checkCsrfOrigin(evilOrigin, "http://127.0.0.1:3000");
    assert.ok(evilDenied);
    assert.equal(evilDenied.status, 403);

    // Matching Origin passes guardMutatingApi
    const goodReq = new Request("http://127.0.0.1:3000/api/tenancy/matters", {
      method: "POST",
      headers: { origin: "http://127.0.0.1:3000", "content-type": "application/json" },
      body: JSON.stringify({ title: "Allowed" }),
    });
    const guarded = await guardMutatingApi<{ title: string }>(goodReq, {
      allowedOrigin: "http://127.0.0.1:3000",
    });
    assert.equal(guarded.ok, true);
    if (guarded.ok) assert.equal(guarded.value.title, "Allowed");

    // E2E signed session round-trips in local dev and rejects tampering
    const signed = signE2eTestSession({ id: "u_e2e_1", email: "e2e@example.com", emailVerified: true }, secret);
    const verified = verifyE2eTestSession(signed, secret);
    assert.equal(verified?.id, "u_e2e_1");
    assert.equal(verifyE2eTestSession(`${signed}tamper`, secret), null);

    // Word Add-in short-lived bearer token round-trips and enforces audience + TTL
    const bearer = signWordAddinBearer({ sub: "u_word_1", email: "word@example.com", emailVerified: true }, secret);
    const vBearer = verifyWordAddinBearer(`Bearer ${bearer}`, secret);
    assert.equal(vBearer?.id, "u_word_1");
    assert.equal(verifyWordAddinBearer(`Bearer ${signed}`, secret), null); // E2E token cannot be used as Word Add-in bearer
  } finally {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test("Wave 2 matter workflow, draft desk, packages, governance, and cross-tenant isolation against Postgres", async (t) => {
  const url = adminUrl();
  const name = `patent_w2_${randomUUID().replaceAll("-", "")}`;
  const admin = new Pool({ connectionString: url.toString(), ssl: false });
  await admin.query(await readFile(new URL("../../db/bootstrap-roles.sql", import.meta.url), "utf8"));
  await admin.query(`CREATE DATABASE "${name}" OWNER patent_schema`);
  const dsn = (role: string) => {
    const roleUrl = new URL(url);
    roleUrl.pathname = `/${name}`;
    roleUrl.username = role;
    roleUrl.password = "";
    return roleUrl.toString();
  };
  const schema = new Pool({ connectionString: dsn("patent_schema"), ssl: false });
  const web = new Pool({ connectionString: dsn("patent_web"), ssl: false });
  const adminDb = new Pool({ connectionString: dsn("postgres"), ssl: false });
  t.after(async () => {
    await Promise.allSettled([web.end(), schema.end(), adminDb.end()]);
    try {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  const migrations = (await readdir(new URL("../../db/migrations/", import.meta.url)))
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of migrations) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }

  const userA: UserIdentity = { id: "w2_owner_a", email: "a@example.com", emailVerified: true };
  const userB: UserIdentity = { id: "w2_owner_b", email: "b@example.com", emailVerified: true };
  let active: UserIdentity | null = userA;
  const readIdentity = async () => active;

  const tenancy = makeTenancyOperations(web, readIdentity);
  const workflows = makeMatterWorkflowOperations(web, readIdentity);

  const createRes = await tenancy.createMatter({ title: "Wave 2 Orchestrated Matter" });
  assert.equal(createRes.status, 201);
  const { matterId } = (await createRes.json()) as { matterId: string };

  // Compliance has to be present before dispatch. Seed the clearance for this service-level test.
  assert.equal((await workflows.dispatchWorkflow(matterId, { phase: "disclosure_extract" })).status, 409);
  await adminDb.query(
    `INSERT INTO patent.compliance_gates
       (matter_id, tenant_id, status, updated_by_user_id, created_at, updated_at)
       SELECT matter_id, tenant_id, 'cleared', $2, now(), now() FROM patent.matters WHERE matter_id = $1`,
    [matterId, userA.id],
  );
  // Enqueue workflow & verify actorUserId bound to session, never spoofed.
  const enqRes = await workflows.dispatchWorkflow(matterId, {
    phase: "disclosure_extract",
    payload: { actorUserId: "spoofed_attacker", provider: "openrouter", texts: [{ contentText: "untrusted" }] },
  });
  assert.equal(enqRes.status, 201);
  const listRes = await workflows.listWorkflows(matterId);
  assert.equal(listRes.status, 200);
  const listData = (await listRes.json()) as { commands: Array<{ phase: string }> };
  assert.equal(listData.commands.length, 1);
  assert.equal(listData.commands[0].phase, "disclosure_extract");
  const queued = await adminDb.query("SELECT payload FROM patent.workflow_commands WHERE matter_id = $1", [matterId]);
  assert.deepEqual(queued.rows[0].payload, { actorUserId: userA.id });

  // Draft desk, packages, governance, word-addin all succeed for Tenant A
  assert.equal((await workflows.getDraftDesk(matterId)).status, 200);
  assert.equal((await workflows.listPackages(matterId)).status, 200);
  assert.equal((await workflows.getMatterGovernance(matterId)).status, 200);
  assert.equal((await workflows.getWordAddinOverview(matterId)).status, 200);

  // Activate litigation hold -> deletion must be blocked with 409 LITIGATION_HOLD_ACTIVE
  const holdRes = await workflows.mutateMatterGovernance(matterId, {
    action: "activate_hold",
    reason: "Preservation duty for synthetic litigation test",
  });
  assert.equal(holdRes.status, 201);
  const delRes = await workflows.mutateMatterGovernance(matterId, {
    action: "request_deletion",
    reason: "Should be blocked by hold",
  });
  assert.equal(delRes.status, 409);

  // Cross-tenant isolation: Tenant B must get 404 on every endpoint for Tenant A's matter
  active = userB;
  assert.equal((await workflows.listWorkflows(matterId)).status, 404);
  assert.equal((await workflows.getDraftDesk(matterId)).status, 404);
  assert.equal((await workflows.listPackages(matterId)).status, 404);
  assert.equal((await workflows.getMatterGovernance(matterId)).status, 404);
  assert.equal((await workflows.getWordAddinOverview(matterId)).status, 404);
});
