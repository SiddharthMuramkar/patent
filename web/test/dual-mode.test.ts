import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";

type TestIdentity = UserIdentity & { id: string };
import { makeTenancyOperations } from "../src/tenancy";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};

const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");

type RuntimeContext = { tenantId: string; userId: string; now: Date };

async function withRuntimeRole<T>(
  pool: Pool,
  context: RuntimeContext,
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
      [context.tenantId, context.userId, context.now.toISOString()],
    );
    const result = await run(client);
    await client.query("COMMIT");
    return result;
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      discard = true;
    }
    throw error;
  } finally {
    client.release(discard);
  }
}

async function json<T = Record<string, any>>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

test("dual-mode tenancy, RLS ethical walls, guests, handoff, credentials & UPL gates", { timeout: 120_000 }, async (t) => {
  const url = adminUrl();
  const name = `patent_test_${randomUUID().replaceAll("-", "")}`;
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
  const adminDb = new Pool({ connectionString: dsn("postgres"), ssl: false });
  const schema = new Pool({ connectionString: dsn("patent_schema"), ssl: false });
  const web = new Pool({ connectionString: dsn("patent_web"), ssl: false });
  const worker = new Pool({ connectionString: dsn("patent_worker"), ssl: false });
  t.after(async () => {
    await Promise.allSettled([web.end(), schema.end(), worker.end(), adminDb.end()]);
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

  let clock = new Date("2026-01-15T12:00:00.000Z");
  const now = () => clock;
  const advance = (ms: number) => {
    clock = new Date(clock.getTime() + ms);
  };

  const identityByUser = new Map<string, UserIdentity | null>();
  let currentUser = "";
  const asUser = async <T>(identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentUser = identity?.id ?? "";
    identityByUser.set(currentUser, identity);
    return run();
  };
  const readIdentity = async () => identityByUser.get(currentUser) ?? null;
  const ops = makeTenancyOperations(web, readIdentity, { now });

  const inventor: TestIdentity = {
    id: "user_inventor_a", email: "inventor@example.test", emailVerified: true, firstName: "Ada", lastName: "Inventor",
  };
  const guest: TestIdentity = {
    id: "user_guest_personal", email: "guest@example.test", emailVerified: true, firstName: "Gus", lastName: "Guest",
  };
  const firmOwner: TestIdentity = {
    id: "user_firm_owner", email: "owner@firm.example.test", emailVerified: true,
    orgId: "org_firm_alpha", orgRole: "tenant_owner", orgName: "Alpha IP LLP",
  };
  const firmAdmin: TestIdentity = {
    id: "user_firm_admin", email: "admin@firm.example.test", emailVerified: true,
    orgId: "org_firm_alpha", orgRole: "tenant_admin",
  };
  const firmPractitioner: TestIdentity = {
    id: "user_firm_prac", email: "practitioner@firm.example.test", emailVerified: true,
    orgId: "org_firm_alpha", orgRole: "practitioner",
  };
  const firmPractitionerIn: TestIdentity = {
    id: "user_firm_prac_in", email: "practitioner-in@firm.example.test", emailVerified: true,
    orgId: "org_firm_alpha", orgRole: "practitioner",
  };
  const firmAssociate: TestIdentity = {
    id: "user_firm_assoc", email: "associate@firm.example.test", emailVerified: true,
    orgId: "org_firm_alpha", orgRole: "member",
  };
  const firmSearcher: TestIdentity = {
    id: "user_firm_searcher", email: "searcher@firm.example.test", emailVerified: true,
    orgId: "org_firm_alpha", orgRole: "searcher",
  };
  const firmBystander: TestIdentity = {
    id: "user_firm_bystander", email: "bystander@firm.example.test", emailVerified: true,
    orgId: "org_firm_alpha", orgRole: "member",
  };

  const state: {
    personalTenantId?: string;
    firmTenantId?: string;
    personalMatterId?: string;
    firmMatterId?: string;
    firmMatter2Id?: string;
  } = {};

  await t.test("separates Tenant from WorkOS Organization via a mapping and auto-provisions 1:1 personal and firm tenants with Org roles", async () => {
    await asUser(null, async () => assert.equal((await ops.context()).status, 401));
    await asUser({ ...inventor, emailVerified: false }, async () => assert.equal((await ops.context()).status, 403));
    await asUser({ email: "noid@example.test", emailVerified: true }, async () => assert.equal((await ops.context()).status, 403));

    const personal1 = await asUser(inventor, () => ops.context());
    assert.equal(personal1.status, 200);
    const personalBody = await json(personal1);
    assert.equal(personalBody.tenantKind, "personal");
    assert.equal(personalBody.orgRole, "tenant_owner");
    assert.equal(personalBody.workosOrgId, `personal:${inventor.id}`);
    assert.equal(personalBody.personalOwnerUserId, inventor.id);
    state.personalTenantId = personalBody.tenantId;

    const personal2 = await asUser(inventor, () => ops.context());
    assert.equal((await json(personal2)).tenantId, personalBody.tenantId);

    const firm1 = await asUser(firmOwner, () => ops.context());
    assert.equal(firm1.status, 200);
    const firmBody = await json(firm1);
    assert.equal(firmBody.tenantKind, "firm");
    assert.equal(firmBody.orgRole, "tenant_owner");
    assert.equal(firmBody.workosOrgId, "org_firm_alpha");
    assert.notEqual(firmBody.tenantId, personalBody.tenantId);
    state.firmTenantId = firmBody.tenantId;

    for (const [identity, role] of [
      [firmAdmin, "tenant_admin"],
      [firmPractitioner, "practitioner"],
      [firmPractitionerIn, "practitioner"],
      [firmAssociate, "member"],
      [firmSearcher, "searcher"],
    ] as const) {
      const res = await asUser(identity, () => ops.context());
      assert.equal(res.status, 200);
      const body = await json(res);
      assert.equal(body.tenantId, firmBody.tenantId);
      assert.equal(body.orgRole, role);
    }

    // Mapping table remains separate from tenants: one WorkOS org -> one tenant.
    const mapping = await adminDb.query(
      `SELECT w.workos_org_id, w.tenant_id, t.tenant_kind FROM patent.workos_organizations w
         JOIN patent.tenants t ON t.tenant_id = w.tenant_id ORDER BY w.workos_org_id`,
    );
    assert.deepEqual(mapping.rows, [
      { workos_org_id: "org_firm_alpha", tenant_id: firmBody.tenantId, tenant_kind: "firm" },
      { workos_org_id: `personal:${inventor.id}`, tenant_id: personalBody.tenantId, tenant_kind: "personal" },
    ]);
    const members = await adminDb.query(
      "SELECT user_id, org_role FROM patent.tenant_members WHERE tenant_id = $1 ORDER BY user_id",
      [firmBody.tenantId],
    );
    assert.deepEqual(members.rows, [
      { user_id: firmAdmin.id, org_role: "tenant_admin" },
      { user_id: firmAssociate.id, org_role: "member" },
      { user_id: firmOwner.id, org_role: "tenant_owner" },
      { user_id: firmPractitioner.id, org_role: "practitioner" },
      { user_id: firmPractitionerIn.id, org_role: "practitioner" },
      { user_id: firmSearcher.id, org_role: "searcher" },
    ]);
  });

  await t.test("enforces FORCE RLS on all tenant tables with NOBYPASSRLS web and worker roles scoped by tenant_id and matter_members", async () => {
    const roleCheck = await schema.query(
      "SELECT rolname, rolbypassrls FROM pg_roles WHERE rolname IN ('patent_web', 'patent_worker') ORDER BY rolname",
    );
    assert.deepEqual(roleCheck.rows, [
      { rolname: "patent_web", rolbypassrls: false },
      { rolname: "patent_worker", rolbypassrls: false },
    ]);
    const wallRole = await schema.query(
      "SELECT rolname, rolcanlogin, rolbypassrls FROM pg_roles WHERE rolname = 'patent_wall_eval'",
    );
    assert.deepEqual(wallRole.rows, [
      { rolname: "patent_wall_eval", rolcanlogin: false, rolbypassrls: true },
    ]);
    const wallMembership = await schema.query(
      "SELECT pg_has_role('patent_web', 'patent_wall_eval', 'MEMBER') AS web_member, pg_has_role('patent_worker', 'patent_wall_eval', 'MEMBER') AS worker_member",
    );
    assert.deepEqual(wallMembership.rows, [{ web_member: false, worker_member: false }]);
    const wallOwner = await schema.query(
      `SELECT o.rolname FROM pg_proc f
         JOIN pg_namespace n ON n.oid = f.pronamespace
         JOIN pg_roles o ON o.oid = f.proowner
        WHERE n.nspname = 'patent' AND f.proname = 'ethical_wall_denied' AND f.pronargs = 3`,
    );
    assert.deepEqual(wallOwner.rows, [{ rolname: "patent_wall_eval" }]);
    assert.deepEqual(
      (await schema.query("SELECT to_regprocedure('patent.wall_eval_active()') AS fn")).rows,
      [{ fn: null }],
    );

    const rlsTables = await schema.query(
      `SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
         FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'patent' AND c.relkind = 'r'
          AND EXISTS (SELECT 1 FROM pg_attribute a WHERE a.attrelid = c.oid AND a.attname = 'tenant_id' AND NOT a.attisdropped)
        ORDER BY c.relname`,
    );
    assert.ok(rlsTables.rows.length >= 17, `expected tenant tables, saw ${rlsTables.rows.length}`);
    for (const row of rlsTables.rows) {
      assert.equal(row.relrowsecurity, true, `${row.relname} must ENABLE ROW LEVEL SECURITY`);
      assert.equal(row.relforcerowsecurity, true, `${row.relname} must FORCE ROW LEVEL SECURITY`);
    }

    const created = await asUser(inventor, () => ops.createMatter({ title: "Synthetic folding ramp" }));
    assert.equal(created.status, 201);
    const personalMatter = await json(created);
    state.personalMatterId = personalMatter.matterId;

    const firmCreated = await asUser(firmOwner, () => ops.createMatter({ title: "Firm synthetic matter" }));
    assert.equal(firmCreated.status, 201);
    state.firmMatterId = (await json(firmCreated)).matterId;
    const firmCreated2 = await asUser(firmOwner, () => ops.createMatter({ title: "Firm second matter" }));
    assert.equal(firmCreated2.status, 201);
    state.firmMatter2Id = (await json(firmCreated2)).matterId;

    const personalBody = await asUser(inventor, async () => json(await ops.context()));
    const firmBody = await asUser(firmOwner, async () => json(await ops.context()));

    // Inventor sees only their own matter through direct runtime role query under personal Tenant.
    const visible = await withRuntimeRole(web, { tenantId: personalBody.tenantId, userId: inventor.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id, tenant_id FROM patent.matters ORDER BY matter_id")).rows;
    });
    assert.deepEqual(visible, [{ matter_id: personalMatter.matterId, tenant_id: personalBody.tenantId }]);

    // Same-tenant Org members without matter_members grants see zero matters and zero memberships.
    for (const userId of [firmAssociate.id, firmPractitioner.id, firmAdmin.id]) {
      const rows = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId, now: now() }, async (client) => {
        return (await client.query("SELECT matter_id FROM patent.matters")).rows;
      });
      assert.deepEqual(rows, [], `${userId} Org membership alone must not expose matters`);
      const memberRows = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId, now: now() }, async (client) => {
        return (await client.query("SELECT member_id FROM patent.matter_members")).rows;
      });
      assert.deepEqual(memberRows, [], `${userId} must not see other users' matter memberships`);
    }

    // Cross-tenant direct reads under both NOBYPASSRLS runtime roles return zero rows.
    const crossTenantWeb = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmOwner.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [personalMatter.matterId])).rows;
    });
    assert.deepEqual(crossTenantWeb, []);
    const crossTenantWorker = await withRuntimeRole(worker, { tenantId: firmBody.tenantId, userId: firmOwner.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [personalMatter.matterId])).rows;
    });
    assert.deepEqual(crossTenantWorker, []);
    const workerOwn = await withRuntimeRole(worker, { tenantId: personalBody.tenantId, userId: inventor.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [personalMatter.matterId])).rows;
    });
    assert.deepEqual(workerOwn, [{ matter_id: personalMatter.matterId }]);

    // Unscoped queries fail closed on both roles.
    assert.deepEqual((await web.query("SELECT matter_id FROM patent.matters")).rows, []);
    assert.deepEqual((await worker.query("SELECT matter_id FROM patent.matters")).rows, []);

    // Cross-tenant update affects zero rows; cross-tenant/cross-matter inserts are rejected by RLS WITH CHECK.
    const crossUpdate = await withRuntimeRole<{ rowCount: number | null }>(web, { tenantId: personalBody.tenantId, userId: inventor.id, now: now() }, async (client) => {
      return (await client.query("UPDATE patent.matters SET title = 'hijacked' WHERE matter_id = $1", [state.firmMatterId])) as { rowCount: number | null };
    });
    assert.equal(crossUpdate.rowCount, 0);
    assert.equal((await adminDb.query("SELECT title FROM patent.matters WHERE matter_id = $1", [state.firmMatterId])).rows[0].title, "Firm synthetic matter");
    await assert.rejects(
      withRuntimeRole(web, { tenantId: personalBody.tenantId, userId: inventor.id, now: now() }, async (client) => {
        await client.query("INSERT INTO patent.matters (matter_id, tenant_id, title, owner_user_id, created_by_user_id, created_at, updated_at) VALUES ($1,$2,$3,$4,$5,$6,$7)",
          [randomUUID(), firmBody.tenantId, "Injected", inventor.id, inventor.id, now().toISOString(), now().toISOString()]);
      }),
    );
    await assert.rejects(
      withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAssociate.id, now: now() }, async (client) => {
        await client.query(
          "INSERT INTO patent.matter_uploads (upload_id, tenant_id, matter_id, uploaded_by_user_id, filename, content_sha256, byte_size, created_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)",
          [randomUUID(), firmBody.tenantId, state.firmMatterId, firmAssociate.id, "x.txt", "a".repeat(64), 1, now().toISOString()],
        );
      }),
    );

    // Same-tenant non-members cannot self-grant matter membership directly.
    await assert.rejects(
      withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAssociate.id, now: now() }, async (client) => {
        await client.query(
          `INSERT INTO patent.matter_members
             (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id, granted_by_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, false, NULL, $4, $6)`,
          [randomUUID(), firmBody.tenantId, state.firmMatterId, firmAssociate.id, "matter_lead", now().toISOString()],
        );
      }),
    );
    const afterSelfGrant = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAssociate.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters")).rows;
    });
    assert.deepEqual(afterSelfGrant, []);

    // matter_members.tenant_id must match the referenced matter's tenant.
    await assert.rejects(
      withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAssociate.id, now: now() }, async (client) => {
        await client.query(
          `INSERT INTO patent.matter_members
             (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id, granted_by_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, false, NULL, $4, $6)`,
          [randomUUID(), firmBody.tenantId, personalMatter.matterId, firmAssociate.id, "guest_reader", now().toISOString()],
        );
      }),
    );

    // Non-creators cannot bootstrap membership into an empty matter.
    const emptyMatterId = randomUUID();
    await adminDb.query(
      `INSERT INTO patent.matters (matter_id, tenant_id, title, owner_user_id, created_by_user_id, created_at, updated_at)
       VALUES ($1, $2, 'Empty matter', $3, $3, $4, $4)`,
      [emptyMatterId, firmBody.tenantId, firmOwner.id, now().toISOString()],
    );
    await assert.rejects(
      withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAssociate.id, now: now() }, async (client) => {
        await client.query(
          `INSERT INTO patent.matter_members
             (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id, granted_by_user_id, created_at)
           VALUES ($1, $2, $3, $4, 'matter_lead', false, NULL, $4, $5)`,
          [randomUUID(), firmBody.tenantId, emptyMatterId, firmAssociate.id, now().toISOString()],
        );
      }),
    );

    // A same-tenant non-member cannot directly revoke or alter an existing membership row.
    const ownerMembership = await adminDb.query(
      "SELECT member_id FROM patent.matter_members WHERE matter_id = $1 AND user_id = $2 AND revoked_at IS NULL",
      [state.firmMatterId, firmOwner.id],
    );
    assert.ok(ownerMembership.rows[0]);
    let directUpdateRejected = false;
    try {
      const updated = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAssociate.id, now: now() }, async (client) => {
        return (await client.query(
          "UPDATE patent.matter_members SET revoked_at = $1, revoked_by_user_id = $2, revoke_reason = 'tampered' WHERE member_id = $3",
          [now().toISOString(), firmAssociate.id, ownerMembership.rows[0].member_id],
        )) as { rowCount: number | null };
      });
      directUpdateRejected = (updated.rowCount ?? 0) === 0;
    } catch {
      directUpdateRejected = true;
    }
    assert.equal(directUpdateRejected, true);
    const untouchedMembership = await adminDb.query(
      "SELECT revoked_at, revoke_reason FROM patent.matter_members WHERE member_id = $1",
      [ownerMembership.rows[0].member_id],
    );
    assert.deepEqual(untouchedMembership.rows, [{ revoked_at: null, revoke_reason: null }]);

    // Self-creator bootstrap still works for an ordinary tenant member creating their own matter.
    const associateMatter = await asUser(firmAssociate, () => ops.createMatter({ title: "Associate created matter" }));
    assert.equal(associateMatter.status, 201);
    const associateMatterBody = await json(associateMatter);
    assert.equal((await asUser(firmAssociate, () => ops.getMatter(associateMatterBody.matterId))).status, 200);

    // tenant_info is limited to the caller's own active tenant context.
    const tenantInfoOwn = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmOwner.id, now: now() }, async (client) => {
      return (await client.query("SELECT tenant_kind, personal_owner_user_id FROM patent.tenant_info($1)", [firmBody.tenantId])).rows;
    });
    assert.deepEqual(tenantInfoOwn, [{ tenant_kind: "firm", personal_owner_user_id: null }]);
    const tenantInfoCross = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmOwner.id, now: now() }, async (client) => {
      return (await client.query("SELECT tenant_kind, personal_owner_user_id FROM patent.tenant_info($1)", [personalBody.tenantId])).rows;
    });
    assert.deepEqual(tenantInfoCross, []);
    const tenantInfoUnscoped = await web.query(
      "SELECT tenant_kind, personal_owner_user_id FROM patent.tenant_info($1)",
      [firmBody.tenantId],
    );
    assert.deepEqual(tenantInfoUnscoped.rows, []);

    // Append-only audit table rejects mutation even for the schema owner/superuser connection.
    await assert.rejects(adminDb.query("UPDATE patent.audit_events SET event_type = 'tampered'"));
    await assert.rejects(adminDb.query("DELETE FROM patent.audit_events"));

    const verifyRoles = await readFile(new URL("../../db/verify-roles.sql", import.meta.url), "utf8");
    for (const [pool, login] of [[schema, "patent_schema"], [web, "patent_web"], [worker, "patent_worker"]] as const) {
      const expected = { login, restricted_login: true, schema_permissions: true, table_permissions: true };
      assert.deepEqual((await pool.query(verifyRoles)).rows, [expected]);
    }
  });

  await t.test("enforces RESTRICTIVE ethical walls even for Org Admins with dual-approved, audited, ≤4h Break-Glass Sessions", async () => {
    const firmMatterId = state.firmMatterId!;
    const firmBody = await asUser(firmOwner, async () => json(await ops.context()));
    const granted = await asUser(firmOwner, () => ops.grantMatterMember(firmMatterId, {
      userId: firmAdmin.id, role: "practitioner_reviewer",
    }));
    assert.equal(granted.status, 201);
    assert.equal((await asUser(firmAdmin, () => ops.getMatter(firmMatterId))).status, 200);

    const policy = await schema.query(
      "SELECT permissive FROM pg_policies WHERE schemaname = 'patent' AND tablename = 'matters' AND policyname = 'matters_ethical_wall_deny'",
    );
    assert.deepEqual(policy.rows, [{ permissive: "RESTRICTIVE" }]);

    const blocked = await asUser(firmOwner, () => ops.blockEthicalWall(firmMatterId, {
      blockedUserId: firmAdmin.id, reason: "37 CFR 11.110(a)(2) conflict screen",
    }));
    assert.equal(blocked.status, 201);
    assert.equal((await asUser(firmAdmin, () => ops.getMatter(firmMatterId))).status, 404);
    assert.equal((await asUser(firmOwner, () => ops.getMatter(firmMatterId))).status, 200);

    const blockedDirect = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [firmMatterId])).rows;
    });
    assert.deepEqual(blockedDirect, []);

    const tooLong = await asUser(firmOwner, () => ops.requestBreakGlass(firmMatterId, {
      subjectUserId: firmAdmin.id, reason: "emergency access", hours: 5,
    }));
    assert.equal(tooLong.status, 422);

    const requested = await asUser(firmOwner, () => ops.requestBreakGlass(firmMatterId, {
      subjectUserId: firmAdmin.id, reason: "emergency review for filing deadline", hours: 4,
    }));
    assert.equal(requested.status, 201);
    const session = await json(requested);
    assert.equal(new Date(session.expiresAt).getTime() - new Date(session.createdAt).getTime(), 4 * 3_600_000);
    assert.equal((await asUser(firmAdmin, () => ops.getMatter(firmMatterId))).status, 404);

    // Self-approval is rejected; one approval is insufficient.
    const selfApproval = await asUser(firmAdmin, () => ops.approveBreakGlass(session.sessionId));
    assert.equal(selfApproval.status, 403);
    const firstApproval = await asUser(firmOwner, () => ops.approveBreakGlass(session.sessionId));
    assert.equal(firstApproval.status, 201);
    assert.equal((await asUser(firmAdmin, () => ops.getMatter(firmMatterId))).status, 404);
    const oneApprovalDirect = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [firmMatterId])).rows;
    });
    assert.deepEqual(oneApprovalDirect, []);

    // Pending break-glass and wall-block records stay hidden from the blocked user.
    const pendingSessions = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT session_id FROM patent.break_glass_sessions WHERE matter_id = $1", [firmMatterId])).rows;
    });
    assert.deepEqual(pendingSessions, []);
    const pendingApprovals = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT approval_id FROM patent.break_glass_approvals")).rows;
    });
    assert.deepEqual(pendingApprovals, []);
    const pendingBlocks = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT block_id FROM patent.ethical_wall_blocks")).rows;
    });
    assert.deepEqual(pendingBlocks, []);

    // A non-blocked compliance actor can provide the second approval.
    await adminDb.query(
      "UPDATE patent.tenant_members SET is_compliance_actor = true WHERE tenant_id = $1 AND user_id = $2",
      [firmBody.tenantId, firmAssociate.id],
    );
    const secondApproval = await asUser(firmAssociate, () => ops.approveBreakGlass(session.sessionId));
    assert.equal(secondApproval.status, 201);

    assert.equal((await asUser(firmAdmin, () => ops.getMatter(firmMatterId))).status, 200);
    const activeDirect = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [firmMatterId])).rows;
    });
    assert.deepEqual(activeDirect, [{ matter_id: firmMatterId }]);
    const activeSessions = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT session_id FROM patent.break_glass_sessions WHERE matter_id = $1", [firmMatterId])).rows;
    });
    assert.equal(activeSessions.length, 1);
    const activeApprovals = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT approval_id FROM patent.break_glass_approvals")).rows;
    });
    assert.equal(activeApprovals.length, 2);
    const activeBlocks = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT block_id FROM patent.ethical_wall_blocks WHERE matter_id = $1", [firmMatterId])).rows;
    });
    assert.equal(activeBlocks.length, 1);

    // Approval records are append-only.
    await assert.rejects(adminDb.query("DELETE FROM patent.break_glass_approvals"));

    // Blocked approvers cannot approve a new session.
    const blockedApprover: TestIdentity = {
      id: "user_firm_blocked_approver", email: "blocked-approver@firm.example.test", emailVerified: true,
      orgId: "org_firm_alpha", orgRole: "tenant_admin",
    };
    await asUser(blockedApprover, () => ops.context());
    await asUser(firmOwner, () => ops.grantMatterMember(firmMatterId, { userId: blockedApprover.id, role: "practitioner_reviewer" }));
    const blockedAgain = await asUser(firmOwner, () => ops.blockEthicalWall(firmMatterId, {
      blockedUserId: blockedApprover.id, reason: "second screen",
    }));
    assert.equal(blockedAgain.status, 201);
    const secondSession = await asUser(firmOwner, () => ops.requestBreakGlass(firmMatterId, {
      subjectUserId: firmAdmin.id, reason: "another emergency review", hours: 2,
    }));
    assert.equal(secondSession.status, 201);
    const secondSessionBody = await json(secondSession);
    const blockedApproval = await asUser(blockedApprover, () =>
      ops.approveBreakGlass(secondSessionBody.sessionId));
    assert.equal(blockedApproval.status, 403);

    // Clock-driven automatic expiry: after 4h the wall closes again.
    advance(4 * 3_600_000 + 1_000);
    assert.equal((await asUser(firmAdmin, () => ops.getMatter(firmMatterId))).status, 404);
    const expiredDirect = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [firmMatterId])).rows;
    });
    assert.deepEqual(expiredDirect, []);
    const expiredSessions = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT session_id FROM patent.break_glass_sessions WHERE matter_id = $1", [firmMatterId])).rows;
    });
    assert.deepEqual(expiredSessions, []);
    const expiredApprovals = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT approval_id FROM patent.break_glass_approvals")).rows;
    });
    assert.deepEqual(expiredApprovals, []);
    const expiredBlocks = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT block_id FROM patent.ethical_wall_blocks")).rows;
    });
    assert.deepEqual(expiredBlocks, []);
    const expiredApproval = await asUser(firmOwner, () =>
      ops.approveBreakGlass(secondSessionBody.sessionId));
    assert.equal(expiredApproval.status, 409);
  });

  await t.test("supports Matter roles and revocable External Guest grants on personal Tenants without firm SSO/SCIM seats", async () => {
    const firmMatterId = state.firmMatterId!;
    const firmBody = await asUser(firmOwner, async () => json(await ops.context()));
    const guestContext = await asUser(guest, async () => json(await ops.context()));
    assert.equal(guestContext.tenantKind, "personal");
    assert.equal(guestContext.workosOrgId, `personal:${guest.id}`);

    const rolesMatter = await asUser(firmOwner, () => ops.createMatter({ title: "Role matrix matter" }));
    assert.equal(rolesMatter.status, 201);
    const rolesMatterId = (await json(rolesMatter)).matterId;
    const roleGrants = [
      [firmAdmin, "matter_lead"],
      [firmPractitioner, "practitioner_reviewer"],
      [firmSearcher, "inventor_attester"],
      [firmAssociate, "applicant_attester"],
      [firmPractitionerIn, "guest_reader"],
    ] as const;
    for (const [identity, role] of roleGrants) {
      // firmOwner is creator matter_lead; unique index prevents duplicate matter_lead only for same user.
      const res = await asUser(firmOwner, () => ops.grantMatterMember(rolesMatterId, { userId: identity.id, role }));
      assert.equal(res.status, 201, `${identity.id} ${role}`);
    }
    const invalidRole = await asUser(firmOwner, () => ops.grantMatterMember(rolesMatterId, { userId: firmAdmin.id, role: "owner" }));
    assert.equal(invalidRole.status, 422);
    const listed = await asUser(firmOwner, () => ops.listMatterMembers(rolesMatterId));
    assert.equal(listed.status, 200);
    const listedRoles = (await json<Array<{ userId: string; role: string }>>(listed)).map((row) => `${row.userId}:${row.role}`);
    for (const [identity, role] of roleGrants) assert.ok(listedRoles.includes(`${identity.id}:${role}`));
    assert.ok(listedRoles.includes(`${firmOwner.id}:matter_lead`));

    const seatCountBefore = (await adminDb.query(
      "SELECT count(*)::int AS count FROM patent.tenant_members WHERE tenant_id = $1 AND revoked_at IS NULL",
      [firmBody.tenantId],
    )).rows[0].count as number;
    const invited = await asUser(firmOwner, () => ops.inviteExternalGuest(firmMatterId, {
      guestUserId: guest.id, role: "guest_reader",
    }));
    assert.equal(invited.status, 201);
    const invitation = await json(invited);
    assert.equal(invitation.isExternalGuest, true);
    assert.equal(invitation.externalTenantId, guestContext.tenantId);

    const seatCountAfter = (await adminDb.query(
      "SELECT count(*)::int AS count FROM patent.tenant_members WHERE tenant_id = $1 AND revoked_at IS NULL",
      [firmBody.tenantId],
    )).rows[0].count as number;
    assert.equal(seatCountAfter, seatCountBefore);
    const firmGuestMembership = await adminDb.query(
      "SELECT 1 FROM patent.tenant_members WHERE tenant_id = $1 AND user_id = $2",
      [firmBody.tenantId, guest.id],
    );
    assert.equal(firmGuestMembership.rows.length, 0);
    const guestPersonalMembership = await adminDb.query(
      "SELECT org_role FROM patent.tenant_members WHERE tenant_id = $1 AND user_id = $2",
      [guestContext.tenantId, guest.id],
    );
    assert.deepEqual(guestPersonalMembership.rows, [{ org_role: "tenant_owner" }]);

    const grant = await adminDb.query(
      `SELECT is_external_guest, external_tenant_id, role, revoked_at FROM patent.matter_members WHERE member_id = $1`,
      [invitation.memberId],
    );
    assert.deepEqual(grant.rows, [{
      is_external_guest: true, external_tenant_id: guestContext.tenantId, role: "guest_reader", revoked_at: null,
    }]);

    assert.equal((await asUser(guest, () => ops.getMatter(firmMatterId))).status, 200);
    assert.equal((await asUser(guest, () => ops.getMatter(state.firmMatter2Id!))).status, 404);
    const guestDirect = await withRuntimeRole(web, { tenantId: guestContext.tenantId, userId: guest.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters ORDER BY matter_id")).rows;
    });
    assert.deepEqual(guestDirect, [{ matter_id: firmMatterId }]);

    const missingReason = await asUser(firmOwner, () => ops.revokeMatterMember(firmMatterId, invitation.memberId, {}));
    assert.equal(missingReason.status, 422);
    const revoked = await asUser(firmOwner, () => ops.revokeMatterMember(firmMatterId, invitation.memberId, {
      reason: "Engagement ended",
    }));
    assert.equal(revoked.status, 200);
    const revokedRow = await adminDb.query(
      "SELECT revoked_at, revoke_reason FROM patent.matter_members WHERE member_id = $1",
      [invitation.memberId],
    );
    assert.ok(revokedRow.rows[0].revoked_at);
    assert.equal(revokedRow.rows[0].revoke_reason, "Engagement ended");
    assert.equal((await asUser(guest, () => ops.getMatter(firmMatterId))).status, 404);
    const guestDirectAfter = await withRuntimeRole(web, { tenantId: guestContext.tenantId, userId: guest.id, now: now() }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters")).rows;
    });
    assert.deepEqual(guestDirectAfter, []);
  });

  const evidence = (sourceUrl: string, checkedAt: string, seed: string) => ({
    sourceUrl,
    checkedAt,
    snapshotSha256: sha256(seed),
  });

  await t.test("requires policy-versioned append-only UPL, Mode B DPA/ABA 512 attestations, and US-only cross-border disclosures before upload", async () => {
    const personalMatterId = state.personalMatterId!;
    const firmMatterId = state.firmMatterId!;

    const catalog = await asUser(inventor, () => ops.policyCatalog());
    assert.equal(catalog.status, 200);
    const policies = await json<Array<{ policyKey: string; version: string; jurisdiction: string; summary: string; citations: string[] }>>(catalog);
    const uplUs = policies.find((policy) => policy.policyKey === "upl_clickthrough" && policy.jurisdiction === "US");
    const uplIn = policies.find((policy) => policy.policyKey === "upl_clickthrough" && policy.jurisdiction === "IN");
    assert.ok(uplUs && uplIn);
    assert.ok(uplUs.citations.includes("35 U.S.C. §33"));
    assert.ok(uplUs.citations.includes("37 CFR §11.18(b)"));
    assert.ok(uplUs.citations.includes("ABA Formal Opinion 512"));
    assert.ok(uplIn.citations.some((citation) => citation.includes("129") && citation.includes("132")));
    const modeBPolicy = policies.find((policy) => policy.policyKey === "mode_b_client_authority");
    assert.ok(modeBPolicy);
    assert.ok(modeBPolicy.citations.includes("ABA Formal Opinion 512"));
    const crossIn = policies.find((policy) => policy.policyKey === "cross_border_us_only" && policy.jurisdiction === "IN");
    const crossEu = policies.find((policy) => policy.policyKey === "cross_border_us_only" && policy.jurisdiction === "EU");
    assert.ok(crossIn && crossEu);
    assert.match(crossIn.summary, /United States only/);
    assert.match(crossEu.summary, /United States only/);

    const uploadInput = (seed: string) => ({
      filename: `synthetic-${seed}.txt`,
      contentSha256: sha256(seed),
      byteSize: 128,
    });

    // US Mode A inventor: UPL click-through before upload.
    assert.equal((await asUser(inventor, () => ops.setResidenceJurisdiction({ residenceJurisdiction: "US" }))).status, 200);
    assert.equal((await asUser(inventor, () => ops.upload(personalMatterId, uploadInput("us-before")))).status, 403);
    const wrongUpl = await asUser(inventor, () => ops.acceptUplClickthrough({ version: "us-1999-01" }));
    assert.equal(wrongUpl.status, 422);
    const uplAccepted = await asUser(inventor, () => ops.acceptUplClickthrough({ version: uplUs.version }));
    assert.equal(uplAccepted.status, 201);
    const uplBody = await json(uplAccepted);
    assert.deepEqual(uplBody.citations, uplUs.citations);
    const usUpload = await asUser(inventor, () => ops.upload(personalMatterId, uploadInput("us-after")));
    assert.equal(usUpload.status, 201);
    assert.equal((await json(usUpload)).filename, "synthetic-us-after.txt");
    const acceptedRow = await adminDb.query(
      `SELECT policy_key, policy_version, jurisdiction, citations, accepted_at
         FROM patent.policy_acceptances WHERE acceptance_id = $1`,
      [uplBody.acceptanceId],
    );
    assert.equal(acceptedRow.rows[0].policy_key, "upl_clickthrough");
    assert.equal(acceptedRow.rows[0].policy_version, uplUs.version);
    assert.equal(acceptedRow.rows[0].jurisdiction, "US");
    assert.deepEqual(acceptedRow.rows[0].citations, uplUs.citations);
    await assert.rejects(adminDb.query("UPDATE patent.policy_acceptances SET policy_version = 'tampered'"));
    await assert.rejects(adminDb.query("DELETE FROM patent.policy_acceptances"));
    assert.equal((await asUser(inventor, () => ops.acceptCrossBorderDisclosure({ version: crossIn.version }))).status, 422);

    // Mode B firm: UPL + DPA/ABA 512 client-authority attestation.
    assert.equal((await asUser(firmOwner, () => ops.setResidenceJurisdiction({ residenceJurisdiction: "US" }))).status, 200);
    assert.equal((await asUser(firmOwner, () => ops.upload(firmMatterId, uploadInput("firm-before")))).status, 403);
    assert.equal((await asUser(firmOwner, () => ops.acceptUplClickthrough({ version: uplUs.version }))).status, 201);
    assert.equal((await asUser(firmOwner, () => ops.upload(firmMatterId, uploadInput("firm-before-attest")))).status, 403);
    const incompleteAttestation = await asUser(firmOwner, () => ops.acceptClientAuthorityAttestation({
      version: modeBPolicy.version, clientAuthorityWarranted: true, zdrInformedConsent: false,
    }));
    assert.equal(incompleteAttestation.status, 422);
    const wrongModeB = await asUser(firmOwner, () => ops.acceptClientAuthorityAttestation({
      version: "dpa-1999-v1", clientAuthorityWarranted: true, zdrInformedConsent: true,
    }));
    assert.equal(wrongModeB.status, 422);
    const attested = await asUser(firmOwner, () => ops.acceptClientAuthorityAttestation({
      version: modeBPolicy.version, clientAuthorityWarranted: true, zdrInformedConsent: true,
      matterId: firmMatterId,
    }));
    assert.equal(attested.status, 201);
    const attestedBody = await json(attested);
    assert.ok(attestedBody.citations.includes("ABA Formal Opinion 512"));
    const attestationRow = await adminDb.query(
      `SELECT client_authority_warranted, zdr_informed_consent, policy_version
         FROM patent.client_authority_attestations WHERE attestation_id = $1`,
      [attestedBody.attestationId],
    );
    assert.deepEqual(attestationRow.rows, [{
      client_authority_warranted: true, zdr_informed_consent: true, policy_version: modeBPolicy.version,
    }]);
    await assert.rejects(adminDb.query("DELETE FROM patent.client_authority_attestations"));
    assert.equal((await asUser(firmOwner, () => ops.upload(firmMatterId, uploadInput("firm-after")))).status, 201);
    const modeAOnPersonal = await asUser(inventor, () => ops.acceptClientAuthorityAttestation({
      version: modeBPolicy.version, clientAuthorityWarranted: true, zdrInformedConsent: true,
    }));
    assert.equal(modeAOnPersonal.status, 403);

    // Indian resident: India UPL click-through + US-only cross-border disclosure.
    const indiaUser: TestIdentity = {
      id: "user_inventor_in", email: "inventor-in@example.test", emailVerified: true,
    };
    const indiaContext = await asUser(indiaUser, async () => json(await ops.context()));
    const indiaMatter = await asUser(indiaUser, () => ops.createMatter({ title: "India synthetic matter" }));
    assert.equal(indiaMatter.status, 201);
    const indiaMatterId = (await json(indiaMatter)).matterId;
    assert.equal((await asUser(indiaUser, () => ops.setResidenceJurisdiction({ residenceJurisdiction: "IN" }))).status, 200);
    assert.equal((await asUser(indiaUser, () => ops.upload(indiaMatterId, uploadInput("in-before")))).status, 403);
    assert.equal((await asUser(indiaUser, () => ops.acceptUplClickthrough({ version: uplUs.version }))).status, 422);
    const inUpl = await asUser(indiaUser, () => ops.acceptUplClickthrough({ version: uplIn.version }));
    assert.equal(inUpl.status, 201);
    assert.ok((await json(inUpl)).citations.some((citation: string) => citation.includes("129") && citation.includes("132")));
    assert.equal((await asUser(indiaUser, () => ops.upload(indiaMatterId, uploadInput("in-before-cross")))).status, 403);
    assert.equal((await asUser(indiaUser, () => ops.acceptCrossBorderDisclosure({ version: "wrong-version" }))).status, 422);
    const inCross = await asUser(indiaUser, () => ops.acceptCrossBorderDisclosure({ version: crossIn.version }));
    assert.equal(inCross.status, 201);
    const inCrossBody = await json(inCross);
    assert.equal(inCrossBody.usOnlyProcessing, true);
    assert.ok(inCrossBody.citations.length > 0);
    const crossRow = await adminDb.query(
      `SELECT residence_jurisdiction, us_only_acknowledged, policy_version
         FROM patent.cross_border_disclosures WHERE disclosure_id = $1`,
      [inCrossBody.disclosureId],
    );
    assert.deepEqual(crossRow.rows, [{
      residence_jurisdiction: "IN", us_only_acknowledged: true, policy_version: crossIn.version,
    }]);
    await assert.rejects(adminDb.query("UPDATE patent.cross_border_disclosures SET policy_version = 'tampered'"));
    assert.equal((await asUser(indiaUser, () => ops.upload(indiaMatterId, uploadInput("in-after")))).status, 201);

    // EU resident: US UPL policy + EU cross-border disclosure.
    const euUser: TestIdentity = {
      id: "user_inventor_eu", email: "inventor-eu@example.test", emailVerified: true,
    };
    const euContext = await asUser(euUser, async () => json(await ops.context()));
    assert.equal(euContext.tenantKind, "personal");
    const euMatter = await asUser(euUser, () => ops.createMatter({ title: "EU synthetic matter" }));
    assert.equal(euMatter.status, 201);
    const euMatterId = (await json(euMatter)).matterId;
    assert.equal((await asUser(euUser, () => ops.setResidenceJurisdiction({ residenceJurisdiction: "EU" }))).status, 200);
    assert.equal((await asUser(euUser, () => ops.acceptUplClickthrough({ version: uplUs.version }))).status, 201);
    assert.equal((await asUser(euUser, () => ops.upload(euMatterId, uploadInput("eu-before-cross")))).status, 403);
    assert.equal((await asUser(euUser, () => ops.acceptCrossBorderDisclosure({ version: crossEu.version }))).status, 201);
    assert.equal((await asUser(euUser, () => ops.upload(euMatterId, uploadInput("eu-after")))).status, 201);
  });

  await t.test("defaults Mode A Practitioner Handoff to a revocable guest grant and requires explicit inventor-approved audited transfer/copy", async () => {
    const firmBody = await asUser(firmOwner, async () => json(await ops.context()));
    const copyMatterRes = await asUser(inventor, () => ops.createMatter({ title: "Handoff copy matter" }));
    assert.equal(copyMatterRes.status, 201);
    const copyMatterId = (await json(copyMatterRes)).matterId;
    const uploaded = await asUser(inventor, () => ops.upload(copyMatterId, {
      filename: "handoff-synthetic.txt", contentSha256: sha256("handoff"), byteSize: 256,
    }));
    assert.equal(uploaded.status, 201);

    const requestedCopy = await asUser(inventor, () => ops.requestHandoff(copyMatterId, {
      targetOrgId: "org_firm_alpha", targetUserId: firmPractitioner.id, reason: "firm collaboration",
    }));
    assert.equal(requestedCopy.status, 201);
    const copyHandoff = await json(requestedCopy);
    assert.equal(copyHandoff.status, "guest_granted");
    assert.equal(copyHandoff.targetTenantId, firmBody.tenantId);

    const sourceBefore = await adminDb.query("SELECT tenant_id FROM patent.matters WHERE matter_id = $1", [copyMatterId]);
    assert.equal(sourceBefore.rows[0].tenant_id, state.personalTenantId);
    const guestGrant = await adminDb.query(
      "SELECT is_external_guest, external_tenant_id, role, revoked_at FROM patent.matter_members WHERE member_id = $1",
      [copyHandoff.guestMemberId],
    );
    assert.deepEqual(guestGrant.rows, [{
      is_external_guest: true, external_tenant_id: firmBody.tenantId, role: "practitioner_reviewer", revoked_at: null,
    }]);
    assert.equal((await asUser(firmPractitioner, () => ops.getMatter(copyMatterId))).status, 200);
    assert.equal((await asUser(firmAssociate, () => ops.getMatter(copyMatterId))).status, 404);

    // Default guest grant is revocable without moving ownership.
    const revokeGuest = await asUser(inventor, () => ops.revokeMatterMember(copyMatterId, copyHandoff.guestMemberId, {
      reason: "Default grant revoked pending approval",
    }));
    assert.equal(revokeGuest.status, 200);
    assert.equal((await asUser(firmPractitioner, () => ops.getMatter(copyMatterId))).status, 404);
    const stillPersonal = await adminDb.query("SELECT tenant_id FROM patent.matters WHERE matter_id = $1", [copyMatterId]);
    assert.equal(stillPersonal.rows[0].tenant_id, state.personalTenantId);

    // Firm user cannot self-approve transfer/copy.
    const firmDecision = await asUser(firmPractitioner, () => ops.decideHandoff(copyHandoff.handoffId, {
      decision: "copy", reason: "firm wants copy",
    }));
    assert.equal(firmDecision.status, 403);
    const ownerDecision = await asUser(firmOwner, () => ops.decideHandoff(copyHandoff.handoffId, {
      decision: "copy", reason: "firm wants copy",
    }));
    assert.equal(ownerDecision.status, 403);

    const copied = await asUser(inventor, () => ops.decideHandoff(copyHandoff.handoffId, {
      decision: "copy", reason: "inventor approved copy",
    }));
    assert.equal(copied.status, 200);
    const copyResult = await json(copied);
    assert.equal(copyResult.status, "copied");
    assert.notEqual(copyResult.resultMatterId, copyMatterId);
    assert.equal(copyResult.targetTenantId, firmBody.tenantId);

    const originalAfterCopy = await adminDb.query("SELECT tenant_id FROM patent.matters WHERE matter_id = $1", [copyMatterId]);
    assert.equal(originalAfterCopy.rows[0].tenant_id, state.personalTenantId);
    const copiedMatter = await adminDb.query(
      "SELECT tenant_id, owner_user_id, created_by_user_id, derived_from_matter_id FROM patent.matters WHERE matter_id = $1",
      [copyResult.resultMatterId],
    );
    assert.deepEqual(copiedMatter.rows, [{
      tenant_id: firmBody.tenantId,
      owner_user_id: firmPractitioner.id,
      created_by_user_id: inventor.id,
      derived_from_matter_id: copyMatterId,
    }]);
    const copiedMember = await adminDb.query(
      "SELECT user_id, role, is_external_guest FROM patent.matter_members WHERE matter_id = $1",
      [copyResult.resultMatterId],
    );
    assert.deepEqual(copiedMember.rows, [{
      user_id: firmPractitioner.id, role: "matter_lead", is_external_guest: false,
    }]);
    const copiedUpload = await adminDb.query(
      "SELECT filename, content_sha256, byte_size FROM patent.matter_uploads WHERE matter_id = $1",
      [copyResult.resultMatterId],
    );
    assert.deepEqual(copiedUpload.rows, [{
      filename: "handoff-synthetic.txt", content_sha256: sha256("handoff"), byte_size: 256,
    }]);
    const copyHandoffRow = await adminDb.query(
      "SELECT status, decision_mode, decided_by_user_id, result_matter_id FROM patent.matter_handoffs WHERE handoff_id = $1",
      [copyHandoff.handoffId],
    );
    assert.deepEqual(copyHandoffRow.rows, [{
      status: "copied", decision_mode: "copy", decided_by_user_id: inventor.id, result_matter_id: copyResult.resultMatterId,
    }]);
    const sourceAudit = await adminDb.query(
      "SELECT event_type, actor_user_id FROM patent.audit_events WHERE tenant_id = $1 AND matter_id = $2 ORDER BY created_at",
      [state.personalTenantId, copyMatterId],
    );
    assert.ok(sourceAudit.rows.some((row) => row.event_type === "handoff_guest_granted" && row.actor_user_id === inventor.id));
    assert.ok(sourceAudit.rows.some((row) => row.event_type === "handoff_copied" && row.actor_user_id === inventor.id));
    const targetAudit = await adminDb.query(
      "SELECT event_type, actor_user_id FROM patent.audit_events WHERE tenant_id = $1 AND matter_id = $2",
      [firmBody.tenantId, copyResult.resultMatterId],
    );
    assert.ok(targetAudit.rows.some((row) => row.event_type === "matter_handoff_received" && row.actor_user_id === inventor.id));
    assert.equal((await asUser(firmPractitioner, () => ops.getMatter(copyResult.resultMatterId))).status, 200);

    // Transfer moves Matter ownership to the firm Tenant and removes the personal grant.
    const transferMatterRes = await asUser(inventor, () => ops.createMatter({ title: "Handoff transfer matter" }));
    assert.equal(transferMatterRes.status, 201);
    const transferMatterId = (await json(transferMatterRes)).matterId;
    assert.equal((await asUser(inventor, () => ops.upload(transferMatterId, {
      filename: "transfer-synthetic.txt", contentSha256: sha256("transfer"), byteSize: 512,
    }))).status, 201);
    const requestedTransfer = await asUser(inventor, () => ops.requestHandoff(transferMatterId, {
      targetOrgId: "org_firm_alpha", targetUserId: firmPractitioner.id, reason: "transfer to firm",
    }));
    assert.equal(requestedTransfer.status, 201);
    const transferHandoff = await json(requestedTransfer);
    assert.equal((await asUser(firmPractitioner, () => ops.getMatter(transferMatterId))).status, 200);
    const transferred = await asUser(inventor, () => ops.decideHandoff(transferHandoff.handoffId, {
      decision: "transfer", reason: "inventor approved transfer",
    }));
    assert.equal(transferred.status, 200);
    const transferResult = await json(transferred);
    assert.equal(transferResult.status, "transferred");
    assert.equal(transferResult.resultMatterId, transferMatterId);
    assert.equal(transferResult.targetTenantId, firmBody.tenantId);

    const movedMatter = await adminDb.query(
      "SELECT tenant_id, owner_user_id FROM patent.matters WHERE matter_id = $1",
      [transferMatterId],
    );
    assert.deepEqual(movedMatter.rows, [{
      tenant_id: firmBody.tenantId, owner_user_id: firmPractitioner.id,
    }]);
    const oldSourceUploads = await adminDb.query(
      "SELECT 1 FROM patent.matter_uploads WHERE tenant_id = $1 AND matter_id = $2",
      [state.personalTenantId, transferMatterId],
    );
    assert.equal(oldSourceUploads.rows.length, 0);
    const movedUpload = await adminDb.query(
      "SELECT tenant_id, filename FROM patent.matter_uploads WHERE matter_id = $1",
      [transferMatterId],
    );
    assert.deepEqual(movedUpload.rows, [{ tenant_id: firmBody.tenantId, filename: "transfer-synthetic.txt" }]);
    const movedMember = await adminDb.query(
      "SELECT tenant_id, user_id, role, is_external_guest FROM patent.matter_members WHERE matter_id = $1 AND revoked_at IS NULL",
      [transferMatterId],
    );
    assert.deepEqual(movedMember.rows, [{
      tenant_id: firmBody.tenantId, user_id: firmPractitioner.id, role: "matter_lead", is_external_guest: false,
    }]);
    // Prior source/guest rows are preserved strictly as revoked for FK integrity and hidden via RLS/API.
    const revokedMembers = await adminDb.query(
      "SELECT tenant_id, revoke_reason FROM patent.matter_members WHERE matter_id = $1 AND revoked_at IS NOT NULL",
      [transferMatterId],
    );
    assert.ok(revokedMembers.rows.length >= 1);
    assert.ok(revokedMembers.rows.every((row) => row.revoke_reason === "transferred"));
    const oldTenantVisible = await withRuntimeRole(web, { tenantId: state.personalTenantId!, userId: inventor.id, now: now() }, async (client) => {
      const activeMembers = await client.query(
        "SELECT matter_id FROM patent.matter_members WHERE matter_id = $1 AND revoked_at IS NULL",
        [transferMatterId],
      );
      const matters = await client.query(
        "SELECT matter_id FROM patent.matters WHERE matter_id = $1",
        [transferMatterId],
      );
      return activeMembers.rows.length + matters.rows.length;
    });
    assert.equal(oldTenantVisible, 0);
    const transferHandoffRow = await adminDb.query(
      "SELECT status, decision_mode, decided_by_user_id FROM patent.matter_handoffs WHERE handoff_id = $1",
      [transferHandoff.handoffId],
    );
    assert.deepEqual(transferHandoffRow.rows, [{
      status: "transferred", decision_mode: "transfer", decided_by_user_id: inventor.id,
    }]);
    const transferAudit = await adminDb.query(
      "SELECT event_type FROM patent.audit_events WHERE tenant_id = $1 AND matter_id = $2",
      [state.personalTenantId, transferMatterId],
    );
    assert.ok(transferAudit.rows.some((row) => row.event_type === "handoff_transferred"));
    const receiptAudit = await adminDb.query(
      "SELECT event_type FROM patent.audit_events WHERE tenant_id = $1 AND matter_id = $2",
      [firmBody.tenantId, transferMatterId],
    );
    assert.ok(receiptAudit.rows.some((row) => row.event_type === "matter_handoff_received"));
    assert.equal((await asUser(firmPractitioner, () => ops.getMatter(transferMatterId))).status, 200);
    assert.equal((await asUser(inventor, () => ops.getMatter(transferMatterId))).status, 404);
  });

  await t.test("restricts legal-risk waivers, materiality approvals, and legal/fact overrides to unexpired jurisdiction-matched Verified Practitioners (tenant_owner and Mode A denied)", async () => {
    const firmBody = await asUser(firmOwner, async () => json(await ops.context()));
    const firmMatterId = state.firmMatterId!;
    assert.equal((await asUser(firmOwner, () => ops.grantMatterMember(firmMatterId, {
      userId: firmPractitioner.id, role: "practitioner_reviewer",
    }))).status, 201);
    assert.equal((await asUser(firmOwner, () => ops.grantMatterMember(firmMatterId, {
      userId: firmPractitionerIn.id, role: "practitioner_reviewer",
    }))).status, 201);

    const usExpiry = new Date(clock.getTime() + 5 * 24 * 3_600_000).toISOString();
    const usRegistration = await asUser(firmOwner, () => ops.registerPractitionerVerification({
      userId: firmPractitioner.id, jurisdiction: "US", registrationNumber: "US-PAT-12345",
      registerName: "USPTO Patent Practitioner Register",
      evidence: evidence("https://register.uspto.gov/synthetic/US-PAT-12345", clock.toISOString(), "us-prac"),
      expiresAt: usExpiry,
    }));
    assert.equal(usRegistration.status, 201);
    const usRegistrationBody = await json(usRegistration);
    assert.equal(usRegistrationBody.expiresAt, usExpiry);
    const storedEvidence = await adminDb.query(
      "SELECT evidence, jurisdiction, registration_number, expires_at FROM patent.practitioner_verifications WHERE verification_id = $1",
      [usRegistrationBody.verificationId],
    );
    assert.equal(storedEvidence.rows[0].jurisdiction, "US");
    assert.equal(storedEvidence.rows[0].registration_number, "US-PAT-12345");
    assert.equal(storedEvidence.rows[0].evidence.sourceUrl, "https://register.uspto.gov/synthetic/US-PAT-12345");
    assert.equal(storedEvidence.rows[0].evidence.snapshotSha256, sha256("us-prac"));

    const inRegistration = await asUser(firmOwner, () => ops.registerPractitionerVerification({
      userId: firmPractitionerIn.id, jurisdiction: "IN", registrationNumber: "IN-PAT-67890",
      registerName: "Indian Patent Agent Register",
      evidence: evidence("https://ipindia.gov.in/synthetic/IN-PAT-67890", clock.toISOString(), "in-prac"),
    }));
    assert.equal(inRegistration.status, 201);

    // Tenant owner may be registered but is excluded from exercising legal authority.
    const ownerRegistration = await asUser(firmOwner, () => ops.registerPractitionerVerification({
      userId: firmOwner.id, jurisdiction: "US", registrationNumber: "US-PAT-OWNER",
      registerName: "USPTO Patent Practitioner Register",
      evidence: evidence("https://register.uspto.gov/synthetic/OWNER", clock.toISOString(), "owner-prac"),
    }));
    assert.equal(ownerRegistration.status, 201);

    // Mode A user may be registered but remains excluded.
    const inventorRegistration = await asUser(inventor, () => ops.registerPractitionerVerification({
      userId: inventor.id, jurisdiction: "US", registrationNumber: "US-PAT-MODEA",
      registerName: "USPTO Patent Practitioner Register",
      evidence: evidence("https://register.uspto.gov/synthetic/MODEA", clock.toISOString(), "modea-prac"),
    }));
    assert.equal(inventorRegistration.status, 201);

    const nonAdmin = await asUser(firmSearcher, () => ops.registerPractitionerVerification({
      userId: firmSearcher.id, jurisdiction: "US", registrationNumber: "US-PAT-NOPE",
      registerName: "USPTO Patent Practitioner Register",
      evidence: evidence("https://register.uspto.gov/synthetic/NOPE", clock.toISOString(), "nope"),
    }));
    assert.equal(nonAdmin.status, 403);
    const badEvidence = await asUser(firmOwner, () => ops.registerPractitionerVerification({
      userId: firmPractitioner.id, jurisdiction: "US", registrationNumber: "US-PAT-BAD",
      registerName: "USPTO Patent Practitioner Register",
      evidence: { sourceUrl: "https://register.uspto.gov/x", checkedAt: clock.toISOString() } as any,
    }));
    assert.equal(badEvidence.status, 422);
    const tooLongExpiry = await asUser(firmOwner, () => ops.registerPractitionerVerification({
      userId: firmPractitioner.id, jurisdiction: "US", registrationNumber: "US-PAT-LONG",
      registerName: "USPTO Patent Practitioner Register",
      evidence: evidence("https://register.uspto.gov/x", clock.toISOString(), "long"),
      expiresAt: new Date(clock.getTime() + 400 * 24 * 3_600_000).toISOString(),
    }));
    assert.equal(tooLongExpiry.status, 422);

    const statusUs = await asUser(firmOwner, () => ops.practitionerStatus(firmPractitioner.id, "US"));
    assert.equal(statusUs.status, 200);
    const statusUsBody = await json(statusUs);
    assert.equal(statusUsBody.verified, true);
    assert.equal(statusUsBody.expired, false);
    assert.equal(statusUsBody.expiresAt, usExpiry);
    assert.equal(statusUsBody.evidence.sourceUrl, "https://register.uspto.gov/synthetic/US-PAT-12345");
    const statusUsWrongJurisdiction = await json(await asUser(firmOwner, () => ops.practitionerStatus(firmPractitioner.id, "IN")));
    assert.equal(statusUsWrongJurisdiction.verified, false);

    // Verified Practitioner can exercise all three authority actions in the matching jurisdiction.
    for (const actionType of ["legal_risk_soft_tier_waiver", "final_materiality_approval", "legal_fact_override"] as const) {
      const action = await asUser(firmPractitioner, () => ops.exercisePractitionerAuthority(firmMatterId, {
        actionType, jurisdiction: "US", reason: `synthetic ${actionType}`, details: { rule: "synthetic" },
      }));
      assert.equal(action.status, 201, actionType);
      assert.equal((await json(action)).actionType, actionType);
    }
    const actions = await asUser(firmPractitioner, () => ops.listAuthorityActions(firmMatterId));
    assert.equal(actions.status, 200);
    const actionRows = await json<Array<{ actionType: string; actorUserId: string; verificationId: string }>>(actions);
    assert.deepEqual(actionRows.map((row) => row.actionType).sort(), [
      "final_materiality_approval", "legal_fact_override", "legal_risk_soft_tier_waiver",
    ]);
    assert.ok(actionRows.every((row) => row.actorUserId === firmPractitioner.id && row.verificationId === usRegistrationBody.verificationId));

    const indiaAction = await asUser(firmPractitionerIn, () => ops.exercisePractitionerAuthority(firmMatterId, {
      actionType: "legal_risk_soft_tier_waiver", jurisdiction: "IN", reason: "India matched authority",
    }));
    assert.equal(indiaAction.status, 201);
    const indiaMismatch = await asUser(firmPractitionerIn, () => ops.exercisePractitionerAuthority(firmMatterId, {
      actionType: "legal_risk_soft_tier_waiver", jurisdiction: "US", reason: "wrong jurisdiction",
    }));
    assert.equal(indiaMismatch.status, 403);
    const usMismatch = await asUser(firmPractitioner, () => ops.exercisePractitionerAuthority(firmMatterId, {
      actionType: "legal_fact_override", jurisdiction: "IN", reason: "wrong jurisdiction",
    }));
    assert.equal(usMismatch.status, 403);
    const ownerDenied = await asUser(firmOwner, () => ops.exercisePractitionerAuthority(firmMatterId, {
      actionType: "legal_fact_override", jurisdiction: "US", reason: "owner cannot",
    }));
    assert.equal(ownerDenied.status, 403);
    const modeADenied = await asUser(inventor, () => ops.exercisePractitionerAuthority(state.personalMatterId!, {
      actionType: "legal_risk_soft_tier_waiver", jurisdiction: "US", reason: "Mode A cannot",
    }));
    assert.equal(modeADenied.status, 403);
    const unverifiedDenied = await asUser(firmAssociate, () => ops.exercisePractitionerAuthority(firmMatterId, {
      actionType: "legal_fact_override", jurisdiction: "US", reason: "unverified cannot",
    }));
    assert.equal(unverifiedDenied.status, 403);

    // Expiry revalidation via injectable clock, then renewal with a fresh stored evidence record.
    advance(6 * 24 * 3_600_000);
    const expiredStatus = await json(await asUser(firmOwner, () => ops.practitionerStatus(firmPractitioner.id, "US")));
    assert.equal(expiredStatus.verified, false);
    assert.equal(expiredStatus.expired, true);
    const expiredAction = await asUser(firmPractitioner, () => ops.exercisePractitionerAuthority(firmMatterId, {
      actionType: "legal_risk_soft_tier_waiver", jurisdiction: "US", reason: "expired must fail",
    }));
    assert.equal(expiredAction.status, 403);
    const renewed = await asUser(firmOwner, () => ops.registerPractitionerVerification({
      userId: firmPractitioner.id, jurisdiction: "US", registrationNumber: "US-PAT-12345",
      registerName: "USPTO Patent Practitioner Register",
      evidence: evidence("https://register.uspto.gov/synthetic/US-PAT-12345-revalidated", clock.toISOString(), "us-prac-renew"),
      expiresAt: new Date(clock.getTime() + 30 * 24 * 3_600_000).toISOString(),
    }));
    assert.equal(renewed.status, 201);
    const renewedStatus = await json(await asUser(firmOwner, () => ops.practitionerStatus(firmPractitioner.id, "US")));
    assert.equal(renewedStatus.verified, true);
    assert.equal(renewedStatus.expired, false);
    assert.equal(renewedStatus.evidence.sourceUrl, "https://register.uspto.gov/synthetic/US-PAT-12345-revalidated");
    const renewedAction = await asUser(firmPractitioner, () => ops.exercisePractitionerAuthority(firmMatterId, {
      actionType: "legal_fact_override", jurisdiction: "US", reason: "renewed authority",
    }));
    assert.equal(renewedAction.status, 201);
    await assert.rejects(adminDb.query("DELETE FROM patent.practitioner_authority_actions"));
    assert.ok(firmBody.tenantId);
  });

  await t.test("enforces regression walls on transferred handoffs, non-member practitioner authority and forged audit inserts", async () => {
    const firmBody = await asUser(firmOwner, async () => json(await ops.context()));

    // 1. Blocked target in destination firm cannot read the transferred handoff row via API or RLS.
    const transferRes = await asUser(inventor, () => ops.createMatter({ title: "Transferred walled handoff" }));
    assert.equal(transferRes.status, 201);
    const transferMatterId = (await json(transferRes)).matterId;
    const req = await asUser(inventor, () => ops.requestHandoff(transferMatterId, {
      targetOrgId: "org_firm_alpha", targetUserId: firmPractitioner.id, reason: "secret transfer reason",
    }));
    assert.equal(req.status, 201);
    const reqBody = await json(req);
    const decided = await asUser(inventor, () => ops.decideHandoff(reqBody.handoffId, {
      decision: "transfer", reason: "secret transfer approval",
    }));
    assert.equal(decided.status, 200);
    const decidedBody = await json(decided);
    assert.equal(decidedBody.resultMatterId, transferMatterId);
    const blocked = await asUser(firmOwner, () => ops.blockEthicalWall(transferMatterId, {
      blockedUserId: firmPractitioner.id, reason: "firm conflict after transfer",
    }));
    assert.equal(blocked.status, 201);
    assert.equal((await asUser(firmPractitioner, () => ops.getMatter(transferMatterId))).status, 404);
    const handoffsApi = await asUser(firmPractitioner, () => ops.listHandoffs());
    assert.equal(handoffsApi.status, 200);
    assert.deepEqual(
      (await json<Array<{ handoffId: string }>>(handoffsApi)).filter((row) => row.handoffId === reqBody.handoffId),
      [],
    );
    const directHandoff = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmPractitioner.id, now: now() }, async (client) => {
      return (await client.query("SELECT handoff_id, reason FROM patent.matter_handoffs WHERE matter_id = $1", [transferMatterId])).rows;
    });
    assert.deepEqual(directHandoff, []);

    // 2. Verified practitioner without a matter membership cannot exercise authority on that matter.
    const otherRes = await asUser(firmOwner, () => ops.createMatter({ title: "Unassigned firm matter" }));
    assert.equal(otherRes.status, 201);
    const otherMatterId = (await json(otherRes)).matterId;
    const crossAction = await asUser(firmPractitioner, () => ops.exercisePractitionerAuthority(otherMatterId, {
      actionType: "legal_fact_override", jurisdiction: "US", reason: "cross-matter override",
    }));
    assert.ok(crossAction.status === 403 || crossAction.status === 404, `unexpected status ${crossAction.status}`);
    const crossRows = await adminDb.query(
      "SELECT action_id FROM patent.practitioner_authority_actions WHERE matter_id = $1",
      [otherMatterId],
    );
    assert.deepEqual(crossRows.rows, []);

    // 3. Same-tenant non-member cannot directly forge audit events against another member's matter.
    await assert.rejects(
      withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmBystander.id, now: now() }, async (client) => {
        await client.query(
          `INSERT INTO patent.audit_events
             (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
           VALUES (gen_random_uuid(), $1, $2, $3, 'forged_compliance_event', NULL, 'forged reason', '{}'::jsonb, $4)`,
          [firmBody.tenantId, state.firmMatterId!, firmBystander.id, now().toISOString()],
        );
      }),
      /row-level security|violates/i,
    );
    const forged = await adminDb.query(
      "SELECT event_id FROM patent.audit_events WHERE event_type = 'forged_compliance_event'",
    );
    assert.deepEqual(forged.rows, []);
    const legitimateMemberInsert = await withRuntimeRole(
      web, { tenantId: firmBody.tenantId, userId: firmOwner.id, now: now() }, async (client) => {
        await client.query(
          `INSERT INTO patent.audit_events
             (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
           VALUES (gen_random_uuid(), $1, $2, $3, 'member_audit_check', NULL, 'member allowed', '{}'::jsonb, $4)`,
          [firmBody.tenantId, state.firmMatterId!, firmOwner.id, now().toISOString()],
        );
      },
    );
    assert.equal(legitimateMemberInsert, undefined);
  });

  await t.test("denies blocked Org Admins walled-matter authority, handoff, attestation and break-glass records until an active Break-Glass Session", async () => {
    const firmBody = await asUser(firmOwner, async () => json(await ops.context()));
    const firmMatterId = state.firmMatterId!;

    // Blocked admin cannot read walled-matter authority, attestation, break-glass or block records directly.
    const hidden = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      const authority = (await client.query("SELECT action_id FROM patent.practitioner_authority_actions WHERE matter_id = $1", [firmMatterId])).rows;
      const attestations = (await client.query("SELECT attestation_id FROM patent.client_authority_attestations WHERE matter_id = $1", [firmMatterId])).rows;
      const sessions = (await client.query("SELECT session_id FROM patent.break_glass_sessions WHERE matter_id = $1", [firmMatterId])).rows;
      const approvals = (await client.query("SELECT approval_id FROM patent.break_glass_approvals")).rows;
      const blocks = (await client.query("SELECT block_id FROM patent.ethical_wall_blocks WHERE matter_id = $1", [firmMatterId])).rows;
      return { authority, attestations, sessions, approvals, blocks };
    });
    assert.deepEqual(hidden, { authority: [], attestations: [], sessions: [], approvals: [], blocks: [] });

    const blockedAuthorityApi = await asUser(firmAdmin, () => ops.listAuthorityActions(firmMatterId));
    assert.equal(blockedAuthorityApi.status, 200);
    assert.deepEqual(await json(blockedAuthorityApi), []);

    // A same-tenant ordinary org member with no matter_members grant sees no matter-scoped
    // break-glass or attestation records, directly or through operations.
    const bystanderContext = await asUser(firmBystander, async () => json(await ops.context()));
    assert.equal(bystanderContext.tenantId, firmBody.tenantId);
    assert.equal(bystanderContext.orgRole, "member");
    const bystanderDirect = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmBystander.id, now: now() }, async (client) => {
      const matters = (await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [firmMatterId])).rows;
      const authority = (await client.query("SELECT action_id FROM patent.practitioner_authority_actions")).rows;
      const attestations = (await client.query("SELECT attestation_id, matter_id FROM patent.client_authority_attestations")).rows;
      const sessions = (await client.query("SELECT session_id, matter_id, reason FROM patent.break_glass_sessions")).rows;
      const approvals = (await client.query("SELECT approval_id, session_id FROM patent.break_glass_approvals")).rows;
      const blocks = (await client.query("SELECT block_id FROM patent.ethical_wall_blocks")).rows;
      return { matters, authority, attestations, sessions, approvals, blocks };
    });
    assert.deepEqual(bystanderDirect, { matters: [], authority: [], attestations: [], sessions: [], approvals: [], blocks: [] });
    assert.equal((await asUser(firmBystander, () => ops.getMatter(firmMatterId))).status, 404);
    const bystanderAuthority = await asUser(firmBystander, () => ops.listAuthorityActions(firmMatterId));
    assert.equal(bystanderAuthority.status, 200);
    assert.deepEqual(await json(bystanderAuthority), []);
    const bystanderHandoffs = await asUser(firmBystander, () => ops.listHandoffs());
    assert.equal(bystanderHandoffs.status, 200);
    assert.deepEqual(await json(bystanderHandoffs), []);
    assert.equal((await asUser(firmBystander, () => ops.listMatterMembers(firmMatterId))).status, 403);
    const existingSession = await adminDb.query(
      "SELECT session_id FROM patent.break_glass_sessions WHERE matter_id = $1 ORDER BY created_at LIMIT 1",
      [firmMatterId],
    );
    assert.ok(existingSession.rows[0]?.session_id);
    assert.equal((await asUser(firmBystander, () => ops.approveBreakGlass(existingSession.rows[0].session_id))).status, 403);

    // Handoff reasons are hidden from a blocked Org Admin target via both API and direct runtime queries.
    const handoffMatter = await asUser(inventor, () => ops.createMatter({ title: "Walled handoff matter" }));
    assert.equal(handoffMatter.status, 201);
    const handoffMatterId = (await json(handoffMatter)).matterId;
    const handoffRequested = await asUser(inventor, () => ops.requestHandoff(handoffMatterId, {
      targetOrgId: "org_firm_alpha", targetUserId: firmAdmin.id, reason: "secret walled handoff strategy",
    }));
    assert.equal(handoffRequested.status, 201);
    const handoffBody = await json(handoffRequested);
    const visibleHandoffs = await asUser(firmAdmin, () => ops.listHandoffs());
    assert.equal(visibleHandoffs.status, 200);
    assert.ok((await json<Array<{ handoffId: string }>>(visibleHandoffs)).some((row) => row.handoffId === handoffBody.handoffId));

    const blockedHandoff = await asUser(inventor, () => ops.blockEthicalWall(handoffMatterId, {
      blockedUserId: firmAdmin.id, reason: "conflict on handoff matter",
    }));
    assert.equal(blockedHandoff.status, 201);
    const hiddenHandoffs = await asUser(firmAdmin, () => ops.listHandoffs());
    assert.equal(hiddenHandoffs.status, 200);
    assert.deepEqual(
      (await json<Array<{ handoffId: string }>>(hiddenHandoffs)).filter((row) => row.handoffId === handoffBody.handoffId),
      [],
    );
    const directHandoffs = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      return (await client.query("SELECT handoff_id FROM patent.matter_handoffs WHERE matter_id = $1", [handoffMatterId])).rows;
    });
    assert.deepEqual(directHandoffs, []);

    // An active Break-Glass Session restores access to all walled-matter records only while active.
    const request = await asUser(firmOwner, () => ops.requestBreakGlass(firmMatterId, {
      subjectUserId: firmAdmin.id, reason: "regression active-window review", hours: 4,
    }));
    assert.equal(request.status, 201);
    const session = await json(request);
    assert.deepEqual(await json(await asUser(firmAdmin, () => ops.listAuthorityActions(firmMatterId))), []);
    assert.equal((await asUser(firmOwner, () => ops.approveBreakGlass(session.sessionId))).status, 201);
    assert.deepEqual(await json(await asUser(firmAdmin, () => ops.listAuthorityActions(firmMatterId))), []);
    assert.equal((await asUser(firmAssociate, () => ops.approveBreakGlass(session.sessionId))).status, 201);

    const duringActive = await json<Array<{ actionType: string }>>(await asUser(firmAdmin, () => ops.listAuthorityActions(firmMatterId)));
    assert.ok(duringActive.length >= 3);
    const activeRecords = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      const attestations = (await client.query("SELECT attestation_id FROM patent.client_authority_attestations WHERE matter_id = $1", [firmMatterId])).rows;
      const sessions = (await client.query("SELECT session_id FROM patent.break_glass_sessions WHERE matter_id = $1", [firmMatterId])).rows;
      const blocks = (await client.query("SELECT block_id FROM patent.ethical_wall_blocks WHERE matter_id = $1", [firmMatterId])).rows;
      return { attestations, sessions, blocks };
    });
    assert.ok(activeRecords.attestations.length > 0);
    assert.ok(activeRecords.sessions.length > 0);
    assert.ok(activeRecords.blocks.length > 0);

    advance(4 * 3_600_000 + 1_000);
    assert.deepEqual(await json(await asUser(firmAdmin, () => ops.listAuthorityActions(firmMatterId))), []);
    const afterExpiry = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      const authority = (await client.query("SELECT action_id FROM patent.practitioner_authority_actions WHERE matter_id = $1", [firmMatterId])).rows;
      const attestations = (await client.query("SELECT attestation_id FROM patent.client_authority_attestations WHERE matter_id = $1", [firmMatterId])).rows;
      const sessions = (await client.query("SELECT session_id FROM patent.break_glass_sessions WHERE matter_id = $1", [firmMatterId])).rows;
      const approvals = (await client.query("SELECT approval_id FROM patent.break_glass_approvals")).rows;
      const blocks = (await client.query("SELECT block_id FROM patent.ethical_wall_blocks WHERE matter_id = $1", [firmMatterId])).rows;
      return { authority, attestations, sessions, approvals, blocks };
    });
    assert.deepEqual(afterExpiry, { authority: [], attestations: [], sessions: [], approvals: [], blocks: [] });

    // Spoofing the former internal wall-evaluation GUC must not disable the wall.
    const spoofed = await withRuntimeRole(web, { tenantId: firmBody.tenantId, userId: firmAdmin.id, now: now() }, async (client) => {
      await client.query("SELECT set_config('app.wall_eval', 'on', true)");
      const setting = (await client.query("SELECT current_setting('app.wall_eval', true) AS value")).rows[0].value;
      const matters = (await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [firmMatterId])).rows;
      const authority = (await client.query("SELECT action_id FROM patent.practitioner_authority_actions WHERE matter_id = $1", [firmMatterId])).rows;
      const attestations = (await client.query("SELECT attestation_id FROM patent.client_authority_attestations WHERE matter_id = $1", [firmMatterId])).rows;
      const sessions = (await client.query("SELECT session_id FROM patent.break_glass_sessions WHERE matter_id = $1", [firmMatterId])).rows;
      const approvals = (await client.query("SELECT approval_id FROM patent.break_glass_approvals")).rows;
      const blocks = (await client.query("SELECT block_id FROM patent.ethical_wall_blocks WHERE matter_id = $1", [firmMatterId])).rows;
      const handoffs = (await client.query("SELECT handoff_id FROM patent.matter_handoffs")).rows;
      const uploads = (await client.query("SELECT upload_id FROM patent.matter_uploads WHERE matter_id = $1", [firmMatterId])).rows;
      const denied = (await client.query(
        "SELECT patent.ethical_wall_denied($1, $2, $3) AS denied",
        [firmBody.tenantId, firmMatterId, firmAdmin.id],
      )).rows[0].denied;
      return { setting, matters, authority, attestations, sessions, approvals, blocks, handoffs, uploads, denied };
    });
    assert.deepEqual(spoofed, {
      setting: "on", matters: [], authority: [], attestations: [], sessions: [],
      approvals: [], blocks: [], handoffs: [], uploads: [], denied: true,
    });
  });
});
