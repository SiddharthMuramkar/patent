import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";
import {
  DEFAULT_FEE_SCHEDULES,
  INTERNATIONAL_PROFILES,
  PCT_RO_ISA_ELIGIBILITY_MATRIX,
  PROFILE_KEYS,
  PROFILE_VERSION,
  ProfileError,
  buildPctChapterIPackage,
  canonicalIrHash,
  classifyClaimVariant,
  evaluateProfileGate,
  estimateOfficialFees,
  getAllowlistedProfile,
  makeInternationalProfileOperations,
  rejectEpctCredentials,
  renderSimpleDocx,
  validatePctRoIsaPair,
  type CanonicalClaim,
  type CanonicalIr,
  type FeeSchedule,
  type InternationalProfile,
  type ProfileVerificationRecord,
} from "../src/international-profiles";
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

function pctIr(overrides: Partial<CanonicalIr> = {}): CanonicalIr {
  return {
    irRevisionId: "ir-pct-en-001",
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
        elements: [
          { id: "C1.E1", text: "releasing a latch (10)" },
          { id: "C1.E2", text: "folding the ramp" },
        ],
        referenceSigns: ["10"],
      },
    ],
    drawings: [
      { figureId: "FIG.1", caption: "Front view of the synthetic folding ramp.", referenceSigns: ["10"] },
    ],
    drawingArtifacts: [
      {
        fileName: "fig1.pdf",
        mediaType: "application/pdf",
        pdfaConformance: "PDF/A-1b",
        contentBase64: pdfa1bBytes.toString("base64"),
        sha256: sha256(pdfa1bBytes),
      },
    ],
    sequenceListing: {
      standard: "ST.26",
      fileName: "seq.xml",
      mediaType: "application/xml",
      contentBase64: st26Bytes.toString("base64"),
      sha256: sha256(st26Bytes),
    },
    applicants: [{ name: "Synthetic Applicant", residenceState: "US" }],
    inventors: [{ name: "Synthetic Inventor", residenceState: "US" }],
    filingDate: "2026-01-10",
    priorityDate: "2025-01-10",
    internationalApplication: {
      pctApplicationNumber: "PCT/US2026/000001",
      internationalFilingDate: "2026-01-10",
      ro: "RO/US",
      isa: "ISA/US",
    },
    ...overrides,
  };
}

function profileVerificationPayload(
  profileKey: string,
  now: Date,
  options: { rulesDays?: number; feeDays?: number; credentialDays?: number; rowDays?: number } = {},
) {
  const rulesDays = options.rulesDays ?? 364;
  const feeDays = options.feeDays ?? 60;
  const credentialDays = options.credentialDays ?? 364;
  const rowDays = options.rowDays ?? 364;
  const verifiedAt = now.toISOString();
  const expires = (days: number) => new Date(now.getTime() + days * DAY).toISOString();
  const sourceSha = sha256(`source-${profileKey}`);
  const baseRow = {
    verified: true,
    verifiedAt,
    expiresAt: expires(rowDays),
    sourceUrl: `https://example.invalid/primary/${profileKey}`,
    sourceSha256: sourceSha,
    independentReviewer: "independent-reviewer-synthetic-1",
  };
  const rows = (() => {
    if (profileKey === PROFILE_KEYS.pct) {
      return [{ ...baseRow, jurisdiction: "PCT", locus: "international", category: "ffl", authority: "PCT Art. 27 / Rule 19", finding: "PCT foreign filing and locus rules apply.", requirement: "Pin route and provide English IR." }];
    }
    if (profileKey === PROFILE_KEYS.epo) {
      return [
        { ...baseRow, jurisdiction: "EP", locus: "EPC member states", category: "member_state", authority: "EPC member-state rules", finding: "EPC member-state residence rules govern representation.", requirement: "Apply Art. 133(2) and 134 EPC." },
        { ...baseRow, jurisdiction: "EP", locus: "EP", category: "locus", authority: "EPC Art. 133(2)", finding: "Non-EPC applicants need a professional representative.", requirement: "Block non-EPC without representative." },
        { ...baseRow, jurisdiction: "EP", locus: "EP", category: "locus", authority: "EPC Art. 134", finding: "Only European Patent Attorneys may represent before the EPO.", requirement: "Verify EPO register credential." },
      ];
    }
    if (profileKey === PROFILE_KEYS.cn) {
      return [
        { ...baseRow, jurisdiction: "CN", locus: "CN", category: "secrecy", authority: "CN Patent Law Art. 19", finding: "CN Art. 19 secrecy examination applies to inventions made in China.", requirement: "Require clearance or not-required record." },
        { ...baseRow, jurisdiction: "CN", locus: "CN", category: "local_agent", authority: "CN Patent Law Art. 18", finding: "Foreign applicants must appoint a Chinese patent agency.", requirement: "Attach local agent External Guest." },
      ];
    }
    if (profileKey === PROFILE_KEYS.jp) {
      return [{ ...baseRow, jurisdiction: "JP", locus: "JP", category: "local_agent", authority: "JP Patent Act Art. 8", finding: "Foreign applicants must appoint a Japanese patent attorney.", requirement: "Attach local agent External Guest." }];
    }
    return [{ ...baseRow, jurisdiction: "KR", locus: "KR", category: "local_agent", authority: "KR Patent Act Art. 5", finding: "Foreign applicants must appoint a Korean patent attorney.", requirement: "Attach local agent External Guest." }];
  })();
  return {
    profileKey,
    profileVersion: PROFILE_VERSION,
    primarySources: [
      {
        title: `Synthetic primary source ${profileKey}`,
        sourceUrl: `https://example.invalid/primary/${profileKey}`,
        checkedAt: verifiedAt,
        snapshotSha256: sourceSha,
      },
    ],
    researchNotes: "Synthetic primary-source research notes for profile verification.",
    ciGolden: {
      suiteVersion: "profiles-t0-2026.1",
      fixtureSha256: sha256(`fixtures-${profileKey}`),
      passedAt: verifiedAt,
    },
    rules: { verifiedAt, expiresAt: expires(rulesDays) },
    fees: {
      scheduleId: DEFAULT_FEE_SCHEDULES[profileKey as keyof typeof DEFAULT_FEE_SCHEDULES].scheduleId,
      verifiedAt,
      expiresAt: expires(feeDays),
    },
    credentials: { verifiedAt, expiresAt: expires(credentialDays) },
    auditedEnablement: { reason: "Synthetic audited enablement after primary-source and golden-fixture review." },
    fflLocusRows: rows,
  };
}

function gateway(at: Date): ProfileVerificationRecord {
  return {
    verificationId: "verification-test",
    profileKey: PROFILE_KEYS.pct,
    profileVersion: PROFILE_VERSION,
    status: "active",
    primarySources: [{
      sourceUrl: "https://example.invalid/source",
      checkedAt: at.toISOString(),
      snapshotSha256: sha256("source"),
    }],
    researchNotes: "Synthetic research notes.",
    ciGolden: { suiteVersion: "suite-1", fixtureSha256: sha256("fixture"), passedAt: at.toISOString() },
    rules: { verifiedAt: at.toISOString(), expiresAt: new Date(at.getTime() + 200 * DAY).toISOString() },
    fees: { scheduleId: "pct-fees-2026.1", verifiedAt: at.toISOString(), expiresAt: new Date(at.getTime() + 30 * DAY).toISOString() },
    credentials: { verifiedAt: at.toISOString(), expiresAt: new Date(at.getTime() + 200 * DAY).toISOString() },
    auditedEnablement: { by: "user_admin", at: at.toISOString(), reason: "Audited enablement." },
    fflLocusRows: [{
      jurisdiction: "PCT",
      locus: "international",
      category: "ffl",
      authority: "PCT Art. 27 / Rule 19",
      finding: "PCT rule applies.",
      requirement: "Pin route.",
      verified: true,
      verifiedAt: at.toISOString(),
      expiresAt: new Date(at.getTime() + 200 * DAY).toISOString(),
      sourceUrl: "https://example.invalid/source",
      sourceSha256: sha256("source"),
      independentReviewer: "reviewer-1",
    }],
    createdAt: at.toISOString(),
  };
}

test("international profile pure engine: allowlist, variants, local-currency fees, pair matrix, DOCX/PCT package", () => {
  // Strict allowlist is disabled by default and unknown/versioned keys fail closed.
  for (const profile of Object.values(INTERNATIONAL_PROFILES)) {
    assert.equal(profile.enabledByDefault, false);
    assert.equal(profile.version, PROFILE_VERSION);
  }
  assert.equal(getAllowlistedProfile("not-a-profile"), null);
  assert.equal(getAllowlistedProfile(PROFILE_KEYS.pct, "1999.1"), null);
  assert.equal(getAllowlistedProfile(PROFILE_KEYS.epo)?.jurisdiction, "EP");
  assert.equal(Object.keys(PCT_RO_ISA_ELIGIBILITY_MATRIX).length, 4);
  assert.equal(Object.keys(PCT_RO_ISA_ELIGIBILITY_MATRIX["RO/IB"]).length, 3);
  assert.equal(validatePctRoIsaPair("RO/IB", "ISA/EP").eligible, true);
  assert.throws(() => validatePctRoIsaPair("RO/US", "ISA/EP"), (error: unknown) => error instanceof ProfileError && error.code === "pct_ro_isa_pair_ineligible" && error.status === 409);
  assert.throws(() => validatePctRoIsaPair("RO/US", undefined), (error: unknown) => error instanceof ProfileError && error.code === "pct_ro_isa_requires_pinned_pair");
  assert.throws(() => validatePctRoIsaPair("RO/XX", "ISA/US"), (error: unknown) => error instanceof ProfileError && error.code === "pct_ro_isa_pair_ineligible");

  // Claim Variant classification: presentational reorder/reference-sign punctuation vs scope change.
  const sourceClaims: CanonicalClaim[] = [
    { id: "C1", number: 1, type: "independent", text: "A device comprising a housing (10) and a latch." },
    { id: "C2", number: 2, type: "dependent", text: "The device of claim 1, wherein the latch is spring-loaded.", dependsOn: ["C1"] },
  ];
  const presentational: CanonicalClaim[] = [
    { id: "C1", number: 1, type: "independent", text: "A device comprising a latch and a housing (10)." },
    { id: "C2", number: 2, type: "dependent", text: "The device of claim 1, wherein the latch is spring-loaded.", dependsOn: ["C1"] },
  ];
  const scopeChange: CanonicalClaim[] = [
    { id: "C1", number: 1, type: "independent", text: "A device consisting of a housing (10) and a latch." },
    { id: "C2", number: 2, type: "dependent", text: "The device of claim 1, wherein the latch is spring-loaded.", dependsOn: ["C1"] },
  ];
  assert.equal(classifyClaimVariant(sourceClaims, presentational).kind, "presentational");
  const changed = classifyClaimVariant(sourceClaims, scopeChange);
  assert.equal(changed.kind, "scope_changing");
  assert.ok(changed.reasons.some((reason) => reason.includes("claim_text_changed")));
  assert.equal(classifyClaimVariant(sourceClaims, [sourceClaims[0], { ...sourceClaims[1], dependsOn: ["C2"] }]).kind, "scope_changing");

  // Data-driven local-currency fee estimation across all five scheduled currencies.
  for (const [profileKey, schedule] of Object.entries(DEFAULT_FEE_SCHEDULES)) {
    const estimate = estimateOfficialFees(schedule, {
      pageCount: 40,
      claimCount: 18,
      designatedStateCount: 10,
      ro: "RO/IB",
      isa: "ISA/EP",
      jurisdiction: profileKey.includes("cn") ? "CN" : profileKey.includes("jp") ? "JP" : profileKey.includes("kr") ? "KR" : profileKey === "epo" ? "EP" : "PCT",
      verifiedEntityEvidence: true,
    });
    assert.equal(estimate.currency, schedule.currency);
    assert.equal(estimate.scheduleVersion, "2026.1");
    assert.equal(estimate.excludesAgentAndAttorneyFees, true);
    assert.deepEqual([...estimate.excludedFeeCategories], ["agent_fees", "attorney_fees"]);
    assert.equal(estimate.defaultTier, "verified");
    assert.ok(estimate.tiers.worstCase.total > 0);
    assert.ok(estimate.tiers.verified.total <= estimate.tiers.worstCase.total);
    assert.equal(estimate.fx, null);
    assert.match(estimate.note, /agent and attorney/i);
  }
  const cnSchedule = DEFAULT_FEE_SCHEDULES["cn-national-phase"];
  const fxEstimate = estimateOfficialFees(cnSchedule, { pageCount: 35, claimCount: 12, verifiedEntityEvidence: false }, {
    fx: { rateToUsd: 0.14, capturedAt: "2026-01-15T12:00:00.000Z" },
  });
  assert.equal(fxEstimate.defaultTier, "worstCase");
  assert.equal(fxEstimate.fx?.capturedAt, "2026-01-15T12:00:00.000Z");
  assert.equal(fxEstimate.fx?.rateToUsd, 0.14);
  assert.ok((fxEstimate.fx?.worstCaseUsd ?? 0) > 0);
  assert.throws(
    () => estimateOfficialFees(cnSchedule, { pageCount: 35, claimCount: 12 }, { fx: { rateToUsd: 0.14, capturedAt: "not-a-date" } }),
    (error: unknown) => error instanceof ProfileError && error.code === "invalid_fx_timestamp",
  );
  const krEstimate = estimateOfficialFees(DEFAULT_FEE_SCHEDULES["kr-national-phase"], { claimCount: 3 });
  assert.equal(krEstimate.currency, "KRW");
  assert.equal(krEstimate.decimals, 0);
  const jpEstimate = estimateOfficialFees(DEFAULT_FEE_SCHEDULES["jp-national-phase"], { claimCount: 3 });
  assert.equal(jpEstimate.currency, "JPY");

  // Deterministic DOCX output (stored zip, fixed timestamps).
  const docx1 = renderSimpleDocx({ title: "Claims (PCT Rule 6)", paragraphs: ["1. A synthetic claim."], watermark: "REFERENCE DRAFT" });
  const docx2 = renderSimpleDocx({ title: "Claims (PCT Rule 6)", paragraphs: ["1. A synthetic claim."], watermark: "REFERENCE DRAFT" });
  assert.deepEqual(docx1, docx2);
  assert.equal(docx1.subarray(0, 4).toString("hex"), "504b0304");
  assert.ok(docx1.includes(Buffer.from("word/document.xml")));
  assert.ok(docx1.includes(Buffer.from("A synthetic claim.")));

  // Complete PCT Chapter I pure package assembly.
  const profile = INTERNATIONAL_PROFILES[PROFILE_KEYS.pct];
  const ir = pctIr();
  const build = buildPctChapterIPackage({
    ir,
    profile,
    ro: "RO/US",
    isa: "ISA/US",
    verificationId: "verification-pct-1",
    feeSchedule: DEFAULT_FEE_SCHEDULES["pct-chapter-i-en"],
    drawings: ir.drawingArtifacts ?? [],
    sequenceListing: ir.sequenceListing ?? null,
    pageCount: 34,
    entityVerified: true,
    userId: "user_inventor",
  });
  const names = build.artifacts.map((artifact) => artifact.name);
  for (const required of [
    "pct-ro-101-draft.json",
    "pct-rule-6-claims.docx",
    "pct-rule-8-abstract.docx",
    "pct-rule-11-physical.docx",
    "drawings/fig1.pdf",
    "sequence-listing/seq.xml",
    "pct-fee-estimate.json",
    "pct-deadlines.json",
    "epct-checklist.json",
  ]) {
    assert.ok(names.includes(required), `missing PCT artifact ${required}`);
  }
  const drawingArtifact = build.artifacts.find((artifact) => artifact.name === "drawings/fig1.pdf")!;
  assert.equal(drawingArtifact.passThrough, true);
  assert.equal(drawingArtifact.transformed, false);
  assert.deepEqual(drawingArtifact.content, pdfa1bBytes);
  const seqArtifact = build.artifacts.find((artifact) => artifact.name === "sequence-listing/seq.xml")!;
  assert.equal(seqArtifact.passThrough, true);
  assert.deepEqual(seqArtifact.content, st26Bytes);
  assert.equal(build.manifest.epctCredentialsStored, false);
  assert.equal(build.manifest.epctSubmissionAutomated, false);
  assert.equal(build.manifest.zeroAutonomousFiling, true);
  assert.equal(build.manifest.signatures, "blank");
  assert.equal(build.manifest.chapter, "I");
  assert.equal(build.manifest.ro, "RO/US");
  assert.equal(build.manifest.isa, "ISA/US");
  assert.equal(build.manifest.irSha256, canonicalIrHash(ir));
  assert.match(build.manifestSha256, /^[0-9a-f]{64}$/);
  const deadlines = build.manifest.deadlines as Array<{ code: string; date: string }>;
  assert.equal(deadlines.find((entry) => entry.code === "national_phase_entry_30m")?.date, "2027-07-10");
  assert.equal(deadlines.find((entry) => entry.code === "international_publication")?.date, "2026-07-10");
  assert.equal(build.feeEstimate.currency, "CHF");
  assert.ok(build.feeEstimate.tiers.verified.total < build.feeEstimate.tiers.worstCase.total);
  assert.equal((build.manifest.residencyDisclosure as { usOnlyProcessing: boolean }).usOnlyProcessing, true);
  assert.throws(
    () => rejectEpctCredentials({ epctPassword: "never-store" }),
    (error: unknown) => error instanceof ProfileError && error.code === "epct_credentials_forbidden",
  );
  assert.doesNotThrow(() => rejectEpctCredentials({ ro: "RO/US", isa: "ISA/US" }));
  assert.throws(
    () => buildPctChapterIPackage({ ir: pctIr({ sourceLanguage: "fr" }), profile, ro: "RO/IB", isa: "ISA/EP", verificationId: "v", feeSchedule: DEFAULT_FEE_SCHEDULES["pct-chapter-i-en"] }),
    (error: unknown) => error instanceof ProfileError && error.code === "pct_english_source_required",
  );

  // Gate expiry/ceiling reasoning with injectable clock (90-day fees and 12-month rules/FFL/credentials).
  const baseDate = new Date("2026-01-15T12:00:00.000Z");
  const verification = gateway(baseDate);
  assert.equal(evaluateProfileGate(profile, true, verification, baseDate).ok, true);
  const feeExpired = evaluateProfileGate(profile, true, verification, new Date(baseDate.getTime() + 31 * DAY));
  assert.equal(feeExpired.ok, false);
  assert.ok(feeExpired.reasons.some((reason) => reason.code === "fee_schedule_verification_expired"));
  const allExpired = evaluateProfileGate(profile, true, verification, new Date(baseDate.getTime() + 201 * DAY));
  assert.ok(allExpired.reasons.some((reason) => reason.code === "rules_verification_expired"));
  assert.ok(allExpired.reasons.some((reason) => reason.code === "credentials_verification_expired"));
  assert.ok(allExpired.reasons.some((reason) => reason.code === "ffl_locus_expired"));
  assert.ok(allExpired.reasons.some((reason) => reason.code === "fee_schedule_verification_expired"));
  const overCeiling: ProfileVerificationRecord = {
    ...verification,
    rules: { verifiedAt: baseDate.toISOString(), expiresAt: new Date(baseDate.getTime() + 400 * DAY).toISOString() },
    fees: { ...verification.fees, expiresAt: new Date(baseDate.getTime() + 100 * DAY).toISOString() },
  };
  const ceilingGate = evaluateProfileGate(profile, true, overCeiling, baseDate);
  assert.ok(ceilingGate.reasons.some((reason) => reason.code === "rules_expiry_ceiling_exceeded"));
  assert.ok(ceilingGate.reasons.some((reason) => reason.code === "fee_expiry_ceiling_exceeded"));
  const disabledGate = evaluateProfileGate(profile, false, verification, baseDate);
  assert.ok(disabledGate.reasons.some((reason) => reason.code === "profile_disabled"));
});

test("international profiles DB engine: verification gating, variants, PCT package assembly & expiry hard-stop", { timeout: 180_000 }, async (t) => {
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
  const advanceDays = (days: number) => {
    clock = new Date(clock.getTime() + days * DAY);
  };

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

  const inventor: TestIdentity = { id: "user_inventor_a", email: "inventor@example.test", emailVerified: true };
  const firmOwner: TestIdentity = {
    id: "user_firm_owner", email: "owner@firm.example.test", emailVerified: true,
    orgId: "org_firm_alpha", orgRole: "tenant_owner", orgName: "Alpha IP LLP",
  };
  const firmPractitioner: TestIdentity = {
    id: "user_firm_ep_prac", email: "ep-practitioner@firm.example.test", emailVerified: true,
    orgId: "org_firm_alpha", orgRole: "practitioner",
  };

  const inventorContext = await asUser(inventor, async () => json(await tenancy.context()));
  const firmContext = await asUser(firmOwner, async () => json(await tenancy.context()));
  assert.equal((await asUser(firmPractitioner, () => tenancy.context())).status, 200);
  const personalMatter = await asUser(inventor, () => tenancy.createMatter({ title: "Synthetic PCT matter" }));
  assert.equal(personalMatter.status, 201);
  const personalMatterId = (await json(personalMatter)).matterId;
  const firmMatter = await asUser(firmOwner, () => tenancy.createMatter({ title: "Synthetic firm profile matter" }));
  assert.equal(firmMatter.status, 201);
  const firmMatterId = (await json(firmMatter)).matterId;
  const grantedMember = await asUser(firmOwner, () => tenancy.grantMatterMember(firmMatterId, {
    userId: firmPractitioner.id, role: "practitioner_reviewer",
  }));
  assert.equal(grantedMember.status, 201);

  await t.test("default-disabled strict allowlist blocks routes and unknown profiles until audited enablement", async () => {
    const catalog = await asUser(inventor, () => ops.catalog());
    assert.equal(catalog.status, 200);
    const body = await json<{ profiles: Array<{ profileKey: string; enabled: boolean; gate: { ok: boolean; reasons: Array<{ code: string }> } }> }>(catalog);
    assert.equal(body.profiles.length, 5);
    for (const profile of body.profiles) {
      assert.equal(profile.enabled, false);
      assert.equal(profile.gate.ok, false);
      assert.ok(profile.gate.reasons.some((reason) => reason.code === "profile_disabled"));
    }
    const blocked = await asUser(inventor, () => ops.selectRoute(personalMatterId, {
      profileKey: PROFILE_KEYS.pct, profileVersion: PROFILE_VERSION, routeKind: "pct_chapter_i", ro: "RO/IB", isa: "ISA/EP",
    }));
    assert.equal(blocked.status, 409);
    const blockedBody = await json(blocked);
    assert.equal(blockedBody.code, "profile_hard_stop");
    assert.ok(blockedBody.details.reasons.some((reason: { code: string }) => reason.code === "profile_disabled"));
    const unknown = await asUser(inventor, () => ops.selectRoute(personalMatterId, {
      profileKey: "unknown-profile", profileVersion: PROFILE_VERSION, routeKind: "pct_chapter_i", ro: "RO/IB", isa: "ISA/EP",
    }));
    assert.equal(unknown.status, 422);
    assert.equal((await json(unknown)).code, "profile_not_allowlisted");
    const unknownFees = await asUser(inventor, () => ops.estimateFees({ profileKey: "unknown-profile", facts: { pageCount: 10, claimCount: 2 } }));
    assert.equal(unknownFees.status, 422);
  });

  await t.test("Profile Verification Records enforce research, CI golden fixtures, FFL/locus rows and 90d/12mo ceilings; enablement is audited", async () => {
    // Non-firm (Mode A) cannot register global profile verification records.
    const personalAttempt = await asUser(inventor, () => ops.registerProfileVerification(profileVerificationPayload(PROFILE_KEYS.pct, clock)));
    assert.equal(personalAttempt.status, 403);
    // patent_web without operator pool is denied even for firm owner (and even with spoofed GUC).
    const webOnlyAttempt = await asUser(firmOwner, () => webOnlyOps.registerProfileVerification(profileVerificationPayload(PROFILE_KEYS.pct, clock)));
    assert.equal(webOnlyAttempt.status, 403);
    const client = await web.connect();
    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('app.platform_operator', 'true', true)");
      await assert.rejects(
        () => client.query("SELECT patent.enable_profile_route('pct-chapter-i-en', $1, $2, 'spoof', $3::timestamptz)", [PROFILE_VERSION, randomUUID(), clock.toISOString()]),
        /permission denied|platform_operator_required/,
      );
      await client.query("ROLLBACK");
    } finally {
      client.release();
    }

    const tooLongFee = await asUser(firmOwner, () => ops.registerProfileVerification(
      profileVerificationPayload(PROFILE_KEYS.pct, clock, { feeDays: 91 }),
    ));
    assert.equal(tooLongFee.status, 422);
    const tooLongRules = await asUser(firmOwner, () => ops.registerProfileVerification(
      profileVerificationPayload(PROFILE_KEYS.pct, clock, { rulesDays: 400 }),
    ));
    assert.equal(tooLongRules.status, 422);
    const tooLongRow = await asUser(firmOwner, () => ops.registerProfileVerification(
      profileVerificationPayload(PROFILE_KEYS.pct, clock, { rowDays: 400 }),
    ));
    assert.equal(tooLongRow.status, 422);
    const missingPrimary = profileVerificationPayload(PROFILE_KEYS.pct, clock);
    missingPrimary.primarySources = [];
    assert.equal((await asUser(firmOwner, () => ops.registerProfileVerification(missingPrimary))).status, 422);
    const missingGolden = profileVerificationPayload(PROFILE_KEYS.pct, clock);
    missingGolden.ciGolden.fixtureSha256 = "not-a-hash";
    assert.equal((await asUser(firmOwner, () => ops.registerProfileVerification(missingGolden))).status, 422);
    const missingRows = profileVerificationPayload(PROFILE_KEYS.pct, clock);
    missingRows.fflLocusRows = [{ ...(missingRows.fflLocusRows[0] as object), jurisdiction: "EP" } as never];
    assert.equal((await asUser(firmOwner, () => ops.registerProfileVerification(missingRows))).status, 422);

    const registered = await asUser(firmOwner, () => ops.registerProfileVerification(profileVerificationPayload(PROFILE_KEYS.pct, clock)));
    assert.equal(registered.status, 201);
    const record = await json(registered);
    assert.equal(record.profileKey, PROFILE_KEYS.pct);
    assert.equal(record.status, "active");
    assert.equal(record.fflLocusRows.length, 1);
    assert.equal(record.gate.ok, false);
    assert.ok(record.gate.reasons.some((reason: { code: string }) => reason.code === "profile_disabled"));

    // Mode A cannot enable a global profile route.
    const personalEnable = await asUser(inventor, () => ops.enableProfile(PROFILE_KEYS.pct, PROFILE_VERSION, {
      verificationId: record.verificationId, reason: "self enable attempt",
    }));
    assert.equal(personalEnable.status, 403);
    const enabled = await asUser(firmOwner, () => ops.enableProfile(PROFILE_KEYS.pct, PROFILE_VERSION, {
      verificationId: record.verificationId, reason: "Audited enablement of verified PCT profile.",
    }));
    assert.equal(enabled.status, 200);
    assert.equal((await json(enabled)).enabled, true);
    const catalog = await asUser(inventor, async () => json<{ profiles: Array<{ profileKey: string; enabled: boolean; gate: { ok: boolean } }> }>(await ops.catalog()));
    const pct = catalog.profiles.find((entry) => entry.profileKey === PROFILE_KEYS.pct);
    assert.equal(pct?.enabled, true);
    assert.equal(pct?.gate.ok, true);

    // Verification records are append-only; direct role writes are denied.
    await assert.rejects(adminDb.query("UPDATE patent.profile_verification_records SET status = 'revoked'"));
    await assert.rejects(adminDb.query("DELETE FROM patent.profile_verification_records"));
    const runtimeGroups = await withRuntimeRole(web, {
      tenantId: firmContext.tenantId, userId: firmOwner.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT profile_key, profile_version, status FROM patent.profile_verification_records ORDER BY profile_key",
    )).rows);
    assert.deepEqual(runtimeGroups, [{ profile_key: "pct-chapter-i-en", profile_version: "2026.1", status: "active" }]);
  });

  await t.test("Claim Variants are immutable: presentational requires profile practitioner approval; scope changes create a refrozen, re-verified Claim Revision", async () => {
    const credential = await asUser(firmOwner, () => ops.registerInternationalPractitionerCredential({
      userId: firmPractitioner.id,
      jurisdiction: "EP",
      registrationNumber: "EP-EPA-0001",
      registerName: "EPO Register of European Patent Attorneys",
      registerType: "EPO_EUROPEAN_PATENT_ATTORNEY",
      evidence: {
        sourceUrl: "https://example.invalid/epo-register/EP-EPA-0001",
        checkedAt: clock.toISOString(),
        snapshotSha256: sha256("epo-register-credential"),
      },
      verifiedAt: clock.toISOString(),
      expiresAt: new Date(clock.getTime() + 364 * DAY).toISOString(),
    }));
    assert.equal(credential.status, 201);
    const status = await asUser(firmPractitioner, () => ops.internationalPractitionerStatus(firmPractitioner.id, "EP"));
    assert.equal(status.status, 200);
    const statusBody = await json(status);
    assert.equal(statusBody.active, true);
    assert.equal(statusBody.verifiedForTenant, true);
    assert.equal(statusBody.expired, false);

    const sourceClaims: CanonicalClaim[] = [
      { id: "C1", number: 1, type: "independent", text: "A device comprising a housing (10) and a latch." },
      { id: "C2", number: 2, type: "dependent", text: "The device of claim 1, wherein the latch is spring-loaded.", dependsOn: ["C1"] },
    ];
    const presentational: CanonicalClaim[] = [
      { id: "C1", number: 1, type: "independent", text: "A device comprising a latch and a housing (10)." },
      { id: "C2", number: 2, type: "dependent", text: "The device of claim 1, wherein the latch is spring-loaded.", dependsOn: ["C1"] },
    ];
    const wrongKind = await asUser(firmOwner, () => ops.createClaimVariant(firmMatterId, {
      profileKey: PROFILE_KEYS.epo, profileVersion: PROFILE_VERSION, sourceClaims, variantClaims: presentational,
      variantKind: "scope_changing", sourceIrSha256: sha256("ir-variant-source"),
    }));
    assert.equal(wrongKind.status, 422);
    assert.equal((await json(wrongKind)).code, "claim_variant_kind_mismatch");
    const created = await asUser(firmOwner, () => ops.createClaimVariant(firmMatterId, {
      profileKey: PROFILE_KEYS.epo, profileVersion: PROFILE_VERSION, sourceClaims, variantClaims: presentational,
      sourceIrSha256: sha256("ir-variant-source"), sourceClaimRevisionId: "claimrev-1",
    }));
    assert.equal(created.status, 201);
    const variant = await json(created);
    assert.equal(variant.variantKind, "presentational");
    assert.equal(variant.approvalRequired, true);
    assert.equal(variant.approved, false);
    assert.notEqual(variant.variantId, undefined);

    // Owner cannot approve; verified EP practitioner attached to the matter approves.
    const ownerApprove = await asUser(firmOwner, () => ops.approveClaimVariant(firmMatterId, variant.variantId, { note: "owner" }));
    assert.equal(ownerApprove.status, 403);
    assert.equal((await json(ownerApprove)).code, "verified_profile_practitioner_required");
    const approved = await asUser(firmPractitioner, () => ops.approveClaimVariant(firmMatterId, variant.variantId, {
      note: "Presentational reference-sign reorder checked; scope unchanged.",
    }));
    assert.equal(approved.status, 201);
    const approval = await json(approved);
    assert.equal(approval.approverRole, "profile_practitioner");
    assert.equal(approval.jurisdiction, "EP");
    assert.equal(approval.verificationKind, "international_credential");
    const listed = await asUser(firmOwner, async () => json<Array<{ variantId: string; approved: boolean; approvals: unknown[] }>>(await ops.listClaimVariants(firmMatterId)));
    assert.equal(listed.find((entry) => entry.variantId === variant.variantId)?.approved, true);
    assert.equal(listed.find((entry) => entry.variantId === variant.variantId)?.approvals.length, 1);

    const scopeClaims: CanonicalClaim[] = [
      { id: "C1", number: 1, type: "independent", text: "A device consisting of a housing (10) and a latch." },
      { id: "C2", number: 2, type: "dependent", text: "The device of claim 1, wherein the latch is spring-loaded.", dependsOn: ["C1"] },
    ];
    const missingRevision = await asUser(firmOwner, () => ops.createClaimVariant(firmMatterId, {
      profileKey: PROFILE_KEYS.epo, profileVersion: PROFILE_VERSION, sourceClaims, variantClaims: scopeClaims,
      sourceIrSha256: sha256("ir-variant-source"), sourceClaimRevisionId: "claimrev-1",
    }));
    assert.equal(missingRevision.status, 409);
    assert.equal((await json(missingRevision)).code, "scope_changing_variant_requires_new_claim_revision");
    const missingFreeze = await asUser(firmOwner, () => ops.createClaimVariant(firmMatterId, {
      profileKey: PROFILE_KEYS.epo, profileVersion: PROFILE_VERSION, sourceClaims, variantClaims: scopeClaims,
      sourceIrSha256: sha256("ir-variant-source"), sourceClaimRevisionId: "claimrev-1",
      claimRevision: { humanRefreezeConfirmed: false, reverificationStatus: "passed", reverificationRef: "verify-1" },
    }));
    assert.equal(missingFreeze.status, 409);
    const scopeVariant = await asUser(firmOwner, () => ops.createClaimVariant(firmMatterId, {
      profileKey: PROFILE_KEYS.epo, profileVersion: PROFILE_VERSION, sourceClaims, variantClaims: scopeClaims,
      sourceIrSha256: sha256("ir-variant-source"), sourceClaimRevisionId: "claimrev-1",
      scopeChangeReason: "Narrowed transitional phrase to consisting of.",
      claimRevision: {
        humanRefreezeConfirmed: true, reverificationStatus: "passed",
        reverificationRef: "full-l1-l2-reverify-2026-01-15",
      },
    }));
    assert.equal(scopeVariant.status, 201);
    const scopeBody = await json(scopeVariant);
    assert.equal(scopeBody.variantKind, "scope_changing");
    assert.equal(scopeBody.approvalRequired, false);
    assert.match(scopeBody.newClaimRevisionId, /^[0-9a-f-]{36}$/);
    const revisionRows = await withRuntimeRole(web, {
      tenantId: firmContext.tenantId, userId: firmOwner.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT claim_revision_id, human_refrozen_by, reverification_status, reverification_ref FROM patent.profile_claim_revisions WHERE claim_revision_id = $1",
      [scopeBody.newClaimRevisionId],
    )).rows);
    assert.deepEqual(revisionRows, [{
      claim_revision_id: scopeBody.newClaimRevisionId,
      human_refrozen_by: firmOwner.id,
      reverification_status: "passed",
      reverification_ref: "full-l1-l2-reverify-2026-01-15",
    }]);
    // Immutable variants: UPDATE/DELETE are rejected even for the schema owner.
    await assert.rejects(adminDb.query("UPDATE patent.profile_claim_variants SET variant_kind = 'scope_changing' WHERE variant_id = $1", [variant.variantId]));
    await assert.rejects(adminDb.query("DELETE FROM patent.profile_claim_variants WHERE variant_id = $1", [variant.variantId]));
  });

  await t.test("fee estimator API reads versioned local-currency schedules with optional FX timestamps", async () => {
    const cases = [
      [PROFILE_KEYS.epo, "EUR"],
      [PROFILE_KEYS.cn, "CNY"],
      [PROFILE_KEYS.jp, "JPY"],
      [PROFILE_KEYS.kr, "KRW"],
    ] as const;
    for (const [profileKey, currency] of cases) {
      const res = await asUser(inventor, () => ops.estimateFees({
        profileKey, facts: { pageCount: 40, claimCount: 18, verifiedEntityEvidence: true, jurisdiction: PROFILE_KEYS.cn === profileKey ? "CN" : PROFILE_KEYS.jp === profileKey ? "JP" : PROFILE_KEYS.kr === profileKey ? "KR" : "EP" },
      }));
      assert.equal(res.status, 200, profileKey);
      const estimate = await json(res);
      assert.equal(estimate.currency, currency);
      assert.equal(estimate.excludesAgentAndAttorneyFees, true);
      assert.ok(estimate.tiers.worstCase.total > 0);
      if (profileKey !== PROFILE_KEYS.epo) assert.ok(estimate.tiers.verified.total < estimate.tiers.worstCase.total);
    }
    const fxRes = await asUser(inventor, () => ops.estimateFees({
      profileKey: PROFILE_KEYS.cn,
      facts: { pageCount: 35, claimCount: 12 },
      fx: { rateToUsd: 0.14, capturedAt: "2026-01-15T12:00:00.000Z" },
    }));
    assert.equal(fxRes.status, 200);
    const fxBody = await json(fxRes);
    assert.equal(fxBody.currency, "CNY");
    assert.equal(fxBody.fx.capturedAt, "2026-01-15T12:00:00.000Z");
    assert.ok(fxBody.fx.worstCaseUsd > 0);
  });

  await t.test("PCT Chapter I package assembly is pair-gated, pass-through preserving, ePCT-credential-free and sealed", async () => {
    const badPair = await asUser(inventor, () => ops.selectRoute(personalMatterId, {
      profileKey: PROFILE_KEYS.pct, profileVersion: PROFILE_VERSION, routeKind: "pct_chapter_i", ro: "RO/US", isa: "ISA/EP",
    }));
    assert.equal(badPair.status, 409);
    assert.equal((await json(badPair)).code, "pct_ro_isa_pair_ineligible");
    const selected = await asUser(inventor, () => ops.selectRoute(personalMatterId, {
      profileKey: PROFILE_KEYS.pct, profileVersion: PROFILE_VERSION, routeKind: "pct_chapter_i", ro: "RO/US", isa: "ISA/US",
    }));
    assert.equal(selected.status, 201);
    assert.equal((await json(selected)).ro, "RO/US");

    const credentialsRejected = await asUser(inventor, () => ops.assemblePctChapterIPackage(personalMatterId, {
      ir: pctIr(), ro: "RO/US", isa: "ISA/US", epctPassword: "should-never-be-stored",
    }));
    assert.equal(credentialsRejected.status, 422);
    assert.equal((await json(credentialsRejected)).code, "epct_credentials_forbidden");

    const assembled = await asUser(inventor, () => ops.assemblePctChapterIPackage(personalMatterId, {
      ir: pctIr(), ro: "RO/US", isa: "ISA/US", pageCount: 34,
      entity: { verifiedEntityEvidence: true },
    }));
    assert.equal(assembled.status, 201);
    const body = await json(assembled);
    assert.equal(body.status, "sealed");
    assert.equal(body.profileKey, PROFILE_KEYS.pct);
    assert.equal(body.routeKind, "pct_chapter_i");
    assert.match(body.packageId, /^[0-9a-f-]{36}$/);
    const names = body.artifacts.map((artifact: { name: string }) => artifact.name);
    for (const required of [
      "pct-ro-101-draft.json", "pct-rule-6-claims.docx", "pct-rule-8-abstract.docx", "pct-rule-11-physical.docx",
      "drawings/fig1.pdf", "sequence-listing/seq.xml", "pct-fee-estimate.json", "pct-deadlines.json", "epct-checklist.json",
    ]) {
      assert.ok(names.includes(required), `missing artifact ${required}`);
    }
    const drawingMeta = body.artifacts.find((artifact: { name: string }) => artifact.name === "drawings/fig1.pdf");
    assert.equal(drawingMeta.sha256, sha256(pdfa1bBytes));
    assert.equal(drawingMeta.passThrough, true);
    assert.equal(drawingMeta.transformed, false);
    const sequenceMeta = body.artifacts.find((artifact: { name: string }) => artifact.name === "sequence-listing/seq.xml");
    assert.equal(sequenceMeta.sha256, sha256(st26Bytes));
    assert.equal(sequenceMeta.passThrough, true);
    assert.equal(body.manifest.epctCredentialsStored, false);
    assert.equal(body.manifest.epctSubmissionAutomated, false);
    assert.equal(body.manifest.zeroAutonomousFiling, true);
    assert.equal(body.manifest.signatures, "blank");
    assert.equal(body.manifest.feeEstimate.currency, "CHF");
    assert.ok(body.manifest.feeEstimate.tiers.verified.total < body.manifest.feeEstimate.tiers.worstCase.total);
    const deadlines = body.manifest.deadlines as Array<{ code: string; date: string }>;
    assert.equal(deadlines.find((entry) => entry.code === "priority_period")?.date, "2026-01-10");
    assert.equal(deadlines.find((entry) => entry.code === "national_phase_entry_30m")?.date, "2027-07-10");
    const checklist = body.epctChecklist as Array<{ id: string; manual: boolean; note: string }>;
    assert.ok(checklist.length >= 7);
    assert.ok(checklist.every((item) => item.manual === true));
    assert.ok(checklist.some((item) => /never stores ePCT credentials/i.test(item.note)));

    const stored = await asUser(inventor, () => ops.getPackage(body.packageId));
    assert.equal(stored.status, 200);
    const storedBody = await json(stored);
    assert.equal(storedBody.status, "sealed");
    assert.equal(storedBody.invalidated, false);
    assert.equal(storedBody.manifestSha256, body.manifestSha256);
    const dbPackages = await withRuntimeRole(web, {
      tenantId: inventorContext.tenantId, userId: inventor.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT status, manifest->>'epctCredentialsStored' AS creds, manifest->>'epctSubmissionAutomated' AS auto FROM patent.profile_packages WHERE matter_id = $1",
      [personalMatterId],
    )).rows);
    assert.deepEqual(dbPackages, [{ status: "sealed", creds: "false", auto: "false" }]);
    const packageEvents = await withRuntimeRole(web, {
      tenantId: inventorContext.tenantId, userId: inventor.id, now: clock,
    }, async (client) => (await client.query(
      "SELECT event_type FROM patent.profile_package_events WHERE matter_id = $1 ORDER BY created_at, event_id",
      [personalMatterId],
    )).rows.map((row) => row.event_type));
    assert.ok(packageEvents.includes("sealed"));
  });

  await t.test("international packages preserve the US-only residency disclosure and require IN/EU cross-border acknowledgement", async () => {
    const indiaUser: TestIdentity = { id: "user_inventor_in_profile", email: "inventor-in@example.test", emailVerified: true };
    const indiaContext = await asUser(indiaUser, async () => json(await tenancy.context()));
    assert.equal(indiaContext.residenceJurisdiction, undefined);
    assert.equal((await asUser(indiaUser, () => tenancy.setResidenceJurisdiction({ residenceJurisdiction: "IN" }))).status, 200);
    const indiaMatter = await asUser(indiaUser, () => tenancy.createMatter({ title: "Synthetic India cross-border matter" }));
    assert.equal(indiaMatter.status, 201);
    const indiaMatterId = (await json(indiaMatter)).matterId;
    const blocked = await asUser(indiaUser, () => ops.assemblePctChapterIPackage(indiaMatterId, {
      ir: pctIr({ irRevisionId: "ir-pct-in-001" }), ro: "RO/IB", isa: "ISA/EP",
    }));
    assert.equal(blocked.status, 403);
    assert.equal((await json(blocked)).code, "cross_border_disclosure_required");
    const policies = await asUser(indiaUser, async () => json<Array<{ policyKey: string; version: string; jurisdiction: string }>>(await tenancy.policyCatalog()));
    const crossPolicy = policies.find((policy) => policy.policyKey === "cross_border_us_only" && policy.jurisdiction === "IN");
    assert.ok(crossPolicy);
    assert.equal((await asUser(indiaUser, () => tenancy.acceptCrossBorderDisclosure({ version: crossPolicy!.version }))).status, 201);
    const assembled = await asUser(indiaUser, () => ops.assemblePctChapterIPackage(indiaMatterId, {
      ir: pctIr({ irRevisionId: "ir-pct-in-001" }), ro: "RO/IB", isa: "ISA/EP",
    }));
    assert.equal(assembled.status, 201);
    const body = await json(assembled);
    assert.equal(body.manifest.residencyDisclosure.usOnlyProcessing, true);
    assert.equal(body.manifest.residencyDisclosure.crossBorderDisclosureAcknowledged, true);
    assert.equal(body.manifest.residencyDisclosure.residenceJurisdiction, "IN");
    assert.match(body.manifest.residencyDisclosure.statement, /US-only processing/i);
  });

  await t.test("90-day fee expiry via injectable clock imposes a matter-wide hard-stop and invalidates affected packages", async () => {
    const packagesBefore = await asUser(inventor, async () => json<Array<{ packageId: string; status: string }>>(await ops.listPackages(personalMatterId)));
    const sealed = packagesBefore.find((entry) => entry.status === "sealed");
    assert.ok(sealed);
    advanceDays(61);
    const gate = await asUser(inventor, () => ops.matterGate(personalMatterId));
    assert.equal(gate.status, 200);
    const gateBody = await json(gate);
    assert.equal(gateBody.blocked, true);
    assert.equal(gateBody.hardStop, true);
    assert.ok(gateBody.reasons.some((reason: { code: string }) => reason.code === "fee_schedule_verification_expired"));
    assert.ok(gateBody.invalidatedPackageIds.includes(sealed!.packageId));
    const stored = await asUser(inventor, async () => json(await ops.getPackage(sealed!.packageId)));
    assert.equal(stored.status, "invalidated");
    assert.equal(stored.invalidated, true);
    assert.equal(stored.invalidationReason, "profile_hard_stop");
    const reassemble = await asUser(inventor, () => ops.assemblePctChapterIPackage(personalMatterId, {
      ir: pctIr(), ro: "RO/US", isa: "ISA/US",
    }));
    assert.equal(reassemble.status, 409);
    assert.equal((await json(reassemble)).code, "profile_hard_stop");
    // FFL/locus row and credential expiry are also hard-stops (12-month ceiling).
    const newVerification = await asUser(firmOwner, () => ops.registerProfileVerification(
      profileVerificationPayload(PROFILE_KEYS.pct, clock, { feeDays: 30, rulesDays: 364, rowDays: 364, credentialDays: 364 }),
    ));
    assert.equal(newVerification.status, 201);
    const newRecord = await json(newVerification);
    assert.equal((await asUser(firmOwner, () => ops.enableProfile(PROFILE_KEYS.pct, PROFILE_VERSION, {
      verificationId: newRecord.verificationId, reason: "Renewed synthetic verification for 12-month expiry test.",
    }))).status, 200);
    advanceDays(365);
    const laterGate = await asUser(inventor, async () => json(await ops.matterGate(personalMatterId)));
    assert.equal(laterGate.blocked, true);
    const codes = laterGate.reasons.map((reason: { code: string }) => reason.code);
    assert.ok(codes.includes("rules_verification_expired"));
    assert.ok(codes.includes("credentials_verification_expired"));
    assert.ok(codes.includes("ffl_locus_expired"));
  });
});
