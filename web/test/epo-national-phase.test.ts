import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";
import {
  DEFAULT_FEE_SCHEDULES,
  INTERNATIONAL_PROFILES,
  PROFILE_KEYS,
  PROFILE_VERSION,
  ProfileError,
  canonicalIrHash,
  canonicalSegments,
  hashCanonical,
  makeInternationalProfileOperations,
  type CanonicalClaim,
  type CanonicalIr,
} from "../src/international-profiles";
import {
  EPC_CONTRACTING_STATES,
  EPO_GOLDEN_FIXTURES,
  EPO_T2_EVAL_FIXTURES,
  MYEPO_READ_ONLY_SCOPES,
  MYEPO_READ_ONLY_SCOPE_POLICY,
  auditEpoAddedMatter,
  buildEpoPackage,
  createMyepoReadOnlyConnection,
  epoT0EvalHook,
  epoT2EvalHook,
  evaluateEpoRepresentativeGatePure,
  isEpcContractingState,
  lintEpoRule43_1,
  lintEpoRule43_7,
  makeEpoProfileOperations,
  normalizeEpoLanguage,
  runEpoClaimLinters,
  runEpoT0EvalSuite,
  validateEpoRouteInputPure,
  validateEpoTranslationArtifacts,
  validateMyepoScopes,
} from "../src/epo-profile";
import {
  buildNationalFilingBundle,
  buildTranslationKit,
  buildWatermarkedReferenceDraft,
  checkCnArt19SecrecyGate,
  checkSegmentCoverage,
  checkStructuralParity,
  computeTranslationAttestationHash,
  computeTranslationHash,
  lintCnTwoPartClaims,
  lintJpKrMultiDependent,
  makeNationalPhaseOperations,
  validateNationalPhaseSourceIr,
} from "../src/national-phase";
import { makeTenancyOperations } from "../src/tenancy";

type TestIdentity = UserIdentity & { id: string };
const sha256 = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
const DAY = 24 * 60 * 60 * 1000;

const pdfa1bBytes = Buffer.from(
  "%PDF-1.4\n% synthetic PDF/A-1b fixture\n<x:xmpmeta><rdf:Description pdfaid:part=\"1\" pdfaid:conformance=\"B\"/></x:xmpmeta>\n%%EOF\n",
  "latin1",
);
const st26Bytes = Buffer.from(
  "<?xml version=\"1.0\" encoding=\"UTF-8\"?>\n<SequenceListing standard=\"ST.26\"><Sequence id=\"1\"/></SequenceListing>\n",
  "utf8",
);

function epoIr(overrides: Partial<CanonicalIr> = {}): CanonicalIr {
  const claims: CanonicalClaim[] = [
    {
      id: "C1",
      number: 1,
      type: "independent",
      category: "device",
      text: "A device comprising a housing (10), wherein the latch is spring-loaded.",
      elements: [{ id: "C1.E1", text: "housing (10)" }, { id: "C1.E2", text: "spring-loaded latch" }],
      referenceSigns: ["10"],
    },
  ];
  const base = {
    title: "Synthetic folding ramp",
    abstract: "A synthetic folding ramp folds flat for transport.",
    description: "The synthetic folding ramp has a hinge.\n\nThe hinge locks when the ramp is deployed.",
    claims,
    drawings: [{ figureId: "FIG.1", caption: "Front view of the synthetic folding ramp.", referenceSigns: ["10"] }],
  };
  const filingRoute = overrides.filingRoute ?? "direct";
  const internationalApplication = overrides.internationalApplication ?? (
    filingRoute === "pct"
      ? { pctApplicationNumber: "PCT/US2026/000001", internationalFilingDate: "2026-01-10", ro: "RO/US", isa: "ISA/US" }
      : undefined
  );
  return {
    irRevisionId: "ir-ep-001",
    sourceLanguage: "en",
    filingRoute,
    ...base,
    drawingArtifacts: [
      {
        fileName: "fig1.pdf",
        mediaType: "application/pdf",
        pdfaConformance: "PDF/A-1b",
        contentBase64: pdfa1bBytes.toString("base64"),
        sha256: sha256(pdfa1bBytes),
      },
    ],
    applicants: [{ name: "Synthetic US Applicant", residenceState: "US" }],
    inventors: [{ name: "Synthetic Inventor", residenceState: "US" }],
    filingDate: "2026-01-10",
    priorityDate: "2025-01-10",
    ...(internationalApplication ? { internationalApplication } : {}),
    asFiledBaseline: {
      ...base,
    },
    ...overrides,
  };
}

function addedMatterEpoIr(): CanonicalIr {
  const ir = epoIr();
  return {
    ...ir,
    description: `${ir.description}\n\nA newly added lightweight carbon fibre layer is also present.`,
    asFiledBaseline: ir.asFiledBaseline,
  };
}

function cnIr(overrides: Partial<CanonicalIr> = {}): CanonicalIr {
  return {
    irRevisionId: "ir-cn-001",
    sourceLanguage: "en",
    filingRoute: "pct",
    title: "Synthetic folding ramp",
    abstract: "A synthetic folding ramp folds flat for transport.",
    description: "The synthetic folding ramp has a hinge.\n\nThe hinge locks when the ramp is deployed.",
    claims: [
      {
        id: "C1",
        number: 1,
        type: "independent",
        category: "method",
        text: "A method of folding a synthetic ramp comprising releasing a latch (10).",
        elements: [{ id: "C1.E1", text: "releasing a latch (10)" }],
        referenceSigns: ["10"],
      },
    ],
    drawings: [{ figureId: "FIG.1", caption: "Front view of the synthetic folding ramp.", referenceSigns: ["10"] }],
    drawingArtifacts: [
      {
        fileName: "fig1.pdf",
        mediaType: "application/pdf",
        pdfaConformance: "PDF/A-1b",
        contentBase64: pdfa1bBytes.toString("base64"),
        sha256: sha256(pdfa1bBytes),
      },
    ],
    applicants: [{ name: "Synthetic Applicant", residenceState: "US" }],
    inventors: [{ name: "Synthetic Inventor", residenceState: "US" }],
    internationalApplication: {
      pctApplicationNumber: "PCT/US2026/000002",
      internationalFilingDate: "2026-01-10",
      ro: "RO/US",
      isa: "ISA/US",
    },
    priorityDate: "2025-01-10",
    ffl: { cnArt19: "cleared", evidenceSha256: sha256("cn-art19-clearance") },
    ...overrides,
  };
}

function jpIr(overrides: Partial<CanonicalIr> = {}): CanonicalIr {
  return {
    irRevisionId: "ir-jp-001",
    sourceLanguage: "en",
    filingRoute: "pct",
    title: "Synthetic folding ramp",
    abstract: "A synthetic folding ramp folds flat for transport.",
    description: "The synthetic folding ramp has a hinge.",
    claims: [
      { id: "C1", number: 1, type: "independent", text: "A folding ramp comprising a hinge (10).", referenceSigns: ["10"] },
      { id: "C2", number: 2, type: "dependent", text: "The ramp of claim 1, wherein the hinge is spring-loaded.", dependsOn: ["C1"] },
      { id: "C3", number: 3, type: "dependent", text: "The ramp of claim 1 or 2, further comprising a latch.", dependsOn: ["C1", "C2"] },
      { id: "C4", number: 4, type: "dependent", text: "The ramp of claim 1 or 3, further comprising a stop.", dependsOn: ["C1", "C3"] },
    ],
    applicants: [{ name: "Synthetic Applicant", residenceState: "US" }],
    inventors: [{ name: "Synthetic Inventor", residenceState: "US" }],
    internationalApplication: {
      pctApplicationNumber: "PCT/US2026/000003",
      internationalFilingDate: "2026-01-10",
      ro: "RO/US",
      isa: "ISA/US",
    },
    priorityDate: "2025-01-10",
    ...overrides,
  };
}

function krIr(overrides: Partial<CanonicalIr> = {}): CanonicalIr {
  return {
    irRevisionId: "ir-kr-001",
    sourceLanguage: "en",
    filingRoute: "pct",
    title: "Synthetic folding ramp",
    abstract: "A synthetic folding ramp folds flat for transport.",
    description: "The synthetic folding ramp has a hinge.",
    claims: [
      { id: "C1", number: 1, type: "independent", text: "A folding ramp comprising a hinge (10).", referenceSigns: ["10"] },
      { id: "C2", number: 2, type: "dependent", text: "The ramp of claim 1, wherein the hinge is spring-loaded.", dependsOn: ["C1"] },
    ],
    applicants: [{ name: "Synthetic Applicant", residenceState: "US" }],
    inventors: [{ name: "Synthetic Inventor", residenceState: "US" }],
    internationalApplication: {
      pctApplicationNumber: "PCT/US2026/000004",
      internationalFilingDate: "2026-01-10",
      ro: "RO/US",
      isa: "ISA/US",
    },
    priorityDate: "2025-01-10",
    ...overrides,
  };
}

function verificationPayload(profileKey: string, now: Date) {
  const verifiedAt = now.toISOString();
  const expires = (days: number) => new Date(now.getTime() + days * DAY).toISOString();
  const baseRow = {
    verified: true,
    verifiedAt,
    expiresAt: expires(364),
    sourceUrl: `https://example.invalid/primary/${profileKey}`,
    sourceSha256: sha256(`source-${profileKey}`),
    independentReviewer: "independent-reviewer-synthetic-1",
  };
  const rows = (() => {
    if (profileKey === PROFILE_KEYS.epo) {
      return [
        { ...baseRow, jurisdiction: "EP", locus: "EPC member states", category: "member_state", authority: "EPC member-state rules", finding: "EPC member-state rules.", requirement: "Apply Art. 133(2) and 134 EPC." },
        { ...baseRow, jurisdiction: "EP", locus: "EP", category: "locus", authority: "EPC Art. 133(2)", finding: "Non-EPC requires representative.", requirement: "Block non-EPC without representative." },
        { ...baseRow, jurisdiction: "EP", locus: "EP", category: "locus", authority: "EPC Art. 134", finding: "EPA register required.", requirement: "Verify EPA credential." },
      ];
    }
    if (profileKey === PROFILE_KEYS.cn) {
      return [
        { ...baseRow, jurisdiction: "CN", locus: "CN", category: "secrecy", authority: "CN Patent Law Art. 19", finding: "CN Art. 19 secrecy examination.", requirement: "Require clearance or not-required." },
        { ...baseRow, jurisdiction: "CN", locus: "CN", category: "local_agent", authority: "CN Patent Law Art. 18", finding: "CN Art. 18 local agent.", requirement: "Attach local agent External Guest." },
      ];
    }
    if (profileKey === PROFILE_KEYS.jp) {
      return [{ ...baseRow, jurisdiction: "JP", locus: "JP", category: "local_agent", authority: "JP Patent Act Art. 8", finding: "JP Art. 8 local agent.", requirement: "Attach local agent External Guest." }];
    }
    return [{ ...baseRow, jurisdiction: "KR", locus: "KR", category: "local_agent", authority: "KR Patent Act Art. 5", finding: "KR Art. 5 local agent.", requirement: "Attach local agent External Guest." }];
  })();
  return {
    profileKey,
    profileVersion: PROFILE_VERSION,
    primarySources: [{
      title: `Synthetic primary source ${profileKey}`,
      sourceUrl: `https://example.invalid/primary/${profileKey}`,
      checkedAt: verifiedAt,
      snapshotSha256: sha256(`source-${profileKey}`),
    }],
    researchNotes: "Synthetic primary-source research notes.",
    ciGolden: { suiteVersion: "profiles-t0-2026.1", fixtureSha256: sha256(`fixtures-${profileKey}`), passedAt: verifiedAt },
    rules: { verifiedAt, expiresAt: expires(364) },
    fees: {
      scheduleId: DEFAULT_FEE_SCHEDULES[profileKey as keyof typeof DEFAULT_FEE_SCHEDULES].scheduleId,
      verifiedAt,
      expiresAt: expires(60),
    },
    credentials: { verifiedAt, expiresAt: expires(364) },
    auditedEnablement: { reason: "Synthetic audited enablement after primary-source review." },
    fflLocusRows: rows,
  };
}

function credentialPayload(userId: string, jurisdiction: "EP" | "CN" | "JP" | "KR", now: Date) {
  const registerType = {
    EP: "EPO_EUROPEAN_PATENT_ATTORNEY",
    CN: "CNIPA_PATENT_AGENT",
    JP: "JPO_PATENT_ATTORNEY",
    KR: "KIPO_PATENT_ATTORNEY",
  }[jurisdiction];
  const registerName = {
    EP: "EPO Register of European Patent Attorneys",
    CN: "CNIPA Patent Agent Register",
    JP: "JPO Patent Attorney Register",
    KR: "KIPO Patent Attorney Register",
  }[jurisdiction];
  return {
    userId,
    jurisdiction,
    registrationNumber: `${jurisdiction}-REG-0001`,
    registerName,
    registerType,
    evidence: {
      sourceUrl: `https://example.invalid/register/${jurisdiction}/${userId}`,
      checkedAt: now.toISOString(),
      snapshotSha256: sha256(`register-${jurisdiction}-${userId}`),
    },
    verifiedAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + 364 * DAY).toISOString(),
  };
}

test("EPO pure helpers: representative gate, Rule 43 linters, zero-waiver Art. 123(2), translation, MyEPO read-only OAuth and T0/T2 hooks", async () => {
  assert.ok(EPC_CONTRACTING_STATES.includes("DE"));
  assert.equal(isEpcContractingState("Germany"), true);
  assert.equal(isEpcContractingState("US"), false);
  assert.equal(normalizeEpoLanguage("de"), "DE");
  assert.equal(normalizeEpoLanguage("IT"), null);

  // Art. 133(2)/134 EPC representative gate.
  const nonEpcNoRep = evaluateEpoRepresentativeGatePure({ applicants: [{ name: "US", residenceState: "US" }], representative: null });
  assert.equal(nonEpcNoRep.ok, false);
  assert.equal(nonEpcNoRep.representativeRequired, true);
  assert.equal(nonEpcNoRep.findings[0].code, "EPO_ART_133_2_REPRESENTATIVE_REQUIRED");
  const nonEpcInvalidRep = evaluateEpoRepresentativeGatePure({
    applicants: [{ name: "US", residenceState: "US" }],
    representative: { name: "Not EPA", isEuropeanPatentAttorney: false, credentialActive: false },
  });
  assert.equal(nonEpcInvalidRep.findings[0].code, "EPO_ART_134_EUROPEAN_PATENT_ATTORNEY_REQUIRED");
  const nonEpcValidRep = evaluateEpoRepresentativeGatePure({
    applicants: [{ name: "US", residenceState: "US" }],
    representative: { userId: "ep_attr", name: "EPA", isEuropeanPatentAttorney: true, credentialActive: true, registrationNumber: "EP-EPA-0001" },
  });
  assert.equal(nonEpcValidRep.ok, true);
  assert.equal(nonEpcValidRep.poaRequired, true);
  const epcSelf = evaluateEpoRepresentativeGatePure({ applicants: [{ name: "DE", residenceState: "DE" }], representative: null });
  assert.equal(epcSelf.ok, true);
  assert.equal(epcSelf.representativeRequired, false);
  const epcInvalidRep = evaluateEpoRepresentativeGatePure({
    applicants: [{ name: "DE", residenceState: "DE" }],
    representative: { name: "Unverified", isEuropeanPatentAttorney: true, credentialActive: false },
  });
  assert.equal(epcInvalidRep.findings[0].code, "EPO_ART_134_EUROPEAN_PATENT_ATTORNEY_REQUIRED");

  // Rule 43(1) two-part and Rule 43(7) reference signs linters, incl. DE/FR delimiters.
  const onePart: CanonicalClaim[] = [{ id: "C1", number: 1, type: "independent", text: "A device comprising a housing (10) and a latch." }];
  const twoPart: CanonicalClaim[] = [{ id: "C1", number: 1, type: "independent", text: "A device comprising a housing (10), characterised in that the latch is spring-loaded." }];
  const bareSign: CanonicalClaim[] = [{ id: "C1", number: 1, type: "independent", text: "A device comprising a housing 10, characterised in that the latch is spring-loaded." }];
  const germanTwoPart: CanonicalClaim[] = [{ id: "C1", number: 1, type: "independent", text: "Vorrichtung mit einem Gehäuse (10), dadurch gekennzeichnet, dass eine Feder vorgesehen ist." }];
  const frenchTwoPart: CanonicalClaim[] = [{ id: "C1", number: 1, type: "independent", text: "Dispositif comprenant un boîtier (10), caractérisé en ce que le loquet est sollicité par ressort." }];
  assert.equal(lintEpoRule43_1(onePart)[0].code, "EPO_RULE_43_1_TWO_PART_MISSING");
  assert.equal(lintEpoRule43_1(twoPart).length, 0);
  assert.equal(lintEpoRule43_1(germanTwoPart).length, 0);
  assert.equal(lintEpoRule43_1(frenchTwoPart).length, 0);
  assert.ok(lintEpoRule43_7(twoPart, ["10"]).length === 0);
  const bareFindings = lintEpoRule43_7(bareSign, ["10"]);
  assert.ok(bareFindings.some((finding) => finding.code === "EPO_RULE_43_7_UNPARENTHESIZED_REFERENCE_SIGN"));
  const unknownSign = lintEpoRule43_7([{ ...twoPart[0], text: "A device (99), characterised in that it folds." }], ["10"]);
  assert.ok(unknownSign.some((finding) => finding.code === "EPO_RULE_43_7_UNKNOWN_REFERENCE_SIGN"));
  assert.equal(runEpoClaimLinters(twoPart, ["10"]).ok, true);
  assert.equal(runEpoClaimLinters(onePart, ["10"]).ok, false);

  // Art. 123(2) whole-application audit, zero-waiver.
  const cleanIr = epoIr();
  const addedIr = addedMatterEpoIr();
  const cleanAudit = auditEpoAddedMatter(cleanIr, cleanIr.asFiledBaseline);
  assert.equal(cleanAudit.ok, true);
  assert.equal(cleanAudit.zeroWaiver, true);
  assert.equal(cleanAudit.findingsCount, 0);
  assert.match(cleanAudit.auditSha256, /^[0-9a-f]{64}$/);
  const addedAudit = auditEpoAddedMatter(addedIr, cleanIr.asFiledBaseline);
  assert.equal(addedAudit.ok, false);
  assert.equal(addedAudit.zeroWaiver, true);
  assert.ok(addedAudit.findings.length > 0);
  assert.ok(addedAudit.findings.every((finding) => finding.code === "ADDED_MATTER" && finding.waiverAllowed === false));
  const titleAdded = auditEpoAddedMatter({ ...cleanIr, title: "Synthetic folding ramp with added quantum coating" }, cleanIr.asFiledBaseline);
  assert.equal(titleAdded.ok, false);
  assert.ok(titleAdded.findings.some((finding) => finding.component === "title"));
  const claimAdded = auditEpoAddedMatter({
    ...cleanIr,
    claims: [{ ...cleanIr.claims[0], text: "A device comprising a housing (10), wherein the latch is spring-loaded and a laser scanner is mounted." }],
  }, cleanIr.asFiledBaseline);
  assert.equal(claimAdded.ok, false);
  assert.ok(claimAdded.findings.some((finding) => finding.component === "claim"));
  const missingBaseline = auditEpoAddedMatter({ ...cleanIr, asFiledBaseline: undefined });
  assert.equal(missingBaseline.ok, false);
  assert.equal(missingBaseline.findings[0].code, "BASELINE_MISSING");

  // Route gating (Euro-direct/Euro-PCT) and zero automated translation.
  assert.deepEqual(validateEpoRouteInputPure({ routeKind: "euro_direct", language: "EN", ir: { filingRoute: "direct" } }), { routeKind: "euro_direct", language: "EN", requiresLanguageMatch: true });
  assert.equal(validateEpoRouteInputPure({ routeKind: "euro_pct", language: "fr", ir: { filingRoute: "pct", internationalApplication: { pctApplicationNumber: "PCT/EP2026/000001" } } }).language, "FR");
  assert.throws(() => validateEpoRouteInputPure({ routeKind: "euro_pct", language: "EN", ir: { filingRoute: "direct" } }), (error: unknown) => error instanceof ProfileError && error.code === "euro_pct_requires_pct_application");
  assert.throws(() => validateEpoRouteInputPure({ routeKind: "euro_direct", language: "EN", ir: { filingRoute: "pct" } }), (error: unknown) => error instanceof ProfileError && error.code === "epo_route_mismatch");
  assert.throws(() => validateEpoRouteInputPure({ routeKind: "euro_direct", language: "IT" }), (error: unknown) => error instanceof ProfileError && error.code === "epo_language_required");
  assert.throws(
    () => validateEpoTranslationArtifacts([], "en", "FR"),
    (error: unknown) => error instanceof ProfileError && error.code === "EPO_AUTO_TRANSLATION_FORBIDDEN",
  );
  assert.throws(
    () => validateEpoTranslationArtifacts([{ language: "FR", humanTranslated: false, machineTranslated: true, contentBase64: "aGVsbG8=" }], "en", "FR"),
    (error: unknown) => error instanceof ProfileError && error.code === "EPO_AUTO_TRANSLATION_FORBIDDEN",
  );
  const humanTranslation = validateEpoTranslationArtifacts([{ name: "fr.txt", language: "FR", humanTranslated: true, contentBase64: "aGVsbG8=" }], "en", "FR");
  assert.equal(humanTranslation.length, 1);
  assert.equal(humanTranslation[0].passThrough, true);
  assert.equal(humanTranslation[0].transformed, false);

  // Pure EPO package builder: Form 1001/1200, EPO DOCX, POA blank signature, drawings, EUR fees.
  const variantClaims: CanonicalClaim[] = [{
    id: "C1", number: 1, type: "independent",
    text: "A device comprising a housing (10), characterised in that the latch is spring-loaded.",
  }];
  const euroPctPureIr = epoIr({
    irRevisionId: "ir-ep-pure-pct",
    filingRoute: "pct",
    internationalApplication: { pctApplicationNumber: "PCT/US2026/000001", internationalFilingDate: "2026-01-10" },
  });
  const euroPctPureAudit = auditEpoAddedMatter(euroPctPureIr, euroPctPureIr.asFiledBaseline);
  const epoBuild = buildEpoPackage({
    ir: euroPctPureIr,
    routeKind: "euro_pct",
    language: "FR",
    verificationId: "verification-ep-1",
    feeSchedule: DEFAULT_FEE_SCHEDULES.epo,
    claims: variantClaims,
    translationArtifacts: [{ name: "fr.txt", language: "FR", humanTranslated: true, contentBase64: "aGVsbG8=" }],
    drawings: euroPctPureIr.drawingArtifacts ?? [],
    representative: { userId: "ep_attr", name: "EP Attorney", registrationNumber: "EP-EPA-0001", isEuropeanPatentAttorney: true, credentialActive: true },
    applicants: euroPctPureIr.applicants,
    attestationId: "att-1",
    epPractitionerUserId: "ep_attr",
    epCredentialId: "cred-1",
    audit: euroPctPureAudit,
  });
  const epoNames = epoBuild.artifacts.map((artifact) => artifact.name);
  assert.ok(epoNames.includes("epo-form-1001-draft.json"));
  assert.ok(epoNames.includes("epo-form-1200-draft.json"));
  assert.ok(epoNames.includes("epo-application.docx"));
  assert.ok(epoNames.includes("epo-poa.docx"));
  assert.ok(epoNames.includes("drawings/fig1.pdf"));
  assert.ok(epoNames.includes("translations/fr.txt"));
  assert.ok(epoNames.includes("epo-fee-estimate.json"));
  assert.equal(epoBuild.feeEstimate.currency, "EUR");
  assert.equal(epoBuild.feeEstimate.excludesAgentAndAttorneyFees, true);
  const poaArtifact = epoBuild.artifacts.find((artifact) => artifact.name === "epo-poa.docx")!;
  assert.ok(poaArtifact.content.toString("utf8").includes("Signature: ______________________________"));
  const form1001 = epoBuild.artifacts.find((artifact) => artifact.name === "epo-form-1001-draft.json")!;
  const form1001Json = JSON.parse(form1001.content.toString("utf8"));
  assert.match(form1001Json.signatureBlock, /blank/i);
  assert.equal(form1001Json.autoTranslation, false);
  assert.equal(epoBuild.manifest.autoTranslation, false);
  const epoManifest = epoBuild.manifest as Record<string, any>;
  assert.equal(epoManifest.art123_2.zeroWaiver, true);
  assert.equal(epoManifest.myepo.readOnlyOnly, true);
  assert.equal(epoManifest.myepo.tokensAtRest, false);
  assert.equal(epoBuild.manifest.signatures, "blank");

  // MyEPO read-only OAuth: scopes, PKCE URL, memory-only token, zero storage.
  assert.deepEqual(validateMyepoScopes(MYEPO_READ_ONLY_SCOPES), [...MYEPO_READ_ONLY_SCOPES]);
  for (const forbidden of ["myepo:online-filing:write", "myepo:submit", "myepo:write", "epo:online-filing", "myepo:delete"]) {
    assert.throws(
      () => validateMyepoScopes(["openid", "myepo:read", forbidden]),
      (error: unknown) => error instanceof ProfileError && error.code === "myepo_scope_forbidden",
      forbidden,
    );
  }
  assert.throws(() => validateMyepoScopes(["openid"]), (error: unknown) => error instanceof ProfileError && error.code === "myepo_scope_forbidden");
  assert.equal(MYEPO_READ_ONLY_SCOPE_POLICY.tokenStorage, "memory-only");
  assert.equal(MYEPO_READ_ONLY_SCOPE_POLICY.excludesOnlineFiling2WriteScopes, true);
  const tokenRequests: Array<{ url: string; body: string; method: string }> = [];
  const mockFetch: typeof fetch = async (input, init) => {
    tokenRequests.push({ url: String(input), body: String(init?.body ?? ""), method: init?.method ?? "GET" });
    if ((init?.method ?? "GET") === "GET") {
      assert.equal(String(input).startsWith("https://myepo.example.invalid/myepo/read/"), true);
      return new Response(JSON.stringify({ applications: [] }), { status: 200, headers: { "content-type": "application/json" } });
    }
    return new Response(JSON.stringify({
      access_token: "memory-access-token-never-at-rest",
      token_type: "Bearer",
      expires_in: 3600,
      scope: "openid profile myepo:read",
    }), { status: 200, headers: { "content-type": "application/json" } });
  };
  let myepoNow = new Date("2026-01-15T12:00:00.000Z");
  const myepo = createMyepoReadOnlyConnection({
    authorizationEndpoint: "https://myepo.example.invalid/oauth2/authorize",
    tokenEndpoint: "https://myepo.example.invalid/oauth2/token",
    clientId: "myepo-readonly-client",
    redirectUri: "https://app.example.invalid/myepo/callback",
    fetchImpl: mockFetch,
    now: () => myepoNow,
  });
  const auth = myepo.authorizationUrl();
  const authUrl = new URL(auth.url);
  assert.equal(authUrl.searchParams.get("response_type"), "code");
  assert.equal(authUrl.searchParams.get("code_challenge_method"), "S256");
  assert.equal(authUrl.searchParams.get("scope"), "openid profile myepo:read");
  assert.ok(authUrl.searchParams.get("code_challenge"));
  assert.ok(auth.codeVerifier);
  await assert.rejects(myepo.exchangeCode("code-1", "wrong-state"), (error: unknown) => error instanceof ProfileError && error.code === "myepo_state_mismatch");
  const exchanged = await myepo.exchangeCode("code-1", auth.state);
  assert.equal(exchanged.connected, true);
  assert.equal(exchanged.tokenStoredAtRest, false);
  assert.equal(tokenRequests.length, 1);
  assert.match(tokenRequests[0].body, /code_verifier=/);
  assert.match(tokenRequests[0].body, /grant_type=authorization_code/);
  const state = myepo.connectionState();
  assert.equal(state.readOnly, true);
  assert.equal(state.connected, true);
  assert.equal(state.tokenStoredAtRest, false);
  assert.equal(state.tokenInMemoryOnly, true);
  assert.equal("accessToken" in state, false);
  assert.equal(JSON.stringify(state).includes("memory-access-token"), false);
  const readResult = await myepo.readOnlyGet("/myepo/read/applications");
  assert.deepEqual(readResult, { applications: [] });
  await assert.rejects(myepo.readOnlyGet("/myepo/online-filing/submit"), (error: unknown) => error instanceof ProfileError && error.code === "myepo_scope_forbidden");
  myepoNow = new Date(myepoNow.getTime() + 3601 * 1000);
  assert.equal(myepo.connectionState().connected, false);
  myepo.disconnect();
  assert.equal(myepo.connectionState().connected, false);
  const badScopeFetch: typeof fetch = async () => new Response(JSON.stringify({
    access_token: "token", token_type: "Bearer", expires_in: 3600,
    scope: "openid myepo:read myepo:online-filing:write",
  }), { status: 200, headers: { "content-type": "application/json" } });
  const badScopeConnection = createMyepoReadOnlyConnection({
    authorizationEndpoint: "https://myepo.example.invalid/oauth2/authorize",
    tokenEndpoint: "https://myepo.example.invalid/oauth2/token",
    clientId: "myepo-readonly-client",
    redirectUri: "https://app.example.invalid/myepo/callback",
    fetchImpl: badScopeFetch,
  });
  const badAuth = badScopeConnection.authorizationUrl();
  await assert.rejects(badScopeConnection.exchangeCode("code-2", badAuth.state), (error: unknown) => error instanceof ProfileError && error.code === "myepo_scope_forbidden");

  // Synthetic EP golden fixtures + T0/T2 eval hooks.
  assert.ok(EPO_GOLDEN_FIXTURES.length >= 12);
  assert.ok(EPO_GOLDEN_FIXTURES.every((fixture) => fixture.synthetic === true));
  const t0 = runEpoT0EvalSuite();
  assert.equal(t0.tier, "T0");
  assert.equal(t0.failed, 0);
  assert.equal(t0.passed, t0.total);
  const t0Hook = epoT0EvalHook();
  assert.equal(t0Hook.liveGateway, false);
  assert.equal(t0Hook.spendUsdCap, 0);
  assert.equal(t0Hook.run().failed, 0);
  const t2Hook = epoT2EvalHook();
  assert.equal(t2Hook.tier, "T2");
  assert.equal(t2Hook.liveGateway, true);
  assert.equal(t2Hook.maxSignOffMonths, 12);
  assert.ok(EPO_T2_EVAL_FIXTURES.length >= 2);
  for (const fixture of EPO_T2_EVAL_FIXTURES) {
    assert.equal(fixture.synthetic, true);
    const months = (new Date(fixture.signOff.expiresAt).getTime() - new Date(fixture.signOff.signedOffAt).getTime()) / (365 * DAY);
    assert.ok(months <= 12, fixture.id);
    assert.ok(EPO_GOLDEN_FIXTURES.some((t0Fixture) => t0Fixture.id === fixture.fixtureRef));
  }
});

test("CN/JP/KR pure helpers: English PCT source gating, CN Art. 19, local linters, coverage/parity, kit/reference draft/bundle", () => {
  const ir = cnIr();
  assert.equal(validateNationalPhaseSourceIr(ir).irRevisionId, "ir-cn-001");
  assert.throws(
    () => validateNationalPhaseSourceIr(cnIr({ sourceLanguage: "zh-CN" })),
    (error: unknown) => error instanceof ProfileError && error.code === "NATIONAL_PHASE_ENGLISH_SOURCE_REQUIRED",
  );
  assert.throws(
    () => validateNationalPhaseSourceIr(cnIr({ filingRoute: "direct", internationalApplication: undefined })),
    (error: unknown) => error instanceof ProfileError && error.code === "PARIS_ROUTE_DIRECT_FORBIDDEN",
  );
  assert.throws(
    () => validateNationalPhaseSourceIr(ir, { routeKind: "paris_direct" }),
    (error: unknown) => error instanceof ProfileError && error.code === "PARIS_ROUTE_DIRECT_FORBIDDEN",
  );
  assert.throws(
    () => validateNationalPhaseSourceIr(cnIr({ filingRoute: "pct", internationalApplication: undefined })),
    (error: unknown) => error instanceof ProfileError && error.code === "NATIONAL_PHASE_REQUIRES_PCT_ROUTE",
  );

  // CN Art. 19 secrecy gate.
  assert.equal(checkCnArt19SecrecyGate(ir).status, "cleared");
  assert.equal(checkCnArt19SecrecyGate(cnIr({ ffl: { cnArt19: "not_required" } })).status, "not_required");
  assert.throws(
    () => checkCnArt19SecrecyGate(cnIr({ ffl: { cnArt19: "pending" } })),
    (error: unknown) => error instanceof ProfileError && error.code === "CN_ART19_SECRECY_EXAMINATION_REQUIRED",
  );
  assert.throws(
    () => checkCnArt19SecrecyGate(cnIr({ ffl: undefined })),
    (error: unknown) => error instanceof ProfileError && error.code === "CN_ART19_SECRECY_EXAMINATION_REQUIRED",
  );
  assert.throws(
    () => checkCnArt19SecrecyGate(cnIr({ ffl: { cnArt19: "cleared" } })),
    (error: unknown) => error instanceof ProfileError && error.code === "CN_ART19_SECRECY_EXAMINATION_REQUIRED",
  );

  // CN two-part claims linter (Chinese and English markers).
  assert.equal(lintCnTwoPartClaims([{ id: "C1", number: 1, type: "independent", text: "一种折叠坡道，其特征在于，包括铰链。" }]).length, 0);
  assert.equal(lintCnTwoPartClaims([{ id: "C1", number: 1, type: "independent", text: "A folding ramp comprising a hinge, characterized in that the hinge locks." }]).length, 0);
  const cnBad = lintCnTwoPartClaims([{ id: "C1", number: 1, type: "independent", text: "一种折叠坡道，包括铰链。" }]);
  assert.equal(cnBad[0].code, "CN_TWO_PART_MISSING");
  assert.ok(lintCnTwoPartClaims([{ id: "C1", number: 1, type: "independent", text: "其特征在于。" }]).some((finding) => finding.code === "CN_TWO_PART_PREAMBLE_MISSING"));

  // JP / KR multiple-dependent-on-multiple-dependent prohibition.
  const multiClaims: CanonicalClaim[] = [
    { id: "C1", number: 1, type: "independent", text: "A folding ramp comprising a hinge." },
    { id: "C2", number: 2, type: "dependent", text: "The ramp of claim 1, comprising a latch.", dependsOn: ["C1"] },
    { id: "C3", number: 3, type: "dependent", text: "The ramp of claim 1 or 2, comprising a spring.", dependsOn: ["C1", "C2"] },
    { id: "C4", number: 4, type: "dependent", text: "The ramp of claim 1 or 3, comprising a stop.", dependsOn: ["C1", "C3"] },
  ];
  assert.equal(lintJpKrMultiDependent(multiClaims.slice(0, 3), "JP").length, 0);
  const jpFindings = lintJpKrMultiDependent(multiClaims, "JP");
  assert.equal(jpFindings[0].code, "JP_MULTI_MULTI_DEPENDENT");
  assert.equal(jpFindings[0].claimId, "C4");
  assert.equal((jpFindings[0].detail as { dependencyClaimId: string }).dependencyClaimId, "C3");
  const krFindings = lintJpKrMultiDependent(multiClaims, "KR");
  assert.equal(krFindings[0].code, "KR_MULTI_MULTI_DEPENDENT");
  const textParsedMulti: CanonicalClaim[] = [
    { id: "C1", number: 1, type: "independent", text: "A folding ramp comprising a hinge." },
    { id: "C2", number: 2, type: "dependent", text: "The ramp of claim 1, comprising a latch." },
    { id: "C3", number: 3, type: "dependent", text: "The ramp of claim 1 or 2, comprising a spring." },
    { id: "C4", number: 4, type: "dependent", text: "The ramp of claim 1 or 3, comprising a stop." },
  ];
  assert.ok(lintJpKrMultiDependent(textParsedMulti, "JP").some((finding) => finding.code === "JP_MULTI_MULTI_DEPENDENT"));

  // Translation Kit, hash binding, watermarked reference draft outside bundle, coverage/parity.
  const handoffId = "handoff-pure-1";
  const kitBuild = buildTranslationKit({
    handoffId,
    matterId: "matter-1",
    jurisdiction: "CN",
    profile: INTERNATIONAL_PROFILES[PROFILE_KEYS.cn],
    localAgentGrantId: "grant-1",
    localAgentUserId: "local_agent_cn",
    ir,
    irSha256: canonicalIrHash(ir),
  });
  const kit = kitBuild.kit;
  assert.equal(kit.targetLanguage, "zh-CN");
  assert.equal(kit.sourceLanguage, "en");
  assert.equal(kit.localAgentAuthority, "CN Art. 18");
  assert.equal(kit.autonomousFiling, false);
  assert.equal(kit.translationAttestationRequired, true);
  assert.equal(kit.referenceDraftExcludedFromFilingBundle, true);
  assert.equal(kit.segments.length, canonicalSegments(ir).length);
  assert.equal(kit.claimStructure[0].claimId, "C1");

  const segmentMap: Record<string, string> = {};
  for (const segment of kit.segments) {
    segmentMap[segment.segmentId] = segment.kind === "claim"
      ? "一种合成坡道折叠方法，包括释放闩锁(10)，其特征在于，所述闩锁在展开时锁定。"
      : `中文译文：${segment.sourceText}`;
  }
  assert.equal(checkSegmentCoverage(kit.segments, segmentMap).length, 0);
  assert.ok(checkSegmentCoverage(kit.segments, { ...segmentMap, "SEG.TITLE": undefined as unknown as string }).some((finding) => finding.code === "TRANSLATION_SEGMENT_EMPTY"));
  const missingMap = { ...segmentMap };
  delete missingMap["SEG.ABSTRACT"];
  assert.ok(checkSegmentCoverage(kit.segments, missingMap).some((finding) => finding.code === "TRANSLATION_SEGMENT_MISSING"));
  assert.ok(checkSegmentCoverage(kit.segments, { ...segmentMap, "EXTRA": "x" }).some((finding) => finding.code === "TRANSLATION_SEGMENT_UNKNOWN"));
  assert.equal(checkStructuralParity(ir, kit, segmentMap).ok, true);
  const missingSignMap = { ...segmentMap };
  missingSignMap["SEG.CLAIM.C1"] = "一种合成坡道折叠方法，其特征在于，所述闩锁在展开时锁定。";
  const parityMissingSign = checkStructuralParity(ir, kit, missingSignMap);
  assert.equal(parityMissingSign.ok, false);
  assert.ok(parityMissingSign.findings.some((finding) => finding.code === "STRUCTURAL_PARITY_REFERENCE_SIGN_MISSING"));
  const changedDependencyMap = { ...segmentMap };
  changedDependencyMap["SEG.CLAIM.C1"] = "一种合成坡道折叠方法，包括释放闩锁(10)，其特征在于，根据权利要求2所述的方法。";
  changedDependencyMap["SEG.DESC.0001"] = "中文译文：The synthetic folding ramp has a hinge.";
  // Dependency change only applies to dependent claims; build a dependent claim fixture for parity check.
  const depIr = { ...ir, claims: [
    { id: "C1", number: 1, type: "independent" as const, text: "A folding ramp comprising a hinge (10).", referenceSigns: ["10"] },
    { id: "C2", number: 2, type: "dependent" as const, text: "The ramp of claim 1, comprising a latch.", dependsOn: ["C1"] },
  ] };
  const depKit = buildTranslationKit({
    handoffId: "handoff-pure-dep", matterId: "matter-1", jurisdiction: "JP",
    profile: INTERNATIONAL_PROFILES[PROFILE_KEYS.jp], localAgentGrantId: "grant-1",
    ir: depIr as CanonicalIr, irSha256: sha256("ir-dep"),
  }).kit;
  const depMap: Record<string, string> = {};
  for (const segment of depKit.segments) {
    depMap[segment.segmentId] = segment.kind === "claim"
      ? (segment.claimId === "C2" ? "請求項1に記載のヒンジ(10)を備える坡道。" : "ヒンジ(10)を備える折り畳み式坡道。")
      : `JP:${segment.sourceText}`;
  }
  const depParity = checkStructuralParity(depIr as CanonicalIr, depKit, depMap);
  assert.equal(depParity.ok, true);

  const translationHash = computeTranslationHash(segmentMap);
  const attestationHash = computeTranslationAttestationHash({
    attestationId: "att-1", uploadId: "upload-1", handoffId,
    targetLanguage: "zh-CN", translationSha256: translationHash,
    sourceIrSha256: canonicalIrHash(ir), attestedByUserId: "local_agent_cn",
    statement: "I translated this text accurately.", attestedAt: "2026-01-15T12:00:00.000Z",
  });
  assert.match(translationHash, /^[0-9a-f]{64}$/);
  assert.match(attestationHash, /^[0-9a-f]{64}$/);
  const referenceDraft = buildWatermarkedReferenceDraft({ handoffId, jurisdiction: "CN", targetLanguage: "zh-CN", ir });
  assert.equal(referenceDraft.insideFilingBundle, false);
  assert.equal(referenceDraft.excludedFromFilingBundle, true);
  assert.match(referenceDraft.watermark, /REFERENCE DRAFT — NOT FOR FILING — OUTSIDE FILING BUNDLE/);
  assert.ok(Buffer.from(referenceDraft.contentBase64, "base64").toString("utf8").includes("REFERENCE DRAFT — NOT FOR FILING — OUTSIDE FILING BUNDLE"));

  const bundle = buildNationalFilingBundle({
    ir,
    profile: INTERNATIONAL_PROFILES[PROFILE_KEYS.cn],
    jurisdiction: "CN",
    handoffId,
    localAgentGrantId: "grant-1",
    localAgentUserId: "local_agent_cn",
    verificationId: "verification-cn-1",
    feeSchedule: DEFAULT_FEE_SCHEDULES["cn-national-phase"],
    kit,
    segmentMap,
    translationSha256: translationHash,
    attestation: {
      attestationId: "att-1", uploadId: "upload-1", attestedByUserId: "local_agent_cn",
      statement: "I translated this text accurately.", targetLanguage: "zh-CN",
      translationSha256: translationHash, sourceIrSha256: canonicalIrHash(ir),
      handoffId, attestedAt: "2026-01-15T12:00:00.000Z", attestationSha256: attestationHash,
    },
    drawings: ir.drawingArtifacts ?? [],
    referenceDraftSha256: referenceDraft.sha256,
  });
  const bundleNames = bundle.artifacts.map((artifact) => artifact.name);
  assert.ok(bundleNames.includes("local-agent-claims-CN.docx"));
  assert.ok(bundleNames.includes("local-agent-description-CN.docx"));
  assert.ok(bundleNames.includes("drawings/fig1.pdf"));
  assert.ok(bundleNames.includes("translation-segments.json"));
  assert.ok(bundleNames.includes("translation-attestation.json"));
  assert.ok(bundleNames.includes("cn-fee-estimate.json"));
  assert.ok(!bundleNames.some((name) => name.includes("reference-draft")));
  assert.equal(bundle.manifest.zeroAutonomousFiling, true);
  assert.equal(bundle.manifest.filingChannel, "local_agent_human_submission");
  assert.equal(bundle.manifest.localAgentAuthority, "CN Art. 18");
  const bundleManifest = bundle.manifest as Record<string, any>;
  assert.equal(bundleManifest.feeEstimate.currency, "CNY");
  assert.equal(bundleManifest.feeEstimate.excludesAgentAndAttorneyFees, true);
  assert.equal(bundleManifest.referenceDraft.excludedFromFilingBundle, true);
  assert.equal(bundleManifest.referenceDraft.insideFilingBundle, false);
  assert.equal(bundleManifest.referenceDraft.sha256, referenceDraft.sha256);
});

test("EPO DB profile: Art. 133(2)/134 gate, EPA register verification/expiry, Rule 43 variants, zero-waiver Art. 123(2), Euro-direct/Euro-PCT packages and MyEPO zero tokens", { timeout: 180_000 }, async (t) => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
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
  const migrations = (await readdir(new URL("../../db/migrations/", import.meta.url))).filter((file) => file.endsWith(".sql")).sort();
  for (const file of migrations) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }
  const verifyRoles = await readFile(new URL("../../db/verify-roles.sql", import.meta.url), "utf8");
  for (const [pool, login] of [[schema, "patent_schema"], [web, "patent_web"], [worker, "patent_worker"]] as const) {
    assert.deepEqual((await pool.query(verifyRoles)).rows, [{ login, restricted_login: true, schema_permissions: true, table_permissions: true }]);
  }

  let clock = new Date("2026-01-15T12:00:00.000Z");
  const now = () => clock;
  const advanceDays = (days: number) => { clock = new Date(clock.getTime() + days * DAY); };
  const identities = new Map<string, UserIdentity | null>();
  let currentUser = "";
  const asUser = async <T>(identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentUser = identity?.id ?? "";
    identities.set(currentUser, identity);
    return run();
  };
  const readIdentity = async () => identities.get(currentUser) ?? null;
  const ops = makeInternationalProfileOperations(web, readIdentity, { now, operatorPool: schema });
  const webOnlyOps = makeInternationalProfileOperations(web, readIdentity, { now });
  const epo = makeEpoProfileOperations(web, readIdentity, { now });
  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const json = async <T = Record<string, any>>(response: Response): Promise<T> => response.json() as Promise<T>;
  const withRuntimeRole = async <T>(
    pool: Pool,
    context: { tenantId: string; userId: string; now: Date },
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> => {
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
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  };

  const firmOwner: TestIdentity = {
    id: "user_firm_owner", email: "owner@firm.example.test", emailVerified: true,
    orgId: "org_firm_epo", orgRole: "tenant_owner", orgName: "EPO Firm LLP",
  };
  const epPractitioner: TestIdentity = {
    id: "user_ep_practitioner", email: "epa@firm.example.test", emailVerified: true,
    orgId: "org_firm_epo", orgRole: "practitioner",
  };
  const firmContext = await asUser(firmOwner, async () => json(await tenancy.context()));
  assert.equal((await asUser(epPractitioner, () => tenancy.context())).status, 200);
  const firmMatterRes = await asUser(firmOwner, () => tenancy.createMatter({ title: "Synthetic EPO matter" }));
  assert.equal(firmMatterRes.status, 201);
  const firmMatterId = (await json(firmMatterRes)).matterId;
  assert.equal((await asUser(firmOwner, () => tenancy.grantMatterMember(firmMatterId, {
    userId: epPractitioner.id, role: "practitioner_reviewer",
  }))).status, 201);

  await t.test("EPO verification enablement, EPA register credential verification and expiry revalidation shape", async () => {
    const blocked = await asUser(firmOwner, () => ops.selectRoute(firmMatterId, {
      profileKey: PROFILE_KEYS.epo, profileVersion: PROFILE_VERSION, routeKind: "euro_direct", language: "EN",
    }));
    assert.equal(blocked.status, 409);
    assert.equal((await json(blocked)).code, "profile_hard_stop");
    const badRows = verificationPayload(PROFILE_KEYS.epo, clock);
    badRows.fflLocusRows = badRows.fflLocusRows.filter((row) => row.category !== "member_state");
    assert.equal((await asUser(firmOwner, () => ops.registerProfileVerification(badRows))).status, 422);
    // Negative test: patent_web without operator role is denied even if app.platform_operator GUC is spoofed.
    const spoofedReg = await asUser(firmOwner, async () => {
      const client = await web.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT set_config('app.platform_operator', 'true', true)");
        await assert.rejects(
          () => client.query("SELECT patent.register_profile_verification($1::jsonb, $2::timestamptz)", [JSON.stringify(verificationPayload(PROFILE_KEYS.epo, clock)), clock.toISOString()]),
          /permission denied|platform_operator_required/,
        );
        await client.query("ROLLBACK");
      } finally {
        client.release();
      }
      return webOnlyOps.registerProfileVerification(verificationPayload(PROFILE_KEYS.epo, clock));
    });
    assert.equal(spoofedReg.status, 403);
    const registered = await asUser(firmOwner, () => ops.registerProfileVerification(verificationPayload(PROFILE_KEYS.epo, clock)));
    assert.equal(registered.status, 201);
    const record = await json(registered);
    assert.equal((await asUser(firmOwner, () => webOnlyOps.enableProfile(PROFILE_KEYS.epo, PROFILE_VERSION, {
      verificationId: record.verificationId, reason: "Unauthorized web attempt.",
    }))).status, 403);
    assert.equal((await asUser(firmOwner, () => ops.enableProfile(PROFILE_KEYS.epo, PROFILE_VERSION, {
      verificationId: record.verificationId, reason: "Audited enablement of verified EPO profile.",
    }))).status, 200);
    const badLanguage = await asUser(firmOwner, () => ops.selectRoute(firmMatterId, {
      profileKey: PROFILE_KEYS.epo, profileVersion: PROFILE_VERSION, routeKind: "euro_direct", language: "IT",
    }));
    assert.equal(badLanguage.status, 422);
    assert.equal((await json(badLanguage)).code, "epo_language_required");
    const selected = await asUser(firmOwner, () => ops.selectRoute(firmMatterId, {
      profileKey: PROFILE_KEYS.epo, profileVersion: PROFILE_VERSION, routeKind: "euro_direct", language: "EN",
    }));
    assert.equal(selected.status, 201);

    const credential = await asUser(firmOwner, () => ops.registerInternationalPractitionerCredential(credentialPayload(epPractitioner.id, "EP", clock)));
    assert.equal(credential.status, 201);
    const credentialBody = await json(credential);
    assert.match(credentialBody.credentialId, /^[0-9a-f-]{36}$/);
    const status = await asUser(epPractitioner, () => ops.internationalPractitionerStatus(epPractitioner.id, "EP"));
    assert.equal(status.status, 200);
    const statusBody = await json(status);
    assert.equal(statusBody.active, true);
    assert.equal(statusBody.verifiedForTenant, true);
    assert.equal(statusBody.expired, false);
    assert.equal(statusBody.registerType, "EPO_EUROPEAN_PATENT_ATTORNEY");
    // Duplicate/invalid register type is rejected.
    assert.equal((await asUser(firmOwner, () => ops.registerInternationalPractitionerCredential({
      ...credentialPayload(epPractitioner.id, "EP", clock), registerType: "CNIPA_PATENT_AGENT",
    }))).status, 422);
    // No MyEPO token/credential storage exists in the schema.
    const tokenColumns = await withRuntimeRole(web, { tenantId: firmContext.tenantId, userId: firmOwner.id, now: clock }, async (client) => (await client.query(
      `SELECT table_name, column_name FROM information_schema.columns
        WHERE table_schema = 'patent' AND table_name LIKE '%profile%'
          AND (column_name ILIKE '%token%' OR column_name ILIKE '%secret%' OR column_name ILIKE '%password%')`,
    )).rows);
    assert.deepEqual(tokenColumns, []);
  });

  await t.test("Art. 133(2)/134 gate, Rule 43 linters backed by approved presentational variant, zero-waiver Art. 123(2) and Euro-direct package sealing", async () => {
    const cleanIr = epoIr();
    const addedIr = addedMatterEpoIr();
    const rep = { userId: epPractitioner.id, name: "EP Attorney", registrationNumber: "EP-EPA-0001" };

    // Non-EPC applicant without representative / with unverified representative.
    const noRep = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: cleanIr, routeKind: "euro_direct", language: "EN", drawings: cleanIr.drawingArtifacts,
    }));
    assert.equal(noRep.status, 409);
    assert.equal((await json(noRep)).code, "EPO_ART_133_2_REPRESENTATIVE_REQUIRED");
    const invalidRep = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: cleanIr, routeKind: "euro_direct", language: "EN",
      representative: { userId: "user_not_an_epa", name: "Unverified" },
      drawings: cleanIr.drawingArtifacts,
    }));
    assert.equal(invalidRep.status, 409);
    assert.equal((await json(invalidRep)).code, "EPO_ART_134_EUROPEAN_PATENT_ATTORNEY_REQUIRED");

    // Rule 43(1) linter blocks canonical one-part claims.
    const onePartBlocked = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: cleanIr, routeKind: "euro_direct", language: "EN", representative: rep,
      drawings: cleanIr.drawingArtifacts,
    }));
    assert.equal(onePartBlocked.status, 409);
    const onePartBody = await json(onePartBlocked);
    assert.equal(onePartBody.code, "EPO_RULE_LINTER_FAILED");
    assert.ok(onePartBody.details.findings.some((finding: { code: string }) => finding.code === "EPO_RULE_43_1_TWO_PART_MISSING"));

    // Presentational claim variant fixes two-part formatting/reference signs; approval is required.
    const sourceClaims = cleanIr.claims;
    const variantClaims: CanonicalClaim[] = [{
      id: "C1", number: 1, type: "independent", category: "device",
      text: "A device comprising a housing (10), characterised in that the latch is spring-loaded.",
      elements: [{ id: "C1.E1", text: "housing (10)" }, { id: "C1.E2", text: "spring-loaded latch" }],
      referenceSigns: ["10"],
    }];
    const variantRes = await asUser(firmOwner, () => ops.createClaimVariant(firmMatterId, {
      profileKey: PROFILE_KEYS.epo, profileVersion: PROFILE_VERSION,
      sourceClaims, variantClaims, sourceIrSha256: sha256("epo-ir-variant-source"),
      sourceClaimRevisionId: "claimrev-epo-1",
    }));
    assert.equal(variantRes.status, 201);
    const variant = await json(variantRes);
    assert.equal(variant.variantKind, "presentational");
    const unapproved = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: cleanIr, routeKind: "euro_direct", language: "EN", representative: rep,
      claimVariantId: variant.variantId, drawings: cleanIr.drawingArtifacts,
    }));
    assert.equal(unapproved.status, 409);
    assert.equal((await json(unapproved)).code, "claim_variant_not_approved");
    const ownerApprove = await asUser(firmOwner, () => ops.approveClaimVariant(firmMatterId, variant.variantId, {}));
    assert.equal(ownerApprove.status, 403);
    const approved = await asUser(epPractitioner, () => ops.approveClaimVariant(firmMatterId, variant.variantId, {
      note: "EP two-part formatting approved as presentational.",
    }));
    assert.equal(approved.status, 201);

    // Art. 123(2) zero-waiver audit and explicit verified EP practitioner attestation.
    const auditClean = await asUser(epPractitioner, () => epo.auditEpoArt123(firmMatterId, {
      ir: cleanIr, baseline: cleanIr.asFiledBaseline,
    }));
    assert.equal(auditClean.status, 200);
    assert.equal((await json(auditClean)).ok, true);
    const auditAdded = await asUser(epPractitioner, () => epo.auditEpoArt123(firmMatterId, {
      ir: addedIr, baseline: cleanIr.asFiledBaseline,
    }));
    assert.equal(auditAdded.status, 200);
    const auditAddedBody = await json(auditAdded);
    assert.equal(auditAddedBody.ok, false);
    assert.ok(auditAddedBody.findings.some((finding: { code: string }) => finding.code === "ADDED_MATTER"));

    const waiverAttempt = await asUser(epPractitioner, () => epo.attestEpoArt123(firmMatterId, {
      ir: cleanIr, baseline: cleanIr.asFiledBaseline, routeKind: "euro_direct", language: "EN",
      statement: "attempted waiver", waiver: { reason: "ignore added matter" },
    }));
    assert.equal(waiverAttempt.status, 422);
    assert.equal((await json(waiverAttempt)).code, "EPO_ART123_2_ZERO_WAIVER");
    const addedAttestation = await asUser(epPractitioner, () => epo.attestEpoArt123(firmMatterId, {
      ir: addedIr, baseline: cleanIr.asFiledBaseline, routeKind: "euro_direct", language: "EN",
      statement: "I attest whole-application basis.",
    }));
    assert.equal(addedAttestation.status, 409);
    assert.equal((await json(addedAttestation)).code, "EPO_ART123_2_ADDED_MATTER");
    const ownerAttestation = await asUser(firmOwner, () => epo.attestEpoArt123(firmMatterId, {
      ir: cleanIr, baseline: cleanIr.asFiledBaseline, routeKind: "euro_direct", language: "EN",
      statement: "Owner cannot attest.",
    }));
    assert.equal(ownerAttestation.status, 403);
    assert.equal((await json(ownerAttestation)).code, "EPO_EP_PRACTITIONER_REQUIRED");

    // Sealing without attestation is blocked; added-matter IR cannot seal; waivers rejected.
    const missingAttestation = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: cleanIr, routeKind: "euro_direct", language: "EN", representative: rep,
      claimVariantId: variant.variantId, drawings: cleanIr.drawingArtifacts,
    }));
    assert.equal(missingAttestation.status, 409);
    assert.equal((await json(missingAttestation)).code, "EPO_ART123_2_ATTESTATION_REQUIRED");
    const addedAssembly = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: addedIr, routeKind: "euro_direct", language: "EN", representative: rep,
      claimVariantId: variant.variantId, drawings: addedIr.drawingArtifacts,
    }));
    assert.equal(addedAssembly.status, 409);
    assert.equal((await json(addedAssembly)).code, "EPO_ART123_2_ADDED_MATTER");
    const assemblyWaiver = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: cleanIr, routeKind: "euro_direct", language: "EN", representative: rep,
      claimVariantId: variant.variantId, drawings: cleanIr.drawingArtifacts, waiver: { reason: "no" },
    }));
    assert.equal(assemblyWaiver.status, 422);
    assert.equal((await json(assemblyWaiver)).code, "EPO_ART123_2_ZERO_WAIVER");

    const attestationRes = await asUser(epPractitioner, () => epo.attestEpoArt123(firmMatterId, {
      ir: cleanIr, baseline: cleanIr.asFiledBaseline, routeKind: "euro_direct", language: "EN",
      statement: "I have audited the whole application against the as-filed baseline; no added matter.",
    }));
    assert.equal(attestationRes.status, 201);
    const attestation = await json(attestationRes);
    assert.equal(attestation.zeroWaiver, true);
    assert.equal(attestation.findingsCount, 0);
    assert.equal(attestation.epPractitionerUserId, epPractitioner.id);
    assert.match(attestation.attestationSha256, /^[0-9a-f]{64}$/);
    const attestationRows = await withRuntimeRole(web, {
      tenantId: firmContext.tenantId, userId: firmOwner.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT added_matter_findings_count, ir_sha256, audit_sha256 FROM patent.profile_ep_attestations WHERE attestation_id = $1",
      [attestation.attestationId],
    )).rows);
    assert.deepEqual(attestationRows, [{
      added_matter_findings_count: 0,
      ir_sha256: canonicalIrHash(cleanIr),
      audit_sha256: attestation.auditSha256,
    }]);
    await assert.rejects(adminDb.query("UPDATE patent.profile_ep_attestations SET statement = 'tampered'"));

    const assembled = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: cleanIr, routeKind: "euro_direct", language: "EN", representative: rep,
      claimVariantId: variant.variantId, drawings: cleanIr.drawingArtifacts,
      applicants: cleanIr.applicants,
    }));
    assert.equal(assembled.status, 201);
    const body = await json(assembled);
    assert.equal(body.status, "sealed");
    assert.equal(body.profileKey, PROFILE_KEYS.epo);
    assert.equal(body.routeKind, "euro_direct");
    assert.equal(body.language, "EN");
    const names = body.artifacts.map((artifact: { name: string }) => artifact.name);
    for (const required of ["epo-form-1001-draft.json", "epo-application.docx", "epo-poa.docx", "drawings/fig1.pdf", "epo-fee-estimate.json"]) {
      assert.ok(names.includes(required), `missing ${required}`);
    }
    assert.ok(!names.includes("epo-form-1200-draft.json"));
    assert.equal(body.manifest.autoTranslation, false);
    assert.equal(body.manifest.signatures, "blank");
    assert.equal(body.manifest.art123_2.zeroWaiver, true);
    assert.equal(body.manifest.art123_2.findingsCount, 0);
    assert.equal(body.manifest.art123_2.attestationId, attestation.attestationId);
    assert.equal(body.manifest.myepo.readOnlyOnly, true);
    assert.equal(body.manifest.myepo.tokensAtRest, false);
    assert.equal(body.manifest.representation.representativeRequired, true);
    assert.equal(body.manifest.representation.poaRequired, true);
    assert.equal(body.manifest.feeEstimate.currency, "EUR");
    assert.equal(body.manifest.feeEstimate.excludesAgentAndAttorneyFees, true);
    const drawingMeta = body.artifacts.find((artifact: { name: string }) => artifact.name === "drawings/fig1.pdf");
    assert.equal(drawingMeta.sha256, sha256(pdfa1bBytes));
    assert.equal(drawingMeta.passThrough, true);
    const packageRows = await withRuntimeRole(web, {
      tenantId: firmContext.tenantId, userId: firmOwner.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT status, manifest->>'autoTranslation' AS auto_translation, manifest->'art123_2'->>'zeroWaiver' AS zero_waiver FROM patent.profile_packages WHERE package_id = $1",
      [body.packageId],
    )).rows);
    assert.deepEqual(packageRows, [{ status: "sealed", auto_translation: "false", zero_waiver: "true" }]);
  });

  await t.test("Euro-PCT FR entry requires human translation pass-through (zero auto-translation), Form 1200 and EUR fees", async () => {
    const twoPartClaims: CanonicalClaim[] = [{
      id: "C1", number: 1, type: "independent", category: "device",
      text: "A device comprising a housing (10), characterised in that the latch is spring-loaded.",
      elements: [{ id: "C1.E1", text: "housing (10)" }, { id: "C1.E2", text: "spring-loaded latch" }],
      referenceSigns: ["10"],
    }];
    const euroPctIr = epoIr({
      irRevisionId: "ir-ep-pct-001",
      filingRoute: "pct",
      claims: twoPartClaims,
      asFiledBaseline: {
        title: "Synthetic folding ramp",
        abstract: "A synthetic folding ramp folds flat for transport.",
        description: "The synthetic folding ramp has a hinge.\n\nThe hinge locks when the ramp is deployed.",
        claims: twoPartClaims,
        drawings: [{ figureId: "FIG.1", caption: "Front view of the synthetic folding ramp.", referenceSigns: ["10"] }],
      },
      internationalApplication: {
        pctApplicationNumber: "PCT/US2026/000001",
        internationalFilingDate: "2026-01-10",
        ro: "RO/US",
        isa: "ISA/US",
      },
    });
    const rep = { userId: epPractitioner.id, name: "EP Attorney", registrationNumber: "EP-EPA-0001" };
    const routeMismatch = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: epoIr(), routeKind: "euro_pct", language: "EN", representative: rep,
      drawings: epoIr().drawingArtifacts,
    }));
    assert.equal(routeMismatch.status, 422);
    assert.equal((await json(routeMismatch)).code, "euro_pct_requires_pct_application");
    const wrongDirect = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: euroPctIr, routeKind: "euro_direct", language: "EN", representative: rep,
      drawings: euroPctIr.drawingArtifacts,
    }));
    assert.equal(wrongDirect.status, 409);
    assert.equal((await json(wrongDirect)).code, "epo_route_mismatch");
    const missingTranslation = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: euroPctIr, routeKind: "euro_pct", language: "FR", representative: rep,
      drawings: euroPctIr.drawingArtifacts,
    }));
    assert.equal(missingTranslation.status, 409);
    assert.equal((await json(missingTranslation)).code, "EPO_AUTO_TRANSLATION_FORBIDDEN");
    const machineTranslation = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: euroPctIr, routeKind: "euro_pct", language: "FR", representative: rep,
      translationArtifacts: [{ name: "machine.txt", language: "FR", humanTranslated: false, machineTranslated: true, contentBase64: "aGVsbG8=" }],
      drawings: euroPctIr.drawingArtifacts,
    }));
    assert.equal(machineTranslation.status, 422);
    assert.equal((await json(machineTranslation)).code, "EPO_AUTO_TRANSLATION_FORBIDDEN");

    const attestationRes = await asUser(epPractitioner, () => epo.attestEpoArt123(firmMatterId, {
      ir: euroPctIr, baseline: euroPctIr.asFiledBaseline, routeKind: "euro_pct", language: "FR",
      statement: "Whole-application Art. 123(2) audit clean for Euro-PCT French entry.",
    }));
    assert.equal(attestationRes.status, 201);
    const humanContent = Buffer.from("human FR translation fixture", "utf8");
    const assembled = await asUser(firmOwner, () => epo.assembleEpoPackage(firmMatterId, {
      ir: euroPctIr, routeKind: "euro_pct", language: "FR", representative: rep,
      translationArtifacts: [{
        name: "fr-translation.txt", language: "FR", humanTranslated: true, machineTranslated: false,
        contentBase64: humanContent.toString("base64"), sha256: sha256(humanContent),
      }],
      drawings: euroPctIr.drawingArtifacts,
    }));
    assert.equal(assembled.status, 201);
    const body = await json(assembled);
    assert.equal(body.status, "sealed");
    assert.equal(body.routeKind, "euro_pct");
    assert.equal(body.language, "FR");
    const names = body.artifacts.map((artifact: { name: string }) => artifact.name);
    for (const required of ["epo-form-1001-draft.json", "epo-form-1200-draft.json", "epo-application.docx", "epo-poa.docx", "drawings/fig1.pdf", "translations/fr-translation.txt", "epo-fee-estimate.json"]) {
      assert.ok(names.includes(required), `missing ${required}`);
    }
    assert.equal(body.manifest.autoTranslation, false);
    assert.equal(body.manifest.entryDeadline31Months, "2027-08-10");
    const translationMeta = body.manifest.translationPassThrough[0];
    assert.equal(translationMeta.sha256, sha256(humanContent));
    assert.equal(translationMeta.passThrough, true);
    assert.equal(translationMeta.transformed, false);
    assert.equal(body.manifest.feeEstimate.currency, "EUR");
    assert.equal(body.manifest.signatures, "blank");
  });

  await t.test("EPA credential expiry is revalidated and blocks further Art. 123(2) attestation", async () => {
    advanceDays(365);
    const status = await asUser(epPractitioner, () => ops.internationalPractitionerStatus(epPractitioner.id, "EP"));
    assert.equal(status.status, 200);
    const statusBody = await json(status);
    assert.equal(statusBody.active, false);
    assert.equal(statusBody.expired, true);
    const attestation = await asUser(epPractitioner, () => epo.attestEpoArt123(firmMatterId, {
      ir: epoIr(), baseline: epoIr().asFiledBaseline, routeKind: "euro_direct", language: "EN",
      statement: "Expired credential cannot attest.",
    }));
    assert.equal(attestation.status, 403);
    assert.equal((await json(attestation)).code, "EPO_EP_PRACTITIONER_REQUIRED");
  });
});

test("CN/JP/KR DB national-phase workflow: External Guest RLS isolation, CN Art. 19, Translation Kit/Attestation, linters, parity & sealing", { timeout: 180_000 }, async (t) => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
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
  const migrations = (await readdir(new URL("../../db/migrations/", import.meta.url))).filter((file) => file.endsWith(".sql")).sort();
  for (const file of migrations) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }
  const verifyRoles = await readFile(new URL("../../db/verify-roles.sql", import.meta.url), "utf8");
  for (const [pool, login] of [[schema, "patent_schema"], [web, "patent_web"], [worker, "patent_worker"]] as const) {
    assert.deepEqual((await pool.query(verifyRoles)).rows, [{ login, restricted_login: true, schema_permissions: true, table_permissions: true }]);
  }

  let clock = new Date("2026-01-15T12:00:00.000Z");
  const now = () => clock;
  const identities = new Map<string, UserIdentity | null>();
  let currentUser = "";
  const asUser = async <T>(identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentUser = identity?.id ?? "";
    identities.set(currentUser, identity);
    return run();
  };
  const readIdentity = async () => identities.get(currentUser) ?? null;
  const ops = makeInternationalProfileOperations(web, readIdentity, { now, operatorPool: schema });
  const national = makeNationalPhaseOperations(web, readIdentity, { now });
  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const json = async <T = Record<string, any>>(response: Response): Promise<T> => response.json() as Promise<T>;
  const withRuntimeRole = async <T>(
    pool: Pool,
    context: { tenantId: string; userId: string; now: Date },
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> => {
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
      try { await client.query("ROLLBACK"); } catch { discard = true; }
      throw error;
    } finally {
      client.release(discard);
    }
  };

  const inventor: TestIdentity = { id: "user_inventor_mode_a", email: "inventor@example.test", emailVerified: true };
  const firmOwner: TestIdentity = {
    id: "user_firm_owner", email: "owner@firm.example.test", emailVerified: true,
    orgId: "org_firm_national", orgRole: "tenant_owner", orgName: "National Firm LLP",
  };
  const localAgentCN: TestIdentity = { id: "user_local_agent_cn", email: "cn-agent@example.test", emailVerified: true };
  const localAgentJP: TestIdentity = { id: "user_local_agent_jp", email: "jp-agent@example.test", emailVerified: true };
  const localAgentKR: TestIdentity = { id: "user_local_agent_kr", email: "kr-agent@example.test", emailVerified: true };
  const unverifiedAgent: TestIdentity = { id: "user_unverified_agent", email: "unverified@example.test", emailVerified: true };
  const unrelated: TestIdentity = { id: "user_unrelated", email: "unrelated@example.test", emailVerified: true };

  const inventorContext = await asUser(inventor, async () => json(await tenancy.context()));
  const firmContext = await asUser(firmOwner, async () => json(await tenancy.context()));
  const cnAgentContext = await asUser(localAgentCN, async () => json(await tenancy.context()));
  const jpAgentContext = await asUser(localAgentJP, async () => json(await tenancy.context()));
  const krAgentContext = await asUser(localAgentKR, async () => json(await tenancy.context()));
  assert.equal((await asUser(unverifiedAgent, () => tenancy.context())).status, 200);
  assert.equal((await asUser(unrelated, () => tenancy.context())).status, 200);
  assert.equal(cnAgentContext.tenantKind, "personal");
  assert.equal(jpAgentContext.tenantKind, "personal");
  assert.equal(krAgentContext.tenantKind, "personal");

  for (const jurisdiction of ["CN", "JP", "KR"] as const) {
    const profileKey = jurisdiction === "CN" ? PROFILE_KEYS.cn : jurisdiction === "JP" ? PROFILE_KEYS.jp : PROFILE_KEYS.kr;
    const registered = await asUser(firmOwner, () => ops.registerProfileVerification(verificationPayload(profileKey, clock)));
    assert.equal(registered.status, 201, profileKey);
    const record = await json(registered);
    const enabled = await asUser(firmOwner, () => ops.enableProfile(profileKey, PROFILE_VERSION, {
      verificationId: record.verificationId, reason: `Audited enablement of ${jurisdiction} national-phase profile.`,
    }));
    assert.equal(enabled.status, 200, profileKey);
  }
  // Register local agent public-register credentials under the Mode A inventor tenant.
  for (const [agent, jurisdiction] of [[localAgentCN, "CN"], [localAgentJP, "JP"], [localAgentKR, "KR"]] as const) {
    const registered = await asUser(inventor, () => ops.registerInternationalPractitionerCredential(credentialPayload(agent.id, jurisdiction, clock)));
    assert.equal(registered.status, 201, jurisdiction);
  }

  const cnMatterRes = await asUser(inventor, () => tenancy.createMatter({ title: "Synthetic CN national-phase matter" }));
  assert.equal(cnMatterRes.status, 201);
  const cnMatterId = (await json(cnMatterRes)).matterId;
  const otherMatterRes = await asUser(inventor, () => tenancy.createMatter({ title: "Synthetic private second matter" }));
  assert.equal(otherMatterRes.status, 201);
  const otherMatterId = (await json(otherMatterRes)).matterId;
  const jpMatterRes = await asUser(inventor, () => tenancy.createMatter({ title: "Synthetic JP national-phase matter" }));
  assert.equal(jpMatterRes.status, 201);
  const jpMatterId = (await json(jpMatterRes)).matterId;
  const jpNoAgentMatterRes = await asUser(inventor, () => tenancy.createMatter({ title: "Synthetic JP matter without local agent" }));
  assert.equal(jpNoAgentMatterRes.status, 201);
  const jpNoAgentMatterId = (await json(jpNoAgentMatterRes)).matterId;
  const krMatterRes = await asUser(inventor, () => tenancy.createMatter({ title: "Synthetic KR national-phase matter" }));
  assert.equal(krMatterRes.status, 201);
  const krMatterId = (await json(krMatterRes)).matterId;

  await t.test("mandatory local agent External Guest under CN Art. 18/JP Art. 8/KR Art. 5 preserves Mode A ownership and enforces new grant-table RLS isolation", async () => {
    const noCredential = await asUser(inventor, () => national.attachLocalAgent(cnMatterId, {
      jurisdiction: "CN", localAgentUserId: unverifiedAgent.id,
    }));
    assert.equal(noCredential.status, 403);
    assert.equal((await json(noCredential)).code, "verified_local_agent_credential_required");

    const attachedCn = await asUser(inventor, () => national.attachLocalAgent(cnMatterId, {
      jurisdiction: "CN", localAgentUserId: localAgentCN.id,
    }));
    assert.equal(attachedCn.status, 201);
    const cnGrant = await json(attachedCn);
    assert.equal(cnGrant.authority, "CN_ART_18");
    assert.equal(cnGrant.isExternalGuest, true);
    assert.equal(cnGrant.externalTenantId, cnAgentContext.tenantId);
    assert.equal(cnGrant.ownerPreserved, true);
    assert.equal(cnGrant.matterOwnerUserId, inventor.id);
    assert.match(cnGrant.credentialId, /^[0-9a-f-]{36}$/);

    const attachedJp = await asUser(inventor, () => national.attachLocalAgent(jpMatterId, {
      jurisdiction: "JP", localAgentUserId: localAgentJP.id,
    }));
    assert.equal(attachedJp.status, 201);
    assert.equal((await json(attachedJp)).authority, "JP_ART_8");
    const attachedKr = await asUser(inventor, () => national.attachLocalAgent(krMatterId, {
      jurisdiction: "KR", localAgentUserId: localAgentKR.id,
    }));
    assert.equal(attachedKr.status, 201);
    assert.equal((await json(attachedKr)).authority, "KR_ART_5");

    // Mode A inventor ownership is preserved; no matter transfer occurs.
    const matterAfter = await asUser(inventor, () => tenancy.getMatter(cnMatterId));
    assert.equal(matterAfter.status, 200);
    assert.equal((await json(matterAfter)).ownerUserId, inventor.id);
    const ownerRows = await withRuntimeRole(web, {
      tenantId: inventorContext.tenantId, userId: inventor.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT owner_user_id FROM patent.matters WHERE matter_id = $1", [cnMatterId],
    )).rows);
    assert.deepEqual(ownerRows, [{ owner_user_id: inventor.id }]);
    const guestMembership = await withRuntimeRole(web, {
      tenantId: cnAgentContext.tenantId, userId: localAgentCN.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT user_id, role, is_external_guest, external_tenant_id FROM patent.matter_members WHERE matter_id = $1 AND user_id = $2 AND revoked_at IS NULL",
      [cnMatterId, localAgentCN.id],
    )).rows);
    assert.deepEqual(guestMembership, [{
      user_id: localAgentCN.id, role: "guest_reader", is_external_guest: true, external_tenant_id: cnAgentContext.tenantId,
    }]);
    // Firm does not gain the personal agent as an SSO tenant member.
    const firmMember = await adminDb.query(
      "SELECT 1 FROM patent.tenant_members WHERE tenant_id = $1 AND user_id = $2",
      [inventorContext.tenantId, localAgentCN.id],
    );
    assert.equal(firmMember.rows.length, 0);
    assert.ok(firmContext.tenantId);

    // RLS isolation on the new local-agent grant table: each external guest sees only its own grants.
    const cnVisible = await withRuntimeRole(web, {
      tenantId: cnAgentContext.tenantId, userId: localAgentCN.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT matter_id, jurisdiction FROM patent.profile_local_agent_grants ORDER BY matter_id",
    )).rows);
    assert.deepEqual(cnVisible, [{ matter_id: cnMatterId, jurisdiction: "CN" }]);
    const jpVisible = await withRuntimeRole(web, {
      tenantId: jpAgentContext.tenantId, userId: localAgentJP.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT matter_id, jurisdiction FROM patent.profile_local_agent_grants ORDER BY matter_id",
    )).rows);
    assert.deepEqual(jpVisible, [{ matter_id: jpMatterId, jurisdiction: "JP" }]);
    const unrelatedVisible = await withRuntimeRole(web, {
      tenantId: inventorContext.tenantId, userId: unrelated.id, now: clock,
    }, async (client) => (await client.query("SELECT grant_id FROM patent.profile_local_agent_grants")).rows);
    assert.deepEqual(unrelatedVisible, []);
    // Guest sees granted matter but not another matter in the same personal Tenant.
    assert.equal((await asUser(localAgentCN, () => tenancy.getMatter(cnMatterId))).status, 200);
    assert.equal((await asUser(localAgentCN, () => tenancy.getMatter(otherMatterId))).status, 404);
    // Direct cross-tenant RLS query for another tenant's grant returns zero rows.
    const crossTenantGrant = await withRuntimeRole(web, {
      tenantId: cnAgentContext.tenantId, userId: localAgentCN.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT grant_id FROM patent.profile_local_agent_grants WHERE matter_id = $1", [jpMatterId],
    )).rows);
    assert.deepEqual(crossTenantGrant, []);
  });

  await t.test("national-phase route gate rejects Paris-route/direct and non-English IR, enforces CN Art. 19 and requires an attached local agent", async () => {
    const nonEnglish = await asUser(inventor, () => national.createNationalPhaseHandoff(cnMatterId, {
      jurisdiction: "CN", ir: cnIr({ sourceLanguage: "zh-CN" }),
    }));
    assert.equal(nonEnglish.status, 409);
    assert.equal((await json(nonEnglish)).code, "NATIONAL_PHASE_ENGLISH_SOURCE_REQUIRED");
    const parisRoute = await asUser(inventor, () => national.createNationalPhaseHandoff(cnMatterId, {
      jurisdiction: "CN", routeKind: "paris_direct", ir: cnIr({ filingRoute: "direct", internationalApplication: undefined }),
    }));
    assert.equal(parisRoute.status, 409);
    assert.equal((await json(parisRoute)).code, "PARIS_ROUTE_DIRECT_FORBIDDEN");
    const directIr = await asUser(inventor, () => national.createNationalPhaseHandoff(cnMatterId, {
      jurisdiction: "CN", ir: cnIr({ filingRoute: "direct", internationalApplication: undefined }),
    }));
    assert.equal(directIr.status, 409);
    assert.equal((await json(directIr)).code, "PARIS_ROUTE_DIRECT_FORBIDDEN");
    const noPctBasis = await asUser(inventor, () => national.createNationalPhaseHandoff(cnMatterId, {
      jurisdiction: "CN", ir: cnIr({ filingRoute: "pct", internationalApplication: undefined }),
    }));
    assert.equal(noPctBasis.status, 409);
    assert.equal((await json(noPctBasis)).code, "NATIONAL_PHASE_REQUIRES_PCT_ROUTE");

    const pendingSecrecy = await asUser(inventor, () => national.createNationalPhaseHandoff(cnMatterId, {
      jurisdiction: "CN", ir: cnIr({ ffl: { cnArt19: "pending" } }),
    }));
    assert.equal(pendingSecrecy.status, 409);
    assert.equal((await json(pendingSecrecy)).code, "CN_ART19_SECRECY_EXAMINATION_REQUIRED");
    const missingSecrecy = await asUser(inventor, () => national.createNationalPhaseHandoff(cnMatterId, {
      jurisdiction: "CN", ir: cnIr({ ffl: undefined }),
    }));
    assert.equal(missingSecrecy.status, 409);
    assert.equal((await json(missingSecrecy)).code, "CN_ART19_SECRECY_EXAMINATION_REQUIRED");
    const unclearedHash = await asUser(inventor, () => national.createNationalPhaseHandoff(cnMatterId, {
      jurisdiction: "CN", ir: cnIr({ ffl: { cnArt19: "cleared" } }),
    }));
    assert.equal(unclearedHash.status, 409);
    assert.equal((await json(unclearedHash)).code, "CN_ART19_SECRECY_EXAMINATION_REQUIRED");

    const missingAgent = await asUser(inventor, () => national.createNationalPhaseHandoff(jpNoAgentMatterId, {
      jurisdiction: "JP", ir: jpIr(),
    }));
    assert.equal(missingAgent.status, 409);
    const missingAgentBody = await json(missingAgent);
    assert.equal(missingAgentBody.code, "LOCAL_AGENT_REQUIRED");
    assert.equal(missingAgentBody.details.authority, "JP Art. 8");
  });

  const translateSegmentMap = (
    kit: { segments: Array<{ segmentId: string; kind: string; claimId?: string; sourceText: string }> },
    ir: CanonicalIr,
    claimTextFor: (claimId: string, number: number) => string,
  ): Record<string, string> => {
    const map: Record<string, string> = {};
    for (const segment of kit.segments) {
      if (segment.kind === "claim") {
        const claim = ir.claims.find((entry) => entry.id === segment.claimId);
        const number = claim?.number ?? 1;
        map[segment.segmentId] = claimTextFor(segment.claimId ?? `C${number}`, number);
      } else {
        map[segment.segmentId] = `译文：${segment.sourceText}`;
      }
    }
    return map;
  };

  await t.test("CN full handoff workflow: Translation Kit, optional reference draft outside bundle, required hash-bound attestation, linters, parity, sealing & revocation", async () => {
    const handoffRes = await asUser(inventor, () => national.createNationalPhaseHandoff(cnMatterId, {
      jurisdiction: "CN", ir: cnIr(), includeReferenceDraft: true,
    }));
    assert.equal(handoffRes.status, 201);
    const handoff = await json(handoffRes);
    assert.equal(handoff.status, "ready_for_local_agent_handoff");
    assert.equal(handoff.jurisdiction, "CN");
    assert.equal(handoff.profileKey, PROFILE_KEYS.cn);
    assert.equal(handoff.localAgentAuthority, "CN Art. 18");
    assert.equal(handoff.sourceLanguage, "en");
    assert.equal(handoff.targetLanguage, "zh-CN");
    assert.equal(handoff.autonomousFiling, false);
    assert.equal(handoff.referenceDraftExcludedFromFilingBundle, true);
    assert.equal(handoff.referenceDraft.insideFilingBundle, false);
    assert.equal(handoff.referenceDraft.excludedFromFilingBundle, true);
    assert.equal(handoff.referenceDraft.watermark, "REFERENCE DRAFT — NOT FOR FILING — OUTSIDE FILING BUNDLE");
    assert.equal(handoff.translationKit.segments.length, canonicalSegments(cnIr()).length);
    assert.equal(handoff.translationKit.autonomousFiling, false);
    assert.equal(handoff.translationKit.translationAttestationRequired, true);
    assert.equal(handoff.translationKit.localAgentAuthority, "CN Art. 18");
    const handoffKit = handoff.translationKit;
    const referenceDraftSha = handoff.referenceDraft.sha256;

    // Local agent can retrieve its handoff; other external guests cannot.
    assert.equal((await asUser(localAgentCN, () => national.getHandoff(cnMatterId, handoff.handoffId))).status, 200);
    assert.equal((await asUser(localAgentJP, () => national.getHandoff(cnMatterId, handoff.handoffId))).status, 404);
    const handoffRow = await withRuntimeRole(web, {
      tenantId: inventorContext.tenantId, userId: inventor.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT status, source_language, target_language, reference_draft_sha256 FROM patent.profile_translation_handoffs WHERE handoff_id = $1",
      [handoff.handoffId],
    )).rows);
    assert.deepEqual(handoffRow, [{
      status: "ready_for_local_agent_handoff", source_language: "en", target_language: "zh-CN", reference_draft_sha256: referenceDraftSha,
    }]);

    const goodClaim = "一种合成坡道折叠方法，包括释放闩锁(10)，其特征在于，所述闩锁在展开时锁定。";
    const badLinterClaim = "一种合成坡道折叠方法，包括释放闩锁(10)。";
    const badParityClaim = "一种合成坡道折叠方法，其特征在于，所述闩锁在展开时锁定。";
    const goodMap = translateSegmentMap(handoffKit, cnIr(), () => goodClaim);

    const asOwner = await asUser(inventor, () => national.submitTranslation(cnMatterId, handoff.handoffId, {
      targetLanguage: "zh-CN", segments: goodMap, attestation: { statement: "owner cannot submit" },
    }));
    assert.equal(asOwner.status, 403);
    assert.equal((await json(asOwner)).code, "local_agent_required");
    const wrongLanguage = await asUser(localAgentCN, () => national.submitTranslation(cnMatterId, handoff.handoffId, {
      targetLanguage: "ja", segments: goodMap, attestation: { statement: "wrong language" },
    }));
    assert.equal(wrongLanguage.status, 422);
    assert.equal((await json(wrongLanguage)).code, "translation_language_mismatch");
    const noAttestation = await asUser(localAgentCN, () => national.submitTranslation(cnMatterId, handoff.handoffId, {
      targetLanguage: "zh-CN", segments: goodMap,
    }));
    assert.equal(noAttestation.status, 422);
    assert.equal((await json(noAttestation)).code, "translation_attestation_required");
    const incomplete = { ...goodMap };
    delete incomplete["SEG.ABSTRACT"];
    const missingSegment = await asUser(localAgentCN, () => national.submitTranslation(cnMatterId, handoff.handoffId, {
      targetLanguage: "zh-CN", segments: incomplete, attestation: { statement: "incomplete" },
    }));
    assert.equal(missingSegment.status, 422);
    assert.equal((await json(missingSegment)).code, "translation_segment_coverage_failed");
    const unknownSegment = await asUser(localAgentCN, () => national.submitTranslation(cnMatterId, handoff.handoffId, {
      targetLanguage: "zh-CN", segments: { ...goodMap, "SEG.EXTRA": "不存在的段落" }, attestation: { statement: "unknown" },
    }));
    assert.equal(unknownSegment.status, 422);
    assert.equal((await json(unknownSegment)).code, "translation_segment_coverage_failed");
    const wrongHash = await asUser(localAgentCN, () => national.submitTranslation(cnMatterId, handoff.handoffId, {
      targetLanguage: "zh-CN", segments: goodMap,
      attestation: { statement: "wrong hash", translationSha256: "0".repeat(64) },
    }));
    assert.equal(wrongHash.status, 422);
    assert.equal((await json(wrongHash)).code, "translation_hash_mismatch");

    const badLinterMap = translateSegmentMap(handoffKit, cnIr(), () => badLinterClaim);
    const badLintUpload = await asUser(localAgentCN, () => national.submitTranslation(cnMatterId, handoff.handoffId, {
      targetLanguage: "zh-CN", segments: badLinterMap,
      attestation: { statement: "I translated the CN national-phase text accurately." },
    }));
    assert.equal(badLintUpload.status, 201);
    const badLintSeal = await asUser(inventor, () => national.sealNationalPhaseBundle(cnMatterId, handoff.handoffId, {}));
    assert.equal(badLintSeal.status, 409);
    const badLintSealBody = await json(badLintSeal);
    assert.equal(badLintSealBody.code, "LOCAL_LINTER_FAILED");
    assert.ok(badLintSealBody.details.findings.some((finding: { code: string }) => finding.code === "CN_TWO_PART_MISSING"));

    const badParityMap = translateSegmentMap(handoffKit, cnIr(), () => badParityClaim);
    const badParityUpload = await asUser(localAgentCN, () => national.submitTranslation(cnMatterId, handoff.handoffId, {
      targetLanguage: "zh-CN", segments: badParityMap,
      attestation: { statement: "I translated the CN national-phase text; sign omitted in fixture." },
    }));
    assert.equal(badParityUpload.status, 201);
    const badParitySeal = await asUser(inventor, () => national.sealNationalPhaseBundle(cnMatterId, handoff.handoffId, {}));
    assert.equal(badParitySeal.status, 409);
    const badParitySealBody = await json(badParitySeal);
    assert.equal(badParitySealBody.code, "STRUCTURAL_PARITY_FAILED");
    assert.ok(badParitySealBody.details.findings.some((finding: { code: string }) => finding.code === "STRUCTURAL_PARITY_REFERENCE_SIGN_MISSING"));

    const goodUpload = await asUser(localAgentCN, () => national.submitTranslation(cnMatterId, handoff.handoffId, {
      targetLanguage: "zh-CN", segments: goodMap,
      attestation: { statement: "I translated every canonical segment into Chinese and bind this attestation to the uploaded text." },
    }));
    assert.equal(goodUpload.status, 201);
    const upload = await json(goodUpload);
    assert.equal(upload.status, "translation_received");
    assert.equal(upload.segmentCount, handoffKit.segments.length);
    assert.equal(upload.translationSha256, computeTranslationHash(goodMap));
    assert.match(upload.translationAttestationSha256, /^[0-9a-f]{64}$/);
    const attestationRows = await withRuntimeRole(web, {
      tenantId: inventorContext.tenantId, userId: inventor.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT translation_sha256, source_ir_sha256, attested_by_user_id, attestor_role, attestation_sha256 FROM patent.profile_translation_attestations WHERE attestation_id = $1",
      [upload.attestationId],
    )).rows);
    assert.deepEqual(attestationRows, [{
      translation_sha256: upload.translationSha256,
      source_ir_sha256: handoff.sourceIrSha256,
      attested_by_user_id: localAgentCN.id,
      attestor_role: "local_agent",
      attestation_sha256: upload.translationAttestationSha256,
    }]);

    const sealedRes = await asUser(inventor, () => national.sealNationalPhaseBundle(cnMatterId, handoff.handoffId, {}));
    assert.equal(sealedRes.status, 201);
    const sealed = await json(sealedRes);
    assert.equal(sealed.status, "sealed");
    assert.equal(sealed.jurisdiction, "CN");
    assert.equal(sealed.targetLanguage, "zh-CN");
    assert.equal(sealed.autonomousFiling, false);
    const artifactNames = sealed.artifacts.map((artifact: { name: string }) => artifact.name);
    for (const required of [
      "local-agent-claims-CN.docx", "local-agent-description-CN.docx", "drawings/fig1.pdf",
      "translation-segments.json", "translation-attestation.json", "cn-fee-estimate.json",
    ]) {
      assert.ok(artifactNames.includes(required), `missing national artifact ${required}`);
    }
    assert.ok(!artifactNames.some((name: string) => name.includes("reference")), "reference draft must stay outside filing bundle");
    assert.equal(sealed.manifest.zeroAutonomousFiling, true);
    assert.equal(sealed.manifest.filingChannel, "local_agent_human_submission");
    assert.equal(sealed.manifest.localAgentAuthority, "CN Art. 18");
    assert.equal(sealed.manifest.localAgentProvision, "CN Patent Law Art. 18 (mandatory local patent agency for foreign applicants)");
    assert.equal(sealed.manifest.cnipaJpoKipoAutomation, false);
    assert.equal(sealed.manifest.signatures, "blank");
    assert.equal(sealed.manifest.referenceDraft.excludedFromFilingBundle, true);
    assert.equal(sealed.manifest.referenceDraft.insideFilingBundle, false);
    assert.equal(sealed.manifest.referenceDraft.sha256, referenceDraftSha);
    assert.equal(sealed.manifest.translationSha256, upload.translationSha256);
    assert.equal(sealed.manifest.translationAttestation.attestationId, upload.attestationId);
    assert.equal(sealed.manifest.localLinters.cnTwoPart, "passed");
    assert.equal(sealed.manifest.feeEstimate.currency, "CNY");
    assert.equal(sealed.manifest.feeEstimate.excludesAgentAndAttorneyFees, true);
    const drawingMeta = sealed.artifacts.find((artifact: { name: string }) => artifact.name === "drawings/fig1.pdf");
    assert.equal(drawingMeta.sha256, sha256(pdfa1bBytes));
    assert.equal(drawingMeta.passThrough, true);
    const packageRow = await withRuntimeRole(web, {
      tenantId: inventorContext.tenantId, userId: inventor.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT status, handoff_mode, handoff_id FROM patent.profile_packages WHERE package_id = $1",
      [sealed.packageId],
    )).rows);
    assert.deepEqual(packageRow, [{ status: "sealed", handoff_mode: "local_agent_bundle", handoff_id: handoff.handoffId }]);
    const afterSeal = await asUser(inventor, async () => json(await national.getHandoff(cnMatterId, handoff.handoffId)));
    assert.equal(afterSeal.status, "sealed");
    assert.equal(afterSeal.referenceDraftExcludedFromFilingBundle, true);
    // Owner still owns the matter.
    assert.equal((await json(await asUser(inventor, () => tenancy.getMatter(cnMatterId)))).ownerUserId, inventor.id);

    // Revoking the External Guest grant cuts RLS visibility even though the matter row remains.
    const listedAgents = await asUser(inventor, () => national.listLocalAgents(cnMatterId));
    assert.equal(listedAgents.status, 200);
    const grantId = (await json(listedAgents)).find((grant: { jurisdiction: string }) => grant.jurisdiction === "CN").grantId as string;
    const revoked = await asUser(inventor, () => national.revokeLocalAgent(cnMatterId, grantId, { reason: "Local agent engagement ended." }));
    assert.equal(revoked.status, 200);
    assert.equal((await json(revoked)).revoked, true);
    assert.equal((await asUser(localAgentCN, () => tenancy.getMatter(cnMatterId))).status, 404);
    assert.equal((await asUser(localAgentCN, () => national.getHandoff(cnMatterId, handoff.handoffId))).status, 404);
    const afterRevokeGrants = await withRuntimeRole(web, {
      tenantId: cnAgentContext.tenantId, userId: localAgentCN.id, now: clock,
    }, async (client) => (await client.query("SELECT grant_id FROM patent.profile_local_agent_grants")).rows);
    assert.deepEqual(afterRevokeGrants, []);
    const afterRevokeHandoffs = await withRuntimeRole(web, {
      tenantId: cnAgentContext.tenantId, userId: localAgentCN.id, now: clock,
    }, async (client) => (await client.query("SELECT handoff_id FROM patent.profile_translation_handoffs")).rows);
    assert.deepEqual(afterRevokeHandoffs, []);
  });

  await t.test("JP multiple-dependent-on-multiple-dependent linter blocks sealing and explicit handoff-only attestation is recorded", async () => {
    const handoffRes = await asUser(inventor, () => national.createNationalPhaseHandoff(jpMatterId, {
      jurisdiction: "JP", ir: jpIr(),
    }));
    assert.equal(handoffRes.status, 201);
    const handoff = await json(handoffRes);
    assert.equal(handoff.targetLanguage, "ja");
    assert.equal(handoff.localAgentAuthority, "JP Art. 8");
    const kit = handoff.translationKit;
    const jpSourceIr = jpIr();
    const map: Record<string, string> = {};
    for (const segment of kit.segments) {
      if (segment.kind === "claim") {
        const claim = jpSourceIr.claims.find((entry) => entry.id === segment.claimId)!;
        const depNumbers = (claim.dependsOn ?? [])
          .map((dep) => jpSourceIr.claims.find((entry) => entry.id === dep)?.number)
          .filter((value): value is number => typeof value === "number");
        const prefix = depNumbers.length > 0 ? `請求項${depNumbers.join("又は")}に記載の` : "";
        const sign = claim.number === 1 ? "(10)" : "";
        map[segment.segmentId] = `${prefix}合成折り畳み式坡道${sign}。`;
      } else {
        map[segment.segmentId] = `日本語訳：${segment.sourceText}`;
      }
    }
    const upload = await asUser(localAgentJP, () => national.submitTranslation(jpMatterId, handoff.handoffId, {
      targetLanguage: "ja", segments: map,
      attestation: { statement: "Japanese translation complete and attested." },
    }));
    assert.equal(upload.status, 201);
    const blockedSeal = await asUser(inventor, () => national.sealNationalPhaseBundle(jpMatterId, handoff.handoffId, {}));
    assert.equal(blockedSeal.status, 409);
    const blockedSealBody = await json(blockedSeal);
    assert.equal(blockedSealBody.code, "LOCAL_LINTER_FAILED");
    const findings = blockedSealBody.details.findings;
    assert.ok(findings.some((finding: { code: string; claimId: string }) => finding.code === "JP_MULTI_MULTI_DEPENDENT" && finding.claimId === "C4"));

    const missingAck = await asUser(inventor, () => national.recordHandoffOnlyAttestation(jpMatterId, handoff.handoffId, {
      statement: "Handoff only; no bundle sealed.",
    }));
    assert.equal(missingAck.status, 422);
    assert.equal((await json(missingAck)).code, "handoff_only_acknowledgement_required");
    const handoffOnly = await asUser(inventor, () => national.recordHandoffOnlyAttestation(jpMatterId, handoff.handoffId, {
      handoffOnly: true,
      statement: "Handoff only: the local agent will file manually; no filing bundle is sealed and zero autonomous filing occurs.",
    }));
    assert.equal(handoffOnly.status, 201);
    const recorded = await json(handoffOnly);
    assert.equal(recorded.status, "handoff_only_attested");
    assert.equal(recorded.filingBundleSealed, false);
    assert.equal(recorded.autonomousFiling, false);
    assert.match(recorded.attestationSha256, /^[0-9a-f]{64}$/);
    assert.match(recorded.packageId, /^[0-9a-f-]{36}$/);
    const handoffAfter = await json(await asUser(inventor, () => national.getHandoff(jpMatterId, handoff.handoffId)));
    assert.equal(handoffAfter.status, "handoff_only_attested");
    const packages = await asUser(inventor, async () => json<Array<{ packageId: string; status: string; handoffMode: string; manifest: Record<string, unknown> }>>(await ops.listPackages(jpMatterId)));
    const handoffOnlyPackage = packages.find((entry) => entry.packageId === recorded.packageId);
    assert.equal(handoffOnlyPackage?.status, "handoff_only");
    assert.equal(handoffOnlyPackage?.handoffMode, "handoff_only");
    assert.equal(handoffOnlyPackage?.manifest.handoffOnly, true);
    assert.equal(handoffOnlyPackage?.manifest.filingBundleSealed, false);
    assert.equal(handoffOnlyPackage?.manifest.zeroAutonomousFiling, true);
    // Sealing after handoff-only attestation is rejected (zero bundle after handoff-only).
    const sealAfterHandoffOnly = await asUser(inventor, () => national.sealNationalPhaseBundle(jpMatterId, handoff.handoffId, {}));
    assert.equal(sealAfterHandoffOnly.status, 409);
    assert.equal((await json(sealAfterHandoffOnly)).code, "handoff_only_attested");
  });

  await t.test("KR local-agent handoff seals with KRW local-currency official fees excluding agent fees", async () => {
    const ir = krIr();
    const handoffRes = await asUser(inventor, () => national.createNationalPhaseHandoff(krMatterId, {
      jurisdiction: "KR", ir,
    }));
    assert.equal(handoffRes.status, 201);
    const handoff = await json(handoffRes);
    assert.equal(handoff.targetLanguage, "ko");
    assert.equal(handoff.localAgentAuthority, "KR Art. 5");
    const kit = handoff.translationKit;
    const krSourceIr = krIr();
    const map: Record<string, string> = {};
    for (const segment of kit.segments) {
      if (segment.kind === "claim") {
        const claim = krSourceIr.claims.find((entry) => entry.id === segment.claimId)!;
        const depNumbers = (claim.dependsOn ?? [])
          .map((dep) => krSourceIr.claims.find((entry) => entry.id === dep)?.number)
          .filter((value): value is number => typeof value === "number");
        const prefix = depNumbers.length > 0 ? `청구항 ${depNumbers.join(" 또는 ")}에 따른` : "";
        const sign = claim.number === 1 ? "(10)" : "";
        map[segment.segmentId] = `${prefix} 합성 접이식 램프${sign}.`;
      } else {
        map[segment.segmentId] = `한국어 번역: ${segment.sourceText}`;
      }
    }
    const upload = await asUser(localAgentKR, () => national.submitTranslation(krMatterId, handoff.handoffId, {
      targetLanguage: "ko", segments: map,
      attestation: { statement: "Korean translation complete and attested." },
    }));
    assert.equal(upload.status, 201);
    const sealed = await asUser(inventor, () => national.sealNationalPhaseBundle(krMatterId, handoff.handoffId, {}));
    assert.equal(sealed.status, 201);
    const body = await json(sealed);
    assert.equal(body.status, "sealed");
    assert.equal(body.jurisdiction, "KR");
    assert.equal(body.targetLanguage, "ko");
    assert.equal(body.manifest.localAgentAuthority, "KR Art. 5");
    assert.equal(body.manifest.feeEstimate.currency, "KRW");
    assert.equal(body.manifest.feeEstimate.decimals, 0);
    assert.equal(body.manifest.feeEstimate.excludesAgentAndAttorneyFees, true);
    assert.equal(body.manifest.feeEstimate.tiers.verified.total < body.manifest.feeEstimate.tiers.worstCase.total, true);
    assert.equal(body.manifest.zeroAutonomousFiling, true);
    assert.equal(body.manifest.signatures, "blank");
    assert.match(body.manifestSha256, /^[0-9a-f]{64}$/);
  });
});
