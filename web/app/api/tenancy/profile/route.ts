import type { NextRequest } from "next/server";
import { jsonError, jsonOk } from "../../../../src/api-guard";
import { getWebDatabasePool } from "../../../../src/database";
import { provisionContext, requireVerifiedIdentity, withTenantContext } from "../../../../src/tenancy";
import { getWorkosConfig } from "../../../../src/workos-config";
import { withWorkosRequest } from "../../../../src/workos-request";
import { withTenancy } from "../../../../src/workos-tenancy";

export const dynamic = "force-dynamic";

export async function GET(request: NextRequest) {
  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const identity = await readIdentity();
    if (!identity) return jsonError(401, "UNAUTHENTICATED", "Sign in to continue.");
    if (!requireVerifiedIdentity(identity)) return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to continue.");
    const pool = getWebDatabasePool();
    const now = new Date();
    const ctx = await provisionContext(pool, identity, now);
    return withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
      const profileRes = await client.query<{ residence_jurisdiction: string; declared_at: Date; updated_at: Date }>(
        "SELECT residence_jurisdiction, declared_at, updated_at FROM patent.user_profiles WHERE tenant_id = $1 AND user_id = $2",
        [ctx.tenantId, ctx.userId],
      );
      const accRes = await client.query<Record<string, unknown>>(
        `SELECT acceptance_id, policy_key, policy_version, jurisdiction, accepted_at
           FROM patent.policy_acceptances
          WHERE tenant_id = $1 AND user_id = $2
          ORDER BY accepted_at DESC`,
        [ctx.tenantId, ctx.userId],
      );
      const cbRes = await client.query<Record<string, unknown>>(
        `SELECT disclosure_id, residence_jurisdiction, policy_key, policy_version, accepted_at
           FROM patent.cross_border_disclosures
          WHERE tenant_id = $1 AND user_id = $2
          ORDER BY accepted_at DESC`,
        [ctx.tenantId, ctx.userId],
      );
      const caRes = await client.query<Record<string, unknown>>(
        `SELECT attestation_id, matter_id, policy_key, policy_version, created_at
           FROM patent.client_authority_attestations
          WHERE tenant_id = $1 AND user_id = $2
          ORDER BY created_at DESC`,
        [ctx.tenantId, ctx.userId],
      );
      const row = profileRes.rows[0] ?? null;
      return jsonOk({
        tenantId: ctx.tenantId,
        tenantKind: ctx.tenantKind,
        orgRole: ctx.orgRole,
        userId: ctx.userId,
        email: ctx.email,
        residenceJurisdiction: row?.residence_jurisdiction ?? null,
        declaredAt: row?.declared_at ? new Date(row.declared_at).toISOString() : null,
        policyAcceptances: accRes.rows,
        crossBorderDisclosures: cbRes.rows,
        clientAuthorityAttestations: caRes.rows,
      });
    });
  });
}

export async function POST(request: NextRequest) {
  return withTenancy(request, async (ops) =>
    ops.setResidenceJurisdiction(await request.json().catch(() => null)));
}
