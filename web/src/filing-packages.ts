import type { Pool, PoolClient } from "pg";
import type { ReadIdentity } from "./access";
import {
  failure,
  isNonEmptyText,
  isUuid,
  provisionContext,
  recordAudit,
  reply,
  withTenantContext,
} from "./tenancy";

export const filingPackageStatuses = [
  "blocked",
  "draft",
  "ready_for_human_signature",
  "ready_for_human_filing",
  "filed",
  "superseded",
] as const;
export type FilingPackageStatus = (typeof filingPackageStatuses)[number];

export const filingPackageAdapterVersion = "tier1-package-adapters-v1";
export const filingPackageRuleVersion = "tier1-filing-rules-2026-01";
export const filingPackageFeeScheduleVersion = "in-first-schedule-2026-07-31+us-2026-11-01";

export const prohibitedPackageActions = [
  "sign",
  "auto_sign",
  "auto_signature",
  "s_signature",
  "insert_s_signature",
  "dsc",
  "insert_dsc",
  "esign",
  "insert_esign",
  "auto_file",
  "automated_filing",
  "submit_filing",
  "office_submission",
  "pay_fee",
] as const;

export function isProhibitedPackageAction(action: string): boolean {
  return (prohibitedPackageActions as readonly string[]).includes(action);
}

const allowedTransitions: Record<FilingPackageStatus, readonly FilingPackageStatus[]> = {
  blocked: ["draft", "superseded"],
  draft: ["ready_for_human_signature", "superseded"],
  ready_for_human_signature: ["ready_for_human_filing", "superseded"],
  ready_for_human_filing: ["filed", "superseded"],
  filed: ["superseded"],
  superseded: [],
};

const artifactNamePattern = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;

export function isArtifactName(value: unknown): value is string {
  return typeof value === "string" && artifactNamePattern.test(value) && !value.includes("..") && !value.startsWith("/");
}

export const privateNoStoreHeaders = { "cache-control": "private, no-store" } as const;

export type FilingPackageOptions = { now?: () => Date };

type PackageRow = {
  package_id: string;
  tenant_id: string;
  matter_id: string;
  created_by_user_id: string;
  jurisdiction: "IN" | "US";
  filing_kind: "IN_PROVISIONAL" | "IN_COMPLETE" | "US_PROVISIONAL" | "US_UTILITY";
  status: FilingPackageStatus;
  status_changed_at: Date | string;
  created_at: Date | string;
  updated_at: Date | string;
  ir_revision_hash: string;
  parent_ir_revision_hash: string | null;
  adapter_version: string;
  rule_version: string;
  fee_schedule_version: string;
  gate_snapshot: Record<string, unknown>;
  entity_snapshot: Record<string, unknown>;
  manifest: Record<string, unknown>;
  manifest_sha256: string;
  deadline_schedule: Record<string, unknown>;
  superseded_by: string | null;
  invalidation_reason: string | null;
  human_attested_by: string | null;
  human_attested_at: Date | string | null;
};

const packageColumns = `package_id, tenant_id, matter_id, created_by_user_id, jurisdiction, filing_kind,
  status, status_changed_at, created_at, updated_at, ir_revision_hash, parent_ir_revision_hash,
  adapter_version, rule_version, fee_schedule_version, gate_snapshot, entity_snapshot, manifest,
  manifest_sha256, deadline_schedule, superseded_by, invalidation_reason, human_attested_by,
  human_attested_at`;

function iso(value: Date | string | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapPackage(row: PackageRow) {
  return {
    packageId: row.package_id,
    tenantId: row.tenant_id,
    matterId: row.matter_id,
    createdByUserId: row.created_by_user_id,
    jurisdiction: row.jurisdiction,
    filingKind: row.filing_kind,
    status: row.status,
    statusChangedAt: iso(row.status_changed_at),
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
    irRevisionHash: row.ir_revision_hash,
    parentIrRevisionHash: row.parent_ir_revision_hash,
    adapterVersion: row.adapter_version,
    ruleVersion: row.rule_version,
    feeScheduleVersion: row.fee_schedule_version,
    gateSnapshot: row.gate_snapshot,
    entitySnapshot: row.entity_snapshot,
    manifest: row.manifest,
    manifestSha256: row.manifest_sha256,
    deadlineSchedule: row.deadline_schedule,
    supersededBy: row.superseded_by,
    invalidationReason: row.invalidation_reason,
    humanAttestedBy: row.human_attested_by,
    humanAttestedAt: iso(row.human_attested_at),
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asBody(input: unknown): Record<string, unknown> {
  return isRecord(input) ? input : {};
}

const sqlErrorMap: Record<string, [number, string]> = {
  filing_package_immutable: [409, "The filing package manifest is immutable."],
  invalid_package_transition: [409, "That lifecycle transition is not permitted."],
  human_attestation_required: [422, "A human-attested filer is required to mark a package filed."],
  package_not_found: [404, "Filing package not found."],
  tenant_context_required: [401, "Sign in to continue."],
  forbidden: [403, "You do not have permission for this action."],
  filing_package_not_found: [404, "Filing package not found."],
};

/** A generated package is only current while its exact reviewed source stays current. */
async function packageSourceIsCurrent(client: PoolClient, pkg: PackageRow): Promise<boolean> {
  const source = pkg.gate_snapshot;
  const result = await client.query<{
    spec_revision_id: string; content_hash: string; claim_revision_id: string;
    latest_claim_id: string | null; latest_claim_frozen: boolean | null;
    compliance_status: string | null; last_evaluated_at: Date | string | null;
    verification_status: string | null; spec_hash: string | null;
  }>(
    `SELECT spec.spec_revision_id, spec.content_hash, spec.claim_revision_id,
            claim.revision_id AS latest_claim_id, claim.is_frozen AS latest_claim_frozen,
            gate.status AS compliance_status, gate.last_evaluated_at,
            verify.status AS verification_status, verify.spec_hash
       FROM patent.spec_revisions spec
       LEFT JOIN LATERAL (
         SELECT revision_id, is_frozen FROM patent.claim_revisions
          WHERE matter_id = spec.matter_id AND tenant_id = spec.tenant_id
          ORDER BY revision_number DESC LIMIT 1
       ) claim ON true
       LEFT JOIN patent.compliance_gates gate ON gate.matter_id = spec.matter_id
       LEFT JOIN LATERAL (
         SELECT vr.status, rnd.spec_hash FROM patent.verification_runs vr
         LEFT JOIN patent.verification_rounds rnd ON rnd.run_id = vr.run_id AND rnd.round_no = vr.current_round
          WHERE vr.spec_revision_id = spec.spec_revision_id
          ORDER BY vr.created_at DESC, vr.updated_at DESC LIMIT 1
       ) verify ON true
      WHERE spec.matter_id = $1 AND spec.tenant_id = $2
      ORDER BY spec.created_seq DESC LIMIT 1`,
    [pkg.matter_id, pkg.tenant_id],
  );
  const latest = result.rows[0];
  if (!latest) return !source.sourceSpecRevisionId; // legacy package with no studio specification
  const proofExpiry = pkg.entity_snapshot.proofExpiresAt;
  if (typeof proofExpiry === "string" && new Date(proofExpiry).getTime() <= Date.now()) return false;
  return source.sourceSpecRevisionId === latest.spec_revision_id &&
    source.sourceSpecHash === latest.content_hash &&
    source.sourceClaimRevisionId === latest.claim_revision_id &&
    latest.latest_claim_id === latest.claim_revision_id && latest.latest_claim_frozen === true &&
    latest.compliance_status === "cleared" &&
    typeof source.sourceComplianceEvaluatedAt === "string" &&
    new Date(source.sourceComplianceEvaluatedAt).getTime() === new Date(latest.last_evaluated_at ?? 0).getTime() &&
    latest.verification_status === "passed" && latest.spec_hash === latest.content_hash;
}

function sqlFailure(error: unknown, label: string): Response {
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  const mapped = sqlErrorMap[message];
  if (mapped) return failure(mapped[0], mapped[1]);
  process.stderr.write(`${label}\n`);
  return failure(503, "Filing packages are temporarily unavailable.");
}

export function packageDownloadHeaders(name: string, mimeType: string, byteLength: number): Record<string, string> {
  const safe = name.replace(/[^A-Za-z0-9._-]/g, "_");
  return {
    "cache-control": "private, no-store",
    "content-type": mimeType,
    "content-disposition": `attachment; filename="${safe}"`,
    "content-length": String(byteLength),
    "x-content-type-options": "nosniff",
  };
}

export function makeFilingPackageOperations(pool: Pool, readIdentity: ReadIdentity, options: FilingPackageOptions = {}) {
  const now = options.now ?? (() => new Date());

  async function actorContext(): Promise<{ ok: true; context: Awaited<ReturnType<typeof provisionContext>> } | { ok: false; response: Response }> {
    let identity;
    try {
      identity = await readIdentity();
    } catch {
      return { ok: false, response: failure(503, "Filing packages are temporarily unavailable.") };
    }
    if (!identity) return { ok: false, response: failure(401, "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true) return { ok: false, response: failure(403, "Verify your email to continue.") };
    if (typeof identity.id !== "string" || identity.id.trim().length === 0) {
      return { ok: false, response: failure(403, "Verify your email to continue.") };
    }
    const verified = { ...identity, id: identity.id };
    try {
      const context = await provisionContext(pool, verified, now());
      return { ok: true, context };
    } catch (error) {
      return { ok: false, response: sqlFailure(error, "web.filing_package_provision_failed") };
    }
  }

  async function queryPackages(client: PoolClient, matterId: string): Promise<PackageRow[]> {
    const result = await client.query<PackageRow>(
      `SELECT ${packageColumns} FROM patent.filing_packages
        WHERE matter_id = $1 ORDER BY created_at DESC, package_id DESC`,
      [matterId],
    );
    return result.rows;
  }

  return {
    async list(matterId: string): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      const { context } = actor;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      try {
        const rows = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          return queryPackages(client, matterId);
        });
        return reply(rows.map(mapPackage), 200);
      } catch (error) {
        return sqlFailure(error, "web.filing_packages_list_failed");
      }
    },

    async get(packageId: string): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      const { context } = actor;
      if (!isUuid(packageId)) return failure(404, "Filing package not found.");
      try {
        const row = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const result = await client.query<PackageRow>(
            `SELECT ${packageColumns} FROM patent.filing_packages WHERE package_id = $1`,
            [packageId],
          );
          return result.rows[0] ?? null;
        });
        return row ? reply(mapPackage(row), 200) : failure(404, "Filing package not found.");
      } catch (error) {
        return sqlFailure(error, "web.filing_package_get_failed");
      }
    },

    async deadlineSchedule(packageId: string): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      const { context } = actor;
      if (!isUuid(packageId)) return failure(404, "Filing package not found.");
      try {
        const schedule = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const result = await client.query<{ deadline_schedule: Record<string, unknown> }>(
            "SELECT deadline_schedule FROM patent.filing_packages WHERE package_id = $1",
            [packageId],
          );
          return result.rows[0]?.deadline_schedule ?? null;
        });
        return schedule ? reply({ ...schedule, readOnly: true }, 200) : failure(404, "Filing package not found.");
      } catch (error) {
        return sqlFailure(error, "web.filing_package_deadline_failed");
      }
    },

    async transition(packageId: string, input: unknown): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      const { context } = actor;
      if (!isUuid(packageId)) return failure(404, "Filing package not found.");
      const body = asBody(input);
      const toStatus = body.status;
      if (typeof toStatus !== "string" || !(filingPackageStatuses as readonly string[]).includes(toStatus)) {
        return failure(422, "Provide a valid filing package status.");
      }
      const target = toStatus as FilingPackageStatus;
      const at = now();
      let humanAttestedBy: string | null = null;
      if (target === "filed") {
        if (body.humanAttestedBy !== undefined && body.humanAttestedBy !== null) {
          if (!isNonEmptyText(body.humanAttestedBy, 200)) return failure(422, "Provide the human filer attestation name.");
          humanAttestedBy = body.humanAttestedBy.trim();
        } else if (body.humanAttested === true) {
          humanAttestedBy = context.userId;
        }
        if (!humanAttestedBy || body.confirmHumanSignature !== true) {
          return failure(422, "Human signature confirmation and attestation are required before marking filed.");
        }
        if (isProhibitedPackageAction(humanAttestedBy) || /(?<!\w)\/[A-Za-z][A-Za-z0-9 .,'-]{1,60}\/(?!\w)/.test(humanAttestedBy)) {
          return failure(422, "Automated signatures are blocked; a human personally signs and files.");
        }
      }
      const reason = isNonEmptyText(body.reason, 500) ? body.reason.trim() : null;
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const currentResult = await client.query<PackageRow>(
            `SELECT ${packageColumns} FROM patent.filing_packages WHERE package_id = $1 FOR UPDATE`,
            [packageId],
          );
          const current = currentResult.rows[0];
          if (!current) return failure(404, "Filing package not found.");
          if (target !== "superseded" && !(await packageSourceIsCurrent(client, current))) {
            return failure(409, "The reviewed source has changed. Generate a new filing package.");
          }
          if (!allowedTransitions[current.status].includes(target)) {
            return failure(409, "That lifecycle transition is not permitted.");
          }
          if (target === "filed") {
            await client.query(
              `UPDATE patent.filing_packages
                  SET status = $1, status_changed_at = $2, updated_at = $2,
                      human_attested_by = $3, human_attested_at = $2
                WHERE package_id = $4`,
              [target, at.toISOString(), humanAttestedBy, packageId],
            );
          } else {
            await client.query(
              `UPDATE patent.filing_packages
                  SET status = $1, status_changed_at = $2, updated_at = $2
                WHERE package_id = $3`,
              [target, at.toISOString(), packageId],
            );
          }
          await client.query(
            `INSERT INTO patent.package_lifecycle_events
               (package_id, tenant_id, matter_id, from_status, to_status, actor_user_id, reason, details, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              packageId,
              current.tenant_id,
              current.matter_id,
              current.status,
              target,
              context.userId,
              reason,
              JSON.stringify(target === "filed" ? { humanAttestedBy } : {}),
              at.toISOString(),
            ],
          );
          await recordAudit(client, {
            tenantId: current.tenant_id,
            matterId: current.matter_id,
            actorUserId: context.userId,
            eventType: "filing_package_transitioned",
            subjectId: packageId,
            reason,
            details: { fromStatus: current.status, toStatus: target },
            createdAt: at,
          });
          const updated = await client.query<PackageRow>(
            `SELECT ${packageColumns} FROM patent.filing_packages WHERE package_id = $1`,
            [packageId],
          );
          return reply(mapPackage(updated.rows[0]), 200);
        });
      } catch (error) {
        return sqlFailure(error, "web.filing_package_transition_failed");
      }
    },

    async invalidateStale(matterId: string, input: unknown): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      const { context } = actor;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = asBody(input);
      const versions = body.versions;
      const gateSnapshot = body.gateSnapshot;
      const entitySnapshot = body.entitySnapshot;
      if (!isRecord(versions) || !isRecord(gateSnapshot) || !isRecord(entitySnapshot)) {
        return failure(422, "Provide current versions, gate snapshot and entity snapshot.");
      }
      const at = now();
      try {
        const invalidated = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<{ package_id: string; reason: string }>(
            "SELECT package_id, reason FROM patent.invalidate_stale_filing_packages($1, $2, $3, $4, $5)",
            [matterId, JSON.stringify(versions), JSON.stringify(gateSnapshot), JSON.stringify(entitySnapshot), at.toISOString()],
          );
          return result.rows.map((row) => ({ packageId: row.package_id, reason: row.reason }));
        });
        return reply({ invalidated }, 200);
      } catch (error) {
        return sqlFailure(error, "web.filing_package_invalidate_failed");
      }
    },

    async download(packageId: string, name: string, current?: unknown): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      const { context } = actor;
      if (!isUuid(packageId) || !isArtifactName(name)) {
        return failure(404, "Filing package artifact not found.");
      }
      const at = now();
      const body = asBody(current);
      let invalidateInput: { matterId: string; versions: Record<string, unknown>; gate: Record<string, unknown>; entity: Record<string, unknown> } | null = null;
      if (isRecord(body.versions) && isRecord(body.gateSnapshot) && isRecord(body.entitySnapshot)) {
        invalidateInput = {
          matterId: typeof body.matterId === "string" ? body.matterId : "",
          versions: body.versions,
          gate: body.gateSnapshot,
          entity: body.entitySnapshot,
        };
      }
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const packageResult = await client.query<PackageRow>(
            `SELECT ${packageColumns} FROM patent.filing_packages WHERE package_id = $1`,
            [packageId],
          );
          const pkg = packageResult.rows[0];
          if (!pkg) return failure(404, "Filing package artifact not found.");
          if (!(await packageSourceIsCurrent(client, pkg))) {
            return failure(409, "The reviewed source has changed. Generate a new filing package.");
          }
          if (invalidateInput) {
            const matterId = invalidateInput.matterId || pkg.matter_id;
            if (isUuid(matterId)) {
              await client.query(
                "SELECT * FROM patent.invalidate_stale_filing_packages($1, $2, $3, $4, $5)",
                [matterId, JSON.stringify(invalidateInput.versions), JSON.stringify(invalidateInput.gate), JSON.stringify(invalidateInput.entity), at.toISOString()],
              );
            }
          }
          const refreshed = await client.query<{ status: FilingPackageStatus; superseded_by: string | null; invalidation_reason: string | null }>(
            "SELECT status, superseded_by, invalidation_reason FROM patent.filing_packages WHERE package_id = $1",
            [packageId],
          );
          const status = refreshed.rows[0];
          if (!status) return failure(404, "Filing package artifact not found.");
          if (status.status === "superseded") {
            return Response.json(
              { error: "This filing package is stale or superseded and cannot be downloaded as current.", reason: status.invalidation_reason },
              { status: 409, headers: privateNoStoreHeaders },
            );
          }
          const artifact = await client.query<{
            name: string;
            mime_type: string;
            content: Buffer;
            content_sha256: string;
            byte_size: number;
          }>(
            `SELECT name, mime_type, content, content_sha256, byte_size
               FROM patent.package_artifacts
              WHERE package_id = $1 AND name = $2`,
            [packageId, name],
          );
          const found = artifact.rows[0];
          if (!found) return failure(404, "Filing package artifact not found.");
          return new Response(new Uint8Array(found.content), {
            status: 200,
            headers: packageDownloadHeaders(found.name, found.mime_type, found.byte_size),
          });
        });
      } catch (error) {
        return sqlFailure(error, "web.filing_package_download_failed");
      }
    },

    async requestAction(packageId: string, input: unknown): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      const { context } = actor;
      if (!isUuid(packageId)) return failure(404, "Filing package not found.");
      const body = asBody(input);
      const action = typeof body.action === "string" ? body.action.trim() : "";
      if (!action) return failure(422, "Provide an action.");
      if (isProhibitedPackageAction(action)) {
        return Response.json(
          {
            error: "Automated signatures, /Name/ S-signatures, DSC/e-Sign insertion and automated filing are permanently blocked.",
            code: "SIGNATURE_BOUNDARY_VIOLATION",
          },
          { status: 403, headers: privateNoStoreHeaders },
        );
      }
      if (action !== "review" && action !== "download" && action !== "human_sign") {
        return failure(422, "Unsupported filing package action.");
      }
      if (action === "human_sign") {
        return reply(
          {
            allowed: false,
            humanActionRequired: true,
            code: "SIGNATURE_BOUNDARY_VIOLATION",
            message: "The named human must personally sign on the official form; software cannot insert a signature.",
            packageId,
            actorUserId: context.userId,
          },
          200,
        );
      }
      return reply({ allowed: true, action, packageId, actorUserId: context.userId }, 200);
    },
  };
}
