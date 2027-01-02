import type { NextRequest } from "next/server";
import { jsonError, jsonOk } from "../../../../../../src/api-guard";
import { getWebDatabasePool } from "../../../../../../src/database";
import { makeDocketingOperations } from "../../../../../../src/docketing";
import { isUuid, provisionContext, requireVerifiedIdentity, withTenantContext } from "../../../../../../src/tenancy";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";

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
      const families = await client.query(
        "SELECT * FROM patent.patent_families WHERE tenant_id = $1 AND matter_id = $2 ORDER BY created_at DESC",
        [ctx.tenantId, matterId],
      );
      const apps = await client.query(
        "SELECT * FROM patent.applications WHERE tenant_id = $1 AND matter_id = $2 ORDER BY created_at DESC",
        [ctx.tenantId, matterId],
      );
      const events = await client.query(
        "SELECT * FROM patent.docket_events WHERE tenant_id = $1 AND matter_id = $2 ORDER BY recorded_at DESC, created_at DESC LIMIT 100",
        [ctx.tenantId, matterId],
      );
      const deadlines = await client.query(
        "SELECT * FROM patent.deadline_instances WHERE tenant_id = $1 AND matter_id = $2 ORDER BY due_date ASC NULLS LAST",
        [ctx.tenantId, matterId],
      );
      const reminders = await client.query(
        "SELECT * FROM patent.internal_reminders WHERE tenant_id = $1 AND matter_id = $2 ORDER BY remind_at ASC",
        [ctx.tenantId, matterId],
      );
      const incidents = await client.query(
        `SELECT i.*, EXISTS (SELECT 1 FROM patent.incident_resolutions r WHERE r.incident_id = i.incident_id) AS resolved
           FROM patent.missed_deadline_incidents i
          WHERE i.tenant_id = $1 AND i.matter_id = $2
          ORDER BY i.created_at DESC`,
        [ctx.tenantId, matterId],
      );
      return jsonOk({
        matterId,
        icsUrl: `/api/docket/ics?matterId=${matterId}`,
        families: families.rows,
        applications: apps.rows,
        events: events.rows,
        deadlines: deadlines.rows,
        reminders: reminders.rows,
        incidents: incidents.rows,
      });
    });
  });
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  const body = (await request.json().catch(() => null)) as Record<string, unknown> | null;
  const action = typeof body?.action === "string" ? body.action : "";

  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const ops = makeDocketingOperations(getWebDatabasePool(), readIdentity);
    switch (action) {
      case "create_family":
        return ops.createFamily(matterId, body);
      case "create_application":
        return ops.createApplication(matterId, body);
      case "record_event":
        return ops.recordEvent(String(body?.applicationId ?? ""), body);
      case "confirm_event":
        return ops.confirmEvent(String(body?.eventId ?? ""), body);
      case "correct_event":
        return ops.correctEvent(String(body?.eventId ?? ""), body);
      case "satisfy_deadline":
        return ops.satisfyDeadline(String(body?.deadlineInstanceId ?? ""), body);
      case "not_applicable":
        return ops.markDeadlineNotApplicable(String(body?.deadlineInstanceId ?? ""), body);
      case "extend_deadline":
        return ops.extendDeadline(String(body?.deadlineInstanceId ?? ""), body);
      case "override_deadline":
        return ops.overrideDeadline(String(body?.deadlineInstanceId ?? ""), body);
      case "accept_later_deadline":
        return ops.acceptLaterDeadline(String(body?.deadlineInstanceId ?? ""));
      case "declare_missed":
        return ops.declareMissed(String(body?.deadlineInstanceId ?? ""), body);
      case "record_late_evidence":
        return ops.recordLateEvidence(String(body?.incidentId ?? ""), body);
      case "complete_remediation":
        return ops.completeRemediationItem(String(body?.itemId ?? ""));
      case "resolve_incident":
        return ops.resolveIncident(String(body?.incidentId ?? ""), body);
      case "create_reminder":
        return ops.createInternalReminder(String(body?.applicationId ?? ""), body);
      case "compute_annuities":
        return ops.computeAnnuitySchedule(String(body?.applicationId ?? ""));
      default:
        return jsonError(422, "UNKNOWN_DOCKET_ACTION", "Unsupported docketing action.");
    }
  });
}
