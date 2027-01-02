import type { NextRequest } from "next/server";
import { jsonError } from "../../../../src/api-guard";
import { getWebDatabasePool } from "../../../../src/database";
import { isUuid, provisionContext, requireVerifiedIdentity, withTenantContext } from "../../../../src/tenancy";
import { getWorkosConfig } from "../../../../src/workos-config";
import { withWorkosRequest } from "../../../../src/workos-request";

export const dynamic = "force-dynamic";

function formatDateCompact(value: unknown): string | null {
  if (!value) return null;
  if (value instanceof Date) {
    const y = value.getUTCFullYear();
    const m = String(value.getUTCMonth() + 1).padStart(2, "0");
    const d = String(value.getUTCDate()).padStart(2, "0");
    return `${y}${m}${d}`;
  }
  const str = String(value).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(str) ? str.replaceAll("-", "") : null;
}

function escapeIcsText(value: string): string {
  return value.replaceAll("\\", "\\\\").replaceAll(";", "\\;").replaceAll(",", "\\,").replaceAll("\n", "\\n");
}

export async function GET(request: NextRequest) {
  const matterId = new URL(request.url).searchParams.get("matterId");
  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const identity = await readIdentity();
    if (!identity) return jsonError(401, "UNAUTHENTICATED", "Sign in to continue.");
    if (!requireVerifiedIdentity(identity)) return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to continue.");
    if (matterId && !isUuid(matterId)) return jsonError(422, "INVALID_MATTER_ID", "Invalid matterId filter.");

    const pool = getWebDatabasePool();
    const now = new Date();
    const ctx = await provisionContext(pool, identity, now);
    const result = await withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
      if (matterId) {
        const m = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
        if (!m.rows[0]) return { notFound: true as const, rows: [] as Array<Record<string, unknown>> };
      }
      const res = matterId
        ? await client.query<Record<string, unknown>>(
            `SELECT d.deadline_instance_id, d.rule_key, d.office, d.due_date, d.status, d.citation, a.application_number
               FROM patent.deadline_instances d
               JOIN patent.applications a ON a.application_id = d.application_id
              WHERE d.tenant_id = $1 AND d.matter_id = $2 AND d.due_date IS NOT NULL
                AND d.status NOT IN ('superseded', 'not_applicable')
              ORDER BY d.due_date ASC`,
            [ctx.tenantId, matterId],
          )
        : await client.query<Record<string, unknown>>(
            `SELECT d.deadline_instance_id, d.rule_key, d.office, d.due_date, d.status, d.citation, a.application_number
               FROM patent.deadline_instances d
               JOIN patent.applications a ON a.application_id = d.application_id
              WHERE d.tenant_id = $1 AND d.due_date IS NOT NULL
                AND d.status NOT IN ('superseded', 'not_applicable')
              ORDER BY d.due_date ASC
              LIMIT 500`,
            [ctx.tenantId],
          );
      return { notFound: false as const, rows: res.rows };
    });
    if (result.notFound) {
      return jsonError(404, "MATTER_NOT_FOUND", "Matter not found.");
    }
    const rows = result.rows;

    const dtstamp = now.toISOString().replace(/[-:]/g, "").slice(0, 15) + "Z";
    const lines = [
      "BEGIN:VCALENDAR",
      "VERSION:2.0",
      "PRODID:-//Patent Studio//Docket Calendar//EN",
      "CALSCALE:GREGORIAN",
      "X-WR-CALNAME:Patent Studio Docket (Content-Free)",
    ];
    for (const row of rows) {
      const dt = formatDateCompact(row.due_date);
      if (!dt) continue;
      // Content-free summary & description (no confidential invention titles or claims in ICS).
      lines.push(
        "BEGIN:VEVENT",
        `UID:${row.deadline_instance_id}@docket.patentxts.online`,
        `DTSTAMP:${dtstamp}`,
        `DTSTART;VALUE=DATE:${dt}`,
        `SUMMARY:${escapeIcsText(`[${row.office}] ${row.rule_key} (${row.status})`)}`,
        `DESCRIPTION:${escapeIcsText(`Application: ${row.application_number} | Citation: ${row.citation ?? "Statutory rule"}`)}`,
        "END:VEVENT",
      );
    }
    lines.push("END:VCALENDAR", "");
    const payload = lines.join("\r\n");
    return new Response(payload, {
      status: 200,
      headers: {
        "content-type": "text/calendar; charset=utf-8",
        "content-disposition": `attachment; filename="${matterId ? `docket-${matterId}.ics` : "patent-studio-docket.ics"}"`,
        "cache-control": "private, no-store",
        "x-content-type-options": "nosniff",
      },
    });
  });
}
