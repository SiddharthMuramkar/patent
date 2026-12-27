import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import type { UserIdentity } from "../src/access";
import {
  canonicalScrubbedPayload,
  makeSearchGovernanceOperations,
  makeSearchSandboxOperations,
  manualInpassLookup,
  scrubSearchQuery,
  scrubbedPayloadSha256,
  searchEndpoints,
  searchSandboxScope,
  verifySearchSessionToken,
} from "../src/search-sandbox";
import { makeTenancyOperations } from "../src/tenancy";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};
const secret = "synthetic-search-session-secret-0123456789";

async function json<T = Record<string, any>>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}

test("air-gapped search sandbox: role grants, scrubber, approval/export gates, PAYG block and TTL hold", { timeout: 120_000 }, async (t) => {
  const url = adminUrl();
  const name = `patent_search_test_${randomUUID().replaceAll("-", "")}`;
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
  const worker = new Pool({ connectionString: dsn("patent_worker"), ssl: false });
  const search = new Pool({ connectionString: dsn("search_worker"), ssl: false });
  const drafting = new Pool({ connectionString: dsn("drafting_worker"), ssl: false });
  t.after(async () => {
    await Promise.allSettled([search.end(), drafting.end(), worker.end(), web.end(), schema.end()]);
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

  let clock = new Date("2026-03-02T12:00:00.000Z");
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
  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const searchOps = makeSearchSandboxOperations(search, { now, sessionSecret: secret });
  const governance = makeSearchGovernanceOperations(web, readIdentity, { now });

  const inventor: UserIdentity & { id: string } = {
    id: "user_search_inventor", email: "inventor@search.example.test", emailVerified: true,
  };

  await t.test("enforces search/drafting role grant isolation and separate search session scopes", async () => {
    const roles = await schema.query(
      `SELECT rolname, rolbypassrls FROM pg_roles
        WHERE rolname IN ('search_worker', 'drafting_worker', 'patent_web', 'patent_worker')
        ORDER BY rolname`,
    );
    assert.deepEqual(roles.rows, [
      { rolname: "drafting_worker", rolbypassrls: false },
      { rolname: "patent_web", rolbypassrls: false },
      { rolname: "patent_worker", rolbypassrls: false },
      { rolname: "search_worker", rolbypassrls: false },
    ]);
    const grants = await schema.query(
      `SELECT
         has_schema_privilege('search_worker', 'patent', 'USAGE') AS sw_patent_usage,
         has_table_privilege('search_worker', 'patent.matters', 'SELECT') AS sw_matters,
         has_table_privilege('search_worker', 'patent.revisions', 'SELECT') AS sw_revisions,
         has_table_privilege('search_worker', 'patent.ids_references', 'SELECT') AS sw_ids,
         has_schema_privilege('search_worker', 'search', 'USAGE') AS sw_search_usage,
         has_table_privilege('search_worker', 'search.search_queries', 'SELECT') AS sw_queries,
         has_table_privilege('search_worker', 'search.search_hits', 'DELETE') AS sw_hit_delete,
         has_schema_privilege('patent_web', 'search', 'USAGE') AS web_search_usage,
         has_schema_privilege('patent_worker', 'search', 'USAGE') AS worker_search_usage,
         has_schema_privilege('drafting_worker', 'search', 'USAGE') AS drafting_search_usage,
         has_table_privilege('patent_web', 'search.search_queries', 'SELECT') AS web_queries,
         has_table_privilege('patent_worker', 'search.search_hits', 'SELECT') AS worker_hits,
         has_table_privilege('drafting_worker', 'search.search_queries', 'SELECT') AS drafting_queries`,
    );
    assert.deepEqual(grants.rows, [{
      sw_patent_usage: false, sw_matters: false, sw_revisions: false, sw_ids: false,
      sw_search_usage: true, sw_queries: true, sw_hit_delete: false,
      web_search_usage: false, worker_search_usage: false, drafting_search_usage: false,
      web_queries: false, worker_hits: false, drafting_queries: false,
    }]);
    await assert.rejects(() => search.query("SELECT count(*) FROM patent.matters"), { code: "42501" });
    await assert.rejects(() => web.query("SELECT count(*) FROM search.search_queries"), { code: "42501" });
    await assert.rejects(() => worker.query("SELECT count(*) FROM search.search_hits"), { code: "42501" });
    await assert.rejects(() => drafting.query("SELECT count(*) FROM search.search_queries"), { code: "42501" });
    const crossSchema = await schema.query(
      `SELECT count(*)::int AS n FROM pg_constraint c
         JOIN pg_class src ON src.oid = c.conrelid
         JOIN pg_namespace sn ON sn.oid = src.relnamespace
         JOIN pg_class dst ON dst.oid = c.confrelid
         JOIN pg_namespace dn ON dn.oid = dst.relnamespace
        WHERE sn.nspname = 'search' AND dn.nspname = 'patent'::name`,
    );
    assert.equal(crossSchema.rows[0].n, 0);
    void searchSandboxScope;

    await asUser(inventor, async () => {
      const created = await tenancy.createMatter({ title: "Synthetic search matter" });
      assert.equal(created.status, 201);
    });
    const context = await asUser(inventor, async () => json(await tenancy.context()));
    const matter = await asUser(inventor, async () => json(await tenancy.listMatters()));
    assert.equal(matter.length, 1);
    const session = await searchOps.issueSession({
      tenantId: context.tenantId, actorUserId: inventor.id, matterId: matter[0].matterId,
    });
    assert.equal(session.status, 201);
    const issued = await json<{ token: string; scope: string }>(session);
    assert.equal(issued.scope, "search_sandbox");
    const claims = verifySearchSessionToken(issued.token, secret, now());
    assert.ok(claims);
    assert.equal(claims?.scope, "search_sandbox");

    // A drafting-scoped token is rejected even if signed with the same secret.
    const forgedPayload = Buffer.from(JSON.stringify({ ...claims, scope: "drafting" })).toString("base64url");
    const forgedSignature = createHmac("sha256", secret).update(forgedPayload).digest("base64url");
    assert.equal(verifySearchSessionToken(`${forgedPayload}.${forgedSignature}`, secret, now()), null);
    const rejected = await searchOps.createQuery(`${forgedPayload}.${forgedSignature}`, { keywords: ["battery"] });
    assert.equal(rejected.status, 401);

    // Drafting GUCs do not expose search rows; only search-scoped GUCs do.
    const draftScopeRows = await web.query("SELECT query_id FROM search.search_queries").catch(() => null);
    assert.equal(draftScopeRows, null);
    const unscoped = await search.query("SELECT query_id FROM search.search_queries");
    assert.deepEqual(unscoped.rows, []);
    const createdQuery = await searchOps.createQuery(issued.token, { keywords: ["solid state battery separator"] });
    assert.equal(createdQuery.status, 201);
    const stillUnscoped = await search.query("SELECT query_id FROM search.search_queries");
    assert.deepEqual(stillUnscoped.rows, []);
    const client = await search.connect();
    try {
      await client.query("BEGIN");
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)",
        [context.tenantId, inventor.id],
      );
      assert.deepEqual((await client.query("SELECT query_id FROM search.search_queries")).rows, []);
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }
  });

  let sessionToken = "";
  let matterId = "";
  let tenantId = "";
  let refreshSession: () => Promise<void> = async () => {};

  await t.test("scrubber permits generic terms/classifications and rejects claims, names, PII, codenames and parameters", async () => {
    await asUser(inventor, async () => {
      const context = await json(await tenancy.context());
      tenantId = context.tenantId;
      const matters = await json<Array<{ matterId: string }>>(await tenancy.listMatters());
      matterId = matters[0].matterId;
    });
    const session = await searchOps.issueSession({
      tenantId, actorUserId: inventor.id, matterId,
    });
    sessionToken = (await json<{ token: string }>(session)).token;
    refreshSession = async () => {
      const refreshed = await searchOps.issueSession({ tenantId, actorUserId: inventor.id, matterId });
      sessionToken = (await json<{ token: string }>(refreshed)).token;
    };

    const valid = scrubSearchQuery({
      keywords: ["solid state electrolyte", "separator"],
      cpc: ["H01M 10/0525"],
      ipc: ["H01M10/0525"],
      publicTerms: ["NIST thermocouple reference tables"],
    });
    assert.equal(valid.ok, true);
    if (!valid.ok) return;
    assert.deepEqual(valid.payload.cpc, ["H01M10/0525"]);
    assert.deepEqual(valid.payload.ipc, ["H01M10/0525"]);
    const reordered = scrubSearchQuery({
      publicTerms: ["NIST thermocouple reference tables"],
      ipc: ["H01M10/0525"],
      keywords: ["separator", "solid state electrolyte"],
      cpc: ["H01M10/0525"],
    });
    assert.equal(reordered.ok, true);
    if (reordered.ok) {
      assert.equal(reordered.payloadSha256, valid.payloadSha256);
      assert.equal(canonicalScrubbedPayload(reordered.payload), canonicalScrubbedPayload(valid.payload));
      assert.equal(scrubbedPayloadSha256(valid.payload), valid.payloadSha256);
    }

    const rejects: Array<[unknown, string]> = [
      [{ keywords: ["A method comprising: receiving a signal wherein the step uses a processor"] }, "claim_text"],
      [{ keywords: ["claim 1"] }, "claim_text"],
      [{ keywords: ["Jane Doe"] }, "inventor_or_company_name"],
      [{ keywords: ["Acme Corporation"] }, "inventor_or_company_name"],
      [{ keywords: ["jane@example.test"] }, "pii"],
      [{ keywords: ["123-45-6789"] }, "pii"],
      [{ keywords: ["Project Bluebird"] }, "codename"],
      [{ keywords: ["operating temperature 72.5"] }, "unpublished_parameter"],
      [{ keywords: ["threshold 4.2 bar"] }, "unpublished_parameter"],
      [{ threshold: 42 }, "unpublished_parameter"],
      [{ inventor: "Jane Doe" }, "inventor_or_company_name"],
      [{ cpc: ["NOT-A-CPC"] }, "invalid_cpc"],
      [{ keywords: [] }, "empty_query"],
    ];
    for (const [input, code] of rejects) {
      const result = scrubSearchQuery(input);
      assert.equal(result.ok, false, JSON.stringify(input));
      if (!result.ok) assert.equal(result.code, code, JSON.stringify(input));
    }
    const rejected = await searchOps.createQuery(sessionToken, { keywords: ["Jane Doe"] });
    assert.equal(rejected.status, 422);
    const body = await json(rejected);
    assert.equal(body.code, "inventor_or_company_name");
  });

  await t.test("requires explicit payload/endpoint/residency approval, blocks api.parallel.ai PAYG and gates EU export", async () => {
    const queryResponse = await searchOps.createQuery(sessionToken, {
      keywords: ["solid state electrolyte separator"],
      cpc: ["H01M 10/0525"],
    });
    assert.equal(queryResponse.status, 201);
    const query = await json<{ queryId: string; payloadSha256: string }>(queryResponse);

    const missing = await searchOps.approveDispatch(sessionToken, query.queryId, {
      provider: "uspto_odp",
      endpoint: searchEndpoints.usptoOdpSearch,
      residency: "US",
    });
    assert.equal(missing.status, 422);
    assert.equal((await json(missing)).code, "explicit_approval_required");

    const wrongResidency = await searchOps.approveDispatch(sessionToken, query.queryId, {
      provider: "uspto_odp",
      endpoint: searchEndpoints.usptoOdpSearch,
      residency: "EU",
      approvePayload: true, approveEndpoint: true, approveResidency: true,
    });
    assert.equal(wrongResidency.status, 422);

    const payg = await searchOps.approveDispatch(sessionToken, query.queryId, {
      provider: "parallel_payg",
      endpoint: "https://api.parallel.ai/v1/search",
      residency: "US",
      approvePayload: true, approveEndpoint: true, approveResidency: true,
    });
    assert.equal(payg.status, 403);
    assert.equal((await json(payg)).code, "parallel_payg_blocked");

    const paygViaEndpoint = await searchOps.approveDispatch(sessionToken, query.queryId, {
      provider: "eu_parallel_search",
      endpoint: "https://api.parallel.ai/v1/search",
      residency: "EU",
      mode: "turbo",
      approvePayload: true, approveEndpoint: true, approveResidency: true,
    });
    assert.equal(paygViaEndpoint.status, 403);

    const badMode = await searchOps.approveDispatch(sessionToken, query.queryId, {
      provider: "eu_parallel_search",
      endpoint: searchEndpoints.euParallelSearch,
      residency: "EU",
      mode: "advanced",
      approvePayload: true, approveEndpoint: true, approveResidency: true,
    });
    assert.equal(badMode.status, 422);

    const goodPublic = await searchOps.approveDispatch(sessionToken, query.queryId, {
      provider: "uspto_odp",
      endpoint: searchEndpoints.usptoOdpSearch,
      residency: "US",
      approvePayload: true, approveEndpoint: true, approveResidency: true,
    });
    assert.equal(goodPublic.status, 201);
    const approval = await json<{ approvalId: string; payloadSha256: string; exportClearance: string }>(goodPublic);
    assert.equal(approval.payloadSha256, query.payloadSha256);
    assert.equal(approval.exportClearance, "not_required");
    const stored = await schema.query(
      `SELECT payload_approved, endpoint_approved, residency_approved, approved_by_user_id
         FROM search.search_dispatch_approvals WHERE approval_id = $1`,
      [approval.approvalId],
    );
    assert.deepEqual(stored.rows, [{
      payload_approved: true, endpoint_approved: true, residency_approved: true,
      approved_by_user_id: inventor.id,
    }]);

    // EU Parallel is blocked for an unverified US-origin matter (fail-closed).
    const euQuery = await json<{ queryId: string }>(await searchOps.createQuery(sessionToken, {
      keywords: ["thermoelectric cooling"],
    }));
    const blocked = await searchOps.approveDispatch(sessionToken, euQuery.queryId, {
      provider: "eu_parallel_search",
      endpoint: searchEndpoints.euParallelSearch,
      residency: "EU",
      mode: "turbo",
      approvePayload: true, approveEndpoint: true, approveResidency: true,
    });
    assert.equal(blocked.status, 403);
    assert.equal((await json(blocked)).code, "us_eu_export_blocked");

    // Public indication clears the US-origin export gate.
    const published = await asUser(inventor, () => governance.setExportPosture(matterId, {
      originJurisdiction: "US", matterJurisdiction: "US",
      published: true, publicationReference: "US 2026/000123 A1",
    }));
    assert.equal(published.status, 200);
    const publishedApproval = await searchOps.approveDispatch(sessionToken, euQuery.queryId, {
      provider: "eu_parallel_search",
      endpoint: searchEndpoints.euParallelSearch,
      residency: "EU",
      mode: "turbo",
      approvePayload: true, approveEndpoint: true, approveResidency: true,
      options: { maxResults: 5 },
    });
    assert.equal(publishedApproval.status, 201);
    const publishedBody = await json<{ exportClearance: string }>(publishedApproval);
    assert.equal(publishedBody.exportClearance, "publication");

    // FFL clearance also clears the gate, and Extract permits fast mode only.
    const fflPosture = await asUser(inventor, () => governance.setExportPosture(matterId, {
      originJurisdiction: "US", matterJurisdiction: "US",
      published: false, fflCleared: true,
      fflEvidence: { license: "SYNTHETIC-FFL-2026-01" },
    }));
    assert.equal(fflPosture.status, 200);
    const extractQuery = await json<{ queryId: string }>(await searchOps.createQuery(sessionToken, {
      keywords: ["synthetic cooling fin"],
    }));
    const badExtract = await searchOps.approveDispatch(sessionToken, extractQuery.queryId, {
      provider: "eu_parallel_extract",
      endpoint: searchEndpoints.euParallelExtract,
      residency: "EU",
      mode: "advanced",
      approvePayload: true, approveEndpoint: true, approveResidency: true,
      options: { urls: ["https://example.test/article"] },
    });
    assert.equal(badExtract.status, 422);
    const fflApproval = await searchOps.approveDispatch(sessionToken, extractQuery.queryId, {
      provider: "eu_parallel_extract",
      endpoint: searchEndpoints.euParallelExtract,
      residency: "EU",
      mode: "fast",
      approvePayload: true, approveEndpoint: true, approveResidency: true,
      options: { urls: ["https://example.test/article"] },
    });
    assert.equal(fflApproval.status, 201);
    assert.equal((await json(fflApproval)).exportClearance, "ffl_clearance");

    const manual = await searchOps.requestManualInpass(sessionToken, { query: "synthetic cooling" });
    assert.equal(manual.status, 200);
    const manualBody = await json(manual);
    assert.equal(manualBody.mode, "manual_only");
    assert.equal(manualBody.automatedDispatch, false);
    assert.equal((await searchOps.requestManualInpass(sessionToken, { automated: true })).status, 403);
    assert.equal(manualInpassLookup("x").automatedDispatch, false);
  });

  let hitApprovalId = "";
  await t.test("auto-purges raw search hits after 90 days, paused while a Litigation Hold is active", async () => {
    const query = await json<{ queryId: string }>(await searchOps.createQuery(sessionToken, {
      keywords: ["synthetic electrode coating"],
    }));
    const approvalResponse = await searchOps.approveDispatch(sessionToken, query.queryId, {
      provider: "uspto_odp",
      endpoint: searchEndpoints.usptoOdpSearch,
      residency: "US",
      approvePayload: true, approveEndpoint: true, approveResidency: true,
    });
    assert.equal(approvalResponse.status, 201);
    hitApprovalId = (await json<{ approvalId: string }>(approvalResponse)).approvalId;
    const run = await searchOps.recordRun(sessionToken, hitApprovalId, {
      status: "succeeded",
      requestUnits: 1,
      responseBytes: 512,
      hits: [{
        publicationNumber: "US-10123456-B2",
        familyId: "FAM-SYNTH-1",
        title: "Synthetic coated electrode",
        sourceUrl: "https://patents.example.test/US-10123456-B2",
        rawPayload: { title: "Synthetic coated electrode", secretRawExcerpt: "transient raw search hit" },
      }],
    });
    assert.equal(run.status, 201);
    const runBody = await json<{ expiresAt: string }>(run);
    assert.equal(new Date(runBody.expiresAt).getTime(), clock.getTime() + 90 * 24 * 3600 * 1000);
    assert.equal((await json<unknown[]>(await searchOps.listHits(sessionToken))).length, 1);

    advance(89 * 24 * 3600 * 1000);
    await refreshSession();
    assert.equal((await json<{ purged: number }>(await searchOps.purgeExpiredHits())).purged, 0);
    assert.equal((await json<unknown[]>(await searchOps.listHits(sessionToken))).length, 1);

    const holdResponse = await asUser(inventor, () => governance.setLitigationHold(matterId, {
      reason: "Synthetic litigation hold for search TTL test",
    }));
    assert.equal(holdResponse.status, 201);
    const hold = await json<{ holdId: string }>(holdResponse);
    advance(2 * 24 * 3600 * 1000);
    await refreshSession();
    assert.equal((await json<{ purged: number }>(await searchOps.purgeExpiredHits())).purged, 0);
    assert.equal((await json<unknown[]>(await searchOps.listHits(sessionToken))).length, 1);

    const release = await asUser(inventor, () => governance.releaseLitigationHold(hold.holdId, {
      reason: "Synthetic hold release",
    }));
    assert.equal(release.status, 200);
    await refreshSession();
    assert.equal((await json<{ purged: number }>(await searchOps.purgeExpiredHits())).purged, 1);
    assert.equal((await json<unknown[]>(await searchOps.listHits(sessionToken))).length, 0);
  });
});
