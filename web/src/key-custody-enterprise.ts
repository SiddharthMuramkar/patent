import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
  timingSafeEqual,
} from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import { checkEnterpriseGate } from "./enterprise-governance";
import {
  isNonEmptyText,
  isUuid,
  provisionContext,
  requireVerifiedIdentity,
  withTenantContext,
} from "./tenancy";

export type KmsKeyInfo = {
  keyId?: string;
  arn: string;
  keyManager: "CUSTOMER" | "AWS" | string;
  keyState: "Enabled" | "Disabled" | "PendingDeletion" | string;
  region?: string;
};

export interface AwsKmsPort {
  describeKey(input: { keyId: string }): Promise<KmsKeyInfo>;
  encrypt(input: {
    keyId: string;
    plaintext: Uint8Array;
    encryptionContext?: Record<string, string>;
  }): Promise<Uint8Array>;
  decrypt(input: {
    keyId: string;
    ciphertext: Uint8Array;
    encryptionContext?: Record<string, string>;
  }): Promise<Uint8Array>;
}

export type S3BucketConfig = {
  region?: string;
  publicAccessBlock: {
    blockPublicAcls: boolean;
    ignorePublicAcls: boolean;
    blockPublicPolicy: boolean;
    restrictPublicBuckets: boolean;
  };
  encryption: { algorithm: "AES256" | "aws:kms" | "none" | string; kmsKeyId?: string | null };
  bucketKeyEnabled: boolean;
  tlsOnly: boolean;
};

export type S3PutResult = {
  etag: string;
  sseKmsKeyId: string;
  bucketKeyEnabled: boolean;
};

export interface AwsS3Port {
  getBucketConfig(input: { bucket: string }): Promise<S3BucketConfig>;
  putObject(input: {
    bucket: string;
    key: string;
    body: Uint8Array;
    sse: { algorithm: "aws:kms"; kmsKeyId: string; bucketKeyEnabled: false };
  }): Promise<S3PutResult>;
  getObject(input: {
    bucket: string;
    key: string;
    expectedKmsKeyId?: string;
    allowedKmsKeyIds?: string[];
  }): Promise<Uint8Array>;
}

export class KeyCustodyError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(code);
  }
}

const revocationCodes = [
  "AccessDenied", "AccessDeniedException", "Disabled", "DisabledException",
  "KMSInvalidState", "KMSInvalidStateException",
] as const;

export function extractKmsErrorCode(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const record = error as Record<string, unknown>;
  for (const key of ["code", "name", "__type", "Code"]) {
    const value = record[key];
    if (typeof value === "string" && value.length > 0) {
      const parts = value.split(/[#.]/);
      return parts[parts.length - 1] || value;
    }
  }
  if (typeof record.message === "string") {
    for (const candidate of revocationCodes) {
      if (record.message.includes(candidate)) return candidate;
    }
  }
  return null;
}

export function isRevocationCode(code: string | null): boolean {
  if (!code) return false;
  return revocationCodes.some((candidate) => candidate.toLowerCase() === code.toLowerCase());
}

type DekCacheEntry = {
  dek: Buffer;
  keyId: string;
  wrappedDek: Buffer;
  contextHash: string;
  expiresAt: number;
};

type DekCache = Map<string, DekCacheEntry>;
const cacheRegistry = new Set<DekCache>();

export const DEK_CACHE_TTL_MS = 5 * 60_000;

export function evictAllDekCaches(tenantId: string): void {
  for (const cache of cacheRegistry) {
    for (const [key, entry] of [...cache.entries()]) {
      if (key.startsWith(`${tenantId}|`)) {
        entry.dek.fill(0);
        cache.delete(key);
      }
    }
  }
}

const cmkArnPattern = /^arn:aws:kms:(us-[a-z]+-[0-9]):(\d{12}):key\/([A-Za-z0-9-]+)$/;
const roleArnPattern = /^arn:aws:iam::(\d{12}):role\/([A-Za-z0-9+=,.@_/-]+)$/;
const bucketPattern = /^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$/;
const allowedRegions = ["us-east-1", "us-west-2"];

function sha256(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function dekContext(tenantId: string): Record<string, string> {
  return { tenantId, purpose: "byo_kms_share_ext_dek" };
}

function contextHash(tenantId: string, cmkArn: string): string {
  return sha256(`${tenantId}|${cmkArn}|share_ext_dek`);
}

function asBytes(value: string | Uint8Array): Buffer {
  return typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
}

function normalizeErrorCode(error: unknown): string | null {
  const code = extractKmsErrorCode(error);
  return code;
}

export type KeyCustodyOptions = {
  now?: () => Date;
  kms: AwsKmsPort;
  s3: AwsS3Port;
  platformAccountId?: string;
};

const noStore = { "cache-control": "private, no-store" };
function reply(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: noStore });
}
function failure(status: number, error: string, extra?: Record<string, unknown>): Response {
  return reply({ error, ...(extra ?? {}) }, status);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

type ConfigRow = {
  config_id: string;
  tenant_id: string;
  status: "active" | "revoked";
  key_state: "active" | "rotating" | "revoked";
  cmk_arn: string;
  previous_cmk_arn: string | null;
  role_arn: string;
  external_id_hash: string;
  bucket: string;
  region: string;
  activated_at: string | Date;
  revoked_at: string | Date | null;
  revoked_reason_code: string | null;
  rotation_started_at: string | Date | null;
  rotation_completed_at: string | Date | null;
  updated_at: string | Date;
};

function mapConfig(row: ConfigRow) {
  return {
    configId: row.config_id,
    tenantId: row.tenant_id,
    status: row.status,
    keyState: row.key_state,
    cmkArn: row.cmk_arn,
    previousCmkArn: row.previous_cmk_arn,
    roleArn: row.role_arn,
    bucket: row.bucket,
    region: row.region,
    activatedAt: new Date(row.activated_at).toISOString(),
    revokedAt: row.revoked_at ? new Date(row.revoked_at).toISOString() : null,
    revokedReasonCode: row.revoked_reason_code,
    rotationStartedAt: row.rotation_started_at ? new Date(row.rotation_started_at).toISOString() : null,
    rotationCompletedAt: row.rotation_completed_at ? new Date(row.rotation_completed_at).toISOString() : null,
  };
}

export function makeKeyCustodyEnterpriseOperations(
  pool: Pool,
  readIdentity: ReadIdentity,
  options: KeyCustodyOptions,
) {
  const now = options.now ?? (() => new Date());
  const platformAccountId = options.platformAccountId ?? "111122223333";
  const cache: DekCache = new Map();
  cacheRegistry.add(cache);

  async function actor(): Promise<{ tenantId: string; tenantKind: string; userId: string; orgRole: string } | null> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      return null;
    }
    if (!requireVerifiedIdentity(identity)) return null;
    const context = await provisionContext(pool, identity, now());
    return {
      tenantId: context.tenantId,
      tenantKind: context.tenantKind,
      userId: context.userId,
      orgRole: context.orgRole,
    };
  }

  async function requireActor() {
    const context = await actor();
    if (!context) throw new KeyCustodyError(401, "authentication_required");
    if (!["tenant_owner", "tenant_admin"].includes(context.orgRole)) {
      throw new KeyCustodyError(403, "tenant_admin_required");
    }
    return context;
  }

  async function audit(
    tenantId: string,
    eventType: string,
    actorUserId: string | null,
    details: Record<string, unknown>,
    at: Date,
  ): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)",
        [tenantId, actorUserId ?? "system"],
      );
      await client.query(
        `INSERT INTO patent.byo_kms_audit (audit_id, tenant_id, event_type, actor_user_id, details, created_at)
         VALUES ($1, $2, $3, $4, $5, $6)`,
        [randomUUID(), tenantId, eventType, actorUserId, JSON.stringify(details), at.toISOString()],
      );
      await client.query("COMMIT");
    } catch {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
    } finally {
      client.release();
    }
  }

  async function revokeKey(tenantId: string, reasonCode: string, at: Date, actorUserId: string | null): Promise<void> {
    const client = await pool.connect();
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query(
        "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true)",
        [tenantId, actorUserId ?? "system"],
      );
      await client.query(
        `UPDATE patent.byo_kms_config
            SET status = 'revoked', key_state = 'revoked', revoked_at = $1,
                revoked_reason_code = $2, updated_at = $1
          WHERE tenant_id = $3 AND status = 'active'`,
        [at.toISOString(), reasonCode, tenantId],
      );
      await client.query("COMMIT");
    } catch {
      try {
        await client.query("ROLLBACK");
      } catch {
        // ignore
      }
      throw new KeyCustodyError(503, "KEY_REVOCATION_PERSIST_FAILED");
    } finally {
      client.release();
      evictAllDekCaches(tenantId);
    }
    await audit(tenantId, "key_revoked", actorUserId, { reasonCode }, at);
  }

  async function kmsCall<T>(
    tenantId: string,
    actorUserId: string | null,
    at: Date,
    operation: () => Promise<T>,
  ): Promise<T> {
    try {
      return await operation();
    } catch (error) {
      const code = normalizeErrorCode(error);
      if (isRevocationCode(code)) {
        await revokeKey(tenantId, code as string, at, actorUserId);
        throw new KeyCustodyError(409, "CUSTOMER_KEY_REVOKED");
      }
      throw error;
    }
  }

  async function loadConfig(client: PoolClient, tenantId: string): Promise<ConfigRow | null> {
    const res = await client.query<ConfigRow>(
      `SELECT * FROM patent.byo_kms_config
        WHERE tenant_id = $1
        ORDER BY (status = 'active') DESC, activated_at DESC
        LIMIT 1`,
      [tenantId],
    );
    return res.rows[0] ?? null;
  }

  function requireUsableConfig(config: ConfigRow | null): ConfigRow {
    if (!config) throw new KeyCustodyError(409, "byo_kms_not_configured");
    if (config.status === "revoked" || config.key_state === "revoked") {
      throw new KeyCustodyError(409, "CUSTOMER_KEY_REVOKED");
    }
    return config;
  }

  function cachedEntry(tenantId: string, keyId: string): DekCacheEntry | null {
    const entry = cache.get(`${tenantId}|${keyId}`);
    if (!entry) return null;
    if (entry.expiresAt <= now().getTime()) {
      entry.dek.fill(0);
      cache.delete(`${tenantId}|${keyId}`);
      return null;
    }
    return entry;
  }

  async function getDekForEncrypt(
    tenantId: string,
    actorUserId: string | null,
    at: Date,
    config: ConfigRow,
  ): Promise<DekCacheEntry> {
    const cached = cachedEntry(tenantId, config.cmk_arn);
    if (cached) return cached;
    const dek = randomBytes(32);
    const wrappedDek = await kmsCall(tenantId, actorUserId, at, async () => {
      const wrapped = await options.kms.encrypt({
        keyId: config.cmk_arn,
        plaintext: new Uint8Array(dek),
        encryptionContext: dekContext(tenantId),
      });
      return Buffer.from(wrapped);
    });
    const entry: DekCacheEntry = {
      dek, keyId: config.cmk_arn, wrappedDek,
      contextHash: contextHash(tenantId, config.cmk_arn),
      expiresAt: now().getTime() + DEK_CACHE_TTL_MS,
    };
    cache.set(`${tenantId}|${config.cmk_arn}`, entry);
    return entry;
  }

  async function unwrapDek(
    tenantId: string,
    actorUserId: string | null,
    at: Date,
    cmkArn: string,
    wrappedDek: Buffer,
    expectedContextHash: string,
  ): Promise<DekCacheEntry> {
    const cached = cachedEntry(tenantId, cmkArn);
    if (cached && cached.contextHash === expectedContextHash) return cached;
    const dek = await kmsCall(tenantId, actorUserId, at, async () => {
      const unwrapped = await options.kms.decrypt({
        keyId: cmkArn,
        ciphertext: new Uint8Array(wrappedDek),
        encryptionContext: dekContext(tenantId),
      });
      return Buffer.from(unwrapped);
    });
    if (dek.length !== 32) throw new KeyCustodyError(422, "DEK_INVALID");
    const entry: DekCacheEntry = {
      dek, keyId: cmkArn, wrappedDek, contextHash: expectedContextHash,
      expiresAt: now().getTime() + DEK_CACHE_TTL_MS,
    };
    cache.set(`${tenantId}|${cmkArn}`, entry);
    return entry;
  }

  async function verifyKeyAndBucket(
    tenantId: string,
    actorUserId: string | null,
    at: Date,
    input: { cmkArn: string; roleArn: string; bucket: string; region: string },
  ): Promise<void> {
    const cmkMatch = cmkArnPattern.exec(input.cmkArn);
    const roleMatch = roleArnPattern.exec(input.roleArn);
    if (!cmkMatch) throw new KeyCustodyError(422, "cmk_arn_invalid");
    if (!roleMatch) throw new KeyCustodyError(422, "role_arn_invalid");
    const [, cmkRegion, cmkAccount] = cmkMatch;
    const [, roleAccount] = roleMatch;
    if (!allowedRegions.includes(cmkRegion) || input.region !== cmkRegion) {
      throw new KeyCustodyError(422, "us_single_region_required");
    }
    if (cmkAccount === platformAccountId || roleAccount === platformAccountId) {
      throw new KeyCustodyError(422, "cross_account_role_required");
    }
    if (!bucketPattern.test(input.bucket)) throw new KeyCustodyError(422, "bucket_invalid");
    const keyInfo = await kmsCall(tenantId, actorUserId, at, () => options.kms.describeKey({ keyId: input.cmkArn }));
    if (keyInfo.keyManager !== "CUSTOMER") throw new KeyCustodyError(422, "aws_managed_key_rejected");
    if (keyInfo.keyState === "Disabled" || keyInfo.keyState === "PendingDeletion") {
      throw new KeyCustodyError(422, "key_not_enabled");
    }
    if (keyInfo.keyState !== "Enabled") throw new KeyCustodyError(422, "key_not_enabled");
    if (keyInfo.arn && keyInfo.arn !== input.cmkArn) throw new KeyCustodyError(422, "cmk_arn_mismatch");
    const bucketConfig = await options.s3.getBucketConfig({ bucket: input.bucket });
    if (!bucketConfig.publicAccessBlock.blockPublicAcls ||
        !bucketConfig.publicAccessBlock.ignorePublicAcls ||
        !bucketConfig.publicAccessBlock.blockPublicPolicy ||
        !bucketConfig.publicAccessBlock.restrictPublicBuckets) {
      throw new KeyCustodyError(422, "block_public_access_required");
    }
    if (bucketConfig.bucketKeyEnabled) throw new KeyCustodyError(422, "s3_bucket_keys_must_be_disabled");
    if (bucketConfig.encryption.algorithm !== "aws:kms" || bucketConfig.encryption.kmsKeyId !== input.cmkArn) {
      throw new KeyCustodyError(422, "s3_sse_kms_customer_key_required");
    }
    if (!bucketConfig.tlsOnly) throw new KeyCustodyError(422, "tls_only_required");
    if (bucketConfig.region && bucketConfig.region !== input.region) {
      throw new KeyCustodyError(422, "us_single_region_required");
    }
  }

  async function roundTrip(tenantId: string, actorUserId: string | null, at: Date, cmkArn: string): Promise<void> {
    const nonce = randomBytes(32);
    try {
      const encrypted = await kmsCall(tenantId, actorUserId, at, async () => {
        const result = await options.kms.encrypt({
          keyId: cmkArn, plaintext: new Uint8Array(nonce),
          encryptionContext: { tenantId, purpose: "byo_kms_roundtrip" },
        });
        return Buffer.from(result);
      });
      const decrypted = await kmsCall(tenantId, actorUserId, at, async () => {
        const result = await options.kms.decrypt({
          keyId: cmkArn, ciphertext: new Uint8Array(encrypted),
          encryptionContext: { tenantId, purpose: "byo_kms_roundtrip" },
        });
        return Buffer.from(result);
      });
      if (decrypted.length !== nonce.length || !timingSafeEqual(decrypted, nonce)) {
        throw new KeyCustodyError(422, "ROUNDTRIP_VERIFICATION_FAILED");
      }
    } catch (error) {
      if (error instanceof KeyCustodyError) throw error;
      const code = normalizeErrorCode(error);
      if (isRevocationCode(code)) throw new KeyCustodyError(422, "key_not_enabled");
      throw new KeyCustodyError(422, "ROUNDTRIP_VERIFICATION_FAILED");
    }
  }

  function custodyFailure(error: unknown, label: string): Response {
    if (error instanceof KeyCustodyError) return failure(error.status, error.code);
    const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
    const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
    if (message.includes("append_only_table")) return failure(409, "append_only_table");
    if (code === "23505") return failure(409, "conflict");
    if (code === "42501") return failure(403, "forbidden");
    if (code === "22023") return failure(422, "input_invalid");
    process.stderr.write(`${label}\n`);
    return failure(503, "Key custody is temporarily unavailable.");
  }

  async function gateOrFail(tenantId: string, at: Date): Promise<void> {
    const gate = await checkEnterpriseGate(pool, tenantId, "byo_kms_s3_cmek", at);
    if (!gate.allowed) {
      throw new KeyCustodyError(403, gate.errorCode ?? "EVIDENCE_INVALID");
    }
  }

  return {
    async createOnboarding(input: unknown): Promise<Response> {
      try {
        const caller = await requireActor();
        const at = now();
        await gateOrFail(caller.tenantId, at);
        const body = isRecord(input) ? input : {};
        if (!isNonEmptyText(body.cmkArn, 300)) return failure(422, "cmk_arn_required");
        if (!isNonEmptyText(body.roleArn, 300)) return failure(422, "role_arn_required");
        if (!isNonEmptyText(body.bucket, 120)) return failure(422, "bucket_required");
        if (typeof body.region !== "string" || !allowedRegions.includes(body.region)) {
          return failure(422, "us_single_region_required");
        }
        const cmkArn = body.cmkArn.trim();
        const roleArn = body.roleArn.trim();
        const bucket = body.bucket.trim();
        const region = body.region;
        await verifyKeyAndBucket(caller.tenantId, caller.userId, at, { cmkArn, roleArn, bucket, region });
        const externalId = randomBytes(24).toString("hex");
        const externalIdHash = sha256(externalId);
        const onboardingId = randomUUID();
        await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          await client.query(
            `INSERT INTO patent.byo_kms_onboarding
               (onboarding_id, tenant_id, cmk_arn, role_arn, external_id_hash, bucket, region,
                status, created_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9)`,
            [
              onboardingId, caller.tenantId, cmkArn, roleArn, externalIdHash, bucket, region,
              caller.userId, at.toISOString(),
            ],
          );
        });
        await audit(caller.tenantId, "onboarding_created", caller.userId, { region, bucket }, at);
        return reply({
          onboardingId,
          externalId,
          status: "pending",
          cmkArn,
          roleArn,
          bucket,
          region,
        }, 201);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_onboarding_failed");
      }
    },

    async activateOnboarding(onboardingId: string, input: unknown): Promise<Response> {
      try {
        const caller = await requireActor();
        if (!isUuid(onboardingId)) return failure(404, "onboarding_not_found");
        const at = now();
        await gateOrFail(caller.tenantId, at);
        const body = isRecord(input) ? input : {};
        if (!isNonEmptyText(body.externalId, 200)) return failure(422, "external_id_required");
        const row = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.byo_kms_onboarding WHERE onboarding_id = $1 AND tenant_id = $2",
            [onboardingId, caller.tenantId],
          );
          return res.rows[0] ?? null;
        });
        if (!row) return failure(404, "onboarding_not_found");
        if (row.status !== "pending") return failure(409, "onboarding_not_pending");
        const submittedHash = sha256(body.externalId as string);
        if (submittedHash.length !== row.external_id_hash.length ||
            !timingSafeEqual(Buffer.from(submittedHash), Buffer.from(row.external_id_hash))) {
          return failure(422, "external_id_mismatch");
        }
        try {
          await verifyKeyAndBucket(caller.tenantId, caller.userId, at, {
            cmkArn: row.cmk_arn, roleArn: row.role_arn, bucket: row.bucket, region: row.region,
          });
          await roundTrip(caller.tenantId, caller.userId, at, row.cmk_arn);
        } catch (error) {
          const failureCode = error instanceof KeyCustodyError ? error.code : "ROUNDTRIP_VERIFICATION_FAILED";
          await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
            await client.query(
              `UPDATE patent.byo_kms_onboarding
                  SET status = 'rejected', failure_code = $1, activated_at = NULL
                WHERE onboarding_id = $2 AND tenant_id = $3`,
              [failureCode, onboardingId, caller.tenantId],
            );
          });
          throw error;
        }
        const existing = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const active = await client.query(
            "SELECT config_id FROM patent.byo_kms_config WHERE tenant_id = $1 AND status = 'active'",
            [caller.tenantId],
          );
          if (active.rows[0]) throw new KeyCustodyError(409, "byo_kms_already_active");
          const configId = randomUUID();
          const inserted = await client.query<ConfigRow>(
            `INSERT INTO patent.byo_kms_config
               (config_id, tenant_id, status, key_state, cmk_arn, previous_cmk_arn, role_arn,
                external_id_hash, bucket, region, activated_at, updated_at)
             VALUES ($1, $2, 'active', 'active', $3, NULL, $4, $5, $6, $7, $8, $8)
             RETURNING *`,
            [
              configId, caller.tenantId, row.cmk_arn, row.role_arn, row.external_id_hash,
              row.bucket, row.region, at.toISOString(),
            ],
          );
          await client.query(
            `UPDATE patent.byo_kms_onboarding
                SET status = 'active', activated_at = $1, failure_code = NULL
              WHERE onboarding_id = $2 AND tenant_id = $3`,
            [at.toISOString(), onboardingId, caller.tenantId],
          );
          return inserted.rows[0];
        });
        await audit(caller.tenantId, "onboarding_activated", caller.userId, { region: row.region }, at);
        return reply(mapConfig(existing), 201);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_activation_failed");
      }
    },

    async getConfig(): Promise<Response> {
      try {
        const caller = await requireActor();
        const config = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: now() }, async (client) => {
          return loadConfig(client, caller.tenantId);
        });
        if (!config) return failure(404, "byo_kms_not_configured");
        return reply(mapConfig(config), 200);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_get_config_failed");
      }
    },

    async encryptShareExt(recordId: string, plaintext: string | Uint8Array): Promise<Response> {
      try {
        const caller = await requireActor();
        if (!isNonEmptyText(recordId, 200)) return failure(422, "record_id_required");
        const at = now();
        await gateOrFail(caller.tenantId, at);
        const result = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const config = requireUsableConfig(await loadConfig(client, caller.tenantId));
          const entry = await getDekForEncrypt(caller.tenantId, caller.userId, at, config);
          const iv = randomBytes(12);
          const cipher = createCipheriv("aes-256-gcm", entry.dek, iv);
          cipher.setAAD(Buffer.from(`${caller.tenantId}|share_ext|${recordId}`));
          const ciphertext = Buffer.concat([cipher.update(asBytes(plaintext)), cipher.final()]);
          const authTag = cipher.getAuthTag();
          const existing = await client.query(
            "SELECT created_at FROM patent.byo_kms_share_ext WHERE tenant_id = $1 AND record_id = $2",
            [caller.tenantId, recordId],
          );
          const createdAt = existing.rows[0]?.created_at
            ? new Date(existing.rows[0].created_at).toISOString()
            : at.toISOString();
          await client.query(
            `INSERT INTO patent.byo_kms_share_ext
               (tenant_id, record_id, cmk_arn, wrapped_dek, dek_context_hash, ciphertext, iv,
                auth_tag, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
             ON CONFLICT (tenant_id, record_id) DO UPDATE
               SET cmk_arn = EXCLUDED.cmk_arn, wrapped_dek = EXCLUDED.wrapped_dek,
                   dek_context_hash = EXCLUDED.dek_context_hash, ciphertext = EXCLUDED.ciphertext,
                   iv = EXCLUDED.iv, auth_tag = EXCLUDED.auth_tag, updated_at = EXCLUDED.updated_at`,
            [
              caller.tenantId, recordId, config.cmk_arn, entry.wrappedDek.toString("base64"),
              entry.contextHash, ciphertext.toString("base64"), iv.toString("base64"),
              authTag.toString("base64"), at.toISOString(),
            ],
          );
          return {
            recordId,
            cmkArn: config.cmk_arn,
            ciphertext: ciphertext.toString("base64"),
            iv: iv.toString("base64"),
            authTag: authTag.toString("base64"),
          };
        });
        return reply({ ...result, algorithm: "AES-256-GCM" }, 201);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_encrypt_share_ext_failed");
      }
    },

    async getShareExtRecord(recordId: string): Promise<Response> {
      try {
        const caller = await requireActor();
        const row = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: now() }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.byo_kms_share_ext WHERE tenant_id = $1 AND record_id = $2",
            [caller.tenantId, recordId],
          );
          return res.rows[0] ?? null;
        });
        if (!row) return failure(404, "share_ext_record_not_found");
        return reply({
          recordId: row.record_id,
          cmkArn: row.cmk_arn,
          wrappedDek: row.wrapped_dek,
          dekContextHash: row.dek_context_hash,
          ciphertext: row.ciphertext,
          iv: row.iv,
          authTag: row.auth_tag,
          updatedAt: new Date(row.updated_at).toISOString(),
        }, 200);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_get_share_ext_failed");
      }
    },

    async decryptShareExt(recordId: string): Promise<Response> {
      try {
        const caller = await requireActor();
        if (!isNonEmptyText(recordId, 200)) return failure(422, "record_id_required");
        const at = now();
        const result = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const config = requireUsableConfig(await loadConfig(client, caller.tenantId));
          const res = await client.query(
            "SELECT * FROM patent.byo_kms_share_ext WHERE tenant_id = $1 AND record_id = $2",
            [caller.tenantId, recordId],
          );
          const row = res.rows[0];
          if (!row) throw new KeyCustodyError(404, "share_ext_record_not_found");
          const allowed = row.cmk_arn === config.cmk_arn ||
            (config.key_state === "rotating" && row.cmk_arn === config.previous_cmk_arn);
          if (!allowed) throw new KeyCustodyError(409, "KEY_VERSION_NOT_ALLOWED");
          const entry = await unwrapDek(
            caller.tenantId, caller.userId, at, row.cmk_arn,
            Buffer.from(row.wrapped_dek, "base64"), row.dek_context_hash,
          );
          const decipher = createDecipheriv("aes-256-gcm", entry.dek, Buffer.from(row.iv, "base64"));
          decipher.setAAD(Buffer.from(`${caller.tenantId}|share_ext|${recordId}`));
          decipher.setAuthTag(Buffer.from(row.auth_tag, "base64"));
          let plaintext: Buffer;
          try {
            plaintext = Buffer.concat([decipher.update(Buffer.from(row.ciphertext, "base64")), decipher.final()]);
          } catch {
            throw new KeyCustodyError(422, "DECRYPTION_FAILED");
          }
          return { recordId, cmkArn: row.cmk_arn, plaintext: plaintext.toString("utf8") };
        });
        return reply(result, 200);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_decrypt_share_ext_failed");
      }
    },

    async putPrivateObject(key: string, body: string | Uint8Array): Promise<Response> {
      try {
        const caller = await requireActor();
        if (!isNonEmptyText(key, 400)) return failure(422, "object_key_required");
        const at = now();
        await gateOrFail(caller.tenantId, at);
        const result = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const config = requireUsableConfig(await loadConfig(client, caller.tenantId));
          const keyInfo = await kmsCall(caller.tenantId, caller.userId, at, () => options.kms.describeKey({ keyId: config.cmk_arn }));
          if (keyInfo.keyManager !== "CUSTOMER") throw new KeyCustodyError(409, "KEY_NOT_CUSTOMER_MANAGED");
          if (keyInfo.keyState === "Disabled") {
            await revokeKey(caller.tenantId, "Disabled", at, caller.userId);
            throw new KeyCustodyError(409, "CUSTOMER_KEY_REVOKED");
          }
          if (keyInfo.keyState !== "Enabled") {
            await revokeKey(caller.tenantId, "KMSInvalidState", at, caller.userId);
            throw new KeyCustodyError(409, "CUSTOMER_KEY_REVOKED");
          }
          let putResult: S3PutResult;
          try {
            putResult = await options.s3.putObject({
              bucket: config.bucket,
              key,
              body: new Uint8Array(asBytes(body)),
              sse: { algorithm: "aws:kms", kmsKeyId: config.cmk_arn, bucketKeyEnabled: false },
            });
          } catch (error) {
            const code = normalizeErrorCode(error);
            if (isRevocationCode(code)) {
              await revokeKey(caller.tenantId, code as string, at, caller.userId);
              throw new KeyCustodyError(409, "CUSTOMER_KEY_REVOKED");
            }
            throw error;
          }
          if (putResult.bucketKeyEnabled !== false || putResult.sseKmsKeyId !== config.cmk_arn) {
            throw new KeyCustodyError(409, "SSE_KMS_POLICY_VIOLATION");
          }
          return {
            key,
            bucket: config.bucket,
            cmkArn: config.cmk_arn,
            etag: putResult.etag,
            sse: { algorithm: "aws:kms", kmsKeyId: putResult.sseKmsKeyId, bucketKeyEnabled: putResult.bucketKeyEnabled },
          };
        });
        return reply(result, 201);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_put_private_object_failed");
      }
    },

    async getPrivateObject(key: string): Promise<Response> {
      try {
        const caller = await requireActor();
        if (!isNonEmptyText(key, 400)) return failure(422, "object_key_required");
        const at = now();
        const result = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const config = requireUsableConfig(await loadConfig(client, caller.tenantId));
          const keyInfo = await kmsCall(caller.tenantId, caller.userId, at, () => options.kms.describeKey({ keyId: config.cmk_arn }));
          if (keyInfo.keyState === "Disabled") {
            await revokeKey(caller.tenantId, "Disabled", at, caller.userId);
            throw new KeyCustodyError(409, "CUSTOMER_KEY_REVOKED");
          }
          if (keyInfo.keyState !== "Enabled") {
            await revokeKey(caller.tenantId, "KMSInvalidState", at, caller.userId);
            throw new KeyCustodyError(409, "CUSTOMER_KEY_REVOKED");
          }
          const allowedKmsKeyIds = config.key_state === "rotating" && config.previous_cmk_arn
            ? [config.cmk_arn, config.previous_cmk_arn]
            : [config.cmk_arn];
          let object: Uint8Array;
          try {
            object = await options.s3.getObject({
              bucket: config.bucket, key, expectedKmsKeyId: config.cmk_arn, allowedKmsKeyIds,
            });
          } catch (error) {
            const code = normalizeErrorCode(error);
            if (isRevocationCode(code)) {
              await revokeKey(caller.tenantId, code as string, at, caller.userId);
              throw new KeyCustodyError(409, "CUSTOMER_KEY_REVOKED");
            }
            throw error;
          }
          return {
            key,
            bucket: config.bucket,
            cmkArn: config.cmk_arn,
            bodyBase64: Buffer.from(object).toString("base64"),
            size: object.length,
          };
        });
        return reply(result, 200);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_get_private_object_failed");
      }
    },

    async beginKeyRotation(newCmkArn: string): Promise<Response> {
      try {
        const caller = await requireActor();
        if (!isNonEmptyText(newCmkArn, 300)) return failure(422, "cmk_arn_required");
        const at = now();
        await gateOrFail(caller.tenantId, at);
        const configRow = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const config = requireUsableConfig(await loadConfig(client, caller.tenantId));
          if (config.key_state !== "active" || config.previous_cmk_arn) {
            throw new KeyCustodyError(409, "rotation_already_in_progress");
          }
          return config;
        });
        const match = cmkArnPattern.exec(newCmkArn.trim());
        if (!match) return failure(422, "cmk_arn_invalid");
        const [, newRegion, newAccount] = match;
        if (newRegion !== configRow.region) return failure(422, "us_single_region_required");
        if (newAccount === platformAccountId) return failure(422, "cross_account_role_required");
        const keyInfo = await kmsCall(caller.tenantId, caller.userId, at, () => options.kms.describeKey({ keyId: newCmkArn.trim() }));
        if (keyInfo.keyManager !== "CUSTOMER") return failure(422, "aws_managed_key_rejected");
        if (keyInfo.keyState !== "Enabled") return failure(422, "key_not_enabled");
        await roundTrip(caller.tenantId, caller.userId, at, newCmkArn.trim());
        const updated = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const config = requireUsableConfig(await loadConfig(client, caller.tenantId));
          if (config.key_state !== "active" || config.previous_cmk_arn) {
            throw new KeyCustodyError(409, "rotation_already_in_progress");
          }
          const res = await client.query<ConfigRow>(
            `UPDATE patent.byo_kms_config
                SET key_state = 'rotating', previous_cmk_arn = $1, cmk_arn = $2,
                    rotation_started_at = $3, updated_at = $3
              WHERE tenant_id = $4 AND status = 'active'
              RETURNING *`,
            [config.cmk_arn, newCmkArn.trim(), at.toISOString(), caller.tenantId],
          );
          return res.rows[0];
        });
        evictAllDekCaches(caller.tenantId);
        await audit(caller.tenantId, "rotation_started", caller.userId, { region: updated.region }, at);
        return reply(mapConfig(updated), 200);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_rotation_start_failed");
      }
    },

    async migrateShareExtRecord(recordId: string): Promise<Response> {
      try {
        const caller = await requireActor();
        if (!isNonEmptyText(recordId, 200)) return failure(422, "record_id_required");
        const at = now();
        const result = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const config = requireUsableConfig(await loadConfig(client, caller.tenantId));
          if (config.key_state !== "rotating" || !config.previous_cmk_arn) {
            throw new KeyCustodyError(409, "rotation_not_active");
          }
          const res = await client.query(
            "SELECT * FROM patent.byo_kms_share_ext WHERE tenant_id = $1 AND record_id = $2 FOR UPDATE",
            [caller.tenantId, recordId],
          );
          const row = res.rows[0];
          if (!row) throw new KeyCustodyError(404, "share_ext_record_not_found");
          if (row.cmk_arn === config.cmk_arn) {
            return { recordId, cmkArn: row.cmk_arn, migrated: false };
          }
          if (row.cmk_arn !== config.previous_cmk_arn) throw new KeyCustodyError(409, "KEY_VERSION_NOT_ALLOWED");
          const oldEntry = await unwrapDek(
            caller.tenantId, caller.userId, at, row.cmk_arn,
            Buffer.from(row.wrapped_dek, "base64"), row.dek_context_hash,
          );
          const decipher = createDecipheriv("aes-256-gcm", oldEntry.dek, Buffer.from(row.iv, "base64"));
          decipher.setAAD(Buffer.from(`${caller.tenantId}|share_ext|${recordId}`));
          decipher.setAuthTag(Buffer.from(row.auth_tag, "base64"));
          let plaintext: Buffer;
          try {
            plaintext = Buffer.concat([decipher.update(Buffer.from(row.ciphertext, "base64")), decipher.final()]);
          } catch {
            throw new KeyCustodyError(422, "DECRYPTION_FAILED");
          }
          const newEntry = await getDekForEncrypt(caller.tenantId, caller.userId, at, config);
          const iv = randomBytes(12);
          const cipher = createCipheriv("aes-256-gcm", newEntry.dek, iv);
          cipher.setAAD(Buffer.from(`${caller.tenantId}|share_ext|${recordId}`));
          const ciphertext = Buffer.concat([cipher.update(plaintext), cipher.final()]);
          const authTag = cipher.getAuthTag();
          await client.query(
            `UPDATE patent.byo_kms_share_ext
                SET cmk_arn = $1, wrapped_dek = $2, dek_context_hash = $3, ciphertext = $4,
                    iv = $5, auth_tag = $6, updated_at = $7
              WHERE tenant_id = $8 AND record_id = $9`,
            [
              config.cmk_arn, newEntry.wrappedDek.toString("base64"), newEntry.contextHash,
              ciphertext.toString("base64"), iv.toString("base64"), authTag.toString("base64"),
              at.toISOString(), caller.tenantId, recordId,
            ],
          );
          return { recordId, cmkArn: config.cmk_arn, migrated: true };
        });
        await audit(caller.tenantId, "record_migrated", caller.userId, { recordId }, at);
        return reply(result, 200);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_rotation_migrate_failed");
      }
    },

    async completeKeyRotation(): Promise<Response> {
      try {
        const caller = await requireActor();
        const at = now();
        const updated = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const config = requireUsableConfig(await loadConfig(client, caller.tenantId));
          if (config.key_state !== "rotating" || !config.previous_cmk_arn) {
            throw new KeyCustodyError(409, "rotation_not_active");
          }
          const remaining = await client.query<{ count: string }>(
            "SELECT count(*)::text AS count FROM patent.byo_kms_share_ext WHERE tenant_id = $1 AND cmk_arn = $2",
            [caller.tenantId, config.previous_cmk_arn],
          );
          if (Number(remaining.rows[0]?.count ?? "0") > 0) {
            throw new KeyCustodyError(409, "rotation_incomplete");
          }
          const res = await client.query<ConfigRow>(
            `UPDATE patent.byo_kms_config
                SET key_state = 'active', previous_cmk_arn = NULL, rotation_completed_at = $1, updated_at = $1
              WHERE tenant_id = $2 AND status = 'active'
              RETURNING *`,
            [at.toISOString(), caller.tenantId],
          );
          return res.rows[0];
        });
        evictAllDekCaches(caller.tenantId);
        await audit(caller.tenantId, "rotation_completed", caller.userId, { region: updated.region }, at);
        return reply(mapConfig(updated), 200);
      } catch (error) {
        return custodyFailure(error, "web.byo_kms_rotation_complete_failed");
      }
    },

    cacheStats(): { cachedEntries: number } {
      let count = 0;
      for (const key of cache.keys()) if (key.includes("|")) count += 1;
      return { cachedEntries: count };
    },
  };
}
