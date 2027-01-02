import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import { isUuid, provisionContext, recordAudit, requireVerifiedIdentity, withTenantContext, type TenantContext } from "./tenancy";

// ---------------------------------------------------------------------------
// Canonical JSON, hashing, response helpers and errors
// ---------------------------------------------------------------------------

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isNonEmptyString(value: unknown, max = 4000): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;
}

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalJson(entry)).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((key) => record[key] !== undefined).sort();
  return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
}

export function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

export function hashCanonical(value: unknown): string {
  return sha256Hex(Buffer.from(canonicalJson(value), "utf8"));
}

export class ProfileError extends Error {
  readonly status: number;
  readonly code: string;
  readonly details?: unknown;

  constructor(status: number, code: string, message: string, details?: unknown) {
    super(message);
    this.name = "ProfileError";
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

const responseHeaders = { "cache-control": "private, no-store" };

export function profileReply(body: unknown, status = 200): Response {
  return Response.json(body, { status, headers: responseHeaders });
}

export function profileFailure(status: number, code: string, error: string, details?: unknown): Response {
  return profileReply(details === undefined ? { error, code } : { error, code, details }, status);
}

const sqlMessageCodes: Record<string, [number, string]> = {
  forbidden: [403, "forbidden"],
  tenant_context_required: [401, "tenant_context_required"],
  self_verification_forbidden: [403, "self_verification_forbidden"],
  matter_not_found: [404, "matter_not_found"],
  target_not_member: [422, "target_not_member"],
  target_user_required: [422, "target_user_required"],
  jurisdiction_invalid: [422, "jurisdiction_invalid"],
  registration_number_required: [422, "registration_number_required"],
  register_name_required: [422, "register_name_required"],
  register_type_invalid: [422, "register_type_invalid"],
  public_register_evidence_required: [422, "public_register_evidence_required"],
  verification_expiry_invalid: [422, "verification_expiry_invalid"],
  profile_not_allowlisted: [422, "profile_not_allowlisted"],
  fee_schedule_missing: [422, "fee_schedule_missing"],
  primary_sources_required: [422, "primary_sources_required"],
  primary_sources_invalid: [422, "primary_sources_invalid"],
  research_notes_required: [422, "research_notes_required"],
  ci_golden_fixtures_required: [422, "ci_golden_fixtures_required"],
  rules_verification_required: [422, "rules_verification_required"],
  rules_verification_expired: [422, "rules_verification_expired"],
  fee_schedule_verification_required: [422, "fee_schedule_verification_required"],
  fee_schedule_verification_expired: [422, "fee_schedule_verification_expired"],
  credentials_verification_required: [422, "credentials_verification_required"],
  credentials_verification_expired: [422, "credentials_verification_expired"],
  audited_enablement_required: [422, "audited_enablement_required"],
  required_ffl_locus_rows_missing: [422, "required_ffl_locus_rows_missing"],
  ffl_locus_expired: [422, "ffl_locus_expired"],
  reason_required: [422, "reason_required"],
  verification_not_found: [404, "verification_not_found"],
  profile_verification_expired: [409, "profile_verification_expired"],
  guest_user_required: [422, "guest_user_required"],
  guest_personal_tenant_missing: [422, "guest_personal_tenant_missing"],
  local_agent_must_be_external: [422, "local_agent_must_be_external"],
  verified_local_agent_credential_required: [403, "verified_local_agent_credential_required"],
  local_agent_already_attached: [409, "local_agent_already_attached"],
  local_agent_grant_not_found: [404, "local_agent_grant_not_found"],
  handoff_content_immutable: [409, "handoff_content_immutable"],
  append_only_table: [409, "append_only_table"],
  platform_operator_required: [403, "platform_operator_required"],
};

export function profileErrorResponse(error: unknown, label: string): Response {
  if (error instanceof ProfileError) {
    return profileFailure(error.status, error.code, error.message, error.details);
  }
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  const mapped = sqlMessageCodes[message];
  if (mapped) {
    return profileFailure(mapped[0], mapped[1], mapped[1].replaceAll("_", " "), undefined);
  }
  if (code === "23505") return profileFailure(409, "duplicate_record", "That record already exists.");
  if (code === "P0002") return profileFailure(404, "not_found", "Not found.");
  if (code === "42501") return profileFailure(403, "forbidden", "You do not have permission for this action.");
  if (code === "22023") return profileFailure(422, "invalid_input", "Provide valid input.");
  process.stderr.write(`${label}\n`);
  return profileFailure(503, "profiles_unavailable", "International profiles are temporarily unavailable.");
}

// ---------------------------------------------------------------------------
// Deterministic minimal OOXML DOCX writer (no external dependencies)
// ---------------------------------------------------------------------------

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i += 1) {
    let c = i;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buffer: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of buffer) crc = crcTable[(crc ^ byte) & 0xff] ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function zipStored(entries: ReadonlyArray<{ name: string; data: Buffer }>): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.name, "utf8");
    const crc = crc32(entry.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0x0800, 6);
    local.writeUInt16LE(0, 8);
    local.writeUInt16LE(0, 10); // fixed DOS time
    local.writeUInt16LE(0x0021, 12); // 1980-01-01 fixed DOS date
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(entry.data.length, 18);
    local.writeUInt32LE(entry.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, entry.data);
    const dir = Buffer.alloc(46);
    dir.writeUInt32LE(0x02014b50, 0);
    dir.writeUInt16LE(20, 4);
    dir.writeUInt16LE(20, 6);
    dir.writeUInt16LE(0x0800, 8);
    dir.writeUInt16LE(0, 10);
    dir.writeUInt16LE(0, 12);
    dir.writeUInt16LE(0x0021, 14);
    dir.writeUInt32LE(crc, 16);
    dir.writeUInt32LE(entry.data.length, 20);
    dir.writeUInt32LE(entry.data.length, 24);
    dir.writeUInt16LE(name.length, 28);
    dir.writeUInt16LE(0, 30);
    dir.writeUInt16LE(0, 32);
    dir.writeUInt16LE(0, 34);
    dir.writeUInt16LE(0, 36);
    dir.writeUInt32LE(0, 38);
    dir.writeUInt32LE(offset, 42);
    central.push(dir, name);
    offset += local.length + name.length + entry.data.length;
  }
  const centralBuffer = Buffer.concat(central);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralBuffer.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, centralBuffer, eocd]);
}

function xmlEscape(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll("\"", "&quot;")
    .replaceAll("'", "&apos;");
}

function docxParagraph(text: string, bold = false): string {
  if (text.length === 0) return "<w:p/>";
  const runProps = bold ? "<w:rPr><w:b/></w:rPr>" : "";
  return `<w:p><w:r>${runProps}<w:t xml:space="preserve">${xmlEscape(text)}</w:t></w:r></w:p>`;
}

export type SimpleDocxInput = {
  title?: string;
  paragraphs: readonly string[];
  watermark?: string;
  blankSignatureBlock?: boolean;
};

export function renderSimpleDocx(input: SimpleDocxInput): Buffer {
  const paragraphs: string[] = [];
  if (input.watermark) paragraphs.push(`<w:p><w:r><w:rPr><w:b/></w:rPr><w:t xml:space="preserve">${xmlEscape(input.watermark)}</w:t></w:r></w:p>`);
  if (input.title) paragraphs.push(docxParagraph(input.title, true));
  for (const paragraph of input.paragraphs) paragraphs.push(docxParagraph(paragraph));
  if (input.blankSignatureBlock) {
    paragraphs.push(docxParagraph("Signature: ______________________________"));
    paragraphs.push(docxParagraph("Name (print): __________________________"));
    paragraphs.push(docxParagraph("Date: __________________________________"));
  }
  if (input.watermark) paragraphs.push(docxParagraph(input.watermark, true));
  const documentXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>${paragraphs.join("")}<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>`;
  const contentTypes = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/><Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>`;
  const rootRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>`;
  const docRels = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>`;
  const styles = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style></w:styles>`;
  return zipStored([
    { name: "[Content_Types].xml", data: Buffer.from(contentTypes, "utf8") },
    { name: "_rels/.rels", data: Buffer.from(rootRels, "utf8") },
    { name: "word/_rels/document.xml.rels", data: Buffer.from(docRels, "utf8") },
    { name: "word/document.xml", data: Buffer.from(documentXml, "utf8") },
    { name: "word/styles.xml", data: Buffer.from(styles, "utf8") },
  ]);
}

// ---------------------------------------------------------------------------
// Declarative versioned Profile catalog (strict allowlist, disabled by default)
// ---------------------------------------------------------------------------

export const PROFILE_VERSION = "2026.1";
export const PROFILE_KEYS = {
  pct: "pct-chapter-i-en",
  epo: "epo",
  cn: "cn-national-phase",
  jp: "jp-national-phase",
  kr: "kr-national-phase",
} as const;

export type ProfileKey = (typeof PROFILE_KEYS)[keyof typeof PROFILE_KEYS];
export type ProfileRouteKind = "pct_chapter_i" | "euro_direct" | "euro_pct" | "pct_national_phase";

export type RequiredFflRowSpec = {
  jurisdiction: "PCT" | "EP" | "CN" | "JP" | "KR";
  category?: string;
  authorityIncludes: readonly string[];
  label: string;
};

export type InternationalProfile = {
  profileKey: ProfileKey;
  version: string;
  jurisdiction: "PCT" | "EP" | "CN" | "JP" | "KR";
  kind: "pct" | "epo" | "national_phase";
  routes: readonly ProfileRouteKind[];
  sourceLanguages: readonly string[];
  languages: readonly string[];
  targetLanguages?: readonly string[];
  currency: "CHF" | "EUR" | "CNY" | "JPY" | "KRW";
  feeScheduleId: string;
  enabledByDefault: false;
  requiredFflRows: readonly RequiredFflRowSpec[];
  residencyDisclosure: string;
  artifacts: readonly string[];
  pct?: {
    chapter: "I";
    roOptions: readonly string[];
    isaOptions: readonly string[];
    roIsaMatrix: Readonly<Record<string, Readonly<Record<string, { eligible: boolean; rationale: string }>>>>;
    epctCredentialsAllowed: false;
    epctAutoSubmission: false;
  };
  epo?: {
    autoTranslation: false;
    epcMemberStateRulesRequired: true;
    art133_2_134Gate: true;
    rule43Linters: readonly string[];
    art123_2ZeroWaiver: true;
    myepoReadOnlyOnly: true;
  };
  nationalPhase?: {
    localAgentAuthority: string;
    localAgentProvision: string;
    englishCanonicalIrOnly: true;
    parisRouteAllowed: false;
    cnArt19SecrecyGate?: true;
  };
};

export const PCT_RO_OPTIONS = ["RO/IB", "RO/IN", "RO/US", "RO/EP"] as const;
export const PCT_ISA_OPTIONS = ["ISA/EP", "ISA/US", "ISA/IN"] as const;
export type PctRo = (typeof PCT_RO_OPTIONS)[number];
export type PctIsa = (typeof PCT_ISA_OPTIONS)[number];

export const PCT_RO_ISA_ELIGIBILITY_MATRIX: Readonly<
  Record<PctRo, Readonly<Record<PctIsa, { eligible: boolean; rationale: string }>>>
> = {
  "RO/IB": {
    "ISA/EP": { eligible: true, rationale: "IB receives applications eligible for the European ISA." },
    "ISA/US": { eligible: true, rationale: "IB receives applications eligible for the USPTO ISA." },
    "ISA/IN": { eligible: true, rationale: "IB receives applications eligible for the Indian ISA." },
  },
  "RO/IN": {
    "ISA/EP": { eligible: true, rationale: "Indian RO accepts ISA/EP for eligible applicants." },
    "ISA/US": { eligible: false, rationale: "ISA/US is not competent for RO/IN filings." },
    "ISA/IN": { eligible: true, rationale: "Indian RO accepts the Indian ISA." },
  },
  "RO/US": {
    "ISA/EP": { eligible: false, rationale: "ISA/EP is not competent for RO/US filings." },
    "ISA/US": { eligible: true, rationale: "USPTO RO accepts the USPTO ISA." },
    "ISA/IN": { eligible: false, rationale: "ISA/IN is not competent for RO/US filings." },
  },
  "RO/EP": {
    "ISA/EP": { eligible: true, rationale: "EPO RO accepts the EPO ISA." },
    "ISA/US": { eligible: false, rationale: "ISA/US is not competent for RO/EP filings." },
    "ISA/IN": { eligible: false, rationale: "ISA/IN is not competent for RO/EP filings." },
  },
};

export const INTERNATIONAL_PROFILES: Readonly<Record<ProfileKey, InternationalProfile>> = {
  "pct-chapter-i-en": {
    profileKey: "pct-chapter-i-en",
    version: PROFILE_VERSION,
    jurisdiction: "PCT",
    kind: "pct",
    routes: ["pct_chapter_i"],
    sourceLanguages: ["en"],
    languages: ["en"],
    currency: "CHF",
    feeScheduleId: "pct-fees-2026.1",
    enabledByDefault: false,
    requiredFflRows: [
      { jurisdiction: "PCT", category: "ffl", authorityIncludes: ["PCT Art. 27", "Rule 19"], label: "PCT FFL/locus row" },
    ],
    residencyDisclosure: "US-only processing; explicit cross-border disclosure is required for IN/EU residents.",
    artifacts: [
      "pct-ro-101-draft",
      "pct-rule-6-claims-docx",
      "pct-rule-8-abstract-docx",
      "pct-rule-11-physical-docx",
      "drawing-ir-pdfa1b",
      "st26-sequence-listing",
      "fee-estimate",
      "pct-deadlines",
      "epct-checklist",
    ],
    pct: {
      chapter: "I",
      roOptions: PCT_RO_OPTIONS,
      isaOptions: PCT_ISA_OPTIONS,
      roIsaMatrix: PCT_RO_ISA_ELIGIBILITY_MATRIX,
      epctCredentialsAllowed: false,
      epctAutoSubmission: false,
    },
  },
  epo: {
    profileKey: "epo",
    version: PROFILE_VERSION,
    jurisdiction: "EP",
    kind: "epo",
    routes: ["euro_direct", "euro_pct"],
    sourceLanguages: ["en", "fr", "de"],
    languages: ["EN", "FR", "DE"],
    currency: "EUR",
    feeScheduleId: "epo-fees-2026.1",
    enabledByDefault: false,
    requiredFflRows: [
      { jurisdiction: "EP", category: "member_state", authorityIncludes: ["member-state", "member state"], label: "EP member-state rules row" },
      { jurisdiction: "EP", category: "locus", authorityIncludes: ["133(2)"], label: "EPC Art. 133(2) row" },
      { jurisdiction: "EP", category: "locus", authorityIncludes: ["134"], label: "EPC Art. 134 row" },
    ],
    residencyDisclosure: "US-only processing; explicit cross-border disclosure is required for IN/EU residents.",
    artifacts: [
      "epo-form-1001-draft",
      "epo-form-1200-draft",
      "epo-application-docx",
      "drawing-ir-pdfa1b",
      "translation-pass-through",
      "poa-draft",
      "fee-estimate",
    ],
    epo: {
      autoTranslation: false,
      epcMemberStateRulesRequired: true,
      art133_2_134Gate: true,
      rule43Linters: ["Rule 43(1) two-part", "Rule 43(7) reference signs"],
      art123_2ZeroWaiver: true,
      myepoReadOnlyOnly: true,
    },
  },
  "cn-national-phase": {
    profileKey: "cn-national-phase",
    version: PROFILE_VERSION,
    jurisdiction: "CN",
    kind: "national_phase",
    routes: ["pct_national_phase"],
    sourceLanguages: ["en"],
    languages: ["en"],
    targetLanguages: ["zh-CN"],
    currency: "CNY",
    feeScheduleId: "cn-fees-2026.1",
    enabledByDefault: false,
    requiredFflRows: [
      { jurisdiction: "CN", category: "secrecy", authorityIncludes: ["Art. 19"], label: "CN Art. 19 secrecy examination row" },
      { jurisdiction: "CN", category: "local_agent", authorityIncludes: ["Art. 18"], label: "CN Art. 18 local agent row" },
    ],
    residencyDisclosure: "US-only processing; explicit cross-border disclosure is required for IN/EU residents.",
    artifacts: ["translation-kit", "translation-attestation", "local-agent-bundle", "reference-draft-outside-bundle"],
    nationalPhase: {
      localAgentAuthority: "CN Art. 18",
      localAgentProvision: "CN Art. 18",
      englishCanonicalIrOnly: true,
      parisRouteAllowed: false,
      cnArt19SecrecyGate: true,
    },
  },
  "jp-national-phase": {
    profileKey: "jp-national-phase",
    version: PROFILE_VERSION,
    jurisdiction: "JP",
    kind: "national_phase",
    routes: ["pct_national_phase"],
    sourceLanguages: ["en"],
    languages: ["en"],
    targetLanguages: ["ja"],
    currency: "JPY",
    feeScheduleId: "jp-fees-2026.1",
    enabledByDefault: false,
    requiredFflRows: [
      { jurisdiction: "JP", category: "local_agent", authorityIncludes: ["Art. 8"], label: "JP Art. 8 local agent row" },
    ],
    residencyDisclosure: "US-only processing; explicit cross-border disclosure is required for IN/EU residents.",
    artifacts: ["translation-kit", "translation-attestation", "local-agent-bundle", "reference-draft-outside-bundle"],
    nationalPhase: {
      localAgentAuthority: "JP Art. 8",
      localAgentProvision: "JP Art. 8",
      englishCanonicalIrOnly: true,
      parisRouteAllowed: false,
    },
  },
  "kr-national-phase": {
    profileKey: "kr-national-phase",
    version: PROFILE_VERSION,
    jurisdiction: "KR",
    kind: "national_phase",
    routes: ["pct_national_phase"],
    sourceLanguages: ["en"],
    languages: ["en"],
    targetLanguages: ["ko"],
    currency: "KRW",
    feeScheduleId: "kr-fees-2026.1",
    enabledByDefault: false,
    requiredFflRows: [
      { jurisdiction: "KR", category: "local_agent", authorityIncludes: ["Art. 5"], label: "KR Art. 5 local agent row" },
    ],
    residencyDisclosure: "US-only processing; explicit cross-border disclosure is required for IN/EU residents.",
    artifacts: ["translation-kit", "translation-attestation", "local-agent-bundle", "reference-draft-outside-bundle"],
    nationalPhase: {
      localAgentAuthority: "KR Art. 5",
      localAgentProvision: "KR Art. 5",
      englishCanonicalIrOnly: true,
      parisRouteAllowed: false,
    },
  },
};

export function isAllowlistedProfileKey(value: unknown): value is ProfileKey {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(INTERNATIONAL_PROFILES, value);
}

export function getAllowlistedProfile(profileKey: unknown, version?: unknown): InternationalProfile | null {
  if (!isAllowlistedProfileKey(profileKey)) return null;
  const profile = INTERNATIONAL_PROFILES[profileKey];
  if (version !== undefined && version !== profile.version) return null;
  return profile;
}

export function listAllowlistedProfiles(): readonly InternationalProfile[] {
  return Object.values(INTERNATIONAL_PROFILES);
}

export function profileKeyForJurisdiction(jurisdiction: string): ProfileKey | null {
  if (jurisdiction === "CN") return PROFILE_KEYS.cn;
  if (jurisdiction === "JP") return PROFILE_KEYS.jp;
  if (jurisdiction === "KR") return PROFILE_KEYS.kr;
  return null;
}

// ---------------------------------------------------------------------------
// Fee schedules and data-driven multi-currency official-fee estimator
// ---------------------------------------------------------------------------

export type FeeBasis = "flat" | "per_page_over" | "per_claim_over" | "per_claim" | "per_designated_state";

export type FeeScheduleItem = {
  code: string;
  label: string;
  basis: FeeBasis;
  amount: number;
  verifiedAmount?: number;
  threshold?: number;
  appliesWhen?: { ro?: string; isa?: string; jurisdiction?: string };
};

export type FeeSchedule = {
  scheduleId: string;
  version: string;
  currency: "CHF" | "EUR" | "CNY" | "JPY" | "KRW";
  decimals: number;
  effectiveFrom?: string;
  fx?: { rateToUsd: number; capturedAt: string };
  items: readonly FeeScheduleItem[];
};

export type FeeEstimateFacts = {
  pageCount?: number;
  claimCount?: number;
  independentClaimCount?: number;
  designatedStateCount?: number;
  verifiedEntityEvidence?: boolean;
  ro?: string;
  isa?: string;
  jurisdiction?: string;
};

export type FeeLine = {
  code: string;
  label: string;
  quantity: number;
  unitAmount: number;
  amount: number;
  verifiedUnitAmount: number;
  verifiedAmount: number;
};

export type FeeEstimate = {
  scheduleId: string;
  scheduleVersion: string;
  currency: string;
  decimals: number;
  effectiveFrom: string | null;
  tiers: {
    worstCase: { total: number; lines: FeeLine[] };
    verified: { total: number; lines: FeeLine[] };
  };
  verifiedEligible: boolean;
  defaultTier: "worstCase" | "verified";
  fx: {
    rateToUsd: number;
    capturedAt: string;
    worstCaseUsd: number;
    verifiedUsd: number;
  } | null;
  excludesAgentAndAttorneyFees: true;
  excludedFeeCategories: readonly ["agent_fees", "attorney_fees"];
  note: string;
};

export const DEFAULT_FEE_SCHEDULES: Readonly<Record<ProfileKey, FeeSchedule>> = {
  "pct-chapter-i-en": {
    scheduleId: "pct-fees-2026.1",
    version: "2026.1",
    currency: "CHF",
    decimals: 2,
    effectiveFrom: "2026-01-01",
    items: [
      { code: "transmittal_fee", label: "Transmittal fee", basis: "flat", amount: 150, verifiedAmount: 150 },
      { code: "international_filing_fee", label: "International filing fee", basis: "flat", amount: 1330, verifiedAmount: 133 },
      { code: "search_fee_isa_ep", label: "International search fee (ISA/EP)", basis: "flat", amount: 1845, verifiedAmount: 1845, appliesWhen: { isa: "ISA/EP" } },
      { code: "search_fee_isa_us", label: "International search fee (ISA/US)", basis: "flat", amount: 1940, verifiedAmount: 1940, appliesWhen: { isa: "ISA/US" } },
      { code: "search_fee_isa_in", label: "International search fee (ISA/IN)", basis: "flat", amount: 620, verifiedAmount: 620, appliesWhen: { isa: "ISA/IN" } },
      { code: "page_fee_over_30", label: "Page fee over 30 sheets", basis: "per_page_over", threshold: 30, amount: 15, verifiedAmount: 2 },
      { code: "electronic_filing_reduction", label: "Electronic filing reduction", basis: "flat", amount: -100, verifiedAmount: -100 },
    ],
  },
  epo: {
    scheduleId: "epo-fees-2026.1",
    version: "2026.1",
    currency: "EUR",
    decimals: 2,
    effectiveFrom: "2026-01-01",
    items: [
      { code: "filing_fee", label: "Filing fee (online)", basis: "flat", amount: 135, verifiedAmount: 135 },
      { code: "search_fee", label: "European search fee", basis: "flat", amount: 1520, verifiedAmount: 1520 },
      { code: "designation_fee", label: "Designation fee", basis: "flat", amount: 685, verifiedAmount: 685 },
      { code: "examination_fee", label: "Examination fee", basis: "flat", amount: 1915, verifiedAmount: 1915 },
      { code: "claims_fee_over_15", label: "Claims fee over 15 claims", basis: "per_claim_over", threshold: 15, amount: 275, verifiedAmount: 275 },
      { code: "page_fee_over_35", label: "Page fee over 35 pages", basis: "per_page_over", threshold: 35, amount: 17, verifiedAmount: 17 },
    ],
  },
  "cn-national-phase": {
    scheduleId: "cn-fees-2026.1",
    version: "2026.1",
    currency: "CNY",
    decimals: 2,
    effectiveFrom: "2026-01-01",
    items: [
      { code: "filing_fee", label: "Filing fee", basis: "flat", amount: 900, verifiedAmount: 135 },
      { code: "substantive_examination_fee", label: "Substantive examination fee", basis: "flat", amount: 2500, verifiedAmount: 375 },
      { code: "claim_fee_over_10", label: "Claims fee over 10 claims", basis: "per_claim_over", threshold: 10, amount: 150, verifiedAmount: 23 },
      { code: "page_fee_over_30", label: "Page fee over 30 pages", basis: "per_page_over", threshold: 30, amount: 50, verifiedAmount: 8 },
      { code: "publication_fee", label: "Publication printing fee", basis: "flat", amount: 50, verifiedAmount: 50 },
    ],
  },
  "jp-national-phase": {
    scheduleId: "jp-fees-2026.1",
    version: "2026.1",
    currency: "JPY",
    decimals: 0,
    effectiveFrom: "2026-01-01",
    items: [
      { code: "filing_fee", label: "Filing fee", basis: "flat", amount: 14000, verifiedAmount: 7000 },
      { code: "request_examination_fee", label: "Request for examination fee", basis: "flat", amount: 138000, verifiedAmount: 69000 },
      { code: "examination_claim_fee", label: "Examination claim fee", basis: "per_claim", amount: 4000, verifiedAmount: 2000 },
      { code: "page_fee_over_30", label: "Page fee over 30 pages", basis: "per_page_over", threshold: 30, amount: 1200, verifiedAmount: 600 },
    ],
  },
  "kr-national-phase": {
    scheduleId: "kr-fees-2026.1",
    version: "2026.1",
    currency: "KRW",
    decimals: 0,
    effectiveFrom: "2026-01-01",
    items: [
      { code: "filing_fee", label: "Filing fee", basis: "flat", amount: 46000, verifiedAmount: 23000 },
      { code: "examination_request_fee", label: "Examination request fee", basis: "flat", amount: 166000, verifiedAmount: 83000 },
      { code: "claim_fee_over_1", label: "Claim fee over 1 claim", basis: "per_claim_over", threshold: 1, amount: 51000, verifiedAmount: 25500 },
      { code: "registration_fee", label: "Registration fee (first year)", basis: "flat", amount: 20000, verifiedAmount: 10000 },
    ],
  },
};

function validateFeeSchedule(value: unknown): FeeSchedule {
  if (!isRecord(value)) throw new ProfileError(422, "invalid_fee_schedule", "Provide a valid local-currency fee schedule.");
  const schedule = value as unknown as FeeSchedule;
  if (!isNonEmptyString(schedule.scheduleId, 120) || !isNonEmptyString(schedule.version, 40)) {
    throw new ProfileError(422, "invalid_fee_schedule", "Fee schedule id and version are required.");
  }
  if (!["CHF", "EUR", "CNY", "JPY", "KRW"].includes(schedule.currency)) {
    throw new ProfileError(422, "invalid_fee_schedule", "Fee schedule currency must be a supported local currency.");
  }
  if (!Number.isInteger(schedule.decimals) || schedule.decimals < 0 || schedule.decimals > 4) {
    throw new ProfileError(422, "invalid_fee_schedule", "Fee schedule decimals are invalid.");
  }
  if (!Array.isArray(schedule.items) || schedule.items.length === 0) {
    throw new ProfileError(422, "invalid_fee_schedule", "Fee schedule items are required.");
  }
  for (const item of schedule.items) {
    if (!isRecord(item) || !isNonEmptyString(item.code, 80) || !isNonEmptyString(item.label, 200)
      || !["flat", "per_page_over", "per_claim_over", "per_claim", "per_designated_state"].includes(String(item.basis))
      || typeof item.amount !== "number" || !Number.isFinite(item.amount)) {
      throw new ProfileError(422, "invalid_fee_schedule", "Each fee schedule item must have a code, label, basis, and amount.");
    }
  }
  return schedule;
}

function roundCurrency(value: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round((value + Number.EPSILON) * factor) / factor;
}

export function estimateOfficialFees(
  scheduleInput: unknown,
  factsInput: unknown,
  options: { fx?: { rateToUsd: number; capturedAt: string } } = {},
): FeeEstimate {
  const schedule = validateFeeSchedule(scheduleInput);
  if (!isRecord(factsInput)) throw new ProfileError(422, "invalid_fee_facts", "Provide fee estimate facts.");
  const facts = factsInput as FeeEstimateFacts;
  const numeric = (value: unknown): number => {
    if (value === undefined || value === null) return 0;
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0) {
      throw new ProfileError(422, "invalid_fee_facts", "Fee facts must be non-negative numbers.");
    }
    return value;
  };
  const pageCount = numeric(facts.pageCount);
  const claimCount = numeric(facts.claimCount);
  const designatedStateCount = numeric(facts.designatedStateCount);
  const lines: FeeLine[] = [];
  for (const item of schedule.items) {
    if (item.appliesWhen) {
      if (item.appliesWhen.ro && item.appliesWhen.ro !== facts.ro) continue;
      if (item.appliesWhen.isa && item.appliesWhen.isa !== facts.isa) continue;
      if (item.appliesWhen.jurisdiction && item.appliesWhen.jurisdiction !== facts.jurisdiction) continue;
    }
    const threshold = typeof item.threshold === "number" ? item.threshold : 0;
    let quantity = 1;
    if (item.basis === "per_page_over") quantity = Math.max(0, pageCount - threshold);
    else if (item.basis === "per_claim_over") quantity = Math.max(0, claimCount - threshold);
    else if (item.basis === "per_claim") quantity = claimCount;
    else if (item.basis === "per_designated_state") quantity = designatedStateCount;
    if (item.basis !== "flat" && quantity === 0) continue;
    const verifiedUnitAmount = typeof item.verifiedAmount === "number" ? item.verifiedAmount : item.amount;
    lines.push({
      code: item.code,
      label: item.label,
      quantity,
      unitAmount: item.amount,
      amount: roundCurrency(item.amount * quantity, schedule.decimals),
      verifiedUnitAmount,
      verifiedAmount: roundCurrency(verifiedUnitAmount * quantity, schedule.decimals),
    });
  }
  if (lines.length === 0) {
    throw new ProfileError(422, "fee_schedule_no_applicable_items", "No fee schedule items apply to those facts.");
  }
  const worstCaseTotal = roundCurrency(lines.reduce((sum, line) => sum + line.amount, 0), schedule.decimals);
  const verifiedTotal = roundCurrency(lines.reduce((sum, line) => sum + line.verifiedAmount, 0), schedule.decimals);
  const verifiedEligible = facts.verifiedEntityEvidence === true;
  const effectiveFx = options.fx ?? schedule.fx ?? null;
  let fx: FeeEstimate["fx"] = null;
  if (effectiveFx !== null && effectiveFx !== undefined) {
    if (!isRecord(effectiveFx) || typeof effectiveFx.rateToUsd !== "number" || !Number.isFinite(effectiveFx.rateToUsd)
      || effectiveFx.rateToUsd <= 0 || !isNonEmptyString(effectiveFx.capturedAt, 80)
      || Number.isNaN(new Date(effectiveFx.capturedAt).getTime())) {
      throw new ProfileError(422, "invalid_fx_timestamp", "FX conversion requires a positive rate and ISO capturedAt timestamp.");
    }
    fx = {
      rateToUsd: effectiveFx.rateToUsd,
      capturedAt: effectiveFx.capturedAt,
      worstCaseUsd: roundCurrency(worstCaseTotal * effectiveFx.rateToUsd, 2),
      verifiedUsd: roundCurrency(verifiedTotal * effectiveFx.rateToUsd, 2),
    };
  }
  return {
    scheduleId: schedule.scheduleId,
    scheduleVersion: schedule.version,
    currency: schedule.currency,
    decimals: schedule.decimals,
    effectiveFrom: typeof schedule.effectiveFrom === "string" ? schedule.effectiveFrom : null,
    tiers: {
      worstCase: { total: worstCaseTotal, lines },
      verified: { total: verifiedTotal, lines },
    },
    verifiedEligible,
    defaultTier: verifiedEligible ? "verified" : "worstCase",
    fx,
    excludesAgentAndAttorneyFees: true,
    excludedFeeCategories: ["agent_fees", "attorney_fees"],
    note: "Official fees only. Agent and attorney fees are excluded.",
  };
}

// ---------------------------------------------------------------------------
// Canonical IR, segments and immutable Claim Variants
// ---------------------------------------------------------------------------

export type CanonicalClaim = {
  id: string;
  number: number;
  type: "independent" | "dependent";
  category?: string;
  text: string;
  dependsOn?: string[];
  elements?: Array<{ id: string; text: string }>;
  referenceSigns?: string[];
  multipleDependent?: boolean;
};

export type CanonicalIrSegment = {
  id: string;
  kind: "title" | "abstract" | "description" | "claim" | "drawing_caption";
  text: string;
  claimId?: string;
  figureId?: string;
};

export type CanonicalIrBaseline = {
  title: string;
  abstract: string;
  description: string;
  claims: CanonicalClaim[];
  segments?: CanonicalIrSegment[];
  drawings?: Array<{ figureId: string; caption: string; referenceSigns?: string[] }>;
};

export type DrawingPassThroughInput = {
  sheetId?: string;
  fileName: string;
  mediaType?: string;
  pdfaConformance: string;
  contentBase64: string;
  sha256?: string;
};

export type SequencePassThroughInput = {
  standard: string;
  fileName: string;
  mediaType?: string;
  contentBase64: string;
  sha256?: string;
};

export type CanonicalIr = {
  irRevisionId: string;
  irSha256?: string;
  sourceLanguage: string;
  filingRoute?: string;
  routeKind?: string;
  title: string;
  abstract: string;
  description: string;
  claims: CanonicalClaim[];
  segments?: CanonicalIrSegment[];
  drawings?: Array<{
    figureId: string;
    caption: string;
    referenceSigns?: string[];
    drawingArtifacts?: DrawingPassThroughInput[];
  }>;
  drawingArtifacts?: DrawingPassThroughInput[];
  referenceSigns?: string[];
  sequenceListing?: SequencePassThroughInput;
  applicants?: Array<{
    id?: string;
    name: string;
    residenceState?: string;
    residenceCountry?: string;
    isNaturalPerson?: boolean;
  }>;
  inventors?: Array<{
    name: string;
    residenceState?: string;
    residenceCountry?: string;
    locus?: string[];
  }>;
  internationalApplication?: {
    pctApplicationNumber?: string;
    internationalFilingDate?: string;
    ro?: string;
    isa?: string;
    publicationNumber?: string;
  };
  priorityDate?: string;
  filingDate?: string;
  filingBasis?: string;
  ffl?: {
    cnArt19?: "cleared" | "not_required" | "pending";
    evidenceSha256?: string;
  };
  asFiledBaseline?: CanonicalIrBaseline;
  entity?: {
    verifiedEntityEvidence?: boolean;
  };
};

function validateClaimArray(value: unknown): CanonicalClaim[] {
  if (!Array.isArray(value) || value.length === 0) {
    throw new ProfileError(422, "invalid_canonical_ir", "Canonical IR requires at least one claim.");
  }
  const claims: CanonicalClaim[] = [];
  const ids = new Set<string>();
  const numbers = new Set<number>();
  for (const entry of value) {
    if (!isRecord(entry) || !isNonEmptyString(entry.id, 80) || !isNonEmptyString(entry.text, 20000)
      || (entry.type !== "independent" && entry.type !== "dependent")
      || !Number.isInteger(entry.number) || (entry.number as number) < 1) {
      throw new ProfileError(422, "invalid_canonical_ir", "Each claim requires id, number, type, and text.");
    }
    if (ids.has(entry.id) || numbers.has(entry.number as number)) {
      throw new ProfileError(422, "invalid_canonical_ir", "Claim ids and numbers must be unique.");
    }
    ids.add(entry.id);
    numbers.add(entry.number as number);
    if (entry.dependsOn !== undefined && (!Array.isArray(entry.dependsOn) || entry.dependsOn.some((dep) => !isNonEmptyString(dep, 80)))) {
      throw new ProfileError(422, "invalid_canonical_ir", "Claim dependencies must be claim ids.");
    }
    if (entry.elements !== undefined) {
      if (!Array.isArray(entry.elements) || entry.elements.some((el) => !isRecord(el) || !isNonEmptyString(el.id, 80) || !isNonEmptyString(el.text, 20000))) {
        throw new ProfileError(422, "invalid_canonical_ir", "Claim elements must have id and text.");
      }
    }
    if (entry.referenceSigns !== undefined && (!Array.isArray(entry.referenceSigns) || entry.referenceSigns.some((sign) => !isNonEmptyString(sign, 40)))) {
      throw new ProfileError(422, "invalid_canonical_ir", "Claim reference signs must be strings.");
    }
    claims.push({
      id: entry.id,
      number: entry.number as number,
      type: entry.type,
      text: entry.text,
      ...(typeof entry.category === "string" ? { category: entry.category } : {}),
      ...(Array.isArray(entry.dependsOn) ? { dependsOn: entry.dependsOn as string[] } : {}),
      ...(Array.isArray(entry.elements) ? { elements: entry.elements as Array<{ id: string; text: string }> } : {}),
      ...(Array.isArray(entry.referenceSigns) ? { referenceSigns: entry.referenceSigns as string[] } : {}),
      ...(typeof entry.multipleDependent === "boolean" ? { multipleDependent: entry.multipleDependent } : {}),
    });
  }
  claims.sort((a, b) => a.number - b.number);
  return claims;
}

export function validateCanonicalClaims(value: unknown): CanonicalClaim[] {
  return validateClaimArray(value);
}

export function validateCanonicalIr(input: unknown): CanonicalIr {
  if (!isRecord(input) || !isNonEmptyString(input.irRevisionId, 160)
    || !isNonEmptyString(input.sourceLanguage, 20)
    || typeof input.title !== "string" || typeof input.abstract !== "string"
    || typeof input.description !== "string") {
    throw new ProfileError(422, "invalid_canonical_ir", "Canonical IR requires irRevisionId, sourceLanguage, title, abstract, description, and claims.");
  }
  const claims = validateClaimArray(input.claims);
  if (input.segments !== undefined) {
    if (!Array.isArray(input.segments) || input.segments.length === 0) {
      throw new ProfileError(422, "invalid_canonical_ir", "Provided segments must be a non-empty array.");
    }
    const seen = new Set<string>();
    for (const segment of input.segments) {
      if (!isRecord(segment) || !isNonEmptyString(segment.id, 120) || !isNonEmptyString(segment.kind, 40)
        || typeof segment.text !== "string" || segment.text.trim().length === 0) {
        throw new ProfileError(422, "invalid_canonical_ir", "Each segment requires id, kind, and non-empty text.");
      }
      if (seen.has(segment.id)) throw new ProfileError(422, "invalid_canonical_ir", "Segment ids must be unique.");
      seen.add(segment.id);
    }
  }
  return {
    ...(input as unknown as CanonicalIr),
    claims,
  };
}

export function canonicalIrHash(ir: CanonicalIr): string {
  const { irSha256: _ignored, ...rest } = ir;
  return hashCanonical(rest);
}

export function claimSetHash(claims: readonly CanonicalClaim[]): string {
  return hashCanonical(claims);
}

export function canonicalSegments(ir: CanonicalIr): CanonicalIrSegment[] {
  if (ir.segments && ir.segments.length > 0) {
    return ir.segments.map((segment) => ({
      id: segment.id,
      kind: segment.kind,
      text: segment.text,
      ...(segment.claimId ? { claimId: segment.claimId } : {}),
      ...(segment.figureId ? { figureId: segment.figureId } : {}),
    }));
  }
  const segments: CanonicalIrSegment[] = [
    { id: "SEG.TITLE", kind: "title", text: ir.title },
    { id: "SEG.ABSTRACT", kind: "abstract", text: ir.abstract },
  ];
  const paragraphs = ir.description.split(/\n\s*\n|\r\n\s*\r\n/).map((p) => p.trim()).filter((p) => p.length > 0);
  paragraphs.forEach((text, index) => {
    segments.push({ id: `SEG.DESC.${String(index + 1).padStart(4, "0")}`, kind: "description", text });
  });
  for (const claim of [...ir.claims].sort((a, b) => a.number - b.number)) {
    segments.push({
      id: `SEG.CLAIM.C${claim.number}`,
      kind: "claim",
      text: claim.text,
      claimId: claim.id,
    });
  }
  for (const drawing of [...(ir.drawings ?? [])].sort((a, b) => a.figureId.localeCompare(b.figureId))) {
    segments.push({
      id: `SEG.FIG.${drawing.figureId}`,
      kind: "drawing_caption",
      text: drawing.caption,
      figureId: drawing.figureId,
    });
  }
  return segments;
}

function normalizeVariantTokens(text: string): { words: string[]; refs: string[] } {
  let working = text.trim().replace(/^\s*(?:claim\s+)?\d+\s*[.):]?\s*/i, "");
  working = working
    .replace(/characteri[sz]ed in that/gi, " ")
    .replace(/dadurch gekennzeichnet,?\s*dass/gi, " ")
    .replace(/caract[ée]ris[ée] en ce que/gi, " ")
    .replace(/\bwherein\b|\bwhereby\b/gi, " ");
  const refs: string[] = [];
  working = working.replace(/\b(\d+[a-z]?)\b/gi, (_match, token: string) => {
    refs.push(token.toLowerCase());
    return " ";
  });
  const words = (working.toLowerCase().match(/[\p{L}]+/gu) ?? []).slice();
  words.sort();
  refs.sort();
  return { words, refs };
}

export type ClaimVariantClassification = {
  kind: "presentational" | "scope_changing";
  reasons: string[];
};

export function classifyClaimVariant(
  sourceClaims: readonly CanonicalClaim[],
  variantClaimsInput: readonly CanonicalClaim[],
): ClaimVariantClassification {
  const variantClaims = validateClaimArray(variantClaimsInput);
  const source = validateClaimArray(sourceClaims);
  const reasons: string[] = [];
  if (source.length !== variantClaims.length) {
    reasons.push("claim_count_changed");
    return { kind: "scope_changing", reasons };
  }
  for (let index = 0; index < source.length; index += 1) {
    const before = source[index];
    const after = variantClaims[index];
    if (before.number !== after.number || before.type !== after.type) {
      reasons.push(`claim_identity_changed:C${before.number}`);
      continue;
    }
    const beforeDeps = [...(before.dependsOn ?? [])].sort();
    const afterDeps = [...(after.dependsOn ?? [])].sort();
    if (canonicalJson(beforeDeps) !== canonicalJson(afterDeps)) reasons.push(`claim_dependency_changed:C${before.number}`);
    const beforeTokens = normalizeVariantTokens(before.text);
    const afterTokens = normalizeVariantTokens(after.text);
    if (canonicalJson(beforeTokens) !== canonicalJson(afterTokens)) reasons.push(`claim_text_changed:C${before.number}`);
    const beforeElements = before.elements ?? [];
    const afterElements = after.elements ?? [];
    if (beforeElements.length !== afterElements.length) {
      reasons.push(`claim_elements_changed:C${before.number}`);
    } else {
      for (let elementIndex = 0; elementIndex < beforeElements.length; elementIndex += 1) {
        const b = normalizeVariantTokens(beforeElements[elementIndex].text);
        const a = normalizeVariantTokens(afterElements[elementIndex].text);
        if (canonicalJson(b) !== canonicalJson(a)) reasons.push(`claim_element_changed:C${before.number}:${beforeElements[elementIndex].id}`);
      }
    }
  }
  return { kind: reasons.length === 0 ? "presentational" : "scope_changing", reasons };
}

// ---------------------------------------------------------------------------
// Profile Verification Records and gating
// ---------------------------------------------------------------------------

export type ProfileFflLocusRow = {
  rowId?: string;
  jurisdiction: "PCT" | "EP" | "CN" | "JP" | "KR";
  locus: string;
  category: "ffl" | "locus" | "secrecy" | "member_state" | "local_agent" | "residency";
  authority: string;
  finding: string;
  requirement: string;
  verified: boolean;
  verifiedAt: string;
  expiresAt: string;
  sourceUrl: string;
  sourceSha256: string;
  independentReviewer: string;
};

export type ProfileVerificationRecord = {
  verificationId: string;
  profileKey: string;
  profileVersion: string;
  status: "active" | "suspended" | "revoked";
  primarySources: Array<Record<string, unknown>>;
  researchNotes: string;
  ciGolden: { suiteVersion: string; fixtureSha256: string; passedAt: string };
  rules: { verifiedAt: string; expiresAt: string };
  fees: { scheduleId: string; verifiedAt: string; expiresAt: string };
  credentials: { verifiedAt: string; expiresAt: string };
  auditedEnablement: { by: string; at: string; reason: string };
  fflLocusRows: ProfileFflLocusRow[];
  createdAt: string;
};

export type ProfileGateReason = {
  code: string;
  profileKey?: string;
  profileVersion?: string;
  message: string;
  detail?: string;
};

export type ProfileGateResult = {
  ok: boolean;
  profileKey: string;
  profileVersion: string;
  enabled: boolean;
  verificationId: string | null;
  reasons: ProfileGateReason[];
  expiresAt: {
    rules: string | null;
    fees: string | null;
    credentials: string | null;
    earliest: string | null;
  };
};

const DAY_MS = 24 * 60 * 60 * 1000;
const MAX_FEE_VALIDITY_MS = 90 * DAY_MS;

function addUtcMonths(date: Date, months: number): Date {
  const target = new Date(date.getTime());
  const day = target.getUTCDate();
  target.setUTCDate(1);
  target.setUTCMonth(target.getUTCMonth() + months);
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target;
}

function exceedsTwelveMonths(verifiedMs: number, expiresMs: number): boolean {
  return expiresMs > addUtcMonths(new Date(verifiedMs), 12).getTime();
}

function timestampMs(value: unknown): number | null {
  if (typeof value !== "string") return null;
  const ms = new Date(value).getTime();
  return Number.isNaN(ms) ? null : ms;
}

export function requiredFflRowsSatisfied(profile: InternationalProfile, rows: readonly ProfileFflLocusRow[]): string[] {
  const missing: string[] = [];
  for (const required of profile.requiredFflRows) {
    const matches = rows.some((row) => {
      if (row.jurisdiction !== required.jurisdiction) return false;
      if (required.category && row.category !== required.category) return false;
      const haystack = `${row.authority} ${row.finding} ${row.requirement} ${row.locus}`.toLowerCase();
      return required.authorityIncludes.some((term) => haystack.includes(term.toLowerCase()));
    });
    if (!matches) missing.push(required.label);
  }
  return missing;
}

export function evaluateProfileGate(
  profile: InternationalProfile | null,
  enabled: boolean,
  verification: ProfileVerificationRecord | null,
  now: Date,
): ProfileGateResult {
  const nowMs = now.getTime();
  const reasons: ProfileGateReason[] = [];
  const key = profile?.profileKey ?? "unknown";
  const version = profile?.version ?? "unknown";
  if (!profile) {
    reasons.push({ code: "profile_not_allowlisted", message: "Profile is not on the strict allowlist." });
    return { ok: false, profileKey: key, profileVersion: version, enabled: false, verificationId: null, reasons, expiresAt: { rules: null, fees: null, credentials: null, earliest: null } };
  }
  if (!enabled) {
    reasons.push({ code: "profile_disabled", profileKey: key, profileVersion: version, message: "Profile is disabled by default until audited enablement." });
  }
  if (!verification) {
    reasons.push({ code: "profile_verification_missing", profileKey: key, profileVersion: version, message: "No Profile Verification Record exists." });
    return { ok: false, profileKey: key, profileVersion: version, enabled, verificationId: null, reasons, expiresAt: { rules: null, fees: null, credentials: null, earliest: null } };
  }
  if (verification.status !== "active") {
    reasons.push({ code: "profile_verification_inactive", profileKey: key, profileVersion: version, message: "Profile Verification Record is not active." });
  }
  if (!Array.isArray(verification.primarySources) || verification.primarySources.length === 0) {
    reasons.push({ code: "primary_sources_missing", profileKey: key, profileVersion: version, message: "Primary-source research is required." });
  } else {
    for (const source of verification.primarySources) {
      if (!isRecord(source) || !isNonEmptyString(source.sourceUrl, 2000) || !isNonEmptyString(source.checkedAt, 80)
        || typeof source.snapshotSha256 !== "string" || !/^[0-9a-f]{64}$/.test(source.snapshotSha256)) {
        reasons.push({ code: "primary_sources_invalid", profileKey: key, profileVersion: version, message: "Primary-source research entries require URL, checkedAt and SHA-256." });
        break;
      }
    }
  }
  if (!verification.ciGolden.suiteVersion || !/^[0-9a-f]{64}$/.test(verification.ciGolden.fixtureSha256)) {
    reasons.push({ code: "ci_golden_fixtures_missing", profileKey: key, profileVersion: version, message: "Passing CI golden fixtures are required." });
  } else {
    const passedAt = timestampMs(verification.ciGolden.passedAt);
    if (passedAt === null || passedAt > nowMs) {
      reasons.push({ code: "ci_golden_fixtures_missing", profileKey: key, profileVersion: version, message: "CI golden fixture pass timestamp is invalid." });
    }
  }
  if (!verification.auditedEnablement.by || !verification.auditedEnablement.reason || timestampMs(verification.auditedEnablement.at) === null) {
    reasons.push({ code: "audited_enablement_missing", profileKey: key, profileVersion: version, message: "Audited enablement is required." });
  }
  const rulesVerified = timestampMs(verification.rules.verifiedAt);
  const rulesExpires = timestampMs(verification.rules.expiresAt);
  if (rulesVerified === null || rulesExpires === null || rulesExpires <= rulesVerified || exceedsTwelveMonths(rulesVerified, rulesExpires)) {
    reasons.push({ code: "rules_expiry_ceiling_exceeded", profileKey: key, profileVersion: version, message: "Rules verification must be revalidated within 12 months." });
  } else if (rulesExpires <= nowMs) {
    reasons.push({ code: "rules_verification_expired", profileKey: key, profileVersion: version, message: "Rules/FFL verification has expired." });
  }
  const feeVerified = timestampMs(verification.fees.verifiedAt);
  const feeExpires = timestampMs(verification.fees.expiresAt);
  if (feeVerified === null || feeExpires === null || feeExpires <= feeVerified || feeExpires > feeVerified + MAX_FEE_VALIDITY_MS) {
    reasons.push({ code: "fee_expiry_ceiling_exceeded", profileKey: key, profileVersion: version, message: "Fee schedule verification must be revalidated within 90 days." });
  } else if (feeExpires <= nowMs) {
    reasons.push({ code: "fee_schedule_verification_expired", profileKey: key, profileVersion: version, message: "Fee schedule verification has expired." });
  }
  const credVerified = timestampMs(verification.credentials.verifiedAt);
  const credExpires = timestampMs(verification.credentials.expiresAt);
  if (credVerified === null || credExpires === null || credExpires <= credVerified || exceedsTwelveMonths(credVerified, credExpires)) {
    reasons.push({ code: "credentials_expiry_ceiling_exceeded", profileKey: key, profileVersion: version, message: "Credential verification must be revalidated within 12 months." });
  } else if (credExpires <= nowMs) {
    reasons.push({ code: "credentials_verification_expired", profileKey: key, profileVersion: version, message: "Credential verification has expired." });
  }
  const rows = Array.isArray(verification.fflLocusRows) ? verification.fflLocusRows : [];
  for (const missing of requiredFflRowsSatisfied(profile, rows)) {
    reasons.push({ code: "ffl_locus_missing", profileKey: key, profileVersion: version, message: "Required independently verified FFL/locus row is missing.", detail: missing });
  }
  for (const row of rows) {
    const verifiedAt = timestampMs(row.verifiedAt);
    const expiresAt = timestampMs(row.expiresAt);
    if (!row.independentReviewer || !isNonEmptyString(row.sourceUrl, 2000) || !/^[0-9a-f]{64}$/.test(row.sourceSha256)) {
      reasons.push({ code: "ffl_locus_unverified", profileKey: key, profileVersion: version, message: "FFL/locus row lacks independent public-source evidence.", detail: row.authority });
      continue;
    }
    if (!row.verified) {
      reasons.push({ code: "ffl_locus_unverified", profileKey: key, profileVersion: version, message: "FFL/locus row is not verified.", detail: row.authority });
      continue;
    }
    if (verifiedAt === null || expiresAt === null || expiresAt <= verifiedAt || exceedsTwelveMonths(verifiedAt, expiresAt)) {
      reasons.push({ code: "ffl_locus_expiry_ceiling_exceeded", profileKey: key, profileVersion: version, message: "FFL/locus row exceeds the 12-month revalidation ceiling.", detail: row.authority });
    } else if (expiresAt <= nowMs) {
      reasons.push({ code: "ffl_locus_expired", profileKey: key, profileVersion: version, message: "FFL/locus row has expired.", detail: row.authority });
    }
  }
  const expiries = [rulesExpires, feeExpires, credExpires, ...rows.map((row) => timestampMs(row.expiresAt)).filter((v): v is number => v !== null)]
    .filter((value) => value !== null);
  const earliest = expiries.length > 0 ? new Date(Math.min(...expiries)).toISOString() : null;
  return {
    ok: reasons.length === 0,
    profileKey: key,
    profileVersion: version,
    enabled,
    verificationId: verification.verificationId,
    reasons,
    expiresAt: {
      rules: rulesExpires === null ? null : new Date(rulesExpires).toISOString(),
      fees: feeExpires === null ? null : new Date(feeExpires).toISOString(),
      credentials: credExpires === null ? null : new Date(credExpires).toISOString(),
      earliest,
    },
  };
}

// ---------------------------------------------------------------------------
// PCT Chapter I English helpers
// ---------------------------------------------------------------------------

export type PctPairResult = { eligible: true; ro: PctRo; isa: PctIsa; rationale: string };

export function validatePctRoIsaPair(ro: unknown, isa: unknown): PctPairResult {
  if (!isNonEmptyString(ro, 20) || !isNonEmptyString(isa, 20)) {
    throw new ProfileError(422, "pct_ro_isa_requires_pinned_pair", "PCT Chapter I requires an explicitly pinned RO and ISA pair.");
  }
  if (!(PCT_RO_OPTIONS as readonly string[]).includes(ro) || !(PCT_ISA_OPTIONS as readonly string[]).includes(isa)) {
    throw new ProfileError(422, "pct_ro_isa_pair_ineligible", "RO/ISA pair is outside the allowlisted eligibility matrix.", { ro, isa });
  }
  const entry = PCT_RO_ISA_ELIGIBILITY_MATRIX[ro as PctRo][isa as PctIsa];
  if (!entry.eligible) {
    throw new ProfileError(409, "pct_ro_isa_pair_ineligible", entry.rationale, { ro, isa, rationale: entry.rationale });
  }
  return { eligible: true, ro: ro as PctRo, isa: isa as PctIsa, rationale: entry.rationale };
}

function parseIsoDate(value: string, label: string): Date {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) throw new ProfileError(422, "invalid_date", `${label} must be YYYY-MM-DD.`);
  const date = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(date.getTime()) || date.toISOString().slice(0, 10) !== value) {
    throw new ProfileError(422, "invalid_date", `${label} is not a valid calendar date.`);
  }
  return date;
}

export function addMonthsClamped(date: Date, months: number): Date {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const target = new Date(Date.UTC(year, month + months, 1));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target;
}

function isoDate(date: Date): string {
  return date.toISOString().slice(0, 10);
}

export type PctDeadline = {
  code: string;
  label: string;
  basis: string;
  date: string;
  ruleVersion: string;
};

export function computePctDeadlines(input: { filingDate: string; priorityDate?: string }): PctDeadline[] {
  const filing = parseIsoDate(input.filingDate, "filingDate");
  const priority = input.priorityDate ? parseIsoDate(input.priorityDate, "priorityDate") : filing;
  const ruleVersion = "pct-deadlines-2026.1";
  const isrByPriority = addMonthsClamped(priority, 16);
  const isrByFiling = addMonthsClamped(filing, 9);
  const isrDate = isrByPriority.getTime() >= isrByFiling.getTime() ? isrByPriority : isrByFiling;
  return [
    { code: "priority_period", label: "Priority application filing period (12 months)", basis: "priorityDate", date: isoDate(addMonthsClamped(priority, 12)), ruleVersion },
    { code: "isr_written_opinion", label: "International search report / written opinion transmittal readiness", basis: "max(priorityDate+16m, filingDate+9m)", date: isoDate(isrDate), ruleVersion },
    { code: "international_publication", label: "International publication (18 months from priority)", basis: "priorityDate", date: isoDate(addMonthsClamped(priority, 18)), ruleVersion },
    { code: "article_19_amendment", label: "Chapter I Article 19 amendment period", basis: "priorityDate", date: isoDate(addMonthsClamped(priority, 19)), ruleVersion },
    { code: "national_phase_entry_30m", label: "PCT Chapter I national-phase entry (30 months from priority)", basis: "priorityDate", date: isoDate(addMonthsClamped(priority, 30)), ruleVersion },
  ];
}

export type EpctChecklistItem = {
  id: string;
  title: string;
  required: boolean;
  manual: true;
  note: string;
};

export function buildEpctChecklist(input: {
  ro: string;
  isa: string;
  hasDrawings: boolean;
  hasSequenceListing: boolean;
}): EpctChecklistItem[] {
  return [
    { id: "epct_manual_account", title: "Sign in to WIPO ePCT manually", required: true, manual: true, note: "The platform never stores ePCT credentials and never submits to ePCT." },
    { id: "upload_ro_101", title: "Upload the PCT/RO/101 draft in ePCT", required: true, manual: true, note: "Review the prefilled draft and complete all applicant/inventor fields before submission." },
    { id: "upload_claims_description", title: "Upload Rules 6/8/11 DOCX artifacts", required: true, manual: true, note: "Confirm the claims, abstract and physical-requirements package match the canonical IR." },
    { id: "upload_drawings", title: "Upload Drawing IR PDF/A-1b drawings", required: input.hasDrawings, manual: true, note: "Pure-vector PDF/A-1b sheets pass through unchanged." },
    { id: "upload_sequence_listing", title: "Upload ST.26 sequence listing pass-through", required: input.hasSequenceListing, manual: true, note: "The ST.26 XML is passed through byte-for-byte with its hash." },
    { id: "pay_pct_fees", title: "Pay the PCT official fees in ePCT", required: true, manual: true, note: "Use the local-currency CHF fee estimate as a planning input only; agent fees are excluded." },
    { id: "pin_ro_isa", title: `Confirm pinned RO ${input.ro} and ISA ${input.isa}`, required: true, manual: true, note: "RO/ISA pair must remain within the eligibility matrix." },
    { id: "confirm_no_epct_credentials", title: "Confirm zero ePCT credentials stored by the platform", required: true, manual: true, note: "No access tokens, passwords, or submission automation exist in the platform." },
  ];
}

export function rejectEpctCredentials(input: unknown): void {
  const forbiddenKey = /^(?:epct|wipo).*(?:password|passwd|token|secret|credential|cookie|session)|^(?:epctCredentials|accessToken|refreshToken|password)$/i;
  const walk = (value: unknown, path: string): void => {
    if (Array.isArray(value)) {
      value.forEach((entry, index) => walk(entry, `${path}[${index}]`));
      return;
    }
    if (!isRecord(value)) return;
    for (const [key, child] of Object.entries(value)) {
      if (forbiddenKey.test(key)) {
        throw new ProfileError(422, "epct_credentials_forbidden", "ePCT credentials and tokens must never be supplied or stored.", { field: `${path}${path ? "." : ""}${key}` });
      }
      walk(child, `${path}${path ? "." : ""}${key}`);
    }
  };
  walk(input, "");
}

// Pass-through validators ----------------------------------------------------

export type NormalizedArtifact = {
  name: string;
  mediaType: string;
  role: string;
  content: Buffer;
  sha256: string;
  byteSize: number;
  passThrough: boolean;
  transformed: boolean;
};

function decodeBase64(value: unknown, label: string): Buffer {
  if (!isNonEmptyString(value) || value.length > 20_000_000) {
    throw new ProfileError(422, "invalid_artifact", `${label} requires base64 content.`);
  }
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(value)) throw new ProfileError(422, "invalid_artifact", `${label} base64 content is malformed.`);
  try {
    return Buffer.from(value, "base64");
  } catch {
    throw new ProfileError(422, "invalid_artifact", `${label} base64 content is malformed.`);
  }
}

export function validateDrawingPassThrough(
  input: unknown,
  options: { requiredForPdfa?: boolean } = {},
): NormalizedArtifact[] {
  if (!Array.isArray(input)) throw new ProfileError(422, "invalid_drawing_artifact", "Drawing IR pass-through artifacts must be an array.");
  const artifacts: NormalizedArtifact[] = [];
  input.forEach((entry, index) => {
    if (!isRecord(entry)) throw new ProfileError(422, "invalid_drawing_artifact", "Drawing IR artifact must be an object.");
    if (!isNonEmptyString(entry.fileName, 255) || !isNonEmptyString(entry.contentBase64, 20_000_000)) {
      throw new ProfileError(422, "invalid_drawing_artifact", "Drawing IR artifact requires fileName and contentBase64.");
    }
    const conformance = typeof entry.pdfaConformance === "string" ? entry.pdfaConformance.trim() : "";
    if (conformance !== "PDF/A-1b") {
      throw new ProfileError(422, "drawing_pdfa1b_required", "Drawing pass-through requires PDF/A-1b (never PDF/A-2b or PDF/A-3b).", { index, conformance });
    }
    const mediaType = typeof entry.mediaType === "string" && entry.mediaType.trim() ? entry.mediaType.trim() : "application/pdf";
    if (mediaType !== "application/pdf") throw new ProfileError(422, "drawing_pdfa1b_required", "Drawing pass-through media type must be application/pdf.");
    const content = decodeBase64(entry.contentBase64, "drawing");
    if (content.length < 8 || content.subarray(0, 8).toString("latin1") !== "%PDF-1.4") {
      throw new ProfileError(422, "drawing_pdfa1b_required", "Drawing PDF must be a PDF 1.4 / PDF/A-1b document.");
    }
    const body = content.toString("latin1");
    if (!/pdfaid:part\s*=\s*["']1["']/.test(body) || !/pdfaid:conformance\s*=\s*["']B["']/i.test(body)) {
      throw new ProfileError(422, "drawing_pdfa1b_required", "Drawing PDF lacks PDF/A-1b XMP identification.");
    }
    const computed = sha256Hex(content);
    if (typeof entry.sha256 === "string" && entry.sha256 !== computed) {
      throw new ProfileError(422, "artifact_hash_mismatch", "Drawing pass-through hash does not match its content.");
    }
    if (options.requiredForPdfa === true && content.length === 0) {
      throw new ProfileError(422, "drawing_pdfa1b_required", "Drawing PDF is empty.");
    }
    artifacts.push({
      name: `drawings/${entry.fileName.trim()}`,
      mediaType,
      role: "drawing-ir-pdfa1b",
      content,
      sha256: computed,
      byteSize: content.length,
      passThrough: true,
      transformed: false,
    });
  });
  return artifacts;
}

export function validateSt26PassThrough(input: unknown): NormalizedArtifact | null {
  if (input === undefined || input === null) return null;
  if (!isRecord(input)) throw new ProfileError(422, "invalid_st26_artifact", "ST.26 sequence listing must be an object.");
  if (input.standard !== "ST.26") {
    throw new ProfileError(422, "st26_standard_required", "Sequence listing pass-through requires an ST.26 declaration.");
  }
  if (!isNonEmptyString(input.fileName, 255) || !/\.xml$/i.test(input.fileName.trim())) {
    throw new ProfileError(422, "invalid_st26_artifact", "ST.26 sequence listing requires an .xml fileName.");
  }
  const content = decodeBase64(input.contentBase64, "sequence listing");
  const text = content.toString("utf8");
  if (!/^\s*<\?xml/i.test(text) || !/<SequenceListing\b/i.test(text) || !/ST\.26/i.test(text)) {
    throw new ProfileError(422, "st26_standard_required", "ST.26 sequence listing XML is malformed or does not declare ST.26.");
  }
  const computed = sha256Hex(content);
  if (typeof input.sha256 === "string" && input.sha256 !== computed) {
    throw new ProfileError(422, "artifact_hash_mismatch", "ST.26 pass-through hash does not match its content.");
  }
  return {
    name: `sequence-listing/${input.fileName.trim()}`,
    mediaType: typeof input.mediaType === "string" && input.mediaType.trim() ? input.mediaType.trim() : "application/xml",
    role: "st26-sequence-listing",
    content,
    sha256: computed,
    byteSize: content.length,
    passThrough: true,
    transformed: false,
  };
}

export function artifactDescriptor(artifact: NormalizedArtifact) {
  return {
    name: artifact.name,
    mediaType: artifact.mediaType,
    role: artifact.role,
    sha256: artifact.sha256,
    byteSize: artifact.byteSize,
    passThrough: artifact.passThrough,
    transformed: artifact.transformed,
  };
}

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

export function estimatePageCount(ir: CanonicalIr): number {
  const text = [ir.title, ir.abstract, ir.description, ...ir.claims.map((claim) => claim.text)].join("\n");
  return Math.max(1, Math.ceil(text.length / 2400));
}

export type ResidencyDisclosure = {
  usOnlyProcessing: true;
  crossBorderDisclosureRequiredFor: readonly ["IN", "EU"];
  crossBorderDisclosureAcknowledged: boolean;
  residenceJurisdiction: string | null;
  statement: string;
};

export type PctPackageBuildInput = {
  ir: CanonicalIr;
  profile: InternationalProfile;
  ro: string;
  isa: string;
  verificationId: string;
  feeSchedule: FeeSchedule;
  drawings?: readonly DrawingPassThroughInput[];
  sequenceListing?: SequencePassThroughInput | null;
  pageCount?: number;
  entityVerified?: boolean;
  userId?: string;
  residencyDisclosure?: ResidencyDisclosure;
};

export type PackageBuild = {
  profileKey: string;
  profileVersion: string;
  routeKind: string;
  language: string | null;
  irRevisionId: string;
  irSha256: string;
  artifacts: NormalizedArtifact[];
  artifactDescriptors: ReturnType<typeof artifactDescriptor>[];
  manifest: Record<string, unknown>;
  manifestSha256: string;
  feeEstimate: FeeEstimate;
};

export function buildPctChapterIPackage(input: PctPackageBuildInput): PackageBuild {
  if (input.profile.profileKey !== PROFILE_KEYS.pct || input.profile.kind !== "pct") {
    throw new ProfileError(422, "profile_mismatch", "PCT package requires the pct-chapter-i-en profile.");
  }
  const ir = validateCanonicalIr(input.ir);
  if (ir.sourceLanguage.toLowerCase() !== "en") {
    throw new ProfileError(422, "pct_english_source_required", "PCT Chapter I profile accepts English canonical IR only.");
  }
  const pair = validatePctRoIsaPair(input.ro, input.isa);
  const drawings = validateDrawingPassThrough(input.drawings ?? []);
  if ((ir.drawings?.length ?? 0) > 0 && drawings.length === 0) {
    throw new ProfileError(422, "drawing_ir_pass_through_required", "PCT package requires Drawing IR PDF/A-1b pass-through for every drawing.");
  }
  const sequence = validateSt26PassThrough(input.sequenceListing ?? null);
  const irHash = canonicalIrHash(ir);
  const feeEstimate = estimateOfficialFees(input.feeSchedule, {
    pageCount: input.pageCount ?? estimatePageCount(ir),
    claimCount: ir.claims.length,
    independentClaimCount: ir.claims.filter((claim) => claim.type === "independent").length,
    verifiedEntityEvidence: input.entityVerified === true,
    ro: pair.ro,
    isa: pair.isa,
  });
  const filingDate = ir.internationalApplication?.internationalFilingDate ?? ir.filingDate;
  if (!isNonEmptyString(filingDate, 10)) {
    throw new ProfileError(422, "pct_dates_required", "PCT package requires an international filing date.");
  }
  const deadlines = computePctDeadlines({ filingDate, priorityDate: ir.priorityDate });
  const checklist = buildEpctChecklist({
    ro: pair.ro,
    isa: pair.isa,
    hasDrawings: (ir.drawings?.length ?? 0) > 0,
    hasSequenceListing: sequence !== null,
  });
  const ro101 = {
    form: "PCT/RO/101",
    title: "Draft Request for an International Patent Application (PCT Chapter I)",
    applicantTitle: ir.title,
    ro: pair.ro,
    isa: pair.isa,
    receivingOffice: pair.ro.replace("RO/", ""),
    internationalSearchAuthority: pair.isa.replace("ISA/", ""),
    language: "en",
    inventors: ir.inventors ?? [],
    applicants: ir.applicants ?? [],
    claimCount: ir.claims.length,
    priorityDate: ir.priorityDate ?? null,
    filingDate,
    internationalApplication: ir.internationalApplication ?? null,
    signatureBlock: "blank — human signature required in ePCT",
    epctCredentialsStored: false,
    epctSubmissionAutomated: false,
  };
  const claimParagraphs = ir.claims.map((claim) => `${claim.number}. ${claim.text}`);
  const artifacts: NormalizedArtifact[] = [
    jsonArtifact("pct-ro-101-draft.json", "pct-ro-101-draft", ro101),
    docxArtifact("pct-rule-6-claims.docx", "pct-rule-6-claims-docx", {
      title: "Claims (PCT Rule 6)",
      paragraphs: claimParagraphs,
    }),
    docxArtifact("pct-rule-8-abstract.docx", "pct-rule-8-abstract-docx", {
      title: "Abstract (PCT Rule 8)",
      paragraphs: [ir.abstract],
    }),
    docxArtifact("pct-rule-11-physical.docx", "pct-rule-11-physical-docx", {
      title: "Physical Requirements (PCT Rule 11) — Checklist",
      paragraphs: [
        "Format: A4 portrait (210 x 297 mm).",
        "Margins: minimum margins per PCT Rule 11.6.",
        "Language: English only for this profile.",
        "Claims: consecutively numbered; Rule 6 claims included in the separate DOCX.",
        "Abstract: Rule 8 abstract included in the separate DOCX.",
        "Drawings: pass-through PDF/A-1b Drawing IR sheets only.",
        "Sequence listing: ST.26 XML pass-through only when present.",
        "Signature: blank; the applicant signs and files manually through ePCT.",
      ],
    }),
    ...drawings,
  ];
  if (sequence) artifacts.push(sequence);
  artifacts.push(jsonArtifact("pct-fee-estimate.json", "fee-estimate", feeEstimate));
  artifacts.push(jsonArtifact("pct-deadlines.json", "pct-deadlines", { ruleVersion: deadlines[0]?.ruleVersion ?? "pct-deadlines-2026.1", deadlines }));
  artifacts.push(jsonArtifact("epct-checklist.json", "epct-checklist", {
    checklist,
    epctCredentialsAllowed: false,
    epctSubmissionAutomated: false,
    manualSubmissionOnly: true,
  }));
  const descriptors = artifacts.map(artifactDescriptor);
  const residencyDisclosure: ResidencyDisclosure = input.residencyDisclosure ?? {
    usOnlyProcessing: true,
    crossBorderDisclosureRequiredFor: ["IN", "EU"],
    crossBorderDisclosureAcknowledged: true,
    residenceJurisdiction: null,
    statement: input.profile.residencyDisclosure,
  };
  const manifest: Record<string, unknown> = {
    manifestVersion: "profile-package-manifest.v1",
    profileKey: input.profile.profileKey,
    profileVersion: input.profile.version,
    jurisdiction: input.profile.jurisdiction,
    kind: input.profile.kind,
    routeKind: "pct_chapter_i",
    language: "en",
    chapter: "I",
    ro: pair.ro,
    isa: pair.isa,
    roIsaEligibility: pair.rationale,
    irRevisionId: ir.irRevisionId,
    irSha256: irHash,
    verificationId: input.verificationId,
    rulePackVersion: "pct-chapter-i-rules-2026.1",
    rendererVersion: "profile-docx-v1",
    feeScheduleId: feeEstimate.scheduleId,
    feeScheduleVersion: feeEstimate.scheduleVersion,
    feeEstimate,
    deadlines,
    epctChecklist: checklist,
    epctCredentialsStored: false,
    epctSubmissionAutomated: false,
    zeroAutonomousFiling: true,
    signatures: "blank",
    residencyDisclosure,
    artifacts: descriptors,
    createdForUserId: input.userId ?? null,
  };
  const manifestSha256 = hashCanonical(manifest);
  return {
    profileKey: input.profile.profileKey,
    profileVersion: input.profile.version,
    routeKind: "pct_chapter_i",
    language: "en",
    irRevisionId: ir.irRevisionId,
    irSha256: irHash,
    artifacts,
    artifactDescriptors: descriptors,
    manifest,
    manifestSha256,
    feeEstimate,
  };
}

// ---------------------------------------------------------------------------
// Database operations: shared base + PCT/profile engine
// ---------------------------------------------------------------------------

export type ProfileOptions = { now?: () => Date; operatorPool?: Pool };
export type ProfileActor = { context: TenantContext; identity: UserIdentity & { id: string } };

type MatterRow = { matterId: string; tenantId: string; title: string; ownerUserId: string };

function mapVerification(row: Record<string, unknown>, rows: ProfileFflLocusRow[]): ProfileVerificationRecord {
  return {
    verificationId: row.verification_id as string,
    profileKey: row.profile_key as string,
    profileVersion: row.profile_version as string,
    status: row.status as ProfileVerificationRecord["status"],
    primarySources: Array.isArray(row.primary_sources) ? row.primary_sources as Array<Record<string, unknown>> : [],
    researchNotes: row.research_notes as string,
    ciGolden: {
      suiteVersion: row.ci_golden_suite_version as string,
      fixtureSha256: row.ci_golden_fixture_sha256 as string,
      passedAt: new Date(row.ci_golden_passed_at as string | Date).toISOString(),
    },
    rules: {
      verifiedAt: new Date(row.rules_verified_at as string | Date).toISOString(),
      expiresAt: new Date(row.rules_expires_at as string | Date).toISOString(),
    },
    fees: {
      scheduleId: row.fee_schedule_id as string,
      verifiedAt: new Date(row.fee_verified_at as string | Date).toISOString(),
      expiresAt: new Date(row.fee_expires_at as string | Date).toISOString(),
    },
    credentials: {
      verifiedAt: new Date(row.credentials_verified_at as string | Date).toISOString(),
      expiresAt: new Date(row.credentials_expires_at as string | Date).toISOString(),
    },
    auditedEnablement: {
      by: row.audited_enablement_by as string,
      at: new Date(row.audited_enablement_at as string | Date).toISOString(),
      reason: row.audited_enablement_reason as string,
    },
    fflLocusRows: rows,
    createdAt: new Date(row.created_at as string | Date).toISOString(),
  };
}

function mapFflRow(row: Record<string, unknown>): ProfileFflLocusRow {
  return {
    rowId: row.row_id as string,
    jurisdiction: row.jurisdiction as ProfileFflLocusRow["jurisdiction"],
    locus: row.locus as string,
    category: row.category as ProfileFflLocusRow["category"],
    authority: row.authority as string,
    finding: row.finding as string,
    requirement: row.requirement as string,
    verified: row.verified as boolean,
    verifiedAt: new Date(row.verified_at as string | Date).toISOString(),
    expiresAt: new Date(row.expires_at as string | Date).toISOString(),
    sourceUrl: row.source_url as string,
    sourceSha256: row.source_sha256 as string,
    independentReviewer: row.independent_reviewer as string,
  };
}

async function loadVerificationById(client: PoolClient, verificationId: string): Promise<ProfileVerificationRecord | null> {
  const record = await client.query("SELECT * FROM patent.profile_verification_records WHERE verification_id = $1", [verificationId]);
  if (!record.rows[0]) return null;
  const rows = await client.query(
    "SELECT * FROM patent.profile_ffl_locus_rows WHERE verification_id = $1 ORDER BY jurisdiction, category, row_id",
    [verificationId],
  );
  return mapVerification(record.rows[0], rows.rows.map(mapFflRow));
}

async function loadLatestVerification(client: PoolClient, profileKey: string, profileVersion: string): Promise<ProfileVerificationRecord | null> {
  const record = await client.query(
    `SELECT * FROM patent.profile_verification_records
      WHERE profile_key = $1 AND profile_version = $2
      ORDER BY created_at DESC, verification_id DESC LIMIT 1`,
    [profileKey, profileVersion],
  );
  if (!record.rows[0]) return null;
  return loadVerificationById(client, record.rows[0].verification_id as string);
}

function auditForActor(
  client: PoolClient,
  actor: ProfileActor,
  matterTenantId: string,
  event: {
    matterId?: string | null;
    eventType: string;
    subjectId?: string | null;
    reason?: string | null;
    details?: Record<string, unknown>;
    createdAt: Date;
  },
): Promise<void> | null {
  if (actor.context.tenantId !== matterTenantId) return null;
  return recordAudit(client, {
    tenantId: matterTenantId,
    matterId: event.matterId ?? null,
    actorUserId: actor.context.userId,
    eventType: event.eventType,
    subjectId: event.subjectId ?? null,
    reason: event.reason ?? null,
    details: event.details ?? {},
    createdAt: event.createdAt,
  });
}

export function createProfileBase(pool: Pool, readIdentity: ReadIdentity, options: ProfileOptions = {}) {
  const now = options.now ?? (() => new Date());
  const operatorPool = options.operatorPool ?? pool;

  async function actorContext(): Promise<ProfileActor> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      throw new ProfileError(503, "profiles_unavailable", "International profiles are temporarily unavailable.");
    }
    if (!identity) throw new ProfileError(401, "authentication_required", "Sign in with a verified account to continue.");
    if (!requireVerifiedIdentity(identity)) throw new ProfileError(403, "email_verification_required", "Verify your email to continue.");
    let context: TenantContext;
    try {
      context = await provisionContext(pool, identity, now());
    } catch {
      throw new ProfileError(503, "profiles_unavailable", "International profiles are temporarily unavailable.");
    }
    return { context, identity: identity as UserIdentity & { id: string } };
  }

  async function withActor<T>(run: (client: PoolClient, actor: ProfileActor, at: Date) => Promise<T>): Promise<T> {
    const actor = await actorContext();
    const at = now();
    return withTenantContext(pool, { tenantId: actor.context.tenantId, userId: actor.context.userId, now: at }, (client) => run(client, actor, at));
  }

  async function withOperatorActor<T>(run: (client: PoolClient, actor: ProfileActor, at: Date) => Promise<T>): Promise<T> {
    const actor = await actorContext();
    if (actor.context.tenantKind !== "firm") {
      throw new ProfileError(403, "platform_operator_required", "Only firm operator contexts may manage global profile verification.");
    }
    const at = now();
    return withTenantContext(operatorPool, { tenantId: actor.context.tenantId, userId: actor.context.userId, now: at }, (client) => run(client, actor, at));
  }

  async function profileRow(client: PoolClient, profileKey: string, profileVersion: string) {
    const result = await client.query(
      "SELECT profile_key, profile_version, jurisdiction, profile_kind, definition, enabled FROM patent.international_profiles WHERE profile_key = $1 AND profile_version = $2",
      [profileKey, profileVersion],
    );
    return result.rows[0] ?? null;
  }

  async function resolveProfile(client: PoolClient, profileKeyInput: unknown, profileVersionInput?: unknown): Promise<{ profile: InternationalProfile; enabled: boolean }> {
    const profile = getAllowlistedProfile(profileKeyInput, profileVersionInput ?? PROFILE_VERSION);
    if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "Profile is not on the strict versioned allowlist.");
    const row = await profileRow(client, profile.profileKey, profile.version);
    if (!row) throw new ProfileError(422, "profile_not_allowlisted", "Profile is not seeded in the allowlist catalog.");
    return { profile, enabled: row.enabled === true };
  }

  async function evaluateTargetGate(
    client: PoolClient,
    profileKey: unknown,
    profileVersion: unknown,
    routeKind: string,
    at: Date,
  ): Promise<{ profile: InternationalProfile; verification: ProfileVerificationRecord; gate: ProfileGateResult }> {
    const { profile, enabled } = await resolveProfile(client, profileKey, profileVersion);
    if (!profile.routes.includes(routeKind as ProfileRouteKind)) {
      throw new ProfileError(409, "profile_hard_stop", `Route ${routeKind} is not allowlisted for ${profile.profileKey}.`, {
        profileKey: profile.profileKey,
        profileVersion: profile.version,
        reasons: [{
          code: "profile_route_not_allowlisted",
          profileKey: profile.profileKey,
          profileVersion: profile.version,
          message: `Route ${routeKind} is outside the strict profile allowlist.`,
        }],
      });
    }
    const verification = await loadLatestVerification(client, profile.profileKey, profile.version);
    const gate = evaluateProfileGate(profile, enabled, verification, at);
    if (!gate.ok || !verification) {
      throw new ProfileError(409, "profile_hard_stop", "This international route is unverified, unsupported, or expired and is under a matter-wide hard-stop.", {
        profileKey: profile.profileKey,
        profileVersion: profile.version,
        reasons: gate.reasons,
      });
    }
    return { profile, verification, gate };
  }

  async function getMatter(client: PoolClient, matterId: string): Promise<MatterRow> {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(matterId)) {
      throw new ProfileError(404, "matter_not_found", "Matter not found.");
    }
    const result = await client.query(
      "SELECT matter_id, tenant_id, title, owner_user_id FROM patent.matters WHERE matter_id = $1",
      [matterId],
    );
    const row = result.rows[0];
    if (!row) throw new ProfileError(404, "matter_not_found", "Matter not found.");
    return {
      matterId: row.matter_id as string,
      tenantId: row.tenant_id as string,
      title: row.title as string,
      ownerUserId: row.owner_user_id as string,
    };
  }

  async function invalidatedPackageIds(client: PoolClient, matterId: string): Promise<Set<string>> {
    const result = await client.query(
      "SELECT DISTINCT package_id FROM patent.profile_package_events WHERE matter_id = $1 AND event_type = 'invalidated'",
      [matterId],
    );
    return new Set(result.rows.map((row) => row.package_id as string));
  }

  async function invalidateMatterPackages(
    client: PoolClient,
    actor: ProfileActor,
    matter: MatterRow,
    reason: string,
    details: Record<string, unknown>,
    at: Date,
  ): Promise<string[]> {
    const packages = await client.query<{ package_id: string }>(
      "SELECT package_id FROM patent.profile_packages WHERE matter_id = $1 ORDER BY created_at, package_id",
      [matter.matterId],
    );
    const already = await invalidatedPackageIds(client, matter.matterId);
    const invalidated: string[] = [];
    for (const row of packages.rows) {
      if (already.has(row.package_id)) continue;
      await client.query(
        `INSERT INTO patent.profile_package_events
           (event_id, tenant_id, matter_id, package_id, event_type, actor_user_id, reason, details, created_at)
         VALUES ($1, $2, $3, $4, 'invalidated', $5, $6, $7, $8)`,
        [randomUUID(), matter.tenantId, matter.matterId, row.package_id, actor.context.userId, reason, JSON.stringify(details), at.toISOString()],
      );
      invalidated.push(row.package_id);
    }
    const handoffs = await client.query<{ handoff_id: string }>(
      `SELECT handoff_id FROM patent.profile_translation_handoffs
        WHERE matter_id = $1 AND status IN ('ready_for_local_agent_handoff', 'translation_received')`,
      [matter.matterId],
    );
    for (const handoff of handoffs.rows) {
      await client.query(
        "UPDATE patent.profile_translation_handoffs SET status = 'invalidated' WHERE handoff_id = $1",
        [handoff.handoff_id],
      );
      await client.query(
        `INSERT INTO patent.profile_handoff_events
           (event_id, tenant_id, matter_id, handoff_id, event_type, actor_user_id, details, created_at)
         VALUES ($1, $2, $3, $4, 'invalidated', $5, $6, $7)`,
        [randomUUID(), matter.tenantId, matter.matterId, handoff.handoff_id, actor.context.userId, JSON.stringify(details), at.toISOString()],
      );
    }
    const audit = auditForActor(client, actor, matter.tenantId, {
      matterId: matter.matterId,
      eventType: "profile_packages_invalidated",
      reason,
      details: { ...details, invalidatedPackageIds: invalidated },
      createdAt: at,
    });
    if (audit) await audit;
    return invalidated;
  }

  async function evaluateMatterGateInternal(
    client: PoolClient,
    actor: ProfileActor,
    matter: MatterRow,
    at: Date,
  ): Promise<{ blocked: boolean; reasons: ProfileGateReason[]; invalidatedPackageIds: string[] }> {
    const routes = await client.query(
      `SELECT DISTINCT profile_key, profile_version, route_kind FROM patent.profile_route_selections WHERE matter_id = $1`,
      [matter.matterId],
    );
    const packages = await client.query(
      "SELECT DISTINCT profile_key, profile_version, route_kind, verification_id FROM patent.profile_packages WHERE matter_id = $1",
      [matter.matterId],
    );
    const combinations = new Map<string, { profileKey: string; profileVersion: string; routeKind: string; verificationId?: string }>();
    for (const row of routes.rows) {
      combinations.set(`${row.profile_key}@${row.profile_version}:${row.route_kind}`, {
        profileKey: row.profile_key as string,
        profileVersion: row.profile_version as string,
        routeKind: row.route_kind as string,
      });
    }
    for (const row of packages.rows) {
      combinations.set(`${row.profile_key}@${row.profile_version}:${row.route_kind}`, {
        profileKey: row.profile_key as string,
        profileVersion: row.profile_version as string,
        routeKind: row.route_kind as string,
        verificationId: row.verification_id as string,
      });
    }
    const reasons: ProfileGateReason[] = [];
    for (const combo of combinations.values()) {
      const profile = getAllowlistedProfile(combo.profileKey, combo.profileVersion);
      const row = await profileRow(client, combo.profileKey, combo.profileVersion);
      const enabled = row?.enabled === true;
      const verification = await loadLatestVerification(client, combo.profileKey, combo.profileVersion);
      const gate = evaluateProfileGate(profile, enabled, verification, at);
      if (!gate.ok) {
        for (const reason of gate.reasons) {
          if (!reasons.some((existing) => existing.code === reason.code && existing.detail === reason.detail)) reasons.push(reason);
        }
      }
      if (combo.verificationId) {
        const packageVerification = await loadVerificationById(client, combo.verificationId);
        const packageGate = evaluateProfileGate(profile, enabled, packageVerification, at);
        if (!packageGate.ok) {
          for (const reason of packageGate.reasons) {
            const prefixed = { ...reason, code: reason.code, message: reason.message };
            if (!reasons.some((existing) => existing.code === prefixed.code && existing.detail === prefixed.detail)) reasons.push(prefixed);
          }
        }
      }
    }
    if (reasons.length === 0) return { blocked: false, reasons: [], invalidatedPackageIds: [] };
    const invalidated = await invalidateMatterPackages(
      client,
      actor,
      matter,
      "profile_hard_stop",
      { reasons: reasons.map((reason) => ({ code: reason.code, profileKey: reason.profileKey ?? null })) },
      at,
    );
    return { blocked: true, reasons, invalidatedPackageIds: invalidated };
  }

  async function ensureTargetGate(
    client: PoolClient,
    actor: ProfileActor,
    matter: MatterRow,
    profileKey: unknown,
    profileVersion: unknown,
    routeKind: string,
    at: Date,
  ) {
    try {
      return await evaluateTargetGate(client, profileKey, profileVersion, routeKind, at);
    } catch (error) {
      if (error instanceof ProfileError && error.code === "profile_hard_stop") {
        await invalidateMatterPackages(client, actor, matter, "profile_hard_stop", { profileKey, profileVersion, routeKind }, at);
      }
      throw error;
    }
  }

  async function ensureMatterNotBlocked(client: PoolClient, actor: ProfileActor, matter: MatterRow, at: Date): Promise<void> {
    const gate = await evaluateMatterGateInternal(client, actor, matter, at);
    if (gate.blocked) {
      throw new ProfileError(409, "profile_hard_stop", "This matter is under a profile hard-stop because an active route is unverified, unsupported, or expired.", {
        reasons: gate.reasons,
        invalidatedPackageIds: gate.invalidatedPackageIds,
      });
    }
  }

  async function storeIrInternal(
    client: PoolClient,
    actor: ProfileActor,
    matter: MatterRow,
    irInput: unknown,
    at: Date,
    filingRouteOverride?: string | null,
  ): Promise<{ ir: CanonicalIr; irSha256: string; snapshotId: string }> {
    const ir = validateCanonicalIr(irInput);
    const irSha256 = canonicalIrHash(ir);
    const existing = await client.query<{ snapshot_id: string }>(
      "SELECT snapshot_id FROM patent.profile_ir_snapshots WHERE tenant_id = $1 AND matter_id = $2 AND ir_sha256 = $3",
      [matter.tenantId, matter.matterId, irSha256],
    );
    let snapshotId = existing.rows[0]?.snapshot_id;
    if (!snapshotId) {
      snapshotId = randomUUID();
      const sourceLanguage = ir.sourceLanguage === "zh-CN" || ir.sourceLanguage === "zh" ? ir.sourceLanguage : ir.sourceLanguage;
      await client.query(
        `INSERT INTO patent.profile_ir_snapshots
           (snapshot_id, tenant_id, matter_id, ir_revision_id, ir_sha256, source_language, filing_route, canonical_ir, created_by_user_id, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)`,
        [
          snapshotId, matter.tenantId, matter.matterId, ir.irRevisionId, irSha256, sourceLanguage,
          filingRouteOverride ?? ir.filingRoute ?? ir.routeKind ?? null, JSON.stringify(ir), actor.context.userId, at.toISOString(),
        ],
      );
      const audit = auditForActor(client, actor, matter.tenantId, {
        matterId: matter.matterId,
        eventType: "profile_ir_snapshot_stored",
        subjectId: snapshotId,
        details: { irRevisionId: ir.irRevisionId, irSha256, sourceLanguage: ir.sourceLanguage },
        createdAt: at,
      });
      if (audit) await audit;
    }
    return { ir, irSha256, snapshotId };
  }

  async function loadStoredIr(client: PoolClient, matter: MatterRow, matcher: { irSha256?: string; irRevisionId?: string }): Promise<CanonicalIr> {
    const clauses = ["tenant_id = $1", "matter_id = $2"];
    const params: unknown[] = [matter.tenantId, matter.matterId];
    if (matcher.irSha256) {
      params.push(matcher.irSha256);
      clauses.push(`ir_sha256 = $${params.length}`);
    }
    if (matcher.irRevisionId) {
      params.push(matcher.irRevisionId);
      clauses.push(`ir_revision_id = $${params.length}`);
    }
    const result = await client.query(
      `SELECT canonical_ir FROM patent.profile_ir_snapshots WHERE ${clauses.join(" AND ")} ORDER BY created_at DESC LIMIT 1`,
      params,
    );
    if (!result.rows[0]) throw new ProfileError(404, "canonical_ir_not_found", "Store the canonical IR for this matter first.");
    return validateCanonicalIr(result.rows[0].canonical_ir);
  }

  async function resolveIrInput(
    client: PoolClient,
    actor: ProfileActor,
    matter: MatterRow,
    input: Record<string, unknown>,
    at: Date,
    filingRouteOverride?: string | null,
  ): Promise<{ ir: CanonicalIr; irSha256: string }> {
    if (input.ir !== undefined) {
      const stored = await storeIrInternal(client, actor, matter, input.ir, at, filingRouteOverride);
      return { ir: stored.ir, irSha256: stored.irSha256 };
    }
    const irSha256 = typeof input.irSha256 === "string" ? input.irSha256 : undefined;
    const irRevisionId = typeof input.irRevisionId === "string" ? input.irRevisionId : undefined;
    if (!irSha256 && !irRevisionId) {
      throw new ProfileError(422, "canonical_ir_required", "Provide canonical IR or a stored irSha256/irRevisionId.");
    }
    const ir = await loadStoredIr(client, matter, { irSha256, irRevisionId });
    return { ir, irSha256: canonicalIrHash(ir) };
  }

  async function loadFeeSchedule(client: PoolClient, profile: InternationalProfile, version?: string): Promise<FeeSchedule> {
    const result = await client.query(
      `SELECT schedule FROM patent.profile_fee_schedules
        WHERE profile_key = $1 AND profile_version = $2
          AND ($3::text IS NULL OR version = $3 OR schedule_id = $3)
        ORDER BY effective_from DESC, version DESC LIMIT 1`,
      [profile.profileKey, profile.version, version ?? null],
    );
    if (!result.rows[0]) throw new ProfileError(422, "fee_schedule_missing", "No versioned fee schedule exists for this profile.");
    return validateFeeSchedule(result.rows[0].schedule);
  }

  async function insertPackageInternal(
    client: PoolClient,
    actor: ProfileActor,
    params: {
      matter: MatterRow;
      profileKey: string;
      profileVersion: string;
      routeKind: string;
      language: string | null;
      status: "draft" | "sealed" | "blocked" | "handoff_only";
      handoffId?: string | null;
      handoffMode?: "local_agent_bundle" | "handoff_only" | null;
      verificationId: string;
      irSha256: string;
      manifest: Record<string, unknown>;
      manifestSha256: string;
      sealedAt: Date | null;
      at: Date;
    },
  ) {
    const packageId = randomUUID();
    await client.query(
      `INSERT INTO patent.profile_packages
         (package_id, tenant_id, matter_id, profile_key, profile_version, route_kind, language, status,
          handoff_id, handoff_mode, verification_id, ir_sha256, manifest, manifest_sha256,
          sealed_by_user_id, sealed_at, created_by_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)`,
      [
        packageId, params.matter.tenantId, params.matter.matterId, params.profileKey, params.profileVersion,
        params.routeKind, params.language, params.status, params.handoffId ?? null, params.handoffMode ?? null,
        params.verificationId, params.irSha256, JSON.stringify(params.manifest), params.manifestSha256,
        params.sealedAt ? actor.context.userId : null, params.sealedAt ? params.sealedAt.toISOString() : null,
        actor.context.userId, params.at.toISOString(),
      ],
    );
    await client.query(
      `INSERT INTO patent.profile_package_events
         (event_id, tenant_id, matter_id, package_id, event_type, actor_user_id, reason, details, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
      [
        randomUUID(), params.matter.tenantId, params.matter.matterId, packageId,
        params.status === "sealed" ? "sealed" : "created", actor.context.userId, null,
        JSON.stringify({ status: params.status, profileKey: params.profileKey, profileVersion: params.profileVersion }),
        params.at.toISOString(),
      ],
    );
    const audit = auditForActor(client, actor, params.matter.tenantId, {
      matterId: params.matter.matterId,
      eventType: params.status === "sealed" ? "profile_package_sealed" : "profile_package_created",
      subjectId: packageId,
      details: { profileKey: params.profileKey, profileVersion: params.profileVersion, routeKind: params.routeKind, status: params.status },
      createdAt: params.at,
    });
    if (audit) await audit;
    return packageId;
  }

  async function mapPackageRow(client: PoolClient, row: Record<string, unknown>) {
    const events = await client.query(
      "SELECT event_type, reason, actor_user_id, created_at FROM patent.profile_package_events WHERE package_id = $1 ORDER BY created_at, event_id",
      [row.package_id],
    );
    const invalidated = events.rows.some((event) => event.event_type === "invalidated");
    const invalidatedEvent = events.rows.find((event) => event.event_type === "invalidated");
    return {
      packageId: row.package_id as string,
      matterId: row.matter_id as string,
      tenantId: row.tenant_id as string,
      profileKey: row.profile_key as string,
      profileVersion: row.profile_version as string,
      routeKind: row.route_kind as string,
      language: (row.language as string | null) ?? null,
      status: invalidated ? "invalidated" : row.status as string,
      handoffId: (row.handoff_id as string | null) ?? null,
      handoffMode: (row.handoff_mode as string | null) ?? null,
      verificationId: row.verification_id as string,
      irSha256: row.ir_sha256 as string,
      manifest: row.manifest as Record<string, unknown>,
      manifestSha256: row.manifest_sha256 as string,
      sealedByUserId: (row.sealed_by_user_id as string | null) ?? null,
      sealedAt: row.sealed_at ? new Date(row.sealed_at as string | Date).toISOString() : null,
      createdByUserId: row.created_by_user_id as string,
      createdAt: new Date(row.created_at as string | Date).toISOString(),
      invalidated,
      invalidationReason: invalidated ? (invalidatedEvent?.reason as string | null) ?? null : null,
      events: events.rows.map((event) => ({
        eventType: event.event_type as string,
        reason: (event.reason as string | null) ?? null,
        actorUserId: event.actor_user_id as string,
        createdAt: new Date(event.created_at as string | Date).toISOString(),
      })),
    };
  }

  async function checkResidencyDisclosure(
    client: PoolClient,
    actor: ProfileActor,
    at: Date,
  ): Promise<ResidencyDisclosure> {
    const profile = await client.query<{ residence_jurisdiction: string }>(
      "SELECT residence_jurisdiction FROM patent.user_profiles WHERE tenant_id = $1 AND user_id = $2",
      [actor.context.tenantId, actor.context.userId],
    );
    const residence = profile.rows[0]?.residence_jurisdiction ?? null;
    let acknowledged = true;
    if (residence === "IN" || residence === "EU") {
      const policy = await client.query<{ version: string }>(
        `SELECT version FROM patent.compliance_policies
          WHERE policy_key = 'cross_border_us_only' AND jurisdiction = $1 AND active
          ORDER BY created_at DESC, version DESC LIMIT 1`,
        [residence],
      );
      if (!policy.rows[0]) throw new ProfileError(503, "cross_border_policy_missing", "Cross-border disclosure configuration is unavailable.");
      const rows = await client.query(
        `SELECT 1 FROM patent.cross_border_disclosures
          WHERE tenant_id = $1 AND user_id = $2 AND policy_key = 'cross_border_us_only'
            AND policy_version = $3 AND residence_jurisdiction = $4 LIMIT 1`,
        [actor.context.tenantId, actor.context.userId, policy.rows[0].version, residence],
      );
      acknowledged = Boolean(rows.rows[0]);
      if (!acknowledged) {
        throw new ProfileError(403, "cross_border_disclosure_required", "Acknowledge the US-only cross-border processing disclosure before generating an international package.", { residence, at: at.toISOString() });
      }
    }
    return {
      usOnlyProcessing: true,
      crossBorderDisclosureRequiredFor: ["IN", "EU"],
      crossBorderDisclosureAcknowledged: acknowledged,
      residenceJurisdiction: residence,
      statement: "US-only processing. India/EU residents must acknowledge the cross-border disclosure; no non-US hosting exists.",
    };
  }

  const base = {
    async catalog(): Promise<Response> {
      try {
        return await withActor(async (client, _actor, at) => {
          const rows = await client.query(
            "SELECT profile_key, profile_version, jurisdiction, profile_kind, definition, enabled FROM patent.international_profiles ORDER BY profile_key, profile_version",
          );
          const entries = [];
          for (const row of rows.rows) {
            const profile = getAllowlistedProfile(row.profile_key, row.profile_version);
            const verification = await loadLatestVerification(client, row.profile_key as string, row.profile_version as string);
            const gate = evaluateProfileGate(profile, row.enabled === true, verification, at);
            entries.push({
              profileKey: row.profile_key as string,
              profileVersion: row.profile_version as string,
              jurisdiction: row.jurisdiction as string,
              profileKind: row.profile_kind as string,
              enabled: row.enabled === true,
              definition: row.definition as Record<string, unknown>,
              gate,
            });
          }
          return profileReply({ profiles: entries }, 200);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_catalog_failed");
      }
    },

    async listVerificationRecords(profileKey?: string, profileVersion?: string): Promise<Response> {
      try {
        return await withActor(async (client) => {
          const params: unknown[] = [];
          const clauses: string[] = [];
          if (profileKey) { params.push(profileKey); clauses.push(`profile_key = $${params.length}`); }
          if (profileVersion) { params.push(profileVersion); clauses.push(`profile_version = $${params.length}`); }
          const result = await client.query(
            `SELECT * FROM patent.profile_verification_records
              ${clauses.length ? `WHERE ${clauses.join(" AND ")}` : ""}
              ORDER BY created_at DESC, verification_id DESC`,
            params,
          );
          const records = [];
          for (const row of result.rows) {
            const rows = await client.query("SELECT * FROM patent.profile_ffl_locus_rows WHERE verification_id = $1 ORDER BY row_id", [row.verification_id]);
            records.push(mapVerification(row, rows.rows.map(mapFflRow)));
          }
          return profileReply(records, 200);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_list_verifications_failed");
      }
    },

    async registerProfileVerification(input: unknown): Promise<Response> {
      try {
        if (!isRecord(input)) throw new ProfileError(422, "invalid_input", "Provide a Profile Verification Record payload.");
        return await withOperatorActor(async (client, actor, at) => {
          const payload = { ...input };
          const result = await client.query<{ id: string }>(
            "SELECT patent.register_profile_verification($1, $2) AS id",
            [JSON.stringify(payload), at.toISOString()],
          );
          const id = result.rows[0]?.id;
          if (!id) throw new ProfileError(503, "profiles_unavailable", "International profiles are temporarily unavailable.");
          const row = await client.query("SELECT * FROM patent.profile_verification_records WHERE verification_id = $1", [id]);
          const rows = await client.query("SELECT * FROM patent.profile_ffl_locus_rows WHERE verification_id = $1 ORDER BY row_id", [id]);
          const record = mapVerification(row.rows[0], rows.rows.map(mapFflRow));
          const profile = getAllowlistedProfile(record.profileKey, record.profileVersion);
          const profileRowData = await profileRow(client, record.profileKey, record.profileVersion);
          const gate = evaluateProfileGate(profile, profileRowData?.enabled === true, record, at);
          return profileReply({ ...record, gate, registeredBy: actor.context.userId }, 201);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_register_verification_failed");
      }
    },

    async enableProfile(profileKey: string, profileVersion: string, input: unknown): Promise<Response> {
      try {
        const body = isRecord(input) ? input : {};
        if (!isNonEmptyString(body.verificationId, 80)) throw new ProfileError(422, "verification_id_required", "Provide the Profile Verification Record id.");
        if (!isNonEmptyString(body.reason, 1000)) throw new ProfileError(422, "reason_required", "Provide an audited enablement reason.");
        return await withOperatorActor(async (client, _actor, at) => {
          const result = await client.query<{ enabled: boolean }>(
            "SELECT patent.enable_profile_route($1, $2, $3, $4, $5) AS enabled",
            [profileKey, profileVersion, body.verificationId, body.reason, at.toISOString()],
          );
          return profileReply({
            profileKey,
            profileVersion,
            enabled: Boolean(result.rows[0]?.enabled),
            verificationId: body.verificationId,
            enabledAt: at.toISOString(),
          }, 200);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_enable_failed");
      }
    },

    async registerInternationalPractitionerCredential(input: unknown): Promise<Response> {
      try {
        if (!isRecord(input)) throw new ProfileError(422, "invalid_input", "Provide credential payload.");
        return await withActor(async (client, _actor, at) => {
          const result = await client.query<{ id: string }>(
            "SELECT patent.register_international_practitioner_credential($1, $2) AS id",
            [JSON.stringify(input), at.toISOString()],
          );
          const id = result.rows[0]?.id;
          if (!id) throw new ProfileError(503, "profiles_unavailable", "International profiles are temporarily unavailable.");
          return profileReply({
            credentialId: id,
            userId: input.userId,
            jurisdiction: input.jurisdiction,
            registrationNumber: input.registrationNumber,
            registerName: input.registerName,
            registerType: input.registerType,
            verifiedAt: typeof input.verifiedAt === "string" ? input.verifiedAt : at.toISOString(),
            expiresAt: typeof input.expiresAt === "string" ? input.expiresAt : null,
          }, 201);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_register_credential_failed");
      }
    },

    async internationalPractitionerStatus(userId: string, jurisdiction: string): Promise<Response> {
      try {
        if (!isNonEmptyString(userId, 200)) throw new ProfileError(422, "target_user_required", "Provide a user id.");
        if (!["EP", "CN", "JP", "KR"].includes(jurisdiction)) throw new ProfileError(422, "jurisdiction_invalid", "Jurisdiction must be EP, CN, JP, or KR.");
        return await withActor(async (client, actor, at) => {
          const active = await client.query<{ active: boolean }>(
            "SELECT patent.is_international_practitioner_active($1, $2, $3) AS active",
            [userId.trim(), jurisdiction, at.toISOString()],
          );
          const verified = await client.query<{ verified: boolean }>(
            "SELECT patent.is_verified_international_practitioner($1, $2, $3, $4) AS verified",
            [actor.context.tenantId, userId.trim(), jurisdiction, at.toISOString()],
          );
          const latest = await client.query(
            `SELECT credential_id, registration_number, register_name, register_type, evidence, verified_at, expires_at
               FROM patent.international_practitioner_credentials
              WHERE tenant_id = $1 AND user_id = $2 AND jurisdiction = $3
              ORDER BY verified_at DESC, created_at DESC LIMIT 1`,
            [actor.context.tenantId, userId.trim(), jurisdiction],
          );
          const row = latest.rows[0];
          if (!row) {
            return profileReply({
              userId: userId.trim(), jurisdiction,
              active: Boolean(active.rows[0]?.active),
              verifiedForTenant: Boolean(verified.rows[0]?.verified),
              expired: false, expiresAt: null,
            }, 200);
          }
          const expired = new Date(row.expires_at as string | Date).getTime() <= at.getTime();
          return profileReply({
            userId: userId.trim(),
            jurisdiction,
            credentialId: row.credential_id as string,
            active: Boolean(active.rows[0]?.active) && !expired,
            verifiedForTenant: Boolean(verified.rows[0]?.verified) && !expired,
            expired,
            registrationNumber: row.registration_number as string,
            registerName: row.register_name as string,
            registerType: row.register_type as string,
            evidence: row.evidence as Record<string, unknown>,
            verifiedAt: new Date(row.verified_at as string | Date).toISOString(),
            expiresAt: new Date(row.expires_at as string | Date).toISOString(),
          }, 200);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_practitioner_status_failed");
      }
    },

    async storeCanonicalIr(matterId: string, input: unknown): Promise<Response> {
      try {
        if (!isRecord(input) || input.ir === undefined) throw new ProfileError(422, "canonical_ir_required", "Provide canonical IR.");
        return await withActor(async (client, actor, at) => {
          const matter = await getMatter(client, matterId);
          await ensureMatterNotBlocked(client, actor, matter, at);
          const stored = await storeIrInternal(client, actor, matter, input.ir, at);
          return profileReply({
            snapshotId: stored.snapshotId,
            matterId,
            irRevisionId: stored.ir.irRevisionId,
            irSha256: stored.irSha256,
            sourceLanguage: stored.ir.sourceLanguage,
          }, 201);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_store_ir_failed");
      }
    },

    async matterGate(matterId: string): Promise<Response> {
      try {
        return await withActor(async (client, actor, at) => {
          const matter = await getMatter(client, matterId);
          const gate = await evaluateMatterGateInternal(client, actor, matter, at);
          return profileReply({
            matterId,
            hardStop: gate.blocked,
            blocked: gate.blocked,
            reasons: gate.reasons,
            invalidatedPackageIds: gate.invalidatedPackageIds,
          }, 200);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_matter_gate_failed");
      }
    },

    async selectRoute(matterId: string, input: unknown): Promise<Response> {
      try {
        const body = isRecord(input) ? input : {};
        if (!isAllowlistedProfileKey(body.profileKey)) throw new ProfileError(422, "profile_not_allowlisted", "Profile is not on the strict allowlist.");
        const routeKind = typeof body.routeKind === "string" ? body.routeKind : "";
        if (!isNonEmptyString(routeKind, 60)) throw new ProfileError(422, "profile_route_not_allowlisted", "Provide a profile route.");
        return await withActor(async (client, actor, at) => {
          const matter = await getMatter(client, matterId);
          await ensureMatterNotBlocked(client, actor, matter, at);
          const profileVersion = typeof body.profileVersion === "string" ? body.profileVersion : PROFILE_VERSION;
          const target = await ensureTargetGate(client, actor, matter, body.profileKey, profileVersion, routeKind, at);
          let ro: string | null = null;
          let isa: string | null = null;
          let language: string | null = null;
          let targetJurisdiction: string | null = null;
          if (target.profile.profileKey === PROFILE_KEYS.pct) {
            const pair = validatePctRoIsaPair(body.ro, body.isa);
            ro = pair.ro;
            isa = pair.isa;
            language = "en";
          } else if (target.profile.profileKey === PROFILE_KEYS.epo) {
            const normalized = typeof body.language === "string" ? body.language.trim().toUpperCase() : "";
            if (!["EN", "FR", "DE"].includes(normalized)) throw new ProfileError(422, "epo_language_required", "EPO profile language must be EN, FR, or DE.");
            language = normalized;
          } else {
            targetJurisdiction = target.profile.jurisdiction;
            language = "en";
          }
          const selectionId = randomUUID();
          const irSha = typeof body.irSha256 === "string" && /^[0-9a-f]{64}$/.test(body.irSha256) ? body.irSha256 : null;
          await client.query(
            `INSERT INTO patent.profile_route_selections
               (selection_id, tenant_id, matter_id, profile_key, profile_version, route_kind, ro, isa,
                language, target_jurisdiction, ir_sha256, selected_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [selectionId, matter.tenantId, matter.matterId, target.profile.profileKey, target.profile.version,
             routeKind, ro, isa, language, targetJurisdiction, irSha, actor.context.userId, at.toISOString()],
          );
          const audit = auditForActor(client, actor, matter.tenantId, {
            matterId: matter.matterId,
            eventType: "profile_route_selected",
            subjectId: selectionId,
            details: { profileKey: target.profile.profileKey, profileVersion: target.profile.version, routeKind, ro, isa, language },
            createdAt: at,
          });
          if (audit) await audit;
          return profileReply({
            selectionId,
            matterId,
            profileKey: target.profile.profileKey,
            profileVersion: target.profile.version,
            routeKind,
            ro,
            isa,
            language,
            targetJurisdiction,
            verificationId: target.verification.verificationId,
            selectedAt: at.toISOString(),
          }, 201);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_select_route_failed");
      }
    },

    async createClaimVariant(matterId: string, input: unknown): Promise<Response> {
      try {
        if (!isRecord(input)) throw new ProfileError(422, "invalid_input", "Provide claim variant payload.");
        if (!isAllowlistedProfileKey(input.profileKey)) throw new ProfileError(422, "profile_not_allowlisted", "Profile is not on the strict allowlist.");
        return await withActor(async (client, actor, at) => {
          const matter = await getMatter(client, matterId);
          const profileVersion = typeof input.profileVersion === "string" ? input.profileVersion : PROFILE_VERSION;
          const profile = getAllowlistedProfile(input.profileKey, profileVersion);
          if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "Profile is not on the strict allowlist.");
          const variantClaims = validateClaimArray(input.variantClaims);
          const sourceIrSha = typeof input.sourceIrSha256 === "string" && /^[0-9a-f]{64}$/.test(input.sourceIrSha256)
            ? input.sourceIrSha256
            : null;
          let irSha = sourceIrSha;
          let sourceClaims: CanonicalClaim[];
          if (input.sourceClaims !== undefined) {
            sourceClaims = validateClaimArray(input.sourceClaims);
          } else if (isRecord(input.ir)) {
            const stored = await storeIrInternal(client, actor, matter, input.ir, at);
            irSha = stored.irSha256;
            sourceClaims = stored.ir.claims;
          } else if (irSha) {
            const stored = await loadStoredIr(client, matter, { irSha256: irSha });
            sourceClaims = stored.claims;
          } else {
            throw new ProfileError(422, "source_ir_required", "Provide sourceClaims, canonical IR, or a stored sourceIrSha256 for the claim variant.");
          }
          if (!irSha) {
            if (isRecord(input.ir)) {
              const stored = await storeIrInternal(client, actor, matter, input.ir, at);
              irSha = stored.irSha256;
            } else {
              throw new ProfileError(422, "source_ir_required", "Provide sourceIrSha256 or canonical IR for the claim variant.");
            }
          }
          const classified = classifyClaimVariant(sourceClaims, variantClaims);
          const declared = typeof input.variantKind === "string" ? input.variantKind : classified.kind;
          if (declared !== classified.kind) {
            throw new ProfileError(422, "claim_variant_kind_mismatch", "Declared claim variant kind does not match the deterministic scope classification.", {
              declared, classified: classified.kind, reasons: classified.reasons,
            });
          }
          const variantSha = hashCanonical(variantClaims);
          const sourceClaimsSha = claimSetHash(sourceClaims);
          const sourceClaimRevisionId = typeof input.sourceClaimRevisionId === "string" && input.sourceClaimRevisionId.trim()
            ? input.sourceClaimRevisionId.trim()
            : `claims-${sourceClaimsSha.slice(0, 12)}`;
          const variantId = randomUUID();
          let newClaimRevisionId: string | null = null;
          if (classified.kind === "scope_changing") {
            const revision = isRecord(input.claimRevision) ? input.claimRevision : null;
            if (!revision || revision.humanRefreezeConfirmed !== true || revision.reverificationStatus !== "passed"
              || !isUuid(revision.reverificationRef)) {
              throw new ProfileError(409, "scope_changing_variant_requires_new_claim_revision", "A scope-changing Claim Variant requires a new Claim Revision, human re-freeze, and full re-verification.", { reasons: classified.reasons });
            }
            const verified = await client.query<{ claim_tree: unknown }>(
              `SELECT cr.claim_tree
                 FROM patent.verification_runs vr
                 JOIN patent.claim_revisions cr ON cr.revision_id = vr.claim_revision_id
                 JOIN patent.spec_revisions sr ON sr.spec_revision_id = vr.spec_revision_id
                 JOIN patent.verification_rounds rnd ON rnd.run_id = vr.run_id AND rnd.round_no = vr.current_round
                WHERE vr.run_id = $1 AND vr.tenant_id = $2 AND vr.matter_id = $3
                  AND vr.status = 'passed' AND rnd.verdict = 'PASS' AND rnd.spec_hash = sr.content_hash
                  AND cr.is_frozen AND sr.claim_revision_id = cr.revision_id
                  AND cr.tenant_id = $2 AND cr.matter_id = $3 AND sr.tenant_id = $2 AND sr.matter_id = $3
                  AND NOT EXISTS (
                    SELECT 1 FROM patent.verification_runs newer
                     WHERE newer.spec_revision_id = vr.spec_revision_id AND newer.created_at > vr.created_at
                  )`,
              [revision.reverificationRef, matter.tenantId, matter.matterId],
            );
            const verifiedTree = verified.rows[0]?.claim_tree;
            const verifiedClaims = isRecord(verifiedTree) && Array.isArray(verifiedTree.claims) ? verifiedTree.claims : [];
            const exactClaims = verifiedClaims.length === variantClaims.length &&
              variantClaims.every((claim, index) => {
                const candidate = verifiedClaims[index];
                return isRecord(candidate) && candidate.id === claim.id && candidate.number === claim.number &&
                  candidate.text === claim.text && candidate.isIndependent === (claim.type === "independent") &&
                  JSON.stringify(candidate.parentIds ?? []) === JSON.stringify(claim.dependsOn ?? []);
              });
            if (!exactClaims) {
              throw new ProfileError(409, "scope_changing_variant_requires_new_claim_revision", "The supplied verification run does not prove that these exact variant claims were frozen and verified.");
            }
            newClaimRevisionId = randomUUID();
            await client.query(
              `INSERT INTO patent.profile_claim_revisions
                 (claim_revision_id, tenant_id, matter_id, parent_revision_id, revision_sha256, canonical_claims,
                  human_refrozen_by, human_refrozen_at, reverification_status, reverification_ref, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'passed', $9, $10)`,
              [newClaimRevisionId, matter.tenantId, matter.matterId, sourceClaimRevisionId, variantSha,
               JSON.stringify(variantClaims), actor.context.userId, at.toISOString(),
               revision.reverificationRef.trim(), at.toISOString()],
            );
            const auditRevision = auditForActor(client, actor, matter.tenantId, {
              matterId: matter.matterId,
              eventType: "claim_revision_refrozen_reverified",
              subjectId: newClaimRevisionId,
              details: { parentRevisionId: sourceClaimRevisionId, revisionSha256: variantSha, reverificationStatus: "passed" },
              createdAt: at,
            });
            if (auditRevision) await auditRevision;
          }
          const scopeReason = classified.kind === "scope_changing"
            ? (isNonEmptyString(input.scopeChangeReason, 1000) ? input.scopeChangeReason.trim() : classified.reasons.join(", "))
            : null;
          await client.query(
            `INSERT INTO patent.profile_claim_variants
               (variant_id, tenant_id, matter_id, profile_key, profile_version, source_ir_sha256,
                source_claim_revision_id, source_claims_sha256, variant_kind, variant_claims,
                variant_sha256, scope_change_reason, new_claim_revision_id, created_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
            [variantId, matter.tenantId, matter.matterId, profile.profileKey, profile.version, irSha,
             sourceClaimRevisionId, sourceClaimsSha, classified.kind, JSON.stringify(variantClaims), variantSha,
             scopeReason, newClaimRevisionId, actor.context.userId, at.toISOString()],
          );
          const audit = auditForActor(client, actor, matter.tenantId, {
            matterId: matter.matterId,
            eventType: "claim_variant_created",
            subjectId: variantId,
            details: { profileKey: profile.profileKey, variantKind: classified.kind, variantSha256: variantSha, newClaimRevisionId },
            createdAt: at,
          });
          if (audit) await audit;
          return profileReply({
            variantId,
            matterId,
            profileKey: profile.profileKey,
            profileVersion: profile.version,
            variantKind: classified.kind,
            variantSha256: variantSha,
            sourceIrSha256: irSha,
            sourceClaimRevisionId,
            sourceClaimsSha256: sourceClaimsSha,
            newClaimRevisionId,
            approvalRequired: classified.kind === "presentational",
            approved: false,
            createdAt: at.toISOString(),
          }, 201);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_create_variant_failed");
      }
    },

    async approveClaimVariant(matterId: string, variantId: string, input: unknown): Promise<Response> {
      try {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(variantId)) {
          throw new ProfileError(404, "claim_variant_not_found", "Claim variant not found.");
        }
        const body = isRecord(input) ? input : {};
        return await withActor(async (client, actor, at) => {
          const matter = await getMatter(client, matterId);
          const variantResult = await client.query(
            "SELECT * FROM patent.profile_claim_variants WHERE variant_id = $1 AND matter_id = $2",
            [variantId, matter.matterId],
          );
          const variant = variantResult.rows[0];
          if (!variant) throw new ProfileError(404, "claim_variant_not_found", "Claim variant not found.");
          if (variant.variant_kind !== "presentational") {
            throw new ProfileError(409, "scope_changing_variant_not_presentational", "Scope-changing variants are persisted as new Claim Revisions and cannot be approved as presentational.");
          }
          const profile = getAllowlistedProfile(variant.profile_key, variant.profile_version);
          if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "Profile is not on the strict allowlist.");
          let jurisdiction: "US" | "IN" | "EP" | "CN" | "JP" | "KR";
          let approverRole: "profile_practitioner" | "local_agent";
          let verificationKind: "practitioner_verification" | "international_credential";
          let verificationId: string;
          if (profile.profileKey === PROFILE_KEYS.pct) {
            let found: string | null = null;
            let foundJurisdiction: "US" | "IN" = "US";
            for (const candidate of ["US", "IN"] as const) {
              const verified = await client.query<{ verified: boolean }>(
                "SELECT patent.is_verified_practitioner($1, $2, $3, $4) AS verified",
                [actor.context.tenantId, actor.context.userId, candidate, at.toISOString()],
              );
              if (verified.rows[0]?.verified !== true) continue;
              const latest = await client.query<{ verification_id: string }>(
                `SELECT verification_id FROM patent.practitioner_verifications
                  WHERE tenant_id = $1 AND user_id = $2 AND jurisdiction = $3
                    AND verified_at <= $4 AND expires_at > $4
                  ORDER BY verified_at DESC, created_at DESC LIMIT 1`,
                [actor.context.tenantId, actor.context.userId, candidate, at.toISOString()],
              );
              if (latest.rows[0]) {
                found = latest.rows[0].verification_id;
                foundJurisdiction = candidate;
                break;
              }
            }
            if (!found) {
              throw new ProfileError(403, "verified_profile_practitioner_required", "An active verified practitioner is required to approve this presentational Claim Variant.");
            }
            const member = await client.query(
              "SELECT 1 FROM patent.matter_members WHERE matter_id = $1 AND user_id = $2 AND revoked_at IS NULL LIMIT 1",
              [matter.matterId, actor.context.userId],
            );
            if (!member.rows[0]) {
              throw new ProfileError(403, "profile_approver_not_matter_member", "The approving practitioner or local agent must be attached to the matter.");
            }
            jurisdiction = foundJurisdiction;
            approverRole = "profile_practitioner";
            verificationKind = "practitioner_verification";
            verificationId = found;
          } else {
            const requiredJurisdiction = profile.profileKey === PROFILE_KEYS.epo ? "EP" : profile.jurisdiction;
            const credential = await client.query<{ id: string | null }>(
              "SELECT patent.active_international_credential($1, $2, $3) AS id",
              [actor.context.userId, requiredJurisdiction, at.toISOString()],
            );
            const credentialId = credential.rows[0]?.id ?? null;
            if (!credentialId) {
              throw new ProfileError(403, "verified_profile_practitioner_required", `An active ${requiredJurisdiction} register credential is required to approve this presentational Claim Variant.`);
            }
            const member = await client.query(
              "SELECT 1 FROM patent.matter_members WHERE matter_id = $1 AND user_id = $2 AND revoked_at IS NULL LIMIT 1",
              [matter.matterId, actor.context.userId],
            );
            if (!member.rows[0]) {
              throw new ProfileError(403, "profile_approver_not_matter_member", "The approving practitioner or local agent must be attached to the matter.");
            }
            jurisdiction = requiredJurisdiction as "US" | "IN" | "EP" | "CN" | "JP" | "KR";
            approverRole = requiredJurisdiction === "EP" ? "profile_practitioner" : "local_agent";
            verificationKind = "international_credential";
            verificationId = credentialId;
          }
          const approvalId = randomUUID();
          const note = isNonEmptyString(body.note, 1000) ? body.note.trim() : null;
          const approvalSha = hashCanonical({
            variantId,
            variantSha256: variant.variant_sha256,
            approverUserId: actor.context.userId,
            approverRole,
            jurisdiction,
            approvedAt: at.toISOString(),
          });
          await client.query(
            `INSERT INTO patent.profile_claim_variant_approvals
               (approval_id, tenant_id, matter_id, variant_id, approver_user_id, approver_role,
                jurisdiction, verification_kind, verification_id, approval_note, approved_at,
                approval_sha256, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [approvalId, matter.tenantId, matter.matterId, variantId, actor.context.userId,
             approverRole, jurisdiction, verificationKind, verificationId, note, at.toISOString(),
             approvalSha, at.toISOString()],
          );
          const audit = auditForActor(client, actor, matter.tenantId, {
            matterId: matter.matterId,
            eventType: "claim_variant_approved",
            subjectId: variantId,
            details: { approvalId, approverRole, jurisdiction, verificationKind, verificationId },
            createdAt: at,
          });
          if (audit) await audit;
          return profileReply({
            approvalId,
            variantId,
            matterId,
            approverUserId: actor.context.userId,
            approverRole,
            jurisdiction,
            verificationKind,
            verificationId,
            approvedAt: at.toISOString(),
            approvalSha256: approvalSha,
          }, 201);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_approve_variant_failed");
      }
    },

    async listClaimVariants(matterId: string): Promise<Response> {
      try {
        return await withActor(async (client) => {
          const matter = await getMatter(client, matterId);
          const variants = await client.query(
            "SELECT * FROM patent.profile_claim_variants WHERE matter_id = $1 ORDER BY created_at, variant_id",
            [matter.matterId],
          );
          const entries = [];
          for (const row of variants.rows) {
            const approvals = await client.query(
              "SELECT approval_id, approver_user_id, approver_role, jurisdiction, verification_kind, verification_id, approval_note, approved_at, approval_sha256 FROM patent.profile_claim_variant_approvals WHERE variant_id = $1 ORDER BY approved_at, approval_id",
              [row.variant_id],
            );
            entries.push({
              variantId: row.variant_id as string,
              matterId: row.matter_id as string,
              profileKey: row.profile_key as string,
              profileVersion: row.profile_version as string,
              sourceIrSha256: row.source_ir_sha256 as string,
              sourceClaimRevisionId: row.source_claim_revision_id as string,
              sourceClaimsSha256: row.source_claims_sha256 as string,
              variantKind: row.variant_kind as string,
              variantClaims: row.variant_claims as CanonicalClaim[],
              variantSha256: row.variant_sha256 as string,
              scopeChangeReason: (row.scope_change_reason as string | null) ?? null,
              newClaimRevisionId: (row.new_claim_revision_id as string | null) ?? null,
              createdByUserId: row.created_by_user_id as string,
              createdAt: new Date(row.created_at as string | Date).toISOString(),
              approvalRequired: row.variant_kind === "presentational",
              approved: approvals.rows.length > 0,
              approvals: approvals.rows.map((approval) => ({
                approvalId: approval.approval_id as string,
                approverUserId: approval.approver_user_id as string,
                approverRole: approval.approver_role as string,
                jurisdiction: approval.jurisdiction as string,
                verificationKind: approval.verification_kind as string,
                verificationId: approval.verification_id as string,
                approvalNote: (approval.approval_note as string | null) ?? null,
                approvedAt: new Date(approval.approved_at as string | Date).toISOString(),
                approvalSha256: approval.approval_sha256 as string,
              })),
            });
          }
          return profileReply(entries, 200);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_list_variants_failed");
      }
    },

    async estimateFees(input: unknown): Promise<Response> {
      try {
        if (!isRecord(input) || !isAllowlistedProfileKey(input.profileKey)) {
          throw new ProfileError(422, "profile_not_allowlisted", "Provide an allowlisted profile key for the fee estimate.");
        }
        const profileVersion = typeof input.profileVersion === "string" ? input.profileVersion : PROFILE_VERSION;
        const profile = getAllowlistedProfile(input.profileKey, profileVersion);
        if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "Profile is not on the strict allowlist.");
        const fxInput = isRecord(input.fx) ? input.fx as { rateToUsd: number; capturedAt: string } : undefined;
        return await withActor(async (client) => {
          const schedule = await loadFeeSchedule(client, profile, typeof input.scheduleVersion === "string" ? input.scheduleVersion : undefined);
          const estimate = estimateOfficialFees(schedule, input.facts, fxInput ? { fx: fxInput } : {});
          return profileReply(estimate, 200);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_estimate_fees_failed");
      }
    },

    async listPackages(matterId: string): Promise<Response> {
      try {
        return await withActor(async (client) => {
          const matter = await getMatter(client, matterId);
          const rows = await client.query(
            "SELECT * FROM patent.profile_packages WHERE matter_id = $1 ORDER BY created_at, package_id",
            [matter.matterId],
          );
          const packages = [];
          for (const row of rows.rows) packages.push(await mapPackageRow(client, row));
          return profileReply(packages, 200);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_list_packages_failed");
      }
    },

    async getPackage(packageId: string): Promise<Response> {
      try {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(packageId)) {
          throw new ProfileError(404, "package_not_found", "Package not found.");
        }
        return await withActor(async (client) => {
          const result = await client.query("SELECT * FROM patent.profile_packages WHERE package_id = $1", [packageId]);
          if (!result.rows[0]) throw new ProfileError(404, "package_not_found", "Package not found.");
          return profileReply(await mapPackageRow(client, result.rows[0]), 200);
        });
      } catch (error) {
        return profileErrorResponse(error, "web.profiles_get_package_failed");
      }
    },
  };

  const internal = {
    now,
    actorContext,
    withActor,
    getMatter,
    resolveProfile,
    evaluateTargetGate,
    ensureTargetGate,
    ensureMatterNotBlocked,
    evaluateMatterGateInternal,
    invalidateMatterPackages,
    storeIrInternal,
    loadStoredIr,
    resolveIrInput,
    loadFeeSchedule,
    insertPackageInternal,
    mapPackageRow,
    checkResidencyDisclosure,
    auditForActor,
  };

  return { base, internal };
}

export type ProfileBase = ReturnType<typeof createProfileBase>["base"];
export type ProfileInternal = ReturnType<typeof createProfileBase>["internal"];

export function makeInternationalProfileOperations(pool: Pool, readIdentity: ReadIdentity, options: ProfileOptions = {}) {
  const { base, internal } = createProfileBase(pool, readIdentity, options);

  async function assemblePctChapterIPackage(matterId: string, input: unknown): Promise<Response> {
    try {
      if (!isRecord(input)) throw new ProfileError(422, "invalid_input", "Provide PCT package input.");
      rejectEpctCredentials(input);
      return await internal.withActor(async (client, actor, at) => {
        const matter = await internal.getMatter(client, matterId);
        await internal.ensureMatterNotBlocked(client, actor, matter, at);
        const profileVersion = typeof input.profileVersion === "string" ? input.profileVersion : PROFILE_VERSION;
        const profile = getAllowlistedProfile(PROFILE_KEYS.pct, profileVersion);
        if (!profile) throw new ProfileError(422, "profile_not_allowlisted", "Profile is not on the strict allowlist.");
        const pair = validatePctRoIsaPair(input.ro, input.isa);
        const target = await internal.ensureTargetGate(client, actor, matter, PROFILE_KEYS.pct, profileVersion, "pct_chapter_i", at);
        const resolved = await internal.resolveIrInput(client, actor, matter, input, at, "pct");
        if (resolved.ir.sourceLanguage.toLowerCase() !== "en") {
          throw new ProfileError(422, "pct_english_source_required", "PCT Chapter I profile accepts English canonical IR only.");
        }
        const drawingsInput = Array.isArray(input.drawings)
          ? input.drawings
          : (resolved.ir.drawingArtifacts ?? resolved.ir.drawings?.flatMap((drawing) => drawing.drawingArtifacts ?? []) ?? []);
        const sequenceInput = input.sequenceListing ?? resolved.ir.sequenceListing ?? null;
        const schedule = await internal.loadFeeSchedule(client, profile);
        const residency = await internal.checkResidencyDisclosure(client, actor, at);
        // Persist explicit route selection for the matter-wide gate.
        await client.query(
          `INSERT INTO patent.profile_route_selections
             (selection_id, tenant_id, matter_id, profile_key, profile_version, route_kind, ro, isa,
              language, target_jurisdiction, ir_sha256, selected_by_user_id, created_at)
           VALUES ($1, $2, $3, $4, $5, 'pct_chapter_i', $6, $7, 'en', 'PCT', $8, $9, $10)`,
          [randomUUID(), matter.tenantId, matter.matterId, profile.profileKey, profile.version,
           pair.ro, pair.isa, resolved.irSha256, actor.context.userId, at.toISOString()],
        );
        const built = buildPctChapterIPackage({
          ir: resolved.ir,
          profile,
          ro: pair.ro,
          isa: pair.isa,
          verificationId: target.verification.verificationId,
          feeSchedule: schedule,
          drawings: drawingsInput as DrawingPassThroughInput[],
          sequenceListing: sequenceInput as SequencePassThroughInput | null,
          pageCount: typeof input.pageCount === "number" ? input.pageCount : undefined,
          entityVerified: isRecord(input.entity) ? input.entity.verifiedEntityEvidence === true : resolved.ir.entity?.verifiedEntityEvidence === true,
          userId: actor.context.userId,
          residencyDisclosure: residency,
        });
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
          manifest: built.manifest,
          manifestSha256: built.manifestSha256,
          artifacts: built.artifactDescriptors,
          feeEstimate: built.feeEstimate,
          deadlines: built.manifest.deadlines,
          epctChecklist: built.manifest.epctChecklist,
          sealedAt: at.toISOString(),
        }, 201);
      });
    } catch (error) {
      return profileErrorResponse(error, "web.profiles_assemble_pct_failed");
    }
  }

  return {
    ...base,
    assemblePctChapterIPackage,
  };
}
