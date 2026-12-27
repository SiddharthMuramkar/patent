import { createHash, randomBytes, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import { provisionContext, requireVerifiedIdentity, withTenantContext } from "./tenancy";

export const notificationRoles = [
  "assignee", "matter_lead", "practitioner_reviewer", "tenant_owner",
] as const;
export type NotificationRole = (typeof notificationRoles)[number];

export const alertTypes = [
  "deadline_reminder", "earlier_date_applied", "missed_declared", "digest", "heartbeat_alert", "rule_upgrade",
] as const;
export type AlertType = (typeof alertTypes)[number];

export type Cadence = "standard" | "short";

export const standardBucketDays = [90, 60, 30, 14, 7, 3, 1, 0] as const;
export const shortBucketDays = [14, 7, 3, 1, 0] as const;
export const overdueFixedDays = [1, 7, 14] as const;

export function bucketDaysFor(cadence: Cadence): readonly number[] {
  return cadence === "short" ? shortBucketDays : standardBucketDays;
}

export function beforeBucketLabel(daysBefore: number): string {
  return `T-${daysBefore}`;
}

export function overdueBucketLabel(daysOverdue: number): string {
  return `T+${daysOverdue}`;
}

/**
 * Returns the most recently triggered reminder bucket for a deadline.
 * `daysUntilDue` is positive before the due date and <= 0 on/after it.
 */
export function currentBucket(
  cadence: Cadence,
  daysUntilDue: number,
  now: Date,
  dueDate: Date,
): { bucket: string; urgent: boolean; daysOverdue: number } | null {
  if (daysUntilDue > 0) {
    const days = bucketDaysFor(cadence);
    const candidates = days.filter((value) => value >= daysUntilDue);
    if (candidates.length === 0) return null;
    const threshold = Math.min(...candidates);
    const bucket = beforeBucketLabel(threshold);
    return { bucket, urgent: threshold <= 1, daysOverdue: 0 };
  }
  // On due day (T-0) until the office civil due instant, still T-0.
  if (daysUntilDue === 0 && now.getTime() <= dueDate.getTime()) {
    return { bucket: "T-0", urgent: true, daysOverdue: 0 };
  }
  const daysOverdue = Math.max(1, -daysUntilDue + (daysUntilDue === 0 ? 1 : 0));
  let threshold: number;
  if (daysOverdue <= 14) {
    threshold = [...overdueFixedDays].reverse().find((value) => value <= daysOverdue) ?? 1;
  } else {
    threshold = 14 + Math.floor((daysOverdue - 14) / 7) * 7;
  }
  return { bucket: overdueBucketLabel(threshold), urgent: true, daysOverdue };
}

export function escalationRolesForBucket(bucket: string): NotificationRole[] {
  if (bucket.startsWith("T+")) {
    return ["assignee", "matter_lead", "practitioner_reviewer", "tenant_owner"];
  }
  const days = Number.parseInt(bucket.slice(2), 10);
  if (!Number.isFinite(days)) return ["matter_lead"];
  if (days <= 3) return ["assignee", "matter_lead", "practitioner_reviewer", "tenant_owner"];
  if (days <= 14) return ["assignee", "matter_lead", "practitioner_reviewer"];
  return ["assignee", "matter_lead"];
}

export function isUrgentBucket(bucket: string): boolean {
  return bucket === "T-0" || bucket === "T-1" || bucket.startsWith("T+");
}

export function isImmediateAlert(alertType: AlertType, bucket: string): boolean {
  return alertType === "earlier_date_applied" || alertType === "missed_declared" ||
    alertType === "heartbeat_alert" || isUrgentBucket(bucket);
}

/** Next 09:00 UTC digest boundary. Non-urgent reminders only dispatch at/after this time. */
export function nextDigestAt(now: Date): Date {
  const day = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate(), 9, 0, 0, 0));
  if (now.getTime() <= day.getTime()) return day;
  return new Date(day.getTime() + 24 * 3_600_000);
}

export function opaqueLinkToken(): string {
  return randomBytes(24).toString("base64url");
}

export function opaqueLink(token: string): string {
  return `https://app.patent.invalid/docket/open/${token}`;
}

export type OutboundEmail = {
  to: string;
  subject: string;
  text: string;
  notificationIds: string[];
  ics?: { filename: string; content: string };
};

export type NotificationContentInput = {
  channel: "in_app" | "email";
  bucket: string;
  alertType: AlertType;
  templateCode: string;
  opaqueLinkToken: string;
  dueDate: string | null;
  office: string;
  reference: string;
  includeIcs?: boolean;
  digestEntries?: Array<{ reference: string; dueDate: string | null; bucket: string }>;
};

export function buildNotificationContent(input: NotificationContentInput): {
  subject: string;
  body: string;
  ics?: { filename: string; content: string };
} {
  const subject = input.alertType === "earlier_date_applied"
    ? "Patent docket: earlier statutory deadline applied"
    : input.alertType === "missed_declared"
      ? "Patent docket: deadline declared missed"
      : input.templateCode === "DIGEST_REMINDER"
        ? "Patent docket: 09:00 deadline digest"
        : `Patent docket reminder ${input.bucket}`;
  const lines = [
    "This is a content-free automated docket notice.",
    `Template: ${input.templateCode}`,
    `Bucket: ${input.bucket}`,
    `Alert: ${input.alertType}`,
    `Reference: ${input.reference}`,
    `Office: ${input.office}`,
    `Due date (office civil): ${input.dueDate ?? "unscheduled"}`,
  ];
  if (input.digestEntries && input.digestEntries.length > 0) {
    lines.push(`Digest entries: ${input.digestEntries.length}`);
    for (const entry of input.digestEntries) {
      lines.push(`- ${entry.reference} ${entry.bucket} ${entry.dueDate ?? "unscheduled"}`);
    }
  }
  lines.push(`Open: ${opaqueLink(input.opaqueLinkToken)}`);
  const body = lines.join("\n");
  if (!input.includeIcs || input.channel !== "email") {
    return { subject, body };
  }
  const due = input.dueDate?.replaceAll("-", "") ?? "";
  const icsLines = [
    "BEGIN:VCALENDAR",
    "VERSION:2.0",
    "PRODID:-//Patent Studio//Docket//EN",
    "BEGIN:VEVENT",
    `UID:${input.reference}@docket.patent.invalid`,
    `DTSTAMP:${new Date().toISOString().replaceAll(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}`,
    ...(due ? [`DTSTART;VALUE=DATE:${due}`] : []),
    `SUMMARY:Patent docket ${input.bucket}`,
    `DESCRIPTION:Opaque reference ${input.opaqueLinkToken}`,
    "END:VEVENT",
    "END:VCALENDAR",
  ];
  return {
    subject,
    body,
    ics: { filename: "patent-deadline.ics", content: `${icsLines.join("\r\n")}\r\n` },
  };
}

export function notificationDedupeKey(parts: {
  deadlineInstanceId: string | null;
  alertType: AlertType;
  bucket: string;
  channel: string;
  recipientRole: string;
  recipientUserId: string;
  occurrence: string;
}): string {
  const digest = createHash("sha256")
    .update([
      parts.deadlineInstanceId ?? "none",
      parts.alertType,
      parts.bucket,
      parts.channel,
      parts.recipientRole,
      parts.recipientUserId,
      parts.occurrence,
    ].join("|"))
    .digest("hex")
    .slice(0, 24);
  return `n:${parts.deadlineInstanceId ?? "none"}:${parts.bucket}:${parts.channel}:${parts.recipientRole}:${digest}`;
}

function fallbackEmail(userId: string): string {
  return `user-${createHash("sha256").update(userId).digest("hex").slice(0, 16)}@notify.patent.invalid`;
}

export async function resolveRecipientUsers(
  client: PoolClient,
  input: { tenantId: string; matterId: string; applicationId: string; role: NotificationRole },
): Promise<Array<{ userId: string; email: string }>> {
  const users = new Map<string, string>();
  if (input.role === "assignee") {
    const row = await client.query<{ assignee_user_id: string | null; owner_user_id: string | null }>(
      `SELECT a.assignee_user_id, m.owner_user_id
         FROM patent.applications a
         JOIN patent.matters m ON m.matter_id = a.matter_id AND m.tenant_id = a.tenant_id
        WHERE a.application_id = $1 AND a.tenant_id = $2`,
      [input.applicationId, input.tenantId],
    );
    const userId = row.rows[0]?.assignee_user_id ?? row.rows[0]?.owner_user_id;
    if (userId) users.set(userId, "");
  } else if (input.role === "matter_lead" || input.role === "practitioner_reviewer") {
    const rows = await client.query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM patent.matter_members
        WHERE tenant_id = $1 AND matter_id = $2 AND role = $3 AND revoked_at IS NULL
          AND NOT is_external_guest`,
      [input.tenantId, input.matterId, input.role],
    );
    for (const row of rows.rows) users.set(row.user_id, "");
  } else {
    const rows = await client.query<{ user_id: string }>(
      `SELECT DISTINCT user_id FROM patent.tenant_members
        WHERE tenant_id = $1 AND org_role = 'tenant_owner' AND revoked_at IS NULL`,
      [input.tenantId],
    );
    for (const row of rows.rows) users.set(row.user_id, "");
  }
  if (users.size === 0) return [];
  const contacts = await client.query<{ user_id: string; email: string }>(
    `SELECT user_id, email FROM patent.notification_contacts
      WHERE tenant_id = $1 AND user_id = ANY($2::text[])`,
    [input.tenantId, [...users.keys()]],
  );
  for (const row of contacts.rows) users.set(row.user_id, row.email);
  return [...users.entries()].map(([userId, email]) => ({
    userId,
    email: email || fallbackEmail(userId),
  }));
}

export type EnqueueNotificationInput = {
  tenantId: string;
  matterId: string;
  applicationId: string;
  deadlineInstanceId: string | null;
  bucket: string;
  alertType: AlertType;
  dueDate: string | null;
  office: string;
  now: Date;
  roles: NotificationRole[];
  includeIcs?: boolean;
  immediate?: boolean;
  occurrence?: string;
  payload?: Record<string, unknown>;
};

/**
 * Transactional outbox writer: inserts content-free in-app and email rows.
 * Must be called with the same DB transaction that changed deadline state.
 */
export async function enqueueNotifications(
  client: PoolClient,
  input: EnqueueNotificationInput,
): Promise<Array<{ notificationId: string; channel: string; role: string; userId: string; status: string }>> {
  const created: Array<{ notificationId: string; channel: string; role: string; userId: string; status: string }> = [];
  const immediate = input.immediate ?? isImmediateAlert(input.alertType, input.bucket);
  const scheduledFor = immediate ? input.now : nextDigestAt(input.now);
  const digestDate = immediate ? null : scheduledFor.toISOString().slice(0, 10);
  const occurrence = input.occurrence ?? input.now.toISOString().slice(0, 10);
  for (const role of input.roles) {
    const recipients = await resolveRecipientUsers(client, {
      tenantId: input.tenantId,
      matterId: input.matterId,
      applicationId: input.applicationId,
      role,
    });
    for (const recipient of recipients) {
      for (const channel of ["in_app", "email"] as const) {
        const dedupeKey = notificationDedupeKey({
          deadlineInstanceId: input.deadlineInstanceId,
          alertType: input.alertType,
          bucket: input.bucket,
          channel,
          recipientRole: role,
          recipientUserId: recipient.userId,
          occurrence,
        });
        const token = opaqueLinkToken();
        const templateCode = input.alertType === "earlier_date_applied"
          ? "EARLIER_DEADLINE_APPLIED"
          : input.alertType === "missed_declared"
            ? "DEADLINE_MISSED_DECLARED"
            : "DEADLINE_REMINDER";
        const payload = {
          reference: input.deadlineInstanceId ?? input.applicationId,
          applicationId: input.applicationId,
          dueDate: input.dueDate,
          bucket: input.bucket,
          office: input.office,
          alertType: input.alertType,
          ...(input.payload ?? {}),
        };
        const inserted = await client.query<{ notification_id: string }>(
          `INSERT INTO patent.deadline_notification
             (notification_id, tenant_id, matter_id, application_id, deadline_instance_id, channel,
              recipient_role, recipient_user_id, recipient_email, bucket, alert_type, template_code,
              opaque_link_token, payload, include_ics, status, scheduled_for, digest_bucket_date,
              attempts, dedupe_key, created_at, updated_at)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18,
                   0, $19, $20, $20)
           ON CONFLICT (dedupe_key) DO NOTHING
           RETURNING notification_id`,
          [
            randomUUID(), input.tenantId, input.matterId, input.applicationId, input.deadlineInstanceId,
            channel, role, recipient.userId, channel === "email" ? recipient.email : null,
            input.bucket, input.alertType, templateCode, token, JSON.stringify(payload),
            Boolean(input.includeIcs && channel === "email"),
            immediate ? "pending" : "batched", scheduledFor.toISOString(), digestDate, dedupeKey,
            input.now.toISOString(),
          ],
        );
        if (inserted.rows[0]) {
          created.push({
            notificationId: inserted.rows[0].notification_id,
            channel,
            role,
            userId: recipient.userId,
            status: immediate ? "pending" : "batched",
          });
        }
      }
    }
  }
  return created;
}

export type DocketNotificationOptions = {
  now?: () => Date;
  send?: (message: OutboundEmail) => Promise<void> | void;
};

const noStore = { "cache-control": "private, no-store" };
function reply(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: noStore });
}
function failure(status: number, error: string): Response {
  return reply({ error }, status);
}
function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function makeDocketNotificationOperations(pool: Pool, readIdentity: ReadIdentity, options: DocketNotificationOptions = {}) {
  const now = options.now ?? (() => new Date());

  async function actor(): Promise<{ tenantId: string; userId: string; tenantKind: string } | null> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      return null;
    }
    if (!requireVerifiedIdentity(identity)) return null;
    const context = await provisionContext(pool, identity, now());
    return { tenantId: context.tenantId, userId: context.userId, tenantKind: context.tenantKind };
  }

  function renderRow(row: Record<string, any>): { subject: string; body: string; ics?: { filename: string; content: string } } {
    const payload = isRecord(row.payload) ? row.payload : {};
    return buildNotificationContent({
      channel: row.channel === "email" ? "email" : "in_app",
      bucket: String(row.bucket),
      alertType: row.alert_type as AlertType,
      templateCode: String(row.template_code),
      opaqueLinkToken: String(row.opaque_link_token),
      dueDate: typeof payload.dueDate === "string" ? payload.dueDate : null,
      office: typeof payload.office === "string" ? payload.office : "GENERIC",
      reference: String(payload.reference ?? row.deadline_instance_id ?? row.application_id ?? ""),
      includeIcs: Boolean(row.include_ics),
      digestEntries: Array.isArray(payload.digestEntries) ? payload.digestEntries : undefined,
    });
  }

  return {
    async listNotifications(applicationId?: string): Promise<Response> {
      const caller = await actor();
      if (!caller) return failure(401, "Sign in with a verified account to continue.");
      try {
        const rows = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: now() }, async (client) => {
          const res = applicationId
            ? await client.query(
                `SELECT * FROM patent.deadline_notification
                  WHERE tenant_id = $1 AND application_id = $2 ORDER BY created_at, notification_id`,
                [caller.tenantId, applicationId],
              )
            : await client.query(
                `SELECT * FROM patent.deadline_notification
                  WHERE tenant_id = $1 ORDER BY created_at, notification_id`,
                [caller.tenantId],
              );
          return res.rows.map((row) => ({
            notificationId: row.notification_id as string,
            matterId: row.matter_id as string,
            applicationId: row.application_id as string | null,
            deadlineInstanceId: row.deadline_instance_id as string | null,
            channel: row.channel as string,
            recipientRole: row.recipient_role as string,
            recipientUserId: row.recipient_user_id as string,
            recipientEmail: row.recipient_email as string | null,
            bucket: row.bucket as string,
            alertType: row.alert_type as string,
            templateCode: row.template_code as string,
            opaqueLinkToken: row.opaque_link_token as string,
            payload: row.payload as Record<string, unknown>,
            includeIcs: row.include_ics as boolean,
            status: row.status as string,
            scheduledFor: new Date(row.scheduled_for).toISOString(),
            digestBucketDate: row.digest_bucket_date instanceof Date ? `${row.digest_bucket_date.getFullYear()}-${String(row.digest_bucket_date.getMonth() + 1).padStart(2, "0")}-${String(row.digest_bucket_date.getDate()).padStart(2, "0")}` : row.digest_bucket_date ? String(row.digest_bucket_date).slice(0, 10) : null,
            attempts: row.attempts as number,
            sentAt: row.sent_at ? new Date(row.sent_at).toISOString() : null,
            dedupeKey: row.dedupe_key as string,
            createdAt: new Date(row.created_at).toISOString(),
          }));
        });
        return reply(rows, 200);
      } catch {
        process.stderr.write("web.docket_notifications_list_failed\n");
        return failure(503, "Docket notifications are temporarily unavailable.");
      }
    },

    async renderNotification(notificationId: string): Promise<Response> {
      const caller = await actor();
      if (!caller) return failure(401, "Sign in with a verified account to continue.");
      try {
        const row = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: now() }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.deadline_notification WHERE tenant_id = $1 AND notification_id = $2",
            [caller.tenantId, notificationId],
          );
          return res.rows[0] ?? null;
        });
        if (!row) return failure(404, "Notification not found.");
        return reply(renderRow(row), 200);
      } catch {
        process.stderr.write("web.docket_notification_render_failed\n");
        return failure(503, "Docket notifications are temporarily unavailable.");
      }
    },

    async dispatchDue(): Promise<Response> {
      const caller = await actor();
      if (!caller) return failure(401, "Sign in with a verified account to continue.");
      if (!options.send) return failure(503, "A notification transport is required.");
      const at = now();
      try {
        const result = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const due = await client.query(
            `SELECT * FROM patent.deadline_notification
              WHERE tenant_id = $1 AND status IN ('pending', 'batched')
                AND scheduled_for <= $2
              ORDER BY scheduled_for, created_at, notification_id
              FOR UPDATE SKIP LOCKED`,
            [caller.tenantId, at.toISOString()],
          );
          const sentIds: string[] = [];
          const batchedGroups = new Map<string, Array<Record<string, any>>>();
          for (const row of due.rows) {
            if (row.channel === "in_app") {
              await client.query(
                `UPDATE patent.deadline_notification
                    SET status = 'sent', attempts = attempts + 1, sent_at = $1, updated_at = $1
                  WHERE notification_id = $2`,
                [at.toISOString(), row.notification_id],
              );
              sentIds.push(row.notification_id);
            } else if (row.status === "batched" || row.alert_type === "digest") {
              const key = String(row.recipient_email);
              const group = batchedGroups.get(key) ?? [];
              group.push(row);
              batchedGroups.set(key, group);
            } else {
              const content = renderRow(row);
              await options.send!({
                to: String(row.recipient_email),
                subject: content.subject,
                text: content.body,
                notificationIds: [row.notification_id],
                ...(content.ics ? { ics: content.ics } : {}),
              });
              await client.query(
                `UPDATE patent.deadline_notification
                    SET status = 'sent', attempts = attempts + 1, sent_at = $1, updated_at = $1
                  WHERE notification_id = $2`,
                [at.toISOString(), row.notification_id],
              );
              sentIds.push(row.notification_id);
            }
          }
          for (const [email, rows] of batchedGroups) {
            const entries = rows.map((row) => {
              const payload = isRecord(row.payload) ? row.payload : {};
              return {
                reference: String(payload.reference ?? row.deadline_instance_id ?? ""),
                dueDate: typeof payload.dueDate === "string" ? payload.dueDate : null,
                bucket: String(row.bucket),
              };
            });
            const first = rows[0];
            const content = buildNotificationContent({
              channel: "email",
              bucket: "DIGEST",
              alertType: "digest",
              templateCode: "DIGEST_REMINDER",
              opaqueLinkToken: String(first.opaque_link_token),
              dueDate: entries[0]?.dueDate ?? null,
              office: typeof (isRecord(first.payload) ? first.payload.office : "") === "string"
                ? String((isRecord(first.payload) ? first.payload.office : "") || "GENERIC")
                : "GENERIC",
              reference: `digest-${rows.length}`,
              digestEntries: entries,
            });
            await options.send!({
              to: email,
              subject: content.subject,
              text: content.body,
              notificationIds: rows.map((row) => String(row.notification_id)),
            });
            for (const row of rows) {
              await client.query(
                `UPDATE patent.deadline_notification
                    SET status = 'sent', attempts = attempts + 1, sent_at = $1, updated_at = $1
                  WHERE notification_id = $2`,
                [at.toISOString(), row.notification_id],
              );
              sentIds.push(String(row.notification_id));
            }
          }
          return { delivered: sentIds.length, notificationIds: sentIds };
        });
        return reply(result, 200);
      } catch {
        process.stderr.write("web.docket_notification_dispatch_failed\n");
        return failure(503, "Docket notification dispatch is temporarily unavailable.");
      }
    },
  };
}
