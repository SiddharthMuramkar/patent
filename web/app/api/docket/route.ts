import type { NextRequest } from "next/server";
import { jsonError, jsonOk } from "../../../src/api-guard";
import { getWebDatabasePool } from "../../../src/database";
import { provisionContext, requireVerifiedIdentity, withTenantContext } from "../../../src/tenancy";
import { getWorkosConfig } from "../../../src/workos-config";
import { withWorkosRequest } from "../../../src/workos-request";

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
      const appsRes = await client.query<Record<string, unknown>>(
        `SELECT a.application_id, a.matter_id, a.office, a.application_number, a.application_type,
                a.filing_date, a.priority_date, a.status, m.title AS matter_title
           FROM patent.applications a
           JOIN patent.matters m ON m.matter_id = a.matter_id
          WHERE a.tenant_id = $1
          ORDER BY a.created_at DESC
          LIMIT 100`,
        [ctx.tenantId],
      );
      const deadlinesRes = await client.query<Record<string, unknown>>(
        `SELECT d.deadline_instance_id, d.matter_id, d.application_id, d.rule_key,
                d.office, d.due_date, d.due_at, d.status, d.citation, d.statutory, d.cadence,
                a.application_number, m.title AS matter_title
           FROM patent.deadline_instances d
           JOIN patent.applications a ON a.application_id = d.application_id
           JOIN patent.matters m ON m.matter_id = d.matter_id
          WHERE d.tenant_id = $1
          ORDER BY d.due_date ASC NULLS LAST, d.created_at DESC
          LIMIT 200`,
        [ctx.tenantId],
      );
      const incidentsRes = await client.query<Record<string, unknown>>(
        `SELECT i.incident_id, i.matter_id, i.application_id, i.deadline_instance_id, i.jurisdiction,
                i.reason, i.created_at,
                EXISTS (SELECT 1 FROM patent.incident_resolutions r WHERE r.incident_id = i.incident_id) AS resolved
           FROM patent.missed_deadline_incidents i
          WHERE i.tenant_id = $1
          ORDER BY i.created_at DESC
          LIMIT 50`,
        [ctx.tenantId],
      );
      const notifRes = await client.query<Record<string, unknown>>(
        `SELECT notification_id, matter_id, application_id, deadline_instance_id, channel, bucket,
                alert_type, status, scheduled_for, sent_at
           FROM patent.deadline_notification
          WHERE tenant_id = $1 AND recipient_user_id = $2
          ORDER BY created_at DESC
          LIMIT 50`,
        [ctx.tenantId, ctx.userId],
      );
      return jsonOk({
        tenantId: ctx.tenantId,
        icsUrl: "/api/docket/ics",
        applications: appsRes.rows,
        deadlines: deadlinesRes.rows,
        incidents: incidentsRes.rows,
        notifications: notifRes.rows,
      });
    });
  });
}
