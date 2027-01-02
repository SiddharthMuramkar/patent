import assert from "node:assert/strict";
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";
import { makeTenancyOperations } from "../src/tenancy";
import {
  enterpriseFlags,
  makeEnterpriseGovernanceOperations,
  type EnterpriseIdentity,
  type PlatformRole,
} from "../src/enterprise-governance";
import { makeSiemOperations } from "../src/siem";
import {
  isRevocationCode,
  makeKeyCustodyEnterpriseOperations,
  type AwsKmsPort,
  type AwsS3Port,
  type KmsKeyInfo,
  type S3BucketConfig,
  type S3PutResult,
} from "../src/key-custody-enterprise";
import { makePrivateLinkOperations, publicEndpoints } from "../src/private-link";

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};
const sha = (value: string | Uint8Array) => createHash("sha256").update(value).digest("hex");
async function json<T = Record<string, any>>(response: Response): Promise<T> {
  return response.json() as Promise<T>;
}
async function withRuntime<T>(
  pool: Pool,
  ctx: { tenantId: string; userId: string; now: Date },
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
      [ctx.tenantId, ctx.userId, ctx.now.toISOString()],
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

type PlatformIdentity = EnterpriseIdentity & UserIdentity & { platformRoles?: PlatformRole[] };

class FakeKmsError extends Error {
  constructor(public readonly code: string) {
    super(code);
  }
}

class FakeKms implements AwsKmsPort {
  keys = new Map<string, { material: Buffer; keyManager: "CUSTOMER" | "AWS"; keyState: string; region: string }>();
  failCode: string | null = null;
  corruptDecryptKeys = new Set<string>();
  calls: Array<{ op: string; keyId: string }> = [];

  addKey(arn: string, opts: { keyManager?: "CUSTOMER" | "AWS"; keyState?: string } = {}) {
    const match = /^arn:aws:kms:(us-[a-z]+-[0-9]):/.exec(arn);
    this.keys.set(arn, {
      material: createHash("sha256").update(`synthetic-kms:${arn}`).digest(),
      keyManager: opts.keyManager ?? "CUSTOMER",
      keyState: opts.keyState ?? "Enabled",
      region: match?.[1] ?? "us-east-1",
    });
  }

  async describeKey(input: { keyId: string }): Promise<KmsKeyInfo> {
    this.calls.push({ op: "describeKey", keyId: input.keyId });
    if (this.failCode) throw new FakeKmsError(this.failCode);
    const key = this.keys.get(input.keyId);
    if (!key) throw new FakeKmsError("NotFoundException");
    return {
      keyId: input.keyId,
      arn: input.keyId,
      keyManager: key.keyManager,
      keyState: key.keyState,
      region: key.region,
    };
  }

  async encrypt(input: { keyId: string; plaintext: Uint8Array }): Promise<Uint8Array> {
    this.calls.push({ op: "encrypt", keyId: input.keyId });
    if (this.failCode) throw new FakeKmsError(this.failCode);
    const key = this.keys.get(input.keyId);
    if (!key) throw new FakeKmsError("NotFoundException");
    if (key.keyState !== "Enabled") throw new FakeKmsError(key.keyState);
    const iv = randomBytes(12);
    const cipher = createCipheriv("aes-256-gcm", key.material, iv);
    const ciphertext = Buffer.concat([cipher.update(Buffer.from(input.plaintext)), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ciphertext]);
  }

  async decrypt(input: { keyId: string; ciphertext: Uint8Array }): Promise<Uint8Array> {
    this.calls.push({ op: "decrypt", keyId: input.keyId });
    if (this.failCode) throw new FakeKmsError(this.failCode);
    if (this.corruptDecryptKeys.has(input.keyId)) return Buffer.from("corrupted-roundtrip");
    const key = this.keys.get(input.keyId);
    if (!key) throw new FakeKmsError("NotFoundException");
    if (key.keyState !== "Enabled") throw new FakeKmsError(key.keyState);
    const payload = Buffer.from(input.ciphertext);
    const iv = payload.subarray(0, 12);
    const tag = payload.subarray(12, 28);
    const ciphertext = payload.subarray(28);
    const decipher = createDecipheriv("aes-256-gcm", key.material, iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  }
}

class FakeS3 implements AwsS3Port {
  configs = new Map<string, S3BucketConfig>();
  objects = new Map<string, { body: Buffer; cmkArn: string; bucketKeyEnabled: boolean }>();
  calls: Array<Record<string, any>> = [];
  forceBucketKeyEnabled = false;

  addBucket(bucket: string, config: S3BucketConfig) {
    this.configs.set(bucket, config);
  }

  async getBucketConfig(input: { bucket: string }): Promise<S3BucketConfig> {
    this.calls.push({ op: "getBucketConfig", bucket: input.bucket });
    const config = this.configs.get(input.bucket);
    if (!config) throw new Error("NoSuchBucket");
    return config;
  }

  async putObject(input: {
    bucket: string; key: string; body: Uint8Array;
    sse: { algorithm: "aws:kms"; kmsKeyId: string; bucketKeyEnabled: false };
  }): Promise<S3PutResult> {
    this.calls.push({ op: "putObject", bucket: input.bucket, key: input.key, sse: input.sse });
    if (this.forceBucketKeyEnabled) {
      return { etag: sha(Buffer.from(input.body)), sseKmsKeyId: input.sse.kmsKeyId, bucketKeyEnabled: true };
    }
    const body = Buffer.from(input.body);
    this.objects.set(`${input.bucket}/${input.key}`, { body, cmkArn: input.sse.kmsKeyId, bucketKeyEnabled: input.sse.bucketKeyEnabled });
    return {
      etag: sha(body),
      sseKmsKeyId: input.sse.kmsKeyId,
      bucketKeyEnabled: input.sse.bucketKeyEnabled,
    };
  }

  async getObject(input: {
    bucket: string; key: string; expectedKmsKeyId?: string; allowedKmsKeyIds?: string[];
  }): Promise<Uint8Array> {
    this.calls.push({ op: "getObject", bucket: input.bucket, key: input.key });
    const object = this.objects.get(`${input.bucket}/${input.key}`);
    if (!object) throw new Error("NoSuchKey");
    if (input.allowedKmsKeyIds) {
      if (!input.allowedKmsKeyIds.includes(object.cmkArn)) throw new Error("UnexpectedKmsKey");
    } else if (input.expectedKmsKeyId && object.cmkArn !== input.expectedKmsKeyId) {
      throw new Error("UnexpectedKmsKey");
    }
    return object.body;
  }
}

function bucketConfig(cmkArn: string, overrides: Partial<S3BucketConfig> = {}): S3BucketConfig {
  return {
    region: "us-east-1",
    publicAccessBlock: {
      blockPublicAcls: true, ignorePublicAcls: true, blockPublicPolicy: true, restrictPublicBuckets: true,
    },
    encryption: { algorithm: "aws:kms", kmsKeyId: cmkArn },
    bucketKeyEnabled: false,
    tlsOnly: true,
    ...overrides,
  };
}

test("phase 3 enterprise CER, Shared Domains, SIEM, BYO KMS/S3 and PrivateLink", { timeout: 240_000 }, async (t) => {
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
  t.after(async () => {
    await Promise.allSettled([web.end(), schema.end(), adminDb.end()]);
    try {
      await admin.query(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });
  for (const file of (await readdir(new URL("../../db/migrations/", import.meta.url))).filter((f) => f.endsWith(".sql")).sort()) {
    await schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }

  let clock = new Date("2026-01-15T12:00:00.000Z");
  const now = () => clock;
  const identities = new Map<string, PlatformIdentity | null>();
  let currentUser = "";
  const asUser = async <T>(identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentUser = identity?.id ?? "";
    identities.set(currentUser, identity as PlatformIdentity | null);
    return run();
  };
  const readIdentity = async () => identities.get(currentUser) ?? null;

  const tenancy = makeTenancyOperations(web, readIdentity, { now });
  const enterprise = makeEnterpriseGovernanceOperations(web, readIdentity, { now, operatorPool: schema });
  const webOnlyEnterprise = makeEnterpriseGovernanceOperations(web, readIdentity, { now });

  const firmOwner: PlatformIdentity = {
    id: "user_ent_owner", email: "owner@ent.example.test", emailVerified: true,
    orgId: "org_ent_firm", orgRole: "tenant_owner", orgName: "Enterprise Synthetic LLP",
    platformRoles: ["compliance_lead"],
  };
  const firmAdmin: PlatformIdentity = {
    id: "user_ent_admin", email: "admin@ent.example.test", emailVerified: true,
    orgId: "org_ent_firm", orgRole: "tenant_admin", orgName: "Enterprise Synthetic LLP",
    platformRoles: ["cto"],
  };
  const otherOwner: PlatformIdentity = {
    id: "user_ent_other_owner", email: "owner@other.example.test", emailVerified: true,
    orgId: "org_ent_other", orgRole: "tenant_owner", orgName: "Other Synthetic LLP",
  };
  const thirdOwner: PlatformIdentity = {
    id: "user_ent_third_owner", email: "owner@third.example.test", emailVerified: true,
    orgId: "org_ent_third", orgRole: "tenant_owner", orgName: "Third Synthetic LLP",
  };

  const firmMatter = await json(await asUser(firmOwner, () => tenancy.createMatter({ title: "Enterprise matter canary" })));
  const firmTenantId = firmMatter.tenantId as string;
  const firmMatterId = firmMatter.matterId as string;

  const evidenceItem = (code: string, validUntil: string) => ({
    code,
    evidenceId: `ev-${code}-synthetic`,
    evidenceHash: sha(`evidence:${code}`),
    validUntil,
  });
  const fullEvidenceItems = (validUntil: string) => [
    evidenceItem("soc2_type_i", validUntil),
    evidenceItem("soc2_type_ii", validUntil),
    evidenceItem("pen_test_annual", validUntil),
    evidenceItem("pen_test_critical_retest", validUntil),
    evidenceItem("pen_test_high_retest", validUntil),
    evidenceItem("cyber_e_and_o", validUntil),
    evidenceItem("tech_e_and_o", validUntil),
  ];
  let lastCerId: string | null = null;
  const issueCer = async (opts: { items?: Array<Record<string, unknown>>; expiresAt?: string; issuedAt?: string } = {}) => {
    const issuedAt = opts.issuedAt ?? clock.toISOString();
    const items = opts.items ?? fullEvidenceItems(new Date(clock.getTime() + 300 * 86_400_000).toISOString());
    const proposed = await asUser(firmOwner, () => enterprise.proposeComplianceEvidenceRecord({
      items,
      issuedAt,
      ...(opts.expiresAt ? { expiresAt: opts.expiresAt } : {}),
      ...(lastCerId ? { supersedesCerId: lastCerId } : {}),
    }));
    assert.equal(proposed.status, 201, JSON.stringify(await proposed.clone().json()));
    const draft = await json(proposed);
    const signed = await asUser(firmAdmin, () => enterprise.countersignComplianceEvidenceRecord(draft.draftId));
    assert.equal(signed.status, 201, JSON.stringify(await signed.clone().json()));
    const cer = await json(signed);
    lastCerId = cer.cerId;
    return cer;
  };

  await t.test("dual-signed CER gates all six flags, expiry halts gated work and preserves read/export/delete, dual override", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    // No CER yet: every enterprise flag is hard-gated.
    const noCerEntitlements = await asUser(firmOwner, () => enterprise.setEnterpriseEntitlements({
      flags: Object.fromEntries(enterpriseFlags.map((flag) => [flag, true])),
    }));
    assert.equal(noCerEntitlements.status, 409);
    assert.equal((await json(noCerEntitlements)).error, "CER_MISSING");
    for (const flag of enterpriseFlags) {
      const gate = await asUser(firmOwner, () => enterprise.evaluateEnterpriseGate(flag));
      assert.equal(gate.status, 403, flag);
      assert.equal((await json(gate)).error, "CER_MISSING", flag);
    }

    // Non-lead cannot propose; dual signature must be distinct.
    const wrongProposer = await asUser(firmAdmin, () => enterprise.proposeComplianceEvidenceRecord({ items: fullEvidenceItems("2027-01-01T00:00:00Z") }));
    assert.equal(wrongProposer.status, 403);
    const forbiddenItem = await asUser(firmOwner, () => enterprise.proposeComplianceEvidenceRecord({
      items: [{ ...evidenceItem("soc2_type_ii", "2028-01-01T00:00:00Z"), title: "CANARY CONTRACT TITLE" }],
    }));
    assert.equal(forbiddenItem.status, 422);
    assert.equal((await json(forbiddenItem)).error, "EVIDENCE_INVALID");
    // Missing required retest evidence produces EVIDENCE_INVALID at evaluation.
    const invalidCer = await issueCer({
      items: [
        evidenceItem("soc2_type_ii", "2028-01-01T00:00:00Z"),
        evidenceItem("pen_test_annual", "2028-01-01T00:00:00Z"),
        evidenceItem("cyber_e_and_o", "2028-01-01T00:00:00Z"),
        evidenceItem("tech_e_and_o", "2028-01-01T00:00:00Z"),
      ],
    });
    const invalidEval = await json(await asUser(firmOwner, () => enterprise.evaluateComplianceEvidence()));
    assert.equal(invalidEval.valid, false);
    assert.equal(invalidEval.errorCode, "EVIDENCE_INVALID");
    assert.ok(invalidEval.evidenceErrors.includes("pen_test_critical_retest_required"));
    const invalidGate = await asUser(firmOwner, () => enterprise.startEnterpriseGatedWorkflow({ workflowKind: "sso_setup", flag: "sso_scim" }));
    assert.equal(invalidGate.status, 403);
    assert.equal((await json(invalidGate)).error, "EVIDENCE_INVALID");
    const invalidEntitlement = await asUser(firmOwner, () => enterprise.setEnterpriseEntitlements({ flags: { sso_scim: true } }));
    assert.equal(invalidEntitlement.status, 409);
    assert.equal((await json(invalidEntitlement)).error, "EVIDENCE_INVALID");

    // Validity cannot exceed earliest item expiry / 12 months.
    const tooLong = await asUser(firmOwner, () => enterprise.proposeComplianceEvidenceRecord({
      items: fullEvidenceItems("2027-06-01T00:00:00Z"),
      issuedAt: clock.toISOString(),
      expiresAt: "2027-06-02T00:00:00Z",
      supersedesCerId: invalidCer.cerId,
    }));
    assert.equal(tooLong.status, 422);
    assert.equal((await json(tooLong)).error, "EVIDENCE_INVALID");

    // Valid CER supersedes the invalid one; expiry is capped at 12 months from issuance.
    const validDraftRes = await asUser(firmOwner, () => enterprise.proposeComplianceEvidenceRecord({
      items: fullEvidenceItems("2028-01-01T00:00:00Z"),
      issuedAt: "2026-01-15T12:00:00.000Z",
      supersedesCerId: invalidCer.cerId,
    }));
    assert.equal(validDraftRes.status, 201);
    const validDraft = await json(validDraftRes);
    assert.equal(validDraft.expiresAt, "2027-01-15T12:00:00.000Z");
    const selfSign = await asUser(firmOwner, () => enterprise.countersignComplianceEvidenceRecord(validDraft.draftId));
    assert.equal(selfSign.status, 403);
    const validCer = await json(await asUser(firmAdmin, () => enterprise.countersignComplianceEvidenceRecord(validDraft.draftId)));
    lastCerId = validCer.cerId;
    assert.equal(validCer.expiresAt, "2027-01-15T12:00:00.000Z");
    assert.equal(validCer.supersedesCerId, invalidCer.cerId);
    assert.equal(validCer.versionSeq, 2);
    const storedCer = await adminDb.query(
      "SELECT compliance_lead_user_id, cto_user_id, expires_at FROM patent.compliance_evidence_records WHERE cer_id = $1",
      [validCer.cerId],
    );
    assert.equal(storedCer.rows[0].compliance_lead_user_id, firmOwner.id);
    assert.equal(storedCer.rows[0].cto_user_id, firmAdmin.id);
    await assert.rejects(
      adminDb.query("UPDATE patent.compliance_evidence_records SET body = '{}'::jsonb WHERE cer_id = $1", [validCer.cerId]),
      /append_only_table/,
    );
    const chainError = await asUser(firmOwner, () => enterprise.proposeComplianceEvidenceRecord({
      items: fullEvidenceItems("2028-01-01T00:00:00Z"),
      supersedesCerId: invalidCer.cerId,
    }));
    assert.equal(chainError.status, 422);
    assert.equal((await json(chainError)).error, "CER_CHAIN_INVALID");

    // Valid CER + enabled entitlements unlock all six flags.
    const enabled = await asUser(firmOwner, () => enterprise.setEnterpriseEntitlements({
      flags: Object.fromEntries(enterpriseFlags.map((flag) => [flag, true])),
    }));
    assert.equal(enabled.status, 200);
    const enabledBody = await json(enabled);
    assert.ok(enterpriseFlags.every((flag) => enabledBody.effectiveFlags[flag] === true));
    for (const flag of enterpriseFlags) {
      const gate = await asUser(firmOwner, () => enterprise.evaluateEnterpriseGate(flag));
      assert.equal(gate.status, 200, flag);
      const started = await asUser(firmOwner, () => enterprise.startEnterpriseGatedWorkflow({ workflowKind: `wf_${flag}`, flag }));
      assert.equal(started.status, 201, flag);
    }

    // Expiry halts new gated work/activation immediately, preserving read/export/delete.
    const expiry = new Date(validCer.expiresAt);
    clock = new Date(expiry.getTime() + 1_000);
    const expiredEval = await json(await asUser(firmOwner, () => enterprise.evaluateComplianceEvidence()));
    assert.equal(expiredEval.valid, false);
    assert.equal(expiredEval.errorCode, "CER_EXPIRED");
    assert.equal(expiredEval.cerId, validCer.cerId);
    assert.equal(
      new Date(expiredEval.remediationWindowEndsAt).getTime(),
      expiry.getTime() + 30 * 86_400_000,
    );
    for (const flag of enterpriseFlags) {
      const blocked = await asUser(firmOwner, () => enterprise.startEnterpriseGatedWorkflow({ workflowKind: `wf_${flag}`, flag }));
      assert.equal(blocked.status, 403, flag);
      assert.equal((await json(blocked)).error, "CER_EXPIRED", flag);
    }
    const suspended = await asUser(firmOwner, () => enterprise.setEnterpriseEntitlements({ flags: { custom_dpa: false } }));
    assert.equal(suspended.status, 200);
    const suspendedBody = await json(suspended);
    assert.equal(suspendedBody.suspendedReasonCode, "CER_EXPIRED");
    assert.ok(enterpriseFlags.every((flag) => suspendedBody.effectiveFlags[flag] === false));
    const rejectedNewFlag = await asUser(firmOwner, () => enterprise.setEnterpriseEntitlements({ flags: { sso_scim: false, enterprise_sla: true } }));
    assert.equal(rejectedNewFlag.status, 409);
    assert.equal((await json(rejectedNewFlag)).error, "CER_EXPIRED");
    for (const operation of ["read", "export", "delete"] as const) {
      const preserved = await asUser(firmOwner, () => enterprise.authorizeDataOperation(operation));
      assert.equal(preserved.status, 200);
      const preservedBody = await json(preserved);
      assert.equal(preservedBody.allowed, true);
      assert.equal(preservedBody.cerValid, false);
      assert.ok(preservedBody.remediationWindowEndsAt);
    }

    // Manual override requires dual approval + immutable audit.
    const overrideReq = await asUser(firmOwner, () => enterprise.requestGateOverride({
      flag: "byo_kms_s3_cmek",
      reason: "synthetic remediation override",
      expiresAt: new Date(clock.getTime() + 7 * 86_400_000).toISOString(),
    }));
    assert.equal(overrideReq.status, 201);
    const override = await json(overrideReq);
    const stillBlocked = await asUser(firmOwner, () => enterprise.evaluateEnterpriseGate("byo_kms_s3_cmek"));
    assert.equal(stillBlocked.status, 403);
    const selfApprove = await asUser(firmOwner, () => enterprise.approveGateOverride(override.overrideId));
    assert.equal(selfApprove.status, 403);
    assert.equal((await json(selfApprove)).error, "dual_approval_distinct_required");
    const approved = await asUser(firmAdmin, () => enterprise.approveGateOverride(override.overrideId));
    assert.equal(approved.status, 200);
    const allowedOverride = await asUser(firmOwner, () => enterprise.evaluateEnterpriseGate("byo_kms_s3_cmek"));
    assert.equal(allowedOverride.status, 200);
    const allowedBody = await json(allowedOverride);
    assert.equal(allowedBody.allowed, true);
    assert.equal(allowedBody.overrideId, override.overrideId);
    const otherFlagBlocked = await asUser(firmOwner, () => enterprise.evaluateEnterpriseGate("siem_streaming"));
    assert.equal(otherFlagBlocked.status, 403);
    const auditRows = await adminDb.query(
      "SELECT event_type FROM patent.enterprise_governance_audit WHERE tenant_id = $1 ORDER BY created_at, event_type",
      [firmTenantId],
    );
    const auditTypes = auditRows.rows.map((row: any) => row.event_type);
    assert.ok(auditTypes.includes("gate_override_requested"));
    assert.ok(auditTypes.includes("gate_override_approved"));
    assert.ok(auditTypes.includes("enterprise_gate_override_used"));
  });

  await t.test("versioned legal clause matrices and Tier 1/2 subprocessor review + 30-day notice", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    const matrices = await json(await asUser(firmOwner, () => enterprise.listLegalClauseMatrices()));
    const ids = matrices.map((matrix: any) => matrix.versionId).sort();
    assert.deepEqual(ids, [
      "byo_kms_addendum.v1", "dpa.v1", "india_dpdp_addendum.v1", "msa.v1", "security_addendum.v1",
    ]);
    const msa = matrices.find((matrix: any) => matrix.versionId === "msa.v1");
    assert.equal(msa.clauses.liabilityCapMonths, 12);
    assert.equal(msa.clauses.superCapUsd, 2_000_000);
    assert.equal(msa.clauses.subprocessorNoticeDays, 30);
    const security = matrices.find((matrix: any) => matrix.versionId === "security_addendum.v1");
    assert.equal(security.clauses.rtoHours, 4);
    assert.equal(security.clauses.rpoHours, 1);
    assert.equal(security.clauses.breachNoticeHours, 24);
    const dpa = matrices.find((matrix: any) => matrix.versionId === "dpa.v1");
    assert.equal(dpa.clauses.breachNoticeHours, 72);
    const byo = matrices.find((matrix: any) => matrix.versionId === "byo_kms_addendum.v1");
    assert.equal(byo.clauses.s3BucketKeys, "DISABLED");
    const dpdp = matrices.find((matrix: any) => matrix.versionId === "india_dpdp_addendum.v1");
    assert.equal(dpdp.clauses.breachNoticeHours, 72);
    assert.equal((await asUser(firmOwner, () => enterprise.acceptLegalClauseMatrix({ versionId: "msa.v1" }))).status, 201);
    assert.equal((await asUser(firmOwner, () => enterprise.acceptLegalClauseMatrix({ versionId: "msa.v99" }))).status, 404);

    const tier1 = await asUser(firmOwner, () => enterprise.recordSubprocessorReview({
      subprocessorCode: "SUB_NEON_DB",
      tier: 1,
      reviewKind: "pre_onboarding",
      evidenceSha256: "b".repeat(64),
      expiresAt: "2026-01-20T00:00:00.000Z",
    }));
    assert.equal(tier1.status, 201);
    const tier1Body = await json(tier1);
    const tier2 = await asUser(firmOwner, () => enterprise.recordSubprocessorReview({
      subprocessorCode: "SUB_EMAIL_EDGE",
      tier: 2,
      reviewKind: "material_change",
      evidenceSha256: "c".repeat(64),
    }));
    assert.equal(tier2.status, 201);
    const tier2Body = await json(tier2);
    assert.equal((await asUser(firmOwner, () => enterprise.recordSubprocessorReview({
      subprocessorCode: "BAD", tier: 3, reviewKind: "annual", evidenceSha256: "d".repeat(64),
    }))).status, 422);
    assert.equal((await asUser(firmOwner, () => enterprise.recordSubprocessorReview({
      subprocessorCode: "BAD", tier: 1, reviewKind: "annual", evidenceSha256: "d".repeat(64),
      expiresAt: "2028-01-15T00:00:00.000Z",
    }))).status, 422);

    const notice = await asUser(firmOwner, () => enterprise.sendSubprocessorNotice({
      subprocessorCode: "SUB_EMAIL_EDGE",
      changeCode: "REGION_ADDITION_SYNTHETIC",
      reviewId: tier2Body.reviewId,
    }));
    assert.equal(notice.status, 201);
    const noticeBody = await json(notice);
    assert.equal(noticeBody.advanceDays, 30);
    assert.equal(
      new Date(noticeBody.effectiveAt).getTime() - new Date(noticeBody.noticeSentAt).getTime(),
      30 * 86_400_000,
    );
    clock = new Date(clock.getTime() + 29 * 86_400_000);
    const pending = await json(await asUser(firmOwner, () => enterprise.evaluateSubprocessorNotices()));
    assert.equal(pending.find((row: any) => row.noticeId === noticeBody.noticeId).status, "pending");
    const reviews = await json(await asUser(firmOwner, () => enterprise.listSubprocessorReviews()));
    assert.equal(reviews.find((row: any) => row.reviewId === tier1Body.reviewId).expired, true);
    clock = new Date(clock.getTime() + 86_400_000 + 1_000);
    const effective = await json(await asUser(firmOwner, () => enterprise.evaluateSubprocessorNotices()));
    assert.equal(effective.find((row: any) => row.noticeId === noticeBody.noticeId).status, "effective");

    // DB enforces the 30-day advance notice floor.
    await assert.rejects(
      withRuntime(web, { tenantId: firmTenantId, userId: firmOwner.id!, now: clock }, async (client) => {
        await client.query(
          `INSERT INTO patent.subprocessor_notice_workflows
             (notice_id, tenant_id, subprocessor_code, change_code, notice_sent_at, effective_at,
              status, created_by_user_id, created_at)
           VALUES ($1, $2, 'SUB_FAST', 'SHORT_NOTICE', $3, $4, 'pending', $5, $3)`,
          [
            randomUUID(), firmTenantId, clock.toISOString(),
            new Date(clock.getTime() + 86_400_000).toISOString(), firmOwner.id!,
          ],
        );
      }),
      /subprocessor_notice_workflows_check|violates check constraint/,
    );
  });

  await t.test("multi-IdP Shared Domains map multiple WorkOS Orgs under one Tenant without changing RLS/ethical walls", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    const first = await asUser(firmOwner, () => enterprise.addSharedDomain({ domain: "shared-firm.example" }));
    assert.equal(first.status, 201);
    const domain = await json(first);
    assert.equal(domain.policyMode, "strict");
    const secondDomain = await asUser(firmOwner, () => enterprise.addSharedDomain({ domain: "second-firm.example" }));
    assert.equal(secondDomain.status, 409);
    assert.equal((await json(secondDomain)).error, "strict_domain_policy_limit");
    assert.equal((await asUser(firmOwner, () => enterprise.addSharedDomain({ domain: "not a domain" }))).status, 422);

    const attachBase = await asUser(firmOwner, () => enterprise.attachSharedDomainOrganization({
      domainId: domain.domainId,
      workosOrgId: "org_ent_firm",
      idpConnectionRef: "idp_okta_primary",
    }));
    assert.equal(attachBase.status, 201);
    const attachBranch = await asUser(firmOwner, () => enterprise.attachSharedDomainOrganization({
      domainId: domain.domainId,
      workosOrgId: "org_ent_firm_branch",
      idpConnectionRef: "idp_entra_branch",
    }));
    assert.equal(attachBranch.status, 201);

    // Attaching an org already mapped to another tenant is rejected.
    await asUser(otherOwner, () => tenancy.createMatter({ title: "Other tenant matter" }));
    const otherDomain = await asUser(otherOwner, () => enterprise.addSharedDomain({ domain: "other-firm.example" }));
    assert.equal(otherDomain.status, 201);
    const otherDomainBody = await json(otherDomain);

    const steal = await asUser(otherOwner, () => enterprise.attachSharedDomainOrganization({
      domainId: otherDomainBody.domainId,
      workosOrgId: "org_ent_firm",
    }));
    assert.equal(steal.status, 409);
    assert.equal((await json(steal)).error, "workos_org_already_mapped");

    // Shared provisioning resolves the second org to the same Tenant.
    const branchIdentity: PlatformIdentity = {
      id: "user_ent_branch", email: "branch@shared-firm.example", emailVerified: true,
      orgId: "org_ent_firm_branch", orgRole: "practitioner",
    };
    const resolved = await asUser(firmOwner, () => enterprise.resolveSharedOrganizationIdentity({
      userId: branchIdentity.id,
      orgId: "org_ent_firm_branch",
      orgRole: "practitioner",
      displayName: "Branch Org",
    }));
    assert.equal(resolved.status, 200);
    const resolvedBody = await json(resolved);
    assert.equal(resolvedBody.tenantId, firmTenantId);
    assert.equal(resolvedBody.orgRole, "practitioner");

    const branchMatter = await json(await asUser(branchIdentity, () => tenancy.createMatter({ title: "Branch matter" })));
    assert.equal(branchMatter.tenantId, firmTenantId);
    const crossOrgIsolation = await withRuntime(web, { tenantId: firmTenantId, userId: firmOwner.id!, now: clock }, async (client) => {
      const visible = await client.query("SELECT matter_id FROM patent.matters ORDER BY matter_id");
      return visible.rows.map((row: any) => row.matter_id as string);
    });
    assert.ok(crossOrgIsolation.includes(firmMatterId));
    assert.ok(!crossOrgIsolation.includes(branchMatter.matterId)); // Org membership never grants cross-matter access
    // Existing ethical-wall policy still blocks even a tenant admin on a walled matter.
    const block = await asUser(firmOwner, () => tenancy.blockEthicalWall(firmMatterId, {
      blockedUserId: branchIdentity.id!, reason: "synthetic wall",
    }));
    assert.equal(block.status, 201);
    // Add branch user to matter but wall remains restrictive.
    await withRuntime(web, { tenantId: firmTenantId, userId: firmOwner.id!, now: clock }, async (client) => {
      await client.query(
        `INSERT INTO patent.matter_members
           (member_id, tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at)
         VALUES ($1, $2, $3, $4, 'matter_lead', false, $5, $6)`,
        [randomUUID(), firmTenantId, firmMatterId, branchIdentity.id!, firmOwner.id!, clock.toISOString()],
      );
    });
    const walledResult = await withRuntime(web, { tenantId: firmTenantId, userId: branchIdentity.id!, now: clock }, async (client) => {
      return (await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [firmMatterId])).rows;
    });
    assert.equal(walledResult.length, 0);

    // <=50 organizations per domain.
    let lastStatus = 0;
    for (let i = 0; i < 48; i += 1) {
      const res = await asUser(firmOwner, () => enterprise.attachSharedDomainOrganization({
        domainId: domain.domainId,
        workosOrgId: `org_ent_shared_${String(i).padStart(2, "0")}`,
      }));
      assert.equal(res.status, 201, `attach ${i}`);
      lastStatus = res.status;
    }
    assert.equal(lastStatus, 201);
    const overflow = await asUser(firmOwner, () => enterprise.attachSharedDomainOrganization({
      domainId: domain.domainId,
      workosOrgId: "org_ent_shared_overflow",
    }));
    assert.equal(overflow.status, 409);
    assert.equal((await json(overflow)).error, "shared_domain_org_limit_exceeded");
  });

  await t.test("content-free SIEM CloudEvents cover audit/sources with 24h retry, DLQ, 30d replay and retention", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    const sentRequests: Array<{ url: string; headers: Record<string, string>; body: any; signature: string }> = [];
    let failMode = false;
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
        for (const [key, value] of Object.entries(init.headers as Record<string, string>)) headers[key.toLowerCase()] = value;
      }
      const rawBody = typeof init?.body === "string" ? init.body : "";
      sentRequests.push({ url, headers, body: JSON.parse(rawBody), signature: headers["x-patent-signature"] ?? "" });
      if (failMode) return new Response("down", { status: 503 });
      return new Response("ok", { status: 200 });
    }) as typeof fetch;
    const siem = makeSiemOperations(web, readIdentity, {
      now,
      send: mockFetch,
      retryBackoffMs: () => 60_000,
    });
    const subRes = await asUser(firmOwner, () => siem.createSubscription({
      targetType: "webhook",
      endpointUrl: "https://siem.example.test/events",
      signingSecret: "synthetic-webhook-secret-1234",
    }));
    assert.equal(subRes.status, 201);
    const subscriptBody = await json(subRes);
    for (const [target, url] of [
      ["s3", "https://s3.siem.example.test/bucket"],
      ["splunk", "https://splunk.example.test/services/collector"],
      ["datadog", "https://datadoghq.example.test/api/v2/logs"],
    ] as const) {
      const res = await asUser(firmOwner, () => siem.createSubscription({
        targetType: target, endpointUrl: url, signingSecret: `synthetic-${target}-secret-1234`,
      }));
      assert.equal(res.status, 201);
    }

    // Platform audit event with content canary is transformed content-free.
    await withRuntime(web, { tenantId: firmTenantId, userId: firmOwner.id!, now: clock }, async (client) => {
      await client.query(
        `INSERT INTO patent.audit_events
           (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
         VALUES ($1, $2, $3, $4, 'synthetic_audit', $5, $6, $7, $8)`,
        [
          randomUUID(), firmTenantId, firmMatterId, firmOwner.id!, "subject-1",
          "CANARY REASON CLAIM TEXT", JSON.stringify({ code: "ALLOWED_CODE", title: "CANARY INVENTION TITLE" }),
          clock.toISOString(),
        ],
      );
    });
    const platformIngest = await json(await asUser(firmOwner, () => siem.ingestPlatformAuditEvents()));
    assert.ok(platformIngest.ingested >= 1);
    const events = await json(await asUser(firmOwner, () => siem.listEvents()));
    const platformEvent = events.find((event: any) => event.source === "platform_audit");
    assert.ok(platformEvent);
    const serializedEvent = JSON.stringify(events);
    assert.ok(!serializedEvent.includes("CANARY REASON"));
    assert.ok(!serializedEvent.includes("CANARY INVENTION TITLE"));
    assert.equal(platformEvent.cloudEvent.specversion, "1.0");
    assert.equal(platformEvent.cloudEvent.type, "patent.audit_event.v1");
    assert.equal(platformEvent.cloudEvent.data.schema, "audit_event.v1");
    const platformRetentionDays = (new Date(platformEvent.retainUntil).getTime() - new Date(platformEvent.receivedAt).getTime()) / 86_400_000;
    assert.ok(platformRetentionDays >= 7 * 365 - 2);

    // WorkOS log stream has 12-month retention; forbidden content is rejected.
    const workosEvent = await json(await asUser(firmOwner, () => siem.ingestSourceEvent({
      source: "workos_log_stream",
      eventType: "dsync.user.created",
      subjectId: "user_ent_owner",
      details: { code: "WORKOS_SYNC" },
    })));
    const workosRow = (await json(await asUser(firmOwner, () => siem.listEvents())))
      .find((event: any) => event.eventId === workosEvent.eventId);
    const workosRetentionDays = (new Date(workosRow.retainUntil).getTime() - new Date(workosRow.receivedAt).getTime()) / 86_400_000;
    assert.ok(workosRetentionDays >= 364 && workosRetentionDays <= 366);
    const contentRejected = await asUser(firmOwner, () => siem.ingestSourceEvent({
      source: "usage_ledger",
      eventType: "usage.recorded",
      details: { claimText: "CANARY CLAIM" },
    }));
    assert.equal(contentRejected.status, 422);
    assert.equal((await json(contentRejected)).error, "content_not_allowed");
    const detailTextRejected = await asUser(firmOwner, () => siem.ingestSourceEvent({
      source: "infra_log",
      eventType: "infra.health",
      details: { state: "CANARY FREE TEXT PHRASE" },
    }));
    assert.equal(detailTextRejected.status, 422);
    assert.equal((await json(detailTextRejected)).error, "content_not_allowed");
    const infraIngest = await asUser(firmOwner, () => siem.ingestSourceEvent({
      source: "infra_log",
      eventType: "infra.health",
      details: { code: "HEALTH_OK", region: "us-east-1" },
    }));
    assert.equal(infraIngest.status, 201);
    // CloudEvents stored in DB are content-free.
    const raw = await adminDb.query("SELECT cloud_event::text AS ce FROM patent.siem_events");
    assert.ok(raw.rows.every((row: any) => !row.ce.includes("CANARY")));

    // Deliver at-least-once to all four target types with valid HMAC signatures.
    const delivered = await json(await asUser(firmOwner, () => siem.deliverDue()));
    assert.ok(delivered.delivered >= 8); // 2 events x 4 targets
    for (const request of sentRequests) {
      assert.equal(request.headers["content-type"], "application/cloudevents+json");
      assert.match(request.signature, /^sha256=[0-9a-f]{64}$/);
      assert.equal(request.body.specversion, "1.0");
      assert.ok(!JSON.stringify(request.body).includes("CANARY"));
    }
    const targetsSeen = new Set(sentRequests.map((request) => request.headers["x-patent-target"]));
    assert.deepEqual([...targetsSeen].sort(), ["datadog", "s3", "splunk", "webhook"]);

    // Failure retries until the 24h window closes, then DLQ alert.
    failMode = true;
    const failEvent = await json(await asUser(firmOwner, () => siem.ingestSourceEvent({
      source: "cloudtrail",
      eventType: "aws.cloudtrail.event",
      details: { code: "CLOUDTRAIL_SYNC" },
    })));
    const firstFail = await json(await asUser(firmOwner, () => siem.deliverDue()));
    assert.equal(firstFail.retried, 4);
    const deliveriesAfterFail = await json(await asUser(firmOwner, () => siem.listDeliveries()));
    const retrying = deliveriesAfterFail.filter((row: any) => row.eventId === failEvent.eventId);
    assert.equal(retrying.length, 4);
    assert.ok(retrying.every((row: any) => row.status === "retrying" && row.attempts === 1));
    // Still within the 24h retry window after 1 hour.
    clock = new Date(clock.getTime() + 3_600_000);
    const secondFail = await json(await asUser(firmOwner, () => siem.deliverDue()));
    assert.equal(secondFail.retried, 4);
    // After 24 hours the delivery moves to DLQ and raises an alert.
    clock = new Date(clock.getTime() + 24 * 3_600_000);
    const dlqRun = await json(await asUser(firmOwner, () => siem.deliverDue()));
    assert.equal(dlqRun.dlq, 4);
    const alerts = await json(await asUser(firmOwner, () => siem.listDlqAlerts()));
    assert.equal(alerts.length, 4);
    assert.ok(alerts.every((alert: any) => alert.code === "SIEM_DELIVERY_DLQ" && alert.attempts === 3));

    // 30-day replay window; replay creates fresh at-least-once deliveries.
    const replay = await asUser(firmOwner, () => siem.replay({
      from: new Date("2026-01-15T00:00:00.000Z").toISOString(),
      to: new Date("2026-01-16T00:00:00.000Z").toISOString(),
    }));
    assert.equal(replay.status, 201);
    const replayBody = await json(replay);
    assert.ok(replayBody.eventCount >= 2);
    assert.ok(replayBody.deliveryCount >= 8);
    clock = new Date(clock.getTime() + 31 * 86_400_000);
    const oldReplay = await asUser(firmOwner, () => siem.replay({
      from: new Date("2025-12-01T00:00:00.000Z").toISOString(),
      to: new Date("2025-12-02T00:00:00.000Z").toISOString(),
    }));
    assert.equal(oldReplay.status, 422);
    assert.equal((await json(oldReplay)).error, "REPLAY_WINDOW_EXCEEDED");
  });

  await t.test("BYO KMS/S3 onboarding rejections, enrollment, dual-key rotation and revocation fail-closed", async () => {
    clock = new Date("2026-01-15T12:00:00.000Z");
    // Re-issue a valid CER at current time for gated enterprise flows.
    const cer = await issueCer();
    assert.ok(cer.cerId);
    const enable = await asUser(firmOwner, () => enterprise.setEnterpriseEntitlements({
      flags: Object.fromEntries(enterpriseFlags.map((flag) => [flag, true])),
    }));
    assert.equal(enable.status, 200);

    const customerCmk = "arn:aws:kms:us-east-1:222233334444:key/11111111-1111-1111-1111-111111111111";
    const awsManaged = "arn:aws:kms:us-east-1:222233334444:key/aws-managed";
    const rotationCmk = "arn:aws:kms:us-east-1:333344445555:key/22222222-2222-2222-2222-222222222222";
    const otherCmk = "arn:aws:kms:us-east-1:444455556666:key/33333333-3333-3333-3333-333333333333";
    const customerRole = "arn:aws:iam::222233334444:role/patent-byok";
    const rotationRole = "arn:aws:iam::333344445555:role/patent-byok";
    const otherRole = "arn:aws:iam::444455556666:role/patent-byok";
    const platformRole = "arn:aws:iam::111122223333:role/bad";
    const kms = new FakeKms();
    kms.addKey(customerCmk, { keyManager: "CUSTOMER", keyState: "Enabled" });
    kms.addKey(awsManaged, { keyManager: "AWS", keyState: "Enabled" });
    kms.addKey(rotationCmk, { keyManager: "CUSTOMER", keyState: "Enabled" });
    kms.addKey(otherCmk, { keyManager: "CUSTOMER", keyState: "Enabled" });
    const s3 = new FakeS3();
    s3.addBucket("ent-bucket-main", bucketConfig(customerCmk));
    s3.addBucket("ent-bucket-rotation", bucketConfig(rotationCmk));
    s3.addBucket("ent-bucket-other", bucketConfig(otherCmk));
    s3.addBucket("ent-bucket-bucket-keys", bucketConfig(customerCmk, { bucketKeyEnabled: true }));
    s3.addBucket("ent-bucket-public", bucketConfig(customerCmk, {
      publicAccessBlock: { blockPublicAcls: false, ignorePublicAcls: true, blockPublicPolicy: true, restrictPublicBuckets: true },
    }));
    s3.addBucket("ent-bucket-tls", bucketConfig(customerCmk, { tlsOnly: false }));
    s3.addBucket("ent-bucket-plain", bucketConfig(customerCmk, { encryption: { algorithm: "AES256" } }));
    const custody = makeKeyCustodyEnterpriseOperations(web, readIdentity, { now, kms, s3 });
    const custodySecondInstance = makeKeyCustodyEnterpriseOperations(web, readIdentity, { now, kms, s3 });

    // Inbound/ungated tenant rejected.
    const unentitled = await asUser(otherOwner, () => custody.createOnboarding({
      cmkArn: otherCmk, roleArn: otherRole, bucket: "ent-bucket-other", region: "us-east-1",
    }));
    assert.equal(unentitled.status, 403);
    assert.equal((await json(unentitled)).error, "ENTITLEMENT_REQUIRED");
    assert.equal((await asUser(otherOwner, () => tenancy.createMatter({ title: "Other tenant" }))).status, 201);

    const baseInput = { cmkArn: customerCmk, roleArn: customerRole, bucket: "ent-bucket-main", region: "us-east-1" };
    const expectReject = async (input: Record<string, unknown>, code: string) => {
      const res = await asUser(firmOwner, () => custody.createOnboarding(input));
      assert.equal(res.status, 422, JSON.stringify(input));
      assert.equal((await json(res)).error, code, JSON.stringify(input));
    };
    await expectReject({ ...baseInput, cmkArn: awsManaged }, "aws_managed_key_rejected");
    await expectReject({ ...baseInput, bucket: "ent-bucket-bucket-keys" }, "s3_bucket_keys_must_be_disabled");
    await expectReject({ ...baseInput, bucket: "ent-bucket-public" }, "block_public_access_required");
    await expectReject({ ...baseInput, bucket: "ent-bucket-tls" }, "tls_only_required");
    await expectReject({ ...baseInput, bucket: "ent-bucket-plain" }, "s3_sse_kms_customer_key_required");
    await expectReject({ ...baseInput, region: "eu-west-1" }, "us_single_region_required");
    await expectReject({ ...baseInput, cmkArn: "arn:aws:kms:us-west-2:222233334444:key/11111111-1111-1111-1111-111111111111" }, "us_single_region_required");
    await expectReject({ ...baseInput, roleArn: platformRole }, "cross_account_role_required");

    // Round-trip verification failure rejects activation.
    const badRoundtripOnboard = await json(await asUser(firmOwner, () => custody.createOnboarding(baseInput)));
    kms.corruptDecryptKeys.add(customerCmk);
    const badRoundtrip = await asUser(firmOwner, () => custody.activateOnboarding(badRoundtripOnboard.onboardingId, {
      externalId: badRoundtripOnboard.externalId,
    }));
    assert.equal(badRoundtrip.status, 422);
    assert.equal((await json(badRoundtrip)).error, "ROUNDTRIP_VERIFICATION_FAILED");
    kms.corruptDecryptKeys.delete(customerCmk);

    const onboarding = await json(await asUser(firmOwner, () => custody.createOnboarding(baseInput)));
    const wrongExternal = await asUser(firmOwner, () => custody.activateOnboarding(onboarding.onboardingId, {
      externalId: "0".repeat(48),
    }));
    assert.equal(wrongExternal.status, 422);
    assert.equal((await json(wrongExternal)).error, "external_id_mismatch");
    const activated = await asUser(firmOwner, () => custody.activateOnboarding(onboarding.onboardingId, {
      externalId: onboarding.externalId,
    }));
    assert.equal(activated.status, 201);
    const activeConfig = await json(activated);
    assert.equal(activeConfig.status, "active");
    assert.equal(activeConfig.keyState, "active");
    assert.equal(activeConfig.cmkArn, customerCmk);

    // share_ext encryption strictly under customer CMK; plaintext never stored.
    const encrypted = await asUser(firmOwner, () => custody.encryptShareExt("share-record-1", "SYNTHETIC SHARE EXT PLAINTEXT"));
    assert.equal(encrypted.status, 201);
    const stored = await json(await asUser(firmOwner, () => custody.getShareExtRecord("share-record-1")));
    assert.equal(stored.cmkArn, customerCmk);
    assert.ok(!stored.ciphertext.includes("PLAINTEXT"));
    assert.ok(!JSON.stringify(stored).includes("SYNTHETIC SHARE EXT"));
    const decrypted = await json(await asUser(firmOwner, () => custody.decryptShareExt("share-record-1")));
    assert.equal(decrypted.plaintext, "SYNTHETIC SHARE EXT PLAINTEXT");
    assert.ok(kms.calls.filter((call) => call.op === "encrypt" || call.op === "decrypt").every((call) => call.keyId === customerCmk));

    // S3 SSE-KMS strictly under customer CMK with Bucket Keys disabled.
    const put = await asUser(firmOwner, () => custody.putPrivateObject("private/object-1", "SYNTHETIC S3 OBJECT"));
    assert.equal(put.status, 201);
    const putBody = await json(put);
    assert.equal(putBody.sse.kmsKeyId, customerCmk);
    assert.equal(putBody.sse.bucketKeyEnabled, false);
    const s3PutCall = s3.calls.find((call) => call.op === "putObject");
    assert.ok(s3PutCall);
    assert.equal(s3PutCall.sse.algorithm, "aws:kms");
    assert.equal(s3PutCall.sse.kmsKeyId, customerCmk);
    assert.equal(s3PutCall.sse.bucketKeyEnabled, false);
    const got = await json(await asUser(firmOwner, () => custody.getPrivateObject("private/object-1")));
    assert.equal(Buffer.from(got.bodyBase64, "base64").toString("utf8"), "SYNTHETIC S3 OBJECT");
    s3.forceBucketKeyEnabled = true;
    const policyViolation = await asUser(firmOwner, () => custody.putPrivateObject("private/object-2", "synthetic"));
    assert.equal(policyViolation.status, 409);
    assert.equal((await json(policyViolation)).error, "SSE_KMS_POLICY_VIOLATION");
    s3.forceBucketKeyEnabled = false;

    // Dual-key rotation, zero-downtime reads and explicit migration.
    const rotationStart = await asUser(firmOwner, () => custody.beginKeyRotation(rotationCmk));
    assert.equal(rotationStart.status, 200);
    const rotating = await json(rotationStart);
    assert.equal(rotating.keyState, "rotating");
    assert.equal(rotating.cmkArn, rotationCmk);
    assert.equal(rotating.previousCmkArn, customerCmk);
    const prematureComplete = await asUser(firmOwner, () => custody.completeKeyRotation());
    assert.equal(prematureComplete.status, 409);
    assert.equal((await json(prematureComplete)).error, "rotation_incomplete");
    const duringRotation = await json(await asUser(firmOwner, () => custody.decryptShareExt("share-record-1")));
    assert.equal(duringRotation.plaintext, "SYNTHETIC SHARE EXT PLAINTEXT");
    const newRecord = await json(await asUser(firmOwner, () => custody.encryptShareExt("share-record-2", "ROTATED KEY PLAINTEXT")));
    assert.equal(newRecord.cmkArn, rotationCmk);
    const oldObjectDuringRotation = await asUser(firmOwner, () => custody.getPrivateObject("private/object-1"));
    assert.equal(oldObjectDuringRotation.status, 200); // old CMK still readable during dual-key rotation
    const rotatedS3Put = await asUser(firmOwner, () => custody.putPrivateObject("private/object-rotated", "ROTATED S3 OBJECT"));
    assert.equal(rotatedS3Put.status, 201);
    assert.equal((await json(rotatedS3Put)).sse.kmsKeyId, rotationCmk);
    const migrated = await json(await asUser(firmOwner, () => custody.migrateShareExtRecord("share-record-1")));
    assert.equal(migrated.migrated, true);
    assert.equal(migrated.cmkArn, rotationCmk);
    assert.equal((await json(await asUser(firmOwner, () => custody.getShareExtRecord("share-record-1")))).cmkArn, rotationCmk);
    const completed = await asUser(firmOwner, () => custody.completeKeyRotation());
    assert.equal(completed.status, 200);
    const completedBody = await json(completed);
    assert.equal(completedBody.keyState, "active");
    assert.equal(completedBody.previousCmkArn, null);
    assert.equal((await json(await asUser(firmOwner, () => custody.decryptShareExt("share-record-2")))).plaintext, "ROTATED KEY PLAINTEXT");
    const rotationPuts = s3.calls.filter((call) => call.op === "putObject" && call.sse.kmsKeyId === rotationCmk);
    assert.ok(rotationPuts.length >= 1);

    // DEK cache is shared and evicted across instances on first AccessDenied.
    const deviceA = custody;
    const deviceB = custodySecondInstance;
    assert.equal((await asUser(firmOwner, () => deviceA.encryptShareExt("share-record-3", "CACHE EVICTION RECORD"))).status, 201);
    assert.ok(deviceA.cacheStats().cachedEntries >= 1);
    assert.equal((await json(await asUser(firmOwner, () => deviceB.decryptShareExt("share-record-3")))).plaintext, "CACHE EVICTION RECORD");
    assert.ok(deviceB.cacheStats().cachedEntries >= 1);
    const cachedRecord = await json(await asUser(firmOwner, () => deviceA.getShareExtRecord("share-record-3")));
    assert.equal(cachedRecord.cmkArn, rotationCmk);
    clock = new Date(clock.getTime() + 6 * 60_000); // expire <=5-min DEK cache to exercise KMS unwrap
    kms.failCode = "AccessDenied";
    const revokedAttempt = await asUser(firmOwner, () => deviceB.decryptShareExt("share-record-3"));
    assert.equal(revokedAttempt.status, 409);
    assert.equal((await json(revokedAttempt)).error, "CUSTOMER_KEY_REVOKED");
    assert.equal(deviceA.cacheStats().cachedEntries, 0);
    assert.equal(deviceB.cacheStats().cachedEntries, 0);
    const configAfterRevoke = await json(await asUser(firmOwner, () => deviceA.getConfig()));
    assert.equal(configAfterRevoke.status, "revoked");
    assert.equal(configAfterRevoke.keyState, "revoked");
    assert.equal(configAfterRevoke.revokedReasonCode, "AccessDenied");
    const callsAtRevocation = kms.calls.length;
    for (const operation of [
      () => deviceA.decryptShareExt("share-record-3"),
      () => deviceA.encryptShareExt("share-record-4", "must fail"),
      () => deviceA.putPrivateObject("private/object-3", "must fail"),
      () => deviceA.getPrivateObject("private/object-1"),
    ]) {
      const result = await asUser(firmOwner, operation);
      assert.equal(result.status, 409);
      assert.equal((await json(result)).error, "CUSTOMER_KEY_REVOKED");
    }
    assert.equal(kms.calls.length, callsAtRevocation); // zero fallback KMS platform calls
    assert.ok(kms.calls.every((call) => !call.keyId.includes("111122223333")));
    assert.ok(isRevocationCode("AccessDenied"));
    assert.ok(isRevocationCode("Disabled"));
    assert.ok(isRevocationCode("KMSInvalidState"));

    // Disabled and KMSInvalidState responses also revoke and fail closed (separate tenants).
    kms.failCode = null;
    kms.keys.get(otherCmk)!.keyState = "Enabled";
    const otherMatter = await json(await asUser(otherOwner, () => tenancy.createMatter({ title: "Other gated tenant" })));
    assert.ok(otherMatter.tenantId);
    assert.equal((await asUser(otherOwner, () => enterprise.setEnterpriseEntitlements({
      flags: Object.fromEntries(enterpriseFlags.map((flag) => [flag, true])),
    }))).status, 200);
    const otherOnboarding = await json(await asUser(otherOwner, () => custody.createOnboarding({
      cmkArn: otherCmk, roleArn: otherRole, bucket: "ent-bucket-other", region: "us-east-1",
    })));
    assert.equal((await asUser(otherOwner, () => custody.activateOnboarding(otherOnboarding.onboardingId, {
      externalId: otherOnboarding.externalId,
    }))).status, 201);
    kms.keys.get(otherCmk)!.keyState = "Disabled";
    const disabledAttempt = await asUser(otherOwner, () => custody.putPrivateObject("private/other-1", "synthetic"));
    assert.equal(disabledAttempt.status, 409);
    assert.equal((await json(disabledAttempt)).error, "CUSTOMER_KEY_REVOKED");
    const otherConfig = await json(await asUser(otherOwner, () => custody.getConfig()));
    assert.equal(otherConfig.revokedReasonCode, "Disabled");

    kms.keys.get(otherCmk)!.keyState = "Enabled";
    const thirdMatter = await json(await asUser(thirdOwner, () => tenancy.createMatter({ title: "Third gated tenant" })));
    assert.ok(thirdMatter.tenantId);
    assert.equal((await asUser(thirdOwner, () => enterprise.setEnterpriseEntitlements({
      flags: Object.fromEntries(enterpriseFlags.map((flag) => [flag, true])),
    }))).status, 200);
    const thirdOnboarding = await json(await asUser(thirdOwner, () => custody.createOnboarding({
      cmkArn: otherCmk, roleArn: otherRole, bucket: "ent-bucket-other", region: "us-east-1",
    })));
    assert.equal((await asUser(thirdOwner, () => custody.activateOnboarding(thirdOnboarding.onboardingId, {
      externalId: thirdOnboarding.externalId,
    }))).status, 201);
    kms.failCode = "KMSInvalidState";
    const invalidStateAttempt = await asUser(thirdOwner, () => custody.getPrivateObject("private/none"));
    assert.equal(invalidStateAttempt.status, 409);
    assert.equal((await json(invalidStateAttempt)).error, "CUSTOMER_KEY_REVOKED");
    const thirdConfig = await json(await asUser(thirdOwner, () => custody.getConfig()));
    assert.equal(thirdConfig.revokedReasonCode, "KMSInvalidState");
    kms.failCode = null;
  });

  await t.test("outbound PrivateLink fail-closed routing, single US region, inbound v1 hard-stop", async () => {
    clock = new Date("2029-01-01T12:00:00.000Z");
    // Ensure a fresh valid CER for the PrivateLink gate tests.
    const cer = await issueCer();
    const expiry = new Date(cer.expiresAt);
    assert.equal((await asUser(firmOwner, () => enterprise.setEnterpriseEntitlements({
      flags: Object.fromEntries(enterpriseFlags.map((flag) => [flag, true])),
    }))).status, 200);

    const fetchCalls: Array<{ url: string; headers: Record<string, string>; body: string | null }> = [];
    const mockFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
      const headers: Record<string, string> = {};
      if (init?.headers && typeof init.headers === "object" && !Array.isArray(init.headers)) {
        for (const [key, value] of Object.entries(init.headers as Record<string, string>)) headers[key.toLowerCase()] = value;
      }
      fetchCalls.push({
        url: String(input),
        headers,
        body: typeof init?.body === "string" ? init.body : null,
      });
      return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    const pl = makePrivateLinkOperations(web, readIdentity, { now, fetch: mockFetch });

    const inbound = await asUser(firmOwner, () => pl.requestInboundPrivateLink({ direction: "inbound", customerVpcId: "vpc-123" }));
    assert.equal(inbound.status, 422);
    assert.equal((await json(inbound)).error, "INBOUND_PRIVATELINK_UNSUPPORTED_V1");
    assert.equal(fetchCalls.length, 0);
    const inboundRows = await withRuntime(web, { tenantId: firmTenantId, userId: firmOwner.id!, now: clock }, async (client) => {
      return (await client.query("SELECT rejection_code FROM patent.private_link_inbound_requests WHERE tenant_id = $1", [firmTenantId])).rows;
    });
    assert.ok(inboundRows.some((row: any) => row.rejection_code === "INBOUND_PRIVATELINK_UNSUPPORTED_V1"));

    const validEndpoints = {
      neon: "vpce-0neon.us-east-1.vpce.amazonaws.com",
      kms: "vpce-0kms.us-east-1.vpce.amazonaws.com",
      s3: "vpce-0s3.us-east-1.vpce.amazonaws.com",
      siem: "vpce-0siem.us-east-1.vpce.amazonaws.com",
    };
    const configure = (overrides: Record<string, unknown> = {}) => asUser(firmOwner, () => pl.configurePrivateLink({
      provider: "vercel_secure_compute",
      region: "us-east-1",
      endpoints: validEndpoints,
      required: true,
      ...overrides,
    }));
    assert.equal((await configure({ region: "eu-west-1" })).status, 422);
    assert.equal((await configure({
      endpoints: { ...validEndpoints, kms: "vpce-0kms.us-west-2.vpce.amazonaws.com" },
    })).status, 422);
    assert.equal((await configure({ provider: "render_private_links" })).status, 422);
    assert.equal((await configure({ endpoints: { kms: validEndpoints.kms, s3: validEndpoints.s3, siem: validEndpoints.siem } })).status, 422);
    const inboundConfigure = await configure({ inbound: true });
    assert.equal(inboundConfigure.status, 422);
    assert.equal((await json(inboundConfigure)).error, "INBOUND_PRIVATELINK_UNSUPPORTED_V1");
    assert.equal(fetchCalls.length, 0);

    const configured = await configure();
    assert.equal(configured.status, 201);
    const configuredBody = await json(configured);
    assert.equal(configuredBody.region, "us-east-1");
    assert.equal(configuredBody.required, true);

    const route = await asUser(firmOwner, () => pl.resolveOutboundRoute("kms"));
    assert.equal(route.status, 200);
    const routeBody = await json(route);
    assert.equal(routeBody.mode, "privatelink");
    assert.equal(routeBody.endpoint, validEndpoints.kms);
    assert.equal(routeBody.region, "us-east-1");

    const dispatched = await asUser(firmOwner, () => pl.dispatchOutbound("kms", {
      method: "POST", path: "/encrypt", headers: { "x-synthetic": "1" }, body: { code: "SYNTHETIC" },
    }));
    assert.equal(dispatched.status, 200);
    assert.equal(fetchCalls.length, 1);
    assert.equal(fetchCalls[0].url, `https://${validEndpoints.kms}/encrypt`);
    assert.equal(fetchCalls[0].headers["x-patent-network"], "privatelink");
    assert.equal(fetchCalls[0].headers["x-synthetic"], "1");
    assert.ok(!fetchCalls[0].url.includes("public"));

    // Render Private Links profile routes to AWS endpoints only, fail-closed for Neon.
    const renderConfig = await configure({
      provider: "render_private_links",
      endpoints: { kms: validEndpoints.kms, s3: validEndpoints.s3, siem: validEndpoints.siem },
    });
    assert.equal(renderConfig.status, 201);
    const renderKms = await asUser(firmOwner, () => pl.resolveOutboundRoute("kms"));
    assert.equal(renderKms.status, 200);
    assert.equal((await json(renderKms)).mode, "privatelink");
    const renderNeon = await asUser(firmOwner, () => pl.resolveOutboundRoute("neon"));
    assert.equal(renderNeon.status, 503);
    assert.equal((await json(renderNeon)).error, "PRIVATE_LINK_ENDPOINT_UNAVAILABLE");
    // Restore Vercel Secure Compute profile.
    assert.equal((await configure()).status, 201);

    // Optional mode may use public fallback; required mode never falls back.
    const optional = await configure({ required: false });
    assert.equal(optional.status, 201);
    const publicRoute = await json(await asUser(firmOwner, () => pl.resolveOutboundRoute("siem")));
    assert.equal(publicRoute.mode, "public");
    assert.equal(publicRoute.endpoint, publicEndpoints.siem);
    const publicDispatch = await asUser(firmOwner, () => pl.dispatchOutbound("siem", { method: "POST", path: "/logs" }));
    assert.equal(publicDispatch.status, 200);
    assert.equal(fetchCalls[fetchCalls.length - 1].url, `${publicEndpoints.siem}/logs`);
    assert.equal(fetchCalls[fetchCalls.length - 1].headers["x-patent-network"], "public");
    assert.equal((await configure({ required: true })).status, 201);

    // Disabling the entitlement fails closed with zero fetch/public fallback.
    const beforeBlocked = fetchCalls.length;
    assert.equal((await asUser(firmOwner, () => enterprise.setEnterpriseEntitlements({
      flags: { private_link: false },
    }))).status, 200);
    const deniedRoute = await asUser(firmOwner, () => pl.resolveOutboundRoute("kms"));
    assert.equal(deniedRoute.status, 403);
    assert.equal((await json(deniedRoute)).error, "ENTITLEMENT_REQUIRED");
    const deniedDispatch = await asUser(firmOwner, () => pl.dispatchOutbound("kms", { method: "POST", path: "/encrypt" }));
    assert.equal(deniedDispatch.status, 403);
    assert.equal(fetchCalls.length, beforeBlocked);
    assert.equal((await asUser(firmOwner, () => enterprise.setEnterpriseEntitlements({
      flags: { private_link: true },
    }))).status, 200);

    // CER expiry also fails closed immediately, with zero public fallback.
    clock = new Date(expiry.getTime() + 1_000);
    const expiredRoute = await asUser(firmOwner, () => pl.resolveOutboundRoute("s3"));
    assert.equal(expiredRoute.status, 403);
    assert.equal((await json(expiredRoute)).error, "CER_EXPIRED");
    const expiredDispatch = await asUser(firmOwner, () => pl.dispatchOutbound("s3", { method: "GET", path: "/bucket" }));
    assert.equal(expiredDispatch.status, 403);
    assert.equal((await json(expiredDispatch)).error, "CER_EXPIRED");
    assert.equal(fetchCalls.length, beforeBlocked);
  });

  await t.test("blocks patent_web (even with spoofed app.platform_operator GUC) from CER and subprocessor review writes and cross-tenant reads", async () => {
    const spoofAttempt = await asUser(firmOwner, () => webOnlyEnterprise.proposeComplianceEvidenceRecord({
      scopeTenantId: firmTenantId,
      items: fullEvidenceItems(new Date(clock.getTime() + 60 * 86_400_000).toISOString()),
      issuedAt: clock.toISOString(),
    }));
    assert.equal(spoofAttempt.status, 403);

    const subprocAttempt = await asUser(firmOwner, () => webOnlyEnterprise.recordSubprocessorReview({
      subprocessorCode: "SUB_BLOCKED_VENDOR",
      tier: 1,
      reviewKind: "pre_onboarding",
      evidenceSha256: "d".repeat(64),
      expiresAt: new Date(clock.getTime() + 90 * 86_400_000).toISOString(),
    }));
    assert.equal(subprocAttempt.status, 403);

    // Direct SQL probe with spoofed app.platform_operator='true' as patent_web.
    const otherTenantId = (await adminDb.query(
      "SELECT tenant_id FROM patent.tenants WHERE tenant_id <> $1 LIMIT 1",
      [firmTenantId],
    )).rows[0].tenant_id as string;
    const otherCerId = randomUUID();
    const otherDraftId = randomUUID();
    const expiresAt = new Date(clock.getTime() + 30 * 86_400_000).toISOString();
    await adminDb.query(
      `INSERT INTO patent.compliance_evidence_drafts
        (draft_id, scope_tenant_id, proposed_by_user_id, proposed_by_role, body, issued_at, expires_at, status, created_at, updated_at)
       VALUES ($1, $2, 'user_operator', 'compliance_lead', '{"owner":"other"}'::jsonb, $3, $4, 'pending_cto', $3, $3)`,
      [otherDraftId, otherTenantId, clock.toISOString(), expiresAt],
    );
    await adminDb.query(
      `INSERT INTO patent.compliance_evidence_records
        (cer_id, schema_version, scope_tenant_id, version_seq, body,
         compliance_lead_user_id, compliance_lead_signature_hash, compliance_lead_signed_at,
         cto_user_id, cto_signature_hash, cto_signed_at, issued_at, expires_at, created_at)
       VALUES ($1, 'compliance_evidence_record.v1', $2, 1, '{}'::jsonb,
         'user_a', $3, $4, 'user_b', $5, $4, $4, $6, $4)`,
      [otherCerId, otherTenantId, "a".repeat(64), clock.toISOString(), "b".repeat(64), expiresAt],
    );

    await withRuntime(web, { tenantId: firmTenantId, userId: firmOwner.id!, now: clock }, async (client) => {
      await client.query("SELECT set_config('app.platform_operator', 'true', true)");
      const opCheck = await client.query("SELECT patent.is_platform_operator() AS op");
      assert.equal(opCheck.rows[0].op, false);
      assert.equal((await client.query("SELECT cer_id FROM patent.compliance_evidence_records WHERE cer_id = $1", [otherCerId])).rows.length, 0);
      assert.equal((await client.query("SELECT draft_id FROM patent.compliance_evidence_drafts WHERE draft_id = $1", [otherDraftId])).rows.length, 0);
    });
    await withRuntime(web, { tenantId: firmTenantId, userId: firmOwner.id!, now: clock }, async (client) => {
      await client.query("SELECT set_config('app.platform_operator', 'true', true)");
      await assert.rejects(
        () => client.query("UPDATE patent.compliance_evidence_drafts SET body = '{\"pwn\":true}'::jsonb WHERE draft_id = $1", [otherDraftId]),
        /permission denied|row-level security/,
      );
    });
    await withRuntime(web, { tenantId: firmTenantId, userId: firmOwner.id!, now: clock }, async (client) => {
      await client.query("SELECT set_config('app.platform_operator', 'true', true)");
      await assert.rejects(
        () => client.query(
          `INSERT INTO patent.compliance_evidence_records
            (cer_id, schema_version, scope_tenant_id, version_seq, body,
             compliance_lead_user_id, compliance_lead_signature_hash, compliance_lead_signed_at,
             cto_user_id, cto_signature_hash, cto_signed_at, issued_at, expires_at, created_at)
           VALUES ($1, 'compliance_evidence_record.v1', $2, 1, '{}'::jsonb,
             'user_a', $3, $4, 'user_b', $5, $4, $4, $6, $4)`,
          [randomUUID(), otherTenantId, "a".repeat(64), clock.toISOString(), "b".repeat(64), expiresAt],
        ),
        /permission denied|row-level security/,
      );
    });
  });
});
