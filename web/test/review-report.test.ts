import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import type { UserIdentity } from "../src/access";
import {
  buildReviewReport, findingSignature, makeReviewReportOperations, normalizeFinding,
  renderReviewReport, reportHash, updateFindingLifecycle,
} from "../src/review-report";
import { makeTenancyOperations } from "../src/tenancy";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};
type Identity = UserIdentity & { id: string };

test("canonical review report enums, stable finding lifecycle, render and blocked persistence", { timeout: 120_000 }, async (t) => {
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
  for (const file of (await readdir(new URL("../../db/migrations/", import.meta.url))).filter((f) => f.endsWith(".sql")).sort()) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }

  const clock = new Date("2026-04-03T10:00:00.000Z");
  const now = () => clock;
  const identities = new Map<string, Identity>();
  let current = "";
  const asUser = async <T>(identity: Identity, run: () => Promise<T>): Promise<T> => {
    current = identity.id;
    identities.set(current, identity);
    return run();
  };
  const readIdentity = async () => identities.get(current) ?? null;
  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const reports = makeReviewReportOperations(web, readIdentity, { now });
  const inventor: Identity = { id: "user_report_inventor", email: "report-inventor@example.test", emailVerified: true };
  const other: Identity = { id: "user_report_other", email: "report-other@example.test", emailVerified: true };

  await t.test("stable signatures, lifecycle transitions, canonical determinism and deterministic rendering", () => {
    const signature = findingSignature("CLAIM_GROUNDING", "C1.E1", "GROUNDING_GAP");
    assert.equal(signature.key, "CLAIM_GROUNDING|C1.E1|GROUNDING_GAP");
    const normalized = normalizeFinding({
      ruleId: "CLAIM_GROUNDING", targetId: "C1.E1", code: "GROUNDING_GAP",
      severity: "hard_block", message: "Element is ungrounded.",
    }, 1);
    assert.equal(normalized.status, "open");
    assert.equal(normalized.firstSeenRound, 1);
    assert.deepEqual(normalized.signature, { ruleId: "CLAIM_GROUNDING", targetId: "C1.E1", code: "GROUNDING_GAP" });
    const resolved = updateFindingLifecycle([normalized], [], { round: 2 });
    assert.equal(resolved[0].status, "resolved");
    assert.equal(resolved[0].resolvedRound, 2);
    const stale = updateFindingLifecycle([normalized], [], {
      round: 2, staleTargets: new Set(["C1.E1"]),
    });
    assert.equal(stale[0].status, "stale");
    const newFinding = {
      ruleId: "DETECTABILITY", targetId: "tree", code: "DETECTABILITY_SOFT_TIER",
      severity: "soft_block", message: "Soft tier.",
    };
    const key = "DETECTABILITY|tree|DETECTABILITY_SOFT_TIER";
    const waived = updateFindingLifecycle([normalized], [newFinding], {
      round: 2, waivedSignatures: new Set([key]),
    });
    const map = new Map(waived.map((finding) => [finding.signatureKey, finding]));
    assert.equal(map.get("CLAIM_GROUNDING|C1.E1|GROUNDING_GAP")?.status, "resolved");
    assert.equal(map.get(key)?.status, "waived");
    // Resolved finding reopens when it recurs.
    const reopened = updateFindingLifecycle(resolved, [normalized], { round: 3 });
    assert.equal(reopened.find((finding) => finding.signatureKey === signature.key)?.status, "open");
    const input = {
      runId: "run-1", matterId: "matter-1", round: 1, stage: "LAYER2_JUDGES", verdict: "BLOCKED",
      findings: [{
        ruleId: "ELIGIBILITY", targetId: "specification", code: "ELIGIBILITY_HARD_BLOCK",
        severity: "hard_block", message: "Statutory hard block.",
      }],
      questions: [
        { questionId: "q1", text: "Which mechanism ties the effect?" },
        { questionId: "q2", text: "Answered question", status: "answered" },
      ],
      judges: [{
        judgeId: "judge_a", kind: "StructuredJudge", model: "model-a", family: "openai",
        temperature: 0, rubricVersion: "production-rubrics-v1",
        axes: [{ axis: "eligibility", score: 0.55, band: "hard", rationale: "purely mathematical" }],
      }, {
        judgeId: "judge_b", kind: "LLMJudge", model: "model-b", family: "anthropic",
        temperature: 0, rubricVersion: "production-rubrics-v1",
        axes: [{ axis: "eligibility", score: 0.52, band: "hard", rationale: "no practical application" }],
      }],
      disagreements: [],
      waivers: [{
        waiverId: "11111111-1111-4111-8111-111111111111", axis: "detectability",
        tier: "detectability_soft", mode: "A", verifiedPractitioner: false, reason: "acknowledged",
      }],
      fixTasks: [{ fixClass: "ELIGIBILITY_EVIDENCE", ruleId: "ELIGIBILITY", targetId: "specification", code: "ELIGIBILITY_HARD_BLOCK" }],
      escalations: [{ code: "NO_PROGRESS", message: "No revision changed." }],
      evidenceTraceMap: {
        "C1.E1": { kind: "claim_element", kgNodeIds: ["KG.N0001"], refs: [] },
        "KG.N0001": { kind: "kg_node", type: "COMPONENT", provenance: "INVENTOR_ATTESTED", refs: ["p1"] },
      },
      asFiledAudit: { hasAddedMatter: true, addedMatter: [{ targetId: "p2" }] },
    };
    const reportA = buildReviewReport(input as any);
    const reportB = buildReviewReport(structuredClone(input) as any);
    assert.equal(reportA.reportHash, reportB.reportHash);
    assert.equal(reportA.canonicalJson, reportB.canonicalJson);
    assert.equal(reportA.reportHash, reportHash(reportA as any));
    assert.equal(reportA.blocked, true);
    assert.equal(reportA.stage, "LAYER2_JUDGES");
    assert.equal(reportA.verdict, "BLOCKED");
    assert.equal(reportA.openQuestions.length, 1);
    assert.equal(reportA.openQuestions[0].questionId, "q1");
    assert.equal(reportA.summary.hardBlockCount, 1);
    assert.equal(reportA.findings[0].signatureKey, "ELIGIBILITY|specification|ELIGIBILITY_HARD_BLOCK");
    assert.throws(() => buildReviewReport({ ...input, stage: "NOT_A_STAGE" } as any));
    assert.throws(() => buildReviewReport({ ...input, verdict: "MAYBE" } as any));
    const rendered = renderReviewReport(reportA);
    for (const expected of [
      "Review Report — BLOCKED", "Stage: LAYER2_JUDGES", "ELIGIBILITY / specification / ELIGIBILITY_HARD_BLOCK",
      "judge_a", "judge_b", "score=0.55", "rationale=no practical application",
      "acknowledged", "NO_PROGRESS", "Which mechanism ties the effect?",
      "C1.E1", "KG.N0001",
    ]) {
      assert.ok(rendered.includes(expected), expected);
    }
    const awaitReport = buildReviewReport({ ...input, verdict: "AWAITING_HUMAN", stage: "FIX_LOOP" } as any);
    assert.equal(awaitReport.blocked, true);
    assert.ok(renderReviewReport(awaitReport).includes("Review Report — AWAITING_HUMAN"));
  });

  await t.test("persists canonical report even when blocked, transitions lifecycle states and serves latest across RLS", async () => {
    const matterRes = await asUser(inventor, () => tenancy.createMatter({ title: "Synthetic report matter" }));
    assert.equal(matterRes.status, 201);
    const matterId = (await matterRes.json()).matterId as string;
    const otherMatter = await asUser(other, () => tenancy.createMatter({ title: "Other report matter" }));
    assert.equal(otherMatter.status, 201);
    const otherMatterId = (await otherMatter.json()).matterId as string;
    const runId = randomUUID();
    const blockedInput = {
      runId, round: 1, stage: "AS_FILED_AUDIT", verdict: "BLOCKED",
      findings: [
        {
          ruleId: "AS_FILED_BASELINE", targetId: "priority_export", code: "ADDED_MATTER",
          severity: "hard_block", message: "Priority-claiming export blocked by ADDED_MATTER.",
        },
        {
          ruleId: "ANTECEDENT_SUPPORT", targetId: "C1:widget", code: "ANTECEDENT_MISSING",
          severity: "hard_block", message: "Antecedent lacks support.",
        },
      ],
      questions: [{ questionId: "q-open", text: "Where is the widget introduced?" }],
      judges: [{
        judgeId: "judge_struct", kind: "StructuredJudge", model: "m1", family: "openai",
        temperature: 0, rubricVersion: "production-rubrics-v1",
        axes: [{ axis: "enablement", score: 0.6, band: "hard", rationale: "missing mechanism" }],
      }],
      disagreements: [],
      waivers: [],
      fixTasks: [{ fixClass: "SPEC_SUPPORT", ruleId: "ANTECEDENT_SUPPORT", targetId: "C1:widget", code: "ANTECEDENT_MISSING" }],
      escalations: [{ code: "HUMAN_REVIEW", message: "Blocked runs still persist." }],
      evidenceTraceMap: { "C1:widget": { kind: "claim_element", refs: ["KG.N0002"] } },
      asFiledAudit: { hasAddedMatter: true, addedMatter: [{ targetId: "C1.E3" }] },
    };
    const persisted = await asUser(inventor, () => reports.persist(matterId, blockedInput));
    assert.equal(persisted.status, 201);
    const persistedBody = await persisted.json();
    const canonical = buildReviewReport({ ...blockedInput, matterId } as any);
    assert.equal(persistedBody.reportHash, canonical.reportHash);
    assert.equal(persistedBody.verdict, "BLOCKED");
    assert.ok(persistedBody.rendered.includes("ADDED_MATTER"));
    const row = await adminDb.query(
      "SELECT stage, verdict, blocked, report_hash, canonical_json FROM patent.review_reports WHERE report_id = $1",
      [persistedBody.reportId],
    );
    assert.equal(row.rows[0].stage, "AS_FILED_AUDIT");
    assert.equal(row.rows[0].verdict, "BLOCKED");
    assert.equal(row.rows[0].blocked, true);
    assert.equal(row.rows[0].report_hash, canonical.reportHash);
    await assert.rejects(adminDb.query("UPDATE patent.review_reports SET verdict = 'PASS' WHERE report_id = $1", [persistedBody.reportId]));
    await assert.rejects(adminDb.query("DELETE FROM patent.review_reports WHERE report_id = $1", [persistedBody.reportId]));
    // Latest for inventor is this report; other tenant cannot read or write it.
    const latest = await asUser(inventor, () => reports.latest(matterId));
    assert.equal(latest.status, 200);
    const latestBody = await latest.json();
    assert.equal(latestBody.reportHash, canonical.reportHash);
    assert.ok(latestBody.rendered.includes("Review Report — BLOCKED"));
    assert.equal((await asUser(other, () => reports.latest(matterId))).status, 404);
    assert.equal((await asUser(inventor, () => reports.persist(otherMatterId, blockedInput))).status, 404);
    // Second round resolves one finding, waives another, and updates lifecycle.
    const waivedKey = "AS_FILED_BASELINE|priority_export|ADDED_MATTER";
    const blockedFindings = canonical.findings;
    const secondFindings = updateFindingLifecycle(blockedFindings, [
      {
        ruleId: "AS_FILED_BASELINE", targetId: "priority_export", code: "ADDED_MATTER",
        severity: "hard_block", message: "Priority-claiming export waived by practitioner decision.",
      },
      {
        ruleId: "FORMAT", targetId: "abstract", code: "ABSTRACT_TOO_LONG",
        severity: "hard_block", message: "Abstract too long.",
      },
    ], { round: 2, waivedSignatures: new Set([waivedKey]) }).map((finding) => ({ ...finding }));
    const secondReport = {
      ...blockedInput, round: 2, stage: "FIX_LOOP", verdict: "AWAITING_HUMAN",
      findings: secondFindings, questions: [],
      fixTasks: [{ fixClass: "FORMAT_PARITY", ruleId: "FORMAT", targetId: "abstract", code: "ABSTRACT_TOO_LONG" }],
    };
    const persisted2 = await asUser(inventor, () => reports.persist(matterId, secondReport));
    assert.equal(persisted2.status, 201);
    const lifecycles = await adminDb.query(
      "SELECT signature_key, status, resolved_round FROM patent.review_finding_lifecycles WHERE matter_id = $1 AND run_id = $2 ORDER BY signature_key",
      [matterId, runId],
    );
    const life = new Map(lifecycles.rows.map((entry) => [entry.signature_key, entry]));
    assert.equal(life.get("AS_FILED_BASELINE|priority_export|ADDED_MATTER")?.status, "waived");
    const resolvedLife = life.get("ANTECEDENT_SUPPORT|C1:widget|ANTECEDENT_MISSING");
    assert.equal(resolvedLife?.status, "resolved");
    assert.equal(resolvedLife?.resolved_round, 2);
    assert.equal(life.get("FORMAT|abstract|ABSTRACT_TOO_LONG")?.status, "open");
    const latest2 = await asUser(inventor, () => reports.latest(matterId));
    assert.equal((await latest2.json()).report.verdict, "AWAITING_HUMAN");
    // Invalid enum input rejected before storage.
    const invalid = await asUser(inventor, () => reports.persist(matterId, { ...blockedInput, stage: "BOGUS" }));
    assert.equal(invalid.status, 422);
  });
});
