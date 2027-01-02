import type { NextRequest } from "next/server";
import { jsonError, jsonOk } from "../../../../../../../src/api-guard";
import { getWebDatabasePool } from "../../../../../../../src/database";
import { makeIdsLedgerOperations } from "../../../../../../../src/ids-ledger";
import { isUuid, provisionContext, requireVerifiedIdentity, withTenantContext } from "../../../../../../../src/tenancy";
import { getWorkosConfig } from "../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../src/workos-request";

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const identity = await readIdentity();
    if (!identity) return jsonError(401, "UNAUTHENTICATED", "Sign in to continue.");
    if (!requireVerifiedIdentity(identity)) return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to continue.");
    if (!isUuid(matterId)) return jsonError(404, "MATTER_NOT_FOUND", "Matter not found.");
    const pool = getWebDatabasePool();
    const now = new Date();
    const ctx = await provisionContext(pool, identity, now);
    return withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
      const m = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
      if (!m.rows[0]) return jsonError(404, "MATTER_NOT_FOUND", "Matter not found.");
      const res = await client.query<Record<string, unknown>>(
        `SELECT submission_id, application_number, status, counted_item_count, cumulative_item_count,
                tier_fee_dollars, fee_due_dollars, created_at
           FROM patent.ids_submissions
          WHERE tenant_id = $1 AND matter_id = $2
          ORDER BY created_at DESC LIMIT 50`,
        [ctx.tenantId, matterId],
      );
      return jsonOk(res.rows);
    });
  });
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), async (identity) =>
    makeIdsLedgerOperations(getWebDatabasePool(), identity).createSubmission(
      matterId, await request.json().catch(() => null)));
}
