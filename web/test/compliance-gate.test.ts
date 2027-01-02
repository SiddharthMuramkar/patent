import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";
import {
  computeEarliestClearAt,
  evaluateCompliance,
  FFL_PATHS,
  makeComplianceGateOperations,
  type ComplianceFacts,
} from "../src/compliance-gate";
import { makeTenancyOperations } from "../src/tenancy";

type TestIdentity = UserIdentity & { id: string };

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};

const DAY = 24 * 60 * 60 * 1000;

async function withRuntimeRole<T>(
  pool: Pool,
  context: { tenantId: string; userId: string; now: Date },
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

const baseFacts = (): ComplianceFacts => ({
  inventors: [{ inventorId: "inv-1", name: "Synthetic Inventor", residenceCountry: "IN", domicileCountry: "IN" }],
  conceptionLoci: [{ country: "IN", city: "Synthetic City", note: "conceived in India" }],
  rtpLoci: [{ country: "IN", city: "Synthetic City", note: "reduced to practice in India" }],
  applicants: [{
    applicantId: "app-1",
    name: "Synthetic Labs Private Limited",
    jurisdiction: "IN",
    isNaturalPerson: false,
  }],
  hasPublicDisclosure: false,
  hasOfferForSale: false,
  hasPublicUse: false,
  disclosures: [],
  intendedJurisdictions: ["IN", "US"],
  targetFilingDates: { IN: "2026-03-01", US: "2026-03-15" },
  targetForeignFilingDate: "2026-03-15",
});

test("pre-intake compliance gate, FFL routing, unsupported loci and worst-case entity status", { timeout: 120_000 }, async (t) => {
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
  const worker = new Pool({ connectionString: dsn("patent_worker"), ssl: false });
  t.after(async () => {
    await Promise.allSettled([web.end(), schema.end(), worker.end()]);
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
  const advanceDays = (days: number) => { clock = new Date(clock.getTime() + days * DAY); };
  const advanceMs = (ms: number) => { clock = new Date(clock.getTime() + ms); };

  const identityByUser = new Map<string, UserIdentity | null>();
  let currentUser = "";
  const asUser = async <T>(identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentUser = identity?.id ?? "";
    identityByUser.set(currentUser, identity);
    return run();
  };
  const readIdentity = async () => identityByUser.get(currentUser) ?? null;
  const json = async <T = Record<string, any>>(response: Response): Promise<T> => response.json() as Promise<T>;

  const inventor: TestIdentity = {
    id: "user_gate_inventor", email: "inventor@example.test", emailVerified: true,
  };
  const otherUser: TestIdentity = {
    id: "user_gate_other", email: "other@example.test", emailVerified: true,
  };
  const unverified: TestIdentity = {
    id: "user_gate_unverified", email: "unverified@example.test", emailVerified: false,
  };

  const tenancy = () => makeTenancyOperations(web, readIdentity, { now });
  const gateOps = () => makeComplianceGateOperations(web, readIdentity, { now });

  const state: {
    tenantId: string;
    matterIndiaId: string;
    matterSplitId: string;
    matterUrgentId: string;
    matterUsId: string;
    matterEntityId: string;
    matterUnsupportedId: string;
  } = {
    tenantId: "", matterIndiaId: "", matterSplitId: "", matterUrgentId: "",
    matterUsId: "", matterEntityId: "", matterUnsupportedId: "",
  };

  await t.test("provisions identities and matters and requires declaration-based gate step one", async () => {
    const context = await asUser(inventor, async () => json(await tenancy().context()));
    state.tenantId = context.tenantId;
    await asUser(otherUser, async () => json(await tenancy().context()));
    for (const key of [
      "matterIndiaId", "matterSplitId", "matterUrgentId", "matterUsId",
      "matterEntityId", "matterUnsupportedId",
    ] as const) {
      const res = await asUser(inventor, () => tenancy().createMatter({ title: `Synthetic gate ${key}` }));
      assert.equal(res.status, 201);
      state[key] = (await json(res)).matterId;
    }

    // Identity edge: unauthenticated/unverified users cannot read or write the gate.
    assert.equal((await asUser(null, () => gateOps().getGate(state.matterIndiaId))).status, 401);
    assert.equal((await asUser(unverified, () => gateOps().getGate(state.matterIndiaId))).status, 403);
    assert.equal((await asUser(otherUser, () => gateOps().getGate(state.matterIndiaId))).status, 404);
    const empty = await asUser(inventor, () => gateOps().getGate(state.matterIndiaId));
    assert.equal(empty.status, 200);
    const emptyBody = await json(empty);
    assert.equal(emptyBody.blocked, true);
    assert.deepEqual(emptyBody.features, {
      factEntry: true, sandbox: true, llm: false, search: false, packages: false, export: false,
    });
    const codes = emptyBody.blockingQuestions.map((item: { code: string }) => item.code);
    for (const expected of [
      "inventors_missing", "conception_locus_missing", "rtp_locus_missing", "applicants_missing",
      "hasPublicDisclosure_missing", "hasOfferForSale_missing", "hasPublicUse_missing",
      "intended_jurisdictions_missing",
    ]) {
      assert.ok(codes.includes(expected), `missing targeted question ${expected}`);
    }

    // Fact-entry UI and synthetic sandbox stay open; blocked features hard-fail.
    assert.equal((await asUser(inventor, () => gateOps().checkFeature(state.matterIndiaId, "factEntry"))).status, 200);
    assert.equal((await asUser(inventor, () => gateOps().checkFeature(state.matterIndiaId, "sandbox"))).status, 200);
    for (const feature of ["llm", "search", "packages", "export"]) {
      const denied = await asUser(inventor, () => gateOps().checkFeature(state.matterIndiaId, feature));
      assert.equal(denied.status, 403);
      const body = await json(denied);
      assert.equal(body.allowed, false);
      assert.equal(body.error, "compliance_gate_blocked");
    }
  });

  await t.test("hard-stops unsupported jurisdictions and never guesses foreign security-clearance law", async () => {
    const facts: ComplianceFacts = {
      ...baseFacts(),
      inventors: [{ inventorId: "inv-de", residenceCountry: "DE", domicileCountry: "DE" }],
      conceptionLoci: [{ country: "CN", city: "Synthetic" }],
      rtpLoci: [{ country: "IN", city: "Synthetic" }],
    };
    const submitted = await asUser(inventor, () => gateOps().submitDeclarations(state.matterUnsupportedId, facts));
    assert.equal(submitted.status, 200);
    const body = await json(submitted);
    assert.equal(body.blocked, true);
    const hardCodes = body.evaluation.hardStops.map((item: { code: string }) => item.code);
    assert.ok(hardCodes.length >= 2);
    assert.ok(hardCodes.every((code: string) => code === "unsupported_jurisdiction"));
    const fields = body.evaluation.hardStops.map((item: { field: string }) => item.field);
    assert.ok(fields.includes("inventors.0.residenceCountry"));
    assert.ok(fields.includes("conceptionLoci.0.country"));
    assert.deepEqual(body.features, {
      factEntry: true, sandbox: true, llm: false, search: false, packages: false, export: false,
    });
    // Even pinning a sequence cannot clear unsupported loci.
    const pinned = await asUser(inventor, () => gateOps().pinFflSequence(state.matterUnsupportedId, {
      sequenceId: body.evaluation.recommendedSequenceId,
    }));
    assert.equal(pinned.status, 200);
    assert.equal((await json(pinned)).blocked, true);
    assert.equal((await asUser(inventor, () => gateOps().checkFeature(state.matterUnsupportedId, "llm"))).status, 403);
  });

  await t.test("computes India §39 sequences, recommends India-first + 6 weeks, and never auto-clears timers", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    // India-resident inventor with a foreign target more than 6 weeks away.
    const submitted = await asUser(inventor, () => gateOps().submitDeclarations(state.matterIndiaId, baseFacts()));
    assert.equal(submitted.status, 200);
    let body = await json(submitted);
    assert.equal(body.evaluation.triggers.india39, true);
    assert.equal(body.evaluation.triggers.us184, false);
    assert.deepEqual(body.evaluation.requiredRegimes, ["IN"]);
    const sequences = body.evaluation.fflSequences as Array<{
      sequenceId: string; recommended: boolean; paths: Array<{ pathId: string; timerDays: number; gateKey: string }>;
    }>;
    assert.deepEqual(sequences.map((sequence) => sequence.sequenceId).sort(), ["in_first_6wk", "in_form25"]);
    assert.equal(body.evaluation.recommendedSequenceId, "in_first_6wk");
    assert.match(body.evaluation.recommendedReason, /India-first|6 weeks|India first/i);
    assert.equal(sequences.find((sequence) => sequence.paths.some((path) => path.pathId === "in_form25"))!.paths[0].timerDays, 21);
    assert.equal(sequences.find((sequence) => sequence.paths.some((path) => path.pathId === "in_first_6wk"))!.paths[0].timerDays, 42);
    // Unpinned FFL sequence blocks all gated features.
    assert.equal(body.features.llm, false);
    assert.ok(body.blockingQuestions.some((item: { code: string }) => item.code === "ffl_sequence_unpinned"));
    assert.equal((await asUser(inventor, () => gateOps().pinFflSequence(state.matterIndiaId, {
      sequenceId: "not-a-valid-sequence",
    }))).status, 422);

    const pinned = await asUser(inventor, () => gateOps().pinFflSequence(state.matterIndiaId, {
      sequenceId: "in_first_6wk",
    }));
    assert.equal(pinned.status, 200);
    body = await json(pinned);
    assert.equal(body.evaluation.pinnedSequenceId, "in_first_6wk");
    assert.equal(body.evaluation.pinnedSequenceValid, true);
    assert.equal(body.features.llm, false);
    assert.ok(body.blockingQuestions.some((item: { code: string }) => item.code === "ffl_gate_uncleared"));

    const filedAt = clock.toISOString();
    const firstEvidence = await asUser(inventor, () => gateOps().recordFflEvidence(state.matterIndiaId, {
      gateKey: "IN:first_wait_6wk",
      evidenceType: "india_filing_receipt_attestation",
      evidenceReference: "synthetic-in-provisional-receipt-0001",
      filedAt,
      attestation: { humanAttested: true, synthetic: true },
    }));
    assert.equal(firstEvidence.status, 201);
    let evidenceBody = await json(firstEvidence);
    assert.equal(evidenceBody.gate.cleared, false);
    assert.equal(evidenceBody.gate.status, "awaiting_timer");
    assert.equal(evidenceBody.gate.earliestClearAt, new Date(new Date(filedAt).getTime() + 42 * DAY).toISOString());

    // Timer passes, but the gate must not auto-clear without post-timer evidence/attestation.
    advanceDays(42);
    advanceMs(1000);
    let gate = await asUser(inventor, () => gateOps().getGate(state.matterIndiaId));
    body = await json(gate);
    let frozenGate = body.fflGates.find((item: { gateKey: string }) => item.gateKey === "IN:first_wait_6wk");
    assert.equal(frozenGate.timerElapsed, true);
    assert.equal(frozenGate.cleared, false);
    assert.equal(body.features.llm, false);
    assert.equal((await asUser(inventor, () => gateOps().checkFeature(state.matterIndiaId, "packages"))).status, 403);

    // Explicit evidence/attestation recorded after the wait clears the gate.
    const clearedEvidence = await asUser(inventor, () => gateOps().recordFflEvidence(state.matterIndiaId, {
      gateKey: "IN:first_wait_6wk",
      evidenceType: "wait_completion_attestation",
      evidenceReference: "synthetic-in-wait-attestation-0002",
      filedAt,
      attestation: { humanAttested: true, noSecrecyDirection: true, synthetic: true },
    }));
    assert.equal(clearedEvidence.status, 201);
    evidenceBody = await json(clearedEvidence);
    assert.equal(evidenceBody.gate.cleared, true);
    assert.equal(evidenceBody.evaluation.blocked, false);
    assert.deepEqual(evidenceBody.evaluation.features, {
      factEntry: true, sandbox: true, llm: true, search: true, packages: true, export: true,
    });
    assert.equal((await asUser(inventor, () => gateOps().checkFeature(state.matterIndiaId, "llm"))).status, 200);
    const auditRows = await withRuntimeRole(web, { tenantId: state.tenantId, userId: inventor.id, now: clock }, async (client) => {
      const rows = await client.query<{ event_type: string }>(
        "SELECT event_type FROM patent.audit_events WHERE matter_id = $1 ORDER BY created_at, event_type",
        [state.matterIndiaId],
      );
      return rows.rows.map((row) => row.event_type);
    });
    assert.ok(auditRows.includes("compliance_declarations_submitted"));
    assert.ok(auditRows.includes("ffl_sequence_pinned"));
    assert.ok(auditRows.filter((eventType) => eventType === "ffl_evidence_recorded").length >= 2);
  });

  await t.test("recommends Form 25 when foreign filing is inside 6 weeks and enforces its 21-day disposal timer", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    const urgent = { ...baseFacts(), targetForeignFilingDate: "2026-01-25" };
    const submitted = await asUser(inventor, () => gateOps().submitDeclarations(state.matterUrgentId, urgent));
    assert.equal(submitted.status, 200);
    let body = await json(submitted);
    assert.equal(body.evaluation.recommendedSequenceId, "in_form25");
    assert.match(body.evaluation.recommendedReason, /inside 6 weeks|Form 25/i);
    const pinned = await asUser(inventor, () => gateOps().pinFflSequence(state.matterUrgentId, { sequenceId: "in_form25" }));
    assert.equal(pinned.status, 200);
    const filedAt = clock.toISOString();
    const evidence = await asUser(inventor, () => gateOps().recordFflEvidence(state.matterUrgentId, {
      gateKey: "IN:form25",
      evidenceType: "form25_receipt_attestation",
      evidenceReference: "synthetic-form25-receipt-0001",
      filedAt,
      attestation: { humanAttested: true, synthetic: true },
    }));
    assert.equal(evidence.status, 201);
    body = await json(evidence);
    assert.equal(body.gate.earliestClearAt, new Date(new Date(filedAt).getTime() + 21 * DAY).toISOString());
    assert.equal(body.gate.cleared, false);
    advanceDays(21);
    advanceMs(1000);
    body = await json(await asUser(inventor, () => gateOps().getGate(state.matterUrgentId)));
    assert.equal(body.fflGates.find((item: { gateKey: string }) => item.gateKey === "IN:form25").cleared, false);
    const cleared = await asUser(inventor, () => gateOps().recordFflEvidence(state.matterUrgentId, {
      gateKey: "IN:form25",
      evidenceType: "form25_disposal_attestation",
      evidenceReference: "synthetic-form25-disposal-0002",
      filedAt,
      attestation: { humanAttested: true, disposalElapsed: true, synthetic: true },
    }));
    const clearedBody = await json(cleared);
    assert.equal(clearedBody.gate.cleared, true);
    assert.equal(clearedBody.evaluation.blocked, false);
  });

  await t.test("computes split India/US loci sequences, pins explicitly, and clears both §39 and §184 gates", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    const split: ComplianceFacts = {
      ...baseFacts(),
      inventors: [{ inventorId: "inv-1", residenceCountry: "IN", domicileCountry: "IN" }],
      conceptionLoci: [{ country: "IN", city: "Synthetic India" }],
      rtpLoci: [{ country: "US", city: "Synthetic US" }],
    };
    const submitted = await asUser(inventor, () => gateOps().submitDeclarations(state.matterSplitId, split));
    assert.equal(submitted.status, 200);
    let body = await json(submitted);
    assert.equal(body.evaluation.triggers.india39, true);
    assert.equal(body.evaluation.triggers.us184, true);
    assert.equal(body.evaluation.triggers.indiaResidentInventor, true);
    assert.deepEqual(body.evaluation.requiredRegimes, ["IN", "US"]);
    const sequenceIds = body.evaluation.fflSequences.map((sequence: { sequenceId: string }) => sequence.sequenceId);
    assert.equal(sequenceIds.length, 6);
    assert.ok(sequenceIds.includes("in_form25+us_5_12_auto"));
    assert.ok(sequenceIds.includes("in_first_6wk+us_5_13_petition"));
    assert.ok(sequenceIds.includes("in_first_6wk+us_6mo_wait"));
    assert.equal(body.evaluation.recommendedSequenceId, "in_first_6wk+us_5_12_auto");
    assert.equal(body.evaluation.blocked, true);

    const pinned = await asUser(inventor, () => gateOps().pinFflSequence(state.matterSplitId, {
      sequenceId: "in_first_6wk+us_5_12_auto",
    }));
    assert.equal(pinned.status, 200);
    const filedAt = clock.toISOString();
    // US 5.12 automatic license clears immediately on explicit filing evidence.
    let response = await asUser(inventor, () => gateOps().recordFflEvidence(state.matterSplitId, {
      gateKey: "US:5_12_auto",
      evidenceType: "us_filing_receipt_attestation",
      evidenceReference: "synthetic-us-receipt-0001",
      filedAt,
      attestation: { humanAttested: true, synthetic: true },
    }));
    assert.equal(response.status, 201);
    body = await json(response);
    assert.equal(body.gate.cleared, true);
    // India is still uncleared, so all features remain blocked.
    assert.equal(body.evaluation.blocked, true);
    assert.equal(body.evaluation.features.packages, false);
    assert.equal((await asUser(inventor, () => gateOps().checkFeature(state.matterSplitId, "export"))).status, 403);

    await asUser(inventor, () => gateOps().recordFflEvidence(state.matterSplitId, {
      gateKey: "IN:first_wait_6wk",
      evidenceType: "india_filing_receipt_attestation",
      evidenceReference: "synthetic-in-receipt-0002",
      filedAt,
      attestation: { humanAttested: true, synthetic: true },
    }));
    advanceDays(42);
    advanceMs(1000);
    response = await asUser(inventor, () => gateOps().recordFflEvidence(state.matterSplitId, {
      gateKey: "IN:first_wait_6wk",
      evidenceType: "wait_completion_attestation",
      evidenceReference: "synthetic-in-wait-0003",
      filedAt,
      attestation: { humanAttested: true, synthetic: true },
    }));
    body = await json(response);
    assert.equal(body.evaluation.blocked, false);
    assert.equal(body.evaluation.features.llm, true);
    assert.equal(body.evaluation.features.packages, true);
  });

  await t.test("enforces US §184 6-month wait without timer auto-clear and enumerates 5.12/5.13/6mo paths", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    const usFacts: ComplianceFacts = {
      ...baseFacts(),
      inventors: [{ inventorId: "inv-us", residenceCountry: "US", domicileCountry: "US" }],
      conceptionLoci: [{ country: "US", city: "Synthetic Austin" }],
      rtpLoci: [{ country: "US", city: "Synthetic Austin" }],
      applicants: [{ applicantId: "app-us", name: "Synthetic US Inc", jurisdiction: "US", isNaturalPerson: false }],
    };
    const submitted = await asUser(inventor, () => gateOps().submitDeclarations(state.matterUsId, usFacts));
    assert.equal(submitted.status, 200);
    let body = await json(submitted);
    assert.equal(body.evaluation.triggers.india39, false);
    assert.equal(body.evaluation.triggers.us184, true);
    assert.deepEqual(body.evaluation.fflSequences.map((sequence: { sequenceId: string }) => sequence.sequenceId).sort(),
      ["us_5_12_auto", "us_5_13_petition", "us_6mo_wait"]);
    assert.equal(body.evaluation.recommendedSequenceId, "us_5_12_auto");
    await asUser(inventor, () => gateOps().pinFflSequence(state.matterUsId, { sequenceId: "us_6mo_wait" }));
    const filedAt = clock.toISOString();
    let response = await asUser(inventor, () => gateOps().recordFflEvidence(state.matterUsId, {
      gateKey: "US:wait_6mo",
      evidenceType: "us_filing_receipt_attestation",
      evidenceReference: "synthetic-us-provisional-receipt-0001",
      filedAt,
      attestation: { humanAttested: true, synthetic: true },
    }));
    body = await json(response);
    assert.equal(body.gate.cleared, false);
    assert.equal(body.gate.status, "awaiting_timer");
    assert.equal(new Date(body.gate.earliestClearAt).getTime(), computeEarliestClearAt(FFL_PATHS.us_wait_6mo, new Date(filedAt)).getTime());
    assert.equal(new Date(body.gate.earliestClearAt).getTime(), new Date("2026-07-15T12:00:00.000Z").getTime());

    clock = new Date("2026-07-14T12:00:00.000Z");
    body = await json(await asUser(inventor, () => gateOps().getGate(state.matterUsId)));
    assert.equal(body.fflGates.find((item: { gateKey: string }) => item.gateKey === "US:wait_6mo").cleared, false);
    clock = new Date("2026-07-15T12:00:01.000Z");
    body = await json(await asUser(inventor, () => gateOps().getGate(state.matterUsId)));
    assert.equal(body.fflGates.find((item: { gateKey: string }) => item.gateKey === "US:wait_6mo").timerElapsed, true);
    assert.equal(body.fflGates.find((item: { gateKey: string }) => item.gateKey === "US:wait_6mo").cleared, false);
    response = await asUser(inventor, () => gateOps().recordFflEvidence(state.matterUsId, {
      gateKey: "US:wait_6mo",
      evidenceType: "wait_completion_attestation",
      evidenceReference: "synthetic-us-wait-0002",
      filedAt,
      attestation: { humanAttested: true, synthetic: true },
    }));
    const waitCleared = await json(response);
    assert.equal(waitCleared.gate.cleared, true);
    assert.equal(waitCleared.evaluation.blocked, false);
    // 37 CFR 5.13 petition path clears only on explicit grant evidence/attestation.
    await asUser(inventor, () => gateOps().pinFflSequence(state.matterUsId, { sequenceId: "us_5_13_petition" }));
    response = await asUser(inventor, () => gateOps().recordFflEvidence(state.matterUsId, {
      gateKey: "US:5_13_petition",
      evidenceType: "uspto_petition_grant_attestation",
      evidenceReference: "synthetic-us-5-13-grant-0001",
      filedAt: clock.toISOString(),
      attestation: { humanAttested: true, synthetic: true },
    }));
    const petitionCleared = await json(response);
    assert.equal(petitionCleared.gate.cleared, true);
    assert.equal(petitionCleared.evaluation.blocked, false);
  });

  await t.test("defaults worst-case entity tiers, validates proofs, reverts on expiry/staleness, revalidates before artifacts and warns Rule 7(3)", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    // Entity status does not depend on clearing FFL; use a dedicated matter with declarations only.
    const facts: ComplianceFacts = {
      ...baseFacts(),
      applicants: [{ applicantId: "app-1", name: "Synthetic Labs Private Limited", jurisdiction: "IN", isNaturalPerson: false }],
    };
    let response = await asUser(inventor, () => gateOps().submitDeclarations(state.matterEntityId, facts));
    assert.equal(response.status, 200);
    let body = await json(response);
    assert.equal(body.entityStatus.india.tier, "tier2");
    assert.equal(body.entityStatus.india.status, "others");
    assert.equal(body.entityStatus.india.label, "Others");
    assert.equal(body.entityStatus.us.tier, "large");
    assert.equal(body.entityStatus.us.label, "Large Entity");
    assert.equal(body.entityStatus.rule73Warning, null);

    // Invalid Form 28 (missing supporting proof) cannot upgrade India Tier 1.
    response = await asUser(inventor, () => gateOps().recordEntityProof(state.matterEntityId, {
      jurisdiction: "IN",
      claimedStatus: "startup",
      evidenceType: "form_28_startup",
      evidenceReference: "synthetic-form28-0000",
      form28Reference: "FORM28-0000",
      verifiedAt: clock.toISOString(),
    }));
    assert.equal(response.status, 201);
    body = await json(response);
    assert.equal(body.entityStatus.india.tier, "tier2");
    assert.equal(body.entityStatus.india.reverted, true);
    assert.ok(body.entityStatus.rule73Warning.includes("Rule 7(3)"));

    // Valid Form 28 + DPIIT proof upgrades to Tier 1 Startup with Rule 7(3) exposure warning.
    advanceMs(1000);
    const verifiedAt = clock.toISOString();
    response = await asUser(inventor, () => gateOps().recordEntityProof(state.matterEntityId, {
      jurisdiction: "IN",
      claimedStatus: "startup",
      evidenceType: "form_28_startup",
      evidenceReference: "synthetic-form28-0001",
      form28Reference: "FORM28-0001",
      supportingProofReference: "DPIIT-0001",
      verifiedAt,
      expiresAt: new Date(clock.getTime() + 90 * DAY).toISOString(),
    }));
    assert.equal(response.status, 201);
    body = await json(response);
    assert.equal(body.entityStatus.india.tier, "tier1");
    assert.equal(body.entityStatus.india.status, "startup");
    assert.equal(body.entityStatus.india.label, "Startup");
    assert.equal(body.entityStatus.india.verified, true);
    assert.ok(body.entityStatus.rule73Warning.includes("Rule 7(3)"));
    assert.ok(body.evaluation.warnings.some((warning: { code: string }) => warning.code === "rule_7_3_fee_differential"));

    // Valid USPTO Small proof upgrades US tier.
    advanceMs(1000);
    response = await asUser(inventor, () => gateOps().recordEntityProof(state.matterEntityId, {
      jurisdiction: "US",
      claimedStatus: "small",
      evidenceType: "uspto_small_entity",
      evidenceReference: "synthetic-uspto-small-0001",
      verifiedAt,
      expiresAt: new Date(clock.getTime() + 120 * DAY).toISOString(),
    }));
    body = await json(response);
    assert.equal(body.entityStatus.us.tier, "small");
    assert.equal(body.entityStatus.us.label, "Small Entity");

    // Expiry reverts India to worst-case Tier 2 Others and US to Large before fee-bearing artifacts.
    clock = new Date(clock.getTime() + 121 * DAY);
    response = await asUser(inventor, () => gateOps().revalidateEntityStatus(state.matterEntityId, {
      artifactType: "india_complete_form2",
    }));
    assert.equal(response.status, 200);
    body = await json(response);
    assert.equal(body.entityStatus.india.tier, "tier2");
    assert.equal(body.entityStatus.india.status, "others");
    assert.equal(body.entityStatus.india.reverted, true);
    assert.equal(body.entityStatus.us.tier, "large");
    assert.equal(body.entityStatus.us.reverted, true);
    assert.ok(body.rule73Warning && body.rule73Warning.includes("Rule 7(3)"));
    assert.ok(body.warnings.some((warning: { code: string }) => warning.code === "entity_status_reverted"));
    assert.equal(body.artifactType, "india_complete_form2");
    const revalidationAudit = await withRuntimeRole(web, { tenantId: state.tenantId, userId: inventor.id, now: clock }, async (client) => {
      const rows = await client.query<{ event_type: string; details: Record<string, unknown> }>(
        "SELECT event_type, details FROM patent.audit_events WHERE matter_id = $1 AND event_type = 'entity_status_revalidated'",
        [state.matterEntityId],
      );
      return rows.rows;
    });
    assert.equal(revalidationAudit.length, 1);
    assert.equal(revalidationAudit[0].details.artifactType, "india_complete_form2");

    // Natural-person-only applicant confirmation is required for India natural-person Tier 1.
    clock = new Date("2026-01-20T12:00:00.000Z");
    const naturalResponse = await asUser(inventor, () => gateOps().recordEntityProof(state.matterEntityId, {
      jurisdiction: "IN",
      claimedStatus: "natural_person",
      evidenceType: "natural_person_confirmation",
      evidenceReference: "synthetic-natural-person-0001",
      verifiedAt: clock.toISOString(),
    }));
    const naturalRejected = await json(naturalResponse);
    assert.equal(naturalRejected.entityStatus.india.tier, "tier2");
    assert.equal(naturalRejected.entityStatus.india.reverted, true);
    const naturalFacts: ComplianceFacts = {
      ...facts,
      applicants: [{ applicantId: "app-np", name: "Synthetic Inventor", jurisdiction: "IN", isNaturalPerson: true }],
    };
    await asUser(inventor, () => gateOps().submitDeclarations(state.matterEntityId, naturalFacts));
    const acceptedNatural = await asUser(inventor, () => gateOps().recordEntityProof(state.matterEntityId, {
      jurisdiction: "IN",
      claimedStatus: "natural_person",
      evidenceType: "natural_person_confirmation",
      evidenceReference: "synthetic-natural-person-0002",
      verifiedAt: clock.toISOString(),
    }));
    const naturalBody = await json(acceptedNatural);
    assert.equal(naturalBody.entityStatus.india.tier, "tier1");
    assert.equal(naturalBody.entityStatus.india.status, "natural_person");
    assert.equal(naturalBody.entityStatus.india.label, "Natural Person");
  });

  await t.test("preserves existing IN/IN matter_export_posture when compliance_gates is upserted with real facts", async () => {
    const matterRes = await asUser(inventor, () => makeTenancyOperations(web, readIdentity, { now }).createMatter({
      title: "Synthetic IN posture survival matter",
    }));
    assert.equal(matterRes.status, 201);
    const { matterId } = await json<{ matterId: string }>(matterRes);

    await withRuntimeRole(web, { tenantId: state.tenantId, userId: inventor.id, now: clock }, async (client) => {
      await client.query(
        `INSERT INTO patent.matter_export_posture
           (tenant_id, matter_id, origin_jurisdiction, matter_jurisdiction, published, ffl_cleared,
            ffl_evidence, updated_by_user_id, updated_at)
         VALUES ($1, $2, 'IN', 'IN', false, false, '{}'::jsonb, $3, $4)`,
        [state.tenantId, matterId, inventor.id, clock.toISOString()],
      );
    });

    const facts = baseFacts();
    const submitted = await asUser(inventor, () => gateOps().submitDeclarations(matterId, facts));
    assert.equal(submitted.status, 200);

    const postureAfterSubmit = await withRuntimeRole(web, { tenantId: state.tenantId, userId: inventor.id, now: clock }, async (client) => {
      const res = await client.query<{ origin_jurisdiction: string; matter_jurisdiction: string; ffl_evidence: Record<string, unknown> }>(
        "SELECT origin_jurisdiction, matter_jurisdiction, ffl_evidence FROM patent.matter_export_posture WHERE tenant_id = $1 AND matter_id = $2",
        [state.tenantId, matterId],
      );
      return res.rows[0];
    });
    assert.equal(postureAfterSubmit.origin_jurisdiction, "IN");
    assert.equal(postureAfterSubmit.matter_jurisdiction, "IN");
    assert.equal(postureAfterSubmit.ffl_evidence.syncedFromComplianceGate, true);
  });

  await t.test("pure evaluator rejects missing disclosure declarations and unsupported AA instead of guessing", () => {
    const pure = evaluateCompliance({
      ...baseFacts(),
      hasPublicDisclosure: undefined,
      hasOfferForSale: false,
      hasPublicUse: false,
      conceptionLoci: [{ country: "AA" }],
      targetForeignFilingDate: null,
      targetFilingDates: {},
    }, [], [], null, new Date("2026-01-15T12:00:00.000Z"));
    assert.equal(pure.blocked, true);
    assert.ok(pure.blockingQuestions.some((item) => item.code === "hasPublicDisclosure_missing"));
    assert.ok(pure.blockingQuestions.some((item) => item.code === "target_date_missing"));
    assert.ok(pure.hardStops.some((item) => item.code === "unsupported_jurisdiction"));
    assert.equal(pure.features.llm, false);
    assert.equal(pure.features.sandbox, true);
    assert.equal(pure.features.factEntry, true);
  });
});
