import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { OrgRole, ReadIdentity, UserIdentity } from "./access";
import { ensureMatterKeyOnClient, type KeyCustodyPort } from "./crypto";
import { storeUploadText } from "./upload-content";
import { SAMPLE_MATTER_TITLE, SAMPLE_DISCLOSURE, SAMPLE_DISCLOSURE_FILENAME } from "./sample-matter";

export const orgRoles: readonly OrgRole[] = ["tenant_owner", "tenant_admin", "practitioner", "searcher", "member"] as const;
export const matterRoles = [
  "matter_lead", "practitioner_reviewer", "inventor_attester", "applicant_attester", "guest_reader",
] as const;
export type MatterRole = (typeof matterRoles)[number];
export type TenantKind = "personal" | "firm";
export type ResidenceJurisdiction = "US" | "IN" | "EU";
export const authorityActions = [
  "legal_risk_soft_tier_waiver", "final_materiality_approval", "legal_fact_override",
] as const;
export type AuthorityAction = (typeof authorityActions)[number];

export const policyKeys = {
  upl: "upl_clickthrough",
  modeB: "mode_b_client_authority",
  crossBorder: "cross_border_us_only",
} as const;

export type TenantContext = {
  tenantId: string;
  tenantKind: TenantKind;
  workosOrgId: string;
  orgRole: OrgRole;
  personalOwnerUserId: string | null;
  userId: string;
  email: string;
};

export type MatterSummary = {
  matterId: string;
  tenantId: string;
  title: string;
  ownerUserId: string;
  createdByUserId: string;
  derivedFromMatterId: string | null;
  createdAt: string;
  updatedAt: string;
};

export type TenancyOptions = { now?: () => Date; keyCustody?: KeyCustodyPort };

const headers = { "cache-control": "private, no-store" };

export function reply(body: unknown, status: number): Response {
  return Response.json(body, { status, headers });
}

export function failure(status: number, error: string): Response {
  return reply({ error }, status);
}

export function isUuid(value: unknown): value is string {
  return typeof value === "string" &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value);
}

function isOrgRole(value: unknown): value is OrgRole {
  return typeof value === "string" && (orgRoles as readonly string[]).includes(value);
}

export function isMatterRole(value: unknown): value is MatterRole {
  return typeof value === "string" && (matterRoles as readonly string[]).includes(value);
}

function isAuthorityAction(value: unknown): value is AuthorityAction {
  return typeof value === "string" && (authorityActions as readonly string[]).includes(value);
}

export function isNonEmptyText(value: unknown, max: number): value is string {
  return typeof value === "string" && value.trim().length > 0 && value.trim().length <= max;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asBody(input: unknown): Record<string, unknown> {
  return isRecord(input) ? input : {};
}

function iso(value: unknown): string {
  if (value instanceof Date) return value.toISOString();
  if (typeof value === "string" || typeof value === "number") return new Date(value).toISOString();
  return new Date(String(value)).toISOString();
}

export function requireVerifiedIdentity(identity: UserIdentity | null): identity is UserIdentity & { id: string } {
  return Boolean(identity && identity.emailVerified === true && typeof identity.id === "string" && identity.id.trim().length > 0);
}

export async function readVerifiedIdentity(readIdentity: ReadIdentity): Promise<UserIdentity | null> {
  try {
    const identity = await readIdentity();
    return requireVerifiedIdentity(identity) ? identity : null;
  } catch {
    return null;
  }
}

export async function withTenantContext<T>(
  pool: Pool,
  context: { tenantId: string; userId: string; now: Date },
  run: (client: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    await setTenantContext(client, context);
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

export async function setTenantContext(
  client: PoolClient,
  context: { tenantId: string; userId: string; now: Date },
): Promise<void> {
  await client.query(
    "SELECT set_config('app.tenant_id', $1, true), set_config('app.user_id', $2, true), set_config('app.now', $3, true)",
    [context.tenantId, context.userId, context.now.toISOString()],
  );
}

export async function provisionContext(
  pool: Pool,
  identity: UserIdentity & { id: string },
  now: Date,
): Promise<TenantContext> {
  const client = await pool.connect();
  let discard = false;
  try {
    await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
    const result = await client.query<{
      tenant_id: string;
      tenant_kind: TenantKind;
      workos_org_id: string;
      org_role: OrgRole;
      personal_owner_user_id: string | null;
    }>(
      `SELECT tenant_id, tenant_kind, workos_org_id, org_role, personal_owner_user_id
         FROM patent.provision_identity($1, $2, $3, $4, $5)`,
      [identity.id, identity.orgId ?? null, identity.orgRole ?? null, identity.orgName ?? null, now.toISOString()],
    );
    const row = result.rows[0];
    if (!row) throw new Error("provisioning_failed");
    await client.query("COMMIT");
    return {
      tenantId: row.tenant_id,
      tenantKind: row.tenant_kind,
      workosOrgId: row.workos_org_id,
      orgRole: row.org_role,
      personalOwnerUserId: row.personal_owner_user_id,
      userId: identity.id,
      email: identity.email,
    };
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

export async function tenantInfo(pool: Pool, tenantId: string): Promise<{ tenantKind: TenantKind; personalOwnerUserId: string | null } | null> {
  const result = await pool.query<{ tenant_kind: TenantKind; personal_owner_user_id: string | null }>(
    "SELECT tenant_kind, personal_owner_user_id FROM patent.tenant_info($1)",
    [tenantId],
  );
  const row = result.rows[0];
  return row ? { tenantKind: row.tenant_kind, personalOwnerUserId: row.personal_owner_user_id } : null;
}

export async function recordAudit(
  client: PoolClient,
  event: {
    tenantId: string;
    matterId?: string | null;
    actorUserId: string;
    eventType: string;
    subjectId?: string | null;
    reason?: string | null;
    details?: Record<string, unknown>;
    createdAt: Date;
  },
): Promise<void> {
  await client.query(
    `INSERT INTO patent.audit_events
       (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
    [
      randomUUID(),
      event.tenantId,
      event.matterId ?? null,
      event.actorUserId,
      event.eventType,
      event.subjectId ?? null,
      event.reason ?? null,
      JSON.stringify(event.details ?? {}),
      event.createdAt.toISOString(),
    ],
  );
}

function mapMatter(row: Record<string, unknown>): MatterSummary {
  return {
    matterId: row.matter_id as string,
    tenantId: row.tenant_id as string,
    title: row.title as string,
    ownerUserId: row.owner_user_id as string,
    createdByUserId: row.created_by_user_id as string,
    derivedFromMatterId: (row.derived_from_matter_id as string | null) ?? null,
    createdAt: iso(row.created_at),
    updatedAt: iso(row.updated_at),
  };
}

function mapMember(row: Record<string, unknown>) {
  return {
    memberId: row.member_id as string,
    tenantId: row.tenant_id as string,
    matterId: row.matter_id as string,
    userId: row.user_id as string,
    role: row.role as MatterRole,
    isExternalGuest: row.is_external_guest as boolean,
    externalTenantId: (row.external_tenant_id as string | null) ?? null,
    grantedByUserId: row.granted_by_user_id as string,
    createdAt: iso(row.created_at),
    revokedAt: row.revoked_at ? iso(row.revoked_at) : null,
    revokeReason: (row.revoke_reason as string | null) ?? null,
  };
}

function mapHandoff(row: Record<string, unknown>) {
  return {
    handoffId: row.handoff_id as string,
    tenantId: row.tenant_id as string,
    matterId: row.matter_id as string,
    targetTenantId: row.target_tenant_id as string,
    targetUserId: row.target_user_id as string,
    requestedByUserId: row.requested_by_user_id as string,
    reason: (row.reason as string | null) ?? null,
    status: row.status as string,
    guestMemberId: (row.guest_member_id as string | null) ?? null,
    resultMatterId: (row.result_matter_id as string | null) ?? null,
    decisionMode: (row.decision_mode as string | null) ?? null,
    decisionReason: (row.decision_reason as string | null) ?? null,
    decidedByUserId: (row.decided_by_user_id as string | null) ?? null,
    decidedAt: row.decided_at ? iso(row.decided_at) : null,
    createdAt: iso(row.created_at),
  };
}

const sqlErrorMap: Record<string, [number, string]> = {
  personal_org_forbidden: [403, "This personal workspace is not available to that account."],
  forbidden: [403, "You do not have permission for this action."],
  mode_a_owner_required: [403, "Only the Mode A personal owner can perform this action."],
  mode_a_forbidden: [403, "Verified Practitioner authority is unavailable in Mode A."],
  tenant_owner_forbidden: [403, "The tenant owner cannot exercise practitioner legal authority."],
  verified_practitioner_required: [403, "An active, jurisdiction-matched Verified Practitioner is required."],
  mode_b_required: [403, "Mode B firm tenancy is required for this attestation."],
  approver_blocked: [403, "A blocked user cannot approve a Break-Glass Session."],
  self_approval_forbidden: [403, "A Break-Glass Session cannot be self-approved."],
  break_glass_expired: [409, "This Break-Glass Session has expired."],
  target_user_not_member: [422, "The target user is not an active member of that firm."],
  target_not_member: [422, "The target user is not an active tenant member."],
  guest_personal_tenant_missing: [422, "The external guest must have a personal Tenant first."],
  target_org_not_found: [422, "The target firm Organization was not found."],
  handoff_already_pending: [409, "A handoff is already pending for this matter."],
  handoff_already_decided: [409, "This handoff has already been decided."],
  handoff_not_found: [404, "Handoff not found."],
  matter_not_found: [404, "Matter not found."],
  break_glass_not_found: [404, "Break-Glass Session not found."],
  invalid_matter_role: [422, "Provide a valid matter role."],
  invalid_handoff_decision: [422, "Decide between transfer or copy."],
  invalid_authority_action: [422, "Provide a valid practitioner authority action."],
  jurisdiction_invalid: [422, "Jurisdiction must be US or IN."],
  invalid_policy_version: [422, "Use the current policy version."],
  attestation_required: [422, "Both client-authority and ABA 512 consent must be attested."],
  cross_border_not_required: [422, "Cross-border disclosure applies only to India or EU residents."],
  residence_jurisdiction_mismatch: [409, "Declare your residence jurisdiction first."],
  public_register_evidence_required: [422, "Provide stored public-register verification evidence."],
  verification_expiry_invalid: [422, "Verification expiry must be within 12 months."],
  reason_required: [422, "Provide a reason."],
  reason_invalid: [422, "Provide a shorter reason."],
  blocked_user_required: [422, "Provide the user to block."],
  subject_required: [422, "Provide the Break-Glass subject."],
  subject_not_member: [422, "The Break-Glass subject is not a tenant member."],
  break_glass_duration_invalid: [422, "Break-Glass Sessions are limited to 1-4 hours."],
  guest_user_required: [422, "Provide the external guest user."],
  handoff_target_required: [422, "Provide the target firm Organization and practitioner."],
  registration_number_required: [422, "Provide the public registration number."],
  register_name_required: [422, "Provide the public register name."],
  target_user_required: [422, "Provide the target user."],
};

function sqlFailure(error: unknown, label: string): Response {
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  const mapped = sqlErrorMap[message];
  if (mapped) return failure(mapped[0], mapped[1]);
  if (code === "23505") return failure(409, "That invitation already exists.");
  if (code === "P0002") return failure(404, "Not found.");
  if (code === "42501") return failure(403, "You do not have permission for this action.");
  if (code === "22023") return failure(422, "Provide valid input.");
  process.stderr.write(`${label}\n`);
  return failure(503, "Tenancy is temporarily unavailable.");
}

function policyNotReady(label: string): Response {
  process.stderr.write(`${label}\n`);
  return failure(503, "Compliance configuration is temporarily unavailable.");
}

export function makeTenancyOperations(pool: Pool, readIdentity: ReadIdentity, options: TenancyOptions = {}) {
  const now = options.now ?? (() => new Date());

  async function actorContext(): Promise<{ context: TenantContext } | { denied: Response }> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      return { denied: failure(503, "Tenancy is temporarily unavailable.") };
    }
    if (!identity) return { denied: failure(401, "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true) return { denied: failure(403, "Verify your email to continue.") };
    if (typeof identity.id !== "string" || identity.id.trim().length === 0) {
      return { denied: failure(403, "Verify your email to continue.") };
    }
    const verified: UserIdentity & { id: string } = { ...identity, id: identity.id };
    try {
      return { context: await provisionContext(pool, verified, now()) };
    } catch (error) {
      return { denied: sqlFailure(error, "web.tenancy_provision_failed") };
    }
  }

  async function currentPolicy(client: PoolClient, policyKey: string, jurisdiction: string) {
    const result = await client.query<{ version: string; citations: unknown; summary: string }>(
      `SELECT version, citations, summary FROM patent.compliance_policies
        WHERE policy_key = $1 AND jurisdiction = $2 AND active
        ORDER BY created_at DESC, version DESC LIMIT 1`,
      [policyKey, jurisdiction],
    );
    return result.rows[0] ?? null;
  }

  return {
    async context(): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      const { context } = result;
      return reply({
        tenantId: context.tenantId,
        tenantKind: context.tenantKind,
        workosOrgId: context.workosOrgId,
        orgRole: context.orgRole,
        personalOwnerUserId: context.personalOwnerUserId,
        userId: context.userId,
        email: context.email,
      }, 200);
    },

    async createSampleMatter(): Promise<Response> {
      return this.createMatter({ title: SAMPLE_MATTER_TITLE }, true);
    },

    async createMatter(input: unknown, isSample = false): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      const { context } = result;
      const body = asBody(input);
      if (!isNonEmptyText(body.title, 200)) return failure(422, "Provide a matter title.");
      const title = body.title.trim();
      const role: unknown = body.role === undefined ? "matter_lead" : body.role;
      if (!isMatterRole(role)) return failure(422, "Provide a valid matter role.");
      const matterId = isUuid(body.matterId) ? body.matterId : randomUUID();
      const createdAt = now();
      try {
        await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: createdAt }, async (client) => {
          await client.query(
            `INSERT INTO patent.matters
               (matter_id, tenant_id, title, owner_user_id, created_by_user_id, derived_from_matter_id, created_at, updated_at, is_sample)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [matterId, context.tenantId, title, context.userId, context.userId, null, createdAt.toISOString(), createdAt.toISOString(), isSample],
          );
          await client.query(
            `INSERT INTO patent.matter_members
               (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id, granted_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, $5, false, NULL, $6, $7)`,
            [randomUUID(), context.tenantId, matterId, context.userId, role, context.userId, createdAt.toISOString()],
          );
          const hasDekTable = await client.query<{ present: string | null }>(
            "SELECT to_regclass('patent.matter_dek_shares')::text AS present",
          );
          if (hasDekTable.rows[0]?.present) {
            const initialized = await ensureMatterKeyOnClient(client, {
              tenantId: context.tenantId,
              matterId,
              at: createdAt,
              keyCustody: options.keyCustody,
            });
            initialized.dek.fill(0);
          }
          if (isSample) {
            // The sample endpoint owns every byte seeded into the matter.
            // A failed upload rolls back the matter and its membership as well.
            const uploadId = randomUUID();
            const content = Buffer.from(SAMPLE_DISCLOSURE, "utf8");
            await client.query(
              `INSERT INTO patent.matter_uploads
                 (upload_id, tenant_id, matter_id, uploaded_by_user_id, filename, content_sha256, byte_size, created_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
              [uploadId, context.tenantId, matterId, context.userId, SAMPLE_DISCLOSURE_FILENAME,
                createHash("sha256").update(content).digest("hex"), content.length, createdAt.toISOString()],
            );
            await storeUploadText(client, {
              tenantId: context.tenantId,
              matterId,
              uploadId,
              content,
              createdAt,
              keyCustody: options.keyCustody,
            });
            await recordAudit(client, {
              tenantId: context.tenantId, matterId, actorUserId: context.userId,
              eventType: "matter_upload_created", subjectId: uploadId,
              details: { byteSize: content.length, sample: true }, createdAt,
            });
          }
          await recordAudit(client, {
            tenantId: context.tenantId,
            matterId,
            actorUserId: context.userId,
            eventType: "matter_created",
            subjectId: matterId,
            details: { role },
            createdAt,
          });
        });
        return reply({
          matterId,
          tenantId: context.tenantId,
          title: title,
          isSample,
          ownerUserId: context.userId,
          createdByUserId: context.userId,
          derivedFromMatterId: null,
          createdAt: createdAt.toISOString(),
          updatedAt: createdAt.toISOString(),
        }, 201);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_create_matter_failed");
      }
    },

    async listMatters(includeProgress = false): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      const { context } = result;
      try {
        const matters = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          if (!includeProgress) {
            const rows = await client.query(
              `SELECT matter_id, tenant_id, title, owner_user_id, created_by_user_id, derived_from_matter_id, created_at, updated_at
                 FROM patent.matters ORDER BY created_at, matter_id`,
            );
            return rows.rows.map(mapMatter);
          }
          // Status reflects persisted, RLS-visible workflow artifacts. Re-open the first incomplete stage.
          const rows = await client.query(`
            SELECT m.*, c.status AS compliance_status, c.facts->'intendedJurisdictions' AS targets,
                   k.current_revision_id AS kg_revision, k.export_blocked AS kg_blocked,
                   cr.is_frozen AS claims_frozen, vr.status AS verification_status,
                   EXISTS (SELECT 1 FROM patent.drawing_revisions d WHERE d.matter_id = m.matter_id) AS has_drawings,
                   fp.status AS package_status,
                   GREATEST(m.updated_at, c.updated_at, k.updated_at, cr.updated_at, vr.updated_at, fp.updated_at) AS activity_at
              FROM patent.matters m
              LEFT JOIN patent.compliance_gates c ON c.matter_id = m.matter_id
              LEFT JOIN patent.kg_export_state k ON k.matter_id = m.matter_id
              LEFT JOIN LATERAL (
                SELECT revision_id, is_frozen, updated_at FROM patent.claim_revisions
                 WHERE matter_id = m.matter_id ORDER BY revision_number DESC LIMIT 1
              ) cr ON true
              LEFT JOIN LATERAL (
                SELECT status, updated_at FROM patent.verification_runs
                 WHERE matter_id = m.matter_id AND claim_revision_id = cr.revision_id
                 ORDER BY created_at DESC LIMIT 1
              ) vr ON true
              LEFT JOIN LATERAL (
                SELECT status, updated_at FROM patent.filing_packages
                 WHERE matter_id = m.matter_id AND status <> 'superseded'
                 ORDER BY created_at DESC LIMIT 1
              ) fp ON true
             ORDER BY activity_at DESC, m.matter_id`);
          return rows.rows.map((row) => {
            const stage = row.compliance_status !== "cleared" ? "compliance"
              : !row.kg_revision || row.kg_blocked ? "disclosure"
              : !row.claims_frozen ? "claims"
              : row.verification_status !== "passed" ? "draft"
              : !row.has_drawings ? "drawings" : "packages";
            return {
              ...mapMatter(row), isSample: row.is_sample === true, currentStage: stage,
              targets: Array.isArray(row.targets) ? row.targets : [],
              packageStatus: row.package_status ?? null,
              updatedAt: iso(row.activity_at),
            };
          });
        });
        return reply(matters, 200);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_list_matters_failed");
      }
    },

    async getMatter(matterId: string): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const { context } = result;
      try {
        const matter = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = await client.query(
            `SELECT matter_id, tenant_id, title, owner_user_id, created_by_user_id, derived_from_matter_id, created_at, updated_at
               FROM patent.matters WHERE matter_id = $1`,
            [matterId],
          );
          return rows.rows[0] ? mapMatter(rows.rows[0]) : null;
        });
        return matter ? reply(matter, 200) : failure(404, "Matter not found.");
      } catch (error) {
        return sqlFailure(error, "web.tenancy_get_matter_failed");
      }
    },

    async setResidenceJurisdiction(input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      const { context } = result;
      const body = asBody(input);
      if (body.residenceJurisdiction !== "US" && body.residenceJurisdiction !== "IN" && body.residenceJurisdiction !== "EU") {
        return failure(422, "Residence jurisdiction must be US, IN, or EU.");
      }
      const at = now();
      try {
        const saved = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const existing = await client.query<{ user_id: string }>(
            "SELECT user_id FROM patent.user_profiles WHERE tenant_id = $1 AND user_id = $2",
            [context.tenantId, context.userId],
          );
          if (existing.rows[0]) {
            await client.query(
              `UPDATE patent.user_profiles
                  SET residence_jurisdiction = $1, declared_at = $2, updated_at = $2
                WHERE tenant_id = $3 AND user_id = $4`,
              [body.residenceJurisdiction, at.toISOString(), context.tenantId, context.userId],
            );
          } else {
            await client.query(
              `INSERT INTO patent.user_profiles
                 (tenant_id, user_id, residence_jurisdiction, declared_at, updated_at)
               VALUES ($1, $2, $3, $4, $4)`,
              [context.tenantId, context.userId, body.residenceJurisdiction, at.toISOString()],
            );
          }
          return {
            residenceJurisdiction: body.residenceJurisdiction,
            declaredAt: at.toISOString(),
            updatedAt: at.toISOString(),
          };
        });
        return reply(saved, 200);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_profile_failed");
      }
    },

    async policyCatalog(): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      const { context } = result;
      try {
        const policies = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = await client.query(
            `SELECT policy_key, version, jurisdiction, title, summary, citations, required_for
               FROM patent.compliance_policies WHERE active
              ORDER BY policy_key, jurisdiction, version`,
          );
          return rows.rows.map((row) => ({
            policyKey: row.policy_key as string,
            version: row.version as string,
            jurisdiction: row.jurisdiction as string,
            title: row.title as string,
            summary: row.summary as string,
            citations: row.citations as string[],
            requiredFor: row.required_for as string,
          }));
        });
        return reply(policies, 200);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_policy_catalog_failed");
      }
    },

    async acceptUplClickthrough(input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      const { context } = result;
      const body = asBody(input);
      if (!isNonEmptyText(body.version, 80)) return failure(422, "Provide the current policy version.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const profile = await client.query<{ residence_jurisdiction: ResidenceJurisdiction }>(
            "SELECT residence_jurisdiction FROM patent.user_profiles WHERE tenant_id = $1 AND user_id = $2",
            [context.tenantId, context.userId],
          );
          if (!profile.rows[0]) return failure(409, "Declare your residence jurisdiction before accepting the UPL notice.");
          const jurisdiction = profile.rows[0].residence_jurisdiction === "IN" ? "IN" : "US";
          const policy = await currentPolicy(client, policyKeys.upl, jurisdiction);
          if (!policy) return policyNotReady("web.tenancy_upl_policy_missing");
          if (body.version !== policy.version) return failure(422, "Use the current policy version.");
          const accepted = await client.query<{ acceptance_id: string; citations: string[] }>(
            "SELECT acceptance_id, citations FROM patent.accept_policy($1, $2, $3, $4, $5)",
            [policyKeys.upl, policy.version, jurisdiction, JSON.stringify(asBody(body.attestation)), at.toISOString()],
          );
          const row = accepted.rows[0];
          if (!row) return failure(503, "Compliance configuration is temporarily unavailable.");
          return reply({
            acceptanceId: row.acceptance_id,
            policyKey: policyKeys.upl,
            policyVersion: policy.version,
            jurisdiction,
            citations: row.citations,
            acceptedAt: at.toISOString(),
          }, 201);
        });
      } catch (error) {
        return sqlFailure(error, "web.tenancy_upl_accept_failed");
      }
    },

    async acceptClientAuthorityAttestation(input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      const { context } = result;
      const body = asBody(input);
      if (context.tenantKind !== "firm") return failure(403, "Mode B firm tenancy is required for this attestation.");
      if (!isNonEmptyText(body.version, 80)) return failure(422, "Provide the current policy version.");
      if (body.clientAuthorityWarranted !== true || body.zdrInformedConsent !== true) {
        return failure(422, "Both client-authority and ABA 512 consent must be attested.");
      }
      if (body.matterId !== undefined && body.matterId !== null && !isUuid(body.matterId)) return failure(422, "Provide a valid matter id.");
      const matterId = body.matterId === undefined || body.matterId === null ? null : body.matterId;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const policyRes = await client.query<{ version: string }>(
            `SELECT version FROM patent.compliance_policies
              WHERE policy_key = $1 AND jurisdiction = 'GLOBAL' AND active
              ORDER BY created_at DESC, version DESC LIMIT 1`,
            [policyKeys.modeB],
          );
          if (!policyRes.rows[0]) return policyNotReady("web.tenancy_mode_b_policy_missing");
          if (body.version !== policyRes.rows[0].version) return failure(422, "Use the current policy version.");
          const attested = await client.query<{ attestation_id: string; citations: string[] }>(
            `SELECT attestation_id, citations FROM patent.attest_client_authority($1, $2, $3, $4, $5, $6)`,
            [matterId, body.version, true, true, JSON.stringify(asBody(body.attestation)), at.toISOString()],
          );
          const row = attested.rows[0];
          if (!row) return failure(503, "Compliance configuration is temporarily unavailable.");
          return reply({
            attestationId: row.attestation_id,
            matterId,
            policyKey: policyKeys.modeB,
            policyVersion: body.version,
            citations: row.citations,
            createdAt: at.toISOString(),
          }, 201);
        });
      } catch (error) {
        return sqlFailure(error, "web.tenancy_client_authority_failed");
      }
    },

    async acceptCrossBorderDisclosure(input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      const { context } = result;
      const body = asBody(input);
      if (!isNonEmptyText(body.version, 80)) return failure(422, "Provide the current policy version.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const profile = await client.query<{ residence_jurisdiction: ResidenceJurisdiction }>(
            "SELECT residence_jurisdiction FROM patent.user_profiles WHERE tenant_id = $1 AND user_id = $2",
            [context.tenantId, context.userId],
          );
          const residence = profile.rows[0]?.residence_jurisdiction;
          if (residence !== "IN" && residence !== "EU") {
            return failure(422, "Cross-border disclosure applies only to India or EU residents.");
          }
          const policy = await currentPolicy(client, policyKeys.crossBorder, residence);
          if (!policy) return policyNotReady("web.tenancy_cross_border_policy_missing");
          if (body.version !== policy.version) return failure(422, "Use the current policy version.");
          const disclosed = await client.query<{ disclosure_id: string; citations: string[] }>(
            "SELECT disclosure_id, citations FROM patent.accept_cross_border_disclosure($1, $2, $3)",
            [residence, body.version, at.toISOString()],
          );
          const row = disclosed.rows[0];
          if (!row) return failure(503, "Compliance configuration is temporarily unavailable.");
          return reply({
            disclosureId: row.disclosure_id,
            residenceJurisdiction: residence,
            policyKey: policyKeys.crossBorder,
            policyVersion: body.version,
            usOnlyProcessing: true,
            citations: row.citations,
            acceptedAt: at.toISOString(),
          }, 201);
        });
      } catch (error) {
        return sqlFailure(error, "web.tenancy_cross_border_failed");
      }
    },

    async upload(matterId: string, input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const { context } = result;
      const body = asBody(input);
      if (!isNonEmptyText(body.filename, 255)) return failure(422, "Provide a filename.");
      const filename = body.filename.trim();
      const sourceText = typeof body.contentText === "string" ? body.contentText : typeof body.text === "string" ? body.text : null;
      const content = sourceText === null ? null : Buffer.from(sourceText, "utf8");
      if (sourceText !== null && (!sourceText.trim() || content!.byteLength > 1024 * 1024)) {
        return failure(422, "Provide non-empty disclosure text of at most 1 MiB.");
      }
      const claimedHash = body.contentSha256;
      const actualHash = content ? createHash("sha256").update(content).digest("hex") : claimedHash;
      if (typeof actualHash !== "string" || !/^[0-9a-f]{64}$/.test(actualHash)) {
        return failure(422, "Provide a lowercase SHA-256 content hash.");
      }
      const contentSha256 = actualHash;
      const actualByteSize = content ? content.byteLength : body.byteSize;
      if (!Number.isInteger(actualByteSize) || (actualByteSize as number) <= 0) {
        return failure(422, "Provide a positive byte size.");
      }
      const byteSize = actualByteSize as number;
      if (content && ((claimedHash !== undefined && claimedHash !== contentSha256) || (body.byteSize !== undefined && body.byteSize !== byteSize))) {
        return failure(422, "The supplied content hash or byte size does not match the disclosure text.");
      }
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const matter = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          const profile = await client.query<{ residence_jurisdiction: ResidenceJurisdiction }>(
            "SELECT residence_jurisdiction FROM patent.user_profiles WHERE tenant_id = $1 AND user_id = $2",
            [context.tenantId, context.userId],
          );
          const residence = profile.rows[0]?.residence_jurisdiction;
          if (!residence) return failure(409, "Declare your residence jurisdiction before uploading.");
          const uplJurisdiction = residence === "IN" ? "IN" : "US";
          const uplPolicy = await currentPolicy(client, policyKeys.upl, uplJurisdiction);
          if (!uplPolicy) return policyNotReady("web.tenancy_upl_policy_missing");
          const uplAccepted = await client.query(
            `SELECT 1 FROM patent.policy_acceptances
              WHERE tenant_id = $1 AND user_id = $2 AND policy_key = $3
                AND policy_version = $4 AND jurisdiction = $5 LIMIT 1`,
            [context.tenantId, context.userId, policyKeys.upl, uplPolicy.version, uplJurisdiction],
          );
          if (!uplAccepted.rows[0]) return failure(403, "Complete the required UPL click-through before uploading.");
          if (context.tenantKind === "firm") {
            const modeBPolicy = await currentPolicy(client, policyKeys.modeB, "GLOBAL");
            if (!modeBPolicy) return policyNotReady("web.tenancy_mode_b_policy_missing");
            const attested = await client.query(
              `SELECT 1 FROM patent.client_authority_attestations
                WHERE tenant_id = $1 AND policy_key = $2 AND policy_version = $3
                  AND (matter_id IS NULL OR matter_id = $4) LIMIT 1`,
              [context.tenantId, policyKeys.modeB, modeBPolicy.version, matterId],
            );
            if (!attested.rows[0]) return failure(403, "Accept the Mode B DPA/ABA 512 client-authority attestation before uploading.");
          }
          if (residence === "IN" || residence === "EU") {
            const crossPolicy = await currentPolicy(client, policyKeys.crossBorder, residence);
            if (!crossPolicy) return policyNotReady("web.tenancy_cross_border_policy_missing");
            const disclosed = await client.query(
              `SELECT 1 FROM patent.cross_border_disclosures
                WHERE tenant_id = $1 AND user_id = $2 AND policy_key = $3
                  AND policy_version = $4 AND residence_jurisdiction = $5 LIMIT 1`,
              [context.tenantId, context.userId, policyKeys.crossBorder, crossPolicy.version, residence],
            );
            if (!disclosed.rows[0]) return failure(403, "Acknowledge the US-only cross-border processing disclosure before uploading.");
          }
          const uploadId = randomUUID();
          const inserted = await client.query(
            `INSERT INTO patent.matter_uploads
               (upload_id, tenant_id, matter_id, uploaded_by_user_id, filename, content_sha256, byte_size, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             RETURNING upload_id, filename, content_sha256, byte_size, created_at`,
            [uploadId, context.tenantId, matterId, context.userId, filename, contentSha256, byteSize, at.toISOString()],
          );
          if (content) {
            await storeUploadText(client, {
              tenantId: context.tenantId,
              matterId,
              uploadId,
              content,
              createdAt: at,
              keyCustody: options.keyCustody,
            });
          }
          await recordAudit(client, {
            tenantId: context.tenantId,
            matterId,
            actorUserId: context.userId,
            eventType: "matter_upload_created",
            subjectId: uploadId,
            details: { byteSize },
            createdAt: at,
          });
          const row = inserted.rows[0];
          return reply({
            uploadId: row.upload_id,
            matterId,
            uploadedByUserId: context.userId,
            filename: row.filename,
            contentSha256: row.content_sha256,
            byteSize: row.byte_size,
            createdAt: iso(row.created_at),
          }, 201);
        });
      } catch (error) {
        return sqlFailure(error, "web.tenancy_upload_failed");
      }
    },

    async inviteExternalGuest(matterId: string, input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const { context } = result;
      const body = asBody(input);
      if (!isNonEmptyText(body.guestUserId, 200)) return failure(422, "Provide the external guest user.");
      const guestUserId = body.guestUserId.trim();
      const role: unknown = body.role === undefined ? "guest_reader" : body.role;
      if (!isMatterRole(role)) return failure(422, "Provide a valid matter role.");
      try {
        const at = now();
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const invited = await client.query<{ member_id: string; external_tenant_id: string }>(
            "SELECT member_id, external_tenant_id FROM patent.invite_external_guest($1, $2, $3, $4)",
            [matterId, guestUserId, role, at.toISOString()],
          );
          const row = invited.rows[0];
          if (!row) return failure(503, "Tenancy is temporarily unavailable.");
          return reply({
            memberId: row.member_id,
            matterId,
            guestUserId,
            role,
            isExternalGuest: true,
            externalTenantId: row.external_tenant_id,
            createdAt: at.toISOString(),
          }, 201);
        });
      } catch (error) {
        return sqlFailure(error, "web.tenancy_guest_invite_failed");
      }
    },

    async grantMatterMember(matterId: string, input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const { context } = result;
      const body = asBody(input);
      if (!isNonEmptyText(body.userId, 200)) return failure(422, "Provide a user id.");
      const userId = body.userId.trim();
      if (!isMatterRole(body.role)) return failure(422, "Provide a valid matter role.");
      const role = body.role;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const member = await client.query(
            "SELECT 1 FROM patent.tenant_members WHERE tenant_id = $1 AND user_id = $2 AND revoked_at IS NULL",
            [context.tenantId, userId],
          );
          if (!member.rows[0]) return failure(422, "The user is not an active member of this firm.");
          const matter = await client.query("SELECT 1 FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          const memberId = randomUUID();
          await client.query(
            `INSERT INTO patent.matter_members
               (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id, granted_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, $5, false, NULL, $6, $7)`,
            [memberId, context.tenantId, matterId, userId, role, context.userId, at.toISOString()],
          );
          await recordAudit(client, {
            tenantId: context.tenantId,
            matterId,
            actorUserId: context.userId,
            eventType: "matter_member_granted",
            subjectId: memberId,
            details: { userId, role },
            createdAt: at,
          });
          return reply({
            memberId, matterId, tenantId: context.tenantId, userId,
            role, isExternalGuest: false, createdAt: at.toISOString(),
          }, 201);
        });
      } catch (error) {
        return sqlFailure(error, "web.tenancy_grant_member_failed");
      }
    },

    async listMatterMembers(matterId: string): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const { context } = result;
      try {
        const members = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = await client.query(
            `SELECT member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id,
                    granted_by_user_id, created_at, revoked_at, revoke_reason
               FROM patent.list_matter_members($1)`,
            [matterId],
          );
          return rows.rows.map(mapMember);
        });
        return reply(members, 200);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_list_members_failed");
      }
    },

    async revokeMatterMember(matterId: string, memberId: string, input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId) || !isUuid(memberId)) return failure(404, "Matter member not found.");
      const { context } = result;
      const body = asBody(input);
      if (!isNonEmptyText(body.reason, 1000)) return failure(422, "Provide a reason.");
      const reason = body.reason.trim();
      try {
        const at = now();
        const count = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const revoked = await client.query<{ count: number }>(
            "SELECT patent.revoke_matter_member($1, $2, $3, $4) AS count",
            [memberId, matterId, at.toISOString(), reason],
          );
          return revoked.rows[0]?.count ?? 0;
        });
        return count > 0 ? reply({ revoked: count }, 200) : failure(404, "Matter member not found.");
      } catch (error) {
        return sqlFailure(error, "web.tenancy_revoke_member_failed");
      }
    },

    async blockEthicalWall(matterId: string, input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const { context } = result;
      const body = asBody(input);
      if (!isNonEmptyText(body.blockedUserId, 200)) return failure(422, "Provide the user to block.");
      const blockedUserId = body.blockedUserId.trim();
      if (!isNonEmptyText(body.reason, 1000)) return failure(422, "Provide a reason.");
      const reason = body.reason.trim();
      try {
        const at = now();
        const blockId = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const row = await client.query<{ id: string }>(
            "SELECT patent.block_ethical_wall($1, $2, $3, $4) AS id",
            [matterId, blockedUserId, reason, at.toISOString()],
          );
          return row.rows[0]?.id;
        });
        return blockId ? reply({ blockId, matterId, blockedUserId, createdAt: at.toISOString() }, 201) : failure(503, "Tenancy is temporarily unavailable.");
      } catch (error) {
        return sqlFailure(error, "web.tenancy_block_wall_failed");
      }
    },

    async requestBreakGlass(matterId: string, input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const { context } = result;
      const body = asBody(input);
      const subjectUserId = body.subjectUserId === undefined ? context.userId : body.subjectUserId;
      if (!isNonEmptyText(subjectUserId, 200)) return failure(422, "Provide the Break-Glass subject.");
      const subject = subjectUserId.trim();
      if (!isNonEmptyText(body.reason, 1000)) return failure(422, "Provide a reason.");
      const reason = body.reason.trim();
      const hours = body.hours === undefined ? 4 : body.hours;
      if (!Number.isInteger(hours) || (hours as number) < 1 || (hours as number) > 4) {
        return failure(422, "Break-Glass Sessions are limited to 1-4 hours.");
      }
      const hoursValue = hours as number;
      try {
        const at = now();
        const sessionId = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const row = await client.query<{ id: string }>(
            "SELECT patent.request_break_glass($1, $2, $3, $4, $5) AS id",
            [matterId, subject, reason, at.toISOString(), hoursValue],
          );
          return row.rows[0]?.id;
        });
        if (!sessionId) return failure(503, "Tenancy is temporarily unavailable.");
        return reply({
          sessionId, matterId, subjectUserId: subject, reason,
          hours: hoursValue, createdAt: at.toISOString(),
          expiresAt: new Date(at.getTime() + hoursValue * 3_600_000).toISOString(),
        }, 201);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_break_glass_request_failed");
      }
    },

    async approveBreakGlass(sessionId: string): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(sessionId)) return failure(404, "Break-Glass Session not found.");
      const { context } = result;
      try {
        const at = now();
        const approvalId = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const row = await client.query<{ id: string }>(
            "SELECT patent.approve_break_glass($1, $2) AS id",
            [sessionId, at.toISOString()],
          );
          return row.rows[0]?.id;
        });
        return approvalId ? reply({ approvalId, sessionId, approvedAt: at.toISOString() }, 201) : failure(503, "Tenancy is temporarily unavailable.");
      } catch (error) {
        return sqlFailure(error, "web.tenancy_break_glass_approve_failed");
      }
    },

    async requestHandoff(matterId: string, input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const { context } = result;
      const body = asBody(input);
      if (!isNonEmptyText(body.targetOrgId, 200)) return failure(422, "Provide the target firm Organization.");
      if (!isNonEmptyText(body.targetUserId, 200)) return failure(422, "Provide the target firm practitioner.");
      const targetOrgId = body.targetOrgId.trim();
      const targetUserId = body.targetUserId.trim();
      if (body.reason !== undefined && body.reason !== null && (typeof body.reason !== "string" || body.reason.trim().length > 1000)) {
        return failure(422, "Provide a shorter reason.");
      }
      const handoffReason = typeof body.reason === "string" ? body.reason.trim() : null;
      try {
        const at = now();
        const row = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const res = await client.query<{ handoff_id: string; guest_member_id: string; target_tenant_id: string; status: string }>(
            "SELECT handoff_id, guest_member_id, target_tenant_id, status FROM patent.request_handoff($1, $2, $3, $4, $5)",
            [matterId, targetOrgId, targetUserId, handoffReason, at.toISOString()],
          );
          return res.rows[0] ?? null;
        });
        if (!row) return failure(503, "Tenancy is temporarily unavailable.");
        return reply({
          handoffId: row.handoff_id,
          matterId,
          guestMemberId: row.guest_member_id,
          targetTenantId: row.target_tenant_id,
          status: row.status,
          createdAt: at.toISOString(),
        }, 201);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_request_handoff_failed");
      }
    },

    async decideHandoff(handoffId: string, input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(handoffId)) return failure(404, "Handoff not found.");
      const { context } = result;
      const body = asBody(input);
      if (body.decision !== "transfer" && body.decision !== "copy") return failure(422, "Decide between transfer or copy.");
      const decision = body.decision;
      if (body.reason !== undefined && body.reason !== null && (typeof body.reason !== "string" || body.reason.trim().length > 1000)) {
        return failure(422, "Provide a shorter reason.");
      }
      const decisionReason = typeof body.reason === "string" ? body.reason.trim() : null;
      try {
        const at = now();
        const row = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const res = await client.query<{ handoff_id: string; status: string; result_matter_id: string; target_tenant_id: string }>(
            "SELECT handoff_id, status, result_matter_id, target_tenant_id FROM patent.decide_handoff($1, $2, $3, $4)",
            [handoffId, decision, decisionReason, at.toISOString()],
          );
          return res.rows[0] ?? null;
        });
        if (!row) return failure(503, "Tenancy is temporarily unavailable.");
        return reply({
          handoffId: row.handoff_id,
          status: row.status,
          resultMatterId: row.result_matter_id,
          targetTenantId: row.target_tenant_id,
          decidedAt: at.toISOString(),
        }, 200);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_decide_handoff_failed");
      }
    },

    async listHandoffs(): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      const { context } = result;
      try {
        const handoffs = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = await client.query(
            `SELECT handoff_id, tenant_id, matter_id, target_tenant_id, target_user_id, requested_by_user_id,
                    reason, status, guest_member_id, result_matter_id, decision_mode, decision_reason,
                    decided_by_user_id, decided_at, created_at
               FROM patent.matter_handoffs ORDER BY created_at, handoff_id`,
          );
          return rows.rows.map(mapHandoff);
        });
        return reply(handoffs, 200);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_list_handoffs_failed");
      }
    },

    async registerPractitionerVerification(input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      const { context } = result;
      const body = asBody(input);
      if (!isNonEmptyText(body.userId, 200)) return failure(422, "Provide the target user.");
      const targetUserId = body.userId.trim();
      if (body.jurisdiction !== "US" && body.jurisdiction !== "IN") return failure(422, "Jurisdiction must be US or IN.");
      const jurisdiction = body.jurisdiction;
      if (!isNonEmptyText(body.registrationNumber, 120)) return failure(422, "Provide the public registration number.");
      const registrationNumber = body.registrationNumber.trim();
      if (!isNonEmptyText(body.registerName, 200)) return failure(422, "Provide the public register name.");
      const registerName = body.registerName.trim();
      if (!isRecord(body.evidence) ||
          !isNonEmptyText(body.evidence.sourceUrl, 2000) ||
          !isNonEmptyText(body.evidence.checkedAt, 80) ||
          typeof body.evidence.snapshotSha256 !== "string" ||
          !/^[0-9a-f]{64}$/.test(body.evidence.snapshotSha256)) {
        return failure(422, "Provide stored public-register verification evidence.");
      }
      const verifiedAt = now();
      let expiresAt: Date;
      if (body.expiresAt !== undefined) {
        if (typeof body.expiresAt !== "string") return failure(422, "Verification expiry must be an ISO timestamp.");
        expiresAt = new Date(body.expiresAt);
        if (Number.isNaN(expiresAt.getTime())) return failure(422, "Verification expiry must be an ISO timestamp.");
      } else {
        expiresAt = new Date(verifiedAt.getTime() + 364 * 24 * 3_600_000);
      }
      try {
        const row = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: verifiedAt }, async (client) => {
          const res = await client.query<{ id: string }>(
            "SELECT patent.register_practitioner_verification($1, $2, $3, $4, $5, $6, $7) AS id",
            [
              targetUserId, jurisdiction, registrationNumber, registerName,
              JSON.stringify(body.evidence), verifiedAt.toISOString(), expiresAt.toISOString(),
            ],
          );
          return res.rows[0]?.id;
        });
        if (!row) return failure(503, "Tenancy is temporarily unavailable.");
        return reply({
          verificationId: row,
          userId: targetUserId,
          jurisdiction,
          registrationNumber,
          registerName,
          evidence: body.evidence,
          verifiedAt: verifiedAt.toISOString(),
          expiresAt: expiresAt.toISOString(),
        }, 201);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_register_practitioner_failed");
      }
    },

    async practitionerStatus(userId: string, jurisdiction: string): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isNonEmptyText(userId, 200)) return failure(422, "Provide a user id.");
      const targetUserId = userId.trim();
      if (jurisdiction !== "US" && jurisdiction !== "IN") return failure(422, "Jurisdiction must be US or IN.");
      const targetJurisdiction = jurisdiction;
      const { context } = result;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const verified = await client.query<{ verified: boolean }>(
            "SELECT patent.is_verified_practitioner($1, $2, $3, $4) AS verified",
            [context.tenantId, targetUserId, targetJurisdiction, at.toISOString()],
          );
          const latest = await client.query(
            `SELECT verification_id, registration_number, register_name, evidence, verified_at, expires_at
               FROM patent.practitioner_verifications
              WHERE tenant_id = $1 AND user_id = $2 AND jurisdiction = $3
              ORDER BY verified_at DESC, created_at DESC LIMIT 1`,
            [context.tenantId, targetUserId, targetJurisdiction],
          );
          const row = latest.rows[0];
          if (!row) {
            return reply({ userId: targetUserId, jurisdiction: targetJurisdiction, verified: false, expired: false, expiresAt: null }, 200);
          }
          const expired = new Date(row.expires_at).getTime() <= at.getTime();
          return reply({
            userId: targetUserId,
            jurisdiction: targetJurisdiction,
            verificationId: row.verification_id,
            verified: Boolean(verified.rows[0]?.verified) && !expired,
            expired,
            expiresAt: iso(row.expires_at),
            verifiedAt: iso(row.verified_at),
            registrationNumber: row.registration_number,
            registerName: row.register_name,
            evidence: row.evidence,
          }, 200);
        });
      } catch (error) {
        return sqlFailure(error, "web.tenancy_practitioner_status_failed");
      }
    },

    async exercisePractitionerAuthority(matterId: string, input: unknown): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const { context } = result;
      const body = asBody(input);
      if (!isAuthorityAction(body.actionType)) return failure(422, "Provide a valid practitioner authority action.");
      const actionType = body.actionType;
      if (body.jurisdiction !== "US" && body.jurisdiction !== "IN") return failure(422, "Jurisdiction must be US or IN.");
      const jurisdiction = body.jurisdiction;
      if (!isNonEmptyText(body.reason, 1000)) return failure(422, "Provide a reason.");
      const reason = body.reason.trim();
      if (body.details !== undefined && !isRecord(body.details)) return failure(422, "Provide valid action details.");
      try {
        const at = now();
        const actionId = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const res = await client.query<{ id: string }>(
            "SELECT patent.exercise_practitioner_authority($1, $2, $3, $4, $5, $6) AS id",
            [matterId, actionType, jurisdiction, reason, JSON.stringify(asBody(body.details)), at.toISOString()],
          );
          return res.rows[0]?.id;
        });
        if (!actionId) return failure(503, "Tenancy is temporarily unavailable.");
        return reply({
          actionId, matterId, actionType, jurisdiction,
          exercisedAt: at.toISOString(),
        }, 201);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_practitioner_authority_failed");
      }
    },

    async listAuthorityActions(matterId: string): Promise<Response> {
      const result = await actorContext();
      if ("denied" in result) return result.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const { context } = result;
      try {
        const actions = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: now() }, async (client) => {
          const rows = await client.query(
            `SELECT action_id, matter_id, actor_user_id, action_type, jurisdiction, verification_id, reason, details, created_at
               FROM patent.practitioner_authority_actions WHERE matter_id = $1 ORDER BY created_at, action_id`,
            [matterId],
          );
          return rows.rows.map((row) => ({
            actionId: row.action_id as string,
            matterId: row.matter_id as string,
            actorUserId: row.actor_user_id as string,
            actionType: row.action_type as string,
            jurisdiction: row.jurisdiction as string,
            verificationId: row.verification_id as string,
            reason: row.reason as string,
            details: row.details as Record<string, unknown>,
            createdAt: iso(row.created_at),
          }));
        });
        return reply(actions, 200);
      } catch (error) {
        return sqlFailure(error, "web.tenancy_list_authority_failed");
      }
    },
  };
}
