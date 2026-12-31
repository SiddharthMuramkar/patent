import type { Pool } from "pg";
import type { ReadIdentity } from "./access";
import { failure, isUuid, provisionContext, reply, withTenantContext } from "./tenancy";

export const RUBRIC_VERSION = "production-rubrics-v1" as const;
export const rubricAxes = [
  "detectability", "divided_infringement", "eligibility", "enablement", "anti_parroting",
] as const;
export type RubricAxis = (typeof rubricAxes)[number];
export type RubricBand = "pass" | "soft" | "hard";
export const softTiers = ["detectability_soft", "eligibility_101_3k_soft"] as const;
export type SoftTier = (typeof softTiers)[number];

export const thresholds = {
  detectability: { pass: 0.70, softMin: 0.50, everyIndependentMin: 0.50 },
  divided_infringement: { maxActors: 1 },
  eligibility: { pass: 0.75, softMin: 0.60 },
  enablement: { pass: 0.75 },
  anti_parroting: { mechanismPass: 0.75 },
  parroting_overlap: { warn: 0.30, trigger: 0.50 },
} as const;

export type JsonObject = Record<string, unknown>;
const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

export type JudgeAxisResult = {
  score: number;
  rationale: string;
  flags?: Record<string, unknown>;
  claims?: Array<{ claimId?: string; id?: string; score: number; tag: string }>;
  tag?: string;
  mechanismScore?: number;
  [key: string]: unknown;
};

export type AxisEvaluation = {
  axis: RubricAxis;
  band: RubricBand;
  score: number;
  rationale: string;
  reason: string;
  requiresWaiverTier?: SoftTier | null;
  ratificationPrompt?: boolean;
  [key: string]: unknown;
};

export type JudgeDefinition = {
  judgeId: string;
  kind: "StructuredJudge" | "LLMJudge";
  model: string;
  family: string;
  temperature: number;
  rubricVersion: string;
  evaluate(axis: RubricAxis, payload: JsonObject): JudgeAxisResult;
};

export class StructuredJudge implements JudgeDefinition {
  readonly kind = "StructuredJudge" as const;
  constructor(
    readonly judgeId: string,
    readonly model: string,
    readonly family: string,
    private readonly evaluator: (axis: RubricAxis, payload: JsonObject) => JudgeAxisResult,
    readonly rubricVersion: string = RUBRIC_VERSION,
    readonly temperature: number = 0,
  ) {}
  evaluate(axis: RubricAxis, payload: JsonObject): JudgeAxisResult {
    return this.evaluator(axis, payload);
  }
}

export class LLMJudge implements JudgeDefinition {
  readonly kind = "LLMJudge" as const;
  constructor(
    readonly judgeId: string,
    readonly model: string,
    readonly family: string,
    private readonly evaluator: (axis: RubricAxis, payload: JsonObject) => JudgeAxisResult,
    readonly rubricVersion: string = RUBRIC_VERSION,
    readonly temperature: number = 0,
  ) {}
  evaluate(axis: RubricAxis, payload: JsonObject): JudgeAxisResult {
    return this.evaluator(axis, payload);
  }
}

function asBand(value: unknown): RubricBand {
  if (value === "pass" || value === "soft" || value === "hard") return value;
  throw new Error("rubric_band_invalid");
}

export function evaluateRubricAxis(
  axis: RubricAxis,
  judgeResult: JsonObject,
  payload: JsonObject = {},
  judgeKind: JudgeDefinition["kind"] = "StructuredJudge",
): AxisEvaluation {
  if (typeof judgeResult.score !== "number" || !Number.isFinite(judgeResult.score) ||
      judgeResult.score < 0 || judgeResult.score > 1) {
    throw new Error("judge_score_invalid");
  }
  const score = judgeResult.score;
  const rationale = typeof judgeResult.rationale === "string" ? judgeResult.rationale : "";
  if (judgeKind === "LLMJudge" && !rationale.trim()) throw new Error("judge_reason_required");
  const flags = isRecord(judgeResult.flags) ? judgeResult.flags : {};
  let band: RubricBand = "pass";
  let reason = "";
  const output: JsonObject = { score, rationale };

  if (axis === "detectability") {
    const claimsFromJudge = Array.isArray(judgeResult.claims) ? judgeResult.claims : null;
    const payloadDetect = isRecord(payload.detectability) ? payload.detectability : {};
    const claimsFromPayload = Array.isArray(payloadDetect.claims) ? payloadDetect.claims : null;
    let entries: Array<{ claimId: string; score: number; tag: string }>;
    if (claimsFromJudge && claimsFromJudge.length) {
      entries = claimsFromJudge.map((raw) => {
        const entry = isRecord(raw) ? raw : {};
        return {
          claimId: String(entry.claimId ?? entry.id ?? ""),
          score: Number(entry.score ?? 0),
          tag: String(entry.tag ?? "server_blackbox"),
        };
      });
    } else if (claimsFromPayload && claimsFromPayload.length) {
      entries = claimsFromPayload.map((raw) => {
        const entry = isRecord(raw) ? raw : {};
        return {
          claimId: String(entry.claimId ?? entry.id ?? ""),
          score: Number(entry.score ?? 0),
          tag: String(entry.tag ?? "server_blackbox"),
        };
      });
    } else {
      const tag = String(judgeResult.tag ?? payloadDetect.tag ?? "server_blackbox");
      entries = [{ claimId: "C1", score, tag }];
    }
    const nonBlackbox = entries.filter((entry) => entry.tag !== "server_blackbox").map((entry) => entry.score);
    const best = nonBlackbox.length ? Math.max(...nonBlackbox) : null;
    const everyOk = entries.every((entry) => entry.score >= thresholds.detectability.everyIndependentMin);
    if (!everyOk || best === null || best < thresholds.detectability.softMin) {
      band = "hard";
      reason = "detectability_hard_block";
    } else if (best >= thresholds.detectability.pass) {
      band = "pass";
      reason = "detectability_pass";
    } else {
      band = "soft";
      reason = "detectability_soft_tier";
    }
    output.claims = entries;
    output.bestNonBlackboxScore = best;
    if (band === "soft") output.requiresWaiverTier = "detectability_soft";
  } else if (axis === "divided_infringement") {
    const facts = isRecord(payload.dividedInfringement) ? payload.dividedInfringement : {};
    const single = judgeResult.singleActorClean !== undefined
      ? judgeResult.singleActorClean === true
      : facts.singleActorClean !== false;
    const count = Number(judgeResult.dividedActorsCount ?? facts.dividedActorsCount ?? facts.divided_actors_count ?? 1);
    const attribution = isRecord(facts.akamaiAttribution) ? facts.akamaiAttribution : {};
    const theory = attribution.theory;
    const basis = attribution.specificationBasis;
    const judgeConfirmed = judgeResult.akamaiAttributionConfirmed !== undefined
      ? judgeResult.akamaiAttributionConfirmed === true
      : attribution.judgeConfirmed === true;
    const attributionOk = single === true && count > 1 &&
      (theory === "direction_control" || theory === "joint_enterprise") &&
      typeof basis === "string" && basis.trim().length > 0 && judgeConfirmed;
    band = single === true && (count <= thresholds.divided_infringement.maxActors || attributionOk) ? "pass" : "hard";
    reason = band === "pass" ? "single_actor_clean" : "divided_actors_without_confirmed_akamai_basis";
    output.singleActorClean = single;
    output.dividedActorsCount = count;
    output.akamaiAttributionAccepted = attributionOk;
  } else if (axis === "eligibility") {
    const facts = isRecord(payload.eligibility) ? payload.eligibility : {};
    let purely = Boolean(flags.purelyBusinessMentalMath ?? facts.purelyBusinessMentalMath ?? false);
    if (judgeResult.purelyBusinessMentalMath === true) purely = true;
    const practical = judgeResult.practicalApplicationBeyondGeneric ??
      flags.practicalApplicationBeyondGeneric ?? facts.practicalApplicationBeyondGeneric ?? true;
    const indiaStep = judgeResult.india10_4StepByStep ??
      flags.india10_4StepByStep ?? facts.india10_4StepByStep ?? facts.stepByStepArchitectureFlow ?? true;
    const technicalEffect = judgeResult.technicalEffectGrounded ??
      flags.technicalEffectGrounded ?? facts.technicalEffectGrounded ?? true;
    const scoreBand: RubricBand = score >= thresholds.eligibility.pass ? "pass" :
      score >= thresholds.eligibility.softMin ? "soft" : "hard";
    if (purely || practical !== true || indiaStep !== true || technicalEffect !== true) {
      band = "hard";
      reason = "eligibility_statutory_hard_block";
    } else {
      band = scoreBand;
      reason = `eligibility_${scoreBand}`;
    }
    output.purelyBusinessMentalMath = purely;
    output.practicalApplicationBeyondGeneric = practical;
    output.india10_4StepByStep = indiaStep;
    output.technicalEffectGrounded = technicalEffect;
    if (band === "soft") output.requiresWaiverTier = "eligibility_101_3k_soft";
  } else if (axis === "enablement") {
    const facts = isRecord(payload.enablement) ? payload.enablement : {};
    let unmapped = facts.unmappedFunctionalTermsCount ?? facts.unmappedFunctionalTerms ?? 0;
    if (Array.isArray(unmapped)) unmapped = unmapped.length;
    let unmappedCount = Number(unmapped ?? 0);
    if (flags.unmappedFunctionalTerms !== undefined) {
      const flagValue = flags.unmappedFunctionalTerms;
      unmappedCount = Math.max(unmappedCount, Array.isArray(flagValue) ? flagValue.length : Number(Boolean(flagValue)));
    }
    let critical = Number(facts.criticalUndueExperimentationGaps ?? 0);
    if (flags.criticalUndueExperimentationGaps !== undefined) {
      critical = Math.max(critical, Number(flags.criticalUndueExperimentationGaps ?? 0));
    }
    const ungrounded = Array.isArray(facts.ungroundedMechanismElements)
      ? facts.ungroundedMechanismElements : [];
    if (score >= thresholds.enablement.pass && unmappedCount === 0 && critical === 0 && ungrounded.length === 0) {
      band = "pass";
      reason = "enablement_pass";
    } else {
      band = "hard";
      reason = "enablement_hard_block";
    }
    output.unmappedFunctionalTermsCount = unmappedCount;
    output.criticalUndueExperimentationGaps = critical;
    output.ungroundedMechanismElements = ungrounded;
  } else if (axis === "anti_parroting") {
    const facts = isRecord(payload.antiParroting) ? payload.antiParroting : {};
    let ungroundedLimitations = Number(facts.ungroundedLimitationsCount ?? 0);
    let ungroundedAssertions = Number(facts.ungroundedAssertionsCount ?? 0);
    if (flags.ungroundedLimitationsCount !== undefined) {
      ungroundedLimitations = Math.max(ungroundedLimitations, Number(flags.ungroundedLimitationsCount ?? 0));
    }
    if (flags.ungroundedAssertionsCount !== undefined) {
      ungroundedAssertions = Math.max(ungroundedAssertions, Number(flags.ungroundedAssertionsCount ?? 0));
    }
    let epoDerivable = judgeResult.epoGoldStandardDerivable ??
      flags.epoGoldStandardDerivable ?? facts.epoGoldStandardDerivable ?? true;
    const mechanismScore = Number(facts.mechanismJudgeScore ?? judgeResult.mechanismScore ?? score);
    let mechanismBeyond = facts.mechanismBeyondClaimText !== false;
    if (flags.mechanismBeyondClaimText !== undefined) mechanismBeyond = flags.mechanismBeyondClaimText !== false;
    if (judgeResult.zeroMechanismBeyondClaimText === true) mechanismBeyond = false;
    const disposition = facts.disposition;
    const inventorRatified = facts.inventorRatifiedIntoKg === true;
    const overlap = facts.overlapScore;
    let hard = false;
    let ratificationPrompt = false;
    if (ungroundedLimitations > 0 || ungroundedAssertions > 0) {
      if (disposition === "PROPOSED_REQUIRING_INVENTOR_SIGN_OFF" && inventorRatified) {
        // ratified into KG; no hard block from this rule
      } else if (disposition === "PROPOSED_REQUIRING_INVENTOR_SIGN_OFF") {
        hard = true;
        ratificationPrompt = true;
      } else {
        hard = true;
      }
    }
    if (epoDerivable === false) hard = true;
    if (mechanismBeyond === false) hard = true;
    if (mechanismScore < thresholds.anti_parroting.mechanismPass) hard = true;
    if (overlap !== undefined && overlap !== null && Number(overlap) >= thresholds.parroting_overlap.trigger) hard = true;
    band = hard ? "hard" : "pass";
    reason = hard ? "anti_parroting_hard_block" : "anti_parroting_pass";
    output.ungroundedLimitationsCount = ungroundedLimitations;
    output.ungroundedAssertionsCount = ungroundedAssertions;
    output.epoGoldStandardDerivable = epoDerivable;
    output.mechanismJudgeScore = mechanismScore;
    output.mechanismBeyondClaimText = mechanismBeyond;
    output.disposition = disposition ?? null;
    output.inventorRatifiedIntoKg = inventorRatified;
    output.ratificationPrompt = ratificationPrompt;
  } else {
    throw new Error("rubric_axis_invalid");
  }
  return {
    axis, band: asBand(band), score, rationale, reason,
    ...output,
    ...(output.requiresWaiverTier ? { requiresWaiverTier: output.requiresWaiverTier as SoftTier } : {}),
  };
}

export type JudgeError = { code: string; message: string; axis?: string; judgeId?: string };

export function validateJudgePanel(
  judges: JudgeDefinition[],
  drafterFamily: string,
): JudgeError[] {
  const errors: JudgeError[] = [];
  if (!Array.isArray(judges) || judges.length < 2) {
    errors.push({ code: "MISSING_JUDGE", message: "Two distinct judge model families are required; single-judge auto-pass is forbidden." });
    return errors;
  }
  if (judges.length > 2) {
    errors.push({ code: "TOO_MANY_JUDGES", message: "No third tie-breaking judge is permitted." });
  }
  const families = judges.map((judge) => judge.family);
  if (new Set(families).size !== families.length) {
    errors.push({ code: "CROSS_FAMILY_VIOLATION", message: "Judges must belong to two distinct model families." });
  }
  if (families.some((family) => !family || family === drafterFamily)) {
    errors.push({ code: "CROSS_FAMILY_VIOLATION", message: "Judges must exclude the drafter's model family." });
  }
  const kinds = judges.map((judge) => judge.kind);
  if (!kinds.includes("StructuredJudge") || !kinds.includes("LLMJudge")) {
    errors.push({ code: "JUDGE_KIND_REQUIRED", message: "Panel requires StructuredJudge and LLMJudge with reasons." });
  }
  for (const judge of judges) {
    if (judge.rubricVersion !== RUBRIC_VERSION) {
      errors.push({ code: "RUBRIC_VERSION_MISMATCH", message: "Judge must use the pinned rubric version." });
    }
    if (judge.temperature !== 0) {
      errors.push({ code: "JUDGE_TEMPERATURE_NONZERO", message: "Judge temperature must be 0." });
    }
  }
  return errors;
}

export type Layer2Result = {
  status: "passed" | "blocked" | "awaiting_human" | "soft_tier";
  escalationCode: string | null;
  axes: Record<string, JsonObject>;
  judges: JsonObject[];
  judgeRecords: JsonObject[];
  disagreements: JsonObject[];
  errors: JudgeError[];
  rubricVersion: string;
  thresholds: typeof thresholds;
};

export function runLayer2Panel(
  judges: JudgeDefinition[],
  options: {
    drafterFamily: string;
    payload?: JsonObject;
    rubricVersion?: string;
  },
): Layer2Result {
  const payload = options.payload ?? {};
  const errors = validateJudgePanel(judges, options.drafterFamily);
  if (options.rubricVersion !== undefined && options.rubricVersion !== RUBRIC_VERSION) {
    errors.push({ code: "RUBRIC_VERSION_MISMATCH", message: "Pinned rubric version required." });
  }
  const judgeMeta = judges.map((judge) => ({
    judgeId: judge.judgeId, kind: judge.kind, model: judge.model, family: judge.family,
    temperature: judge.temperature, rubricVersion: judge.rubricVersion,
  }));
  if (errors.length > 0) {
    return {
      status: "awaiting_human", escalationCode: errors[0].code,
      axes: {}, judges: judgeMeta.map((meta) => ({ ...meta, axes: [] })),
      judgeRecords: [], disagreements: errors.map((error) => ({ axis: "panel", ...error })),
      errors, rubricVersion: RUBRIC_VERSION, thresholds,
    };
  }
  const judgeAxes: JsonObject[] = [];
  for (const judge of judges) {
    const axes: JsonObject[] = [];
    for (const axis of rubricAxes) {
      try {
        const axisPayload = { [axis]: payload[axis] ?? {} };
        const raw = judge.evaluate(axis, axisPayload);
        const evaluation = evaluateRubricAxis(axis, raw as unknown as JsonObject, payload, judge.kind);
        axes.push(evaluation as unknown as JsonObject);
      } catch (error) {
        const code = error instanceof Error && error.message === "judge_reason_required"
          ? "JUDGE_REASON_REQUIRED" : "JUDGE_EVALUATION_INVALID";
        return {
          status: "awaiting_human", escalationCode: "JUDGE_EVALUATION_INVALID",
          axes: {}, judges: judgeMeta.map((meta) => ({ ...meta, axes: [] })),
          judgeRecords: [],
          disagreements: [{ axis: "panel", code, judgeId: judge.judgeId }],
          errors: [{ code, message: "Judge returned an invalid evaluation.", judgeId: judge.judgeId }],
          rubricVersion: RUBRIC_VERSION, thresholds,
        };
      }
    }
    judgeAxes.push({
      judgeId: judge.judgeId, kind: judge.kind, model: judge.model, family: judge.family,
      temperature: judge.temperature, rubricVersion: judge.rubricVersion, axes,
    });
  }
  const axesResult: Record<string, JsonObject> = {};
  const disagreements: JsonObject[] = [];
  let awaiting = false;
  let escalationCode: string | null = null;
  for (const axis of rubricAxes) {
    const first = (judgeAxes[0].axes as JsonObject[]).find((item) => item.axis === axis)!;
    const second = (judgeAxes[1].axes as JsonObject[]).find((item) => item.axis === axis)!;
    if (first.band !== second.band) {
      disagreements.push({
        axis, code: "JUDGE_DISAGREEMENT",
        judgeA: { judgeId: judgeAxes[0].judgeId, score: first.score, band: first.band, rationale: first.rationale },
        judgeB: { judgeId: judgeAxes[1].judgeId, score: second.score, band: second.band, rationale: second.rationale },
      });
      awaiting = true;
      escalationCode = escalationCode ?? "JUDGE_DISAGREEMENT";
    }
    const band = first.band as RubricBand;
    axesResult[axis] = {
      axis, band,
      score: Math.min(Number(first.score), Number(second.score)),
      judgeScores: [first.score, second.score],
      rationales: [first.rationale, second.rationale],
      requiresWaiverTier: band === "soft"
        ? (axis === "detectability" ? "detectability_soft" : axis === "eligibility" ? "eligibility_101_3k_soft" : null)
        : null,
      ratificationPrompt: Boolean(first.ratificationPrompt || second.ratificationPrompt),
      details: { judgeA: first, judgeB: second },
    };
    if (first.ratificationPrompt || second.ratificationPrompt) {
      awaiting = true;
      escalationCode = escalationCode ?? "RATIFICATION_REQUIRED";
    }
  }
  const status: Layer2Result["status"] = awaiting ? "awaiting_human" :
    Object.values(axesResult).some((axis) => axis.band === "hard") ? "blocked" :
    Object.values(axesResult).some((axis) => axis.band === "soft") ? "soft_tier" : "passed";
  return {
    status, escalationCode, axes: axesResult,
    judges: judgeAxes, judgeRecords: judgeAxes.map((record) => record),
    disagreements, errors: [], rubricVersion: RUBRIC_VERSION, thresholds,
  };
}

export type WaiverAuthorityInput = {
  mode: "A" | "B";
  tier: string;
  axis?: string;
  reason?: string;
  jurisdiction?: string;
  requiredJurisdiction?: string;
  isVerifiedPractitioner?: boolean;
  actorMatterRole?: string | null;
};

export type WaiverAuthorityDecision = {
  allowed: boolean;
  code?: string;
  mode: "A" | "B";
  verifiedPractitioner: boolean;
  requiresHandoff?: boolean;
};

export function authorizeWaiver(input: WaiverAuthorityInput): WaiverAuthorityDecision {
  const mode = input.mode;
  const verified = Boolean(input.isVerifiedPractitioner);
  if (!(softTiers as readonly string[]).includes(input.tier)) {
    return { allowed: false, code: "HARD_BLOCK_NOT_WAIVABLE", mode, verifiedPractitioner: verified };
  }
  if (!input.reason || !input.reason.trim() || input.reason.trim().length > 1000) {
    return { allowed: false, code: "reason_required", mode, verifiedPractitioner: verified };
  }
  if (mode === "A") {
    if (input.tier !== "detectability_soft") {
      return { allowed: false, code: "MODE_A_LEGAL_WAIVER_FORBIDDEN", mode, verifiedPractitioner: false, requiresHandoff: true };
    }
    return { allowed: true, mode, verifiedPractitioner: false };
  }
  if (input.jurisdiction !== undefined && !["US", "IN"].includes(input.jurisdiction)) {
    return { allowed: false, code: "jurisdiction_invalid", mode, verifiedPractitioner: verified };
  }
  if (input.tier === "eligibility_101_3k_soft") {
    if (!verified) {
      return { allowed: false, code: "VERIFIED_PRACTITIONER_REQUIRED", mode, verifiedPractitioner: false };
    }
    if (input.requiredJurisdiction && input.jurisdiction !== input.requiredJurisdiction) {
      return { allowed: false, code: "VERIFIED_PRACTITIONER_REQUIRED", mode, verifiedPractitioner: true };
    }
    return { allowed: true, mode, verifiedPractitioner: true };
  }
  if (verified) return { allowed: true, mode, verifiedPractitioner: true };
  if (["matter_lead", "inventor_attester", "applicant_attester"].includes(String(input.actorMatterRole ?? ""))) {
    return { allowed: true, mode, verifiedPractitioner: false };
  }
  return { allowed: false, code: "VERIFIED_PRACTITIONER_REQUIRED", mode, verifiedPractitioner: false };
}

export function makeRubricOperations(pool: Pool, readIdentity: ReadIdentity, options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date());

  async function actor(): Promise<{ tenantId: string; userId: string } | { denied: Response }> {
    let identity;
    try { identity = await readIdentity(); } catch { return { denied: failure(503, "Verification service is temporarily unavailable.") }; }
    if (!identity) return { denied: failure(401, "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true || typeof identity.id !== "string" || !identity.id.trim()) {
      return { denied: failure(403, "Verify your email to continue.") };
    }
    try {
      const context = await provisionContext(pool, { ...identity, id: identity.id }, now());
      return { tenantId: context.tenantId, userId: identity.id };
    } catch {
      process.stderr.write("web.rubric_provision_failed\n");
      return { denied: failure(503, "Verification service is temporarily unavailable.") };
    }
  }

  const errorMap: Record<string, [number, string]> = {
    hard_block_not_waivable: [422, "Hard blocks are never waivable."],
    reason_required: [422, "Provide a reason for the waiver."],
    waiver_axis_invalid: [422, "Provide a valid rubric axis."],
    jurisdiction_invalid: [422, "Jurisdiction must be US or IN."],
    mode_a_legal_waiver_forbidden: [403, "Mode A inventors may only acknowledge detectability soft tiers or request Practitioner Handoff."],
    tenant_owner_forbidden: [403, "The tenant owner cannot exercise practitioner legal authority."],
    verified_practitioner_required: [403, "A jurisdiction-matched Verified Practitioner is required."],
    matter_not_found: [404, "Matter not found."],
    verification_run_not_found: [404, "Verification run not found."],
  };

  return {
    async requestWaiver(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = isRecord(input) ? input : {};
      const axis = body.axis;
      if (axis !== "detectability" && axis !== "eligibility_101_3k") {
        return failure(422, "Provide a valid rubric axis.");
      }
      const tier = body.tier;
      if (typeof tier !== "string" || !(softTiers as readonly string[]).includes(tier)) {
        return failure(422, "Hard blocks are never waivable.");
      }
      const jurisdiction = body.jurisdiction === undefined ? "US" : body.jurisdiction;
      if (jurisdiction !== "US" && jurisdiction !== "IN") return failure(422, "Jurisdiction must be US or IN.");
      if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 1000) {
        return failure(422, "Provide a reason for the waiver.");
      }
      const reason = body.reason.trim();
      const runId = body.runId === undefined || body.runId === null ? null : body.runId;
      if (runId !== null && !isUuid(runId)) return failure(422, "Provide a valid verification run id.");
      const details = isRecord(body.details) ? body.details : {};
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const run = await client.query<{
            waiver_id: string; mode: "A" | "B"; verified_practitioner: boolean; authority_action_id: string | null;
          }>(
            `SELECT waiver_id, mode, verified_practitioner, authority_action_id
               FROM patent.record_soft_tier_waiver($1, $2, $3, $4, $5, $6, $7, $8)`,
            [runId, matterId, axis, tier, jurisdiction, reason,
             JSON.stringify(details), at.toISOString()],
          );
          const row = run.rows[0];
          if (!row) return failure(503, "Verification service is temporarily unavailable.");
          return reply({
            waiverId: row.waiver_id, matterId, axis, tier, jurisdiction,
            mode: row.mode, verifiedPractitioner: row.verified_practitioner,
            authorityActionId: row.authority_action_id,
            reason, details, createdAt: at.toISOString(),
          }, 201);
        });
      } catch (error) {
        const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
        const mapped = errorMap[message];
        if (mapped) return failure(mapped[0], mapped[1]);
        process.stderr.write("web.rubric_waiver_failed\n");
        return failure(503, "Verification service is temporarily unavailable.");
      }
    },

    async listWaivers(matterId: string): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const rows = await client.query<{
            waiver_id: string; run_id: string | null; axis: string; tier: string; mode: string;
            actor_user_id: string; jurisdiction: string; verified_practitioner: boolean;
            authority_action_id: string | null; reason: string; details: JsonObject; created_at: Date;
          }>(
            `SELECT waiver_id, run_id, axis, tier, mode, actor_user_id, jurisdiction,
                    verified_practitioner, authority_action_id, reason, details, created_at
               FROM patent.verification_waivers
              WHERE tenant_id = $1 AND matter_id = $2 ORDER BY created_at, waiver_id`,
            [auth.tenantId, matterId],
          );
          return reply(rows.rows.map((row) => ({
            waiverId: row.waiver_id, runId: row.run_id, axis: row.axis, tier: row.tier,
            mode: row.mode, actorUserId: row.actor_user_id, jurisdiction: row.jurisdiction,
            verifiedPractitioner: row.verified_practitioner,
            authorityActionId: row.authority_action_id, reason: row.reason,
            details: row.details, createdAt: new Date(row.created_at).toISOString(),
          })), 200);
        });
      } catch {
        process.stderr.write("web.rubric_list_waivers_failed\n");
        return failure(503, "Verification service is temporarily unavailable.");
      }
    },
  };
}
