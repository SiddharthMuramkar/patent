import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { Pool } from "pg";
import { test } from "node:test";
import type { UserIdentity } from "../src/access";
import {
  complianceBootstrapDocuments,
  complianceBootstrapExpiresAt,
  complianceBootstrapVersion,
  makeComplianceBootstrapOperations,
  securityContactEmail,
} from "../src/compliance-bootstrap";
import {
  makeReleaseGateOperations,
  validateStructuredEvalSummary,
  zdrGuard,
} from "../src/release-gate";
import { makeTenancyOperations } from "../src/tenancy";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};

const zdrHeaders = {
  "x-vercel-ai-gateway-zdr": "standard-audited",
  "x-vercel-ai-gateway-region": "us",
  "content-type": "application/json",
};

const catalogPayload = {
  data: [
    { id: "openai/gpt-4.1", has_zdr: true, provider: "openai", inference_region: "us" },
    { id: "anthropic/claude-sonnet-4.5", has_zdr: true, provider: "anthropic", inference_region: "us" },
    { id: "anthropic/claude-opus-4.5", has_zdr: false, provider: "anthropic", inference_region: "us" },
  ],
};

const validEvalSummary = (overrides: Record<string, unknown> = {}) => ({
  structuredOnly: true,
  deterministic: true,
  bandAgreement: 100,
  falsePasses: 0,
  falseBlocks: 0,
  awaitingHumanExpected: 1,
  awaitingHumanObserved: 1,
  ruleVersion: "rubric-2026-01",
  ...overrides,
});

test("Phase 1 compliance bootstrap, live ZDR verification and fail-closed real-data unlock gate", { timeout: 120_000 }, async (t) => {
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
  const schema = new Pool({ connectionString: dsn("patent_schema"), ssl: false });
  const web = new Pool({ connectionString: dsn("patent_web"), ssl: false });
  t.after(async () => {
    await Promise.allSettled([web.end(), schema.end()]);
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

  let clock = new Date("2026-03-01T01:00:00.000Z");
  const now = () => clock;
  const advanceTo = (iso: string) => {
    clock = new Date(iso);
  };
  const identities = new Map<string, UserIdentity | null>();
  let currentKey = "";
  const readIdentity = async () => identities.get(currentKey) ?? null;
  const asUser = async <T>(key: string, identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentKey = key;
    identities.set(key, identity);
    return run();
  };
  const owner: UserIdentity & { id: string } = {
    id: "user_gate_owner",
    email: "gate-owner@example.test",
    emailVerified: true,
  };
  const unverified: UserIdentity = {
    id: "user_gate_unverified",
    email: "gate-unverified@example.test",
    emailVerified: false,
  };
  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const bootstrap = makeComplianceBootstrapOperations(web, readIdentity, { now });
  type FetchCall = { url: string; init?: RequestInit };
  const fetchCalls: FetchCall[] = [];
  let fetchBehavior: (url: string, init?: RequestInit) => Promise<Response> = async () =>
    new Response(JSON.stringify(catalogPayload), { status: 200, headers: zdrHeaders });
  const fetchFn = async (input: string, init?: RequestInit) => {
    fetchCalls.push({ url: input, init });
    return fetchBehavior(input, init);
  };
  const isOperatorEmail = (email: string) => email === owner.email;
  const zdrBaseUrl = "https://gateway.patent-studio.example/v1";
  const gate = makeReleaseGateOperations(web, readIdentity, { now, fetchFn, operatorPool: schema, isOperatorEmail, zdrBaseUrl });
  const webOnlyGate = makeReleaseGateOperations(web, readIdentity, { now, fetchFn, isOperatorEmail, zdrBaseUrl });

  await asUser("owner", owner, async () => {
    assert.equal((await tenancy.context()).status, 200);
  });

  await t.test("serves versioned compliance bootstrap pages, records and version-pinned acceptance tracking", async () => {
    const publicResponse = await makeComplianceBootstrapOperations(web, async () => null, { now }).publicRecords();
    assert.equal(publicResponse.status, 200);
    assert.equal(publicResponse.headers.get("cache-control"), "private, no-store");
    const publicBody = await publicResponse.json();
    assert.equal(publicBody.version, complianceBootstrapVersion);
    assert.equal(publicBody.complete, true);
    assert.equal(publicBody.records.length, 7);
    assert.deepEqual(new Set(publicBody.requiredKeys), new Set([
      "terms", "privacy", "dpa", "subprocessors", "security", "upl", "security_contact",
    ]));
    assert.deepEqual(publicBody.reasons, []);
    for (const key of ["terms", "privacy", "dpa", "subprocessors", "security", "upl", "security_contact"] as const) {
      assert.ok(complianceBootstrapDocuments[key].title.length > 0);
      assert.ok(publicBody.records.some((record: { recordKey: string }) => record.recordKey === key));
    }
    assert.match(complianceBootstrapDocuments.terms.sections.map((s) => s.body).join(" "), /35 U\.S\.C\. §33/);
    assert.match(complianceBootstrapDocuments.terms.sections.map((s) => s.body).join(" "), /ABA Formal Opinion 512/);
    assert.match(complianceBootstrapDocuments.privacy.sections.map((s) => s.body).join(" "), /United States only/);
    assert.match(complianceBootstrapDocuments.privacy.sections.map((s) => s.body).join(" "), /Zero Data Retention/);
    assert.match(complianceBootstrapDocuments.dpa.sections.map((s) => s.body).join(" "), /ABA Formal Opinion 512/);
    assert.match(complianceBootstrapDocuments.security.sections.map((s) => s.body).join(" "), /has_zdr=false/);
    assert.match(complianceBootstrapDocuments.security.sections.map((s) => s.body).join(" "), /content-free|Content-free/i);
    assert.equal(complianceBootstrapDocuments.security.contact, securityContactEmail);
    assert.ok(complianceBootstrapDocuments.subprocessors.subprocessors?.some((item) => item.name === "Vercel"));
    assert.match(complianceBootstrapDocuments.upl.sections.map((s) => s.body).join(" "), /Patents Act §§129\/132/);
    for (const page of ["terms", "privacy", "dpa", "subprocessors", "security"]) {
      const source = await readFile(new URL(`../app/legal/${page}/page.tsx`, import.meta.url), "utf8");
      assert.match(source, /complianceBootstrapDocuments/);
      assert.match(source, /export default function/);
    }
    assert.equal((await asUser("signed-out", null, () => bootstrap.status())).status, 401);
    assert.equal((await asUser("unverified", unverified, () => bootstrap.accept({ recordKey: "terms", version: complianceBootstrapVersion }))).status, 403);
    const initial = await asUser("owner", owner, () => bootstrap.status());
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get("cache-control"), "private, no-store");
    const initialBody = await initial.json();
    assert.equal(initialBody.allAccepted, false);
    assert.equal(initialBody.pending.length, 7);
    assert.equal(initialBody.versionPinned, true);
    const wrongVersion = await asUser("owner", owner, () =>
      bootstrap.accept({ recordKey: "terms", version: "1999-01" }),
    );
    assert.equal(wrongVersion.status, 422);
    assert.equal((await asUser("owner", owner, () => bootstrap.accept({ recordKey: "unknown", version: complianceBootstrapVersion }))).status, 422);
    const accepted = await asUser("owner", owner, () => bootstrap.accept({ recordKey: "terms", version: complianceBootstrapVersion, attestation: { synthetic: true } }));
    assert.equal(accepted.status, 201);
    const acceptedBody = await accepted.json();
    assert.equal(acceptedBody.recordKey, "terms");
    assert.equal(acceptedBody.version, complianceBootstrapVersion);
    assert.equal(acceptedBody.versionPinned, true);
    const all = await asUser("owner", owner, () => bootstrap.acceptAll({ version: complianceBootstrapVersion }));
    assert.equal(all.status, 201);
    const allBody = await all.json();
    assert.equal(allBody.acceptances.length, 7);
    const done = await (await asUser("owner", owner, () => bootstrap.status())).json();
    assert.equal(done.allAccepted, true);
    assert.deepEqual(done.pending, []);
    // Acceptances are append-only from runtime roles.
    await assert.rejects(
      () => web.query("UPDATE patent.compliance_bootstrap_acceptances SET attestation = '{}'::jsonb"),
      /permission denied|append_only/,
    );
    // Expired records fail closed and reject new acceptance at the expired clock.
    advanceTo("2028-01-02T00:00:00.000Z");
    const expiredStatus = await asUser("owner", owner, () => bootstrap.status());
    const expiredBody = await expiredStatus.json();
    assert.equal(expiredBody.complete, false);
    assert.ok(expiredBody.reasons.includes("compliance_record_expired:terms"));
    const expiredAccept = await asUser("owner", owner, () => bootstrap.accept({ recordKey: "terms", version: complianceBootstrapVersion }));
    assert.equal(expiredAccept.status, 422);
    advanceTo("2026-03-01T01:00:00.000Z");
  });

  await t.test("real-data unlock is disabled by default and fails closed on every missing prerequisite", async () => {
    const initial = await asUser("owner", owner, () => gate.status());
    assert.equal(initial.status, 200);
    assert.equal(initial.headers.get("cache-control"), "private, no-store");
    const initialBody = await initial.json();
    assert.equal(initialBody.unlocked, false);
    assert.equal(initialBody.controlEnabled, false);
    assert.equal(initialBody.components.compliance.passed, true);
    assert.equal(initialBody.components.zdr.passed, false);
    assert.equal(initialBody.components.evals.passed, false);
    assert.equal(initialBody.components.governance.passed, false);
    assert.ok(initialBody.reasons.includes("real_data_unlock_disabled"));
    assert.ok(initialBody.reasons.includes("zdr_verification_missing"));
    assert.ok(initialBody.reasons.includes("eval_tier_missing:T0"));
    assert.ok(initialBody.reasons.includes("t2_fixtures_missing"));
    assert.equal((await asUser("signed-out", null, () => gate.status())).status, 401);
    assert.equal((await asUser("unverified", unverified, () => gate.status())).status, 403);
    const enableTooEarly = await asUser("owner", owner, () => gate.setEnabled({ enabled: true, reason: "attempt before evidence" }));
    assert.equal(enableTooEarly.status, 409);
    const body = await enableTooEarly.json();
    assert.equal(body.code, "real_data_unlock_prerequisites_missing");
    assert.ok(body.reasons.includes("zdr_verification_missing"));
    assert.equal((await asUser("owner", owner, () => gate.setEnabled({ enabled: true, reason: "" }))).status, 422);
  });

  await t.test("live US Audited ZDR verification checks headers and hard-blocks has_zdr=false models", async () => {
    fetchBehavior = async () =>
      new Response(JSON.stringify(catalogPayload), {
        status: 200,
        headers: { "content-type": "application/json", "x-vercel-ai-gateway-region": "us" },
      });
    const missingHeaders = await asUser("owner", owner, () => gate.verifyZdrAndRecord());
    assert.equal(missingHeaders.status, 422);
    assert.equal((await missingHeaders.json()).code, "zdr_headers_invalid");
    fetchBehavior = async () =>
      new Response(JSON.stringify(catalogPayload), {
        status: 200,
        headers: { ...zdrHeaders, "x-vercel-ai-gateway-region": "eu" },
      });
    const nonUs = await asUser("owner", owner, () => gate.verifyZdrAndRecord());
    assert.equal(nonUs.status, 422);
    assert.equal((await nonUs.json()).code, "zdr_region_not_us");
    fetchBehavior = async () =>
      new Response(JSON.stringify({ data: [catalogPayload.data[0]] }), { status: 200, headers: zdrHeaders });
    const noBlockedProbe = await asUser("owner", owner, () => gate.verifyZdrAndRecord());
    assert.equal(noBlockedProbe.status, 422);
    assert.equal((await noBlockedProbe.json()).code, "zdr_blocked_model_probe_missing");
    fetchBehavior = async () => {
      throw new Error("synthetic network failure");
    };
    const networkError = await asUser("owner", owner, () => gate.verifyZdrAndRecord());
    assert.equal(networkError.status, 422);
    assert.equal((await networkError.json()).code, "zdr_catalog_fetch_failed");
    assert.equal(zdrGuard({ id: "anthropic/claude-opus-4.5", has_zdr: false, provider: "anthropic", inference_region: "us" }).allowed, false);
    assert.equal(zdrGuard({ id: "azure-model", has_zdr: true, provider: "azure", inference_region: "us" }).allowed, false);
    assert.equal(zdrGuard({ id: "eu-model", has_zdr: true, provider: "openai", inference_region: "eu" }).allowed, false);
    assert.equal(zdrGuard({ id: "openai/gpt-4.1", has_zdr: true, provider: "openai", inference_region: "us" }).allowed, true);
    fetchCalls.length = 0;
    fetchBehavior = async () =>
      new Response(JSON.stringify(catalogPayload), { status: 200, headers: zdrHeaders });
    // Negative test: patent_web cannot record ZDR verification, unlock real data, or register eval fixtures even with spoofed GUC.
    const webZdr = await asUser("owner", owner, () => webOnlyGate.verifyZdrAndRecord());
    assert.equal(webZdr.status, 403);
    assert.equal(fetchCalls.length, 0, "Database role denial must occur before a network request");
    const nonOperator = { id: "user_gate_nonoperator", email: "nonoperator@example.test", emailVerified: true };
    assert.equal((await asUser("member", nonOperator, () => gate.verifyZdrAndRecord())).status, 403);
    assert.equal(fetchCalls.length, 0, "User authorization must occur before a network request");
    const webUnlock = await asUser("owner", owner, () => webOnlyGate.setEnabled({ enabled: false, reason: "web attempt" }));
    assert.equal(webUnlock.status, 403);
    const webFixture = await asUser("owner", owner, () => webOnlyGate.registerFixture({
      fixtureId: "EVAL-NEGATIVE_CONTROL-9991",
      suiteVersion: "phase1-evals-2026-01",
      fixtureType: "NEGATIVE_CONTROL",
      tier: "T2",
      metadata: { synthetic: true },
    }));
    assert.equal(webFixture.status, 403);
    const spoofClient = await web.connect();
    try {
      await spoofClient.query("BEGIN");
      await spoofClient.query("SELECT set_config('app.platform_operator', 'true', true)");
      assert.equal((await spoofClient.query("SELECT patent.is_platform_operator() AS op")).rows[0].op, false);
      for (const [sql, params] of [
        ["SELECT patent.set_real_data_unlock(true, 'spoof', $1::timestamptz)", [clock.toISOString()]],
        ["SELECT patent.record_zdr_catalog_verification('v-spoof', 'https://evil', 'passed', $1::timestamptz, $2::timestamptz, '{}'::jsonb)", [clock.toISOString(), new Date(clock.getTime() + 86_400_000).toISOString()]],
        ["SELECT patent.register_eval_fixture('EVAL-SPOOF-1', 's', 'NEGATIVE_CONTROL', 'T2', '{\"synthetic\":true}'::jsonb, $1::timestamptz)", [clock.toISOString()]],
      ] as const) {
        await spoofClient.query("SAVEPOINT sp_spoof");
        await assert.rejects(
          () => spoofClient.query(sql, [...params]),
          /permission denied|platform_operator_required/,
        );
        await spoofClient.query("ROLLBACK TO SAVEPOINT sp_spoof");
      }
      await spoofClient.query("ROLLBACK");
    } finally {
      await spoofClient.query("ROLLBACK").catch(() => {});
      spoofClient.release();
    }
    fetchCalls.length = 0;
    const passed = await asUser("owner", owner, () => gate.verifyZdrAndRecord());
    assert.equal(passed.status, 201);
    const body = await passed.json();
    assert.equal(body.status, "passed");
    assert.equal(body.evidence.hasZdr, true);
    assert.equal(body.evidence.rejectedHasZdrFalse, true);
    assert.equal(body.evidence.usOnly, true);
    assert.equal(body.evidence.localGuardRejectedBeforeSend, true);
    assert.equal(body.evidence.rejectedModelId, "anthropic/claude-opus-4.5");
    // Only the catalog GET is sent; blocked has_zdr=false model never receives a request.
    assert.equal(fetchCalls.length, 1);
    assert.match(fetchCalls[0].url, /\/models$/);
    assert.equal(fetchCalls[0].init?.method, "GET");
    assert.equal((fetchCalls[0].init?.headers as Record<string, string>)["x-vercel-ai-gateway-zdr"], "standard-audited");
    const status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.components.zdr.passed, true);
  });

  await t.test("Pydantic Evals release records require structured stability gates and T2 sign-off governance", async () => {
    assert.deepEqual(validateStructuredEvalSummary("T0", "passed", 1, 0, validEvalSummary()), []);
    assert.ok(validateStructuredEvalSummary("T0", "passed", 1, 1, validEvalSummary()).includes("t0_spend_must_be_zero"));
    assert.ok(validateStructuredEvalSummary("T1", "passed", 2, 100, validEvalSummary()).includes("stability_requires_three_repeats"));
    assert.ok(validateStructuredEvalSummary("T2", "passed", 3, 100, validEvalSummary({ falsePasses: 1 })).includes("false_pass_detected"));
    assert.ok(validateStructuredEvalSummary("T2", "passed", 3, 7501, validEvalSummary()).includes("t2_spend_cap_exceeded"));
    const t2FixtureOne = "EVAL-ADVERSARIAL_JUDGE-9001";
    const t2FixtureTwo = "EVAL-NEGATIVE_CONTROL-9002";
    const registerOne = await asUser("owner", owner, () =>
      gate.registerFixture({
        fixtureId: t2FixtureOne,
        suiteVersion: "phase1-evals-2026-01",
        fixtureType: "ADVERSARIAL_JUDGE",
        tier: "T2",
        metadata: { synthetic: true },
      }),
    );
    assert.equal(registerOne.status, 201);
    assert.equal((await asUser("owner", owner, () =>
      gate.registerFixture({
        fixtureId: t2FixtureOne,
        suiteVersion: "phase1-evals-2026-01",
        fixtureType: "ADVERSARIAL_JUDGE",
        tier: "T2",
        metadata: { synthetic: true },
      }),
    )).status, 409);
    assert.equal((await asUser("owner", owner, () =>
      gate.registerFixture({
        fixtureId: "EVAL-NEGATIVE_CONTROL-9003",
        suiteVersion: "phase1-evals-2026-01",
        fixtureType: "NEGATIVE_CONTROL",
        tier: "T2",
        metadata: { synthetic: false },
      }),
    )).status, 422);
    assert.equal((await asUser("owner", owner, () =>
      gate.registerFixture({
        fixtureId: "EVAL-NEGATIVE_CONTROL-9004",
        suiteVersion: "phase1-evals-2026-01",
        fixtureType: "NEGATIVE_CONTROL",
        tier: "T2",
        metadata: { synthetic: true, quarantined: true },
      }),
    )).status, 422);
    assert.equal((await asUser("owner", owner, () =>
      gate.advanceFixture(t2FixtureOne, { lifecycle: "active" }),
    )).status, 409);
    assert.equal((await asUser("owner", owner, () =>
      gate.advanceFixture(t2FixtureOne, { lifecycle: "calibrated" }),
    )).status, 200);
    assert.equal((await asUser("owner", owner, () =>
      gate.advanceFixture(t2FixtureOne, { lifecycle: "active" }),
    )).status, 200);
    assert.equal((await asUser("owner", owner, () =>
      gate.registerFixture({
        fixtureId: t2FixtureTwo,
        suiteVersion: "phase1-evals-2026-01",
        fixtureType: "NEGATIVE_CONTROL",
        tier: "T2",
        metadata: { synthetic: true },
      }),
    )).status, 201);
    assert.equal((await asUser("owner", owner, () => gate.advanceFixture(t2FixtureTwo, { lifecycle: "calibrated" }))).status, 200);
    assert.equal((await asUser("owner", owner, () => gate.advanceFixture(t2FixtureTwo, { lifecycle: "active" }))).status, 200);
    // Invalid eval results fail closed.
    assert.equal((await asUser("owner", owner, () =>
      gate.recordEvalResult({
        suiteVersion: "phase1-evals-2026-01",
        tier: "T0",
        runnerVersion: "evals-runner-v1",
        status: "passed",
        repeats: 1,
        summary: validEvalSummary(),
        spendCents: 1,
        startedAt: "2026-03-01T00:00:00Z",
        finishedAt: "2026-03-01T00:10:00Z",
        expiresAt: "2026-06-01T00:00:00Z",
      }),
    )).status, 422);
    assert.equal((await asUser("owner", owner, () =>
      gate.recordEvalResult({
        suiteVersion: "phase1-evals-2026-01",
        tier: "T1",
        runnerVersion: "evals-runner-v1",
        status: "passed",
        repeats: 2,
        summary: validEvalSummary(),
        spendCents: 500,
        startedAt: "2026-03-01T00:00:00Z",
        finishedAt: "2026-03-01T00:10:00Z",
        expiresAt: "2026-06-01T00:00:00Z",
      }),
    )).status, 422);
    for (const [tier, repeats, spendCents] of [["T0", 1, 0], ["T1", 3, 900], ["T2", 3, 1650]] as const) {
      const recorded = await asUser("owner", owner, () =>
        gate.recordEvalResult({
          suiteVersion: "phase1-evals-2026-01",
          tier,
          runnerVersion: "evals-runner-v1",
          status: "passed",
          repeats,
          summary: validEvalSummary(),
          spendCents,
          startedAt: "2026-03-01T00:00:00Z",
          finishedAt: "2026-03-01T00:10:00Z",
          expiresAt: "2026-06-01T00:00:00Z",
        }),
      );
      assert.equal(recorded.status, 201, `${tier} ${JSON.stringify(await recorded.clone().json())}`);
    }
    const beforeSignoff = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(beforeSignoff.components.evals.passed, true, JSON.stringify(beforeSignoff.components.evals));
    assert.equal(beforeSignoff.components.governance.passed, false);
    assert.ok(beforeSignoff.reasons.includes(`t2_signoff_unsigned:${t2FixtureOne}`));
    assert.deepEqual(new Set(beforeSignoff.components.governance.provisionalFixtures), new Set([t2FixtureOne, t2FixtureTwo]));
    // Sign-off governance validation.
    assert.equal((await asUser("owner", owner, () =>
      gate.recordSignoff({
        fixtureId: t2FixtureOne,
        suiteVersion: "phase1-evals-2026-01",
        benchmarkOwner: "Synthetic Benchmark Owner",
        reviewerOne: "Synthetic Benchmark Owner",
        reviewerTwo: "Synthetic Reviewer Two",
        practitionerName: "Synthetic Practitioner",
        practitionerRegistration: "SYNTH-US-0001",
        jurisdiction: "US",
        ruleVersion: "rubric-2026-01",
        signedAt: "2026-01-01T00:00:00Z",
        expiresAt: "2026-05-01T00:00:00Z",
      }),
    )).status, 422);
    assert.equal((await asUser("owner", owner, () =>
      gate.recordSignoff({
        fixtureId: t2FixtureOne,
        suiteVersion: "phase1-evals-2026-01",
        benchmarkOwner: "Synthetic Benchmark Owner",
        reviewerOne: "Synthetic Reviewer One",
        reviewerTwo: "Synthetic Reviewer Two",
        practitionerName: "Synthetic Practitioner",
        practitionerRegistration: "SYNTH-US-0001",
        jurisdiction: "US",
        ruleVersion: "rubric-2026-01",
        signedAt: "2026-01-01T00:00:00Z",
        expiresAt: "2027-01-02T00:00:00Z",
      }),
    )).status, 422);
    for (const fixtureId of [t2FixtureOne]) {
      const signoff = await asUser("owner", owner, () =>
        gate.recordSignoff({
          fixtureId,
          suiteVersion: "phase1-evals-2026-01",
          benchmarkOwner: "Synthetic Benchmark Owner",
          reviewerOne: "Synthetic Reviewer One",
          reviewerTwo: "Synthetic Reviewer Two",
          practitionerName: "Synthetic Practitioner",
          practitionerRegistration: "SYNTH-US-0001",
          jurisdiction: "US",
          ruleVersion: "rubric-2026-01",
          signedAt: "2026-01-01T00:00:00Z",
          expiresAt: "2026-05-01T00:00:00Z",
        }),
      );
      assert.equal(signoff.status, 201);
    }
    const stillDenied = await asUser("owner", owner, () => gate.setEnabled({ enabled: true, reason: "attempt with unsigned fixture" }));
    assert.equal(stillDenied.status, 409);
    assert.ok((await stillDenied.json()).reasons.includes(`t2_signoff_unsigned:${t2FixtureTwo}`));
    const secondSignoff = await asUser("owner", owner, () =>
      gate.recordSignoff({
        fixtureId: t2FixtureTwo,
        suiteVersion: "phase1-evals-2026-01",
        benchmarkOwner: "Synthetic Benchmark Owner",
        reviewerOne: "Synthetic Reviewer One",
        reviewerTwo: "Synthetic Reviewer Two",
        practitionerName: "Synthetic Practitioner",
        practitionerRegistration: "SYNTH-IN-0001",
        jurisdiction: "IN",
        ruleVersion: "rubric-2026-01",
        signedAt: "2026-01-01T00:00:00Z",
        expiresAt: "2026-05-01T00:00:00Z",
      }),
    );
    assert.equal(secondSignoff.status, 201);
    const approved = await asUser("owner", owner, () => gate.setEnabled({ enabled: true, reason: "synthetic Phase 1 release approval" }));
    assert.equal(approved.status, 200);
    const approvedBody = await approved.json();
    assert.equal(approvedBody.controlEnabled, true);
    assert.equal(approvedBody.unlocked, true, JSON.stringify(approvedBody.reasons));
    assert.deepEqual(approvedBody.reasons, []);
    const events = await web.query("SELECT enabled, reason FROM patent.real_data_unlock_events ORDER BY created_at");
    assert.ok(events.rows.some((row) => row.enabled === true && row.reason === "synthetic Phase 1 release approval"));
  });

  await t.test("gate denies on expired ZDR, expired/rule-changed sign-offs, expired evals, expired compliance and escaped defects", async () => {
    fetchBehavior = async () =>
      new Response(JSON.stringify(catalogPayload), { status: 200, headers: zdrHeaders });
    // ZDR verification expires after 7 days.
    advanceTo("2026-03-09T00:00:00.000Z");
    let status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.unlocked, false);
    assert.equal(status.components.zdr.passed, false);
    assert.ok(status.reasons.includes("zdr_verification_expired"));
    const reverified = await asUser("owner", owner, () =>
      gate.verifyZdrAndRecord(),
    );
    assert.equal(reverified.status, 201);
    status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.unlocked, true, JSON.stringify(status.reasons));

    // Practitioner sign-off expires 2026-05-01; T2 fixtures become provisional and block release.
    advanceTo("2026-05-02T00:00:00.000Z");
    const reverified2 = await asUser("owner", owner, () =>
      gate.verifyZdrAndRecord(),
    );
    assert.equal(reverified2.status, 201);
    status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.unlocked, false);
    assert.equal(status.components.governance.passed, false);
    assert.ok(status.reasons.some((reason: string) => reason.startsWith("t2_signoff_expired:")));
    assert.ok(status.components.governance.provisionalFixtures.length >= 2);
    for (const fixtureId of ["EVAL-ADVERSARIAL_JUDGE-9001", "EVAL-NEGATIVE_CONTROL-9002"]) {
      const renewed = await asUser("owner", owner, () =>
        gate.recordSignoff({
          fixtureId,
          suiteVersion: "phase1-evals-2026-01",
          benchmarkOwner: "Synthetic Benchmark Owner",
          reviewerOne: "Synthetic Reviewer One",
          reviewerTwo: "Synthetic Reviewer Two",
          practitionerName: "Synthetic Practitioner",
          practitionerRegistration: "SYNTH-US-0001",
          jurisdiction: "US",
          ruleVersion: "rubric-2026-01",
          signedAt: "2026-05-02T00:00:00.000Z",
          expiresAt: "2026-12-31T23:59:59.000Z",
        }),
      );
      assert.equal(renewed.status, 201);
    }
    status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.unlocked, true, JSON.stringify(status.reasons));

    // Eval release records expire 2026-06-01.
    advanceTo("2026-06-02T00:00:00.000Z");
    assert.equal((await asUser("owner", owner, () => gate.verifyZdrAndRecord())).status, 201);
    status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.unlocked, false);
    assert.equal(status.components.evals.passed, false);
    assert.ok(status.reasons.some((reason: string) => reason.includes("eval_T2_expired")));
    for (const [tier, repeats, spendCents] of [["T0", 1, 0], ["T1", 3, 900], ["T2", 3, 1650]] as const) {
      const recorded = await asUser("owner", owner, () =>
        gate.recordEvalResult({
          suiteVersion: "phase1-evals-2026-01",
          tier,
          runnerVersion: "evals-runner-v1",
          status: "passed",
          repeats,
          summary: validEvalSummary(),
          spendCents,
          startedAt: "2026-06-01T23:40:00Z",
          finishedAt: "2026-06-01T23:50:00Z",
          expiresAt: "2026-12-31T23:59:59Z",
        }),
      );
      assert.equal(recorded.status, 201);
    }
    status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.unlocked, true, JSON.stringify(status.reasons));

    // Rule change invalidates prior sign-offs until re-signed under the new rule version.
    const ruleChange = await asUser("owner", owner, () =>
      gate.recordEvalResult({
        suiteVersion: "phase1-evals-2026-01",
        tier: "T2",
        runnerVersion: "evals-runner-v1",
        status: "passed",
        repeats: 3,
        summary: validEvalSummary({ ruleVersion: "rubric-2026-02" }),
        spendCents: 1600,
        startedAt: "2026-06-01T23:51:00Z",
        finishedAt: "2026-06-01T23:55:00Z",
        expiresAt: "2026-12-31T23:59:59Z",
      }),
    );
    assert.equal(ruleChange.status, 201);
    status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.unlocked, false);
    assert.ok(status.reasons.some((reason: string) => reason.startsWith("t2_signoff_rule_changed:")));
    for (const fixtureId of ["EVAL-ADVERSARIAL_JUDGE-9001", "EVAL-NEGATIVE_CONTROL-9002"]) {
      const resigned = await asUser("owner", owner, () =>
        gate.recordSignoff({
          fixtureId,
          suiteVersion: "phase1-evals-2026-01",
          benchmarkOwner: "Synthetic Benchmark Owner",
          reviewerOne: "Synthetic Reviewer One",
          reviewerTwo: "Synthetic Reviewer Two",
          practitionerName: "Synthetic Practitioner",
          practitionerRegistration: "SYNTH-US-0001",
          jurisdiction: "US",
          ruleVersion: "rubric-2026-02",
          signedAt: "2026-06-02T00:00:00.000Z",
          expiresAt: "2026-12-31T23:59:59.000Z",
        }),
      );
      assert.equal(resigned.status, 201);
    }
    status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.unlocked, true, JSON.stringify(status.reasons));

    // Mandatory escaped-defect regression fixtures: recording an unlinked defect blocks the gate.
    const missingRegression = await asUser("owner", owner, () =>
      gate.recordEscapedDefect({
        escapedFromVersion: "phase1-evals-2025-12",
        descriptionCode: "SYNTHETIC_ESCAPED_DEFECT",
        regressionFixtureId: null,
      }),
    );
    assert.equal(missingRegression.status, 201);
    status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.unlocked, false);
    assert.ok(status.reasons.includes("escaped_defect_missing_regression_fixture:SYNTHETIC_ESCAPED_DEFECT"));
    const unknownFixture = await asUser("owner", owner, () =>
      gate.recordEscapedDefect({
        escapedFromVersion: "phase1-evals-2025-12",
        descriptionCode: "SYNTHETIC_UNKNOWN_FIXTURE",
        regressionFixtureId: "EVAL-ADVERSARIAL_JUDGE-9999",
      }),
    );
    assert.equal(unknownFixture.status, 422);

    // Compliance records expire at 2027-12-31 23:59:59Z.
    advanceTo(complianceBootstrapExpiresAt);
    status = await (await asUser("owner", owner, () => gate.status())).json();
    assert.equal(status.unlocked, false);
    assert.equal(status.components.compliance.passed, false);
    assert.ok(status.reasons.some((reason: string) => reason.startsWith("compliance_record_expired:")));
    const deniedAccept = await asUser("owner", owner, () =>
      bootstrap.accept({ recordKey: "terms", version: complianceBootstrapVersion }),
    );
    assert.equal(deniedAccept.status, 422);
  });
});
