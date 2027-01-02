import type { NextRequest } from "next/server";
import { jsonError, jsonOk } from "../../../../src/api-guard";
import { getWebDatabasePool } from "../../../../src/database";
import { enterpriseFlags, makeEnterpriseGovernanceOperations } from "../../../../src/enterprise-governance";
import { makeSiemOperations } from "../../../../src/siem";
import { isNonEmptyText, provisionContext, requireVerifiedIdentity, withTenantContext } from "../../../../src/tenancy";
import { getWorkosConfig } from "../../../../src/workos-config";
import { withWorkosRequest, type WorkosIdentity } from "../../../../src/workos-request";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const identity = (await readIdentity()) as WorkosIdentity | null;
    if (!identity) return jsonError(401, "UNAUTHENTICATED", "Sign in to continue.");
    if (!requireVerifiedIdentity(identity)) return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to continue.");
    const pool = getWebDatabasePool();
    const now = new Date();
    const ctx = await provisionContext(pool, identity, now);

    const govOps = makeEnterpriseGovernanceOperations(pool, readIdentity);
    const cerRes = await govOps.evaluateComplianceEvidence();
    const cerData = cerRes.status === 200 ? await cerRes.json() : null;
    const gateEntries = await Promise.all(
      enterpriseFlags.map(async (flag) => {
        const res = await govOps.evaluateEnterpriseGate(flag);
        return [flag, res.status === 200 ? await res.json() : { allowed: false, flag }] as const;
      }),
    );
    const gateData = { cer: cerData, flags: Object.fromEntries(gateEntries) };

    return withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
      const entRes = await client.query<Record<string, unknown>>(
        `SELECT e.entitlement_id, e.plan, e.config_version, e.status, e.overrides, e.started_at, b.config
           FROM patent.tenant_entitlements e
           JOIN patent.billing_configs b ON b.plan = e.plan AND b.version = e.config_version
          WHERE e.tenant_id = $1 AND e.status = 'active'
          LIMIT 1`,
        [ctx.tenantId],
      );
      const usageRes = await client.query<Record<string, unknown>>(
        `SELECT kind, count(*)::int AS count, COALESCE(SUM(cost_usd), 0)::float8 AS total_cost_usd,
                COALESCE(SUM(quantity), 0)::float8 AS total_quantity
           FROM patent.usage_ledger
          WHERE tenant_id = $1
          GROUP BY kind`,
        [ctx.tenantId],
      );
      const ceilRes = await client.query<Record<string, unknown>>(
        `SELECT month_start, ceiling_usd::float8 AS ceiling_usd, set_by_user_id, reason, updated_at
           FROM patent.org_monthly_ceilings
          WHERE tenant_id = $1
          ORDER BY month_start DESC
          LIMIT 1`,
        [ctx.tenantId],
      );
      const siemSubsRes = await client.query<Record<string, unknown>>(
        `SELECT subscription_id, target_type, endpoint_url, enabled, created_at
           FROM patent.siem_subscriptions
          WHERE tenant_id = $1
          ORDER BY created_at DESC`,
        [ctx.tenantId],
      );
      const kmsRes = await client.query<Record<string, unknown>>(
        `SELECT config_id, region, cmk_arn, bucket, status, key_state, activated_at, updated_at
           FROM patent.byo_kms_config
          WHERE tenant_id = $1
          ORDER BY updated_at DESC LIMIT 1`,
        [ctx.tenantId],
      );
      const plRes = await client.query<Record<string, unknown>>(
        `SELECT config_id, provider, region, neon_endpoint, kms_endpoint, s3_endpoint, siem_endpoint, required, status, updated_at
           FROM patent.private_link_configs
          WHERE tenant_id = $1
          ORDER BY updated_at DESC LIMIT 1`,
        [ctx.tenantId],
      );
      const practRes = await client.query<Record<string, unknown>>(
        `SELECT verification_id, user_id, jurisdiction, registration_number, register_name,
                verified_at, expires_at
           FROM patent.practitioner_verifications
          WHERE tenant_id = $1
          ORDER BY verified_at DESC LIMIT 50`,
        [ctx.tenantId],
      );

      return jsonOk({
        tenantId: ctx.tenantId,
        tenantKind: ctx.tenantKind,
        orgRole: ctx.orgRole,
        platformOperator: Boolean(identity.platformOperator),
        entitlement: entRes.rows[0] ?? null,
        usageSummary: usageRes.rows,
        monthlyCeiling: ceilRes.rows[0] ?? null,
        enterpriseFlags,
        gates: gateData,
        siemSubscriptions: siemSubsRes.rows,
        kmsConfig: kmsRes.rows[0] ?? null,
        privateLinkConfig: plRes.rows[0] ?? null,
        practitioners: practRes.rows,
      });
    });
  });
}

export async function POST(request: NextRequest) {
  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const identity = (await readIdentity()) as WorkosIdentity | null;
    if (!identity) return jsonError(401, "UNAUTHENTICATED", "Sign in to continue.");
    if (!requireVerifiedIdentity(identity)) return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to continue.");
    const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
    const action = typeof body?.action === "string" ? body.action : "";
    const pool = getWebDatabasePool();
    const now = new Date();
    const ctx = await provisionContext(pool, identity, now);

    if (action === "set_monthly_ceiling") {
      const ceiling = Number(body?.ceilingUsd);
      if (!Number.isFinite(ceiling) || ceiling <= 0 || ceiling > 100_000) {
        return jsonError(422, "INVALID_CEILING", "Provide a monthly ceiling between $0.01 and $100,000.");
      }
      const reason = isNonEmptyText(body?.reason, 300) ? body.reason.trim() : "Updated via organization settings";
      const monthStart = `${now.getUTCFullYear()}-${String(now.getUTCMonth() + 1).padStart(2, "0")}-01`;
      try {
        return await withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.set_org_monthly_ceiling($1, $2::date, $3, $4, $5, $6)",
            [ctx.tenantId, monthStart, ceiling, ctx.userId, reason, now.toISOString()],
          );
          return jsonOk({ monthlyCeilingUsd: ceiling, monthStart, result: res.rows[0] ?? null });
        });
      } catch (error) {
        const pgCode = typeof error === "object" && error !== null && "code" in error ? String((error as { code?: unknown }).code) : "";
        if (pgCode === "42501") {
          return jsonError(403, "FORBIDDEN", "Only tenant owners, admins, or compliance actors can change the monthly spend ceiling.");
        }
        if (pgCode === "22023") {
          return jsonError(422, "INVALID_CEILING", "Provide a valid spend ceiling and reason.");
        }
        return jsonError(503, "CEILING_UPDATE_FAILED", "Could not update monthly spend ceiling.");
      }
    }

    if (action === "create_siem_subscription") {
      const siem = makeSiemOperations(pool, readIdentity);
      return siem.createSubscription(body);
    }

    if (action === "ingest_platform_audit") {
      const siem = makeSiemOperations(pool, readIdentity);
      return siem.ingestPlatformAuditEvents(body);
    }

    return jsonError(422, "UNKNOWN_ACTION", "Unsupported enterprise governance action.");
  });
}
