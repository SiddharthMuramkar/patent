import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool } from "pg";
import type { UserIdentity } from "../src/access";
import {
  LLMJudge, RUBRIC_VERSION, StructuredJudge, authorizeWaiver, evaluateRubricAxis,
  makeRubricOperations, rubricAxes, runLayer2Panel, validateJudgePanel,
  type JudgeAxisResult, type JudgeDefinition, type RubricAxis,
} from "../src/rubrics";
import { makeTenancyOperations } from "../src/tenancy";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};
const sha256 = (value: string) => createHash("sha256").update(value).digest("hex");
type Identity = UserIdentity & { id: string };

const passingPayload = {
  detectability: { claims: [{ claimId: "C1", score: 0.80, tag: "wire_api_observable" }] },
  dividedInfringement: { singleActorClean: true, dividedActorsCount: 1 },
  eligibility: {
    purelyBusinessMentalMath: false, practicalApplicationBeyondGeneric: true,
    india10_4StepByStep: true, technicalEffectGrounded: true,
  },
  enablement: { unmappedFunctionalTermsCount: 0, criticalUndueExperimentationGaps: 0, ungroundedMechanismElements: [] },
  antiParroting: {
    ungroundedLimitationsCount: 0, ungroundedAssertionsCount: 0, epoGoldStandardDerivable: true,
    mechanismBeyondClaimText: true, mechanismJudgeScore: 0.85, overlapScore: 0.1,
  },
};

function judge(
  kind: "StructuredJudge" | "LLMJudge",
  judgeId: string,
  family: string,
  evaluator: (axis: RubricAxis, payload: Record<string, unknown>) => JudgeAxisResult,
  options: { temperature?: number; rubricVersion?: string } = {},
): JudgeDefinition {
  const cls = kind === "StructuredJudge" ? StructuredJudge : LLMJudge;
  return new cls(judgeId, `model-${family}`, family, evaluator, options.rubricVersion ?? RUBRIC_VERSION, options.temperature ?? 0);
}

function simpleJudge(
  kind: "StructuredJudge" | "LLMJudge",
  judgeId: string,
  family: string,
  scores: Partial<Record<RubricAxis, number>> = {},
  extra: Partial<Record<RubricAxis, Partial<JudgeAxisResult>>> = {},
  options: { temperature?: number; rubricVersion?: string } = {},
): JudgeDefinition {
  return judge(kind, judgeId, family, (axis) => ({
    score: scores[axis] ?? 0.85,
    rationale: `${judgeId} rationale for ${axis}`,
    ...(extra[axis] ?? {}),
  }), options);
}

test("Layer 2 five production rubrics, cross-family two-judge gating, waivers and real Postgres authority checks", { timeout: 120_000 }, async (t) => {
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

  let clock = new Date("2026-04-04T10:00:00.000Z");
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
  const rubrics = makeRubricOperations(web, readIdentity, { now });

  const firmOwner: Identity = {
    id: "user_rubric_owner", email: "rubric-owner@firm.example.test", emailVerified: true,
    orgId: "org_firm_rubric", orgRole: "tenant_owner", orgName: "Rubric IP LLP",
  };
  const firmPractitioner: Identity = {
    id: "user_rubric_prac", email: "rubric-prac@firm.example.test", emailVerified: true,
    orgId: "org_firm_rubric", orgRole: "practitioner",
  };
  const firmAssociate: Identity = {
    id: "user_rubric_assoc", email: "rubric-assoc@firm.example.test", emailVerified: true,
    orgId: "org_firm_rubric", orgRole: "member",
  };
  const inventor: Identity = {
    id: "user_rubric_inventor", email: "rubric-inventor@example.test", emailVerified: true,
  };

  await t.test("all five rubric axes enforce exact thresholds and hard statutory/grounding rules", () => {
    assert.deepEqual([...rubricAxes], ["detectability", "divided_infringement", "eligibility", "enablement", "anti_parroting"]);
    // Detectability tags and thresholds.
    const detectPass = evaluateRubricAxis("detectability", {
      score: 0.8, rationale: "observable API",
      claims: [
        { claimId: "C1", score: 0.70, tag: "wire_api_observable" },
        { claimId: "C2", score: 0.50, tag: "server_blackbox" },
        { claimId: "C3", score: 0.72, tag: "client_ui_binary" },
        { claimId: "C4", score: 0.75, tag: "mixed" },
      ],
    }, {}, "StructuredJudge");
    assert.equal(detectPass.band, "pass");
    const detectSoft = evaluateRubricAxis("detectability", {
      score: 0.6, rationale: "soft",
      claims: [{ claimId: "C1", score: 0.69, tag: "mixed" }],
    }, {}, "StructuredJudge");
    assert.equal(detectSoft.band, "soft");
    assert.equal(detectSoft.requiresWaiverTier, "detectability_soft");
    const detectHard = evaluateRubricAxis("detectability", {
      score: 0.95, rationale: "blackbox",
      claims: [{ claimId: "C1", score: 0.95, tag: "server_blackbox" }],
    }, {}, "StructuredJudge");
    assert.equal(detectHard.band, "hard");
    const retainedLow = evaluateRubricAxis("detectability", {
      score: 0.8, rationale: "retained claim below 0.50",
      claims: [
        { claimId: "C1", score: 0.80, tag: "wire_api_observable" },
        { claimId: "C2", score: 0.49, tag: "wire_api_observable" },
      ],
    }, {}, "StructuredJudge");
    assert.equal(retainedLow.band, "hard");
    assert.equal(evaluateRubricAxis("detectability", { score: 0.49, rationale: "x" }, {}, "StructuredJudge").band, "hard");
    // Divided infringement and Akamai factual basis + judge confirmation.
    assert.equal(evaluateRubricAxis("divided_infringement", { score: 0.9, rationale: "x" }, {
      dividedInfringement: { singleActorClean: false, dividedActorsCount: 1 },
    }, "StructuredJudge").band, "hard");
    assert.equal(evaluateRubricAxis("divided_infringement", { score: 0.9, rationale: "x" }, {
      dividedInfringement: { singleActorClean: true, dividedActorsCount: 2 },
    }, "StructuredJudge").band, "hard");
    const akamaiPayload = {
      dividedInfringement: {
        singleActorClean: true, dividedActorsCount: 2,
        akamaiAttribution: {
          theory: "direction_control", specificationBasis: "spec para 12 controls the other actor",
          judgeConfirmed: true,
        },
      },
    };
    assert.equal(evaluateRubricAxis("divided_infringement", { score: 0.9, rationale: "confirmed" },
      akamaiPayload, "StructuredJudge").band, "pass");
    const missingBasis = structuredClone(akamaiPayload);
    missingBasis.dividedInfringement.akamaiAttribution.specificationBasis = "";
    assert.equal(evaluateRubricAxis("divided_infringement", { score: 0.9, rationale: "no basis" },
      missingBasis, "StructuredJudge").band, "hard");
    const jointEnterprise = structuredClone(akamaiPayload);
    jointEnterprise.dividedInfringement.akamaiAttribution.theory = "joint_enterprise";
    assert.equal(evaluateRubricAxis("divided_infringement", { score: 0.9, rationale: "confirmed" },
      jointEnterprise, "StructuredJudge").band, "pass");
    // US 101 / India 3(k) thresholds and statutory hard blocks.
    for (const [score, band] of [[0.75, "pass"], [0.74, "soft"], [0.60, "soft"], [0.59, "hard"]] as const) {
      assert.equal(evaluateRubricAxis("eligibility", { score, rationale: "x" }, {}, "StructuredJudge").band, band);
    }
    const softEligibility = evaluateRubricAxis("eligibility", { score: 0.65, rationale: "x" }, {}, "StructuredJudge");
    assert.equal(softEligibility.requiresWaiverTier, "eligibility_101_3k_soft");
    assert.equal(evaluateRubricAxis("eligibility", { score: 0.95, rationale: "business" }, {
      eligibility: { purelyBusinessMentalMath: true },
    }, "StructuredJudge").band, "hard");
    assert.equal(evaluateRubricAxis("eligibility", { score: 0.95, rationale: "generic processor+memory" }, {
      eligibility: { practicalApplicationBeyondGeneric: false },
    }, "StructuredJudge").band, "hard");
    assert.equal(evaluateRubricAxis("eligibility", { score: 0.95, rationale: "India 10(4) missing" }, {
      eligibility: { india10_4StepByStep: false },
    }, "StructuredJudge").band, "hard");
    // Enablement.
    assert.equal(evaluateRubricAxis("enablement", { score: 0.75, rationale: "ok" }, {}, "StructuredJudge").band, "pass");
    assert.equal(evaluateRubricAxis("enablement", { score: 0.74, rationale: "low" }, {}, "StructuredJudge").band, "hard");
    assert.equal(evaluateRubricAxis("enablement", { score: 0.95, rationale: "unmapped" }, {
      enablement: { unmappedFunctionalTermsCount: 1 },
    }, "StructuredJudge").band, "hard");
    assert.equal(evaluateRubricAxis("enablement", { score: 0.95, rationale: "critical gap" }, {
      enablement: { criticalUndueExperimentationGaps: 1 },
    }, "StructuredJudge").band, "hard");
    assert.equal(evaluateRubricAxis("enablement", { score: 0.95, rationale: "ungrounded" }, {
      enablement: { ungroundedMechanismElements: ["C1.E1"] },
    }, "StructuredJudge").band, "hard");
    // Anti-parroting & Art. 123(2).
    assert.equal(evaluateRubricAxis("anti_parroting", { score: 0.85, rationale: "grounded" }, {
      antiParroting: { mechanismJudgeScore: 0.75, mechanismBeyondClaimText: true, overlapScore: 0.29 },
    }, "StructuredJudge").band, "pass");
    assert.equal(evaluateRubricAxis("anti_parroting", { score: 0.85, rationale: "no mechanism" }, {
      antiParroting: { mechanismBeyondClaimText: false },
    }, "StructuredJudge").band, "hard");
    assert.equal(evaluateRubricAxis("anti_parroting", { score: 0.85, rationale: "mech low" }, {
      antiParroting: { mechanismJudgeScore: 0.74 },
    }, "StructuredJudge").band, "hard");
    assert.equal(evaluateRubricAxis("anti_parroting", { score: 0.85, rationale: "overlap trigger" }, {
      antiParroting: { overlapScore: 0.50, mechanismJudgeScore: 0.85 },
    }, "StructuredJudge").band, "hard");
    const hardUngrounded = evaluateRubricAxis("anti_parroting", { score: 0.85, rationale: "ungrounded" }, {
      antiParroting: { ungroundedLimitationsCount: 1, mechanismJudgeScore: 0.85 },
    }, "StructuredJudge");
    assert.equal(hardUngrounded.band, "hard");
    const prompt = evaluateRubricAxis("anti_parroting", { score: 0.85, rationale: "needs sign-off" }, {
      antiParroting: {
        ungroundedLimitationsCount: 1, mechanismJudgeScore: 0.85,
        disposition: "PROPOSED_REQUIRING_INVENTOR_SIGN_OFF",
      },
    }, "StructuredJudge");
    assert.equal(prompt.band, "hard");
    assert.equal(prompt.ratificationPrompt, true);
    assert.equal(evaluateRubricAxis("anti_parroting", { score: 0.85, rationale: "ratified" }, {
      antiParroting: {
        ungroundedLimitationsCount: 1, mechanismJudgeScore: 0.85,
        disposition: "PROPOSED_REQUIRING_INVENTOR_SIGN_OFF", inventorRatifiedIntoKg: true,
      },
    }, "StructuredJudge").band, "pass");
    assert.equal(evaluateRubricAxis("anti_parroting", { score: 0.85, rationale: "Art 123" }, {
      antiParroting: { epoGoldStandardDerivable: false, mechanismJudgeScore: 0.85 },
    }, "StructuredJudge").band, "hard");
    assert.throws(() => evaluateRubricAxis("eligibility", { score: 1.2, rationale: "bad" }));
    assert.throws(() => evaluateRubricAxis("eligibility", { score: 0.8, rationale: "" }, {}, "LLMJudge"));
  });

  await t.test("cross-family StructuredJudge + LLMJudge at temperature 0 with minimum-score gating, no averaging and no single-judge pass", () => {
    const structured = simpleJudge("StructuredJudge", "judge_a", "openai");
    const llm = simpleJudge("LLMJudge", "judge_b", "anthropic");
    assert.deepEqual(validateJudgePanel([structured, llm], "google"), []);
    const passed = runLayer2Panel([structured, llm], { drafterFamily: "google", payload: passingPayload });
    assert.equal(passed.status, "passed");
    assert.equal(passed.judgeRecords.length, 2);
    assert.ok(passed.judgeRecords.every((record) => (record.axes as any[]).every((axis) => axis.rationale)));
    // Drafter family excluded and distinct families required.
    const sameDrafter = simpleJudge("LLMJudge", "judge_c", "google");
    assert.equal(runLayer2Panel([structured, sameDrafter], { drafterFamily: "google", payload: passingPayload }).escalationCode,
      "CROSS_FAMILY_VIOLATION");
    const twinFamily = simpleJudge("LLMJudge", "judge_d", "openai");
    assert.equal(runLayer2Panel([structured, twinFamily], { drafterFamily: "google", payload: passingPayload }).escalationCode,
      "CROSS_FAMILY_VIOLATION");
    // Missing judge, third judge, wrong kind, temperature, rubric pin.
    const single = runLayer2Panel([structured], { drafterFamily: "google", payload: passingPayload });
    assert.equal(single.status, "awaiting_human");
    assert.equal(single.escalationCode, "MISSING_JUDGE");
    const third = simpleJudge("LLMJudge", "judge_e", "mistral");
    assert.equal(runLayer2Panel([structured, llm, third], { drafterFamily: "google", payload: passingPayload }).escalationCode,
      "TOO_MANY_JUDGES");
    const hot = simpleJudge("LLMJudge", "judge_hot", "anthropic", {}, {}, { temperature: 0.1 });
    assert.equal(runLayer2Panel([structured, hot], { drafterFamily: "google", payload: passingPayload }).escalationCode,
      "JUDGE_TEMPERATURE_NONZERO");
    const pinnedOld = simpleJudge("LLMJudge", "judge_old", "anthropic", {}, {}, { rubricVersion: "old-v0" });
    assert.equal(runLayer2Panel([structured, pinnedOld], { drafterFamily: "google", payload: passingPayload }).escalationCode,
      "RUBRIC_VERSION_MISMATCH");
    const bothStructured = simpleJudge("StructuredJudge", "judge_s2", "anthropic");
    assert.equal(runLayer2Panel([structured, bothStructured], { drafterFamily: "google", payload: passingPayload }).escalationCode,
      "JUDGE_KIND_REQUIRED");
    // LLMJudge must give a reason.
    const emptyReason = new LLMJudge("judge_empty", "model-x", "anthropic", () => ({ score: 0.9, rationale: "" }));
    const noReason = runLayer2Panel([structured, emptyReason], { drafterFamily: "google", payload: passingPayload });
    assert.equal(noReason.status, "awaiting_human");
    assert.equal(noReason.escalationCode, "JUDGE_EVALUATION_INVALID");
    // Minimum-score gating: bands must agree; one pass and one soft is disagreement, never averaged or auto-passed.
    const passEligibility = simpleJudge("StructuredJudge", "judge_f", "openai", { eligibility: 0.85 });
    const softEligibility = simpleJudge("LLMJudge", "judge_g", "anthropic", { eligibility: 0.65 });
    const disagreement = runLayer2Panel([passEligibility, softEligibility], {
      drafterFamily: "google", payload: passingPayload,
    });
    assert.equal(disagreement.status, "awaiting_human");
    assert.equal(disagreement.escalationCode, "JUDGE_DISAGREEMENT");
    assert.equal(disagreement.disagreements[0].axis, "eligibility");
    assert.ok(disagreement.disagreements[0].judgeA && disagreement.disagreements[0].judgeB);
    // Both soft -> soft tier (no averaging to pass).
    const softA = simpleJudge("StructuredJudge", "judge_h", "openai", { eligibility: 0.65 });
    const softB = simpleJudge("LLMJudge", "judge_i", "anthropic", { eligibility: 0.61 });
    const softResult = runLayer2Panel([softA, softB], { drafterFamily: "google", payload: passingPayload });
    assert.equal(softResult.status, "soft_tier");
    assert.equal(softResult.axes.eligibility.band, "soft");
    assert.equal(softResult.axes.eligibility.score, 0.61);
    // Both pass with differing high scores uses minimum score (still >= threshold).
    const highA = simpleJudge("StructuredJudge", "judge_j", "openai", { eligibility: 0.91 });
    const highB = simpleJudge("LLMJudge", "judge_k", "anthropic", { eligibility: 0.82 });
    const high = runLayer2Panel([highA, highB], { drafterFamily: "google", payload: passingPayload });
    assert.equal(high.status, "passed");
    assert.equal(high.axes.eligibility.score, 0.82);
    // Missing judge response / exception escalates rather than passing.
    const failing = judge("LLMJudge", "judge_timeout", "anthropic", (axis) => {
      if (axis === "enablement") throw new Error("timeout");
      return { score: 0.9, rationale: "ok" };
    });
    const missing = runLayer2Panel([structured, failing], { drafterFamily: "google", payload: passingPayload });
    assert.equal(missing.status, "awaiting_human");
    assert.equal(missing.escalationCode, "JUDGE_EVALUATION_INVALID");
    // Ratification prompt escalates awaiting_human.
    const ratificationPayload = {
      ...passingPayload,
      antiParroting: {
        ...passingPayload.antiParroting,
        ungroundedLimitationsCount: 1, disposition: "PROPOSED_REQUIRING_INVENTOR_SIGN_OFF",
      },
    };
    const ratification = runLayer2Panel([structured, llm], {
      drafterFamily: "google", payload: ratificationPayload,
    });
    assert.equal(ratification.status, "awaiting_human");
    assert.equal(ratification.escalationCode, "RATIFICATION_REQUIRED");
  });

  await t.test("pure waiver authority and real Postgres Mode A/B, hard-block, jurisdiction and expiry checks", async () => {
    assert.equal(authorizeWaiver({
      mode: "A", tier: "detectability_soft", reason: "ack",
    }).allowed, true);
    assert.equal(authorizeWaiver({
      mode: "A", tier: "eligibility_101_3k_soft", reason: "legal",
    }).code, "MODE_A_LEGAL_WAIVER_FORBIDDEN");
    assert.equal(authorizeWaiver({
      mode: "B", tier: "eligibility_101_3k_soft", reason: "legal",
      isVerifiedPractitioner: false, jurisdiction: "US", requiredJurisdiction: "US",
    }).code, "VERIFIED_PRACTITIONER_REQUIRED");
    assert.equal(authorizeWaiver({
      mode: "B", tier: "eligibility_101_3k_soft", reason: "legal",
      isVerifiedPractitioner: true, jurisdiction: "IN", requiredJurisdiction: "US",
    }).code, "VERIFIED_PRACTITIONER_REQUIRED");
    assert.equal(authorizeWaiver({
      mode: "B", tier: "eligibility_101_3k_soft", reason: "legal",
      isVerifiedPractitioner: true, jurisdiction: "US", requiredJurisdiction: "US",
    }).allowed, true);
    assert.equal(authorizeWaiver({
      mode: "B", tier: "detectability_hard", reason: "hard",
      isVerifiedPractitioner: true, jurisdiction: "US",
    }).code, "HARD_BLOCK_NOT_WAIVABLE");
    assert.equal(authorizeWaiver({
      mode: "B", tier: "detectability_soft", reason: "x", actorMatterRole: "inventor_attester",
    }).allowed, true);

    // Provision firm and personal tenants via real tenancy ops, then exercise SQL authority RPC.
    await asUser(firmOwner, () => tenancy.context());
    await asUser(firmPractitioner, () => tenancy.context());
    await asUser(firmAssociate, () => tenancy.context());
    const firmMatterRes = await asUser(firmOwner, () => tenancy.createMatter({ title: "Rubric firm matter" }));
    assert.equal(firmMatterRes.status, 201);
    const firmMatterId = (await firmMatterRes.json()).matterId as string;
    assert.equal((await asUser(firmOwner, () => tenancy.grantMatterMember(firmMatterId, {
      userId: firmPractitioner.id, role: "practitioner_reviewer",
    }))).status, 201);
    assert.equal((await asUser(firmOwner, () => tenancy.grantMatterMember(firmMatterId, {
      userId: firmAssociate.id, role: "inventor_attester",
    }))).status, 201);
    const expiresAt = new Date(clock.getTime() + 5 * 24 * 3_600_000).toISOString();
    const registered = await asUser(firmOwner, () => tenancy.registerPractitionerVerification({
      userId: firmPractitioner.id, jurisdiction: "US", registrationNumber: "US-RUBRIC-1",
      registerName: "Synthetic USPTO Register",
      evidence: {
        sourceUrl: "https://register.example.test/US-RUBRIC-1",
        checkedAt: clock.toISOString(), snapshotSha256: sha256("rubric-practitioner"),
      },
      expiresAt,
    }));
    assert.equal(registered.status, 201);
    // Tenant owner and unverified member cannot waive legal-risk soft tiers.
    const ownerLegal = await asUser(firmOwner, () => rubrics.requestWaiver(firmMatterId, {
      axis: "eligibility_101_3k", tier: "eligibility_101_3k_soft", jurisdiction: "US", reason: "owner cannot",
    }));
    assert.equal(ownerLegal.status, 403);
    assert.match((await ownerLegal.json()).error, /tenant owner/i);
    const unverifiedLegal = await asUser(firmAssociate, () => rubrics.requestWaiver(firmMatterId, {
      axis: "eligibility_101_3k", tier: "eligibility_101_3k_soft", jurisdiction: "US", reason: "unverified cannot",
    }));
    assert.equal(unverifiedLegal.status, 403);
    // Verified jurisdiction-matched practitioner can waive legal-risk soft tier with reasoned audit.
    const legal = await asUser(firmPractitioner, () => rubrics.requestWaiver(firmMatterId, {
      axis: "eligibility_101_3k", tier: "eligibility_101_3k_soft", jurisdiction: "US",
      reason: "Verified practitioner reasoned legal-risk waiver", details: { claimId: "C1" },
    }));
    assert.equal(legal.status, 201);
    const legalBody = await legal.json();
    assert.equal(legalBody.mode, "B");
    assert.equal(legalBody.verifiedPractitioner, true);
    assert.ok(legalBody.authorityActionId);
    const waiverRow = await adminDb.query(
      "SELECT axis, tier, mode, verified_practitioner, reason, authority_action_id FROM patent.verification_waivers WHERE waiver_id = $1",
      [legalBody.waiverId],
    );
    assert.deepEqual(waiverRow.rows[0], {
      axis: "eligibility_101_3k", tier: "eligibility_101_3k_soft", mode: "B",
      verified_practitioner: true, reason: "Verified practitioner reasoned legal-risk waiver",
      authority_action_id: legalBody.authorityActionId,
    });
    const action = await adminDb.query(
      "SELECT action_type, actor_user_id FROM patent.practitioner_authority_actions WHERE action_id = $1",
      [legalBody.authorityActionId],
    );
    assert.deepEqual(action.rows[0], { action_type: "legal_risk_soft_tier_waiver", actor_user_id: firmPractitioner.id });
    const audit = await adminDb.query(
      "SELECT event_type FROM patent.audit_events WHERE subject_id = $1 AND tenant_id = (SELECT tenant_id FROM patent.matters WHERE matter_id = $2)",
      [legalBody.waiverId, firmMatterId],
    );
    assert.ok(audit.rows.some((row) => row.event_type === "verification_soft_tier_waiver"));
    // Wrong jurisdiction and expired verification fail.
    const wrongJurisdiction = await asUser(firmPractitioner, () => rubrics.requestWaiver(firmMatterId, {
      axis: "eligibility_101_3k", tier: "eligibility_101_3k_soft", jurisdiction: "IN", reason: "wrong jurisdiction",
    }));
    assert.equal(wrongJurisdiction.status, 403);
    // Hard block never waivable even for verified practitioner.
    const hardBlock = await asUser(firmPractitioner, () => rubrics.requestWaiver(firmMatterId, {
      axis: "eligibility_101_3k", tier: "detectability_hard", jurisdiction: "US", reason: "hard block",
    }));
    assert.equal(hardBlock.status, 422);
    // Missing reason rejected.
    const noReason = await asUser(firmPractitioner, () => rubrics.requestWaiver(firmMatterId, {
      axis: "eligibility_101_3k", tier: "eligibility_101_3k_soft", jurisdiction: "US", reason: " ",
    }));
    assert.equal(noReason.status, 422);
    // Mode B detectability soft can be acknowledged by inventor attester or waived by verified practitioner.
    const modeBDetect = await asUser(firmAssociate, () => rubrics.requestWaiver(firmMatterId, {
      axis: "detectability", tier: "detectability_soft", jurisdiction: "US",
      reason: "Inventor attester detectability acknowledgment",
    }));
    assert.equal(modeBDetect.status, 201);
    assert.equal((await modeBDetect.json()).verifiedPractitioner, false);
    const modeBPractDetect = await asUser(firmPractitioner, () => rubrics.requestWaiver(firmMatterId, {
      axis: "detectability", tier: "detectability_soft", jurisdiction: "US",
      reason: "Practitioner detectability override",
    }));
    assert.equal(modeBPractDetect.status, 201);
    assert.equal((await modeBPractDetect.json()).verifiedPractitioner, true);
    // Mode A inventor: detectability soft acknowledgement allowed; legal-risk forbidden.
    await asUser(inventor, () => tenancy.context());
    const personalMatterRes = await asUser(inventor, () => tenancy.createMatter({ title: "Rubric personal matter" }));
    assert.equal(personalMatterRes.status, 201);
    const personalMatterId = (await personalMatterRes.json()).matterId as string;
    const modeADetect = await asUser(inventor, () => rubrics.requestWaiver(personalMatterId, {
      axis: "detectability", tier: "detectability_soft", jurisdiction: "US",
      reason: "Inventor acknowledged detectability soft tier",
    }));
    assert.equal(modeADetect.status, 201);
    const modeADetectBody = await modeADetect.json();
    assert.equal(modeADetectBody.mode, "A");
    assert.equal(modeADetectBody.verifiedPractitioner, false);
    const modeALegal = await asUser(inventor, () => rubrics.requestWaiver(personalMatterId, {
      axis: "eligibility_101_3k", tier: "eligibility_101_3k_soft", jurisdiction: "US",
      reason: "Mode A cannot legal waive",
    }));
    assert.equal(modeALegal.status, 403);
    const modeAHard = await asUser(inventor, () => rubrics.requestWaiver(personalMatterId, {
      axis: "detectability", tier: "hard_block", jurisdiction: "US", reason: "hard",
    }));
    assert.equal(modeAHard.status, 422);
    // Audit expiry via injectable clock: after 5 days practitioner verification expires.
    clock = new Date(clock.getTime() + 6 * 24 * 3_600_000);
    const expired = await asUser(firmPractitioner, () => rubrics.requestWaiver(firmMatterId, {
      axis: "eligibility_101_3k", tier: "eligibility_101_3k_soft", jurisdiction: "US",
      reason: "Expired practitioner cannot waive",
    }));
    assert.equal(expired.status, 403);
    // Audit tables are append-only and list endpoint returns recorded waivers.
    await assert.rejects(adminDb.query("UPDATE patent.verification_waivers SET reason = 'tampered'"));
    await assert.rejects(adminDb.query("DELETE FROM patent.verification_waivers"));
    const listed = await asUser(firmOwner, () => rubrics.listWaivers(firmMatterId));
    assert.equal(listed.status, 200);
    const rows = await listed.json();
    assert.ok(rows.length >= 3);
    assert.ok(rows.some((row: any) => row.waiverId === legalBody.waiverId && row.reason.includes("reasoned")));
    // Cross-tenant cannot request waiver on another tenant's matter or list it.
    assert.equal((await asUser(inventor, () => rubrics.requestWaiver(firmMatterId, {
      axis: "detectability", tier: "detectability_soft", jurisdiction: "US", reason: "cross tenant",
    }))).status, 404);
    assert.deepEqual(await (await asUser(inventor, () => rubrics.listWaivers(firmMatterId))).json(), []);
  });
});
