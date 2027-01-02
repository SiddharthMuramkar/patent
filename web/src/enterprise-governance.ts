import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import {
  isNonEmptyText,
  isUuid,
  provisionContext,
  requireVerifiedIdentity,
  withTenantContext,
} from "./tenancy";

export const enterpriseFlags = [
  "sso_scim", "private_link", "byo_kms_s3_cmek", "siem_streaming", "enterprise_sla", "custom_dpa",
] as const;
export type EnterpriseFlag = (typeof enterpriseFlags)[number];

export const platformRoles = [
  "compliance_lead", "cto", "security_lead", "platform_admin",
] as const;
export type PlatformRole = (typeof platformRoles)[number];

export type EnterpriseIdentity = UserIdentity & {
  platformRole?: PlatformRole | PlatformRole[];
  platformRoles?: PlatformRole[];
};

export type ComplianceEvaluation = {
  valid: boolean;
  errorCode: "CER_MISSING" | "CER_EXPIRED" | "EVIDENCE_INVALID" | null;
  cerId: string | null;
  expiresAt: string | null;
  remediationWindowEndsAt: string | null;
  evidenceErrors: string[];
};

export type GateEvaluation = Omit<ComplianceEvaluation, "errorCode"> & {
  allowed: boolean;
  flag: EnterpriseFlag;
  errorCode: "CER_MISSING" | "CER_EXPIRED" | "EVIDENCE_INVALID" | "ENTITLEMENT_REQUIRED" | null;
  entitlementEnabled: boolean;
  overrideId: string | null;
};

const requiredEvidenceCodes = [
  "pen_test_annual",
  "pen_test_critical_retest",
  "pen_test_high_retest",
  "cyber_e_and_o",
  "tech_e_and_o",
] as const;

const forbiddenKeys = new Set([
  "title", "matter_title", "invention_title", "claim", "claims", "claim_text", "description",
  "invention", "party_name", "client_name", "customer_name", "inventor_name", "contract_text",
  "summary", "body", "text", "content", "email_body", "notes", "raw_text", "filename",
]);
const sha256Pattern = /^[0-9a-f]{64}$/;

export function isContentFree(value: unknown): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "number") return true;
  if (typeof value === "string") return value.length <= 500;
  if (Array.isArray(value)) return value.every(isContentFree);
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (forbiddenKeys.has(key.toLowerCase())) return false;
      if (!isContentFree(child)) return false;
    }
    return true;
  }
  return false;
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function addMonthsDate(date: Date, months: number): Date {
  const year = date.getUTCFullYear();
  const month = date.getUTCMonth();
  const day = date.getUTCDate();
  const target = new Date(Date.UTC(year, month + months, 1, date.getUTCHours(), date.getUTCMinutes(), date.getUTCSeconds()));
  const lastDay = new Date(Date.UTC(target.getUTCFullYear(), target.getUTCMonth() + 1, 0)).getUTCDate();
  target.setUTCDate(Math.min(day, lastDay));
  return target;
}

function parseTime(value: unknown): Date | null {
  if (typeof value !== "string" && typeof value !== "number" && !(value instanceof Date)) return null;
  const date = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  return new Date(value as string | Date).toISOString();
}

type CerRow = {
  cer_id: string;
  schema_version: string;
  scope_tenant_id: string | null;
  version_seq: number;
  supersedes_cer_id: string | null;
  body: Record<string, unknown>;
  compliance_lead_user_id: string;
  compliance_lead_signature_hash: string;
  compliance_lead_signed_at: string | Date;
  cto_user_id: string;
  cto_signature_hash: string;
  cto_signed_at: string | Date;
  issued_at: string | Date;
  expires_at: string | Date;
  created_at: string | Date;
};

function validateEvidenceItems(body: Record<string, unknown>, now: Date): string[] {
  const errors: string[] = [];
  if (!isContentFree(body)) errors.push("content_not_allowed");
  const items = Array.isArray(body.items) ? body.items : null;
  if (!items || items.length === 0) {
    errors.push("evidence_items_required");
    return errors;
  }
  const codes = new Set<string>();
  for (const item of items) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      errors.push("evidence_item_invalid");
      continue;
    }
    const record = item as Record<string, unknown>;
    for (const key of Object.keys(record)) {
      if (!["code", "evidenceId", "evidenceHash", "validUntil", "issuerCode"].includes(key)) {
        errors.push("evidence_item_field_not_allowed");
      }
    }
    if (typeof record.code !== "string" || !/^[a-z0-9_.]{3,60}$/.test(record.code)) {
      errors.push("evidence_code_invalid");
      continue;
    }
    codes.add(record.code);
    if (!isNonEmptyText(record.evidenceId, 120)) errors.push("evidence_id_required");
    if (typeof record.evidenceHash !== "string" || !sha256Pattern.test(record.evidenceHash)) {
      errors.push("evidence_hash_invalid");
    }
    const validUntil = parseTime(record.validUntil);
    if (!validUntil) errors.push("evidence_valid_until_invalid");
    else if (validUntil.getTime() <= now.getTime()) errors.push("evidence_expired");
    if (record.issuerCode !== undefined && (typeof record.issuerCode !== "string" || record.issuerCode.length > 80)) {
      errors.push("evidence_issuer_invalid");
    }
  }
  if (!codes.has("soc2_type_i") && !codes.has("soc2_type_ii")) errors.push("soc2_evidence_required");
  for (const code of requiredEvidenceCodes) {
    if (!codes.has(code)) errors.push(`${code}_required`);
  }
  return errors;
}

function earliestEvidenceExpiry(body: Record<string, unknown>): Date | null {
  const items = Array.isArray(body.items) ? body.items : [];
  let earliest: Date | null = null;
  for (const item of items) {
    if (typeof item !== "object" || item === null) continue;
    const validUntil = parseTime((item as Record<string, unknown>).validUntil);
    if (validUntil && (!earliest || validUntil.getTime() < earliest.getTime())) earliest = validUntil;
  }
  return earliest;
}

async function latestLeafCer(client: PoolClient, scopeTenantId: string | null): Promise<CerRow | null> {
  const res = scopeTenantId
    ? await client.query<CerRow>(
        `SELECT * FROM patent.compliance_evidence_records c
          WHERE c.scope_tenant_id = $1
            AND NOT EXISTS (SELECT 1 FROM patent.compliance_evidence_records child WHERE child.supersedes_cer_id = c.cer_id)
          ORDER BY c.version_seq DESC, c.created_at DESC LIMIT 1`,
        [scopeTenantId],
      )
    : await client.query<CerRow>(
        `SELECT * FROM patent.compliance_evidence_records c
          WHERE c.scope_tenant_id IS NULL
            AND NOT EXISTS (SELECT 1 FROM patent.compliance_evidence_records child WHERE child.supersedes_cer_id = c.cer_id)
          ORDER BY c.version_seq DESC, c.created_at DESC LIMIT 1`,
      );
  return res.rows[0] ?? null;
}

export async function evaluateComplianceEvidenceForTenant(
  pool: Pool,
  tenantId: string | null,
  now: Date,
): Promise<ComplianceEvaluation> {
  const client = await pool.connect();
  try {
    let cer: CerRow | null = null;
    if (tenantId) cer = await latestLeafCer(client, tenantId);
    if (!cer) cer = await latestLeafCer(client, null);
    if (!cer) {
      return {
        valid: false, errorCode: "CER_MISSING", cerId: null, expiresAt: null,
        remediationWindowEndsAt: null, evidenceErrors: [],
      };
    }
    const expiresAt = new Date(cer.expires_at);
    if (expiresAt.getTime() <= now.getTime()) {
      return {
        valid: false, errorCode: "CER_EXPIRED", cerId: cer.cer_id, expiresAt: expiresAt.toISOString(),
        remediationWindowEndsAt: new Date(expiresAt.getTime() + 30 * 86_400_000).toISOString(),
        evidenceErrors: [],
      };
    }
    const errors: string[] = [];
    if (cer.schema_version !== "compliance_evidence_record.v1") errors.push("schema_version_invalid");
    if (cer.compliance_lead_user_id === cer.cto_user_id) errors.push("dual_signature_distinct_required");
    if (!sha256Pattern.test(cer.compliance_lead_signature_hash)) errors.push("compliance_lead_signature_invalid");
    if (!sha256Pattern.test(cer.cto_signature_hash)) errors.push("cto_signature_invalid");
    const issuedAt = new Date(cer.issued_at);
    if (expiresAt.getTime() <= issuedAt.getTime() || expiresAt.getTime() > addMonthsDate(issuedAt, 12).getTime()) {
      errors.push("cer_validity_exceeds_12_months");
    }
    const evidence = validateEvidenceItems(cer.body, now);
    errors.push(...evidence);
    if (errors.length > 0) {
      return {
        valid: false, errorCode: "EVIDENCE_INVALID", cerId: cer.cer_id, expiresAt: expiresAt.toISOString(),
        remediationWindowEndsAt: new Date(now.getTime() + 30 * 86_400_000).toISOString(),
        evidenceErrors: [...new Set(errors)],
      };
    }
    return {
      valid: true, errorCode: null, cerId: cer.cer_id, expiresAt: expiresAt.toISOString(),
      remediationWindowEndsAt: null, evidenceErrors: [],
    };
  } finally {
    client.release();
  }
}

async function activeOverride(
  client: PoolClient,
  tenantId: string,
  flag: EnterpriseFlag,
  now: Date,
): Promise<{ overrideId: string; expiresAt: string } | null> {
  const res = await client.query<{ override_id: string; expires_at: string | Date; event_type: string; actor_user_id: string }>(
    `SELECT override_id, event_type, actor_user_id, expires_at
       FROM patent.enterprise_gate_override_actions
      WHERE tenant_id = $1 AND flag = $2 AND expires_at > $3
      ORDER BY created_at DESC`,
    [tenantId, flag, now.toISOString()],
  );
  const grouped = new Map<string, Array<{ event_type: string; actor_user_id: string; expires_at: string | Date }>>();
  for (const row of res.rows) {
    const list = grouped.get(row.override_id) ?? [];
    list.push(row);
    grouped.set(row.override_id, list);
  }
  for (const [overrideId, actions] of grouped) {
    const requested = actions.find((action) => action.event_type === "requested");
    const approved = actions.find((action) => action.event_type === "approved");
    const revoked = actions.find((action) => action.event_type === "revoked");
    if (!requested || !approved || revoked) continue;
    if (requested.actor_user_id === approved.actor_user_id) continue;
    return { overrideId, expiresAt: new Date(approved.expires_at).toISOString() };
  }
  return null;
}

/**
 * Evaluate the active Compliance Evidence Record, tenant entitlement and dual-approved
 * manual override. Fail-closed. Safe to call from other enterprise modules.
 */
export async function checkEnterpriseGate(
  pool: Pool,
  tenantId: string,
  flag: EnterpriseFlag,
  now: Date,
): Promise<GateEvaluation> {
  if (!enterpriseFlags.includes(flag)) {
    return {
      valid: false, errorCode: "ENTITLEMENT_REQUIRED", allowed: false, flag,
      cerId: null, expiresAt: null, remediationWindowEndsAt: null, evidenceErrors: [],
      entitlementEnabled: false, overrideId: null,
    };
  }
  const cer = await evaluateComplianceEvidenceForTenant(pool, tenantId, now);
  const client = await pool.connect();
  let entitlementEnabled = false;
  let override: { overrideId: string; expiresAt: string } | null = null;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await client.query(
      "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', 'system', true), set_config('app.now', $2, true)",
      [tenantId, now.toISOString()],
    );
    const ent = await client.query<{ flags: Record<string, unknown> }>(
      "SELECT flags FROM patent.enterprise_entitlements WHERE tenant_id = $1",
      [tenantId],
    );
    entitlementEnabled = ent.rows[0]?.flags?.[flag] === true;
    if (!cer.valid) override = await activeOverride(client, tenantId, flag, now);
    await client.query("COMMIT");
  } catch (error) {
    try {
      await client.query("ROLLBACK");
    } catch {
      // ignore rollback failure
    }
    throw error;
  } finally {
    client.release();
  }
  if (!cer.valid && !override) {
    return { ...cer, allowed: false, flag, entitlementEnabled, overrideId: null };
  }
  if (!entitlementEnabled) {
    return {
      ...cer, allowed: false, flag, errorCode: "ENTITLEMENT_REQUIRED", entitlementEnabled,
      overrideId: override?.overrideId ?? null,
    };
  }
  return {
    ...cer, allowed: true, flag, errorCode: null, entitlementEnabled,
    overrideId: override?.overrideId ?? null,
  };
}

export type EnterpriseGovernanceOptions = {
  now?: () => Date;
  operatorPool?: Pool;
  platformRoles?: (identity: EnterpriseIdentity) => PlatformRole[];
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

function rolesFromIdentity(
  identity: EnterpriseIdentity,
  resolver?: (identity: EnterpriseIdentity) => PlatformRole[],
): PlatformRole[] {
  const roles = new Set<PlatformRole>();
  if (resolver) {
    for (const role of resolver(identity)) if (platformRoles.includes(role)) roles.add(role);
  }
  if (Array.isArray(identity.platformRoles)) {
    for (const role of identity.platformRoles) if (platformRoles.includes(role)) roles.add(role);
  }
  if (typeof identity.platformRole === "string" && platformRoles.includes(identity.platformRole as PlatformRole)) {
    roles.add(identity.platformRole as PlatformRole);
  } else if (Array.isArray(identity.platformRole)) {
    for (const role of identity.platformRole) if (platformRoles.includes(role)) roles.add(role);
  }
  return [...roles];
}

export function makeEnterpriseGovernanceOperations(
  pool: Pool,
  readIdentity: ReadIdentity,
  options: EnterpriseGovernanceOptions = {},
) {
  const now = options.now ?? (() => new Date());
  const operatorPool = options.operatorPool ?? pool;

  type Actor = {
    tenantId: string;
    tenantKind: "personal" | "firm";
    userId: string;
    orgRole: string;
    platformRoles: PlatformRole[];
  };

  async function getActor(): Promise<Actor | null> {
    let identity: EnterpriseIdentity | null;
    try {
      identity = (await readIdentity()) as EnterpriseIdentity | null;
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
      platformRoles: rolesFromIdentity(identity, options.platformRoles),
    };
  }

  async function requireActor(): Promise<Actor> {
    const actor = await getActor();
    if (!actor) throw new EnterpriseError(401, "authentication_required");
    return actor;
  }

  async function recordGovernanceAudit(
    client: PoolClient,
    input: { tenantId: string | null; actorUserId: string; eventType: string; subjectId?: string | null; details?: Record<string, unknown>; at: Date },
  ) {
    await client.query(
      `INSERT INTO patent.enterprise_governance_audit
         (audit_id, tenant_id, actor_user_id, event_type, subject_id, details, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7)`,
      [
        randomUUID(), input.tenantId, input.actorUserId, input.eventType, input.subjectId ?? null,
        JSON.stringify(input.details ?? {}), input.at.toISOString(),
      ],
    );
  }

  async function withActorContext<T>(
    actor: Actor,
    run: (client: PoolClient) => Promise<T>,
  ): Promise<T> {
    return withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: now() }, run);
  }

  return {
    async proposeComplianceEvidenceRecord(input: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        if (!actor.platformRoles.includes("compliance_lead")) {
          return failure(403, "compliance_lead_required");
        }
        const body = isRecord(input) ? input : {};
        const itemsInput = body.items;
        if (!Array.isArray(itemsInput) || itemsInput.length === 0) return failure(422, "EVIDENCE_INVALID", { detail: "evidence_items_required" });
        const items: Array<Record<string, unknown>> = [];
        for (const item of itemsInput) {
          if (!isRecord(item)) return failure(422, "EVIDENCE_INVALID", { detail: "evidence_item_invalid" });
          const clean: Record<string, unknown> = {};
          for (const [key, value] of Object.entries(item)) {
            if (!["code", "evidenceId", "evidenceHash", "validUntil", "issuerCode"].includes(key)) {
              return failure(422, "EVIDENCE_INVALID", { detail: "evidence_item_field_not_allowed" });
            }
            clean[key] = value;
          }
          items.push(clean);
        }
        if (!isContentFree(items)) return failure(422, "EVIDENCE_INVALID", { detail: "content_not_allowed" });
        const at = now();
        const issuedAt = body.issuedAt !== undefined ? parseTime(body.issuedAt) : at;
        if (!issuedAt) return failure(422, "EVIDENCE_INVALID", { detail: "issued_at_invalid" });
        let supersedesCerId: string | null = null;
        if (body.supersedesCerId !== undefined && body.supersedesCerId !== null) {
          if (!isUuid(body.supersedesCerId)) return failure(422, "CER_CHAIN_INVALID");
          supersedesCerId = body.supersedesCerId;
        }
        const scopeTenantId = body.scopeTenantId === undefined || body.scopeTenantId === null
          ? null
          : body.scopeTenantId;
        if (scopeTenantId !== null && !isUuid(scopeTenantId)) return failure(422, "scope_tenant_invalid");
        const evidenceBody = { schemaVersion: "compliance_evidence_record.v1", items };
        const provisionalErrors = validateEvidenceItems(evidenceBody, new Date(issuedAt.getTime() - 1));
        // Signing records the evidence snapshot; evaluation later enforces active evidence.
        const formatErrors = provisionalErrors.filter((error) => !error.startsWith("evidence_expired") && !error.endsWith("_required"));
        if (formatErrors.length > 0) {
          return failure(422, "EVIDENCE_INVALID", { details: [...new Set(formatErrors)] });
        }
        const itemEarliest = earliestEvidenceExpiry(evidenceBody);
        if (!itemEarliest) return failure(422, "EVIDENCE_INVALID", { detail: "evidence_valid_until_invalid" });
        const maxExpiry = addMonthsDate(issuedAt, 12);
        let expiresAt = itemEarliest.getTime() < maxExpiry.getTime() ? itemEarliest : maxExpiry;
        if (body.expiresAt !== undefined) {
          const requested = parseTime(body.expiresAt);
          if (!requested || requested.getTime() <= issuedAt.getTime()) {
            return failure(422, "EVIDENCE_INVALID", { detail: "expires_at_invalid" });
          }
          if (requested.getTime() > expiresAt.getTime()) {
            return failure(422, "EVIDENCE_INVALID", { detail: "expires_at_exceeds_item_or_12_month_limit" });
          }
          expiresAt = requested;
        }
        if (expiresAt.getTime() <= issuedAt.getTime()) {
          return failure(422, "EVIDENCE_INVALID", { detail: "expires_at_before_issued_at" });
        }
        const result = await operatorPool.connect().then(async (client) => {
          try {
            await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
            if (supersedesCerId) {
              const chain = await client.query(
                `SELECT c.cer_id, c.scope_tenant_id,
                        EXISTS (SELECT 1 FROM patent.compliance_evidence_records child WHERE child.supersedes_cer_id = c.cer_id) AS has_child
                   FROM patent.compliance_evidence_records c WHERE c.cer_id = $1`,
                [supersedesCerId],
              );
              if (!chain.rows[0] || chain.rows[0].has_child ||
                  (chain.rows[0].scope_tenant_id ?? null) !== scopeTenantId) {
                await client.query("ROLLBACK");
                throw new EnterpriseError(422, "CER_CHAIN_INVALID");
              }
            }
            const draftId = randomUUID();
            const res = await client.query(
              `INSERT INTO patent.compliance_evidence_drafts
                 (draft_id, scope_tenant_id, proposed_by_user_id, proposed_by_role, supersedes_cer_id,
                  body, issued_at, expires_at, status, created_at, updated_at)
               VALUES ($1, $2, $3, 'compliance_lead', $4, $5, $6, $7, 'pending_cto', $8, $8)
               RETURNING *`,
              [
                draftId, scopeTenantId, actor.userId, supersedesCerId, JSON.stringify(evidenceBody),
                issuedAt.toISOString(), expiresAt.toISOString(), at.toISOString(),
              ],
            );
            await recordGovernanceAudit(client, {
              tenantId: scopeTenantId, actorUserId: actor.userId, eventType: "cer_proposed",
              subjectId: draftId, details: { expiresAt: expiresAt.toISOString() }, at,
            });
            await client.query("COMMIT");
            return res.rows[0];
          } catch (error) {
            try {
              await client.query("ROLLBACK");
            } catch {
              // ignore
            }
            throw error;
          } finally {
            client.release();
          }
        });
        return reply({
          draftId: result.draft_id,
          status: result.status,
          proposedByUserId: result.proposed_by_user_id,
          body: result.body,
          issuedAt: new Date(result.issued_at).toISOString(),
          expiresAt: new Date(result.expires_at).toISOString(),
        }, 201);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_propose_cer_failed");
      }
    },

    async countersignComplianceEvidenceRecord(draftId: string, input?: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        if (!actor.platformRoles.includes("cto")) return failure(403, "cto_required");
        if (!isUuid(draftId)) return failure(404, "cer_draft_not_found");
        const body = isRecord(input) ? input : {};
        const at = now();
        const signedAt = body.signedAt !== undefined ? parseTime(body.signedAt) : at;
        if (!signedAt) return failure(422, "signed_at_invalid");
        const result = await operatorPool.connect().then(async (client) => {
          try {
            await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
            const draftRes = await client.query(
              "SELECT * FROM patent.compliance_evidence_drafts WHERE draft_id = $1 FOR UPDATE",
              [draftId],
            );
            const draft = draftRes.rows[0];
            if (!draft) {
              await client.query("ROLLBACK");
              throw new EnterpriseError(404, "cer_draft_not_found");
            }
            if (draft.status !== "pending_cto") {
              await client.query("ROLLBACK");
              throw new EnterpriseError(409, "cer_draft_not_pending");
            }
            if (draft.proposed_by_user_id === actor.userId) {
              await client.query("ROLLBACK");
              throw new EnterpriseError(403, "dual_signature_distinct_required");
            }
            const issuedAt = new Date(draft.issued_at);
            const expiresAt = new Date(draft.expires_at);
            if (expiresAt.getTime() <= issuedAt.getTime() ||
                expiresAt.getTime() > addMonthsDate(issuedAt, 12).getTime()) {
              await client.query("ROLLBACK");
              throw new EnterpriseError(422, "EVIDENCE_INVALID");
            }
            const earliest = earliestEvidenceExpiry(draft.body);
            if (earliest && expiresAt.getTime() > earliest.getTime()) {
              await client.query("ROLLBACK");
              throw new EnterpriseError(422, "EVIDENCE_INVALID");
            }
            const seqRes = await client.query<{ next_seq: number }>(
              `SELECT COALESCE(MAX(version_seq), 0)::int + 1 AS next_seq
                 FROM patent.compliance_evidence_records
                WHERE scope_tenant_id IS NOT DISTINCT FROM $1`,
              [draft.scope_tenant_id],
            );
            const versionSeq = seqRes.rows[0]?.next_seq ?? 1;
            const cerId = randomUUID();
            const leadHash = sha256(JSON.stringify({
              schemaVersion: "compliance_evidence_record.v1",
              body: draft.body,
              issuedAt: issuedAt.toISOString(),
              expiresAt: expiresAt.toISOString(),
              signer: draft.proposed_by_user_id,
              signedAt: new Date(draft.created_at).toISOString(),
            }));
            const ctoHash = sha256(JSON.stringify({
              schemaVersion: "compliance_evidence_record.v1",
              body: draft.body,
              issuedAt: issuedAt.toISOString(),
              expiresAt: expiresAt.toISOString(),
              signer: actor.userId,
              signedAt: signedAt.toISOString(),
              draftId,
            }));
            const inserted = await client.query(
              `INSERT INTO patent.compliance_evidence_records
                 (cer_id, schema_version, scope_tenant_id, version_seq, supersedes_cer_id, body,
                  compliance_lead_user_id, compliance_lead_signature_hash, compliance_lead_signed_at,
                  cto_user_id, cto_signature_hash, cto_signed_at, issued_at, expires_at, created_at)
               VALUES ($1, 'compliance_evidence_record.v1', $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14)
               RETURNING *`,
              [
                cerId, draft.scope_tenant_id, versionSeq, draft.supersedes_cer_id, JSON.stringify(draft.body),
                draft.proposed_by_user_id, leadHash, new Date(draft.created_at).toISOString(),
                actor.userId, ctoHash, signedAt.toISOString(), issuedAt.toISOString(),
                expiresAt.toISOString(), at.toISOString(),
              ],
            );
            await client.query(
              `UPDATE patent.compliance_evidence_drafts
                  SET status = 'countersigned', countersigned_cer_id = $1, updated_at = $2
                WHERE draft_id = $3`,
              [cerId, at.toISOString(), draftId],
            );
            await recordGovernanceAudit(client, {
              tenantId: draft.scope_tenant_id, actorUserId: actor.userId, eventType: "cer_signed",
              subjectId: cerId, details: { versionSeq, expiresAt: expiresAt.toISOString(), draftId }, at,
            });
            await client.query("COMMIT");
            return inserted.rows[0];
          } catch (error) {
            try {
              await client.query("ROLLBACK");
            } catch {
              // ignore
            }
            throw error;
          } finally {
            client.release();
          }
        });
        return reply({
          cerId: result.cer_id,
          schemaVersion: result.schema_version,
          versionSeq: result.version_seq,
          complianceLeadUserId: result.compliance_lead_user_id,
          ctoUserId: result.cto_user_id,
          issuedAt: new Date(result.issued_at).toISOString(),
          expiresAt: new Date(result.expires_at).toISOString(),
          supersedesCerId: result.supersedes_cer_id,
        }, 201);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_countersign_cer_failed");
      }
    },

    async evaluateComplianceEvidence(): Promise<Response> {
      try {
        const actor = await requireActor();
        const evaluation = await evaluateComplianceEvidenceForTenant(pool, actor.tenantId, now());
        return reply(evaluation, 200);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_evaluate_cer_failed");
      }
    },

    async setEnterpriseEntitlements(input: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        if (!["tenant_owner", "tenant_admin"].includes(actor.orgRole) && !actor.platformRoles.includes("platform_admin")) {
          return failure(403, "tenant_admin_required");
        }
        const body = isRecord(input) ? input : {};
        const requested = isRecord(body.flags) ? body.flags : {};
        for (const [key, value] of Object.entries(requested)) {
          if (!enterpriseFlags.includes(key as EnterpriseFlag) || typeof value !== "boolean") {
            return failure(422, "flags_invalid");
          }
        }
        const at = now();
        const cer = await evaluateComplianceEvidenceForTenant(pool, actor.tenantId, at);
        const existing = await withActorContext(actor, async (client) => {
          const res = await client.query<{ flags: Record<string, unknown> }>(
            "SELECT flags FROM patent.enterprise_entitlements WHERE tenant_id = $1",
            [actor.tenantId],
          );
          return res.rows[0]?.flags ?? {};
        });
        const merged: Record<string, boolean> = {};
        for (const flag of enterpriseFlags) {
          const existingValue = existing[flag] === true;
          const requestedValue = typeof requested[flag] === "boolean" ? requested[flag] as boolean : existingValue;
          merged[flag] = requestedValue;
        }
        const requestsEnterprise = Object.entries(requested).some(([key, value]) => value === true &&
          enterpriseFlags.includes(key as EnterpriseFlag));
        if (requestsEnterprise && !cer.valid) {
          return failure(409, cer.errorCode ?? "EVIDENCE_INVALID", { cer });
        }
        const saved = await withActorContext(actor, async (client) => {
          const suspended = cer.valid ? null : cer.errorCode;
          const res = await client.query(
            `INSERT INTO patent.enterprise_entitlements
               (tenant_id, flags, suspended_reason_code, updated_by_user_id, updated_at)
             VALUES ($1, $2, $3, $4, $5)
             ON CONFLICT (tenant_id) DO UPDATE
               SET flags = EXCLUDED.flags, suspended_reason_code = EXCLUDED.suspended_reason_code,
                   updated_by_user_id = EXCLUDED.updated_by_user_id, updated_at = EXCLUDED.updated_at
             RETURNING *`,
            [actor.tenantId, JSON.stringify(merged), suspended, actor.userId, at.toISOString()],
          );
          await recordGovernanceAudit(client, {
            tenantId: actor.tenantId, actorUserId: actor.userId, eventType: "enterprise_entitlements_updated",
            subjectId: actor.tenantId, details: { flags: merged, cerValid: cer.valid, suspendedReason: suspended }, at,
          });
          return res.rows[0];
        });
        const effectiveFlags: Record<string, boolean> = {};
        for (const flag of enterpriseFlags) {
          effectiveFlags[flag] = cer.valid && saved.flags[flag] === true;
        }
        return reply({
          tenantId: actor.tenantId,
          flags: saved.flags,
          effectiveFlags,
          suspendedReasonCode: saved.suspended_reason_code,
          cer,
        }, 200);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_set_entitlements_failed");
      }
    },

    async getEnterpriseEntitlements(): Promise<Response> {
      try {
        const actor = await requireActor();
        const cer = await evaluateComplianceEvidenceForTenant(pool, actor.tenantId, now());
        const flags = await withActorContext(actor, async (client) => {
          const res = await client.query(
            "SELECT flags, suspended_reason_code, updated_at FROM patent.enterprise_entitlements WHERE tenant_id = $1",
            [actor.tenantId],
          );
          return res.rows[0] ?? { flags: {}, suspended_reason_code: null, updated_at: null };
        });
        return reply({
          tenantId: actor.tenantId,
          flags,
          cer,
        }, 200);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_get_entitlements_failed");
      }
    },

    async evaluateEnterpriseGate(flag: string): Promise<Response> {
      try {
        const actor = await requireActor();
        if (!enterpriseFlags.includes(flag as EnterpriseFlag)) return failure(422, "flag_invalid");
        const at = now();
        const evaluation = await checkEnterpriseGate(pool, actor.tenantId, flag as EnterpriseFlag, at);
        if (evaluation.allowed) {
          if (evaluation.overrideId) {
            await withActorContext(actor, async (client) => {
              await recordGovernanceAudit(client, {
                tenantId: actor.tenantId, actorUserId: actor.userId, eventType: "enterprise_gate_override_used",
                subjectId: evaluation.overrideId, details: { flag, workflow: "gate_check" }, at,
              });
            });
          }
          return reply(evaluation, 200);
        }
        return failure(403, evaluation.errorCode ?? "EVIDENCE_INVALID", { evaluation });
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_gate_failed");
      }
    },

    async startEnterpriseGatedWorkflow(input: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        const body = isRecord(input) ? input : {};
        if (!isNonEmptyText(body.workflowKind, 120)) return failure(422, "workflow_kind_required");
        if (!enterpriseFlags.includes(body.flag as EnterpriseFlag)) return failure(422, "flag_invalid");
        const flag = body.flag as EnterpriseFlag;
        const at = now();
        const evaluation = await checkEnterpriseGate(pool, actor.tenantId, flag, at);
        if (!evaluation.allowed) {
          await withActorContext(actor, async (client) => {
            await recordGovernanceAudit(client, {
              tenantId: actor.tenantId, actorUserId: actor.userId, eventType: "enterprise_gated_workflow_blocked",
              subjectId: body.workflowKind as string,
              details: { flag, errorCode: evaluation.errorCode }, at,
            });
          });
          return failure(403, evaluation.errorCode ?? "EVIDENCE_INVALID", { evaluation });
        }
        const gateId = randomUUID();
        await withActorContext(actor, async (client) => {
          await recordGovernanceAudit(client, {
            tenantId: actor.tenantId, actorUserId: actor.userId, eventType: "enterprise_gated_workflow_started",
            subjectId: gateId,
            details: { flag, workflowKind: body.workflowKind as string, overrideId: evaluation.overrideId }, at,
          });
        });
        return reply({
          gateCheckId: gateId,
          allowed: true,
          flag,
          workflowKind: body.workflowKind as string,
          cerId: evaluation.cerId,
          overrideId: evaluation.overrideId,
        }, 201);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_workflow_failed");
      }
    },

    async authorizeDataOperation(operation: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        if (operation !== "read" && operation !== "export" && operation !== "delete") {
          return failure(422, "operation_invalid");
        }
        const at = now();
        const cer = await evaluateComplianceEvidenceForTenant(pool, actor.tenantId, at);
        const remediationActive = Boolean(cer.remediationWindowEndsAt &&
          new Date(cer.remediationWindowEndsAt).getTime() > at.getTime());
        return reply({
          allowed: true,
          operation,
          cerValid: cer.valid,
          remediationWindowEndsAt: cer.remediationWindowEndsAt,
          remediationActive,
        }, 200);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_data_operation_failed");
      }
    },

    async requestGateOverride(input: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        const body = isRecord(input) ? input : {};
        if (!enterpriseFlags.includes(body.flag as EnterpriseFlag)) return failure(422, "flag_invalid");
        if (!isNonEmptyText(body.reason, 1000)) return failure(422, "reason_required");
        const canRequest = actor.platformRoles.includes("compliance_lead") ||
          ["tenant_owner", "tenant_admin"].includes(actor.orgRole);
        if (!canRequest) return failure(403, "override_requester_forbidden");
        const at = now();
        const expiresAt = body.expiresAt !== undefined
          ? parseTime(body.expiresAt)
          : new Date(at.getTime() + 24 * 3_600_000);
        if (!expiresAt || expiresAt.getTime() <= at.getTime() || expiresAt.getTime() > at.getTime() + 30 * 86_400_000) {
          return failure(422, "override_expiry_invalid");
        }
        const overrideId = randomUUID();
        const actorRole = actor.platformRoles[0] ?? actor.orgRole;
        await withActorContext(actor, async (client) => {
          await client.query(
            `INSERT INTO patent.enterprise_gate_override_actions
               (action_id, override_id, tenant_id, flag, event_type, actor_user_id, actor_role,
                reason, expires_at, created_at)
             VALUES ($1, $2, $3, $4, 'requested', $5, $6, $7, $8, $9)`,
            [
              randomUUID(), overrideId, actor.tenantId, body.flag as string, actor.userId, actorRole,
              (body.reason as string).trim(), expiresAt.toISOString(), at.toISOString(),
            ],
          );
          await recordGovernanceAudit(client, {
            tenantId: actor.tenantId, actorUserId: actor.userId, eventType: "gate_override_requested",
            subjectId: overrideId, details: { flag: body.flag as string }, at,
          });
        });
        return reply({
          overrideId, flag: body.flag, status: "requested", requestedByUserId: actor.userId,
          expiresAt: expiresAt.toISOString(),
        }, 201);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_override_request_failed");
      }
    },

    async approveGateOverride(overrideId: string, input?: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        if (!isUuid(overrideId)) return failure(404, "override_not_found");
        const body = isRecord(input) ? input : {};
        const at = now();
        const approved = await withActorContext(actor, async (client) => {
          const actions = await client.query(
            `SELECT * FROM patent.enterprise_gate_override_actions
              WHERE override_id = $1 AND tenant_id = $2 ORDER BY created_at, action_id`,
            [overrideId, actor.tenantId],
          );
          const requested = actions.rows.find((row) => row.event_type === "requested");
          if (!requested) throw new EnterpriseError(404, "override_not_found");
          if (actions.rows.some((row) => row.event_type === "approved")) {
            throw new EnterpriseError(409, "override_already_approved");
          }
          if (requested.actor_user_id === actor.userId) {
            throw new EnterpriseError(403, "dual_approval_distinct_required");
          }
          const canApprove = actor.platformRoles.includes("cto") ||
            ["tenant_owner", "tenant_admin"].includes(actor.orgRole);
          if (!canApprove) throw new EnterpriseError(403, "override_approver_forbidden");
          const actorRole = actor.platformRoles[0] ?? actor.orgRole;
          await client.query(
            `INSERT INTO patent.enterprise_gate_override_actions
               (action_id, override_id, tenant_id, flag, event_type, actor_user_id, actor_role,
                reason, expires_at, created_at)
             VALUES ($1, $2, $3, $4, 'approved', $5, $6, $7, $8, $9)`,
            [
              randomUUID(), overrideId, actor.tenantId, requested.flag, actor.userId, actorRole,
              isNonEmptyText(body.reason, 1000) ? body.reason.trim() : String(requested.reason),
              new Date(requested.expires_at).toISOString(), at.toISOString(),
            ],
          );
          await recordGovernanceAudit(client, {
            tenantId: actor.tenantId, actorUserId: actor.userId, eventType: "gate_override_approved",
            subjectId: overrideId, details: { flag: requested.flag as string }, at,
          });
          return { flag: requested.flag as string, expiresAt: new Date(requested.expires_at).toISOString() };
        });
        return reply({
          overrideId, approved: true, flag: approved.flag, approvedByUserId: actor.userId,
          expiresAt: approved.expiresAt,
        }, 200);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_override_approve_failed");
      }
    },

    async listGateOverrides(): Promise<Response> {
      try {
        const actor = await requireActor();
        const rows = await withActorContext(actor, async (client) => {
          const res = await client.query(
            `SELECT * FROM patent.enterprise_gate_override_actions
              WHERE tenant_id = $1 ORDER BY created_at, action_id`,
            [actor.tenantId],
          );
          return res.rows;
        });
        const grouped = new Map<string, Record<string, any>>();
        for (const row of rows) {
          const existing = grouped.get(row.override_id) ?? {
            overrideId: row.override_id,
            tenantId: row.tenant_id,
            flag: row.flag,
            status: "requested",
            requestedByUserId: null,
            approvedByUserId: null,
            reason: row.reason,
            expiresAt: new Date(row.expires_at).toISOString(),
            createdAt: new Date(row.created_at).toISOString(),
          };
          if (row.event_type === "requested") existing.requestedByUserId = row.actor_user_id;
          if (row.event_type === "approved") {
            existing.approvedByUserId = row.actor_user_id;
            existing.status = "approved";
          }
          grouped.set(row.override_id, existing);
        }
        return reply([...grouped.values()], 200);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_override_list_failed");
      }
    },

    async listLegalClauseMatrices(): Promise<Response> {
      try {
        await requireActor();
        const client = await pool.connect();
        try {
          const res = await client.query(
            "SELECT * FROM patent.legal_clause_matrices ORDER BY matrix_key, version",
          );
          return reply(res.rows.map((row) => ({
            versionId: `${row.matrix_key}.${row.version}`,
            matrixKey: row.matrix_key,
            version: row.version,
            titleCode: row.title_code,
            clauses: row.clauses,
            effectiveFrom: row.effective_from instanceof Date
              ? `${row.effective_from.getFullYear()}-${String(row.effective_from.getMonth() + 1).padStart(2, "0")}-${String(row.effective_from.getDate()).padStart(2, "0")}`
              : String(row.effective_from).slice(0, 10),
          })), 200);
        } finally {
          client.release();
        }
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_clause_matrices_failed");
      }
    },

    async acceptLegalClauseMatrix(input: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        const body = isRecord(input) ? input : {};
        const rawVersionId = typeof input === "string" ? input : body.versionId;
        if (!isNonEmptyText(rawVersionId, 60)) return failure(422, "version_id_required");
        const match = /^([a-z_]+)\.(v[0-9]+)$/.exec(rawVersionId.trim());
        if (!match) return failure(422, "version_id_invalid");
        const [, matrixKey, matrixVersion] = match;
        const at = now();
        const acceptanceId = randomUUID();
        await withActorContext(actor, async (client) => {
          const exists = await client.query(
            "SELECT 1 FROM patent.legal_clause_matrices WHERE matrix_key = $1 AND version = $2",
            [matrixKey, matrixVersion],
          );
          if (!exists.rows[0]) throw new EnterpriseError(404, "clause_matrix_not_found");
          await client.query(
            `INSERT INTO patent.legal_clause_acceptances
               (acceptance_id, tenant_id, matrix_key, matrix_version, accepted_by_user_id, accepted_at)
             VALUES ($1, $2, $3, $4, $5, $6)`,
            [acceptanceId, actor.tenantId, matrixKey, matrixVersion, actor.userId, at.toISOString()],
          );
          await recordGovernanceAudit(client, {
            tenantId: actor.tenantId, actorUserId: actor.userId, eventType: "legal_clause_matrix_accepted",
            subjectId: `${matrixKey}.${matrixVersion}`, details: {}, at,
          });
        });
        return reply({
          acceptanceId, versionId: `${matrixKey}.${matrixVersion}`, acceptedAt: at.toISOString(),
        }, 201);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_accept_matrix_failed");
      }
    },

    async recordSubprocessorReview(input: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        const allowed = actor.platformRoles.some((role) =>
          ["compliance_lead", "cto", "security_lead", "platform_admin"].includes(role));
        if (!allowed) return failure(403, "platform_compliance_role_required");
        const body = isRecord(input) ? input : {};
        if (!isNonEmptyText(body.subprocessorCode, 80)) return failure(422, "subprocessor_code_required");
        if (body.tier !== 1 && body.tier !== 2) return failure(422, "tier_invalid");
        if (!["pre_onboarding", "annual", "material_change"].includes(String(body.reviewKind))) {
          return failure(422, "review_kind_invalid");
        }
        if (typeof body.evidenceSha256 !== "string" || !sha256Pattern.test(body.evidenceSha256)) {
          return failure(422, "evidence_sha256_invalid");
        }
        const at = now();
        const reviewedAt = body.reviewedAt !== undefined ? parseTime(body.reviewedAt) : at;
        if (!reviewedAt) return failure(422, "reviewed_at_invalid");
        const expiresAt = body.expiresAt !== undefined
          ? parseTime(body.expiresAt)
          : new Date(reviewedAt.getTime() + 364 * 86_400_000);
        if (!expiresAt || expiresAt.getTime() <= reviewedAt.getTime() ||
            expiresAt.getTime() > addMonthsDate(reviewedAt, 12).getTime()) {
          return failure(422, "review_expiry_invalid");
        }
        const reviewId = randomUUID();
        const client = await operatorPool.connect();
        try {
          const res = await client.query(
            `INSERT INTO patent.subprocessor_reviews
               (review_id, subprocessor_code, tier, review_kind, evidence_sha256, review_codes,
                reviewer_user_id, reviewed_at, expires_at, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
            [
              reviewId, (body.subprocessorCode as string).trim(), body.tier, body.reviewKind,
              body.evidenceSha256, JSON.stringify(Array.isArray(body.reviewCodes) ? body.reviewCodes : []),
              actor.userId, reviewedAt.toISOString(), expiresAt.toISOString(), at.toISOString(),
            ],
          );
          return reply({
            reviewId: res.rows[0].review_id,
            subprocessorCode: res.rows[0].subprocessor_code,
            tier: res.rows[0].tier,
            reviewKind: res.rows[0].review_kind,
            reviewedAt: new Date(res.rows[0].reviewed_at).toISOString(),
            expiresAt: new Date(res.rows[0].expires_at).toISOString(),
          }, 201);
        } finally {
          client.release();
        }
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_subprocessor_review_failed");
      }
    },

    async listSubprocessorReviews(): Promise<Response> {
      try {
        await requireActor();
        const client = await pool.connect();
        try {
          const at = now();
          const res = await client.query(
            "SELECT * FROM patent.subprocessor_reviews ORDER BY subprocessor_code, reviewed_at DESC",
          );
          return reply(res.rows.map((row) => ({
            reviewId: row.review_id,
            subprocessorCode: row.subprocessor_code,
            tier: row.tier,
            reviewKind: row.review_kind,
            evidenceSha256: row.evidence_sha256,
            reviewedAt: new Date(row.reviewed_at).toISOString(),
            expiresAt: new Date(row.expires_at).toISOString(),
            expired: new Date(row.expires_at).getTime() <= at.getTime(),
          })), 200);
        } finally {
          client.release();
        }
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_subprocessor_review_list_failed");
      }
    },

    async sendSubprocessorNotice(input: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        if (!["tenant_owner", "tenant_admin"].includes(actor.orgRole) &&
            !actor.platformRoles.includes("platform_admin")) {
          return failure(403, "tenant_admin_required");
        }
        const body = isRecord(input) ? input : {};
        if (!isNonEmptyText(body.subprocessorCode, 80)) return failure(422, "subprocessor_code_required");
        if (!isNonEmptyText(body.changeCode, 120)) return failure(422, "change_code_required");
        if (body.reviewId !== undefined && body.reviewId !== null && !isUuid(body.reviewId)) {
          return failure(422, "review_id_invalid");
        }
        const at = now();
        const effectiveAt = new Date(at.getTime() + 30 * 86_400_000);
        const noticeId = randomUUID();
        await withActorContext(actor, async (client) => {
          if (body.reviewId) {
            const review = await client.query(
              "SELECT review_id FROM patent.subprocessor_reviews WHERE review_id = $1",
              [body.reviewId],
            );
            if (!review.rows[0]) throw new EnterpriseError(404, "subprocessor_review_not_found");
          }
          await client.query(
            `INSERT INTO patent.subprocessor_notice_workflows
               (notice_id, tenant_id, subprocessor_code, change_code, review_id, notice_sent_at,
                effective_at, status, created_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $6)`,
            [
              noticeId, actor.tenantId, (body.subprocessorCode as string).trim(), (body.changeCode as string).trim(),
              body.reviewId ?? null, at.toISOString(), effectiveAt.toISOString(), actor.userId,
            ],
          );
          await recordGovernanceAudit(client, {
            tenantId: actor.tenantId, actorUserId: actor.userId, eventType: "subprocessor_notice_sent",
            subjectId: noticeId,
            details: { subprocessorCode: body.subprocessorCode, changeCode: body.changeCode, advanceDays: 30 }, at,
          });
        });
        return reply({
          noticeId, subprocessorCode: body.subprocessorCode, changeCode: body.changeCode,
          noticeSentAt: at.toISOString(), effectiveAt: effectiveAt.toISOString(),
          advanceDays: 30, status: "pending",
        }, 201);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_subprocessor_notice_failed");
      }
    },

    async evaluateSubprocessorNotices(): Promise<Response> {
      try {
        const actor = await requireActor();
        const at = now();
        const rows = await withActorContext(actor, async (client) => {
          await client.query(
            `UPDATE patent.subprocessor_notice_workflows
                SET status = 'effective'
              WHERE tenant_id = $1 AND status = 'pending' AND effective_at <= $2`,
            [actor.tenantId, at.toISOString()],
          );
          const res = await client.query(
            "SELECT * FROM patent.subprocessor_notice_workflows WHERE tenant_id = $1 ORDER BY created_at, notice_id",
            [actor.tenantId],
          );
          return res.rows.map((row) => ({
            noticeId: row.notice_id as string,
            subprocessorCode: row.subprocessor_code as string,
            changeCode: row.change_code as string,
            noticeSentAt: new Date(row.notice_sent_at).toISOString(),
            effectiveAt: new Date(row.effective_at).toISOString(),
            status: row.status as string,
          }));
        });
        return reply(rows, 200);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_subprocessor_notices_failed");
      }
    },

    async addSharedDomain(input: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        if (!["tenant_owner", "tenant_admin"].includes(actor.orgRole)) {
          return failure(403, "tenant_admin_required");
        }
        const body = isRecord(input) ? input : {};
        if (typeof body.domain !== "string") return failure(422, "domain_required");
        const domain = body.domain.trim().toLowerCase();
        if (!/^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/.test(domain)) {
          return failure(422, "domain_invalid");
        }
        const at = now();
        const domainId = randomUUID();
        try {
          const saved = await withActorContext(actor, async (client) => {
            const res = await client.query(
              `INSERT INTO patent.shared_domains
                 (domain_id, tenant_id, domain, policy_mode, created_by_user_id, created_at)
               VALUES ($1, $2, $3, 'strict', $4, $5) RETURNING *`,
              [domainId, actor.tenantId, domain, actor.userId, at.toISOString()],
            );
            await recordGovernanceAudit(client, {
              tenantId: actor.tenantId, actorUserId: actor.userId, eventType: "shared_domain_added",
              subjectId: domainId, details: { domain }, at,
            });
            return res.rows[0];
          });
          return reply({
            domainId: saved.domain_id,
            tenantId: saved.tenant_id,
            domain: saved.domain,
            policyMode: saved.policy_mode,
            createdAt: new Date(saved.created_at).toISOString(),
          }, 201);
        } catch (error) {
          const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
          if (message.includes("shared_domains_one_strict_policy_per_tenant")) {
            return failure(409, "strict_domain_policy_limit");
          }
          if (message.includes("shared_domains_domain_key")) return failure(409, "domain_already_registered");
          throw error;
        }
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_add_shared_domain_failed");
      }
    },

    async attachSharedDomainOrganization(input: unknown): Promise<Response> {
      try {
        const actor = await requireActor();
        if (!["tenant_owner", "tenant_admin"].includes(actor.orgRole)) {
          return failure(403, "tenant_admin_required");
        }
        const body = isRecord(input) ? input : {};
        if (!isNonEmptyText(body.workosOrgId, 200)) return failure(422, "workos_org_id_required");
        if (body.domainId !== undefined && !isUuid(body.domainId)) return failure(422, "domain_id_invalid");
        if (body.idpConnectionRef !== undefined && body.idpConnectionRef !== null &&
            !isNonEmptyText(body.idpConnectionRef, 200)) {
          return failure(422, "idp_connection_ref_invalid");
        }
        const at = now();
        const mappingId = randomUUID();
        try {
          const saved = await withActorContext(actor, async (client) => {
            let domainId = body.domainId as string | undefined;
            if (!domainId) {
              if (typeof body.domain !== "string") throw new EnterpriseError(422, "domain_required");
              const domainRes = await client.query(
                "SELECT domain_id FROM patent.shared_domains WHERE tenant_id = $1 AND domain = $2",
                [actor.tenantId, body.domain.trim().toLowerCase()],
              );
              if (!domainRes.rows[0]) throw new EnterpriseError(404, "shared_domain_not_found");
              domainId = domainRes.rows[0].domain_id;
            } else {
              const domainRes = await client.query(
                "SELECT domain_id FROM patent.shared_domains WHERE tenant_id = $1 AND domain_id = $2",
                [actor.tenantId, domainId],
              );
              if (!domainRes.rows[0]) throw new EnterpriseError(404, "shared_domain_not_found");
            }
            const orgId = (body.workosOrgId as string).trim();
            const existingOrg = await client.query(
              "SELECT workos_org_id, tenant_id FROM patent.workos_organizations WHERE workos_org_id = $1",
              [orgId],
            );
            if (existingOrg.rows[0] && existingOrg.rows[0].tenant_id !== actor.tenantId) {
              throw new EnterpriseError(409, "workos_org_already_mapped");
            }
            if (!existingOrg.rows[0]) {
              await client.query(
                `INSERT INTO patent.workos_organizations
                   (workos_org_id, tenant_id, organization_name, created_at)
                 VALUES ($1, $2, $3, $4)`,
                [orgId, actor.tenantId, `Shared domain org ${orgId.slice(0, 60)}`, at.toISOString()],
              );
            }
            const res = await client.query(
              `INSERT INTO patent.shared_domain_organizations
                 (mapping_id, domain_id, tenant_id, workos_org_id, idp_connection_ref,
                  created_by_user_id, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *`,
              [
                mappingId, domainId, actor.tenantId, orgId,
                body.idpConnectionRef ?? null, actor.userId, at.toISOString(),
              ],
            );
            await recordGovernanceAudit(client, {
              tenantId: actor.tenantId, actorUserId: actor.userId, eventType: "shared_domain_org_attached",
              subjectId: mappingId, details: { domainId, workosOrgId: orgId }, at,
            });
            return res.rows[0];
          });
          return reply({
            mappingId: saved.mapping_id,
            domainId: saved.domain_id,
            tenantId: saved.tenant_id,
            workosOrgId: saved.workos_org_id,
            createdAt: new Date(saved.created_at).toISOString(),
          }, 201);
        } catch (error) {
          const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
          if (message.includes("shared_domain_org_limit_exceeded")) {
            return failure(409, "shared_domain_org_limit_exceeded");
          }
          if (message.includes("shared_domain_organizations_workos_org_id_key") ||
              message.includes("workos_organizations_pkey")) {
            return failure(409, "workos_org_already_mapped");
          }
          throw error;
        }
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_attach_shared_org_failed");
      }
    },

    async listSharedDomains(): Promise<Response> {
      try {
        const actor = await requireActor();
        const rows = await withActorContext(actor, async (client) => {
          const domains = await client.query(
            "SELECT * FROM patent.shared_domains WHERE tenant_id = $1 ORDER BY created_at, domain_id",
            [actor.tenantId],
          );
          const orgs = await client.query(
            "SELECT * FROM patent.shared_domain_organizations WHERE tenant_id = $1 ORDER BY created_at, mapping_id",
            [actor.tenantId],
          );
          return domains.rows.map((domain) => ({
            domainId: domain.domain_id as string,
            tenantId: domain.tenant_id as string,
            domain: domain.domain as string,
            policyMode: domain.policy_mode as string,
            organizations: orgs.rows
              .filter((org) => org.domain_id === domain.domain_id)
              .map((org) => ({
                mappingId: org.mapping_id as string,
                workosOrgId: org.workos_org_id as string,
                idpConnectionRef: (org.idp_connection_ref as string | null) ?? null,
              })),
          }));
        });
        return reply(rows, 200);
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_list_shared_domains_failed");
      }
    },

    async resolveSharedOrganizationIdentity(input: unknown): Promise<Response> {
      try {
        await requireActor();
        const body = isRecord(input) ? input : {};
        if (!isNonEmptyText(body.userId, 200)) return failure(422, "user_id_required");
        if (!isNonEmptyText(body.orgId, 200)) return failure(422, "org_id_required");
        const at = now();
        const client = await pool.connect();
        try {
          const res = await client.query(
            `SELECT tenant_id, tenant_kind, workos_org_id, org_role, personal_owner_user_id
               FROM patent.provision_shared_identity($1, $2, $3, $4, $5)`,
            [
              body.userId.trim(), body.orgId.trim(),
              typeof body.orgRole === "string" ? body.orgRole : null,
              typeof body.displayName === "string" ? body.displayName : null,
              at.toISOString(),
            ],
          );
          const row = res.rows[0];
          if (!row) return failure(503, "provisioning_failed");
          return reply({
            tenantId: row.tenant_id,
            tenantKind: row.tenant_kind,
            workosOrgId: row.workos_org_id,
            orgRole: row.org_role,
            personalOwnerUserId: row.personal_owner_user_id ?? null,
          }, 200);
        } finally {
          client.release();
        }
      } catch (error) {
        return enterpriseFailure(error, "web.enterprise_shared_identity_failed");
      }
    },
  };
}

class EnterpriseError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(code);
  }
}

function enterpriseFailure(error: unknown, label: string): Response {
  if (error instanceof EnterpriseError) return failure(error.status, error.code);
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  if (message.includes("content_not_allowed")) return failure(422, "EVIDENCE_INVALID");
  if (message.includes("append_only_table")) return failure(409, "append_only_table");
  if (code === "42501") return failure(403, "forbidden");
  if (code === "22023") return failure(422, "input_invalid");
  process.stderr.write(`${label}\n`);
  return failure(503, "Enterprise governance is temporarily unavailable.");
}
