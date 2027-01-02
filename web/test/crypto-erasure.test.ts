import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { test } from "node:test";
import { Pool, type PoolClient } from "pg";
import type { UserIdentity } from "../src/access";
import {
  CRITIQUE_PROSE_RETENTION_MS,
  CryptoError,
  DELETION_GRACE_MS,
  METADATA_RETENTION_MS,
  RAW_SEARCH_HIT_RETENTION_MS,
  RecordingWorkosPurgePort,
  InMemoryBlobStorage,
  InMemoryKeyCustody,
  DekCache,
  FileSystemKeyCustody,
  aesGcmDecrypt,
  aesGcmEncrypt,
  buildColumnAad,
  buildRecordAad,
  getDefaultKeyCustody,
  makeCryptoOperations,
} from "../src/crypto";
import { makeEntitlementOperations } from "../src/entitlements";
import { makeTenancyOperations } from "../src/tenancy";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

type TestIdentity = UserIdentity & { id: string };

const adminUrl = () => {
  const url = new URL(process.env.PATENT_TEST_ADMIN_DATABASE_URL ?? "");
  assert.ok(["localhost", "127.0.0.1"].includes(url.hostname), "Use a disposable localhost Postgres cluster.");
  return url;
};

const DAY = 24 * 60 * 60 * 1000;

async function withRuntimeRole<T>(
  pool: Pool,
  context: { tenantId: string; userId: string; now: Date },
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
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

test("split-key DEK crypto-erasure, retention, litigation hold, lifecycle and plan metering", { timeout: 120_000 }, async (t) => {
  const url = adminUrl();
  const name = `patent_test_${randomUUID().replaceAll("-", "")}`;
  const restoredName = `${name}_restored`;
  const admin = new Pool({ connectionString: url.toString(), ssl: false });
  await admin.query(await readFile(new URL("../../db/bootstrap-roles.sql", import.meta.url), "utf8"));
  await admin.query(`CREATE DATABASE "${name}" OWNER patent_schema`);

  const dsn = (role: string, dbName = name) => {
    const roleUrl = new URL(url);
    roleUrl.pathname = `/${dbName}`;
    roleUrl.username = role;
    roleUrl.password = "";
    return roleUrl.toString();
  };

  const open = (dbName = name) => ({
    schema: new Pool({ connectionString: dsn("patent_schema", dbName), ssl: false }),
    web: new Pool({ connectionString: dsn("patent_web", dbName), ssl: false }),
    worker: new Pool({ connectionString: dsn("patent_worker", dbName), ssl: false }),
  });
  let pools = open();
  let restoredPools: ReturnType<typeof open> | null = null;
  const closePools = async (target: ReturnType<typeof open> | null) => {
    if (!target) return;
    await Promise.allSettled([target.web.end(), target.schema.end(), target.worker.end()]);
  };

  t.after(async () => {
    await closePools(restoredPools);
    await closePools(pools);
    try {
      await admin.query(`DROP DATABASE IF EXISTS "${restoredName}" WITH (FORCE)`);
      await admin.query(`DROP DATABASE IF EXISTS "${name}" WITH (FORCE)`);
    } finally {
      await admin.end();
    }
  });

  const migrations = (await readdir(new URL("../../db/migrations/", import.meta.url)))
    .filter((file) => file.endsWith(".sql"))
    .sort();
  for (const file of migrations) {
    await pools.schema.query(await readFile(new URL(`../../db/migrations/${file}`, import.meta.url), "utf8"));
  }

  let clock = new Date("2026-01-15T12:00:00.000Z");
  const now = () => clock;
  const advance = (ms: number) => { clock = new Date(clock.getTime() + ms); };

  const identityByUser = new Map<string, UserIdentity | null>();
  let currentUser = "";
  const asUser = async <T>(identity: UserIdentity | null, run: () => Promise<T>): Promise<T> => {
    currentUser = identity?.id ?? "";
    identityByUser.set(currentUser, identity);
    return run();
  };
  const readIdentity = async () => identityByUser.get(currentUser) ?? null;

  const inventor: TestIdentity = {
    id: "user_inventor_crypto", email: "inventor@example.test", emailVerified: true,
  };
  const firmOwner: TestIdentity = {
    id: "user_firm_owner_crypto", email: "owner@firm.example.test", emailVerified: true,
    orgId: "org_firm_crypto", orgRole: "tenant_owner", orgName: "Crypto Firm LLP",
  };
  const firmAdmin: TestIdentity = {
    id: "user_firm_admin_crypto", email: "admin@firm.example.test", emailVerified: true,
    orgId: "org_firm_crypto", orgRole: "tenant_admin",
  };
  const firmPractitioner: TestIdentity = {
    id: "user_firm_prac_crypto", email: "prac@firm.example.test", emailVerified: true,
    orgId: "org_firm_crypto", orgRole: "practitioner",
  };
  const metaTenantOwner: TestIdentity = {
    id: "user_meta_owner_crypto", email: "meta@example.test", emailVerified: true,
  };

  const keyCustody = new InMemoryKeyCustody();
  const storage = new InMemoryBlobStorage();
  const workos = new RecordingWorkosPurgePort();

  const tenancy = () => makeTenancyOperations(pools.web, readIdentity, { now, keyCustody });
  const crypto = (options: Parameters<typeof makeCryptoOperations>[2] = {}) =>
    makeCryptoOperations(pools.web, readIdentity, { now, keyCustody, storage, workos, ...options });
  const entitlements = () => makeEntitlementOperations(pools.web, readIdentity, { now });
  const json = async <T = Record<string, any>>(response: Response): Promise<T> => response.json() as Promise<T>;

  const state: {
    inventorTenantId: string;
    firmTenantId: string;
    matterMainId: string;
    matterHoldId: string;
    matterRetentionId: string;
    matterRotateId: string;
    matterSnapshotId: string;
    matterFirmId: string;
    metaTenantId: string;
  } = {
    inventorTenantId: "", firmTenantId: "", matterMainId: "",
    matterHoldId: "", matterRetentionId: "", matterRotateId: "", matterSnapshotId: "",
    matterFirmId: "", metaTenantId: "",
  };

  await t.test("provisions Mode A/B identities and matters for crypto, hold and metering operations", async () => {
    const ctx = await asUser(inventor, async () => json(await tenancy().context()));
    state.inventorTenantId = ctx.tenantId;
    const firmCtx = await asUser(firmOwner, async () => json(await tenancy().context()));
    state.firmTenantId = firmCtx.tenantId;
    await asUser(firmAdmin, async () => json(await tenancy().context()));
    await asUser(firmPractitioner, async () => json(await tenancy().context()));
    const metaCtx = await asUser(metaTenantOwner, async () => json(await tenancy().context()));
    state.metaTenantId = metaCtx.tenantId;

    for (const [identity, key] of [
      [inventor, "matterMainId"],
      [inventor, "matterHoldId"],
      [inventor, "matterRetentionId"],
      [inventor, "matterRotateId"],
      [inventor, "matterSnapshotId"],
    ] as const) {
      const created = await asUser(identity, () => tenancy().createMatter({ title: `Synthetic ${key}` }));
      assert.equal(created.status, 201);
      state[key] = (await json(created)).matterId;
    }
    const firmMatter = await asUser(firmOwner, () => tenancy().createMatter({ title: "Synthetic firm matter" }));
    assert.equal(firmMatter.status, 201);
    state.matterFirmId = (await json(firmMatter)).matterId;

    // A Verified Practitioner is only usable with stored public-register evidence.
    clock = new Date("2026-01-15T12:00:00.000Z");
    const verified = await asUser(firmOwner, () => tenancy().registerPractitionerVerification({
      userId: firmPractitioner.id,
      jurisdiction: "US",
      registrationNumber: "SYN-REG-0001",
      registerName: "Synthetic Patent Register",
      evidence: {
        sourceUrl: "https://register.example.test/synthetic-0001",
        checkedAt: clock.toISOString(),
        snapshotSha256: "a".repeat(64),
      },
      expiresAt: new Date(clock.getTime() + 300 * DAY).toISOString(),
    }));
    assert.equal(verified.status, 201);
  });

  await t.test("uses AES-256-GCM with per-matter split-key custody and AAD binding", async () => {
    const ops = crypto();
    const matterId = state.matterMainId;
    const rec = await asUser(inventor, () => ops.encryptRecord({
      matterId, recordKind: "workflow_checkpoint", plaintext: "synthetic canary checkpoint text",
      metadata: { synthetic: true },
    }));
    assert.equal(rec.keyVersion, 1);
    assert.equal(rec.aad, buildRecordAad(state.inventorTenantId, matterId, rec.recordId));
    const decrypted = await asUser(inventor, () => ops.decryptRecord(rec.recordId));
    assert.equal(decrypted.plaintext.toString("utf8"), "synthetic canary checkpoint text");

    // Column AAD rule: matter_id||column_id and column upsert round-trip.
    const column = await asUser(inventor, () => ops.encryptColumn(matterId, "intake_title", "Synthetic Tray"));
    assert.equal(column.aad, buildColumnAad(matterId, "intake_title"));
    assert.equal((await asUser(inventor, () => ops.decryptColumn(matterId, "intake_title"))).toString("utf8"), "Synthetic Tray");
    const column2 = await asUser(inventor, () => ops.encryptColumn(matterId, "intake_title", "Synthetic Tray v2"));
    assert.equal(column2.recordId, column.recordId);
    assert.equal((await asUser(inventor, () => ops.decryptColumn(matterId, "intake_title"))).toString("utf8"), "Synthetic Tray v2");

    // Private blob is encrypted at the storage port; plaintext never lands in storage or DB.
    const blob = await asUser(inventor, () => ops.putBlob({
      matterId, blobKey: "specs/private.bin", plaintext: Buffer.from("synthetic blob canary"),
    }));
    assert.equal(blob.keyVersion, 1);
    const storedKey = `${state.inventorTenantId}/${matterId}/specs/private.bin`;
    assert.equal(storage.has(storedKey), true);
    const storedBytes = await storage.get(storedKey);
    assert.ok(storedBytes);
    assert.equal(storedBytes.includes(Buffer.from("synthetic blob canary")), false);
    const readBlob = await asUser(inventor, () => ops.getBlob(matterId, "specs/private.bin"));
    assert.equal(readBlob.plaintext.toString("utf8"), "synthetic blob canary");

    // Ciphertext in Postgres does not contain plaintext.
    const runtime = await withRuntimeRole(pools.web, { tenantId: state.inventorTenantId, userId: inventor.id, now: clock }, async (client) => {
      const rows = await client.query<{ ciphertext: Buffer; auth_tag: Buffer; aad: string }>(
        "SELECT ciphertext, auth_tag, aad FROM patent.matter_encrypted_records WHERE record_id = $1",
        [rec.recordId],
      );
      const share = await client.query<{ share_neon: Buffer }>(
        "SELECT share_neon FROM patent.matter_dek_shares WHERE matter_id = $1 ORDER BY key_version DESC LIMIT 1",
        [matterId],
      );
      return { row: rows.rows[0], share: share.rows[0] };
    });
    assert.equal(runtime.row.ciphertext.includes(Buffer.from("synthetic canary checkpoint text")), false);
    assert.equal(runtime.row.aad, rec.aad);
    assert.ok(runtime.share.share_neon.length >= 32);
    assert.equal(keyCustody.pitrEnabled, false);
    assert.equal(keyCustody.backupsEnabled, false);
    assert.equal(keyCustody.streamsEnabled, false);

    // Wrong AAD or tampered auth tag fails closed.
    const dek = Buffer.alloc(32, 7);
    const encrypted = aesGcmEncrypt(dek, Buffer.from("aad-bound"), "tenant|matter|record");
    assert.throws(
      () => aesGcmDecrypt(dek, encrypted.nonce, encrypted.ciphertext, encrypted.authTag, "tenant|matter|other"),
      (error: unknown) => error instanceof CryptoError && error.code === "decryption_failed",
    );
    const tamperedTag = Buffer.from(encrypted.authTag);
    tamperedTag[0] ^= 1;
    assert.throws(
      () => aesGcmDecrypt(dek, encrypted.nonce, encrypted.ciphertext, tamperedTag, "tenant|matter|record"),
      (error: unknown) => error instanceof CryptoError && error.code === "decryption_failed",
    );
  });

  await t.test("caps DEK cache at 5 minutes with zeroization and cross-instance wall/erasure eviction", async () => {
    const zeroized: Array<{ matterId: string; version: number; buffer: Buffer }> = [];
    const cacheA = new DekCache(now, {
      onZeroize: (matterId, version, key) => zeroized.push({ matterId, version, buffer: key }),
    });
    const opsA = crypto({ cache: cacheA });
    const opsB = crypto();
    const rec = await asUser(inventor, () => opsA.encryptRecord({
      matterId: state.matterMainId, recordKind: "raw_snapshot", plaintext: "synthetic cache canary",
    }));
    await asUser(inventor, () => opsA.decryptRecord(rec.recordId));
    await asUser(inventor, () => opsB.decryptRecord(rec.recordId));
    assert.equal(cacheA.has(state.matterMainId), true);
    assert.equal(opsB.cache.has(state.matterMainId), true);
    const hitsBefore = cacheA.stats.hits;
    await asUser(inventor, () => opsA.decryptRecord(rec.recordId));
    assert.equal(cacheA.stats.hits, hitsBefore + 1);

    // ≤5 minute TTL: at exactly 5m+1ms the cached DEK is zeroized and re-derived.
    advance(5 * 60 * 1000 + 1);
    await asUser(inventor, () => opsA.decryptRecord(rec.recordId));
    assert.equal(zeroized.length >= 1, true);
    assert.equal(zeroized[0].buffer.every((byte) => byte === 0), true);
    assert.equal(cacheA.stats.zeroizations >= 1, true);

    // Cross-instance eviction on an ethical-wall event reaches both caches.
    const evictedB: Array<{ matterId: string; version: number; buffer: Buffer }> = [];
    const cacheB = new DekCache(now, {
      onZeroize: (matterId, version, key) => evictedB.push({ matterId, version, buffer: key }),
    });
    const opsB2 = crypto({ cache: cacheB });
    await asUser(inventor, () => opsB2.decryptRecord(rec.recordId));
    assert.equal(cacheB.has(state.matterMainId), true);
    await asUser(inventor, () => opsA.decryptRecord(rec.recordId));
    opsA.notifyEthicalWallChange(state.matterMainId);
    assert.equal(cacheA.has(state.matterMainId), false);
    assert.equal(cacheB.has(state.matterMainId), false);
    assert.equal(evictedB.length >= 1, true);
    assert.equal(evictedB[0].buffer.every((byte) => byte === 0), true);
    opsA.dispose();
    opsB.dispose();
    opsB2.dispose();
  });

  await t.test("rotates the Matter DEK only via explicit audited manual operation and re-encrypts records/blobs", async () => {
    const ops = crypto();
    const matterId = state.matterRotateId;
    const rec = await asUser(inventor, () => ops.encryptRecord({
      matterId, recordKind: "column", columnId: "notes", plaintext: "synthetic rotation record",
    }));
    await asUser(inventor, () => ops.putBlob({
      matterId, blobKey: "rotation.bin", plaintext: Buffer.from("synthetic rotation blob"),
    }));
    const before = await withRuntimeRole(pools.web, { tenantId: state.inventorTenantId, userId: inventor.id, now: clock }, async (client) => {
      const row = await client.query<{ ciphertext: Buffer }>(
        "SELECT ciphertext FROM patent.matter_encrypted_records WHERE record_id = $1",
        [rec.recordId],
      );
      return row.rows[0].ciphertext;
    });
    await assert.rejects(
      () => asUser(inventor, () => ops.rotateMatterKey(matterId, { reason: "   " })),
      (error: unknown) => error instanceof CryptoError && error.code === "rotation_requires_reason",
    );
    const rotated = await asUser(inventor, () => ops.rotateMatterKey(matterId, { reason: "synthetic scheduled rotation" }));
    assert.equal(rotated.previousVersion, 1);
    assert.equal(rotated.keyVersion, 2);
    assert.equal(rotated.reencryptedRecords, 1);
    assert.equal(rotated.reencryptedBlobs, 1);
    const after = await withRuntimeRole(pools.web, { tenantId: state.inventorTenantId, userId: inventor.id, now: clock }, async (client) => {
      const row = await client.query<{ ciphertext: Buffer; key_version: number }>(
        "SELECT ciphertext, key_version FROM patent.matter_encrypted_records WHERE record_id = $1",
        [rec.recordId],
      );
      return row.rows[0];
    });
    assert.equal(after.key_version, 2);
    assert.equal(after.ciphertext.equals(before), false);
    assert.equal((await asUser(inventor, () => ops.decryptRecord(rec.recordId))).plaintext.toString("utf8"), "synthetic rotation record");
    assert.equal((await asUser(inventor, () => ops.getBlob(matterId, "rotation.bin"))).plaintext.toString("utf8"), "synthetic rotation blob");
    const audit = await withRuntimeRole(pools.web, { tenantId: state.inventorTenantId, userId: inventor.id, now: clock }, async (client) => {
      const rows = await client.query<{ event_type: string; reason: string; details: Record<string, unknown> }>(
        "SELECT event_type, reason, details FROM patent.audit_events WHERE matter_id = $1 AND event_type = 'dek_rotated'",
        [matterId],
      );
      return rows.rows;
    });
    assert.equal(audit.length, 1);
    assert.equal(audit[0].reason, "synthetic scheduled rotation");
    assert.equal(audit[0].details.keyVersion, 2);
  });

  await t.test("enforces 30/90-day retention, extracts prior-art IDs before prose purge, and protects 7-year metadata", async () => {
    const ops = crypto();
    const matterId = state.matterRetentionId;
    const critique = await asUser(inventor, () => ops.storeRetentionArtifact({
      matterId, kind: "critique_prose", content: "synthetic adversarial critique prose canary",
      priorArtIds: ["US-1234567-A1", "EP-0000001-A1"],
    }));
    const fto = await asUser(inventor, () => ops.storeRetentionArtifact({
      matterId, kind: "fto_prose", content: "synthetic freedom-to-operate prose canary",
      priorArtIds: ["WO-2026-000001-A1"],
    }));
    const raw = await asUser(inventor, () => ops.storeRetentionArtifact({
      matterId, kind: "raw_search_hit", content: "synthetic raw search hit canary",
    }));
    assert.equal(new Date(critique.expiresAt).getTime() - clock.getTime(), CRITIQUE_PROSE_RETENTION_MS);
    assert.equal(new Date(fto.expiresAt).getTime() - clock.getTime(), CRITIQUE_PROSE_RETENTION_MS);
    assert.equal(new Date(raw.expiresAt).getTime() - clock.getTime(), RAW_SEARCH_HIT_RETENTION_MS);

    // 30-day prose expiry while raw hits remain encrypted until 90 days.
    advance(CRITIQUE_PROSE_RETENTION_MS - 1000);
    let run = await asUser(inventor, () => ops.runRetention());
    assert.equal(run.purgedRecords, 0);
    advance(2000);
    run = await asUser(inventor, () => ops.runRetention());
    assert.equal(run.purgedRecords, 2);
    assert.deepEqual(run.extractedPriorArtIds.sort(), ["EP-0000001-A1", "US-1234567-A1", "WO-2026-000001-A1"]);
    const queue = await asUser(inventor, () => ops.priorArtQueue(matterId));
    assert.deepEqual(queue.map((item) => item.referenceId).sort(), ["EP-0000001-A1", "US-1234567-A1", "WO-2026-000001-A1"]);
    await assert.rejects(
      () => asUser(inventor, () => ops.decryptRecord(critique.recordId)),
      (error: unknown) => error instanceof CryptoError && error.code === "record_not_found",
    );
    // Raw search hit still decryptable at day 30.
    assert.equal((await asUser(inventor, () => ops.decryptRecord(raw.recordId))).plaintext.toString("utf8"), "synthetic raw search hit canary");

    advance(RAW_SEARCH_HIT_RETENTION_MS - CRITIQUE_PROSE_RETENTION_MS - 2000);
    run = await asUser(inventor, () => ops.runRetention());
    assert.equal(run.purgedRecords, 0);
    advance(2000);
    run = await asUser(inventor, () => ops.runRetention());
    assert.equal(run.purgedRecords, 1);
    await assert.rejects(
      () => asUser(inventor, () => ops.decryptRecord(raw.recordId)),
      (error: unknown) => error instanceof CryptoError && error.code === "record_not_found",
    );

    // Content-free audit/usage metadata survives far beyond prose TTLs and is retained for 7 years.
    await asUser(metaTenantOwner, () => entitlements().assignPlan({ plan: "solo_trial" }));
    await asUser(metaTenantOwner, () => entitlements().recordTopUp({
      resource: "search_credits", amount: 1, reason: "synthetic metadata retention marker",
    }));
    advance(METADATA_RETENTION_MS - 1);
    const metadata = await withRuntimeRole(pools.web, { tenantId: state.metaTenantId, userId: metaTenantOwner.id, now: clock }, async (client) => {
      const audit = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM patent.audit_events");
      const ledger = await client.query<{ count: string }>("SELECT count(*)::text AS count FROM patent.usage_ledger");
      return { audit: Number(audit.rows[0].count), ledger: Number(ledger.rows[0].count) };
    });
    assert.ok(metadata.audit > 0);
    assert.ok(metadata.ledger > 0);
    assert.equal(METADATA_RETENTION_MS, 7 * 365 * 24 * 60 * 60 * 1000);
  });

  await t.test("activates Litigation Hold immediately, halts purge/deletion/erasure, and requires reasoned audited two-person Mode B release", async () => {
    clock = new Date("2026-01-20T12:00:00.000Z");
    const ops = crypto();
    const matterId = state.matterHoldId;
    const prose = await asUser(inventor, () => ops.storeRetentionArtifact({
      matterId, kind: "critique_prose", content: "synthetic held prose canary", priorArtIds: ["IN-0001-A1"],
    }));
    const deletion = await asUser(inventor, () => ops.requestDeletion(matterId, { reason: "synthetic deletion request" }));
    assert.equal(deletion.status, "pending_deletion");

    // Mode A owner may activate immediately.
    const hold = await asUser(inventor, () => ops.activateLitigationHold(matterId, { reason: "synthetic litigation hold reason" }));
    assert.equal(hold.status, "active");
    await assert.rejects(
      () => asUser(inventor, () => ops.requestDeletion(matterId)),
      (error: unknown) => error instanceof CryptoError && error.code === "litigation_hold_active",
    );
    advance(31 * DAY);
    const retention = await asUser(inventor, () => ops.runRetention());
    assert.equal(retention.skippedByHold >= 1, true);
    assert.equal((await asUser(inventor, () => ops.decryptRecord(prose.recordId))).plaintext.toString("utf8"), "synthetic held prose canary");
    const deletionRun = await asUser(inventor, () => ops.processDeletions());
    assert.equal(deletionRun.skippedByHold >= 1, true);
    assert.equal(deletionRun.erased.some((item) => item.matterId === matterId), false);
    await assert.rejects(
      () => asUser(inventor, () => ops.deleteBlob(matterId, "nonexistent.bin")),
      (error: unknown) => error instanceof CryptoError && error.code === "litigation_hold_active",
    );
    const releaseA = await asUser(inventor, () => ops.releaseLitigationHold(matterId, { reason: "synthetic hold released" }));
    assert.equal(releaseA.released, true);
    assert.equal(releaseA.requiresSecondApproval, false);
    const auditEvents = await withRuntimeRole(pools.web, { tenantId: state.inventorTenantId, userId: inventor.id, now: clock }, async (client) => {
      const rows = await client.query<{ event_type: string; reason: string }>(
        "SELECT event_type, reason FROM patent.audit_events WHERE matter_id = $1 AND event_type LIKE 'litigation_hold%' ORDER BY created_at, event_type",
        [matterId],
      );
      return rows.rows;
    });
    assert.deepEqual(auditEvents.map((row) => row.event_type), [
      "litigation_hold_activated", "litigation_hold_release_requested", "litigation_hold_released",
    ]);
    assert.ok(auditEvents.every((row) => row.reason.startsWith("synthetic")));

    // Mode B: tenant admin or verified practitioner may activate; release needs two distinct eligible actors.
    const firmMatterId = state.matterFirmId;
    const firmHold = await asUser(firmAdmin, () => crypto().activateLitigationHold(firmMatterId, { reason: "firm synthetic hold" }));
    assert.equal(firmHold.status, "active");
    await assert.rejects(
      () => asUser(firmOwner, () => crypto().activateLitigationHold(firmMatterId, { reason: "owner unauthorized" })),
      (error: unknown) => error instanceof CryptoError && error.code === "not_authorized_for_hold",
    );
    const first = await asUser(firmAdmin, () => crypto().releaseLitigationHold(firmMatterId, { reason: "firm release reason" }));
    assert.equal(first.released, false);
    assert.equal(first.requiresSecondApproval, true);
    await assert.rejects(
      () => asUser(firmAdmin, () => crypto().releaseLitigationHold(firmMatterId, { reason: "same approver again" })),
      (error: unknown) => error instanceof CryptoError && error.code === "second_approver_required",
    );
    const second = await asUser(firmPractitioner, () => crypto().releaseLitigationHold(firmMatterId, { reason: "second firm approval" }));
    assert.equal(second.released, true);
    const holdState = await asUser(firmPractitioner, () => crypto().getLitigationHold(firmMatterId));
    assert.equal(holdState.active, false);
    assert.deepEqual(holdState.events.map((event) => event.eventType), ["activated", "release_requested", "released"]);
  });

  await t.test("meters solo_trial/solo_payg/firm_pilot/firm_enterprise against append-only ledger and versioned billing config", async () => {
    clock = new Date("2026-01-20T12:00:00.000Z");
    const ent = entitlements();
    const ownerContext = await asUser(inventor, async () => json(await tenancy().context()));
    assert.equal(ownerContext.tenantKind, "personal");

    // v1 config applies before 2026-07-01; solo_trial includes 1 Matter Credit and no heavy/SSO.
    const assigned = await asUser(inventor, () => ent.assignPlan({ plan: "solo_trial" }));
    assert.equal(assigned.configVersion, "v1");
    const snapshot = await asUser(inventor, () => ent.getEntitlement());
    assert.ok(snapshot);
    assert.equal(snapshot.limits.matterCredits, 1);
    assert.equal(snapshot.limits.searchCredits, 5);
    assert.equal(snapshot.limits.heavyEnabled, false);
    assert.equal(snapshot.limits.ssoEnabled, false);
    assert.equal(snapshot.limits.guestSeatFeeUsd, 0);

    const m1 = await asUser(inventor, async () => json(await tenancy().createMatter({ title: "Metered matter 1" })));
    const m2 = await asUser(inventor, async () => json(await tenancy().createMatter({ title: "Metered matter 2" })));
    const first = await asUser(inventor, () => ent.consume({ kind: "matter_credit", matterId: m1.matterId, idempotencyKey: "meter-1" }));
    assert.equal(first.allowed, true);
    assert.equal(first.remaining.matterCredits, 0);
    const dup = await asUser(inventor, () => ent.consume({ kind: "matter_credit", matterId: m1.matterId, idempotencyKey: "meter-1" }));
    assert.equal(dup.allowed, true);
    assert.equal(dup.idempotent, true);
    const second = await asUser(inventor, () => ent.consume({ kind: "matter_credit", matterId: m2.matterId }));
    assert.equal(second.allowed, false);
    assert.equal(second.code, "matter_credits_exhausted");
    assert.equal(second.status, 402);

    // Guest seats never consume Matter Credits and never incur fees.
    const guestSeat = await asUser(inventor, () => ent.meterGuestSeat({ guestUserId: "user_guest_synthetic" }));
    assert.equal(guestSeat.seatFeeUsd, 0);
    assert.equal(guestSeat.charged, false);
    assert.equal(guestSeat.remaining.matterCredits, 0);

    for (let i = 0; i < 5; i += 1) {
      const search = await asUser(inventor, () => ent.consume({ kind: "search_credit", quantity: 1 }));
      assert.equal(search.allowed, true);
    }
    const searchDenied = await asUser(inventor, () => ent.consume({ kind: "search_credit", quantity: 1 }));
    assert.equal(searchDenied.allowed, false);
    assert.equal(searchDenied.code, "search_credits_exhausted");

    const heavyDenied = await asUser(inventor, () => ent.consume({ kind: "heavy_enabled" }));
    assert.equal(heavyDenied.allowed, false);
    assert.equal(heavyDenied.code, "heavy_not_enabled");
    const ssoDenied = await asUser(inventor, () => ent.consume({ kind: "sso_enabled" }));
    assert.equal(ssoDenied.allowed, false);
    assert.equal(ssoDenied.code, "sso_not_enabled");

    // Additive audited top-ups unblock usage and write an immutable usage_ledger row.
    const topUp = await asUser(inventor, () => ent.recordTopUp({
      resource: "matter_credits", amount: 1, reason: "synthetic support credit", idempotencyKey: "topup-1",
    }));
    assert.equal(topUp.amount, 1);
    const m3 = await asUser(inventor, async () => json(await tenancy().createMatter({ title: "Metered matter 3" })));
    const third = await asUser(inventor, () => ent.consume({ kind: "matter_credit", matterId: m3.matterId }));
    assert.equal(third.allowed, true);
    const ledger = await asUser(inventor, () => ent.listLedger());
    assert.ok(ledger.some((row) => row.kind === "top_up" && row.quantity === 1));
    assert.ok(ledger.every((row) => row.plan === "solo_trial" && row.configVersion === "v1"));
    await assert.rejects(
      () => withRuntimeRole(pools.web, { tenantId: state.inventorTenantId, userId: inventor.id, now: clock }, async (client) => {
        await client.query("UPDATE patent.usage_ledger SET quantity = 99 WHERE entry_id = $1", [topUp.entryId]);
      }),
      /permission denied|append_only_table/i,
    );

    // Firm enterprise enables heavy + SSO; firm pilot disables both. No guest seat fees anywhere.
    const firmPilot = await asUser(firmOwner, () => entitlements().assignPlan({ plan: "firm_pilot" }));
    assert.equal(firmPilot.config.heavyEnabled, false);
    const firmHeavy = await asUser(firmOwner, () => entitlements().consume({ kind: "heavy_enabled" }));
    assert.equal(firmHeavy.allowed, false);
    assert.equal(firmHeavy.code, "heavy_not_enabled");

    const enterprise = await asUser(firmOwner, () => entitlements().assignPlan({ plan: "firm_enterprise" }));
    assert.equal(enterprise.configVersion, "v1");
    assert.equal(enterprise.config.heavyEnabled, true);
    assert.equal(enterprise.config.ssoEnabled, true);
    const firmHeavyAllowed = await asUser(firmOwner, () => entitlements().consume({ kind: "heavy_enabled" }));
    assert.equal(firmHeavyAllowed.allowed, true);
    const firmSsoAllowed = await asUser(firmOwner, () => entitlements().consume({ kind: "sso_enabled" }));
    assert.equal(firmSsoAllowed.allowed, true);
    const firmGuest = await asUser(firmOwner, () => entitlements().meterGuestSeat({ guestUserId: "user_guest_firm" }));
    assert.equal(firmGuest.seatFeeUsd, 0);

    // After 2026-07-01 the default config version advances to v2.
    clock = new Date("2026-07-05T12:00:00.000Z");
    const paygV2 = await asUser(inventor, () => entitlements().assignPlan({ plan: "solo_payg" }));
    assert.equal(paygV2.configVersion, "v2");
    assert.equal(paygV2.config.matterCredits, 12);
    assert.equal(paygV2.config.searchCredits, 30);
  });

  await t.test("enforces 7-day grace then crypto-erasure, blob delete, and WorkOS purge within 30 days, defeating a restored Postgres snapshot", async () => {
    const ops = crypto();
    const matterId = state.matterSnapshotId;
    const record = await asUser(inventor, () => ops.encryptRecord({
      matterId, recordKind: "raw_snapshot", plaintext: "synthetic snapshot canary state",
    }));
    await asUser(inventor, () => ops.encryptColumn(matterId, "snapshot_secret", "synthetic snapshot column"));
    await asUser(inventor, () => ops.putBlob({
      matterId, blobKey: "snapshot/private.bin", plaintext: Buffer.from("synthetic snapshot blob"),
    }));
    assert.ok(keyCustody.shareCount() >= 1);

    // Populate the cache, then take a real Postgres template snapshot before deletion.
    await asUser(inventor, () => ops.decryptRecord(record.recordId));
    assert.equal(ops.cache.has(matterId), true);
    const beforeShutdown = clock;
    await closePools(pools);
    await admin.query(`CREATE DATABASE "${restoredName}" WITH TEMPLATE "${name}"`);
    pools = open();

    const request = await asUser(inventor, () => crypto().requestDeletion(matterId, { reason: "synthetic erasure request" }));
    assert.equal(request.deletionGraceUntil, new Date(clock.getTime() + DELETION_GRACE_MS).toISOString());
    clock = new Date(beforeShutdown.getTime() + DELETION_GRACE_MS - 1000);
    let run = await asUser(inventor, () => crypto().processDeletions());
    assert.equal(run.erased.some((item) => item.matterId === matterId), false);
    assert.equal(run.notDue >= 1, true);
    clock = new Date(beforeShutdown.getTime() + DELETION_GRACE_MS + 1000);
    const liveOps = crypto();
    await asUser(inventor, () => liveOps.decryptRecord(record.recordId));
    assert.equal(liveOps.cache.has(matterId), true);
    run = await asUser(inventor, () => liveOps.processDeletions());
    const erased = run.erased.find((item) => item.matterId === matterId);
    assert.ok(erased);
    assert.equal(erased.blobsDeleted, 1);
    assert.equal(erased.workosPurged, true);
    assert.equal(liveOps.cache.has(matterId), false);
    const status = await asUser(inventor, () => liveOps.getDeletionStatus(matterId));
    assert.equal(status.status, "erased");
    assert.ok(status.deletionRequestedAt);
    assert.equal(new Date(status.deletionRequestedAt!).getTime() + DELETION_GRACE_MS, new Date(request.deletionGraceUntil).getTime());
    assert.equal(status.cryptoErasedAt !== null && status.blobsDeletedAt !== null && status.workosPurgedAt !== null, true);
    assert.ok(new Date(status.cryptoErasedAt!).getTime() <= new Date(status.deletionRequestedAt!).getTime() + 30 * DAY);
    assert.equal(workos.purged.some((entry) => entry.matterId === matterId), true);
    const storageKey = `${state.inventorTenantId}/${matterId}/snapshot/private.bin`;
    assert.equal(storage.has(storageKey), false);
    assert.ok(storage.deletedKeys.includes(storageKey));
    // Deleting share_ext renders the live DB ciphertext undecryptable too.
    await assert.rejects(
      () => asUser(inventor, () => liveOps.decryptRecord(record.recordId)),
      (error: unknown) => error instanceof CryptoError && ["share_ext_missing", "record_not_found"].includes(error.code),
    );

    // The restored snapshot still has the pre-deletion share_neon + ciphertext rows,
    // but the external share is permanently gone from the PITR-free store.
    restoredPools = open(restoredName);
    const restoredOps = makeCryptoOperations(restoredPools.web, readIdentity, {
      now, keyCustody, storage, workos,
    });
    const restoredRuntime = await withRuntimeRole(
      restoredPools.web,
      { tenantId: state.inventorTenantId, userId: inventor.id, now: clock },
      async (client) => {
        const rows = await client.query<{ share_neon: Buffer; status: string }>(
          "SELECT share_neon, status FROM patent.matter_dek_shares WHERE matter_id = $1 ORDER BY key_version DESC LIMIT 1",
          [matterId],
        );
        const ciphertext = await client.query<{ record_id: string }>(
          "SELECT record_id FROM patent.matter_encrypted_records WHERE record_id = $1",
          [record.recordId],
        );
        return { share: rows.rows[0] ?? null, record: ciphertext.rows[0] ?? null };
      },
    );
    assert.ok(restoredRuntime.share);
    assert.equal(restoredRuntime.share.status, "active");
    assert.ok(restoredRuntime.record);
    await assert.rejects(
      () => asUser(inventor, () => restoredOps.decryptRecord(record.recordId)),
      (error: unknown) => error instanceof CryptoError && error.code === "share_ext_missing",
    );
    await assert.rejects(
      () => asUser(inventor, () => restoredOps.decryptColumn(matterId, "snapshot_secret")),
      (error: unknown) => error instanceof CryptoError && error.code === "share_ext_missing",
    );
    restoredOps.dispose();
  });

  await t.test("initializes DEK v1 on createMatter, persists FileSystemKeyCustody, rotates matter_upload_blobs, and fails closed outside local dev", async () => {
    // 1. createMatter initializes active DEK v1 in patent.matter_dek_shares
    const created = await asUser(inventor, () => tenancy().createMatter({ title: "DEK Auto Init Matter" }));
    assert.equal(created.status, 201);
    const dekMatterId = (await json(created)).matterId;
    const shareCheck = await withRuntimeRole(
      pools.web,
      { tenantId: state.inventorTenantId, userId: inventor.id, now: clock },
      (client) => client.query<{ key_version: number; status: string }>(
        "SELECT key_version, status FROM patent.matter_dek_shares WHERE matter_id = $1 ORDER BY key_version",
        [dekMatterId],
      ),
    );
    assert.deepEqual(shareCheck.rows, [{ key_version: 1, status: "active" }]);

    // 2. FileSystemKeyCustody persists share_ext across instances and zero-erases on delete
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "patent-fs-custody-test-"));
    try {
      const master = Buffer.alloc(32, 0x42);
      const fsCustodyA = new FileSystemKeyCustody({ dir: tmpDir, masterKey: master });
      const fsCustodyB = new FileSystemKeyCustody({ dir: tmpDir, masterKey: master });
      const sampleTenancy = makeTenancyOperations(pools.web, readIdentity, { now, keyCustody: fsCustodyA });
      const sampleRes = await asUser(inventor, () => sampleTenancy.createSampleMatter());
      assert.equal(sampleRes.status, 201);
      const sampleMatterId = (await json(sampleRes)).matterId;

      const fsCryptoB = makeCryptoOperations(pools.web, readIdentity, { now, keyCustody: fsCustodyB, storage, workos });
      const rot = await asUser(inventor, () => fsCryptoB.rotateMatterKey(sampleMatterId, { reason: "Rotate upload blob DEK" }));
      assert.equal(rot.previousVersion, 1);
      assert.equal(rot.keyVersion, 2);
      assert.equal(rot.reencryptedUploads, 1);

      const blobAfterRot = await withRuntimeRole(
        pools.web,
        { tenantId: state.inventorTenantId, userId: inventor.id, now: clock },
        (client) => client.query<{ key_version: number; encryption_scheme: string; extracted_text: string | null }>(
          "SELECT key_version, encryption_scheme, extracted_text FROM patent.matter_upload_blobs WHERE matter_id = $1",
          [sampleMatterId],
        ),
      );
      assert.equal(blobAfterRot.rows.length, 1);
      assert.equal(blobAfterRot.rows[0].key_version, 2);
      assert.equal(blobAfterRot.rows[0].encryption_scheme, "matter_dek_v1");
      assert.equal(blobAfterRot.rows[0].extracted_text, null);

      // Zero-erase removes external share file and blocks decryption
      await fsCustodyB.deleteAllExternalShares(sampleMatterId);
      assert.equal(await fsCustodyA.getExternalShare(sampleMatterId, 2), null);
      assert.deepEqual(fs.readdirSync(tmpDir), []);
      fsCryptoB.dispose();
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // 3. getDefaultKeyCustody fails closed outside local dev or under production flags
    const saved = {
      PATENT_ALLOW_LOCAL_DB: process.env.PATENT_ALLOW_LOCAL_DB,
      NODE_ENV: process.env.NODE_ENV,
      VERCEL: process.env.VERCEL,
      RENDER: process.env.RENDER,
      PATENT_KEY_CUSTODY_ENDPOINT: process.env.PATENT_KEY_CUSTODY_ENDPOINT,
    };
    const restoreEnv = () => {
      for (const [k, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[k];
        else process.env[k] = v;
      }
    };
    try {
      delete process.env.PATENT_KEY_CUSTODY_ENDPOINT;
      delete process.env.PATENT_ALLOW_LOCAL_DB;
      assert.throws(() => getDefaultKeyCustody(), (err: unknown) => err instanceof CryptoError && err.message === "external_key_custody_required");

      process.env.PATENT_ALLOW_LOCAL_DB = "1";
      (process.env as Record<string, string | undefined>).NODE_ENV = "production";
      assert.throws(() => getDefaultKeyCustody(), (err: unknown) => err instanceof CryptoError && err.message === "external_key_custody_required");

      (process.env as Record<string, string | undefined>).NODE_ENV = "test";
      process.env.VERCEL = "1";
      assert.throws(() => getDefaultKeyCustody(), (err: unknown) => err instanceof CryptoError && err.message === "external_key_custody_required");

      delete process.env.VERCEL;
      process.env.RENDER = "true";
      assert.throws(() => getDefaultKeyCustody(), (err: unknown) => err instanceof CryptoError && err.message === "external_key_custody_required");
    } finally {
      restoreEnv();
    }
  });
});
