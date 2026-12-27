import { randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { ReadIdentity } from "./access";
import {
  PROFILE_KEYS,
  PROFILE_VERSION,
  ProfileError,
  artifactDescriptor,
  canonicalIrHash,
  canonicalJson,
  canonicalSegments,
  createProfileBase,
  estimateOfficialFees,
  estimatePageCount,
  getAllowlistedProfile,
  hashCanonical,
  isNonEmptyString,
  isRecord,
  profileErrorResponse,
  profileKeyForJurisdiction,
  profileReply,
  renderSimpleDocx,
  sha256Hex,
  validateCanonicalClaims,
  validateCanonicalIr,
  validateDrawingPassThrough,
  type CanonicalClaim,
  type CanonicalIr,
  type CanonicalIrSegment,
  type DrawingPassThroughInput,
  type FeeEstimate,
  type FeeSchedule,
  type InternationalProfile,
  type NormalizedArtifact,
  type ProfileOptions,
} from "./international-profiles";

export const NATIONAL_PHASE_JURISDICTIONS = ["CN", "JP", "KR"] as const;
export type NationalPhaseJurisdiction = (typeof NATIONAL_PHASE_JURISDICTIONS)[number];

export const NATIONAL_PHASE_STATUTES: Readonly<Record<NationalPhaseJurisdiction, { authority: string; provision: string }>> = {
  CN: { authority: "CN Art. 18", provision: "CN Patent Law Art. 18 (mandatory local patent agency for foreign applicants)" },
  JP: { authority: "JP Art. 8", provision: "JP Patent Act Art. 8 (mandatory local patent attorney for foreign applicants)" },
  KR: { authority: "KR Art. 5", provision: "KR Patent Act Art. 5 (mandatory local patent attorney for foreign applicants)" },
};

export function isNationalPhaseJurisdiction(value: unknown): value is NationalPhaseJurisdiction {
  return typeof value === "string" && (NATIONAL_PHASE_JURISDICTIONS as readonly string[]).includes(value);
}

export function targetLanguageForJurisdiction(jurisdiction: NationalPhaseJurisdiction): "zh-CN" | "ja" | "ko" {
  if (jurisdiction === "CN") return "zh-CN";
  if (jurisdiction === "JP") return "ja";
  return "ko";
}

export function profileKeyForNationalJurisdiction(jurisdiction: NationalPhaseJurisdiction) {
  return profileKeyForJurisdiction(jurisdiction)!;
}

// ---------------------------------------------------------------------------
// Source-IR route gating: English canonical IR only, PCT national phase only
// ---------------------------------------------------------------------------

export function validateNationalPhaseSourceIr(
  input: unknown,
  options: { routeKind?: unknown; jurisdiction?: NationalPhaseJurisdiction } = {},
): CanonicalIr {
  const ir = validateCanonicalIr(input);
  if (options.routeKind !== undefined) {
    const route = typeof options.routeKind === "string" ? options.routeKind.toLowerCase() : "";
    if (["paris", "paris_direct", "direct", "paris-route"].includes(route)) {
      throw new ProfileError(409, "PARIS_ROUTE_DIRECT_FORBIDDEN", "Paris-route direct CN/JP/KR filings are not supported; use the PCT national phase.");
    }
    if (route !== "" && !["pct", "pct_national_phase", "national_phase"].includes(route)) {
      throw new ProfileError(409, "NATIONAL_PHASE_REQUIRES_PCT_ROUTE", "CN/JP/KR profiles accept only PCT national-phase routes.");
    }
  }
  const filingRoute = typeof ir.filingRoute === "string" ? ir.filingRoute.toLowerCase() : "";
  const filingBasis = typeof ir.filingBasis === "string" ? ir.filingBasis.toLowerCase() : "";
  const routeKind = typeof ir.routeKind === "string" ? ir.routeKind.toLowerCase() : "";
  if ([filingRoute, filingBasis, routeKind].some((value) => ["direct", "paris", "paris_direct", "paris-route"].includes(value))) {
    throw new ProfileError(409, "PARIS_ROUTE_DIRECT_FORBIDDEN", "Paris-route direct CN/JP/KR filings are rejected; only PCT national-phase entry is supported.");
  }
  const pctNumber = ir.internationalApplication?.pctApplicationNumber;
  const hasPctRoute = isNonEmptyString(pctNumber, 120)
    && (["pct", "pct_national_phase", "euro_pct"].includes(filingRoute)
      || ["pct", "pct_national_phase"].includes(routeKind)
      || filingRoute === "");
  if (!hasPctRoute) {
    throw new ProfileError(409, "NATIONAL_PHASE_REQUIRES_PCT_ROUTE", "CN/JP/KR profiles require a PCT international application number and PCT route.");
  }
  if (ir.sourceLanguage.trim().toLowerCase() !== "en") {
    throw new ProfileError(409, "NATIONAL_PHASE_ENGLISH_SOURCE_REQUIRED", "CN/JP/KR PCT national-phase profiles accept English canonical IR only.");
  }
  if (options.jurisdiction) {
    const profileKey = profileKeyForJurisdiction(options.jurisdiction);
    if (!profileKey) throw new ProfileError(422, "jurisdiction_invalid", "Jurisdiction must be CN, JP, or KR.");
  }
  return ir;
}

export function checkCnArt19SecrecyGate(
  ir: CanonicalIr,
  input?: { ffl?: { cnArt19?: string; evidenceSha256?: string } } | null,
): { status: "cleared" | "not_required"; evidenceSha256: string | null } {
  const status = input?.ffl?.cnArt19 ?? ir.ffl?.cnArt19;
  const evidence = input?.ffl?.evidenceSha256 ?? ir.ffl?.evidenceSha256;
  if (status !== "cleared" && status !== "not_required") {
    throw new ProfileError(409, "CN_ART19_SECRECY_EXAMINATION_REQUIRED", "CN Art. 19 secrecy examination must be cleared (or explicitly recorded as not required) before CN national-phase handoff.", {
      status: status ?? "missing",
      authority: "CN Patent Law Art. 19",
    });
  }
  if (status === "cleared") {
    if (typeof evidence !== "string" || !/^[0-9a-f]{64}$/.test(evidence)) {
      throw new ProfileError(409, "CN_ART19_SECRECY_EXAMINATION_REQUIRED", "CN Art. 19 clearance requires a hash-bound secrecy examination clearance record.", {
        authority: "CN Patent Law Art. 19",
      });
    }
    return { status, evidenceSha256: evidence };
  }
  return { status, evidenceSha256: null };
}

// ---------------------------------------------------------------------------
// Deterministic local-jurisdiction linters
// ---------------------------------------------------------------------------

export type LocalLintFinding = {
  code: string;
  severity: "block";
  message: string;
  claimId?: string;
  segmentId?: string;
  detail?: unknown;
};

export type LintClaim = {
  id: string;
  number: number;
  type: "independent" | "dependent";
  text: string;
  dependsOn?: string[];
  referenceSigns?: string[];
  multipleDependent?: boolean;
};

const CN_CHARACTERISING_PATTERNS: readonly RegExp[] = [
  /其特征在于/,
  /其特征是/,
  /其特征为/,
  /characteri[sz]ed in that/i,
  /wherein the improvement comprises/i,
];

export function lintCnTwoPartClaims(claims: readonly LintClaim[]): LocalLintFinding[] {
  const findings: LocalLintFinding[] = [];
  for (const claim of claims) {
    if (claim.type !== "independent") continue;
    let delimiter: RegExp | null = null;
    for (const pattern of CN_CHARACTERISING_PATTERNS) {
      if (pattern.test(claim.text)) {
        delimiter = pattern;
        break;
      }
    }
    if (!delimiter) {
      findings.push({
        code: "CN_TWO_PART_MISSING",
        claimId: claim.id,
        severity: "block",
        message: `Independent claim ${claim.number} must follow CN two-part claim formatting with a characterising portion.`,
      });
      continue;
    }
    const match = delimiter.exec(claim.text);
    if (!match) continue;
    const preamble = claim.text.slice(0, match.index).trim();
    const characterising = claim.text.slice(match.index + match[0].length).trim();
    if (preamble.length < 2) {
      findings.push({
        code: "CN_TWO_PART_PREAMBLE_MISSING",
        claimId: claim.id,
        severity: "block",
        message: `Independent claim ${claim.number} has no preamble before the CN characterising portion.`,
      });
    }
    if (characterising.length < 2) {
      findings.push({
        code: "CN_TWO_PART_CHARACTERISING_MISSING",
        claimId: claim.id,
        severity: "block",
        message: `Independent claim ${claim.number} has no characterising portion after the CN delimiter.`,
      });
    }
  }
  return findings;
}

function expandRange(start: number, end: number): number[] {
  if (!Number.isInteger(start) || !Number.isInteger(end) || start < 1 || end < 1) return [];
  const low = Math.min(start, end);
  const high = Math.max(start, end);
  if (high - low > 50) return [start, end].filter((value) => value >= 1);
  const values: number[] = [];
  for (let value = low; value <= high; value += 1) values.push(value);
  return values;
}

export function parseClaimDependencyNumbers(text: string): number[] {
  const numbers = new Set<number>();
  const rangePatterns: readonly RegExp[] = [
    /(?:any\s+one\s+of\s+)?claims?\s+(\d+)\s*(?:to|through|[-–—]|or)\s*(?:claims?\s+)?(\d+)/gi,
    /权利要求\s*(\d+)\s*(?:至|到|[-–—~～]|或者|或)\s*(?:权利要求\s*)?(\d+)/g,
    /請求項\s*(\d+)\s*(?:乃至|から|[-–—~～]|又は|または|或いは)\s*(?:請求項\s*)?(\d+)/g,
    /청구항\s*(\d+)\s*(?:내지|부터|[-–—~～]|또는)\s*(?:청구항\s*)?(\d+)/g,
  ];
  for (const pattern of rangePatterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      for (const value of expandRange(Number(match[1]), Number(match[2]))) numbers.add(value);
    }
  }
  const listPatterns: readonly RegExp[] = [
    /claims?\s+(\d+(?:\s*(?:,|and|or)\s*\d+)+)/gi,
    /权利要求\s*(\d+(?:\s*(?:、|,|或|或者|和)\s*\d+)+)/g,
    /請求項\s*(\d+(?:\s*(?:、|,|又は|または|及び)\s*\d+)+)/g,
    /청구항\s*(\d+(?:\s*(?:,|또는|및)\s*\d+)+)/g,
  ];
  for (const pattern of listPatterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      for (const token of match[1].match(/\d+/g) ?? []) numbers.add(Number(token));
    }
  }
  const singlePatterns: readonly RegExp[] = [
    /\bclaim\s+(\d+)\b/gi,
    /权利要求\s*(\d+)/g,
    /請求項\s*(\d+)/g,
    /청구항\s*(\d+)/g,
  ];
  for (const pattern of singlePatterns) {
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) numbers.add(Number(match[1]));
  }
  return [...numbers].filter((value) => Number.isInteger(value) && value > 0).sort((a, b) => a - b);
}

export function resolveClaimDependencies(claims: readonly LintClaim[]): Map<string, Set<string>> {
  const byId = new Map<string, LintClaim>();
  const byNumber = new Map<number, LintClaim>();
  for (const claim of claims) {
    byId.set(claim.id, claim);
    byNumber.set(claim.number, claim);
  }
  const result = new Map<string, Set<string>>();
  for (const claim of claims) {
    const deps = new Set<string>();
    for (const dep of claim.dependsOn ?? []) {
      if (byId.has(dep)) deps.add(dep);
      else if (/^\d+$/.test(dep) && byNumber.has(Number(dep))) deps.add(byNumber.get(Number(dep))!.id);
      else if (byNumber.has(Number(dep))) deps.add(byNumber.get(Number(dep))!.id);
      else deps.add(dep);
    }
    for (const number of parseClaimDependencyNumbers(claim.text)) {
      if (byNumber.has(number) && number !== claim.number) deps.add(byNumber.get(number)!.id);
    }
    result.set(claim.id, deps);
  }
  return result;
}

export function lintJpKrMultiDependent(claims: readonly LintClaim[], jurisdiction: "JP" | "KR"): LocalLintFinding[] {
  const findings: LocalLintFinding[] = [];
  const deps = resolveClaimDependencies(claims);
  const byId = new Map(claims.map((claim) => [claim.id, claim]));
  const multiple = new Map<string, boolean>();
  for (const claim of claims) {
    const dependencySet = deps.get(claim.id) ?? new Set<string>();
    multiple.set(claim.id, claim.multipleDependent === true || dependencySet.size > 1);
  }
  for (const claim of claims) {
    const isMultiple = multiple.get(claim.id) === true;
    if (!isMultiple) continue;
    const dependencySet = deps.get(claim.id) ?? new Set<string>();
    for (const dependencyId of dependencySet) {
      if (multiple.get(dependencyId) === true) {
        findings.push({
          code: `${jurisdiction}_MULTI_MULTI_DEPENDENT`,
          claimId: claim.id,
          severity: "block",
          message: `${jurisdiction} prohibits a multiple dependent claim from depending on another multiple dependent claim (claim ${claim.number} depends on claim ${byId.get(dependencyId)?.number ?? dependencyId}).`,
          detail: { claimId: claim.id, dependencyClaimId: dependencyId, jurisdiction },
        });
      }
    }
  }
  return findings;
}

export type TranslationKitSegment = {
  segmentId: string;
  kind: CanonicalIrSegment["kind"];
  claimId?: string;
  figureId?: string;
  sourceText: string;
  wordCount: number;
  characterCount: number;
};

export type TranslationClaimStructure = {
  claimId: string;
  number: number;
  type: "independent" | "dependent";
  dependsOn: string[];
  referenceSigns: string[];
};

export type TranslationKit = {
  kitVersion: "translation-kit.v1";
  handoffId: string;
  matterId: string;
  jurisdiction: NationalPhaseJurisdiction;
  profileKey: string;
  profileVersion: string;
  localAgentAuthority: string;
  localAgentGrantId: string;
  localAgentUserId?: string;
  sourceLanguage: "en";
  targetLanguage: "zh-CN" | "ja" | "ko";
  sourceIrRevisionId: string;
  sourceIrSha256: string;
  segments: TranslationKitSegment[];
  claimStructure: TranslationClaimStructure[];
  instructions: {
    remap: string;
    attestationRequired: true;
    hashBoundFields: readonly string[];
    noAutomatedTranslation: true;
    referenceDraftOutsideFilingBundle: true;
    autonomousFiling: false;
  };
  translationAttestationRequired: true;
  referenceDraftExcludedFromFilingBundle: true;
  autonomousFiling: false;
  filingChannel: "local_agent_human_submission";
};

function wordCount(text: string): number {
  const trimmed = text.trim();
  if (!trimmed) return 0;
  if (/\s/.test(trimmed)) return trimmed.split(/\s+/).length;
  return [...trimmed].length;
}

export function buildTranslationKit(params: {
  handoffId: string;
  matterId: string;
  jurisdiction: NationalPhaseJurisdiction;
  profile: InternationalProfile;
  localAgentGrantId: string;
  localAgentUserId?: string;
  ir: CanonicalIr;
  irSha256: string;
}): { kit: TranslationKit; kitSha256: string } {
  const segments = canonicalSegments(params.ir);
  const targetLanguage = targetLanguageForJurisdiction(params.jurisdiction);
  const claimStructure: TranslationClaimStructure[] = [...params.ir.claims].sort((a, b) => a.number - b.number).map((claim) => ({
    claimId: claim.id,
    number: claim.number,
    type: claim.type,
    dependsOn: [...(claim.dependsOn ?? [])],
    referenceSigns: [...(claim.referenceSigns ?? [])],
  }));
  const kit: TranslationKit = {
    kitVersion: "translation-kit.v1",
    handoffId: params.handoffId,
    matterId: params.matterId,
    jurisdiction: params.jurisdiction,
    profileKey: params.profile.profileKey,
    profileVersion: params.profile.version,
    localAgentAuthority: NATIONAL_PHASE_STATUTES[params.jurisdiction].authority,
    localAgentGrantId: params.localAgentGrantId,
    ...(params.localAgentUserId ? { localAgentUserId: params.localAgentUserId } : {}),
    sourceLanguage: "en",
    targetLanguage,
    sourceIrRevisionId: params.ir.irRevisionId,
    sourceIrSha256: params.irSha256,
    segments: segments.map((segment) => ({
      segmentId: segment.id,
      kind: segment.kind,
      ...(segment.claimId ? { claimId: segment.claimId } : {}),
      ...(segment.figureId ? { figureId: segment.figureId } : {}),
      sourceText: segment.text,
      wordCount: wordCount(segment.text),
      characterCount: segment.text.length,
    })),
    claimStructure,
    instructions: {
      remap: "Return a JSON object mapping every canonical segmentId to human-translated target-language text. Do not add, remove, or reorder segment ids or claims.",
      attestationRequired: true,
      hashBoundFields: ["handoffId", "sourceIrSha256", "translationSha256", "targetLanguage"],
      noAutomatedTranslation: true,
      referenceDraftOutsideFilingBundle: true,
      autonomousFiling: false,
    },
    translationAttestationRequired: true,
    referenceDraftExcludedFromFilingBundle: true,
    autonomousFiling: false,
    filingChannel: "local_agent_human_submission",
  };
  return { kit, kitSha256: hashCanonical(kit) };
}

export function buildWatermarkedReferenceDraft(params: {
  handoffId: string;
  jurisdiction: NationalPhaseJurisdiction;
  targetLanguage: string;
  ir: CanonicalIr;
}): {
  fileName: string;
  mediaType: string;
  contentBase64: string;
  sha256: string;
  byteSize: number;
  watermark: string;
  insideFilingBundle: false;
  excludedFromFilingBundle: true;
  language: "en";
} {
  const watermark = "REFERENCE DRAFT — NOT FOR FILING — OUTSIDE FILING BUNDLE";
  const content = renderSimpleDocx({
    title: `Reference draft (English source, ${params.jurisdiction} ${params.targetLanguage})`,
    watermark,
    paragraphs: [
      "This is a watermarked English reference draft generated from the English canonical IR for the local agent's reference only.",
      "No automated translation has been performed. Upload human target-language text mapped to the canonical segment IDs with a hash-bound Translation Attestation.",
      `Canonical segments: ${canonicalSegments(params.ir).length}; claims: ${params.ir.claims.length}.`,
      `Handoff: ${params.handoffId}.`,
      `Title: ${params.ir.title}`,
      ...params.ir.claims.map((claim) => `${claim.number}. ${claim.text}`),
    ],
  });
  return {
    fileName: `reference-draft-EN-${params.jurisdiction}.docx`,
    mediaType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    contentBase64: content.toString("base64"),
    sha256: sha256Hex(content),
    byteSize: content.length,
    watermark,
    insideFilingBundle: false,
    excludedFromFilingBundle: true,
    language: "en",
  };
}

export function computeTranslationHash(segmentMap: Record<string, string>): string {
  const sorted: Record<string, string> = {};
  for (const key of Object.keys(segmentMap).sort()) sorted[key] = segmentMap[key];
  return hashCanonical(sorted);
}

export function checkSegmentCoverage(
  kitSegments: readonly TranslationKitSegment[],
  segmentMap: Record<string, string>,
): LocalLintFinding[] {
  const findings: LocalLintFinding[] = [];
  const expected = new Set(kitSegments.map((segment) => segment.segmentId));
  for (const segment of kitSegments) {
    if (!Object.prototype.hasOwnProperty.call(segmentMap, segment.segmentId)) {
      findings.push({
        code: "TRANSLATION_SEGMENT_MISSING",
        segmentId: segment.segmentId,
        severity: "block",
        message: `Target-language text is missing for canonical segment ${segment.segmentId}.`,
      });
      continue;
    }
    const value = segmentMap[segment.segmentId];
    if (typeof value !== "string" || value.trim().length === 0) {
      findings.push({
        code: "TRANSLATION_SEGMENT_EMPTY",
        segmentId: segment.segmentId,
        severity: "block",
        message: `Target-language text for canonical segment ${segment.segmentId} is empty.`,
      });
    }
  }
  for (const key of Object.keys(segmentMap)) {
    if (!expected.has(key)) {
      findings.push({
        code: "TRANSLATION_SEGMENT_UNKNOWN",
        segmentId: key,
        severity: "block",
        message: `Uploaded segment ${key} does not map to a canonical segment id in the Translation Kit.`,
      });
    }
  }
  return findings;
}

export function translatedClaimsFromKit(
  ir: CanonicalIr,
  kit: TranslationKit,
  segmentMap: Record<string, string>,
): CanonicalClaim[] {
  return [...ir.claims].sort((a, b) => a.number - b.number).map((claim) => {
    const segment = kit.segments.find((entry) => entry.kind === "claim" && entry.claimId === claim.id)
      ?? kit.segments.find((entry) => entry.segmentId === `SEG.CLAIM.C${claim.number}`);
    const text = segment ? (segmentMap[segment.segmentId] ?? "") : "";
    return {
      ...claim,
      text,
    };
  });
}

export type StructuralParityResult = { ok: boolean; findings: LocalLintFinding[] };

export function checkStructuralParity(
  ir: CanonicalIr,
  kit: TranslationKit,
  segmentMap: Record<string, string>,
): StructuralParityResult {
  const findings: LocalLintFinding[] = [];
  const expectedSegments = canonicalSegments(ir);
  if (expectedSegments.length !== kit.segments.length) {
    findings.push({
      code: "STRUCTURAL_PARITY_SEGMENT_MISMATCH",
      severity: "block",
      message: "Translation Kit segment count does not match the canonical IR.",
    });
  }
  const max = Math.max(expectedSegments.length, kit.segments.length);
  for (let index = 0; index < max; index += 1) {
    const expected = expectedSegments[index];
    const actual = kit.segments[index];
    if (!expected || !actual) return { ok: false, findings };
    if (expected.id !== actual.segmentId || expected.kind !== actual.kind
      || (expected.claimId ?? null) !== (actual.claimId ?? null)
      || (expected.figureId ?? null) !== (actual.figureId ?? null)) {
      findings.push({
        code: "STRUCTURAL_PARITY_SEGMENT_MISMATCH",
        segmentId: actual.segmentId,
        severity: "block",
        message: "Translation Kit segment mapping does not preserve canonical segment order/ids/kinds.",
        detail: { expected: expected.id, actual: actual.segmentId },
      });
    }
  }
  const canonicalClaims = [...ir.claims].sort((a, b) => a.number - b.number);
  if (kit.claimStructure.length !== canonicalClaims.length) {
    findings.push({
      code: "STRUCTURAL_PARITY_CLAIM_STRUCTURE_CHANGED",
      severity: "block",
      message: "Translation Kit claim structure does not match the canonical claims.",
    });
  }
  for (let index = 0; index < canonicalClaims.length; index += 1) {
    const claim = canonicalClaims[index];
    const structure = kit.claimStructure[index];
    if (!structure) {
      findings.push({
        code: "STRUCTURAL_PARITY_CLAIM_STRUCTURE_CHANGED",
        claimId: claim.id,
        severity: "block",
        message: `Translation Kit claim structure is missing claim ${claim.number}.`,
      });
      continue;
    }
    const depsBefore = [...(claim.dependsOn ?? [])].sort();
    const depsAfter = [...(structure.dependsOn ?? [])].sort();
    if (structure.claimId !== claim.id || structure.number !== claim.number || structure.type !== claim.type
      || canonicalJson(depsBefore) !== canonicalJson(depsAfter)) {
      findings.push({
        code: "STRUCTURAL_PARITY_CLAIM_STRUCTURE_CHANGED",
        claimId: claim.id,
        severity: "block",
        message: `Claim ${claim.number} structure changed between canonical IR and Translation Kit.`,
      });
    }
    const segment = kit.segments.find((entry) => entry.kind === "claim" && entry.claimId === claim.id)
      ?? kit.segments.find((entry) => entry.segmentId === `SEG.CLAIM.C${claim.number}`);
    if (!segment) {
      findings.push({
        code: "STRUCTURAL_PARITY_CLAIM_SEGMENT_MISSING",
        claimId: claim.id,
        severity: "block",
        message: `Claim ${claim.number} has no mapped claim segment in the Translation Kit.`,
      });
      continue;
    }
    const targetText = segmentMap[segment.segmentId] ?? "";
    const sourceDeps = parseClaimDependencyNumbers(claim.text);
    const targetDeps = parseClaimDependencyNumbers(targetText);
    if (sourceDeps.length > 0 && canonicalJson(sourceDeps) !== canonicalJson(targetDeps)) {
      findings.push({
        code: "STRUCTURAL_PARITY_DEPENDENCY_CHANGED",
        claimId: claim.id,
        segmentId: segment.segmentId,
        severity: "block",
        message: `Translated claim ${claim.number} changed its claim dependency references.`,
        detail: { sourceDeps, targetDeps },
      });
    }
    const signs = new Set<string>([
      ...(claim.referenceSigns ?? []),
      ...(structure.referenceSigns ?? []),
    ]);
    for (const sign of signs) {
      if (!sign) continue;
      const pattern = new RegExp(`(?<![0-9a-zA-Z])${sign.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![0-9a-zA-Z])`, "i");
      if (!pattern.test(targetText)) {
        findings.push({
          code: "STRUCTURAL_PARITY_REFERENCE_SIGN_MISSING",
          claimId: claim.id,
          segmentId: segment.segmentId,
          severity: "block",
          message: `Translated claim ${claim.number} is missing reference sign ${sign}.`,
          detail: { sign },
        });
      }
    }
  }
  return { ok: findings.length === 0, findings };
}

export type TranslationAttestationPayload = {
  attestationId?: string;
  uploadId?: string;
  attestedByUserId: string;
  statement: string;
  targetLanguage: string;
  translationSha256: string;
  sourceIrSha256: string;
  handoffId: string;
  attestedAt: string;
  attestationSha256: string;
};

export function computeTranslationAttestationHash(input: {
  attestationId: string;
  uploadId: string;
  handoffId: string;
  targetLanguage: string;
  translationSha256: string;
  sourceIrSha256: string;
  attestedByUserId: string;
  statement: string;
  attestedAt: string;
}): string {
  return hashCanonical(input);
}

// ---------------------------------------------------------------------------
// National-phase local-agent bundle builder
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

function docxArtifact(name: string, role: string, input: { title?: string; paragraphs: readonly string[]; watermark?: string; blankSignatureBlock?: boolean }): NormalizedArtifact {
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

export type NationalBundleBuildInput = {
  ir: CanonicalIr;
  profile: InternationalProfile;
  jurisdiction: NationalPhaseJurisdiction;
  handoffId: string;
  localAgentGrantId: string;
  localAgentUserId: string;
  verificationId: string;
  feeSchedule: FeeSchedule;
  kit: TranslationKit;
  segmentMap: Record<string, string>;
  translationSha256: string;
  attestation: TranslationAttestationPayload;
  drawings?: readonly DrawingPassThroughInput[];
  pageCount?: number;
  verifiedEntityEvidence?: boolean;
  userId?: string;
  referenceDraftSha256?: string | null;
};

export type NationalBundleBuild = {
  profileKey: string;
  profileVersion: string;
  routeKind: "pct_national_phase";
  jurisdiction: NationalPhaseJurisdiction;
  targetLanguage: "zh-CN" | "ja" | "ko";
  irRevisionId: string;
  irSha256: string;
  translationSha256: string;
  artifacts: NormalizedArtifact[];
  artifactDescriptors: ReturnType<typeof artifactDescriptor>[];
  manifest: Record<string, unknown>;
  manifestSha256: string;
  feeEstimate: FeeEstimate;
};

export function buildNationalFilingBundle(input: NationalBundleBuildInput): NationalBundleBuild {
  const ir = validateCanonicalIr(input.ir);
  if (ir.sourceLanguage.trim().toLowerCase() !== "en") {
    throw new ProfileError(409, "NATIONAL_PHASE_ENGLISH_SOURCE_REQUIRED", "CN/JP/KR national-phase bundle requires English canonical IR.");
  }
  const coverage = checkSegmentCoverage(input.kit.segments, input.segmentMap);
  if (coverage.length > 0) {
    throw new ProfileError(422, "translation_segment_coverage_failed", "Target-language upload does not cover every canonical segment.", { findings: coverage });
  }
  const parity = checkStructuralParity(ir, input.kit, input.segmentMap);
  if (!parity.ok) {
    throw new ProfileError(409, "STRUCTURAL_PARITY_FAILED", "Structural parity check failed between canonical IR and target-language text.", { findings: parity.findings });
  }
  const translatedClaims = translatedClaimsFromKit(ir, input.kit, input.segmentMap);
  const lintFindings = input.jurisdiction === "CN"
    ? lintCnTwoPartClaims(translatedClaims)
    : lintJpKrMultiDependent(translatedClaims, input.jurisdiction);
  if (lintFindings.length > 0) {
    throw new ProfileError(409, "LOCAL_LINTER_FAILED", `${input.jurisdiction} local claim linter found blocking defects.`, { findings: lintFindings });
  }
  if (computeTranslationHash(input.segmentMap) !== input.translationSha256) {
    throw new ProfileError(409, "TRANSLATION_ATTESTATION_INVALID", "Translation hash does not match the attested segment map.");
  }
  if (input.attestation.translationSha256 !== input.translationSha256
    || input.attestation.sourceIrSha256 !== canonicalIrHash(ir)
    || input.attestation.handoffId !== input.handoffId
    || input.attestation.targetLanguage !== input.kit.targetLanguage) {
    throw new ProfileError(409, "TRANSLATION_ATTESTATION_INVALID", "Translation Attestation is not hash-bound to this handoff, source IR, and target-language segment map.");
  }
  const drawings = validateDrawingPassThrough(input.drawings ?? []);
  if ((ir.drawings?.length ?? 0) > 0 && drawings.length === 0) {
    throw new ProfileError(422, "drawing_ir_pass_through_required", "Local-agent bundle requires Drawing IR PDF/A-1b pass-through for every drawing.");
  }
  const irSha = canonicalIrHash(ir);
  const feeEstimate = estimateOfficialFees(input.feeSchedule, {
    pageCount: input.pageCount ?? estimatePageCount(ir),
    claimCount: translatedClaims.length,
    independentClaimCount: translatedClaims.filter((claim) => claim.type === "independent").length,
    verifiedEntityEvidence: input.verifiedEntityEvidence === true,
    jurisdiction: input.jurisdiction,
  });
  const mapSegment = (segmentId: string): string => input.segmentMap[segmentId] ?? "";
  const claimParagraphs = translatedClaims.map((claim) => `${claim.number}. ${claim.text}`);
  const descriptionSegments = input.kit.segments.filter((segment) => segment.kind === "description");
  const abstractSegment = input.kit.segments.find((segment) => segment.kind === "abstract");
  const titleSegment = input.kit.segments.find((segment) => segment.kind === "title");
  const artifacts: NormalizedArtifact[] = [
    docxArtifact(`local-agent-claims-${input.jurisdiction}.docx`, "translated-claims-docx", {
      title: `${input.jurisdiction} national-phase claims (${input.kit.targetLanguage})`,
      paragraphs: claimParagraphs,
      blankSignatureBlock: true,
    }),
    docxArtifact(`local-agent-description-${input.jurisdiction}.docx`, "translated-description-docx", {
      title: titleSegment ? mapSegment(titleSegment.segmentId) : ir.title,
      paragraphs: [
        ...descriptionSegments.map((segment) => mapSegment(segment.segmentId)),
        ...(abstractSegment ? [mapSegment(abstractSegment.segmentId)] : []),
      ],
    }),
    ...drawings,
    jsonArtifact("translation-segments.json", "translation-segment-map", {
      handoffId: input.handoffId,
      targetLanguage: input.kit.targetLanguage,
      sourceIrSha256: irSha,
      translationSha256: input.translationSha256,
      segments: input.segmentMap,
    }),
    jsonArtifact("translation-attestation.json", "translation-attestation", input.attestation),
    jsonArtifact(`${input.jurisdiction.toLowerCase()}-fee-estimate.json`, "fee-estimate", feeEstimate),
  ];
  const descriptors = artifacts.map(artifactDescriptor);
  const linterSummary = input.jurisdiction === "CN"
    ? { cnTwoPart: "passed", findings: 0 }
    : { multiDependentOnMultiDependent: "passed", findings: 0, prohibition: `${input.jurisdiction} multiple-dependent-on-multiple-dependent prohibition` };
  const manifest: Record<string, unknown> = {
    manifestVersion: "profile-package-manifest.v1",
    profileKey: input.profile.profileKey,
    profileVersion: input.profile.version,
    jurisdiction: input.jurisdiction,
    kind: "national_phase",
    routeKind: "pct_national_phase",
    sourceLanguage: "en",
    targetLanguage: input.kit.targetLanguage,
    localAgentAuthority: NATIONAL_PHASE_STATUTES[input.jurisdiction].authority,
    localAgentProvision: NATIONAL_PHASE_STATUTES[input.jurisdiction].provision,
    localAgentGrantId: input.localAgentGrantId,
    localAgentUserId: input.localAgentUserId,
    irRevisionId: ir.irRevisionId,
    irSha256: irSha,
    verificationId: input.verificationId,
    handoffId: input.handoffId,
    translationSha256: input.translationSha256,
    translationAttestation: {
      attestationId: input.attestation.attestationId ?? null,
      uploadId: input.attestation.uploadId ?? null,
      attestedByUserId: input.attestation.attestedByUserId,
      attestationSha256: input.attestation.attestationSha256,
      attestedAt: input.attestation.attestedAt,
      hashBound: true,
    },
    segmentCoverage: { ok: true, segments: input.kit.segments.length },
    structuralParity: { ok: true },
    localLinters: linterSummary,
    referenceDraft: {
      excludedFromFilingBundle: true,
      insideFilingBundle: false,
      sha256: input.referenceDraftSha256 ?? null,
    },
    feeEstimate,
    feeScheduleId: feeEstimate.scheduleId,
    feeScheduleVersion: feeEstimate.scheduleVersion,
    rulePackVersion: `${input.jurisdiction.toLowerCase()}-national-phase-2026.1`,
    rendererVersion: "profile-docx-v1",
    zeroAutonomousFiling: true,
    autonomousFiling: false,
    filingChannel: "local_agent_human_submission",
    cnipaJpoKipoAutomation: false,
    signatures: "blank",
    artifacts: descriptors,
    createdForUserId: input.userId ?? null,
  };
  const manifestSha256 = hashCanonical(manifest);
  return {
    profileKey: input.profile.profileKey,
    profileVersion: input.profile.version,
    routeKind: "pct_national_phase",
    jurisdiction: input.jurisdiction,
    targetLanguage: input.kit.targetLanguage,
    irRevisionId: ir.irRevisionId,
    irSha256: irSha,
    translationSha256: input.translationSha256,
    artifacts,
    artifactDescriptors: descriptors,
    manifest,
    manifestSha256,
    feeEstimate,
  };
}

// ---------------------------------------------------------------------------
// National-phase database operations
// ---------------------------------------------------------------------------

function normalizeSegmentPayload(input: unknown): Record<string, string> {
  if (Array.isArray(input)) {
    const result: Record<string, string> = {};
    for (const entry of input) {
      if (!isRecord(entry) || !isNonEmptyString(entry.segmentId, 200) || typeof entry.text !== "string") {
        throw new ProfileError(422, "translation_segments_invalid", "Each translated segment requires segmentId and text.");
      }
      if (Object.prototype.hasOwnProperty.call(result, entry.segmentId)) {
        throw new ProfileError(422, "translation_segments_invalid", `Duplicate translated segment ${entry.segmentId}.`);
      }
      result[entry.segmentId] = entry.text;
    }
    return result;
  }
  if (!isRecord(input)) {
    throw new ProfileError(422, "translation_segments_invalid", "Provide target-language text mapped to canonical segment ids.");
  }
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(input)) {
    if (typeof value !== "string") {
      throw new ProfileError(422, "translation_segments_invalid", `Translated segment ${key} must be text.`);
    }
    result[key] = value;
  }
  return result;
}

export function makeNationalPhaseOperations(pool: Pool, readIdentity: ReadIdentity, options: ProfileOptions = {}) {
  const { base, internal } = createProfileBase(pool, readIdentity, options);

  async function loadGrant(client: Parameters<Parameters<typeof internal.withActor>[0]>[0], grantId: string) {
    const result = await client.query(
      "SELECT * FROM patent.profile_local_agent_grants WHERE grant_id = $1",
      [grantId],
    );
    return result.rows[0] ?? null;
  }

  async function loadHandoff(client: Parameters<Parameters<typeof internal.withActor>[0]>[0], matterId: string, handoffId: string) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(handoffId)) {
      throw new ProfileError(404, "handoff_not_found", "Handoff not found.");
    }
    const result = await client.query(
      "SELECT * FROM patent.profile_translation_handoffs WHERE handoff_id = $1 AND matter_id = $2",
      [handoffId, matterId],
    );
    if (!result.rows[0]) throw new ProfileError(404, "handoff_not_found", "Handoff not found.");
    return result.rows[0];
  }

  async function loadActiveGrant(client: Parameters<Parameters<typeof internal.withActor>[0]>[0], matterId: string, jurisdiction: NationalPhaseJurisdiction) {
    const result = await client.query(
      `SELECT * FROM patent.profile_local_agent_grants
        WHERE matter_id = $1 AND jurisdiction = $2 AND revoked_at IS NULL
        ORDER BY granted_at DESC LIMIT 1`,
      [matterId, jurisdiction],
    );
    return result.rows[0] ?? null;
  }

  async function ensureStoredSourceIrAndCnGate(
    client: Parameters<Parameters<typeof internal.withActor>[0]>[0],
    matter: { tenantId: string; matterId: string },
    irSha256: string,
    jurisdiction: NationalPhaseJurisdiction,
    fflOverride?: unknown,
  ): Promise<CanonicalIr> {
    const stored = await client.query(
      "SELECT canonical_ir FROM patent.profile_ir_snapshots WHERE tenant_id = $1 AND matter_id = $2 AND ir_sha256 = $3 LIMIT 1",
      [matter.tenantId, matter.matterId, irSha256],
    );
    if (!stored.rows[0]) throw new ProfileError(404, "canonical_ir_not_found", "Stored source canonical IR was not found for this handoff.");
    const ir = validateNationalPhaseSourceIr(stored.rows[0].canonical_ir, { jurisdiction });
    if (jurisdiction === "CN") {
      const override = isRecord(fflOverride) ? { ffl: fflOverride as { cnArt19?: string; evidenceSha256?: string } } : null;
      checkCnArt19SecrecyGate(ir, override);
    }
    return ir;
  }

  async function attachLocalAgent(matterId: string, input: unknown): Promise<Response> {
    try {
      const body = isRecord(input) ? input : {};
      if (!isNationalPhaseJurisdiction(body.jurisdiction)) throw new ProfileError(422, "jurisdiction_invalid", "Jurisdiction must be CN, JP, or KR.");
      const jurisdiction = body.jurisdiction;
      if (!isNonEmptyString(body.localAgentUserId, 200)) throw new ProfileError(422, "guest_user_required", "Provide the local agent user id.");
      const localAgentUserId = body.localAgentUserId.trim();
      return await internal.withActor(async (client, actor, at) => {
        const matter = await internal.getMatter(client, matterId);
        await internal.ensureMatterNotBlocked(client, actor, matter, at);
        const profileKey = profileKeyForNationalJurisdiction(jurisdiction);
        const profile = getAllowlistedProfile(profileKey, typeof body.profileVersion === "string" ? body.profileVersion : PROFILE_VERSION);
        if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "National-phase profile is not allowlisted.");
        await internal.ensureTargetGate(client, actor, matter, profile.profileKey, profile.version, "pct_national_phase", at);
        const result = await client.query<{
          grant_id: string;
          external_tenant_id: string;
          credential_id: string;
          authority: string;
        }>(
          "SELECT grant_id, external_tenant_id, credential_id, authority FROM patent.attach_profile_local_agent($1, $2, $3, $4)",
          [matterId, jurisdiction, localAgentUserId, at.toISOString()],
        );
        const row = result.rows[0];
        if (!row) throw new ProfileError(503, "profiles_unavailable", "International profiles are temporarily unavailable.");
        return profileReply({
          grantId: row.grant_id,
          matterId,
          jurisdiction,
          localAgentUserId,
          externalTenantId: row.external_tenant_id,
          credentialId: row.credential_id,
          authority: row.authority,
          provision: NATIONAL_PHASE_STATUTES[jurisdiction].provision,
          isExternalGuest: true,
          matterOwnerUserId: matter.ownerUserId,
          ownerPreserved: true,
          attachedAt: at.toISOString(),
        }, 201);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.national_attach_local_agent_failed");
    }
  }

  async function revokeLocalAgent(matterId: string, grantId: string, input: unknown): Promise<Response> {
    try {
      const body = isRecord(input) ? input : {};
      if (!isNonEmptyString(body.reason, 1000)) throw new ProfileError(422, "reason_required", "Provide a revocation reason.");
      const reason = body.reason.trim();
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(grantId)) {
        throw new ProfileError(404, "local_agent_grant_not_found", "Local-agent grant not found.");
      }
      return await internal.withActor(async (client, actor, at) => {
        await internal.getMatter(client, matterId);
        const result = await client.query<{ revoked: boolean }>(
          "SELECT patent.revoke_profile_local_agent($1, $2, $3, $4) AS revoked",
          [grantId, matterId, reason, at.toISOString()],
        );
        const revoked = result.rows[0]?.revoked === true;
        return profileReply({ grantId, matterId, revoked, revokedAt: revoked ? at.toISOString() : null }, 200);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.national_revoke_local_agent_failed");
    }
  }

  async function listLocalAgents(matterId: string): Promise<Response> {
    try {
      return await internal.withActor(async (client) => {
        const matter = await internal.getMatter(client, matterId);
        const rows = await client.query(
          `SELECT grant_id, matter_id, jurisdiction, local_agent_user_id, external_tenant_id, credential_id,
                  authority, granted_by_user_id, granted_at, revoked_at, revoke_reason
             FROM patent.profile_local_agent_grants
            WHERE matter_id = $1 ORDER BY granted_at, grant_id`,
          [matter.matterId],
        );
        return profileReply(rows.rows.map((row) => ({
          grantId: row.grant_id as string,
          matterId: row.matter_id as string,
          jurisdiction: row.jurisdiction as string,
          localAgentUserId: row.local_agent_user_id as string,
          externalTenantId: row.external_tenant_id as string,
          credentialId: row.credential_id as string,
          authority: row.authority as string,
          grantedByUserId: row.granted_by_user_id as string,
          grantedAt: new Date(row.granted_at as string | Date).toISOString(),
          revokedAt: row.revoked_at ? new Date(row.revoked_at as string | Date).toISOString() : null,
          revokeReason: (row.revoke_reason as string | null) ?? null,
        })), 200);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.national_list_local_agents_failed");
    }
  }

  async function createNationalPhaseHandoff(matterId: string, input: unknown): Promise<Response> {
    try {
      const body = isRecord(input) ? input : {};
      if (!isNationalPhaseJurisdiction(body.jurisdiction)) throw new ProfileError(422, "jurisdiction_invalid", "Jurisdiction must be CN, JP, or KR.");
      const jurisdiction = body.jurisdiction;
      const profileKey = profileKeyForNationalJurisdiction(jurisdiction);
      return await internal.withActor(async (client, actor, at) => {
        const matter = await internal.getMatter(client, matterId);
        await internal.ensureMatterNotBlocked(client, actor, matter, at);
        const profileVersion = typeof body.profileVersion === "string" ? body.profileVersion : PROFILE_VERSION;
        const profile = getAllowlistedProfile(profileKey, profileVersion);
        if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "National-phase profile is not allowlisted.");
        await internal.ensureTargetGate(client, actor, matter, profile.profileKey, profile.version, "pct_national_phase", at);
        const resolved = await internal.resolveIrInput(client, actor, matter, body, at, "pct_national_phase");
        const ir = validateNationalPhaseSourceIr(resolved.ir, { routeKind: body.routeKind, jurisdiction });
        if (jurisdiction === "CN") {
          checkCnArt19SecrecyGate(ir, isRecord(body.ffl) ? { ffl: body.ffl as { cnArt19?: string; evidenceSha256?: string } } : null);
        }
        const grant = await loadActiveGrant(client, matter.matterId, jurisdiction);
        if (!grant) {
          throw new ProfileError(409, "LOCAL_AGENT_REQUIRED", `A local agent External Guest must be attached under ${NATIONAL_PHASE_STATUTES[jurisdiction].authority}.`, {
            jurisdiction, authority: NATIONAL_PHASE_STATUTES[jurisdiction].authority,
          });
        }
        const credentialActive = await client.query<{ active: boolean }>(
          "SELECT patent.is_international_practitioner_active($1, $2, $3) AS active",
          [grant.local_agent_user_id, jurisdiction, at.toISOString()],
        );
        if (credentialActive.rows[0]?.active !== true) {
          throw new ProfileError(409, "LOCAL_AGENT_CREDENTIAL_EXPIRED", "The attached local agent's public-register credential is expired.", { jurisdiction });
        }
        const handoffId = randomUUID();
        const targetLanguage = targetLanguageForJurisdiction(jurisdiction);
        const builtKit = buildTranslationKit({
          handoffId,
          matterId: matter.matterId,
          jurisdiction,
          profile,
          localAgentGrantId: grant.grant_id as string,
          localAgentUserId: grant.local_agent_user_id as string,
          ir,
          irSha256: resolved.irSha256,
        });
        const referenceDraft = body.includeReferenceDraft === true
          ? buildWatermarkedReferenceDraft({ handoffId, jurisdiction, targetLanguage, ir })
          : null;
        await client.query(
          `INSERT INTO patent.profile_translation_handoffs
             (handoff_id, tenant_id, matter_id, jurisdiction, profile_key, profile_version, local_agent_grant_id,
              source_ir_revision_id, source_ir_sha256, source_language, target_language, route_kind, status,
              translation_kit, translation_kit_sha256, reference_draft, reference_draft_sha256,
              created_by_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'en', $10, 'pct_national_phase',
                   'ready_for_local_agent_handoff', $11, $12, $13, $14, $15, $16)`,
          [handoffId, matter.tenantId, matter.matterId, jurisdiction, profile.profileKey, profile.version,
           grant.grant_id, ir.irRevisionId, resolved.irSha256, targetLanguage, JSON.stringify(builtKit.kit),
           builtKit.kitSha256, referenceDraft ? JSON.stringify(referenceDraft) : null,
           referenceDraft ? referenceDraft.sha256 : null, actor.context.userId, at.toISOString()],
        );
        await client.query(
          `INSERT INTO patent.profile_handoff_events
             (event_id, tenant_id, matter_id, handoff_id, event_type, actor_user_id, details, created_at)
           VALUES ($1, $2, $3, $4, 'handoff_ready', $5, $6, $7)`,
          [randomUUID(), matter.tenantId, matter.matterId, handoffId, actor.context.userId,
           JSON.stringify({ kitSha256: builtKit.kitSha256, referenceDraftIncluded: referenceDraft !== null }), at.toISOString()],
        );
        const audit = internal.auditForActor(client, actor, matter.tenantId, {
          matterId: matter.matterId,
          eventType: "national_phase_handoff_ready",
          subjectId: handoffId,
          details: { jurisdiction, profileKey: profile.profileKey, kitSha256: builtKit.kitSha256, localAgentUserId: grant.local_agent_user_id },
          createdAt: at,
        });
        if (audit) await audit;
        return profileReply({
          handoffId,
          matterId,
          jurisdiction,
          profileKey: profile.profileKey,
          profileVersion: profile.version,
          status: "ready_for_local_agent_handoff",
          localAgentUserId: grant.local_agent_user_id,
          localAgentGrantId: grant.grant_id,
          localAgentAuthority: NATIONAL_PHASE_STATUTES[jurisdiction].authority,
          sourceIrRevisionId: ir.irRevisionId,
          sourceIrSha256: resolved.irSha256,
          sourceLanguage: "en",
          targetLanguage,
          translationKit: builtKit.kit,
          translationKitSha256: builtKit.kitSha256,
          referenceDraft,
          referenceDraftExcludedFromFilingBundle: true,
          autonomousFiling: false,
          createdAt: at.toISOString(),
        }, 201);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.national_create_handoff_failed");
    }
  }

  async function getHandoff(matterId: string, handoffId: string): Promise<Response> {
    try {
      return await internal.withActor(async (client) => {
        const matter = await internal.getMatter(client, matterId);
        const row = await loadHandoff(client, matter.matterId, handoffId);
        const events = await client.query(
          "SELECT event_type, actor_user_id, details, created_at FROM patent.profile_handoff_events WHERE handoff_id = $1 ORDER BY created_at, event_id",
          [handoffId],
        );
        const uploads = await client.query(
          "SELECT upload_id, target_language, segment_count, translation_sha256, uploaded_by_user_id, created_at FROM patent.profile_translation_uploads WHERE handoff_id = $1 ORDER BY created_at, upload_id",
          [handoffId],
        );
        const attestations = await client.query(
          "SELECT attestation_id, upload_id, target_language, translation_sha256, source_ir_sha256, attested_by_user_id, attestor_role, statement, attestation_sha256, attested_at FROM patent.profile_translation_attestations WHERE handoff_id = $1 ORDER BY attested_at, attestation_id",
          [handoffId],
        );
        return profileReply({
          handoffId: row.handoff_id as string,
          matterId: row.matter_id as string,
          jurisdiction: row.jurisdiction as string,
          profileKey: row.profile_key as string,
          profileVersion: row.profile_version as string,
          localAgentGrantId: row.local_agent_grant_id as string,
          status: row.status as string,
          sourceIrRevisionId: row.source_ir_revision_id as string,
          sourceIrSha256: row.source_ir_sha256 as string,
          sourceLanguage: row.source_language as string,
          targetLanguage: row.target_language as string,
          translationKit: row.translation_kit as TranslationKit,
          translationKitSha256: row.translation_kit_sha256 as string,
          referenceDraft: (row.reference_draft as Record<string, unknown> | null) ?? null,
          referenceDraftSha256: (row.reference_draft_sha256 as string | null) ?? null,
          referenceDraftExcludedFromFilingBundle: true,
          autonomousFiling: false,
          createdAt: new Date(row.created_at as string | Date).toISOString(),
          uploads: uploads.rows.map((upload) => ({
            uploadId: upload.upload_id as string,
            targetLanguage: upload.target_language as string,
            segmentCount: upload.segment_count as number,
            translationSha256: upload.translation_sha256 as string,
            uploadedByUserId: upload.uploaded_by_user_id as string,
            createdAt: new Date(upload.created_at as string | Date).toISOString(),
          })),
          attestations: attestations.rows.map((attestation) => ({
            attestationId: attestation.attestation_id as string,
            uploadId: attestation.upload_id as string,
            targetLanguage: attestation.target_language as string,
            translationSha256: attestation.translation_sha256 as string,
            sourceIrSha256: attestation.source_ir_sha256 as string,
            attestedByUserId: attestation.attested_by_user_id as string,
            attestorRole: attestation.attestor_role as string,
            statement: attestation.statement as string,
            attestationSha256: attestation.attestation_sha256 as string,
            attestedAt: new Date(attestation.attested_at as string | Date).toISOString(),
          })),
          events: events.rows.map((event) => ({
            eventType: event.event_type as string,
            actorUserId: event.actor_user_id as string,
            details: event.details as Record<string, unknown>,
            createdAt: new Date(event.created_at as string | Date).toISOString(),
          })),
        }, 200);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.national_get_handoff_failed");
    }
  }

  async function listHandoffs(matterId: string): Promise<Response> {
    try {
      return await internal.withActor(async (client) => {
        const matter = await internal.getMatter(client, matterId);
        const rows = await client.query(
          `SELECT handoff_id, jurisdiction, profile_key, profile_version, status, source_ir_sha256,
                  source_language, target_language, translation_kit_sha256, reference_draft_sha256, created_at
             FROM patent.profile_translation_handoffs WHERE matter_id = $1 ORDER BY created_at, handoff_id`,
          [matter.matterId],
        );
        return profileReply(rows.rows.map((row) => ({
          handoffId: row.handoff_id as string,
          jurisdiction: row.jurisdiction as string,
          profileKey: row.profile_key as string,
          profileVersion: row.profile_version as string,
          status: row.status as string,
          sourceIrSha256: row.source_ir_sha256 as string,
          sourceLanguage: row.source_language as string,
          targetLanguage: row.target_language as string,
          translationKitSha256: row.translation_kit_sha256 as string,
          referenceDraftSha256: (row.reference_draft_sha256 as string | null) ?? null,
          createdAt: new Date(row.created_at as string | Date).toISOString(),
        })), 200);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.national_list_handoffs_failed");
    }
  }

  async function submitTranslation(matterId: string, handoffId: string, input: unknown): Promise<Response> {
    try {
      const body = isRecord(input) ? input : {};
      return await internal.withActor(async (client, actor, at) => {
        const matter = await internal.getMatter(client, matterId);
        await internal.ensureMatterNotBlocked(client, actor, matter, at);
        const row = await loadHandoff(client, matter.matterId, handoffId);
        const jurisdiction = row.jurisdiction as NationalPhaseJurisdiction;
        const profileKey = row.profile_key as string;
        await internal.ensureTargetGate(client, actor, matter, profileKey, row.profile_version as string, "pct_national_phase", at);
        if (row.status === "sealed" || row.status === "handoff_only_attested" || row.status === "invalidated") {
          throw new ProfileError(409, "handoff_not_open", `This handoff is ${row.status} and cannot accept a translation upload.`);
        }
        const grant = await loadGrant(client, row.local_agent_grant_id as string);
        if (!grant || grant.revoked_at !== null) throw new ProfileError(403, "local_agent_required", "An active local-agent grant is required.");
        if (grant.local_agent_user_id !== actor.context.userId || grant.external_tenant_id !== actor.context.tenantId) {
          throw new ProfileError(403, "local_agent_required", "Only the attached local agent External Guest can submit the target-language translation.");
        }
        const active = await client.query<{ active: boolean }>(
          "SELECT patent.is_international_practitioner_active($1, $2, $3) AS active",
          [actor.context.userId, jurisdiction, at.toISOString()],
        );
        if (active.rows[0]?.active !== true) {
          throw new ProfileError(403, "verified_local_agent_credential_required", "The local agent's public-register credential is expired or inactive.");
        }
        const targetLanguage = typeof body.targetLanguage === "string" ? body.targetLanguage : "";
        if (targetLanguage !== row.target_language) {
          throw new ProfileError(422, "translation_language_mismatch", `Target language must be ${row.target_language}.`);
        }
        const segmentMap = normalizeSegmentPayload(body.segments);
        const kit = row.translation_kit as TranslationKit;
        const coverage = checkSegmentCoverage(kit.segments, segmentMap);
        if (coverage.length > 0) {
          throw new ProfileError(422, "translation_segment_coverage_failed", "Uploaded target-language text must map every canonical segment id exactly once.", { findings: coverage });
        }
        const attestationInput = isRecord(body.attestation) ? body.attestation : null;
        if (!attestationInput || !isNonEmptyString(attestationInput.statement, 2000)) {
          throw new ProfileError(422, "translation_attestation_required", "A hash-bound Translation Attestation is required with the uploaded translation.");
        }
        const statement = attestationInput.statement.trim();
        const translationSha = computeTranslationHash(segmentMap);
        if (typeof attestationInput.translationSha256 === "string" && attestationInput.translationSha256 !== translationSha) {
          throw new ProfileError(422, "translation_hash_mismatch", "Translation Attestation hash does not match the uploaded target-language text.", {
            expected: translationSha,
          });
        }
        const sourceIrSha = row.source_ir_sha256 as string;
        if (typeof attestationInput.sourceIrSha256 === "string" && attestationInput.sourceIrSha256 !== sourceIrSha) {
          throw new ProfileError(422, "translation_hash_mismatch", "Translation Attestation source IR hash does not match the handoff.");
        }
        const uploadId = randomUUID();
        const attestationId = randomUUID();
        const attestationSha = computeTranslationAttestationHash({
          attestationId,
          uploadId,
          handoffId,
          targetLanguage,
          translationSha256: translationSha,
          sourceIrSha256: sourceIrSha,
          attestedByUserId: actor.context.userId,
          statement,
          attestedAt: at.toISOString(),
        });
        await client.query(
          `INSERT INTO patent.profile_translation_uploads
             (upload_id, tenant_id, matter_id, handoff_id, target_language, segments, segment_count,
              translation_sha256, uploaded_by_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [uploadId, matter.tenantId, matter.matterId, handoffId, targetLanguage, JSON.stringify(segmentMap),
           Object.keys(segmentMap).length, translationSha, actor.context.userId, at.toISOString()],
        );
        await client.query(
          `INSERT INTO patent.profile_translation_attestations
             (attestation_id, tenant_id, matter_id, handoff_id, upload_id, target_language,
              translation_sha256, source_ir_sha256, attested_by_user_id, attestor_role, statement,
              attestation_sha256, attested_at, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'local_agent', $10, $11, $12, $12)`,
          [attestationId, matter.tenantId, matter.matterId, handoffId, uploadId, targetLanguage,
           translationSha, sourceIrSha, actor.context.userId, statement, attestationSha, at.toISOString()],
        );
        await client.query(
          "UPDATE patent.profile_translation_handoffs SET status = 'translation_received' WHERE handoff_id = $1",
          [handoffId],
        );
        await client.query(
          `INSERT INTO patent.profile_handoff_events
             (event_id, tenant_id, matter_id, handoff_id, event_type, actor_user_id, details, created_at)
           VALUES ($1, $2, $3, $4, 'translation_received', $5, $6, $7)`,
          [randomUUID(), matter.tenantId, matter.matterId, handoffId, actor.context.userId,
           JSON.stringify({ uploadId, attestationId, translationSha256: translationSha, attestationSha256: attestationSha }), at.toISOString()],
        );
        return profileReply({
          handoffId,
          matterId,
          status: "translation_received",
          uploadId,
          attestationId,
          targetLanguage,
          segmentCount: Object.keys(segmentMap).length,
          translationSha256: translationSha,
          translationAttestationSha256: attestationSha,
          attestedByUserId: actor.context.userId,
          attestedAt: at.toISOString(),
        }, 201);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.national_submit_translation_failed");
    }
  }

  async function sealNationalPhaseBundle(matterId: string, handoffId: string, input: unknown): Promise<Response> {
    try {
      const body = isRecord(input) ? input : {};
      return await internal.withActor(async (client, actor, at) => {
        const matter = await internal.getMatter(client, matterId);
        await internal.ensureMatterNotBlocked(client, actor, matter, at);
        const row = await loadHandoff(client, matter.matterId, handoffId);
        const jurisdiction = row.jurisdiction as NationalPhaseJurisdiction;
        const profileVersion = row.profile_version as string;
        const profile = getAllowlistedProfile(row.profile_key as string, profileVersion);
        if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "National-phase profile is not allowlisted.");
        const target = await internal.ensureTargetGate(client, actor, matter, profile.profileKey, profileVersion, "pct_national_phase", at);
        if (row.status === "sealed") throw new ProfileError(409, "handoff_already_sealed", "This local-agent bundle is already sealed.");
        if (row.status === "handoff_only_attested") throw new ProfileError(409, "handoff_only_attested", "A handoff-only attestation was recorded; no filing bundle can be sealed.");
        if (row.status === "invalidated") throw new ProfileError(409, "handoff_invalidated", "This handoff was invalidated by a profile hard-stop.");
        const grant = await loadGrant(client, row.local_agent_grant_id as string);
        if (!grant || grant.revoked_at !== null) throw new ProfileError(409, "LOCAL_AGENT_REQUIRED", "An active local-agent grant is required before sealing.");
        const credentialActive = await client.query<{ active: boolean }>(
          "SELECT patent.is_international_practitioner_active($1, $2, $3) AS active",
          [grant.local_agent_user_id, jurisdiction, at.toISOString()],
        );
        if (credentialActive.rows[0]?.active !== true) {
          throw new ProfileError(409, "LOCAL_AGENT_CREDENTIAL_EXPIRED", "The attached local agent's public-register credential is expired.");
        }
        const fflOverride = isRecord(body.ffl) ? body.ffl : null;
        const ir = await ensureStoredSourceIrAndCnGate(client, matter, row.source_ir_sha256 as string, jurisdiction, fflOverride);
        const uploadRes = await client.query(
          "SELECT * FROM patent.profile_translation_uploads WHERE handoff_id = $1 ORDER BY created_at DESC, ctid DESC LIMIT 1",
          [handoffId],
        );
        const upload = uploadRes.rows[0];
        if (!upload) throw new ProfileError(409, "TRANSLATION_ATTESTATION_REQUIRED", "A target-language upload and Translation Attestation are required before sealing.");
        const attestationRes = await client.query(
          "SELECT * FROM patent.profile_translation_attestations WHERE upload_id = $1 ORDER BY attested_at DESC, ctid DESC LIMIT 1",
          [upload.upload_id],
        );
        const attestation = attestationRes.rows[0];
        if (!attestation) throw new ProfileError(409, "TRANSLATION_ATTESTATION_REQUIRED", "A hash-bound Translation Attestation is required before sealing.");
        const segmentMap = isRecord(upload.segments) ? upload.segments as Record<string, string> : {};
        const recomputedTranslation = computeTranslationHash(segmentMap);
        if (recomputedTranslation !== upload.translation_sha256
          || attestation.translation_sha256 !== upload.translation_sha256
          || attestation.source_ir_sha256 !== row.source_ir_sha256
          || attestation.handoff_id !== handoffId
          || attestation.target_language !== row.target_language) {
          throw new ProfileError(409, "TRANSLATION_ATTESTATION_INVALID", "Translation Attestation hashes are not bound to the uploaded translation and source IR.");
        }
        const expectedAttestationSha = computeTranslationAttestationHash({
          attestationId: attestation.attestation_id as string,
          uploadId: upload.upload_id as string,
          handoffId,
          targetLanguage: attestation.target_language as string,
          translationSha256: attestation.translation_sha256 as string,
          sourceIrSha256: attestation.source_ir_sha256 as string,
          attestedByUserId: attestation.attested_by_user_id as string,
          statement: attestation.statement as string,
          attestedAt: new Date(attestation.attested_at as string | Date).toISOString(),
        });
        if (expectedAttestationSha !== attestation.attestation_sha256) {
          throw new ProfileError(409, "TRANSLATION_ATTESTATION_INVALID", "Translation Attestation hash binding failed.");
        }
        if (attestation.attested_by_user_id !== grant.local_agent_user_id) {
          throw new ProfileError(409, "TRANSLATION_ATTESTATION_INVALID", "Translation Attestation must be signed by the attached local agent.");
        }
        const kit = row.translation_kit as TranslationKit;
        const coverage = checkSegmentCoverage(kit.segments, segmentMap);
        if (coverage.length > 0) throw new ProfileError(422, "translation_segment_coverage_failed", "Translated segments do not cover the Translation Kit.", { findings: coverage });
        const parity = checkStructuralParity(ir, kit, segmentMap);
        if (!parity.ok) throw new ProfileError(409, "STRUCTURAL_PARITY_FAILED", "Structural parity check failed before sealing.", { findings: parity.findings });
        const translatedClaims = translatedClaimsFromKit(ir, kit, segmentMap);
        const linterFindings = jurisdiction === "CN"
          ? lintCnTwoPartClaims(translatedClaims)
          : lintJpKrMultiDependent(translatedClaims, jurisdiction);
        if (linterFindings.length > 0) {
          throw new ProfileError(409, "LOCAL_LINTER_FAILED", `${jurisdiction} local linter blocked sealing.`, { findings: linterFindings });
        }
        const drawingsInput = Array.isArray(body.drawings)
          ? body.drawings
          : (ir.drawingArtifacts ?? ir.drawings?.flatMap((drawing) => drawing.drawingArtifacts ?? []) ?? []);
        const drawings = validateDrawingPassThrough(drawingsInput);
        if ((ir.drawings?.length ?? 0) > 0 && drawings.length === 0) {
          throw new ProfileError(422, "drawing_ir_pass_through_required", "Local-agent bundle requires Drawing IR PDF/A-1b pass-through.");
        }
        const schedule = await internal.loadFeeSchedule(client, profile);
        const build = buildNationalFilingBundle({
          ir,
          profile,
          jurisdiction,
          handoffId,
          localAgentGrantId: grant.grant_id as string,
          localAgentUserId: grant.local_agent_user_id as string,
          verificationId: target.verification.verificationId,
          feeSchedule: schedule,
          kit,
          segmentMap,
          translationSha256: upload.translation_sha256 as string,
          attestation: {
            attestationId: attestation.attestation_id as string,
            uploadId: upload.upload_id as string,
            attestedByUserId: attestation.attested_by_user_id as string,
            statement: attestation.statement as string,
            targetLanguage: attestation.target_language as string,
            translationSha256: attestation.translation_sha256 as string,
            sourceIrSha256: attestation.source_ir_sha256 as string,
            handoffId,
            attestedAt: new Date(attestation.attested_at as string | Date).toISOString(),
            attestationSha256: attestation.attestation_sha256 as string,
          },
          drawings: drawingsInput as DrawingPassThroughInput[],
          pageCount: typeof body.pageCount === "number" ? body.pageCount : undefined,
          verifiedEntityEvidence: isRecord(body.entity) ? body.entity.verifiedEntityEvidence === true : ir.entity?.verifiedEntityEvidence === true,
          userId: actor.context.userId,
          referenceDraftSha256: (row.reference_draft_sha256 as string | null) ?? null,
        });
        const packageId = await internal.insertPackageInternal(client, actor, {
          matter,
          profileKey: build.profileKey,
          profileVersion: build.profileVersion,
          routeKind: build.routeKind,
          language: build.targetLanguage,
          status: "sealed",
          handoffId,
          handoffMode: "local_agent_bundle",
          verificationId: target.verification.verificationId,
          irSha256: build.irSha256,
          manifest: build.manifest,
          manifestSha256: build.manifestSha256,
          sealedAt: at,
          at,
        });
        await client.query(
          "UPDATE patent.profile_translation_handoffs SET status = 'sealed' WHERE handoff_id = $1",
          [handoffId],
        );
        await client.query(
          `INSERT INTO patent.profile_handoff_events
             (event_id, tenant_id, matter_id, handoff_id, event_type, actor_user_id, details, created_at)
           VALUES ($1, $2, $3, $4, 'bundle_sealed', $5, $6, $7)`,
          [randomUUID(), matter.tenantId, matter.matterId, handoffId, actor.context.userId,
           JSON.stringify({ packageId, manifestSha256: build.manifestSha256 }), at.toISOString()],
        );
        return profileReply({
          packageId,
          matterId,
          handoffId,
          status: "sealed",
          profileKey: build.profileKey,
          profileVersion: build.profileVersion,
          jurisdiction,
          targetLanguage: build.targetLanguage,
          manifest: build.manifest,
          manifestSha256: build.manifestSha256,
          artifacts: build.artifactDescriptors,
          feeEstimate: build.feeEstimate,
          translationSha256: build.translationSha256,
          autonomousFiling: false,
          sealedAt: at.toISOString(),
        }, 201);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.national_seal_bundle_failed");
    }
  }

  async function recordHandoffOnlyAttestation(matterId: string, handoffId: string, input: unknown): Promise<Response> {
    try {
      const body = isRecord(input) ? input : {};
      if (body.handoffOnly !== true) throw new ProfileError(422, "handoff_only_acknowledgement_required", "Set handoffOnly=true to record an explicit handoff-only attestation.");
      if (!isNonEmptyString(body.statement, 2000)) throw new ProfileError(422, "statement_required", "Provide an explicit handoff-only attestation statement.");
      const statementInput = body.statement.trim();
      return await internal.withActor(async (client, actor, at) => {
        const matter = await internal.getMatter(client, matterId);
        await internal.ensureMatterNotBlocked(client, actor, matter, at);
        const row = await loadHandoff(client, matter.matterId, handoffId);
        const jurisdiction = row.jurisdiction as NationalPhaseJurisdiction;
        const profileVersion = row.profile_version as string;
        const profile = getAllowlistedProfile(row.profile_key as string, profileVersion);
        if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "National-phase profile is not allowlisted.");
        await internal.ensureTargetGate(client, actor, matter, profile.profileKey, profileVersion, "pct_national_phase", at);
        if (row.status === "sealed") throw new ProfileError(409, "handoff_already_sealed", "A local-agent filing bundle is already sealed.");
        if (row.status === "handoff_only_attested") throw new ProfileError(409, "handoff_only_already_recorded", "A handoff-only attestation already exists.");
        if (row.status === "invalidated") throw new ProfileError(409, "handoff_invalidated", "This handoff was invalidated by a profile hard-stop.");
        const grant = await loadGrant(client, row.local_agent_grant_id as string);
        if (!grant || grant.revoked_at !== null) throw new ProfileError(409, "LOCAL_AGENT_REQUIRED", "An active local-agent grant is required.");
        const fflOverride = isRecord(body.ffl) ? body.ffl : null;
        await ensureStoredSourceIrAndCnGate(client, matter, row.source_ir_sha256 as string, jurisdiction, fflOverride);
        const attestationId = randomUUID();
        const statement = statementInput;
        const attestationSha = hashCanonical({
          attestationId,
          handoffId,
          matterId,
          jurisdiction,
          sourceIrSha256: row.source_ir_sha256,
          localAgentGrantId: grant.grant_id,
          attestedByUserId: actor.context.userId,
          statement,
          handoffOnly: true,
          autonomousFiling: false,
          attestedAt: at.toISOString(),
        });
        await client.query(
          `INSERT INTO patent.profile_handoff_only_attestations
             (attestation_id, tenant_id, matter_id, handoff_id, local_agent_grant_id, source_ir_sha256,
              attested_by_user_id, statement, attestation_sha256, created_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
          [attestationId, matter.tenantId, matter.matterId, handoffId, grant.grant_id,
           row.source_ir_sha256, actor.context.userId, statement, attestationSha, at.toISOString()],
        );
        const manifest: Record<string, unknown> = {
          manifestVersion: "profile-package-manifest.v1",
          profileKey: profile.profileKey,
          profileVersion,
          jurisdiction,
          kind: "national_phase",
          routeKind: "pct_national_phase",
          handoffId,
          handoffOnly: true,
          handoffOnlyAttestationId: attestationId,
          handoffOnlyAttestationSha256: attestationSha,
          localAgentGrantId: grant.grant_id,
          localAgentUserId: grant.local_agent_user_id,
          localAgentAuthority: NATIONAL_PHASE_STATUTES[jurisdiction].authority,
          irSha256: row.source_ir_sha256,
          filingBundleSealed: false,
          artifacts: [],
          zeroAutonomousFiling: true,
          autonomousFiling: false,
          filingChannel: "local_agent_human_submission",
          signatures: "blank",
          referenceDraftExcludedFromFilingBundle: true,
          createdAt: at.toISOString(),
        };
        const manifestSha256 = hashCanonical(manifest);
        const packageId = await internal.insertPackageInternal(client, actor, {
          matter,
          profileKey: profile.profileKey,
          profileVersion,
          routeKind: "pct_national_phase",
          language: row.target_language as string,
          status: "handoff_only",
          handoffId,
          handoffMode: "handoff_only",
          verificationId: (await internal.ensureTargetGate(client, actor, matter, profile.profileKey, profileVersion, "pct_national_phase", at)).verification.verificationId,
          irSha256: row.source_ir_sha256 as string,
          manifest,
          manifestSha256,
          sealedAt: null,
          at,
        });
        await client.query(
          "UPDATE patent.profile_translation_handoffs SET status = 'handoff_only_attested' WHERE handoff_id = $1",
          [handoffId],
        );
        await client.query(
          `INSERT INTO patent.profile_handoff_events
             (event_id, tenant_id, matter_id, handoff_id, event_type, actor_user_id, details, created_at)
           VALUES ($1, $2, $3, $4, 'handoff_only_attested', $5, $6, $7)`,
          [randomUUID(), matter.tenantId, matter.matterId, handoffId, actor.context.userId,
           JSON.stringify({ attestationId, packageId, attestationSha256: attestationSha }), at.toISOString()],
        );
        return profileReply({
          attestationId,
          packageId,
          matterId,
          handoffId,
          status: "handoff_only_attested",
          jurisdiction,
          attestationSha256: attestationSha,
          filingBundleSealed: false,
          autonomousFiling: false,
          recordedAt: at.toISOString(),
        }, 201);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.national_handoff_only_attest_failed");
    }
  }

  return {
    ...base,
    attachLocalAgent,
    revokeLocalAgent,
    listLocalAgents,
    createNationalPhaseHandoff,
    getHandoff,
    listHandoffs,
    submitTranslation,
    sealNationalPhaseBundle,
    recordHandoffOnlyAttestation,
  };
}

export type NationalPhaseOperations = ReturnType<typeof makeNationalPhaseOperations>;
