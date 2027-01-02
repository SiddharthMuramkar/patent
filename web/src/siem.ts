import { createHash, createHmac, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import {
  isNonEmptyText,
  isUuid,
  provisionContext,
  requireVerifiedIdentity,
  withTenantContext,
} from "./tenancy";

export const siemSources = [
  "platform_audit", "workos_log_stream", "usage_ledger", "cloudtrail", "infra_log",
] as const;
export type SiemSource = (typeof siemSources)[number];

export const siemTargetTypes = ["webhook", "s3", "splunk", "datadog"] as const;
export type SiemTargetType = (typeof siemTargetTypes)[number];

const forbiddenKeys = new Set([
  "title", "matter_title", "invention_title", "claim", "claims", "claim_text", "description",
  "invention", "party_name", "client_name", "customer_name", "inventor_name", "contract_text",
  "summary", "body", "text", "content", "email_body", "notes", "raw_text", "filename",
  "name", "message", "note", "comment", "label", "subject_line",
]);
const safeDetailString = /^[A-Za-z0-9_.:@/+=-]{1,200}$/;
const safeDetailKey = /^[a-zA-Z][a-zA-Z0-9_.-]{0,60}$/;
const contentKeyPattern = /claim|invent|descript|party|client|customer|title/i;
const sha256Pattern = /^[0-9a-f]{64}$/;
const codePattern = /^[A-Za-z0-9_.:-]{1,120}$/;

export function isContentFreeSiem(value: unknown): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "number") return true;
  if (typeof value === "string") return value.length <= 500;
  if (Array.isArray(value)) return value.every(isContentFreeSiem);
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (forbiddenKeys.has(key.toLowerCase()) || contentKeyPattern.test(key)) return false;
      if (!isContentFreeSiem(child)) return false;
    }
    return true;
  }
  return false;
}

export function isContentFreeDetail(value: unknown): boolean {
  if (value === null || typeof value === "boolean" || typeof value === "number") return true;
  if (typeof value === "string") return safeDetailString.test(value);
  if (Array.isArray(value)) return value.every(isContentFreeDetail);
  if (typeof value === "object") {
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      if (!safeDetailKey.test(key) || forbiddenKeys.has(key.toLowerCase()) || contentKeyPattern.test(key)) {
        return false;
      }
      if (!isContentFreeDetail(child)) return false;
    }
    return true;
  }
  return false;
}

export function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => a.localeCompare(b));
  return `{${entries.map(([key, child]) => `${JSON.stringify(key)}:${canonicalJson(child)}`).join(",")}}`;
}

export type AuditEventData = {
  eventType: string;
  tenantId: string | null;
  matterId?: string | null;
  actorUserId?: string | null;
  subjectId?: string | null;
  occurredAt: string;
  source: SiemSource;
  reasonSha256?: string | null;
  detailsHash?: string | null;
  detailKeys?: string[];
  details?: Record<string, unknown>;
};

export type AuditCloudEvent = {
  specversion: "1.0";
  id: string;
  source: string;
  type: "patent.audit_event.v1";
  time: string;
  datacontenttype: "application/json";
  subject?: string;
  data: {
    schema: "audit_event.v1";
  } & AuditEventData;
};

export function buildAuditCloudEvent(input: {
  id?: string;
  source: SiemSource;
  eventType: string;
  tenantId: string | null;
  matterId?: string | null;
  actorUserId?: string | null;
  subjectId?: string | null;
  occurredAt: Date;
  reason?: string | null;
  details?: Record<string, unknown> | null;
  detailsHash?: string | null;
  detailKeys?: string[];
}): AuditCloudEvent {
  const asn1 = input.eventType.trim();
  if (!codePattern.test(asn1)) throw new Error("event_type_not_content_free");
  if (input.details && !isContentFreeDetail(input.details)) {
    throw new Error("content_not_allowed");
  }
  const data: AuditCloudEvent["data"] = {
    schema: "audit_event.v1",
    eventType: asn1,
    tenantId: input.tenantId,
    matterId: input.matterId ?? null,
    actorUserId: input.actorUserId ?? null,
    subjectId: input.subjectId ?? null,
    occurredAt: input.occurredAt.toISOString(),
    source: input.source,
    reasonSha256: input.reason ? sha256(input.reason) : null,
    detailsHash: input.detailsHash ?? (input.details ? sha256(canonicalJson(input.details)) : null),
    ...(input.detailKeys ? { detailKeys: input.detailKeys.slice(0, 20) } : {}),
    ...(input.details ? { details: input.details } : {}),
  };
  const cloudEvent: AuditCloudEvent = {
    specversion: "1.0",
    id: input.id ?? randomUUID(),
    source: `urn:patent:${input.source}`,
    type: "patent.audit_event.v1",
    time: input.occurredAt.toISOString(),
    datacontenttype: "application/json",
    ...(input.tenantId ? { subject: input.tenantId } : {}),
    data,
  };
  if (!isContentFreeSiem(cloudEvent)) throw new Error("content_not_allowed");
  return cloudEvent;
}

function mapEvent(row: Record<string, any>) {
  return {
    eventId: row.event_id as string,
    tenantId: (row.tenant_id as string | null) ?? null,
    source: row.source as SiemSource,
    sourceRefId: (row.source_ref_id as string | null) ?? null,
    eventType: row.event_type as string,
    occurredAt: new Date(row.occurred_at).toISOString(),
    cloudEvent: row.cloud_event as AuditCloudEvent,
    receivedAt: new Date(row.received_at).toISOString(),
    retainUntil: new Date(row.retain_until).toISOString(),
  };
}

function addCalendar(date: Date, years: number, months: number): Date {
  const target = new Date(date.getTime());
  const year = target.getUTCFullYear() + years;
  const month = target.getUTCMonth() + months;
  const day = target.getUTCDate();
  const shifted = new Date(Date.UTC(year, month, 1, target.getUTCHours(), target.getUTCMinutes(), target.getUTCSeconds()));
  const lastDay = new Date(Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 0)).getUTCDate();
  shifted.setUTCDate(Math.min(day, lastDay));
  return shifted;
}

function retentionFor(source: SiemSource, receivedAt: Date): Date {
  if (source === "workos_log_stream") return addCalendar(receivedAt, 0, 12);
  return addCalendar(receivedAt, 7, 0);
}

export type SiemOptions = {
  now?: () => Date;
  send?: typeof fetch;
  retryBackoffMs?: (attempt: number) => number;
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

function isBlockedIpOrHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/^\[|\]$/g, "");
  if (!host) return true;
  if (
    host === "localhost" ||
    host === "0.0.0.0" ||
    host === "::1" ||
    host === "::" ||
    host.endsWith(".localhost") ||
    host.endsWith(".local") ||
    host.endsWith(".internal")
  ) {
    return true;
  }
  // IPv4 literal check (decimal, dotted quad, etc.)
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true; // link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
    if (a >= 224) return true;
  }
  // IPv6 private / link-local / loopback / IPv4-mapped
  if (host.includes(":")) {
    if (
      host.startsWith("fe80:") ||
      host.startsWith("fc") ||
      host.startsWith("fd") ||
      host.startsWith("::ffff:") ||
      host === "::1"
    ) {
      return true;
    }
  }
  return false;
}

export function validateSiemEndpointUrl(rawUrl: string): { ok: true; url: URL } | { ok: false; code: string } {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, code: "endpoint_url_invalid" };
  }
  if (parsed.protocol !== "https:") {
    return { ok: false, code: "endpoint_url_must_be_https" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, code: "endpoint_url_credentials_forbidden" };
  }
  if (isBlockedIpOrHost(parsed.hostname)) {
    return { ok: false, code: "endpoint_url_private_host_forbidden" };
  }
  return { ok: true, url: parsed };
}

class SiemError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(code);
  }
}

function siemFailure(error: unknown, label: string): Response {
  if (error instanceof SiemError) return failure(error.status, error.code);
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  if (message.includes("content_not_allowed")) return failure(422, "content_not_allowed");
  if (message.includes("append_only_table")) return failure(409, "append_only_table");
  process.stderr.write(`${label}\n`);
  return failure(503, "SIEM streaming is temporarily unavailable.");
}

export function makeSiemOperations(pool: Pool, readIdentity: ReadIdentity, options: SiemOptions = {}) {
  const now = options.now ?? (() => new Date());
  const backoff = options.retryBackoffMs ?? ((attempt: number) => Math.min(6 * 3_600_000, 60_000 * 2 ** Math.max(0, attempt - 1)));

  async function actor(): Promise<{ tenantId: string; userId: string } | null> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      return null;
    }
    if (!requireVerifiedIdentity(identity)) return null;
    const context = await provisionContext(pool, identity, now());
    return { tenantId: context.tenantId, userId: context.userId };
  }

  async function enqueueDeliveries(
    client: { query: Pool["query"] },
    input: { tenantId: string; eventId: string; cloudEvent: AuditCloudEvent; at: Date; replayGeneration?: number },
  ): Promise<number> {
    const subs = await client.query<{ subscription_id: string; target_type: SiemTargetType; endpoint_url: string }>(
      `SELECT subscription_id, target_type, endpoint_url
         FROM patent.siem_subscriptions
        WHERE tenant_id = $1 AND enabled
        ORDER BY created_at, subscription_id`,
      [input.tenantId],
    );
    let created = 0;
    for (const sub of subs.rows) {
      const retryDeadline = new Date(input.at.getTime() + 24 * 3_600_000);
      await client.query(
        `INSERT INTO patent.siem_deliveries
           (delivery_id, tenant_id, subscription_id, event_id, target_type, endpoint_url,
            replay_generation, status, attempts, next_attempt_at, retry_deadline, created_at, updated_at)
         VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 0, $8, $9, $8, $8)`,
        [
          randomUUID(), input.tenantId, sub.subscription_id, input.eventId, sub.target_type,
          sub.endpoint_url, input.replayGeneration ?? 1, input.at.toISOString(), retryDeadline.toISOString(),
        ],
      );
      created += 1;
    }
    return created;
  }

  async function insertEvent(
    client: { query: Pool["query"] },
    input: {
      tenantId: string;
      source: SiemSource;
      sourceRefId?: string | null;
      eventType: string;
      occurredAt: Date;
      cloudEvent: AuditCloudEvent;
      at: Date;
    },
  ): Promise<{ eventId: string; deliveries: number }> {
    const eventId = randomUUID();
    const receivedAt = input.at;
    const retainUntil = retentionFor(input.source, receivedAt);
    await client.query(
      `INSERT INTO patent.siem_events
         (event_id, tenant_id, source, source_ref_id, event_type, occurred_at, cloud_event,
          received_at, retain_until, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $8)`,
      [
        eventId, input.tenantId, input.source, input.sourceRefId ?? null, input.eventType,
        input.occurredAt.toISOString(), JSON.stringify({ ...input.cloudEvent, id: eventId }),
        receivedAt.toISOString(), retainUntil.toISOString(),
      ],
    );
    const deliveries = await enqueueDeliveries(client, {
      tenantId: input.tenantId, eventId, cloudEvent: { ...input.cloudEvent, id: eventId }, at: input.at,
    });
    return { eventId, deliveries: deliveries };
  }

  return {
    async createSubscription(input: unknown): Promise<Response> {
      try {
        const caller = await actor();
        if (!caller) return failure(401, "authentication_required");
        const body = isRecord(input) ? input : {};
        if (!siemTargetTypes.includes(body.targetType as SiemTargetType)) return failure(422, "target_type_invalid");
        if (!isNonEmptyText(body.endpointUrl, 500)) return failure(422, "endpoint_url_required");
        const checkedUrl = validateSiemEndpointUrl(body.endpointUrl);
        if (!checkedUrl.ok) {
          return failure(422, checkedUrl.code);
        }
        if (!isNonEmptyText(body.signingSecret, 200) || (body.signingSecret as string).length < 16) {
          return failure(422, "signing_secret_required");
        }
        const at = now();
        const subscriptionId = randomUUID();
        try {
          const row = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
            const res = await client.query(
              `INSERT INTO patent.siem_subscriptions
                 (subscription_id, tenant_id, target_type, endpoint_url, signing_secret, enabled, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, true, $6, $6) RETURNING *`,
              [
                subscriptionId, caller.tenantId, body.targetType as string, body.endpointUrl as string,
                body.signingSecret as string, at.toISOString(),
              ],
            );
            return res.rows[0];
          });
          return reply({
            subscriptionId: row.subscription_id,
            targetType: row.target_type,
            endpointUrl: row.endpoint_url,
            enabled: row.enabled,
            createdAt: new Date(row.created_at).toISOString(),
          }, 201);
        } catch (error) {
          const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
          if (code === "23505") return failure(409, "subscription_exists");
          throw error;
        }
      } catch (error) {
        return siemFailure(error, "web.siem_create_subscription_failed");
      }
    },

    async ingestSourceEvent(input: unknown): Promise<Response> {
      try {
        const caller = await actor();
        if (!caller) return failure(401, "authentication_required");
        const body = isRecord(input) ? input : {};
        if (!siemSources.includes(body.source as SiemSource)) return failure(422, "source_invalid");
        if (!isNonEmptyText(body.eventType, 100) || !codePattern.test(body.eventType as string)) {
          return failure(422, "event_type_invalid");
        }
        const details = body.details === undefined ? null : body.details;
        if (details !== null && (!isRecord(details) || !isContentFreeDetail(details))) {
          return failure(422, "content_not_allowed");
        }
        const at = now();
        const occurredAt = typeof body.occurredAt === "string" ? new Date(body.occurredAt) : at;
        if (Number.isNaN(occurredAt.getTime())) return failure(422, "occurred_at_invalid");
        const source = body.source as SiemSource;
        const cloudEvent = buildAuditCloudEvent({
          source,
          eventType: body.eventType as string,
          tenantId: caller.tenantId,
          matterId: isUuid(body.matterId) ? body.matterId : null,
          actorUserId: isNonEmptyText(body.actorUserId, 200) ? body.actorUserId.trim() : null,
          subjectId: isNonEmptyText(body.subjectId, 200) ? body.subjectId.trim() : null,
          occurredAt,
          details: details as Record<string, unknown> | null,
        });
        const saved = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          return insertEvent(client, {
            tenantId: caller.tenantId,
            source,
            sourceRefId: isNonEmptyText(body.sourceRefId, 200) ? body.sourceRefId.trim() : null,
            eventType: body.eventType as string,
            occurredAt,
            cloudEvent,
            at,
          });
        });
        return reply({
          eventId: saved.eventId,
          source,
          cloudEvent,
          deliveriesEnqueued: saved.deliveries,
        }, 201);
      } catch (error) {
        return siemFailure(error, "web.siem_ingest_source_failed");
      }
    },

    async ingestPlatformAuditEvents(input?: unknown): Promise<Response> {
      try {
        const caller = await actor();
        if (!caller) return failure(401, "authentication_required");
        const body = isRecord(input) ? input : {};
        const at = now();
        const limit = typeof body.limit === "number" && body.limit > 0 && body.limit <= 500 ? Math.floor(body.limit) : 200;
        const saved = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const events = await client.query(
            `SELECT event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at
               FROM patent.audit_events
              WHERE tenant_id = $1
                AND NOT EXISTS (
                    SELECT 1 FROM patent.siem_events s
                     WHERE s.tenant_id = $1 AND s.source = 'platform_audit' AND s.source_ref_id = patent.audit_events.event_id::text
                )
              ORDER BY created_at, event_id
              LIMIT $2`,
            [caller.tenantId, limit],
          );
          const results: Array<{ eventId: string; sourceRefId: string; deliveries: number }> = [];
          for (const row of events.rows) {
            const details = isRecord(row.details) ? row.details : {};
            const detailKeys = Object.keys(details).filter((key) => codePattern.test(key) && !contentKeyPattern.test(key)).sort();
            const cloudEvent = buildAuditCloudEvent({
              source: "platform_audit",
              eventType: row.event_type,
              tenantId: caller.tenantId,
              matterId: row.matter_id ?? null,
              actorUserId: row.actor_user_id,
              subjectId: row.subject_id ?? null,
              occurredAt: new Date(row.created_at),
              reason: typeof row.reason === "string" ? row.reason : null,
              detailsHash: sha256(canonicalJson(details)),
              detailKeys,
            });
            const inserted = await insertEvent(client, {
              tenantId: caller.tenantId,
              source: "platform_audit",
              sourceRefId: row.event_id,
              eventType: row.event_type,
              occurredAt: new Date(row.created_at),
              cloudEvent,
              at,
            });
            results.push({ eventId: inserted.eventId, sourceRefId: row.event_id, deliveries: inserted.deliveries });
          }
          return results;
        });
        return reply({ ingested: saved.length, events: saved }, 201);
      } catch (error) {
        return siemFailure(error, "web.siem_ingest_platform_audit_failed");
      }
    },

    async listEvents(): Promise<Response> {
      try {
        const caller = await actor();
        if (!caller) return failure(401, "authentication_required");
        const rows = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: now() }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.siem_events WHERE tenant_id = $1 ORDER BY received_at, event_id",
            [caller.tenantId],
          );
          return res.rows.map(mapEvent);
        });
        return reply(rows, 200);
      } catch (error) {
        return siemFailure(error, "web.siem_list_events_failed");
      }
    },

    async deliverDue(): Promise<Response> {
      try {
        const caller = await actor();
        if (!caller) return failure(401, "authentication_required");
        const send = options.send ?? fetch;
        const at = now();
        const result = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const due = await client.query(
            `SELECT d.*, s.signing_secret, s.enabled AS subscription_enabled, e.cloud_event
               FROM patent.siem_deliveries d
               JOIN patent.siem_subscriptions s ON s.subscription_id = d.subscription_id
               JOIN patent.siem_events e ON e.event_id = d.event_id
              WHERE d.tenant_id = $1 AND d.status IN ('pending', 'retrying') AND d.next_attempt_at <= $2
              ORDER BY d.next_attempt_at, d.created_at, d.delivery_id
              FOR UPDATE OF d SKIP LOCKED`,
            [caller.tenantId, at.toISOString()],
          );
          let delivered = 0;
          let retried = 0;
          let dlq = 0;
          for (const row of due.rows) {
            const attempts = Number(row.attempts) + 1;
            const payload = canonicalJson(row.cloud_event);
            const signature = createHmac("sha256", String(row.signing_secret)).update(payload).digest("hex");
            let statusCode = 0;
            let errorCode: string | null = null;
            if (!row.subscription_enabled) {
              errorCode = "SUBSCRIPTION_DISABLED";
            } else if (!validateSiemEndpointUrl(String(row.endpoint_url)).ok) {
              errorCode = "ENDPOINT_BLOCKED";
            } else {
              try {
                const response = await send(String(row.endpoint_url), {
                  method: "POST",
                  redirect: "error",
                  headers: {
                    "content-type": "application/cloudevents+json",
                    "x-patent-signature": `sha256=${signature}`,
                    "x-patent-target": String(row.target_type),
                    "x-patent-delivery": String(row.delivery_id),
                  },
                  body: payload,
                });
                statusCode = response.status;
                if (response.status < 200 || response.status >= 300) errorCode = "HTTP_NON_2XX";
              } catch {
                errorCode = "TRANSPORT_ERROR";
              }
            }
            const firstAttemptAt = row.first_attempt_at ? new Date(row.first_attempt_at) : at;
            if (errorCode === null) {
              await client.query(
                `UPDATE patent.siem_deliveries
                    SET status = 'delivered', attempts = $1, first_attempt_at = $2, last_attempt_at = $3,
                        delivered_at = $3, last_status_code = $4, last_error_code = NULL, updated_at = $3
                  WHERE delivery_id = $5`,
                [attempts, firstAttemptAt.toISOString(), at.toISOString(), statusCode, row.delivery_id],
              );
              delivered += 1;
            } else {
              const deadline = new Date(row.retry_deadline);
              if (at.getTime() >= deadline.getTime() || attempts >= 20) {
                await client.query(
                  `UPDATE patent.siem_deliveries
                      SET status = 'dlq', attempts = $1, first_attempt_at = $2, last_attempt_at = $3,
                          last_status_code = $4, last_error_code = $5, updated_at = $3
                    WHERE delivery_id = $6`,
                  [attempts, firstAttemptAt.toISOString(), at.toISOString(), statusCode || null, errorCode, row.delivery_id],
                );
                await client.query(
                  `INSERT INTO patent.siem_dlq_alerts
                     (alert_id, tenant_id, delivery_id, subscription_id, event_id, target_type, attempts, code, created_at)
                   VALUES ($1, $2, $3, $4, $5, $6, $7, 'SIEM_DELIVERY_DLQ', $8)`,
                  [
                    randomUUID(), caller.tenantId, row.delivery_id, row.subscription_id, row.event_id,
                    row.target_type, attempts, at.toISOString(),
                  ],
                );
                dlq += 1;
              } else {
                const nextAt = Math.min(at.getTime() + backoff(attempts), deadline.getTime());
                await client.query(
                  `UPDATE patent.siem_deliveries
                      SET status = 'retrying', attempts = $1, first_attempt_at = $2, last_attempt_at = $3,
                          next_attempt_at = $4, last_status_code = $5, last_error_code = $6, updated_at = $3
                    WHERE delivery_id = $7`,
                  [
                    attempts, firstAttemptAt.toISOString(), at.toISOString(), new Date(nextAt).toISOString(),
                    statusCode || null, errorCode, row.delivery_id,
                  ],
                );
                retried += 1;
              }
            }
          }
          return { delivered, retried, dlq, attempted: due.rows.length };
        });
        return reply(result, 200);
      } catch (error) {
        return siemFailure(error, "web.siem_deliver_failed");
      }
    },

    async replay(input: unknown): Promise<Response> {
      try {
        const caller = await actor();
        if (!caller) return failure(401, "authentication_required");
        const body = isRecord(input) ? input : {};
        const from = typeof body.from === "string" ? new Date(body.from) : null;
        const to = typeof body.to === "string" ? new Date(body.to) : null;
        if (!from || !to || Number.isNaN(from.getTime()) || Number.isNaN(to.getTime()) || from.getTime() > to.getTime()) {
          return failure(422, "replay_range_invalid");
        }
        const at = now();
        if (from.getTime() < at.getTime() - 30 * 86_400_000) return failure(422, "REPLAY_WINDOW_EXCEEDED");
        const result = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: at }, async (client) => {
          const events = await client.query(
            `SELECT event_id FROM patent.siem_events
              WHERE tenant_id = $1 AND occurred_at >= $2 AND occurred_at <= $3
              ORDER BY occurred_at, event_id`,
            [caller.tenantId, from.toISOString(), to.toISOString()],
          );
          const subscriptions = await client.query<{ subscription_id: string; target_type: string; endpoint_url: string }>(
            "SELECT subscription_id, target_type, endpoint_url FROM patent.siem_subscriptions WHERE tenant_id = $1 AND enabled",
            [caller.tenantId],
          );
          let deliveryCount = 0;
          const retryDeadline = new Date(at.getTime() + 24 * 3_600_000);
          for (const event of events.rows) {
            for (const sub of subscriptions.rows) {
              const prior = await client.query<{ max_gen: number }>(
                `SELECT COALESCE(MAX(replay_generation), 0)::int AS max_gen
                   FROM patent.siem_deliveries
                  WHERE subscription_id = $1 AND event_id = $2`,
                [sub.subscription_id, event.event_id],
              );
              await client.query(
                `INSERT INTO patent.siem_deliveries
                   (delivery_id, tenant_id, subscription_id, event_id, target_type, endpoint_url,
                    replay_generation, status, attempts, next_attempt_at, retry_deadline, created_at, updated_at)
                 VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', 0, $8, $9, $8, $8)`,
                [
                  randomUUID(), caller.tenantId, sub.subscription_id, event.event_id, sub.target_type,
                  sub.endpoint_url, (prior.rows[0]?.max_gen ?? 0) + 1, at.toISOString(), retryDeadline.toISOString(),
                ],
              );
              deliveryCount += 1;
            }
          }
          const replayId = randomUUID();
          await client.query(
            `INSERT INTO patent.siem_replays
               (replay_id, tenant_id, requested_by_user_id, from_time, to_time, event_count, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [
              replayId, caller.tenantId, caller.userId, from.toISOString(), to.toISOString(),
              events.rows.length, at.toISOString(),
            ],
          );
          return { replayId, eventCount: events.rows.length, deliveryCount };
        });
        return reply(result, 201);
      } catch (error) {
        return siemFailure(error, "web.siem_replay_failed");
      }
    },

    async listDlqAlerts(): Promise<Response> {
      try {
        const caller = await actor();
        if (!caller) return failure(401, "authentication_required");
        const rows = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: now() }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.siem_dlq_alerts WHERE tenant_id = $1 ORDER BY created_at, alert_id",
            [caller.tenantId],
          );
          return res.rows.map((row) => ({
            alertId: row.alert_id as string,
            deliveryId: row.delivery_id as string,
            subscriptionId: row.subscription_id as string,
            eventId: row.event_id as string,
            targetType: row.target_type as string,
            attempts: row.attempts as number,
            code: row.code as string,
            createdAt: new Date(row.created_at).toISOString(),
          }));
        });
        return reply(rows, 200);
      } catch (error) {
        return siemFailure(error, "web.siem_dlq_list_failed");
      }
    },

    async listDeliveries(): Promise<Response> {
      try {
        const caller = await actor();
        if (!caller) return failure(401, "authentication_required");
        const rows = await withTenantContext(pool, { tenantId: caller.tenantId, userId: caller.userId, now: now() }, async (client) => {
          const res = await client.query(
            `SELECT delivery_id, subscription_id, event_id, target_type, endpoint_url, replay_generation,
                    status, attempts, next_attempt_at, retry_deadline, delivered_at, last_status_code, last_error_code
               FROM patent.siem_deliveries WHERE tenant_id = $1 ORDER BY created_at, delivery_id`,
            [caller.tenantId],
          );
          return res.rows.map((row) => ({
            deliveryId: row.delivery_id as string,
            subscriptionId: row.subscription_id as string,
            eventId: row.event_id as string,
            targetType: row.target_type as string,
            endpointUrl: row.endpoint_url as string,
            replayGeneration: row.replay_generation as number,
            status: row.status as string,
            attempts: row.attempts as number,
            nextAttemptAt: new Date(row.next_attempt_at).toISOString(),
            retryDeadline: new Date(row.retry_deadline).toISOString(),
            deliveredAt: row.delivered_at ? new Date(row.delivered_at).toISOString() : null,
            lastStatusCode: (row.last_status_code as number | null) ?? null,
            lastErrorCode: (row.last_error_code as string | null) ?? null,
          }));
        });
        return reply(rows, 200);
      } catch (error) {
        return siemFailure(error, "web.siem_list_deliveries_failed");
      }
    },
  };
}

export function verifyWebhookSignature(secret: string, payload: string, signatureHeader: string): boolean {
  const expected = `sha256=${createHmac("sha256", secret).update(payload).digest("hex")}`;
  if (!signatureHeader.startsWith("sha256=")) return false;
  return signatureHeader.length === expected.length &&
    createHash("sha256").update(signatureHeader).digest("hex") === createHash("sha256").update(expected).digest("hex");
}
