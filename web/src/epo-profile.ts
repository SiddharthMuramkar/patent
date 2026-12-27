import { randomBytes, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { ReadIdentity } from "./access";
import {
  PROFILE_KEYS,
  PROFILE_VERSION,
  ProfileError,
  addMonthsClamped,
  artifactDescriptor,
  canonicalIrHash,
  canonicalJson,
  canonicalSegments,
  claimSetHash,
  createProfileBase,
  estimateOfficialFees,
  estimatePageCount,
  evaluateProfileGate,
  getAllowlistedProfile,
  hashCanonical,
  isAllowlistedProfileKey,
  isNonEmptyString,
  isRecord,
  profileErrorResponse,
  profileReply,
  renderSimpleDocx,
  sha256Hex,
  validateCanonicalClaims,
  validateCanonicalIr,
  validateDrawingPassThrough,
  type CanonicalClaim,
  type CanonicalIr,
  type CanonicalIrBaseline,
  type CanonicalIrSegment,
  type DrawingPassThroughInput,
  type FeeSchedule,
  type NormalizedArtifact,
  type ProfileBase,
  type ProfileOptions,
  type SimpleDocxInput,
} from "./international-profiles";

// ---------------------------------------------------------------------------
// EPC member states and Art. 133(2)/134 representative gate
// ---------------------------------------------------------------------------

export const EPC_CONTRACTING_STATES = [
  "AL", "AT", "BE", "BG", "CH", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GB",
  "GR", "HR", "HU", "IE", "IS", "IT", "LI", "LT", "LU", "LV", "MC", "ME", "MK", "MT",
  "NL", "NO", "PL", "PT", "RO", "RS", "SE", "SI", "SK", "SM", "TR",
] as const;

const COUNTRY_NAME_TO_CODE: Record<string, string> = {
  GERMANY: "DE",
  FRANCE: "FR",
  "UNITED KINGDOM": "GB",
  UK: "GB",
  NETHERLANDS: "NL",
  SWITZERLAND: "CH",
  SWEDEN: "SE",
  ITALY: "IT",
  SPAIN: "ES",
  "UNITED STATES": "US",
  "UNITED STATES OF AMERICA": "US",
  USA: "US",
  INDIA: "IN",
  CHINA: "CN",
  JAPAN: "JP",
  "KOREA": "KR",
  "SOUTH KOREA": "KR",
  "REPUBLIC OF KOREA": "KR",
};

export function normalizeStateCode(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const trimmed = value.trim().toUpperCase();
  if (!trimmed) return null;
  return COUNTRY_NAME_TO_CODE[trimmed] ?? trimmed;
}

export function isEpcContractingState(value: unknown): boolean {
  const code = normalizeStateCode(value);
  return code !== null && (EPC_CONTRACTING_STATES as readonly string[]).includes(code);
}

export type EpoRepresentativeInfo = {
  userId?: string;
  name?: string;
  registrationNumber?: string;
  isEuropeanPatentAttorney?: boolean;
  credentialActive?: boolean;
  credentialId?: string | null;
  credentialVerifiedAt?: string;
  credentialExpiresAt?: string;
};

export type EpoRepresentativeGateResult = {
  ok: boolean;
  representativeRequired: boolean;
  hasNonEpcApplicant: boolean;
  hasEpcApplicant: boolean;
  findings: Array<{ code: string; message: string; severity: "block" }>;
  poaRequired: boolean;
};

export function evaluateEpoRepresentativeGatePure(input: {
  applicants: ReadonlyArray<{ name?: string; residenceState?: string; residenceCountry?: string }>;
  representative?: EpoRepresentativeInfo | null;
}): EpoRepresentativeGateResult {
  const applicants = input.applicants;
  const findings: Array<{ code: string; message: string; severity: "block" }> = [];
  if (applicants.length === 0) {
    findings.push({ code: "EPO_APPLICANT_REQUIRED", message: "At least one applicant is required for an EPO filing.", severity: "block" });
  }
  const states = applicants.map((applicant) => normalizeStateCode(applicant.residenceState ?? applicant.residenceCountry));
  const hasEpcApplicant = states.some((state) => state !== null && isEpcContractingState(state));
  const hasNonEpcApplicant = states.some((state) => state === null || !isEpcContractingState(state));
  const representative = input.representative ?? null;
  if (hasNonEpcApplicant && representative === null) {
    findings.push({
      code: "EPO_ART_133_2_REPRESENTATIVE_REQUIRED",
      message: "A non-EPC applicant must appoint a professional representative under Art. 133(2) EPC.",
      severity: "block",
    });
  }
  if (representative !== null) {
    const validEpa = representative.isEuropeanPatentAttorney === true && representative.credentialActive === true;
    if (!validEpa) {
      findings.push({
        code: "EPO_ART_134_EUROPEAN_PATENT_ATTORNEY_REQUIRED",
        message: "Representation before the EPO requires an active European Patent Attorney on the EPO register (Art. 134 EPC).",
        severity: "block",
      });
    }
  }
  const ok = findings.length === 0;
  return {
    ok,
    representativeRequired: hasNonEpcApplicant,
    hasNonEpcApplicant,
    hasEpcApplicant,
    findings,
    poaRequired: ok && representative !== null,
  };
}

// ---------------------------------------------------------------------------
// Deterministic Rule 43(1) and Rule 43(7) EPC claim linters
// ---------------------------------------------------------------------------

export type EpoLintFinding = {
  code: string;
  claimId?: string;
  severity: "block";
  message: string;
  detail?: unknown;
};

const CHARACTERISING_PATTERNS: readonly RegExp[] = [
  /\bcharacteri[sz]ed in that\b/i,
  /\bdadurch gekennzeichnet,?\s*dass\b/i,
  /\bcaract[ée]ris[ée] en ce que\b/i,
];

function findCharacterisingDelimiter(text: string): Array<{ index: number; length: number }> {
  const hits: Array<{ index: number; length: number }> = [];
  for (const pattern of CHARACTERISING_PATTERNS) {
    const global = new RegExp(pattern.source, pattern.flags.includes("g") ? pattern.flags : `${pattern.flags}g`);
    let match: RegExpExecArray | null;
    while ((match = global.exec(text)) !== null) {
      hits.push({ index: match.index, length: match[0].length });
      if (match[0].length === 0) break;
    }
  }
  hits.sort((a, b) => a.index - b.index);
  return hits;
}

export function lintEpoRule43_1(claims: readonly CanonicalClaim[]): EpoLintFinding[] {
  const findings: EpoLintFinding[] = [];
  for (const claim of claims) {
    if (claim.type !== "independent") continue;
    const hits = findCharacterisingDelimiter(claim.text);
    if (hits.length === 0) {
      findings.push({
        code: "EPO_RULE_43_1_TWO_PART_MISSING",
        claimId: claim.id,
        severity: "block",
        message: `Independent claim ${claim.number} lacks the Rule 43(1) two-part characterising delimiter.`,
      });
      continue;
    }
    if (hits.length > 1) {
      findings.push({
        code: "EPO_RULE_43_1_MULTIPLE_DELIMITERS",
        claimId: claim.id,
        severity: "block",
        message: `Independent claim ${claim.number} has more than one characterising delimiter.`,
      });
      continue;
    }
    const hit = hits[0];
    const preamble = claim.text.slice(0, hit.index).trim();
    const characterising = claim.text.slice(hit.index + hit.length).trim();
    if (preamble.length < 3) {
      findings.push({
        code: "EPO_RULE_43_1_PREAMBLE_MISSING",
        claimId: claim.id,
        severity: "block",
        message: `Independent claim ${claim.number} has an empty preamble before the characterising portion.`,
      });
    }
    if (characterising.length < 3) {
      findings.push({
        code: "EPO_RULE_43_1_CHARACTERISING_MISSING",
        claimId: claim.id,
        severity: "block",
        message: `Independent claim ${claim.number} has an empty characterising portion.`,
      });
    }
  }
  return findings;
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function lintEpoRule43_7(
  claims: readonly CanonicalClaim[],
  referenceSignsInput: readonly string[] = [],
): EpoLintFinding[] {
  const findings: EpoLintFinding[] = [];
  const declared = new Set<string>();
  for (const sign of referenceSignsInput) {
    if (typeof sign === "string" && sign.trim()) declared.add(sign.trim().toLowerCase());
  }
  for (const claim of claims) {
    for (const sign of claim.referenceSigns ?? []) {
      if (typeof sign === "string" && sign.trim()) declared.add(sign.trim().toLowerCase());
    }
  }
  for (const claim of claims) {
    const text = claim.text;
    const parenthesized = new Set<string>();
    for (const match of text.matchAll(/\(\s*([0-9]+[a-z]?)\s*\)/gi)) {
      const sign = match[1].toLowerCase();
      parenthesized.add(sign);
      if (declared.size > 0 && !declared.has(sign)) {
        findings.push({
          code: "EPO_RULE_43_7_UNKNOWN_REFERENCE_SIGN",
          claimId: claim.id,
          severity: "block",
          message: `Claim ${claim.number} contains unknown reference sign (${match[1]}).`,
          detail: { sign: match[1] },
        });
      }
    }
    // Square/curly bracketed numerals are not EPC Rule 43(7) parentheses.
    for (const match of text.matchAll(/[\[{]\s*([0-9]+[a-z]?)\s*[\]}]/gi)) {
      findings.push({
        code: "EPO_RULE_43_7_UNPARENTHESIZED_REFERENCE_SIGN",
        claimId: claim.id,
        severity: "block",
        message: `Claim ${claim.number} reference sign ${match[1]} must be in parentheses under Rule 43(7) EPC.`,
        detail: { sign: match[1] },
      });
    }
    for (const rawSign of declared) {
      if (!/^[0-9]+[a-z]?$/i.test(rawSign)) continue;
      const pattern = new RegExp(`(?<![0-9a-zA-Z])${escapeRegExp(rawSign)}(?![0-9a-zA-Z])`, "gi");
      for (const match of text.matchAll(pattern)) {
        const start = match.index ?? 0;
        const end = start + match[0].length;
        const before = text.slice(0, start);
        const after = text.slice(end);
        const inParens = /\(\s*$/.test(before) && /^\s*\)/.test(after);
        if (!inParens) {
          findings.push({
            code: "EPO_RULE_43_7_UNPARENTHESIZED_REFERENCE_SIGN",
            claimId: claim.id,
            severity: "block",
            message: `Claim ${claim.number} reference sign ${rawSign} must be placed in parentheses under Rule 43(7) EPC.`,
            detail: { sign: rawSign },
          });
        }
      }
    }
    // Detect bare lowercase-suffixed reference signs like 12a when declared or not parenthesized.
    for (const match of text.matchAll(/(?<![0-9a-zA-Z(])\b(\d+[a-z])\b(?![0-9a-zA-Z)])/g)) {
      const sign = match[1].toLowerCase();
      if (declared.size === 0 || declared.has(sign)) {
        const start = match.index ?? 0;
        const end = start + match[0].length;
        const before = text.slice(0, start);
        const after = text.slice(end);
        const inParens = /\(\s*$/.test(before) && /^\s*\)/.test(after);
        if (!inParens) {
          findings.push({
            code: "EPO_RULE_43_7_UNPARENTHESIZED_REFERENCE_SIGN",
            claimId: claim.id,
            severity: "block",
            message: `Claim ${claim.number} reference sign ${match[1]} must be placed in parentheses under Rule 43(7) EPC.`,
            detail: { sign: match[1] },
          });
        }
      }
    }
  }
  return findings;
}

export type EpoClaimLintResult = {
  ok: boolean;
  findings: EpoLintFinding[];
  rule43_1: { passed: boolean; findings: EpoLintFinding[] };
  rule43_7: { passed: boolean; findings: EpoLintFinding[] };
};

export function runEpoClaimLinters(
  claims: readonly CanonicalClaim[],
  referenceSigns: readonly string[] = [],
): EpoClaimLintResult {
  const findings43_1 = lintEpoRule43_1(claims);
  const findings43_7 = lintEpoRule43_7(claims, referenceSigns);
  const findings = [...findings43_1, ...findings43_7];
  return {
    ok: findings.length === 0,
    findings,
    rule43_1: { passed: findings43_1.length === 0, findings: findings43_1 },
    rule43_7: { passed: findings43_7.length === 0, findings: findings43_7 },
  };
}

// ---------------------------------------------------------------------------
// Zero-waiver Art. 123(2) EPC whole-application added-matter audit
// ---------------------------------------------------------------------------

export type AddedMatterFinding = {
  code: "ADDED_MATTER" | "BASELINE_MISSING";
  component: string;
  targetId: string;
  severity: "block";
  waiverAllowed: false;
  message: string;
};

export type EpoAddedMatterAudit = {
  zeroWaiver: true;
  ok: boolean;
  baselineSha256: string;
  applicationSha256: string;
  auditSha256: string;
  findings: AddedMatterFinding[];
  findingsCount: number;
  checkedComponents: string[];
};

function normalizeApplicationText(value: string): string {
  return value
    .replace(/^\s*(?:claim\s+)?\d+\s*[.):]?\s*/i, "")
    .replace(/characteri[sz]ed in that/gi, " ")
    .replace(/dadurch gekennzeichnet,?\s*dass/gi, " ")
    .replace(/caract[ée]ris[ée] en ce que/gi, " ")
    .replace(/\(\s*[0-9]+[a-z]?\s*\)/gi, " ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .toLowerCase()
    .trim()
    .replace(/\s+/g, " ");
}

function baselineSegments(baseline: CanonicalIrBaseline): CanonicalIrSegment[] {
  if (baseline.segments && baseline.segments.length > 0) return baseline.segments;
  const segments: CanonicalIrSegment[] = [
    { id: "SEG.TITLE", kind: "title", text: baseline.title },
    { id: "SEG.ABSTRACT", kind: "abstract", text: baseline.abstract },
  ];
  baseline.description.split(/\n\s*\n|\r\n\s*\r\n/).map((part) => part.trim()).filter(Boolean).forEach((text, index) => {
    segments.push({ id: `SEG.DESC.${String(index + 1).padStart(4, "0")}`, kind: "description", text });
  });
  for (const claim of [...baseline.claims].sort((a, b) => a.number - b.number)) {
    segments.push({ id: `SEG.CLAIM.C${claim.number}`, kind: "claim", text: claim.text, claimId: claim.id });
  }
  for (const drawing of baseline.drawings ?? []) {
    segments.push({ id: `SEG.FIG.${drawing.figureId}`, kind: "drawing_caption", text: drawing.caption, figureId: drawing.figureId });
  }
  return segments;
}

function validateBaseline(input: unknown): CanonicalIrBaseline | null {
  if (!isRecord(input)) return null;
  if (typeof input.title !== "string" || typeof input.abstract !== "string" || typeof input.description !== "string") return null;
  let claims: CanonicalClaim[];
  try {
    claims = validateCanonicalClaims(input.claims);
  } catch {
    return null;
  }
  return {
    title: input.title,
    abstract: input.abstract,
    description: input.description,
    claims,
    ...(Array.isArray(input.segments) ? { segments: input.segments as CanonicalIrSegment[] } : {}),
    ...(Array.isArray(input.drawings) ? { drawings: input.drawings as CanonicalIrBaseline["drawings"] } : {}),
  };
}

export function auditEpoAddedMatter(applicationInput: unknown, baselineInput?: unknown): EpoAddedMatterAudit {
  const application = validateCanonicalIr(applicationInput);
  let baselineRaw = baselineInput;
  if (baselineRaw === undefined || baselineRaw === null) baselineRaw = application.asFiledBaseline;
  const baseline = validateBaseline(baselineRaw);
  const applicationHash = canonicalIrHash(application);
  const segments = canonicalSegments(application);
  const checkedComponents = segments.map((segment) => `${segment.kind}:${segment.id}`);
  const findings: AddedMatterFinding[] = [];
  if (baseline === null) {
    const baselineSha = hashCanonical({ missing: true, applicationHash });
    findings.push({
      code: "BASELINE_MISSING",
      component: "whole_application",
      targetId: "asFiledBaseline",
      severity: "block",
      waiverAllowed: false,
      message: "An As-Filed Baseline is required for the Art. 123(2) EPC whole-application audit.",
    });
    const auditBase = {
      zeroWaiver: true as const,
      ok: false,
      baselineSha256: baselineSha,
      applicationSha256: applicationHash,
      findings,
      findingsCount: findings.length,
      checkedComponents,
    };
    return { ...auditBase, auditSha256: hashCanonical(auditBase) };
  }
  const baseSegments = baselineSegments(baseline);
  const baselineNormalizedParts = baseSegments.map((segment) => normalizeApplicationText(segment.text)).filter(Boolean);
  const baselineFull = baselineNormalizedParts.join(" ");
  const baselineSha = hashCanonical({
    title: baseline.title,
    abstract: baseline.abstract,
    description: baseline.description,
    claims: baseline.claims,
    segments: baseSegments,
    drawings: baseline.drawings ?? [],
  });
  for (const segment of segments) {
    const normalized = normalizeApplicationText(segment.text);
    if (normalized.length === 0) continue;
    const exactMatch = baselineFull.includes(normalized);
    if (!exactMatch) {
      // Allow a current component assembled only from tokens contained in one
      // baseline component with identical token multiset (presentational only).
      const currentTokens = normalized.split(" ").sort();
      const contained = baselineNormalizedParts.some((part) => {
        const partTokens = part.split(" ").sort();
        let i = 0;
        for (const token of currentTokens) {
          while (i < partTokens.length && partTokens[i] !== token) i += 1;
          if (i >= partTokens.length) return false;
          i += 1;
        }
        return true;
      });
      if (!contained) {
        findings.push({
          code: "ADDED_MATTER",
          component: segment.kind,
          targetId: segment.id,
          severity: "block",
          waiverAllowed: false,
          message: `Whole-application Art. 123(2) audit found added matter in ${segment.kind} ${segment.id}.`,
        });
      }
    }
  }
  // Claims are also checked individually even if a custom segment list omitted one.
  for (const claim of application.claims) {
    const normalized = normalizeApplicationText(claim.text);
    if (!normalized) continue;
    if (!baselineFull.includes(normalized)) {
      const exists = findings.some((finding) => finding.component === "claim" && finding.targetId.startsWith("claim:"));
      const alreadySegment = findings.some((finding) => finding.component === "claim" && (finding.targetId === `SEG.CLAIM.C${claim.number}` || finding.targetId === claim.id));
      if (!exists && !alreadySegment) {
        findings.push({
          code: "ADDED_MATTER",
          component: "claim",
          targetId: claim.id,
          severity: "block",
          waiverAllowed: false,
          message: `Whole-application Art. 123(2) audit found added matter in claim ${claim.number}.`,
        });
      }
    }
  }
  const keyed = new Map<string, AddedMatterFinding>();
  for (const finding of findings) keyed.set(`${finding.component}:${finding.targetId}`, finding);
  const deduped = [...keyed.values()];
  const auditBase = {
    zeroWaiver: true as const,
    ok: deduped.length === 0,
    baselineSha256: baselineSha,
    applicationSha256: applicationHash,
    findings: deduped,
    findingsCount: deduped.length,
    checkedComponents,
  };
  return { ...auditBase, auditSha256: hashCanonical(auditBase) };
}

// ---------------------------------------------------------------------------
// Route and translation gating (zero automatic translation)
// ---------------------------------------------------------------------------

export type EpoLanguage = "EN" | "FR" | "DE";
export type EpoRouteKind = "euro_direct" | "euro_pct";

export function normalizeEpoLanguage(value: unknown): EpoLanguage | null {
  if (typeof value !== "string") return null;
  const normalized = value.trim().toUpperCase();
  return normalized === "EN" || normalized === "FR" || normalized === "DE" ? normalized : null;
}

export function validateEpoRouteInputPure(input: {
  routeKind: unknown;
  language: unknown;
  ir?: Record<string, unknown>;
}): { routeKind: EpoRouteKind; language: EpoLanguage; requiresLanguageMatch: boolean } {
  if (input.routeKind !== "euro_direct" && input.routeKind !== "euro_pct") {
    throw new ProfileError(422, "epo_route_invalid", "EPO route must be euro_direct or euro_pct.");
  }
  const language = normalizeEpoLanguage(input.language);
  if (!language) throw new ProfileError(422, "epo_language_required", "EPO filing language must be EN, FR, or DE.");
  const ir = isRecord(input.ir) ? input.ir : {};
  const international = isRecord(ir.internationalApplication) ? ir.internationalApplication : {};
  const filingRoute = typeof ir.filingRoute === "string" ? ir.filingRoute.toLowerCase() : "";
  if (input.routeKind === "euro_pct") {
    if (!isNonEmptyString(international.pctApplicationNumber, 120) && filingRoute !== "pct" && filingRoute !== "euro_pct" && filingRoute !== "pct_national_phase") {
      throw new ProfileError(422, "euro_pct_requires_pct_application", "Euro-PCT entry requires a PCT application number or PCT filing route.");
    }
  } else if (filingRoute === "pct" || filingRoute === "pct_national_phase" || filingRoute === "euro_pct" || isNonEmptyString(international.pctApplicationNumber, 120)) {
    if (filingRoute !== "euro_direct" && filingRoute !== "direct") {
      throw new ProfileError(409, "epo_route_mismatch", "Euro-direct filing cannot use a PCT application as its basis.");
    }
  }
  return { routeKind: input.routeKind, language, requiresLanguageMatch: true };
}

export type EpoTranslationArtifactInput = {
  name?: string;
  language?: string;
  sourceLanguage?: string;
  contentBase64?: string;
  humanTranslated?: boolean;
  machineTranslated?: boolean;
  sha256?: string;
};

function decodeBase64Content(value: unknown, label: string): Buffer {
  if (!isNonEmptyString(value) || value.length > 20_000_000) {
    throw new ProfileError(422, "invalid_translation_artifact", `${label} requires base64 content.`);
  }
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(value)) {
    throw new ProfileError(422, "invalid_translation_artifact", `${label} base64 content is malformed.`);
  }
  return Buffer.from(value, "base64");
}

export function validateEpoTranslationArtifacts(
  artifactsInput: unknown,
  sourceLanguage: string,
  targetLanguage: EpoLanguage,
): NormalizedArtifact[] {
  const normalizedSource = normalizeEpoLanguage(sourceLanguage);
  if (!normalizedSource) {
    throw new ProfileError(422, "epo_source_language_unsupported", "EPO source language must be EN, FR, or DE.");
  }
  const list = artifactsInput === undefined || artifactsInput === null ? [] : artifactsInput;
  if (!Array.isArray(list)) throw new ProfileError(422, "invalid_translation_artifact", "Translation artifacts must be an array.");
  const artifacts: NormalizedArtifact[] = [];
  for (const entry of list) {
    if (!isRecord(entry)) throw new ProfileError(422, "invalid_translation_artifact", "Translation artifact must be an object.");
    if (entry.machineTranslated === true || entry.humanTranslated !== true) {
      throw new ProfileError(422, "EPO_AUTO_TRANSLATION_FORBIDDEN", "Translations must be human-provided pass-through artifacts; automated translation is forbidden.");
    }
    const artifactLanguage = normalizeEpoLanguage(entry.language);
    if (!artifactLanguage || artifactLanguage !== targetLanguage) {
      throw new ProfileError(422, "translation_language_mismatch", "Translation pass-through artifact language must match the EPO filing language.");
    }
    const content = decodeBase64Content(entry.contentBase64, "translation artifact");
    const computed = sha256Hex(content);
    if (typeof entry.sha256 === "string" && entry.sha256 !== computed) {
      throw new ProfileError(422, "artifact_hash_mismatch", "Translation pass-through hash does not match its content.");
    }
    const fileName = isNonEmptyString(entry.name, 255) ? entry.name.trim() : `translation-${targetLanguage.toLowerCase()}.txt`;
    artifacts.push({
      name: `translations/${fileName}`,
      mediaType: "text/plain",
      role: "translation-pass-through",
      content,
      sha256: computed,
      byteSize: content.length,
      passThrough: true,
      transformed: false,
    });
  }
  if (normalizedSource !== targetLanguage && artifacts.length === 0) {
    throw new ProfileError(409, "EPO_AUTO_TRANSLATION_FORBIDDEN", `A human ${targetLanguage} translation pass-through is required; the platform never auto-translates.`);
  }
  return artifacts;
}

// ---------------------------------------------------------------------------
// EPO package building (Form 1001/1200, EPO DOCX, POA, EUR fees, blank signs)
// ---------------------------------------------------------------------------

function jsonArtifact(name: string, role: string, value: unknown): NormalizedArtifact {
  const content = Buffer.from(canonicalJson(value), "utf8");
  return {
    name,
    mediaType: "application/json",
    role,
    content,
    sha256: sha256Hex(content),
    byteSize: content.length,
    passThrough: false,
    transformed: true,
  };
}

function docxArtifact(name: string, role: string, input: SimpleDocxInput): NormalizedArtifact {
  const content = renderSimpleDocx(input);
  return {
    name,
    mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    role,
    content,
    sha256: sha256Hex(content),
    byteSize: content.length,
    passThrough: false,
    transformed: true,
  };
}

export type EpoPackageBuildInput = {
  ir: CanonicalIr;
  profileKey?: string;
  profileVersion?: string;
  routeKind: EpoRouteKind;
  language: EpoLanguage;
  verificationId: string;
  feeSchedule: FeeSchedule;
  claims?: readonly CanonicalClaim[];
  variantId?: string | null;
  drawings?: readonly DrawingPassThroughInput[];
  translationArtifacts?: readonly EpoTranslationArtifactInput[];
  representative?: EpoRepresentativeInfo | null;
  applicants?: CanonicalIr["applicants"];
  pageCount?: number;
  designatedStateCount?: number;
  verifiedEntityEvidence?: boolean;
  attestationId: string;
  epPractitionerUserId: string;
  epCredentialId: string;
  audit: EpoAddedMatterAudit;
  userId?: string;
  residencyDisclosure?: Record<string, unknown>;
};

export type EpoPackageBuild = {
  profileKey: string;
  profileVersion: string;
  routeKind: EpoRouteKind;
  language: EpoLanguage;
  irRevisionId: string;
  irSha256: string;
  claimsSha256: string;
  artifacts: NormalizedArtifact[];
  artifactDescriptors: ReturnType<typeof artifactDescriptor>[];
  manifest: Record<string, unknown>;
  manifestSha256: string;
  feeEstimate: ReturnType<typeof estimateOfficialFees>;
};

export function buildEpoPackage(input: EpoPackageBuildInput): EpoPackageBuild {
  const profile = getAllowlistedProfile(PROFILE_KEYS.epo, input.profileVersion ?? PROFILE_VERSION);
  if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "EPO profile is not allowlisted.");
  const ir = validateCanonicalIr(input.ir);
  const route = validateEpoRouteInputPure({ routeKind: input.routeKind, language: input.language, ir: ir as unknown as Record<string, unknown> });
  const claims = input.claims ?? ir.claims;
  const referenceSigns = [
    ...(ir.referenceSigns ?? []),
    ...claims.flatMap((claim) => claim.referenceSigns ?? []),
    ...(ir.drawings ?? []).flatMap((drawing) => drawing.referenceSigns ?? []),
  ];
  const linters = runEpoClaimLinters(claims, referenceSigns);
  if (!linters.ok) {
    throw new ProfileError(409, "EPO_RULE_LINTER_FAILED", "EPO Rule 43(1)/(7) claim linters found blocking defects.", { findings: linters.findings });
  }
  const translationArtifacts = validateEpoTranslationArtifacts(input.translationArtifacts ?? [], ir.sourceLanguage, route.language);
  const drawings = validateDrawingPassThrough(input.drawings ?? []);
  if ((ir.drawings?.length ?? 0) > 0 && drawings.length === 0) {
    throw new ProfileError(422, "drawing_ir_pass_through_required", "EPO package requires Drawing IR PDF/A-1b pass-through for every drawing.");
  }
  const applicants = input.applicants ?? ir.applicants ?? [];
  const representativeGate = evaluateEpoRepresentativeGatePure({ applicants, representative: input.representative ?? null });
  if (!representativeGate.ok) {
    const first = representativeGate.findings[0];
    throw new ProfileError(409, first.code, first.message, { findings: representativeGate.findings });
  }
  if (!input.audit.ok || input.audit.findingsCount !== 0) {
    throw new ProfileError(409, "EPO_ART123_2_ADDED_MATTER", "Art. 123(2) EPC added matter blocks sealing; waivers are not supported.", { findings: input.audit.findings });
  }
  const irSha = canonicalIrHash(ir);
  const claimsSha = claimSetHash(claims);
  if (input.audit.applicationSha256 !== irSha) {
    throw new ProfileError(409, "EPO_ART123_2_ATTESTATION_INVALID", "Art. 123(2) attestation audit was performed over a different application hash.");
  }
  const feeEstimate = estimateOfficialFees(input.feeSchedule, {
    pageCount: input.pageCount ?? estimatePageCount(ir),
    claimCount: claims.length,
    independentClaimCount: claims.filter((claim) => claim.type === "independent").length,
    designatedStateCount: input.designatedStateCount ?? 0,
    verifiedEntityEvidence: input.verifiedEntityEvidence === true,
  });
  const reference = input.representative ?? null;
  const routeDetails: Record<string, unknown> = {
    routeKind: route.routeKind,
    language: route.language,
    sourceLanguage: ir.sourceLanguage,
    autoTranslation: false,
  };
  if (route.routeKind === "euro_pct") {
    const international = ir.internationalApplication ?? {};
    const priorityDate = ir.priorityDate;
    const entryDeadline = priorityDate ? new Date(addMonthsClamped(new Date(`${priorityDate}T00:00:00.000Z`), 31)).toISOString().slice(0, 10) : null;
    routeDetails.pctApplicationNumber = international.pctApplicationNumber ?? null;
    routeDetails.internationalFilingDate = international.internationalFilingDate ?? ir.filingDate ?? null;
    routeDetails.entryDeadline31Months = entryDeadline;
  }
  const form1001 = {
    form: "EPO Form 1001",
    title: "Request for grant of a European patent (draft)",
    routeKind: route.routeKind,
    language: route.language,
    applicationTitle: ir.title,
    applicants,
    inventors: ir.inventors ?? [],
    representative: reference ? {
      userId: reference.userId ?? null,
      name: reference.name ?? null,
      registrationNumber: reference.registrationNumber ?? null,
      isEuropeanPatentAttorney: reference.isEuropeanPatentAttorney === true,
      credentialActive: reference.credentialActive === true,
    } : null,
    priorityDate: ir.priorityDate ?? null,
    filingDate: ir.filingDate ?? null,
    signatureBlock: "blank — human signature required: ________________________________",
    autoTranslation: false,
    myepoReadOnlyOnly: true,
  };
  const artifacts: NormalizedArtifact[] = [
    jsonArtifact("epo-form-1001-draft.json", "epo-form-1001-draft", form1001),
  ];
  if (route.routeKind === "euro_pct") {
    const form1200 = {
      form: "EPO Form 1200",
      title: "Entry into the European phase (Euro-PCT) — draft",
      language: route.language,
      pctApplicationNumber: ir.internationalApplication?.pctApplicationNumber ?? null,
      internationalFilingDate: ir.internationalApplication?.internationalFilingDate ?? ir.filingDate ?? null,
      priorityDate: ir.priorityDate ?? null,
      entryDeadline31Months: routeDetails.entryDeadline31Months,
      applicants,
      representative: form1001.representative,
      signatureBlock: "blank — human signature required: ________________________________",
      autoTranslation: false,
    };
    artifacts.push(jsonArtifact("epo-form-1200-draft.json", "epo-form-1200-draft", form1200));
  }
  const descriptionParagraphs = ir.description.split(/\n\s*\n|\r\n\s*\r\n/).map((part) => part.trim()).filter(Boolean);
  const applicationParagraphs = [
    `Filing language: ${route.language}. Source language: ${ir.sourceLanguage.toUpperCase()} (no automated translation).`,
    "Claims",
    ...claims.map((claim) => `${claim.number}. ${claim.text}`),
    "Description",
    ...descriptionParagraphs,
    "Abstract",
    ir.abstract,
  ];
  artifacts.push(docxArtifact("epo-application.docx", "epo-application-docx", {
    title: ir.title,
    paragraphs: applicationParagraphs,
  }));
  artifacts.push(...drawings);
  artifacts.push(...translationArtifacts);
  if (reference !== null) {
    artifacts.push(docxArtifact("epo-poa.docx", "poa-draft", {
      title: "Power of Attorney — European Patent Office (Art. 133(2)/134 EPC)",
      paragraphs: [
        `Representative: ${reference.name ?? reference.userId ?? "European Patent Attorney"}`,
        `Registration number: ${reference.registrationNumber ?? "on EPO register"}`,
        `Applicant(s): ${applicants.map((applicant) => applicant.name ?? "Applicant").join(", ") || "Applicant"}`,
        "The undersigned applicant appoints the above European Patent Attorney to act before the EPO in this matter.",
        "This draft is unsigned. A human must sign and file it; the platform does not sign or file.",
      ],
      blankSignatureBlock: true,
    }));
  }
  artifacts.push(jsonArtifact("epo-fee-estimate.json", "fee-estimate", feeEstimate));
  const descriptors = artifacts.map(artifactDescriptor);
  const manifest: Record<string, unknown> = {
    manifestVersion: "profile-package-manifest.v1",
    profileKey: profile.profileKey,
    profileVersion: profile.version,
    jurisdiction: "EP",
    kind: "epo",
    ...routeDetails,
    irRevisionId: ir.irRevisionId,
    irSha256: irSha,
    claimsSha256: claimsSha,
    verificationId: input.verificationId,
    rulePackVersion: "epo-2026.1",
    rendererVersion: "profile-docx-v1",
    feeScheduleId: feeEstimate.scheduleId,
    feeScheduleVersion: feeEstimate.scheduleVersion,
    feeEstimate,
    claims: {
      variantId: input.variantId ?? null,
      linters: {
        rule43_1: linters.rule43_1.passed ? "passed" : "failed",
        rule43_7: linters.rule43_7.passed ? "passed" : "failed",
      },
    },
    representation: {
      ...representativeGate,
      applicantStates: applicants.map((applicant) => normalizeStateCode(applicant.residenceState ?? applicant.residenceCountry)),
      representative: form1001.representative,
    },
    art123_2: {
      zeroWaiver: true,
      auditSha256: input.audit.auditSha256,
      baselineSha256: input.audit.baselineSha256,
      findingsCount: 0,
      attestationId: input.attestationId,
      epPractitionerUserId: input.epPractitionerUserId,
      credentialId: input.epCredentialId,
    },
    translationPassThrough: translationArtifacts.map(artifactDescriptor),
    autoTranslation: false,
    myepo: {
      readOnlyOnly: true,
      onlineFilingScopesExcluded: true,
      writeScopesExcluded: true,
      tokensAtRest: false,
    },
    signatures: "blank",
    residencyDisclosure: input.residencyDisclosure ?? {
      usOnlyProcessing: true,
      crossBorderDisclosureRequiredFor: ["IN", "EU"],
    },
    artifacts: descriptors,
    createdForUserId: input.userId ?? null,
  };
  const manifestSha256 = hashCanonical(manifest);
  return {
    profileKey: profile.profileKey,
    profileVersion: profile.version,
    routeKind: route.routeKind,
    language: route.language,
    irRevisionId: ir.irRevisionId,
    irSha256: irSha,
    claimsSha256: claimsSha,
    artifacts,
    artifactDescriptors: descriptors,
    manifest,
    manifestSha256,
    feeEstimate,
  };
}

// ---------------------------------------------------------------------------
// Optional memory-only read-only MyEPO OAuth connection
// ---------------------------------------------------------------------------

export const MYEPO_READ_ONLY_SCOPES = ["openid", "profile", "myepo:read"] as const;
export const MYEPO_FORBIDDEN_SCOPES = [
  "myepo:online-filing",
  "myepo:online-filing:write",
  "myepo:online-filing:submit",
  "myepo:submit",
  "myepo:write",
  "myepo:delete",
  "epo:online-filing",
  "online-filing-2.0",
] as const;
export const MYEPO_READ_ONLY_SCOPE_POLICY = {
  tokenStorage: "memory-only",
  readOnly: true,
  excludesOnlineFiling2WriteScopes: true,
  scopesAtRest: false,
} as const;

export function validateMyepoScopes(requested: readonly string[]): string[] {
  if (!Array.isArray(requested) || requested.length === 0) {
    throw new ProfileError(422, "myepo_scopes_invalid", "MyEPO read-only connection requires explicit read-only scopes.");
  }
  const normalized: string[] = [];
  for (const scope of requested) {
    if (typeof scope !== "string" || !scope.trim()) throw new ProfileError(422, "myepo_scopes_invalid", "MyEPO scope must be a non-empty string.");
    const value = scope.trim();
    const lower = value.toLowerCase();
    if ((MYEPO_FORBIDDEN_SCOPES as readonly string[]).some((forbidden) => lower === forbidden || lower.startsWith(`${forbidden}:`))
      || /write|submit|delete|modif|filing|payment|pay/i.test(lower) && lower !== "myepo:read") {
      throw new ProfileError(422, "myepo_scope_forbidden", "Online Filing 2.0 write/submission scopes are strictly excluded from the MyEPO read-only connection.", { scope: value });
    }
    if (lower !== "openid" && lower !== "profile" && lower !== "myepo:read") {
      throw new ProfileError(422, "myepo_scope_forbidden", "Only read-only MyEPO scopes are permitted.", { scope: value });
    }
    normalized.push(value);
  }
  if (!normalized.includes("myepo:read")) {
    throw new ProfileError(422, "myepo_scope_forbidden", "The read-only myepo:read scope is required.");
  }
  return normalized;
}

function base64Url(buffer: Buffer): string {
  return buffer.toString("base64url");
}

export type MyepoOAuthConfig = {
  authorizationEndpoint: string;
  tokenEndpoint: string;
  apiBaseUrl?: string;
  clientId: string;
  redirectUri: string;
  scopes?: readonly string[];
  fetchImpl?: typeof fetch;
  now?: () => Date;
};

type MemoryToken = {
  accessToken: string;
  tokenType: string;
  scopes: string[];
  expiresAt: string;
};

type PendingAuthorization = {
  state: string;
  codeVerifier: string;
  scopes: string[];
};

export function buildMyepoAuthorizationUrl(config: MyepoOAuthConfig): {
  url: string;
  state: string;
  codeVerifier: string;
  codeChallenge: string;
  scopes: string[];
} {
  if (!isNonEmptyString(config.authorizationEndpoint, 2000) || !isNonEmptyString(config.tokenEndpoint, 2000)
    || !isNonEmptyString(config.clientId, 200) || !isNonEmptyString(config.redirectUri, 2000)) {
    throw new ProfileError(422, "myepo_config_invalid", "MyEPO OAuth configuration is incomplete.");
  }
  const scopes = validateMyepoScopes(config.scopes ?? MYEPO_READ_ONLY_SCOPES);
  const state = base64Url(randomBytes(24));
  const codeVerifier = base64Url(randomBytes(48));
  const codeChallenge = base64Url(sha256Bytes(codeVerifier));
  const url = new URL(config.authorizationEndpoint);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", config.clientId);
  url.searchParams.set("redirect_uri", config.redirectUri);
  url.searchParams.set("scope", scopes.join(" "));
  url.searchParams.set("state", state);
  url.searchParams.set("code_challenge", codeChallenge);
  url.searchParams.set("code_challenge_method", "S256");
  return { url: url.toString(), state, codeVerifier, codeChallenge, scopes };
}

function sha256Bytes(value: string): Buffer {
  return Buffer.from(sha256Hex(value), "hex");
}

export function createMyepoReadOnlyConnection(config: MyepoOAuthConfig) {
  const fetchImpl = config.fetchImpl ?? fetch;
  const now = config.now ?? (() => new Date());
  const scopes = validateMyepoScopes(config.scopes ?? MYEPO_READ_ONLY_SCOPES);
  let pending: PendingAuthorization | null = null;
  let token: MemoryToken | null = null;

  function authorizationUrl(): { url: string; state: string; codeVerifier: string; codeChallenge: string; scopes: string[] } {
    const built = buildMyepoAuthorizationUrl({ ...config, scopes });
    pending = { state: built.state, codeVerifier: built.codeVerifier, scopes: built.scopes };
    return built;
  }

  async function exchangeCode(code: string, state: string): Promise<{ connected: true; scopes: string[]; expiresAt: string; tokenStoredAtRest: false }> {
    if (!pending || state !== pending.state) {
      throw new ProfileError(409, "myepo_state_mismatch", "MyEPO authorization state is invalid or expired.");
    }
    if (!isNonEmptyString(code, 4000)) throw new ProfileError(422, "myepo_code_required", "Provide the MyEPO authorization code.");
    const body = new URLSearchParams({
      grant_type: "authorization_code",
      code,
      redirect_uri: config.redirectUri,
      client_id: config.clientId,
      code_verifier: pending.codeVerifier,
      scope: pending.scopes.join(" "),
    });
    const response = await fetchImpl(config.tokenEndpoint, {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
      body: body.toString(),
    });
    if (!response.ok) {
      throw new ProfileError(502, "myepo_token_exchange_failed", "MyEPO authorization code exchange failed.");
    }
    const payload: unknown = await response.json();
    if (!isRecord(payload) || !isNonEmptyString(payload.access_token, 8000)) {
      throw new ProfileError(502, "myepo_token_exchange_failed", "MyEPO token response was invalid.");
    }
    const returnedScopes = typeof payload.scope === "string" && payload.scope.trim()
      ? validateMyepoScopes(payload.scope.split(/\s+/))
      : pending.scopes;
    const expiresIn = typeof payload.expires_in === "number" && Number.isFinite(payload.expires_in) ? payload.expires_in : 3600;
    const memoryToken: MemoryToken = {
      accessToken: payload.access_token,
      tokenType: typeof payload.token_type === "string" ? payload.token_type : "Bearer",
      scopes: returnedScopes,
      expiresAt: new Date(now().getTime() + expiresIn * 1000).toISOString(),
    };
    token = memoryToken;
    pending = null;
    return { connected: true, scopes: memoryToken.scopes, expiresAt: memoryToken.expiresAt, tokenStoredAtRest: false };
  }

  function connectionState() {
    const active = token !== null && new Date(token.expiresAt).getTime() > now().getTime();
    return {
      readOnly: true as const,
      connected: active,
      scopes: active && token ? [...token.scopes] : [],
      expiresAt: active && token ? token.expiresAt : null,
      tokenInMemoryOnly: true as const,
      tokenStoredAtRest: false as const,
      onlineFilingWriteScopesExcluded: true as const,
    };
  }

  function disconnect(): void {
    token = null;
    pending = null;
  }

  async function readOnlyGet(path: string): Promise<unknown> {
    if (token === null || new Date(token.expiresAt).getTime() <= now().getTime()) {
      throw new ProfileError(401, "myepo_not_connected", "Connect MyEPO read-only before requesting data.");
    }
    if (!/^\/myepo\/read\/[A-Za-z0-9/_-]+$/.test(path) || path.includes("..")) {
      throw new ProfileError(422, "myepo_scope_forbidden", "Only read-only MyEPO GET endpoints are permitted; Online Filing 2.0 write/submission paths are excluded.");
    }
    const apiBase = config.apiBaseUrl ?? new URL(config.tokenEndpoint).origin;
    if (!apiBase.startsWith("https://")) {
      throw new ProfileError(422, "myepo_config_invalid", "MyEPO read-only API base must be HTTPS.");
    }
    const response = await fetchImpl(`${apiBase}${path}`, {
      method: "GET",
      headers: { accept: "application/json", authorization: `Bearer ${token.accessToken}` },
    });
    if (!response.ok) {
      throw new ProfileError(502, "myepo_read_failed", "MyEPO read-only request failed.");
    }
    return response.json();
  }

  return {
    readOnly: true as const,
    memoryOnly: true as const,
    scopes,
    authorizationUrl,
    exchangeCode,
    connectionState,
    disconnect,
    readOnlyGet,
  };
}

// ---------------------------------------------------------------------------
// Synthetic EP golden fixtures + T0/T2 eval hooks
// ---------------------------------------------------------------------------

const syntheticClaimsOnePart: CanonicalClaim[] = [
  { id: "C1", number: 1, type: "independent", category: "method", text: "A method of sorting synthetic widgets comprising receiving a widget (10) and sorting it." },
];
const syntheticClaimsTwoPart: CanonicalClaim[] = [
  { id: "C1", number: 1, type: "independent", category: "method", text: "A method of sorting synthetic widgets (10), characterised in that the widget (10) is sorted by weight." },
];
const syntheticClaimsBareSign: CanonicalClaim[] = [
  { id: "C1", number: 1, type: "independent", category: "method", text: "A method of sorting synthetic widgets 10, characterised in that the widget 10 is sorted by weight." },
];
const syntheticIr = (overrides: Partial<CanonicalIr> = {}): CanonicalIr => validateCanonicalIr({
  irRevisionId: "ep-fixture-ir-1",
  sourceLanguage: "en",
  filingRoute: "direct",
  title: "Synthetic folding ramp",
  abstract: "A synthetic ramp folds for transport.",
  description: "The synthetic ramp has a hinge. The hinge locks when deployed.",
  claims: syntheticClaimsTwoPart,
  drawings: [{ figureId: "FIG.1", caption: "Front view of the synthetic ramp.", referenceSigns: ["10"] }],
  applicants: [{ name: "Synthetic Applicant", residenceState: "DE" }],
  inventors: [{ name: "Synthetic Inventor", residenceState: "DE" }],
  filingDate: "2026-01-10",
  priorityDate: "2025-01-10",
  ...overrides,
});

const baselineFixture: CanonicalIrBaseline = {
  title: "Synthetic folding ramp",
  abstract: "A synthetic ramp folds for transport.",
  description: "The synthetic ramp has a hinge. The hinge locks when deployed.",
  claims: syntheticClaimsTwoPart,
  drawings: [{ figureId: "FIG.1", caption: "Front view of the synthetic ramp.", referenceSigns: ["10"] }],
};

export type EpoGoldenFixture = {
  id: string;
  tier: "T0" | "T2";
  synthetic: true;
  area: "route" | "art133" | "rule43" | "art123" | "myepo" | "translation";
  description: string;
  expected: { pass: boolean; code?: string };
  input: Record<string, unknown>;
};

export const EPO_GOLDEN_FIXTURES: readonly EpoGoldenFixture[] = [
  {
    id: "ep-t0-euro-direct-en",
    tier: "T0",
    synthetic: true,
    area: "route",
    description: "Euro-direct English route accepted.",
    expected: { pass: true },
    input: { routeKind: "euro_direct", language: "EN", ir: { filingRoute: "direct" } },
  },
  {
    id: "ep-t0-euro-pct-fr",
    tier: "T0",
    synthetic: true,
    area: "route",
    description: "Euro-PCT French route accepted when a PCT application number exists.",
    expected: { pass: true },
    input: { routeKind: "euro_pct", language: "FR", ir: { filingRoute: "pct", internationalApplication: { pctApplicationNumber: "PCT/EP2026/000001" } } },
  },
  {
    id: "ep-t0-euro-pct-missing-application",
    tier: "T0",
    synthetic: true,
    area: "route",
    description: "Euro-PCT blocked without a PCT application basis.",
    expected: { pass: false, code: "euro_pct_requires_pct_application" },
    input: { routeKind: "euro_pct", language: "EN", ir: { filingRoute: "direct" } },
  },
  {
    id: "ep-t0-art133-non-epc-no-rep",
    tier: "T0",
    synthetic: true,
    area: "art133",
    description: "Non-EPC applicant without representative is blocked under Art. 133(2) EPC.",
    expected: { pass: false, code: "EPO_ART_133_2_REPRESENTATIVE_REQUIRED" },
    input: { applicants: [{ name: "Synthetic US Applicant", residenceState: "US" }], representative: null },
  },
  {
    id: "ep-t0-art134-invalid-rep",
    tier: "T0",
    synthetic: true,
    area: "art133",
    description: "Unverified representative is blocked under Art. 134 EPC.",
    expected: { pass: false, code: "EPO_ART_134_EUROPEAN_PATENT_ATTORNEY_REQUIRED" },
    input: { applicants: [{ name: "Synthetic US Applicant", residenceState: "US" }], representative: { name: "Not EPA", isEuropeanPatentAttorney: false, credentialActive: false } },
  },
  {
    id: "ep-t0-art133-non-epc-valid-epa",
    tier: "T0",
    synthetic: true,
    area: "art133",
    description: "Non-EPC applicant with active European Patent Attorney passes.",
    expected: { pass: true },
    input: { applicants: [{ name: "Synthetic US Applicant", residenceState: "US" }], representative: { userId: "ep_attorney_fixture", isEuropeanPatentAttorney: true, credentialActive: true, registrationNumber: "EP-EPA-0001" } },
  },
  {
    id: "ep-t0-rule43-1-one-part-blocked",
    tier: "T0",
    synthetic: true,
    area: "rule43",
    description: "One-part independent claim fails Rule 43(1) two-part linter.",
    expected: { pass: false, code: "EPO_RULE_43_1_TWO_PART_MISSING" },
    input: { claims: syntheticClaimsOnePart, referenceSigns: ["10"] },
  },
  {
    id: "ep-t0-rule43-7-bare-sign-blocked",
    tier: "T0",
    synthetic: true,
    area: "rule43",
    description: "Bare reference sign fails Rule 43(7) linter.",
    expected: { pass: false, code: "EPO_RULE_43_7_UNPARENTHESIZED_REFERENCE_SIGN" },
    input: { claims: syntheticClaimsBareSign, referenceSigns: ["10"] },
  },
  {
    id: "ep-t0-rule43-compliant",
    tier: "T0",
    synthetic: true,
    area: "rule43",
    description: "Two-part claim with parenthesized reference signs passes both linters.",
    expected: { pass: true },
    input: { claims: syntheticClaimsTwoPart, referenceSigns: ["10"] },
  },
  {
    id: "ep-t0-art123-added-matter-blocked",
    tier: "T0",
    synthetic: true,
    area: "art123",
    description: "Added description sentence fails Art. 123(2) whole-application audit with zero waiver.",
    expected: { pass: false, code: "ADDED_MATTER" },
    input: {
      application: syntheticIr({ description: "The synthetic ramp has a hinge. The hinge locks when deployed. A newly added lightweight carbon fiber layer is also present." }),
      baseline: baselineFixture,
    },
  },
  {
    id: "ep-t0-art123-clean",
    tier: "T0",
    synthetic: true,
    area: "art123",
    description: "Unchanged whole application passes Art. 123(2) audit.",
    expected: { pass: true },
    input: { application: syntheticIr(), baseline: baselineFixture },
  },
  {
    id: "ep-t0-myepo-write-scope-blocked",
    tier: "T0",
    synthetic: true,
    area: "myepo",
    description: "Online Filing 2.0 write/submission scope is rejected for MyEPO.",
    expected: { pass: false, code: "myepo_scope_forbidden" },
    input: { scopes: ["openid", "myepo:read", "myepo:online-filing:write"] },
  },
  {
    id: "ep-t0-myepo-read-only",
    tier: "T0",
    synthetic: true,
    area: "myepo",
    description: "Read-only MyEPO scopes are accepted.",
    expected: { pass: true },
    input: { scopes: ["openid", "profile", "myepo:read"] },
  },
  {
    id: "ep-t0-translation-auto-blocked",
    tier: "T0",
    synthetic: true,
    area: "translation",
    description: "Machine-translated pass-through artifact is rejected.",
    expected: { pass: false, code: "EPO_AUTO_TRANSLATION_FORBIDDEN" },
    input: { sourceLanguage: "en", targetLanguage: "FR", artifacts: [{ language: "FR", humanTranslated: false, machineTranslated: true, contentBase64: "aGVsbG8=" }] },
  },
  {
    id: "ep-t0-translation-human-pass-through",
    tier: "T0",
    synthetic: true,
    area: "translation",
    description: "Human FR translation pass-through artifact accepted without transformation.",
    expected: { pass: true },
    input: { sourceLanguage: "en", targetLanguage: "FR", artifacts: [{ language: "FR", humanTranslated: true, contentBase64: "aGVsbG8=" }] },
  },
];

export type EpoT2EvalFixture = {
  id: string;
  tier: "T2";
  synthetic: true;
  requiresLiveGateway: true;
  area: "route" | "art133" | "rule43" | "art123" | "myepo";
  lifecycle: "calibrated";
  signOff: { role: "EP_practitioner"; signedOffAt: string; expiresAt: string };
  labels: { band: "pass" | "block"; expectedCode?: string };
  fixtureRef: string;
};

export const EPO_T2_EVAL_FIXTURES: readonly EpoT2EvalFixture[] = [
  {
    id: "ep-t2-rule43-legal-calibration",
    tier: "T2",
    synthetic: true,
    requiresLiveGateway: true,
    area: "rule43",
    lifecycle: "calibrated",
    signOff: { role: "EP_practitioner", signedOffAt: "2026-01-01T00:00:00Z", expiresAt: "2026-12-31T00:00:00Z" },
    labels: { band: "block", expectedCode: "EPO_RULE_43_1_TWO_PART_MISSING" },
    fixtureRef: "ep-t0-rule43-1-one-part-blocked",
  },
  {
    id: "ep-t2-art123-legal-calibration",
    tier: "T2",
    synthetic: true,
    requiresLiveGateway: true,
    area: "art123",
    lifecycle: "calibrated",
    signOff: { role: "EP_practitioner", signedOffAt: "2026-01-01T00:00:00Z", expiresAt: "2026-12-31T00:00:00Z" },
    labels: { band: "block", expectedCode: "ADDED_MATTER" },
    fixtureRef: "ep-t0-art123-added-matter-blocked",
  },
  {
    id: "ep-t2-art133-authority-calibration",
    tier: "T2",
    synthetic: true,
    requiresLiveGateway: true,
    area: "art133",
    lifecycle: "calibrated",
    signOff: { role: "EP_practitioner", signedOffAt: "2026-01-01T00:00:00Z", expiresAt: "2026-12-31T00:00:00Z" },
    labels: { band: "block", expectedCode: "EPO_ART_133_2_REPRESENTATIVE_REQUIRED" },
    fixtureRef: "ep-t0-art133-non-epc-no-rep",
  },
];

export type EpoEvalResult = { id: string; passed: boolean; expected: { pass: boolean; code?: string }; observed: { pass: boolean; code?: string } };

export function runEpoT0EvalSuite(): { tier: "T0"; total: number; passed: number; failed: number; results: EpoEvalResult[] } {
  const results: EpoEvalResult[] = [];
  for (const fixture of EPO_GOLDEN_FIXTURES.filter((entry) => entry.tier === "T0")) {
    let observed: { pass: boolean; code?: string };
    try {
      if (fixture.area === "route") {
        validateEpoRouteInputPure({ routeKind: fixture.input.routeKind, language: fixture.input.language, ir: fixture.input.ir as Record<string, unknown> });
        observed = { pass: true };
      } else if (fixture.area === "art133") {
        const gate = evaluateEpoRepresentativeGatePure({
          applicants: fixture.input.applicants as Array<{ name?: string; residenceState?: string }>,
          representative: fixture.input.representative as EpoRepresentativeInfo | null,
        });
        observed = gate.ok ? { pass: true } : { pass: false, code: gate.findings[0]?.code };
      } else if (fixture.area === "rule43") {
        const lint = runEpoClaimLinters(fixture.input.claims as CanonicalClaim[], fixture.input.referenceSigns as string[]);
        observed = lint.ok ? { pass: true } : { pass: false, code: lint.findings[0]?.code };
      } else if (fixture.area === "art123") {
        const audit = auditEpoAddedMatter(fixture.input.application, fixture.input.baseline);
        observed = audit.ok ? { pass: true } : { pass: false, code: audit.findings[0]?.code };
      } else if (fixture.area === "myepo") {
        try {
          validateMyepoScopes(fixture.input.scopes as string[]);
          observed = { pass: true };
        } catch (error) {
          observed = { pass: false, code: error instanceof ProfileError ? error.code : "error" };
        }
      } else {
        try {
          validateEpoTranslationArtifacts(
            fixture.input.artifacts,
            String(fixture.input.sourceLanguage ?? "en"),
            normalizeEpoLanguage(fixture.input.targetLanguage) ?? "EN",
          );
          observed = { pass: true };
        } catch (error) {
          observed = { pass: false, code: error instanceof ProfileError ? error.code : "error" };
        }
      }
    } catch (error) {
      observed = { pass: false, code: error instanceof ProfileError ? error.code : "error" };
    }
    const passed = observed.pass === fixture.expected.pass && (!fixture.expected.code || observed.code === fixture.expected.code);
    results.push({ id: fixture.id, passed, expected: fixture.expected, observed });
  }
  const passed = results.filter((result) => result.passed).length;
  return { tier: "T0", total: results.length, passed, failed: results.length - passed, results };
}

export function epoT0EvalHook() {
  return {
    contract: "pydantic-evals-profile-hook.v1",
    tier: "T0" as const,
    liveGateway: false,
    spendUsdCap: 0,
    fixtures: EPO_GOLDEN_FIXTURES.filter((fixture) => fixture.tier === "T0"),
    run: runEpoT0EvalSuite,
  };
}

export function epoT2EvalHook() {
  return {
    contract: "pydantic-evals-profile-hook.v1",
    tier: "T2" as const,
    liveGateway: true,
    requiresCalibratedPractitionerSignOff: true,
    maxSignOffMonths: 12,
    fixtures: EPO_T2_EVAL_FIXTURES,
  };
}

// ---------------------------------------------------------------------------
// EPO database operations
// ---------------------------------------------------------------------------

export type EpoOptions = ProfileOptions & { now?: () => Date };

export function makeEpoProfileOperations(pool: Pool, readIdentity: ReadIdentity, options: EpoOptions = {}) {
  const { base, internal } = createProfileBase(pool, readIdentity, options);

  function resolveBaseline(ir: CanonicalIr, input: Record<string, unknown>): unknown {
    if (input.baseline !== undefined && input.baseline !== null) return input.baseline;
    if (input.baselineIr !== undefined && input.baselineIr !== null) return input.baselineIr;
    return ir.asFiledBaseline ?? null;
  }

  function rejectWaiver(input: Record<string, unknown>): void {
    if (input.waiver !== undefined && input.waiver !== null || input.waivers !== undefined && input.waivers !== null) {
      throw new ProfileError(422, "EPO_ART123_2_ZERO_WAIVER", "Art. 123(2) EPC added-matter blocks are zero-waiver; waivers are not accepted.", { zeroWaiver: true });
    }
  }

  async function auditEpoArt123(matterId: string, input: unknown): Promise<Response> {
    try {
      const body = isRecord(input) ? input : {};
      return await internal.withActor(async (client, actor, at) => {
        const matter = await internal.getMatter(client, matterId);
        await internal.ensureMatterNotBlocked(client, actor, matter, at);
        const resolved = await internal.resolveIrInput(client, actor, matter, body, at, typeof body.routeKind === "string" ? body.routeKind : null);
        const baseline = resolveBaseline(resolved.ir, body);
        const audit = auditEpoAddedMatter(resolved.ir, baseline);
        return profileReply({
          matterId,
          irRevisionId: resolved.ir.irRevisionId,
          irSha256: resolved.irSha256,
          ...audit,
        }, 200);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.epo_audit_art123_failed");
    }
  }

  async function attestEpoArt123(matterId: string, input: unknown): Promise<Response> {
    try {
      const body = isRecord(input) ? input : {};
      rejectWaiver(body);
      if (!isNonEmptyString(body.statement, 2000)) throw new ProfileError(422, "statement_required", "Provide an explicit EP practitioner Art. 123(2) attestation statement.");
      const statement = body.statement.trim();
      const routeKind = body.routeKind === "euro_pct" ? "euro_pct" : body.routeKind === "euro_direct" ? "euro_direct" : null;
      if (!routeKind) throw new ProfileError(422, "epo_route_invalid", "Provide euro_direct or euro_pct routeKind.");
      const language = normalizeEpoLanguage(body.language);
      if (!language) throw new ProfileError(422, "epo_language_required", "Provide the EPO filing language EN, FR, or DE.");
      return await internal.withActor(async (client, actor, at) => {
        const matter = await internal.getMatter(client, matterId);
        if (actor.context.tenantKind !== "firm" || actor.context.orgRole === "tenant_owner") {
          throw new ProfileError(403, "EPO_EP_PRACTITIONER_REQUIRED", "A verified European Patent Attorney in Mode B is required for Art. 123(2) attestation.");
        }
        const verified = await client.query<{ verified: boolean }>(
          "SELECT patent.is_verified_international_practitioner($1, $2, 'EP', $3) AS verified",
          [actor.context.tenantId, actor.context.userId, at.toISOString()],
        );
        if (verified.rows[0]?.verified !== true) {
          throw new ProfileError(403, "EPO_EP_PRACTITIONER_REQUIRED", "An active European Patent Attorney register credential is required for Art. 123(2) attestation.");
        }
        const credential = await client.query<{ id: string | null }>(
          "SELECT patent.active_international_credential($1, 'EP', $2) AS id",
          [actor.context.userId, at.toISOString()],
        );
        const credentialId = credential.rows[0]?.id;
        if (!credentialId) {
          throw new ProfileError(403, "EPO_EP_PRACTITIONER_REQUIRED", "An active European Patent Attorney register credential is required for Art. 123(2) attestation.");
        }
        const profileVersion = typeof body.profileVersion === "string" ? body.profileVersion : PROFILE_VERSION;
        await internal.ensureTargetGate(client, actor, matter, PROFILE_KEYS.epo, profileVersion, routeKind, at);
        const resolved = await internal.resolveIrInput(client, actor, matter, body, at, routeKind);
        const baseline = resolveBaseline(resolved.ir, body);
        const audit = auditEpoAddedMatter(resolved.ir, baseline);
        if (!audit.ok) {
          throw new ProfileError(409, "EPO_ART123_2_ADDED_MATTER", "Art. 123(2) EPC whole-application added-matter audit blocks attestation; no waiver is possible.", { ...audit, zeroWaiver: true });
        }
        const claimsSha = claimSetHash(resolved.ir.claims);
        const attestationId = randomUUID();
        const attestationSha = hashCanonical({
          attestationId,
          matterId,
          profileKey: PROFILE_KEYS.epo,
          profileVersion,
          routeKind,
          language,
          epPractitionerUserId: actor.context.userId,
          credentialId,
          irSha256: resolved.irSha256,
          claimsSha256: claimsSha,
          auditSha256: audit.auditSha256,
          statement,
          attestedAt: at.toISOString(),
        });
        await client.query(
          `INSERT INTO patent.profile_ep_attestations
             (attestation_id, tenant_id, matter_id, profile_key, profile_version, route_kind, language,
              ep_practitioner_user_id, credential_id, ir_sha256, claims_sha256, audit_sha256,
              added_matter_findings_count, statement, attestation_sha256, attested_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 0, $13, $14, $15, $15)`,
          [attestationId, matter.tenantId, matter.matterId, PROFILE_KEYS.epo, profileVersion, routeKind, language,
           actor.context.userId, credentialId, resolved.irSha256, claimsSha, audit.auditSha256,
           statement, attestationSha, at.toISOString()],
        );
        const auditRecord = internal.auditForActor(client, actor, matter.tenantId, {
          matterId: matter.matterId,
          eventType: "epo_art123_2_attested",
          subjectId: attestationId,
          details: { irSha256: resolved.irSha256, auditSha256: audit.auditSha256, credentialId, zeroWaiver: true },
          createdAt: at,
        });
        if (auditRecord) await auditRecord;
        return profileReply({
          attestationId,
          matterId,
          profileKey: PROFILE_KEYS.epo,
          profileVersion,
          routeKind,
          language,
          epPractitionerUserId: actor.context.userId,
          credentialId,
          irSha256: resolved.irSha256,
          claimsSha256: claimsSha,
          auditSha256: audit.auditSha256,
          baselineSha256: audit.baselineSha256,
          findingsCount: 0,
          zeroWaiver: true,
          attestationSha256: attestationSha,
          attestedAt: at.toISOString(),
        }, 201);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.epo_attest_art123_failed");
    }
  }

  async function assembleEpoPackage(matterId: string, input: unknown): Promise<Response> {
    try {
      const body = isRecord(input) ? input : {};
      rejectWaiver(body);
      return await internal.withActor(async (client, actor, at) => {
        const matter = await internal.getMatter(client, matterId);
        await internal.ensureMatterNotBlocked(client, actor, matter, at);
        const profileVersion = typeof body.profileVersion === "string" ? body.profileVersion : PROFILE_VERSION;
        const profile = getAllowlistedProfile(PROFILE_KEYS.epo, profileVersion);
        if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "EPO profile is not allowlisted.");
        const routeKind = body.routeKind === "euro_pct" ? "euro_pct" : body.routeKind === "euro_direct" ? "euro_direct" : null;
        if (!routeKind) throw new ProfileError(422, "epo_route_invalid", "EPO route must be euro_direct or euro_pct.");
        const language = normalizeEpoLanguage(body.language);
        if (!language) throw new ProfileError(422, "epo_language_required", "EPO filing language must be EN, FR, or DE.");
        const target = await internal.ensureTargetGate(client, actor, matter, PROFILE_KEYS.epo, profileVersion, routeKind, at);
        const resolved = await internal.resolveIrInput(client, actor, matter, body, at, routeKind);
        const ir = resolved.ir;
        const route = validateEpoRouteInputPure({ routeKind, language, ir: ir as unknown as Record<string, unknown> });
        const sourceLanguage = normalizeEpoLanguage(ir.sourceLanguage);
        if (!sourceLanguage) {
          throw new ProfileError(422, "epo_source_language_unsupported", "EPO canonical IR source language must be EN, FR, or DE.");
        }
        const translationArtifacts = validateEpoTranslationArtifacts(body.translationArtifacts, sourceLanguage, route.language);
        if (isRecord(body.translation)) {
          throw new ProfileError(422, "EPO_AUTO_TRANSLATION_FORBIDDEN", "Automated translation payloads are not accepted; supply human pass-through artifacts only.");
        }
        const applicants = (Array.isArray(body.applicants)
          ? body.applicants
          : ir.applicants ?? []) as NonNullable<CanonicalIr["applicants"]>;
        const rawRepresentative = isRecord(body.representative)
          ? body.representative
          : (isRecord((ir as unknown as Record<string, unknown>).representative) ? (ir as unknown as Record<string, unknown>).representative as Record<string, unknown> : null);
        let representative: EpoRepresentativeInfo | null = null;
        if (rawRepresentative) {
          const userId = isNonEmptyString(rawRepresentative.userId, 200) ? rawRepresentative.userId.trim() : null;
          let credentialId: string | null = null;
          let credentialActive = false;
          if (userId) {
            const active = await client.query<{ id: string | null }>(
              "SELECT patent.active_international_credential($1, 'EP', $2) AS id",
              [userId, at.toISOString()],
            );
            credentialId = active.rows[0]?.id ?? null;
            credentialActive = credentialId !== null;
          }
          representative = {
            userId: userId ?? undefined,
            name: typeof rawRepresentative.name === "string" ? rawRepresentative.name : undefined,
            registrationNumber: typeof rawRepresentative.registrationNumber === "string" ? rawRepresentative.registrationNumber : undefined,
            isEuropeanPatentAttorney: credentialActive,
            credentialActive,
            credentialId,
          };
        }
        const representativeGate = evaluateEpoRepresentativeGatePure({ applicants, representative });
        if (!representativeGate.ok) {
          const first = representativeGate.findings[0];
          throw new ProfileError(409, first.code, first.message, { findings: representativeGate.findings });
        }
        let effectiveClaims: CanonicalClaim[] = ir.claims;
        let variantId: string | null = null;
        if (body.claimVariantId !== undefined && body.claimVariantId !== null) {
          if (typeof body.claimVariantId !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(body.claimVariantId)) {
            throw new ProfileError(422, "claim_variant_id_invalid", "Provide a valid claim variant id.");
          }
          const variantRes = await client.query(
            "SELECT * FROM patent.profile_claim_variants WHERE variant_id = $1 AND matter_id = $2",
            [body.claimVariantId, matter.matterId],
          );
          const variant = variantRes.rows[0];
          if (!variant) throw new ProfileError(404, "claim_variant_not_found", "Claim variant not found.");
          if (variant.profile_key !== PROFILE_KEYS.epo || variant.profile_version !== profileVersion) {
            throw new ProfileError(409, "claim_variant_profile_mismatch", "Claim variant does not belong to the EPO profile.");
          }
          if (variant.variant_kind !== "presentational") {
            throw new ProfileError(409, "claim_variant_scope_change_requires_revision", "Scope-changing claim variants require a new Claim Revision, human re-freeze, and re-verification.");
          }
          const approvals = await client.query(
            "SELECT 1 FROM patent.profile_claim_variant_approvals WHERE variant_id = $1 LIMIT 1",
            [variant.variant_id],
          );
          if (!approvals.rows[0]) {
            throw new ProfileError(409, "claim_variant_not_approved", "Presentational claim variants require profile practitioner approval before use.");
          }
          effectiveClaims = validateCanonicalClaims(variant.variant_claims);
          variantId = variant.variant_id as string;
        }
        const referenceSigns = [
          ...(isRecord(body) && Array.isArray(body.referenceSigns) ? body.referenceSigns.filter((sign): sign is string => typeof sign === "string") : []),
          ...(ir.referenceSigns ?? []),
          ...effectiveClaims.flatMap((claim) => claim.referenceSigns ?? []),
          ...(ir.drawings ?? []).flatMap((drawing) => drawing.referenceSigns ?? []),
        ];
        const linters = runEpoClaimLinters(effectiveClaims, referenceSigns);
        if (!linters.ok) {
          throw new ProfileError(409, "EPO_RULE_LINTER_FAILED", "EPO Rule 43(1)/(7) claim linters found blocking defects.", { findings: linters.findings });
        }
        const baseline = resolveBaseline(ir, body);
        const art123Audit = auditEpoAddedMatter(ir, baseline);
        if (!art123Audit.ok) {
          throw new ProfileError(409, "EPO_ART123_2_ADDED_MATTER", "Art. 123(2) EPC whole-application added matter blocks sealing; waivers are not supported.", { ...art123Audit, zeroWaiver: true });
        }
        const attestationResult = await client.query(
          `SELECT * FROM patent.profile_ep_attestations
            WHERE matter_id = $1 AND profile_key = $2 AND profile_version = $3
              AND route_kind = $4 AND language = $5 AND ir_sha256 = $6 AND audit_sha256 = $7
            ORDER BY attested_at DESC, created_at DESC LIMIT 1`,
          [matter.matterId, PROFILE_KEYS.epo, profileVersion, routeKind, language, resolved.irSha256, art123Audit.auditSha256],
        );
        const attestation = attestationResult.rows[0];
        if (!attestation) {
          throw new ProfileError(409, "EPO_ART123_2_ATTESTATION_REQUIRED", "A verified EP practitioner Art. 123(2) attestation bound to this application and audit is required before sealing.", {
            irSha256: resolved.irSha256,
            auditSha256: art123Audit.auditSha256,
          });
        }
        if (typeof body.attestationId === "string" && body.attestationId !== attestation.attestation_id) {
          throw new ProfileError(409, "EPO_ART123_2_ATTESTATION_INVALID", "Provided Art. 123(2) attestation is not bound to the current application audit.");
        }
        const activeCredential = await client.query<{ id: string | null }>(
          "SELECT patent.active_international_credential($1, 'EP', $2) AS id",
          [attestation.ep_practitioner_user_id, at.toISOString()],
        );
        if (!activeCredential.rows[0]?.id || activeCredential.rows[0].id !== attestation.credential_id) {
          throw new ProfileError(409, "EPO_ART123_2_ATTESTATION_INVALID", "The attesting European Patent Attorney credential has expired or changed; a fresh attestation is required.");
        }
        const drawingsInput = Array.isArray(body.drawings)
          ? body.drawings
          : (ir.drawingArtifacts ?? ir.drawings?.flatMap((drawing) => drawing.drawingArtifacts ?? []) ?? []);
        const drawings = validateDrawingPassThrough(drawingsInput);
        if ((ir.drawings?.length ?? 0) > 0 && drawings.length === 0) {
          throw new ProfileError(422, "drawing_ir_pass_through_required", "EPO package requires Drawing IR PDF/A-1b pass-through for every drawing.");
        }
        const schedule = await internal.loadFeeSchedule(client, profile);
        const residency = await internal.checkResidencyDisclosure(client, actor, at);
        const built = buildEpoPackage({
          ir,
          profileVersion,
          routeKind,
          language,
          verificationId: target.verification.verificationId,
          feeSchedule: schedule,
          claims: effectiveClaims,
          variantId,
          drawings: drawingsInput as DrawingPassThroughInput[],
          translationArtifacts: body.translationArtifacts as EpoTranslationArtifactInput[] | undefined,
          representative,
          applicants,
          pageCount: typeof body.pageCount === "number" ? body.pageCount : undefined,
          designatedStateCount: typeof body.designatedStateCount === "number" ? body.designatedStateCount : undefined,
          verifiedEntityEvidence: isRecord(body.entity) ? body.entity.verifiedEntityEvidence === true : ir.entity?.verifiedEntityEvidence === true,
          attestationId: attestation.attestation_id as string,
          epPractitionerUserId: attestation.ep_practitioner_user_id as string,
          epCredentialId: attestation.credential_id as string,
          audit: art123Audit,
          userId: actor.context.userId,
          residencyDisclosure: residency as unknown as Record<string, unknown>,
        });
        await client.query(
          `INSERT INTO patent.profile_route_selections
             (selection_id, tenant_id, matter_id, profile_key, profile_version, route_kind, ro, isa,
              language, target_jurisdiction, ir_sha256, selected_by_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, NULL, NULL, $7, 'EP', $8, $9, $10)`,
          [randomUUID(), matter.tenantId, matter.matterId, profile.profileKey, profileVersion,
           routeKind, language, resolved.irSha256, actor.context.userId, at.toISOString()],
        );
        const packageId = await internal.insertPackageInternal(client, actor, {
          matter,
          profileKey: built.profileKey,
          profileVersion: built.profileVersion,
          routeKind: built.routeKind,
          language: built.language,
          status: "sealed",
          verificationId: target.verification.verificationId,
          irSha256: built.irSha256,
          manifest: built.manifest,
          manifestSha256: built.manifestSha256,
          sealedAt: at,
          at,
        });
        return profileReply({
          packageId,
          matterId,
          status: "sealed",
          profileKey: built.profileKey,
          profileVersion: built.profileVersion,
          routeKind: built.routeKind,
          language: built.language,
          manifest: built.manifest,
          manifestSha256: built.manifestSha256,
          artifacts: built.artifactDescriptors,
          feeEstimate: built.feeEstimate,
          sealedAt: at.toISOString(),
        }, 201);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.epo_assemble_package_failed");
    }
  }

  return {
    ...base,
    auditEpoArt123,
    attestEpoArt123,
    assembleEpoPackage,
  };
}

export type EpoProfileBase = ProfileBase;
