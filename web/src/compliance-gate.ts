import { randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import {
  failure,
  isUuid,
  provisionContext,
  recordAudit,
  reply,
  withTenantContext,
  type TenantContext,
} from "./tenancy";

export const SUPPORTED_LOCUS_JURISDICTIONS = ["IN", "US"] as const;
export const ENTITY_PROOF_MAX_AGE_DAYS = 365;
export const FFL_TARGET_WINDOW_DAYS = 42;
export const COMPLIANCE_EVALUATOR_VERSION = "phase1-compliance-v1";

export type LocusJurisdiction = "IN" | "US" | string;

export type InventorDeclaration = {
  inventorId?: string;
  name?: string;
  residenceCountry?: string;
  domicileCountry?: string;
  residenceState?: string;
};

export type LocusDeclaration = {
  country?: string;
  city?: string;
  note?: string;
};

export type ApplicantDeclaration = {
  applicantId?: string;
  name?: string;
  jurisdiction?: string;
  isNaturalPerson?: boolean;
  entityType?: string;
};

export type DisclosureDeclaration = {
  kind?: "public_disclosure" | "offer_for_sale" | "public_use" | string;
  date?: string;
  jurisdiction?: string;
  description?: string;
};

export type ComplianceFacts = {
  inventors?: InventorDeclaration[];
  conceptionLoci?: LocusDeclaration[];
  rtpLoci?: LocusDeclaration[];
  applicants?: ApplicantDeclaration[];
  hasPublicDisclosure?: boolean;
  hasOfferForSale?: boolean;
  hasPublicUse?: boolean;
  disclosures?: DisclosureDeclaration[];
  intendedJurisdictions?: string[];
  targetForeignFilingDate?: string | null;
  targetFilingDates?: Record<string, string>;
  entityClaims?: { india?: string; us?: string };
};

export type EntityProofInput = {
  jurisdiction: "IN" | "US";
  claimedStatus: string;
  evidenceType: string;
  evidenceReference: string;
  form28Reference?: string | null;
  supportingProofReference?: string | null;
  verifiedAt: string;
  expiresAt?: string | null;
  applicantIds?: string[];
};

export type EntityProofRecord = EntityProofInput & {
  proofId: string;
  createdAt: string;
};

export type EngineTier = {
  jurisdiction: "IN" | "US";
  tier: "tier1" | "tier2" | "large" | "small" | "micro";
  status: string;
  label: string;
  verified: boolean;
  reverted: boolean;
  rule73Warning: string | null;
  sourceProofId: string | null;
  validUntil: string | null;
};

export type FflPathSpec = {
  pathId: string;
  regime: "IN" | "US";
  path: "form25" | "first_wait_6wk" | "us_5_12_auto" | "us_5_13_petition" | "us_wait_6mo";
  label: string;
  statute: string;
  timerDays: number;
  timerMonths: number;
  gateKey: string;
  description: string;
};

export const FFL_PATHS: Record<string, FflPathSpec> = {
  form25: {
    pathId: "in_form25",
    regime: "IN",
    path: "form25",
    label: "India §39 Form 25 written permit",
    statute: "Patents Act 1970 §39(1)(a), Rule 71(2)",
    timerDays: 21,
    timerMonths: 0,
    gateKey: "IN:form25",
    description: "File Form 25 and wait for Controller disposal within 21 days; clearance requires explicit evidence or attestation after the timer.",
  },
  first_wait_6wk: {
    pathId: "in_first_6wk",
    regime: "IN",
    path: "first_wait_6wk",
    label: "India-first filing + 6-week wait",
    statute: "Patents Act 1970 §39(1)(b)",
    timerDays: 42,
    timerMonths: 0,
    gateKey: "IN:first_wait_6wk",
    description: "File in India first and wait at least 6 weeks before any foreign filing; clearance requires explicit evidence or attestation after the wait.",
  },
  us_5_12_auto: {
    pathId: "us_5_12_auto",
    regime: "US",
    path: "us_5_12_auto",
    label: "US §184 / 37 CFR 5.12 automatic license",
    statute: "35 U.S.C. §184; 37 CFR 5.12",
    timerDays: 0,
    timerMonths: 0,
    gateKey: "US:5_12_auto",
    description: "File the US application to obtain the 37 CFR 5.12 automatic foreign filing license; clearance requires explicit filing evidence or attestation.",
  },
  us_5_13_petition: {
    pathId: "us_5_13_petition",
    regime: "US",
    path: "us_5_13_petition",
    label: "US §184 / 37 CFR 5.13 petition",
    statute: "35 U.S.C. §184; 37 CFR 5.13",
    timerDays: 0,
    timerMonths: 0,
    gateKey: "US:5_13_petition",
    description: "File a 37 CFR 5.13 petition for a foreign filing license; clearance requires explicit grant evidence or attestation.",
  },
  us_wait_6mo: {
    pathId: "us_6mo_wait",
    regime: "US",
    path: "us_wait_6mo",
    label: "US filing + 6-month wait",
    statute: "35 U.S.C. §184",
    timerDays: 180,
    timerMonths: 6,
    gateKey: "US:wait_6mo",
    description: "File in the US and wait six months before foreign filing; clearance requires explicit evidence or attestation after the wait.",
  },
};

export type FflSequenceOption = {
  sequenceId: string;
  paths: FflPathSpec[];
  requiredRegimes: Array<"IN" | "US">;
  recommended: boolean;
  recommendationReason: string | null;
};

export type FflGateState = {
  gateKey: string;
  regime: "IN" | "US";
  path: string;
  pathId: string;
  label: string;
  statute: string;
  timerDays: number;
  timerMonths: number;
  required: boolean;
  hasEvidence: boolean;
  evidenceReference: string | null;
  evidenceType: string | null;
  filedAt: string | null;
  earliestClearAt: string | null;
  attestedAt: string | null;
  timerElapsed: boolean;
  cleared: boolean;
  clearedAt: string | null;
  status: "evidence_required" | "awaiting_timer" | "evidence_not_after_timer" | "cleared";
};

export type BlockingQuestion = {
  code: string;
  field: string;
  question: string;
};

export type HardStop = {
  code: string;
  field: string;
  message: string;
};

export type ComplianceWarning = {
  code: string;
  message: string;
  rule?: string;
};

export type FeatureMap = {
  factEntry: true;
  sandbox: true;
  llm: boolean;
  search: boolean;
  packages: boolean;
  export: boolean;
};

export type ComplianceEvaluation = {
  evaluatorVersion: string;
  blocked: boolean;
  hardStops: HardStop[];
  blockingQuestions: BlockingQuestion[];
  warnings: ComplianceWarning[];
  missingFields: string[];
  triggers: { india39: boolean; us184: boolean; indiaResidentInventor: boolean };
  requiredRegimes: Array<"IN" | "US">;
  recommendedSequenceId: string | null;
  recommendedReason: string | null;
  fflSequences: FflSequenceOption[];
  pinnedSequenceId: string | null;
  pinnedSequenceValid: boolean;
  fflGates: FflGateState[];
  entityStatus: {
    india: EngineTier;
    us: EngineTier;
    indiaTier1Claimed: boolean;
    indiaReverted: boolean;
    usReverted: boolean;
    rule73Warning: string | null;
  };
  disclosures: {
    hasPublicDisclosure: boolean;
    hasOfferForSale: boolean;
    hasPublicUse: boolean;
    items: DisclosureDeclaration[];
  };
  features: FeatureMap;
};

type FflEvidenceRecord = {
  evidenceId?: string;
  gateKey: string;
  regime: "IN" | "US";
  path: string;
  evidenceType: string;
  evidenceReference: string;
  filedAt: string;
  earliestClearAt: string;
  attestedAt: string;
  attestation: Record<string, unknown>;
};

const RULE_7_3_MESSAGE =
  "India Rule 7(3): transferring a Tier 1 application to a Tier 2 applicant requires paying the fee differential on prior filings; under the Rule 7(3) Explanation no differential is payable when a Startup loses status by lapse of time/turnover or a Small Entity crosses MSME limits.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asArray<T>(value: unknown): T[] {
  return Array.isArray(value) ? (value.filter(isRecord) as T[]) : [];
}

function nonEmpty(value: unknown): string | null {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

function parseDate(value: unknown): Date | null {
  if (typeof value !== "string" || value.trim() === "") return null;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function addDays(date: Date, days: number): Date {
  return new Date(date.getTime() + days * 24 * 60 * 60 * 1000);
}

function addMonthsUtc(date: Date, months: number): Date {
  const out = new Date(date.getTime());
  out.setUTCMonth(out.getUTCMonth() + months);
  return out;
}

export function computeEarliestClearAt(path: FflPathSpec, filedAt: Date): Date {
  const dayBased = addDays(filedAt, path.timerDays);
  if (path.timerMonths > 0) {
    const monthBased = addMonthsUtc(filedAt, path.timerMonths);
    return monthBased.getTime() > dayBased.getTime() ? monthBased : dayBased;
  }
  return dayBased;
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}

function unsupportedJurisdiction(value: unknown): string | null {
  const text = nonEmpty(value);
  if (!text) return null;
  return (SUPPORTED_LOCUS_JURISDICTIONS as readonly string[]).includes(normalizeJurisdiction(text) ?? "") ? null : text;
}

function normalizeJurisdiction(value: unknown): string | null {
  const text = nonEmpty(value);
  return text ? text.toUpperCase() === "INDIA" ? "IN" : text.toUpperCase() === "USA" || text.toUpperCase() === "UNITED STATES" ? "US" : text.toUpperCase() : null;
}

function applicantNaturalPersons(applicants: ApplicantDeclaration[]): boolean {
  if (applicants.length === 0) return false;
  return applicants.every((applicant) => applicant.isNaturalPerson === true);
}

function proofValid(proof: EntityProofInput, now: Date): { valid: boolean; reason: string | null } {
  const verifiedAt = parseDate(proof.verifiedAt);
  if (!verifiedAt) return { valid: false, reason: "proof_verified_at_invalid" };
  if (verifiedAt.getTime() > now.getTime()) return { valid: false, reason: "proof_verified_in_future" };
  if (now.getTime() - verifiedAt.getTime() > ENTITY_PROOF_MAX_AGE_DAYS * 24 * 60 * 60 * 1000) {
    return { valid: false, reason: "proof_stale" };
  }
  if (proof.expiresAt !== undefined && proof.expiresAt !== null && proof.expiresAt !== "") {
    const expiresAt = parseDate(proof.expiresAt);
    if (!expiresAt || expiresAt.getTime() <= verifiedAt.getTime()) {
      return { valid: false, reason: "proof_expiry_invalid" };
    }
    if (expiresAt.getTime() <= now.getTime()) return { valid: false, reason: "proof_expired" };
  }
  if (!nonEmpty(proof.evidenceType) || !nonEmpty(proof.evidenceReference)) {
    return { valid: false, reason: "proof_evidence_missing" };
  }
  if ((proof.jurisdiction as string) !== "IN" && (proof.jurisdiction as string) !== "US") {
    return { valid: false, reason: "proof_jurisdiction_invalid" };
  }
  return { valid: true, reason: null };
}

function canonicalIndiaStatus(value: unknown): string | null {
  const text = nonEmpty(value)?.toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  if (!text) return null;
  if (["natural_person", "in_tier1_natural_person", "natural_persons"].includes(text)) return "natural_person";
  if (["startup", "start_up", "in_startup"].includes(text)) return "startup";
  if (["small_entity", "small", "in_small_entity"].includes(text)) return "small_entity";
  if (["educational_institution", "educational", "in_educational_institution"].includes(text)) return "educational_institution";
  if (["others", "other", "tier2", "tier_2", "in_tier2_others"].includes(text)) return "others";
  return text;
}

function canonicalUsStatus(value: unknown): string | null {
  const text = nonEmpty(value)?.toLowerCase().replaceAll("-", "_").replaceAll(" ", "_");
  if (!text) return null;
  if (["micro", "micro_entity", "us_micro"].includes(text)) return "micro";
  if (["small", "small_entity", "us_small"].includes(text)) return "small";
  if (["large", "large_entity", "undiscounted", "us_large"].includes(text)) return "large";
  return text;
}

function evaluateEntityStatus(
  facts: ComplianceFacts,
  proofs: EntityProofInput[],
  now: Date,
): {
  india: EngineTier;
  us: EngineTier;
  indiaTier1Claimed: boolean;
  indiaReverted: boolean;
  usReverted: boolean;
  rule73Warning: string | null;
  warnings: ComplianceWarning[];
} {
  const warnings: ComplianceWarning[] = [];
  const applicants = asArray<ApplicantDeclaration>(facts.applicants);
  const sortedProofs = [...proofs].sort((a, b) => {
    const at = parseDate(a.verifiedAt)?.getTime() ?? 0;
    const bt = parseDate(b.verifiedAt)?.getTime() ?? 0;
    return bt - at;
  });
  const inProofs = sortedProofs.filter((proof) => proof.jurisdiction === "IN");
  const usProofs = sortedProofs.filter((proof) => proof.jurisdiction === "US");

  const claimedIndiaStatus = canonicalIndiaStatus(facts.entityClaims?.india) ??
    canonicalIndiaStatus(inProofs[0]?.claimedStatus);
  const latestIn = inProofs[0] ?? null;
  const indiaTier1Claimed = claimedIndiaStatus !== null && claimedIndiaStatus !== "others";

  let indiaTier: EngineTier = {
    jurisdiction: "IN",
    tier: "tier2",
    status: "others",
    label: "Others",
    verified: false,
    reverted: false,
    rule73Warning: null,
    sourceProofId: null,
    validUntil: null,
  };
  let indiaReverted = false;
  if (latestIn && claimedIndiaStatus && claimedIndiaStatus !== "others") {
    const validity = proofValid(latestIn, now);
    const evidenceType = latestIn.evidenceType.toLowerCase();
    let accepted = false;
    let label = "Others";
    let timerValidUntil: string | null = null;
    if (validity.valid) {
      if (claimedIndiaStatus === "natural_person") {
        accepted = evidenceType === "natural_person_confirmation" && applicantNaturalPersons(applicants);
        label = "Natural Person";
      } else if (["startup", "small_entity", "educational_institution"].includes(claimedIndiaStatus)) {
        const form28 = nonEmpty(latestIn.form28Reference);
        const supporting = nonEmpty(latestIn.supportingProofReference);
        const hasForm28Type = evidenceType === "form_28" || evidenceType === "form28" ||
          evidenceType.startsWith("form_28_") || evidenceType.startsWith("form28_");
        accepted = Boolean(form28 && supporting && hasForm28Type);
        label = claimedIndiaStatus === "startup"
          ? "Startup" : claimedIndiaStatus === "small_entity" ? "Small Entity" : "Educational Institution";
      }
      if (accepted) {
        const verifiedAt = parseDate(latestIn.verifiedAt)!;
        const staleAt = addDays(verifiedAt, ENTITY_PROOF_MAX_AGE_DAYS);
        const exp = latestIn.expiresAt ? parseDate(latestIn.expiresAt) : null;
        timerValidUntil = (exp && exp.getTime() < staleAt.getTime() ? exp : staleAt).toISOString();
        indiaTier = {
          jurisdiction: "IN",
          tier: "tier1",
          status: claimedIndiaStatus,
          label,
          verified: true,
          reverted: false,
          rule73Warning: RULE_7_3_MESSAGE,
          sourceProofId: (latestIn as EntityProofRecord).proofId ?? null,
          validUntil: timerValidUntil,
        };
      }
    }
    if (!accepted) {
      indiaReverted = true;
      indiaTier = {
        ...indiaTier,
        tier: "tier2",
        status: "others",
        label: "Others",
        verified: false,
        reverted: true,
        rule73Warning: RULE_7_3_MESSAGE,
      };
      warnings.push({
        code: "entity_status_reverted",
        message: `India Tier 1 claim reverted to worst-case Tier 2 Others (${validity.reason ?? "proof_invalid"}).`,
        rule: "Patents Rules Rule 7(1)/7(3)",
      });
    }
  }
  const indiaProofEverClaimedTier1 = inProofs.some((proof) => {
    const status = canonicalIndiaStatus(proof.claimedStatus);
    return status !== null && status !== "others";
  });
  const rule73Warning = indiaTier1Claimed || indiaProofEverClaimedTier1 || indiaTier.tier === "tier1"
    ? RULE_7_3_MESSAGE : null;
  if (rule73Warning && indiaTier.tier === "tier1") {
    warnings.push({ code: "rule_7_3_fee_differential", message: RULE_7_3_MESSAGE, rule: "Patents Rules Rule 7(3)" });
  }
  if (indiaReverted && rule73Warning) {
    warnings.push({ code: "rule_7_3_fee_differential", message: RULE_7_3_MESSAGE, rule: "Patents Rules Rule 7(3)" });
  }

  const claimedUsStatus = canonicalUsStatus(facts.entityClaims?.us) ?? canonicalUsStatus(usProofs[0]?.claimedStatus);
  const latestUs = usProofs[0] ?? null;
  let usTier: EngineTier = {
    jurisdiction: "US",
    tier: "large",
    status: "large",
    label: "Large Entity",
    verified: false,
    reverted: false,
    rule73Warning: null,
    sourceProofId: null,
    validUntil: null,
  };
  let usReverted = false;
  if (latestUs && claimedUsStatus && (claimedUsStatus === "small" || claimedUsStatus === "micro")) {
    const validity = proofValid(latestUs, now);
    const expectedType = claimedUsStatus === "small" ? "uspto_small_entity" : "uspto_micro_entity";
    const accepted = validity.valid && latestUs.evidenceType.toLowerCase() === expectedType;
    if (accepted) {
      const verifiedAt = parseDate(latestUs.verifiedAt)!;
      const staleAt = addDays(verifiedAt, ENTITY_PROOF_MAX_AGE_DAYS);
      const exp = latestUs.expiresAt ? parseDate(latestUs.expiresAt) : null;
      usTier = {
        jurisdiction: "US",
        tier: claimedUsStatus,
        status: claimedUsStatus,
        label: claimedUsStatus === "small" ? "Small Entity" : "Micro Entity",
        verified: true,
        reverted: false,
        rule73Warning: null,
        sourceProofId: (latestUs as EntityProofRecord).proofId ?? null,
        validUntil: (exp && exp.getTime() < staleAt.getTime() ? exp : staleAt).toISOString(),
      };
    } else {
      usReverted = true;
      usTier = { ...usTier, reverted: true };
      warnings.push({
        code: "entity_status_reverted",
        message: `US ${claimedUsStatus} entity claim reverted to worst-case Large Entity (${validity.reason ?? "proof_type_mismatch"}).`,
        rule: "37 CFR 1.27/1.29",
      });
    }
  }

  return {
    india: indiaTier,
    us: usTier,
    indiaTier1Claimed,
    indiaReverted,
    usReverted,
    rule73Warning,
    warnings,
  };
}

function sequenceForPaths(paths: FflPathSpec[], requiredRegimes: Array<"IN" | "US">, recommendedId: string | null, reason: string | null): FflSequenceOption {
  return {
    sequenceId: paths.map((path) => path.pathId).join("+"),
    paths,
    requiredRegimes,
    recommended: recommendedId === paths.map((path) => path.pathId).join("+"),
    recommendationReason: recommendedId === paths.map((path) => path.pathId).join("+") ? reason : null,
  };
}

function evaluateFflSequences(
  facts: ComplianceFacts,
  evidence: FflEvidenceRecord[],
  now: Date,
): {
  triggers: { india39: boolean; us184: boolean; indiaResidentInventor: boolean };
  requiredRegimes: Array<"IN" | "US">;
  sequences: FflSequenceOption[];
  gates: FflGateState[];
  recommendedSequenceId: string | null;
  recommendedReason: string | null;
  targetForeignDate: Date | null;
} {
  const inventors = asArray<InventorDeclaration>(facts.inventors);
  const conception = asArray<LocusDeclaration>(facts.conceptionLoci);
  const rtp = asArray<LocusDeclaration>(facts.rtpLoci);
  const loci = [...conception, ...rtp];
  const indiaResidentInventor = inventors.some((inventor) =>
    normalizeJurisdiction(inventor.residenceCountry) === "IN" ||
    normalizeJurisdiction(inventor.domicileCountry) === "IN");
  const indiaTrigger = indiaResidentInventor || loci.some((locus) => normalizeJurisdiction(locus.country) === "IN");
  const usTrigger = loci.some((locus) => normalizeJurisdiction(locus.country) === "US");
  const intended = unique((Array.isArray(facts.intendedJurisdictions) ? facts.intendedJurisdictions : [])
    .filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim().toUpperCase()));
  const requiredRegimes: Array<"IN" | "US"> = [];
  if (indiaTrigger && intended.some((jurisdiction) => jurisdiction !== "IN")) requiredRegimes.push("IN");
  if (usTrigger && intended.some((jurisdiction) => jurisdiction !== "US")) requiredRegimes.push("US");

  let targetForeignDate = parseDate(facts.targetForeignFilingDate);
  if (!targetForeignDate && isRecord(facts.targetFilingDates)) {
    for (const [key, value] of Object.entries(facts.targetFilingDates)) {
      if (key.toUpperCase() === "IN" || key.toUpperCase() === "US") continue;
      const parsed = parseDate(value);
      if (parsed && (!targetForeignDate || parsed.getTime() < targetForeignDate.getTime())) targetForeignDate = parsed;
    }
  }

  const inPaths = [FFL_PATHS.form25, FFL_PATHS.first_wait_6wk];
  const usPaths = [FFL_PATHS.us_5_12_auto, FFL_PATHS.us_5_13_petition, FFL_PATHS.us_wait_6mo];
  const pathCombinations: FflPathSpec[][] = [];
  if (indiaTrigger && usTrigger) {
    for (const inPath of inPaths) for (const usPath of usPaths) pathCombinations.push([inPath, usPath]);
  } else if (indiaTrigger) {
    for (const inPath of inPaths) pathCombinations.push([inPath]);
  } else if (usTrigger) {
    for (const usPath of usPaths) pathCombinations.push([usPath]);
  }

  let recommendedPath: FflPathSpec | null = null;
  let recommendedReason: string | null = null;
  const urgentIndia = targetForeignDate !== null && targetForeignDate.getTime() < addDays(now, FFL_TARGET_WINDOW_DAYS).getTime();
  if (indiaTrigger) {
    if (indiaResidentInventor && !urgentIndia) {
      recommendedPath = FFL_PATHS.first_wait_6wk;
      recommendedReason = "India-resident inventor present and target foreign filing is at least 6 weeks away: file India first and wait 6 weeks.";
    } else if (indiaResidentInventor && urgentIndia) {
      recommendedPath = FFL_PATHS.form25;
      recommendedReason = "India-resident inventor present but target foreign filing is inside 6 weeks: use the India Form 25 route (21-day disposal).";
    } else if (!indiaResidentInventor) {
      recommendedPath = urgentIndia ? FFL_PATHS.form25 : FFL_PATHS.first_wait_6wk;
      recommendedReason = urgentIndia
        ? "Target foreign filing is inside 6 weeks: use the India Form 25 route."
        : "India-locus invention: file India first and wait 6 weeks, or obtain Form 25 permission.";
    }
  }
  const recommendedUs = FFL_PATHS.us_5_12_auto;
  let recommendedSequenceId: string | null = null;
  if (pathCombinations.length > 0) {
    const preferred = pathCombinations.find((paths) => {
      const inOk = !indiaTrigger || !recommendedPath || paths.some((path) => path.pathId === recommendedPath!.pathId);
      const usOk = !usTrigger || paths.some((path) => path.pathId === recommendedUs.pathId);
      return inOk && usOk;
    }) ?? pathCombinations[0];
    recommendedSequenceId = preferred.map((path) => path.pathId).join("+");
    if (!recommendedReason && usTrigger) {
      recommendedReason = "US-locus invention: file in the US to invoke the 37 CFR 5.12 automatic license (or wait 6 months).";
    }
  }

  const sequences = pathCombinations.map((paths) => sequenceForPaths(paths, requiredRegimes, recommendedSequenceId, recommendedReason));

  const uniquePaths = new Map<string, FflPathSpec>();
  for (const paths of pathCombinations) for (const path of paths) uniquePaths.set(path.gateKey, path);
  const gates: FflGateState[] = [];
  for (const [gateKey, path] of uniquePaths) {
    const matching = evidence
      .filter((record) => record.gateKey === gateKey)
      .sort((a, b) => (parseDate(a.attestedAt)?.getTime() ?? 0) - (parseDate(b.attestedAt)?.getTime() ?? 0));
    let clearedAt: Date | null = null;
    const latest: FflEvidenceRecord | null = matching.length > 0 ? matching[matching.length - 1]! : null;
    let earliestClearAt: Date | null = null;
    let hasEvidence = false;
    let timerElapsed = false;
    let status: FflGateState["status"] = "evidence_required";
    if (matching.length > 0) {
      hasEvidence = true;
      const first = matching[0];
      const filed = parseDate(first.filedAt) ?? parseDate(first.attestedAt);
      if (filed) {
        const computed = computeEarliestClearAt(path, filed);
        earliestClearAt = computed;
        for (const record of matching) {
          const recordEarliest = parseDate(record.earliestClearAt) ?? computed;
          const attested = parseDate(record.attestedAt);
          if (attested && attested.getTime() >= recordEarliest.getTime() && attested.getTime() <= now.getTime() && nonEmpty(record.evidenceReference)) {
            if (!clearedAt || attested.getTime() < clearedAt.getTime()) clearedAt = attested;
          }
        }
      }
      const observedAt = parseDate(latest!.attestedAt) ?? now;
      timerElapsed = earliestClearAt !== null && now.getTime() >= earliestClearAt.getTime();
      if (clearedAt) status = "cleared";
      else if (earliestClearAt !== null && now.getTime() < earliestClearAt.getTime()) status = "awaiting_timer";
      else if (earliestClearAt !== null && now.getTime() >= earliestClearAt.getTime()) status = "evidence_not_after_timer";
      else status = "evidence_required";
    }
    gates.push({
      gateKey,
      regime: path.regime,
      path: path.path,
      pathId: path.pathId,
      label: path.label,
      statute: path.statute,
      timerDays: path.timerDays,
      timerMonths: path.timerMonths,
      required: requiredRegimes.includes(path.regime),
      hasEvidence,
      evidenceReference: latest?.evidenceReference ?? null,
      evidenceType: latest?.evidenceType ?? null,
      filedAt: latest?.filedAt ?? null,
      earliestClearAt: earliestClearAt ? earliestClearAt.toISOString() : null,
      attestedAt: latest?.attestedAt ?? null,
      timerElapsed,
      cleared: clearedAt !== null,
      clearedAt: clearedAt ? clearedAt.toISOString() : null,
      status,
    });
  }

  return {
    triggers: { india39: indiaTrigger, us184: usTrigger, indiaResidentInventor },
    requiredRegimes,
    sequences,
    gates,
    recommendedSequenceId,
    recommendedReason,
    targetForeignDate,
  };
}

export function evaluateCompliance(
  factsInput: ComplianceFacts,
  proofsInput: EntityProofInput[],
  evidence: FflEvidenceRecord[],
  pinnedSequenceId: string | null,
  now: Date,
): ComplianceEvaluation {
  const facts = isRecord(factsInput) ? factsInput : {};
  const blockers: BlockingQuestion[] = [];
  const hardStops: HardStop[] = [];
  const missingFields: string[] = [];
  const warnings: ComplianceWarning[] = [];

  const ask = (code: string, field: string, question: string) => {
    missingFields.push(field);
    blockers.push({ code, field, question });
  };

  const inventors = asArray<InventorDeclaration>(facts.inventors);
  const conceptionLoci = asArray<LocusDeclaration>(facts.conceptionLoci);
  const rtpLoci = asArray<LocusDeclaration>(facts.rtpLoci);
  const applicants = asArray<ApplicantDeclaration>(facts.applicants);
  if (inventors.length === 0) {
    ask("inventors_missing", "inventors", "List every inventor and their factual country of residence and domicile.");
  } else {
    inventors.forEach((inventor, index) => {
      if (!nonEmpty(inventor.residenceCountry)) {
        ask("inventor_residence_missing", `inventors.${index}.residenceCountry`,
          "What is this inventor's factual country of residence? Do not infer it from citizenship or employer HQ.");
      }
      if (!nonEmpty(inventor.domicileCountry)) {
        ask("inventor_domicile_missing", `inventors.${index}.domicileCountry`,
          "What is this inventor's factual country of domicile?");
      }
    });
  }
  if (conceptionLoci.length === 0) {
    ask("conception_locus_missing", "conceptionLoci",
      "Where was the invention conceived? List every country/locus, including split conception loci.");
  } else {
    conceptionLoci.forEach((locus, index) => {
      if (!nonEmpty(locus.country)) {
        ask("conception_locus_country_missing", `conceptionLoci.${index}.country`,
          "Which country is this conception locus in?");
      }
    });
  }
  if (rtpLoci.length === 0) {
    ask("rtp_locus_missing", "rtpLoci",
      "Where was the invention reduced to practice? List every country/locus, including split RTP loci.");
  } else {
    rtpLoci.forEach((locus, index) => {
      if (!nonEmpty(locus.country)) {
        ask("rtp_locus_country_missing", `rtpLoci.${index}.country`,
          "Which country is this reduction-to-practice locus in?");
      }
    });
  }
  if (applicants.length === 0) {
    ask("applicants_missing", "applicants",
      "Identify each separate legal applicant, including whether each is a natural person.");
  } else {
    applicants.forEach((applicant, index) => {
      if (!nonEmpty(applicant.name)) {
        ask("applicant_name_missing", `applicants.${index}.name`, "What is this legal applicant's name?");
      }
      if (!nonEmpty(applicant.jurisdiction)) {
        ask("applicant_jurisdiction_missing", `applicants.${index}.jurisdiction`, "Which jurisdiction organizes this applicant?");
      }
    });
  }
  for (const [key, question] of [
    ["hasPublicDisclosure", "Has the invention been publicly disclosed? Answer explicitly yes or no."],
    ["hasOfferForSale", "Has there been an offer for sale? Answer explicitly yes or no."],
    ["hasPublicUse", "Has there been public use? Answer explicitly yes or no."],
  ] as const) {
    if (typeof facts[key] !== "boolean") ask(`${key}_missing`, key, question);
  }
  const intendedRaw = Array.isArray(facts.intendedJurisdictions) ? facts.intendedJurisdictions : [];
  const intended = unique(intendedRaw.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
    .map((value) => value.trim().toUpperCase()));
  if (intended.length === 0) {
    ask("intended_jurisdictions_missing", "intendedJurisdictions",
      "List the intended filing jurisdictions.");
  }
  if (intended.length > 0) {
    const targetDates = isRecord(facts.targetFilingDates) ? facts.targetFilingDates : {};
    const missingTarget = intended.filter((jurisdiction) =>
      !parseDate(targetDates[jurisdiction]) && !(jurisdiction !== "IN" && jurisdiction !== "US" && parseDate(facts.targetForeignFilingDate)));
    for (const jurisdiction of missingTarget) {
      ask("target_date_missing", `targetFilingDates.${jurisdiction}`,
        `What is the target filing date for ${jurisdiction}?`);
    }
  }

  const unsupported: Array<{ field: string; value: string }> = [];
  inventors.forEach((inventor, index) => {
    for (const field of ["residenceCountry", "domicileCountry"] as const) {
      const bad = unsupportedJurisdiction(inventor[field]);
      if (bad) unsupported.push({ field: `inventors.${index}.${field}`, value: bad });
    }
  });
  conceptionLoci.forEach((locus, index) => {
    const bad = unsupportedJurisdiction(locus.country);
    if (bad) unsupported.push({ field: `conceptionLoci.${index}.country`, value: bad });
  });
  rtpLoci.forEach((locus, index) => {
    const bad = unsupportedJurisdiction(locus.country);
    if (bad) unsupported.push({ field: `rtpLoci.${index}.country`, value: bad });
  });
  for (const item of unsupported) {
    hardStops.push({
      code: "unsupported_jurisdiction",
      field: item.field,
      message: `Unsupported locus/residence jurisdiction "${item.value}"; Phase 1 verifies only India/US foreign-filing rules, so legal review is required before proceeding.`,
    });
  }

  const ffl = evaluateFflSequences(facts, evidence, now);
  const entity = evaluateEntityStatus(facts, proofsInput, now);
  warnings.push(...entity.warnings);

  const predicates = {
    hasPublicDisclosure: facts.hasPublicDisclosure === true,
    hasOfferForSale: facts.hasOfferForSale === true,
    hasPublicUse: facts.hasPublicUse === true,
    items: asArray<DisclosureDeclaration>(facts.disclosures),
  };
  if (predicates.hasPublicDisclosure) {
    warnings.push({ code: "public_disclosure_captured", message: "A public disclosure was declared; verify priority/grace-period dates before filing." });
  }
  if (predicates.hasOfferForSale) {
    warnings.push({ code: "offer_for_sale_captured", message: "An offer for sale was declared; verify on-sale bar dates before filing." });
  }
  if (predicates.hasPublicUse) {
    warnings.push({ code: "public_use_captured", message: "A public use was declared; verify public-use dates before filing." });
  }

  let pinnedSequenceValid = false;
  let pinnedSequence: FflSequenceOption | null = null;
  if (pinnedSequenceId) {
    pinnedSequence = ffl.sequences.find((sequence) => sequence.sequenceId === pinnedSequenceId) ?? null;
    pinnedSequenceValid = pinnedSequence !== null;
    if (!pinnedSequenceValid) {
      blockers.push({
        code: "ffl_sequence_invalid",
        field: "fflSequencePinned",
        question: "The pinned FFL sequence is no longer valid for the declared facts; pin a valid sequence.",
      });
    }
  }
  const gateByKey = new Map(ffl.gates.map((gate) => [gate.gateKey, gate]));
  if (ffl.requiredRegimes.length > 0) {
    if (!pinnedSequenceId) {
      blockers.push({
        code: "ffl_sequence_unpinned",
        field: "fflSequencePinned",
        question: "Choose and explicitly pin a valid FFL filing sequence before any LLM call, search, package generation, or export.",
      });
    } else if (pinnedSequence) {
      for (const path of pinnedSequence.paths) {
        if (!ffl.requiredRegimes.includes(path.regime)) continue;
        const gate = gateByKey.get(path.gateKey);
        if (!gate || !gate.cleared) {
          const earliest = gate?.earliestClearAt ? ` Earliest clear date: ${gate.earliestClearAt}.` : "";
          blockers.push({
            code: "ffl_gate_uncleared",
            field: `ffl.${path.gateKey}`,
            question: `Clear ${path.label} (${path.statute}) with explicit uploaded evidence or human attestation${earliest} Statutory timers never auto-clear a gate.`,
          });
        }
      }
    }
  }

  const blocked = blockers.length > 0 || hardStops.length > 0;
  const features: FeatureMap = {
    factEntry: true,
    sandbox: true,
    llm: !blocked,
    search: !blocked,
    packages: !blocked,
    export: !blocked,
  };

  return {
    evaluatorVersion: COMPLIANCE_EVALUATOR_VERSION,
    blocked,
    hardStops,
    blockingQuestions: blockers,
    warnings,
    missingFields: unique(missingFields),
    triggers: ffl.triggers,
    requiredRegimes: ffl.requiredRegimes,
    recommendedSequenceId: ffl.recommendedSequenceId,
    recommendedReason: ffl.recommendedReason,
    fflSequences: ffl.sequences,
    pinnedSequenceId,
    pinnedSequenceValid,
    fflGates: ffl.gates,
    entityStatus: {
      india: entity.india,
      us: entity.us,
      indiaTier1Claimed: entity.indiaTier1Claimed,
      indiaReverted: entity.indiaReverted,
      usReverted: entity.usReverted,
      rule73Warning: entity.rule73Warning,
    },
    disclosures: predicates,
    features,
  };
}

export type ComplianceFeature = "factEntry" | "sandbox" | "llm" | "search" | "packages" | "export";

function requireVerified(identity: UserIdentity | null): UserIdentity & { id: string } {
  if (!identity) throw new ComplianceGateError("unauthenticated", 401, "Sign in with a verified account to continue.");
  if (identity.emailVerified !== true || typeof identity.id !== "string" || identity.id.trim().length === 0) {
    throw new ComplianceGateError("forbidden", 403, "Verify your email to continue.");
  }
  return identity as UserIdentity & { id: string };
}

export class ComplianceGateError extends Error {
  constructor(public readonly code: string, public readonly status: number, message: string) {
    super(message);
    this.name = "ComplianceGateError";
  }
}

type StoredGateRow = {
  matter_id: string;
  tenant_id: string;
  facts: ComplianceFacts;
  ffl_sequence_pinned: string | null;
  status: string;
  last_evaluation: unknown;
  last_evaluated_at: Date | null;
  updated_by_user_id: string;
  created_at: Date;
  updated_at: Date;
};

type StoredEvidenceRow = {
  evidence_id: string;
  gate_key: string;
  regime: "IN" | "US";
  path: string;
  evidence_type: string;
  evidence_reference: string;
  filed_at: Date;
  earliest_clear_at: Date;
  attested_at: Date;
  attestation: Record<string, unknown>;
};

type StoredProofRow = {
  proof_id: string;
  jurisdiction: "IN" | "US";
  claimed_status: string;
  evidence_type: string;
  evidence_reference: string;
  form28_reference: string | null;
  supporting_proof_reference: string | null;
  applicant_snapshot: string[];
  verified_at: Date;
  expires_at: Date | null;
  created_at: Date;
};

function mapStoredEvidence(row: StoredEvidenceRow): FflEvidenceRecord {
  return {
    evidenceId: row.evidence_id,
    gateKey: row.gate_key,
    regime: row.regime,
    path: row.path,
    evidenceType: row.evidence_type,
    evidenceReference: row.evidence_reference,
    filedAt: row.filed_at instanceof Date ? row.filed_at.toISOString() : new Date(row.filed_at).toISOString(),
    earliestClearAt: row.earliest_clear_at instanceof Date ? row.earliest_clear_at.toISOString() : new Date(row.earliest_clear_at).toISOString(),
    attestedAt: row.attested_at instanceof Date ? row.attested_at.toISOString() : new Date(row.attested_at).toISOString(),
    attestation: row.attestation ?? {},
  };
}

function mapStoredProof(row: StoredProofRow): EntityProofRecord {
  return {
    proofId: row.proof_id,
    jurisdiction: row.jurisdiction,
    claimedStatus: row.claimed_status,
    evidenceType: row.evidence_type,
    evidenceReference: row.evidence_reference,
    form28Reference: row.form28_reference,
    supportingProofReference: row.supporting_proof_reference,
    applicantIds: Array.isArray(row.applicant_snapshot) ? row.applicant_snapshot : [],
    verifiedAt: row.verified_at instanceof Date ? row.verified_at.toISOString() : new Date(row.verified_at).toISOString(),
    expiresAt: row.expires_at ? (row.expires_at instanceof Date ? row.expires_at.toISOString() : new Date(row.expires_at).toISOString()) : null,
    createdAt: row.created_at instanceof Date ? row.created_at.toISOString() : new Date(row.created_at).toISOString(),
  };
}

export function makeComplianceGateOperations(
  pool: Pool,
  readIdentity: ReadIdentity,
  options: { now?: () => Date } = {},
) {
  const now = options.now ?? (() => new Date());

  async function actor(): Promise<TenantContext> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      throw new ComplianceGateError("unavailable", 503, "Compliance gate is temporarily unavailable.");
    }
    const verified = requireVerified(identity);
    try {
      return await provisionContext(pool, verified, now());
    } catch {
      throw new ComplianceGateError("unavailable", 503, "Compliance gate is temporarily unavailable.");
    }
  }

  async function runAs<T>(current: TenantContext, fn: (client: PoolClient) => Promise<T>): Promise<T> {
    return withTenantContext(pool, { tenantId: current.tenantId, userId: current.userId, now: now() }, fn);
  }

  async function assertMatter(client: PoolClient, matterId: string): Promise<void> {
    const res = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
    if (!res.rows[0]) throw new ComplianceGateError("matter_not_found", 404, "Matter not found.");
  }

  async function loadGateState(
    client: PoolClient,
    matterId: string,
  ): Promise<{ facts: ComplianceFacts; pinned: string | null; evaluation: ComplianceEvaluation; evidence: FflEvidenceRecord[]; proofs: EntityProofRecord[] }> {
    const gate = await client.query<StoredGateRow>(
      "SELECT * FROM patent.compliance_gates WHERE matter_id = $1",
      [matterId],
    );
    const facts: ComplianceFacts = gate.rows[0]?.facts && isRecord(gate.rows[0].facts) ? gate.rows[0].facts : {};
    const pinned = gate.rows[0]?.ffl_sequence_pinned ?? null;
    const evidenceRows = await client.query<StoredEvidenceRow>(
      "SELECT * FROM patent.compliance_ffl_evidence WHERE matter_id = $1 ORDER BY attested_at, created_at, evidence_id",
      [matterId],
    );
    const proofRows = await client.query<StoredProofRow>(
      "SELECT * FROM patent.compliance_entity_proofs WHERE matter_id = $1 ORDER BY verified_at DESC, created_at DESC, proof_id DESC",
      [matterId],
    );
    const evidence = evidenceRows.rows.map(mapStoredEvidence);
    const proofs = proofRows.rows.map(mapStoredProof);
    const evaluation = evaluateCompliance(facts, proofs, evidence, pinned, now());
    return { facts, pinned, evaluation, evidence, proofs };
  }

  async function persistGate(
    client: PoolClient,
    current: TenantContext,
    matterId: string,
    facts: ComplianceFacts,
    pinned: string | null,
    evaluation: ComplianceEvaluation,
    at: Date,
  ): Promise<void> {
    const status = evaluation.blocked
      ? (evaluation.hardStops.length > 0 ? "blocked" : evaluation.missingFields.length > 0 ? "incomplete" : "awaiting_ffl")
      : "cleared";
    await client.query(
      `INSERT INTO patent.compliance_gates
         (matter_id, tenant_id, facts, ffl_sequence_pinned, status, last_evaluation, last_evaluated_at,
          updated_by_user_id, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $7, $7)
       ON CONFLICT (matter_id) DO UPDATE
         SET facts = EXCLUDED.facts, ffl_sequence_pinned = EXCLUDED.ffl_sequence_pinned,
             status = EXCLUDED.status, last_evaluation = EXCLUDED.last_evaluation,
             last_evaluated_at = EXCLUDED.last_evaluated_at,
             updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = EXCLUDED.updated_at`,
      [
        matterId, current.tenantId, JSON.stringify(facts), pinned, status,
        JSON.stringify(evaluation), at.toISOString(), current.userId,
      ],
    );
  }

  function gateBody(
    matterId: string,
    facts: ComplianceFacts,
    pinned: string | null,
    evaluation: ComplianceEvaluation,
    evidence: FflEvidenceRecord[],
    proofs: EntityProofRecord[],
    updatedAt: Date | null,
  ) {
    return {
      matterId,
      gateVersion: evaluation.evaluatorVersion,
      facts,
      fflSequencePinned: pinned,
      evaluation,
      blocked: evaluation.blocked,
      hardStops: evaluation.hardStops,
      blockingQuestions: evaluation.blockingQuestions,
      warnings: evaluation.warnings,
      features: evaluation.features,
      triggers: evaluation.triggers,
      requiredRegimes: evaluation.requiredRegimes,
      recommendedSequenceId: evaluation.recommendedSequenceId,
      recommendedReason: evaluation.recommendedReason,
      fflSequences: evaluation.fflSequences,
      fflGates: evaluation.fflGates,
      entityStatus: evaluation.entityStatus,
      disclosures: evaluation.disclosures,
      fflEvidence: evidence,
      entityProofs: proofs,
      updatedAt: updatedAt ? updatedAt.toISOString() : null,
    };
  }

  const operations = {
    async getEvaluation(matterId: string): Promise<ComplianceEvaluation> {
      if (!isUuid(matterId)) throw new ComplianceGateError("matter_not_found", 404, "Matter not found.");
      const current = await actor();
      return runAs(current, async (client) => {
        await assertMatter(client, matterId);
        const state = await loadGateState(client, matterId);
        return state.evaluation;
      });
    },

    async getGate(matterId: string): Promise<Response> {
      try {
        if (!isUuid(matterId)) return failure(404, "Matter not found.");
        const current = await actor();
        return await runAs(current, async (client) => {
          await assertMatter(client, matterId);
          const gate = await client.query<StoredGateRow>("SELECT * FROM patent.compliance_gates WHERE matter_id = $1", [matterId]);
          const state = await loadGateState(client, matterId);
          return reply(gateBody(
            matterId, state.facts, state.pinned, state.evaluation, state.evidence, state.proofs,
            gate.rows[0]?.updated_at ?? null,
          ), 200);
        });
      } catch (error) {
        return errorResponse(error);
      }
    },

    async submitDeclarations(matterId: string, input: unknown): Promise<Response> {
      try {
        if (!isUuid(matterId)) return failure(404, "Matter not found.");
        const body = isRecord(input) ? input : {};
        const rawFacts = isRecord(body.facts) ? body.facts : body;
        const facts = JSON.parse(JSON.stringify(rawFacts)) as ComplianceFacts;
        if (Buffer.byteLength(JSON.stringify(facts), "utf8") > 256 * 1024) {
          return failure(413, "Compliance declarations are too large.");
        }
        const at = now();
        const current = await actor();
        return await runAs(current, async (client) => {
          await assertMatter(client, matterId);
          const existing = await client.query<StoredGateRow>(
            "SELECT * FROM patent.compliance_gates WHERE matter_id = $1 FOR UPDATE",
            [matterId],
          );
          const evidenceRows = await client.query<StoredEvidenceRow>(
            "SELECT * FROM patent.compliance_ffl_evidence WHERE matter_id = $1 ORDER BY attested_at, created_at, evidence_id",
            [matterId],
          );
          const proofRows = await client.query<StoredProofRow>(
            "SELECT * FROM patent.compliance_entity_proofs WHERE matter_id = $1 ORDER BY verified_at DESC, created_at DESC, proof_id DESC",
            [matterId],
          );
          const evidence = evidenceRows.rows.map(mapStoredEvidence);
          const proofs = proofRows.rows.map(mapStoredProof);
          const pinned = existing.rows[0]?.ffl_sequence_pinned ?? null;
          const evaluation = evaluateCompliance(facts, proofs, evidence, pinned, at);
          await persistGate(client, current, matterId, facts, pinned, evaluation, at);
          await recordAudit(client, {
            tenantId: current.tenantId,
            matterId,
            actorUserId: current.userId,
            eventType: "compliance_declarations_submitted",
            subjectId: matterId,
            details: {
              blocked: evaluation.blocked,
              blockers: evaluation.blockingQuestions.map((item) => item.code),
              hardStops: evaluation.hardStops.map((item) => item.code),
            },
            createdAt: at,
          });
          return reply(gateBody(matterId, facts, pinned, evaluation, evidence, proofs, at), 200);
        });
      } catch (error) {
        return errorResponse(error);
      }
    },

    async recordEntityProof(matterId: string, input: unknown): Promise<Response> {
      try {
        if (!isUuid(matterId)) return failure(404, "Matter not found.");
        const body = isRecord(input) ? input : {};
        const jurisdiction = body.jurisdiction;
        if (jurisdiction !== "IN" && jurisdiction !== "US") return failure(422, "Entity proof jurisdiction must be IN or US.");
        const claimedStatus = nonEmpty(body.claimedStatus);
        if (!claimedStatus) return failure(422, "Provide the claimed entity status.");
        const evidenceType = nonEmpty(body.evidenceType);
        if (!evidenceType) return failure(422, "Provide the entity proof type.");
        const evidenceReference = nonEmpty(body.evidenceReference);
        if (!evidenceReference) return failure(422, "Provide the stored entity proof reference.");
        const verifiedAt = parseDate(body.verifiedAt);
        if (!verifiedAt) return failure(422, "Provide a valid entity proof verification time.");
        let expiresAt: Date | null = null;
        if (body.expiresAt !== undefined && body.expiresAt !== null && body.expiresAt !== "") {
          expiresAt = parseDate(body.expiresAt);
          if (!expiresAt) return failure(422, "Provide a valid entity proof expiry time.");
          if (expiresAt.getTime() <= verifiedAt.getTime()) return failure(422, "Entity proof expiry must be after verification.");
        }
        const form28Reference = nonEmpty(body.form28Reference);
        const supportingProofReference = nonEmpty(body.supportingProofReference);
        const applicantIds = Array.isArray(body.applicantIds)
          ? body.applicantIds.filter((value): value is string => typeof value === "string" && value.trim().length > 0)
          : [];
        const at = now();
        const current = await actor();
        return await runAs(current, async (client) => {
          await assertMatter(client, matterId);
          const proofId = randomUUID();
          await client.query(
            `INSERT INTO patent.compliance_entity_proofs
               (proof_id, tenant_id, matter_id, jurisdiction, claimed_status, evidence_type, evidence_reference,
                form28_reference, supporting_proof_reference, applicant_snapshot, verified_at, expires_at, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [
              proofId, current.tenantId, matterId, jurisdiction, claimedStatus, evidenceType, evidenceReference,
              form28Reference, supportingProofReference, JSON.stringify(applicantIds),
              verifiedAt.toISOString(), expiresAt ? expiresAt.toISOString() : null, at.toISOString(),
            ],
          );
          const gate = await client.query<StoredGateRow>("SELECT * FROM patent.compliance_gates WHERE matter_id = $1", [matterId]);
          const facts = gate.rows[0]?.facts ?? {};
          const pinned = gate.rows[0]?.ffl_sequence_pinned ?? null;
          const state = await loadGateState(client, matterId);
          await persistGate(client, current, matterId, facts, pinned, state.evaluation, at);
          await recordAudit(client, {
            tenantId: current.tenantId,
            matterId,
            actorUserId: current.userId,
            eventType: "entity_proof_recorded",
            subjectId: proofId,
            details: { jurisdiction, claimedStatus, evidenceType, verifiedAt: verifiedAt.toISOString() },
            createdAt: at,
          });
          return reply({
            proof: mapStoredProof({
              proof_id: proofId, jurisdiction, claimed_status: claimedStatus, evidence_type: evidenceType,
              evidence_reference: evidenceReference, form28_reference: form28Reference,
              supporting_proof_reference: supportingProofReference, applicant_snapshot: applicantIds,
              verified_at: verifiedAt, expires_at: expiresAt, created_at: at,
            }),
            evaluation: state.evaluation,
            entityStatus: state.evaluation.entityStatus,
          }, 201);
        });
      } catch (error) {
        return errorResponse(error);
      }
    },

    async pinFflSequence(matterId: string, input: unknown): Promise<Response> {
      try {
        if (!isUuid(matterId)) return failure(404, "Matter not found.");
        const body = isRecord(input) ? input : {};
        const sequenceId = nonEmpty(body.sequenceId);
        if (!sequenceId) return failure(422, "Provide an explicit FFL sequence id.");
        const at = now();
        const current = await actor();
        return await runAs(current, async (client) => {
          await assertMatter(client, matterId);
          const existing = await client.query<StoredGateRow>(
            "SELECT * FROM patent.compliance_gates WHERE matter_id = $1 FOR UPDATE",
            [matterId],
          );
          const facts = existing.rows[0]?.facts ?? {};
          const state = await loadGateState(client, matterId);
          const valid = state.evaluation.fflSequences.some((sequence) => sequence.sequenceId === sequenceId);
          if (!valid) return failure(422, "That FFL sequence is not valid for the declared facts.");
          const evaluation = evaluateCompliance(facts, state.proofs, state.evidence, sequenceId, at);
          await persistGate(client, current, matterId, facts, sequenceId, evaluation, at);
          await recordAudit(client, {
            tenantId: current.tenantId,
            matterId,
            actorUserId: current.userId,
            eventType: "ffl_sequence_pinned",
            subjectId: sequenceId,
            details: { requiredRegimes: evaluation.requiredRegimes, blocked: evaluation.blocked },
            createdAt: at,
          });
          return reply(gateBody(matterId, facts, sequenceId, evaluation, state.evidence, state.proofs, at), 200);
        });
      } catch (error) {
        return errorResponse(error);
      }
    },

    async recordFflEvidence(matterId: string, input: unknown): Promise<Response> {
      try {
        if (!isUuid(matterId)) return failure(404, "Matter not found.");
        const body = isRecord(input) ? input : {};
        const gateKey = nonEmpty(body.gateKey);
        if (!gateKey) return failure(422, "Provide the FFL gate key.");
        const evidenceType = nonEmpty(body.evidenceType);
        if (!evidenceType) return failure(422, "Provide the uploaded evidence or attestation type.");
        const evidenceReference = nonEmpty(body.evidenceReference);
        if (!evidenceReference || evidenceReference.length > 500) {
          return failure(422, "Provide the uploaded evidence or attestation reference.");
        }
        if (body.attestation !== undefined && !isRecord(body.attestation)) {
          return failure(422, "Provide valid attestation details.");
        }
        const at = now();
        const current = await actor();
        return await runAs(current, async (client) => {
          await assertMatter(client, matterId);
          const existing = await client.query<StoredGateRow>(
            "SELECT * FROM patent.compliance_gates WHERE matter_id = $1 FOR UPDATE",
            [matterId],
          );
          const facts = existing.rows[0]?.facts ?? {};
          const pinned = existing.rows[0]?.ffl_sequence_pinned ?? null;
          const state = await loadGateState(client, matterId);
          const gateSpec = state.evaluation.fflGates.find((gate) => gate.gateKey === gateKey);
          if (!gateSpec) return failure(422, "That FFL gate is not applicable to the declared facts.");
          const path = Object.values(FFL_PATHS).find((item) => item.gateKey === gateKey);
          if (!path) return failure(422, "That FFL gate is not recognized.");
          const filedAt = body.filedAt === undefined ? at : parseDate(body.filedAt);
          if (!filedAt) return failure(422, "Provide a valid FFL filing/event time.");
          const attestedAt = body.attestedAt === undefined ? at : parseDate(body.attestedAt);
          if (!attestedAt) return failure(422, "Provide a valid FFL attestation time.");
          if (filedAt.getTime() > at.getTime() || attestedAt.getTime() > at.getTime()) {
            return failure(422, "FFL filing and attestation times cannot be in the future.");
          }
          if (attestedAt.getTime() < filedAt.getTime()) {
            return failure(422, "FFL attestation time cannot precede the filing/event time.");
          }
          const earliestClearAt = computeEarliestClearAt(path, filedAt);
          const evidenceId = randomUUID();
          await client.query(
            `INSERT INTO patent.compliance_ffl_evidence
               (evidence_id, tenant_id, matter_id, gate_key, regime, path, evidence_type, evidence_reference,
                filed_at, earliest_clear_at, attested_at, attestation, attached_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)`,
            [
              evidenceId, current.tenantId, matterId, gateKey, path.regime, path.path,
              evidenceType, evidenceReference, filedAt.toISOString(), earliestClearAt.toISOString(),
              attestedAt.toISOString(), JSON.stringify(body.attestation ?? {}), current.userId, at.toISOString(),
            ],
          );
          const refreshed = await loadGateState(client, matterId);
          await persistGate(client, current, matterId, facts, pinned, refreshed.evaluation, at);
          await recordAudit(client, {
            tenantId: current.tenantId,
            matterId,
            actorUserId: current.userId,
            eventType: "ffl_evidence_recorded",
            subjectId: evidenceId,
            details: {
              gateKey,
              evidenceType,
              earliestClearAt: earliestClearAt.toISOString(),
              attestedAt: attestedAt.toISOString(),
            },
            createdAt: at,
          });
          const gate = refreshed.evaluation.fflGates.find((item) => item.gateKey === gateKey) ?? null;
          return reply({
            evidenceId,
            gateKey,
            regime: path.regime,
            path: path.path,
            filedAt: filedAt.toISOString(),
            earliestClearAt: earliestClearAt.toISOString(),
            attestedAt: attestedAt.toISOString(),
            gate,
            evaluation: refreshed.evaluation,
          }, 201);
        });
      } catch (error) {
        return errorResponse(error);
      }
    },

    async revalidateEntityStatus(matterId: string, input: unknown): Promise<Response> {
      try {
        if (!isUuid(matterId)) return failure(404, "Matter not found.");
        const body = isRecord(input) ? input : {};
        const artifactType = nonEmpty(body.artifactType) ?? "fee_bearing_artifact";
        const at = now();
        const current = await actor();
        return await runAs(current, async (client) => {
          await assertMatter(client, matterId);
          const existing = await client.query<StoredGateRow>(
            "SELECT * FROM patent.compliance_gates WHERE matter_id = $1 FOR UPDATE",
            [matterId],
          );
          const facts = existing.rows[0]?.facts ?? {};
          const pinned = existing.rows[0]?.ffl_sequence_pinned ?? null;
          const state = await loadGateState(client, matterId);
          await persistGate(client, current, matterId, facts, pinned, state.evaluation, at);
          await recordAudit(client, {
            tenantId: current.tenantId,
            matterId,
            actorUserId: current.userId,
            eventType: "entity_status_revalidated",
            subjectId: matterId,
            details: {
              artifactType,
              india: state.evaluation.entityStatus.india.status,
              us: state.evaluation.entityStatus.us.status,
              indiaReverted: state.evaluation.entityStatus.indiaReverted,
              usReverted: state.evaluation.entityStatus.usReverted,
              rule73Warning: Boolean(state.evaluation.entityStatus.rule73Warning),
            },
            createdAt: at,
          });
          return reply({
            matterId,
            artifactType,
            revalidatedAt: at.toISOString(),
            entityStatus: state.evaluation.entityStatus,
            warnings: state.evaluation.warnings,
            rule73Warning: state.evaluation.entityStatus.rule73Warning,
            blocked: state.evaluation.blocked,
            features: state.evaluation.features,
          }, 200);
        });
      } catch (error) {
        return errorResponse(error);
      }
    },

    async checkFeature(matterId: string, feature: string): Promise<Response> {
      try {
        if (!isUuid(matterId)) return failure(404, "Matter not found.");
        const allowedFeatures: ComplianceFeature[] = ["factEntry", "sandbox", "llm", "search", "packages", "export"];
        if (!allowedFeatures.includes(feature as ComplianceFeature)) return failure(422, "Unknown compliance feature.");
        const current = await actor();
        return await runAs(current, async (client) => {
          await assertMatter(client, matterId);
          const state = await loadGateState(client, matterId);
          const allowed = state.evaluation.features[feature as ComplianceFeature];
          if (!allowed) {
            return reply({
              allowed: false,
              feature,
              error: "compliance_gate_blocked",
              blockingQuestions: state.evaluation.blockingQuestions,
              hardStops: state.evaluation.hardStops,
            }, 403);
          }
          return reply({ allowed: true, feature }, 200);
        });
      } catch (error) {
        return errorResponse(error);
      }
    },
  };

  return operations;
}

function errorResponse(error: unknown): Response {
  if (error instanceof ComplianceGateError) return failure(error.status, error.message);
  if (isRecord(error) && typeof error.code === "string") {
    if (error.code === "P0002") return failure(404, "Not found.");
    if (error.code === "42501") return failure(403, "You do not have permission for this action.");
    if (error.code === "22023") return failure(422, "Provide valid input.");
    if (error.code === "23505") return failure(409, "That compliance record already exists.");
  }
  process.stderr.write("web.compliance_gate_failed\n");
  return failure(503, "Compliance gate is temporarily unavailable.");
}

export type ComplianceGateOperations = ReturnType<typeof makeComplianceGateOperations>;
