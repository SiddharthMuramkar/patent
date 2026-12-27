import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import {
  enqueueNotifications,
  escalationRolesForBucket,
  type NotificationRole,
} from "./docket-notifications";
import {
  isMatterRole,
  isNonEmptyText,
  isUuid,
  provisionContext,
  recordAudit,
  requireVerifiedIdentity,
  withTenantContext,
} from "./tenancy";

export type Office = "US" | "IN" | "EP" | "PCT" | "CN" | "JP" | "KR" | "OTHER";
export type ApplicationType = "utility" | "provisional" | "pct" | "ep" | "national_phase" | "design" | "other";
export type DocketSource = "manual" | "feed_odp" | "feed_ops" | "feed_patentscope" | "human_confirmation" | "correction";
export type DeadlineStatus =
  | "provisional" | "armed" | "satisfied" | "superseded" | "not_applicable" | "extended"
  | "needs_review" | "needs_verification" | "overdue" | "missed";
export type DeadlineJurisdiction = "US" | "IN" | "EP" | "PCT" | "GENERIC";

export const officeTimezones: Record<Office, string> = {
  US: "America/New_York",
  IN: "Asia/Kolkata",
  EP: "Europe/Berlin",
  PCT: "Europe/Zurich",
  CN: "Asia/Shanghai",
  JP: "Asia/Tokyo",
  KR: "Asia/Seoul",
  OTHER: "UTC",
};

export const holidayTableVersions: Partial<Record<Office, string>> = {
  US: "us-federal-2025.1",
  IN: "in-central-2025.1",
};

export const feedSources = ["feed_odp", "feed_ops", "feed_patentscope"] as const;
export type FeedSource = (typeof feedSources)[number];
export const feedNameToSource: Record<string, FeedSource> = {
  odp: "feed_odp",
  ops: "feed_ops",
  patentscope: "feed_patentscope",
};

const civilDatePattern = /^\d{4}-\d{2}-\d{2}$/;
const sha256Pattern = /^[0-9a-f]{64}$/;

export function isValidCivilDate(value: unknown): value is string {
  if (typeof value !== "string" || !civilDatePattern.test(value)) return false;
  const [y, m, d] = value.split("-").map(Number);
  const date = new Date(Date.UTC(y, m - 1, d));
  return date.getUTCFullYear() === y && date.getUTCMonth() === m - 1 && date.getUTCDate() === d;
}

export function addMonthsCivil(date: string, months: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const total = (y * 12 + (m - 1)) + months;
  const targetYear = Math.floor(total / 12);
  const targetMonth = ((total % 12) + 12) % 12;
  const lastDay = new Date(Date.UTC(targetYear, targetMonth + 1, 0)).getUTCDate();
  const day = Math.min(d, lastDay);
  return `${String(targetYear).padStart(4, "0")}-${String(targetMonth + 1).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
}

export function addDaysCivil(date: string, days: number): string {
  const [y, m, d] = date.split("-").map(Number);
  const dateMs = Date.UTC(y, m - 1, d) + days * 86_400_000;
  const result = new Date(dateMs);
  return `${result.getUTCFullYear()}-${String(result.getUTCMonth() + 1).padStart(2, "0")}-${String(result.getUTCDate()).padStart(2, "0")}`;
}

export function civilWeekday(date: string): number {
  const [y, m, d] = date.split("-").map(Number);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay();
}

export function isWeekendCivil(date: string): boolean {
  const day = civilWeekday(date);
  return day === 0 || day === 6;
}

function timezoneOffsetMs(instantMs: number, timeZone: string): number {
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  const parts = formatter.formatToParts(new Date(instantMs));
  const values: Record<string, number> = {};
  for (const part of parts) {
    if (part.type !== "literal") values[part.type] = Number(part.value);
  }
  const asUtc = Date.UTC(
    values.year,
    values.month - 1,
    values.day,
    values.hour === 24 ? 0 : values.hour,
    values.minute,
    values.second,
  );
  return asUtc - instantMs;
}

/** Convert a wall-clock office civil date at 23:59 to the UTC instant. */
export function officeCivilDueInstant(date: string, office: Office): Date {
  const [y, m, d] = date.split("-").map(Number);
  const timeZone = officeTimezones[office];
  const wallAsUtc = Date.UTC(y, m - 1, d, 23, 59, 0);
  let instant = wallAsUtc - timezoneOffsetMs(wallAsUtc, timeZone);
  instant = wallAsUtc - timezoneOffsetMs(instant, timeZone);
  return new Date(instant);
}

export function officeLocalDate(instant: Date, office: Office): string {
  const formatter = new Intl.DateTimeFormat("en-CA", {
    timeZone: officeTimezones[office],
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
  });
  return formatter.format(instant);
}

export function civilDateDiff(from: string, to: string): number {
  const [fy, fm, fd] = from.split("-").map(Number);
  const [ty, tm, td] = to.split("-").map(Number);
  return Math.round((Date.UTC(ty, tm - 1, td) - Date.UTC(fy, fm - 1, fd)) / 86_400_000);
}

export type RuleContext = {
  application: ApplicationRecord;
  payload: Record<string, unknown>;
  now: Date;
};

export type DeadlineRule = {
  packKey: string;
  packVersion: string;
  ruleKey: string;
  ruleVersion: string;
  office: Office;
  jurisdiction: DeadlineJurisdiction;
  triggerEvents: readonly string[];
  citation: string;
  rolloverCitation?: string;
  nonextendable?: boolean;
  humanCheckpoint?: { taskCode: string; ownerRole: NotificationRole };
  metadata?: Record<string, unknown>;
  appliesWhen?: (context: RuleContext) => boolean;
  baseDate: (context: RuleContext) => string | null;
  effectiveMonths?: (context: RuleContext) => number | null;
  months?: number;
  years?: number;
  days?: number;
  ambiguousWhen?: (context: RuleContext) => boolean;
};

export type ApplicationRecord = {
  applicationId: string;
  tenantId: string;
  matterId: string;
  familyId: string;
  office: Office;
  applicationNumber: string;
  applicationType: ApplicationType;
  filingDate: string | null;
  priorityDate: string | null;
  grantDate: string | null;
  status: string;
  assigneeUserId: string | null;
};

export type DocketEventRecord = {
  eventId: string;
  tenantId: string;
  matterId: string;
  applicationId: string;
  eventType: string;
  source: DocketSource;
  payload: Record<string, unknown>;
  receiptSha256: string | null;
  verificationState: "unverified" | "verified";
  humanConfirmed: boolean;
  supersedesEventId: string | null;
  confirmsEventId: string | null;
  actorUserId: string;
  recordedAt: string;
};

function eventPayloadDate(context: RuleContext): string | null {
  const payload = context.payload;
  for (const key of ["mailDate", "eventDate", "date", "filedDate", "grantDate", "priorityDate", "filingDate"]) {
    const value = payload[key];
    if (isValidCivilDate(value)) return value;
  }
  return null;
}

function buildRule(input: Omit<DeadlineRule, "baseDate" | "months"> & { base: "filing" | "priority" | "grant" | "event"; months: number }): DeadlineRule {
  const { base, ...rest } = input;
  return {
    ...rest,
    baseDate: (context) => {
      if (base === "filing") {
        if (isValidCivilDate(context.payload.filingDate)) return context.payload.filingDate;
        return context.application.filingDate;
      }
      if (base === "priority") {
        if (isValidCivilDate(context.payload.priorityDate)) return context.payload.priorityDate;
        return context.application.priorityDate ?? context.application.filingDate;
      }
      if (base === "grant") {
        if (isValidCivilDate(context.payload.grantDate)) return context.payload.grantDate;
        return context.application.grantDate;
      }
      const fromEvent = eventPayloadDate(context);
      if (fromEvent) return fromEvent;
      if (context.application.filingDate) return context.application.filingDate;
      return null;
    },
  };
}

function indiaRules(packVersion: string): DeadlineRule[] {
  const version = packVersion;
  return [
    {
      packKey: "india-patents",
      packVersion: version,
      ruleKey: "in.rfe",
      ruleVersion: version,
      office: "IN",
      jurisdiction: "IN",
      triggerEvents: ["filing"],
      citation: "Patents Rules 2003 Rule 24B; India Patents (Amendment) Rules 2024 effective 2024-03-15",
      baseDate: (context) => {
        if (isValidCivilDate(context.payload.priorityDate)) return context.payload.priorityDate as string;
        return context.application.priorityDate ?? context.application.filingDate;
      },
      effectiveMonths: (context) => {
        const filingDate = isValidCivilDate(context.payload.filingDate)
          ? context.payload.filingDate
          : context.application.filingDate;
        if (!filingDate) return null;
        return filingDate >= "2024-03-15" ? 31 : 48;
      },
      ambiguousWhen: (context) => {
        const filingDate = isValidCivilDate(context.payload.filingDate)
          ? context.payload.filingDate
          : context.application.filingDate;
        return !filingDate;
      },
      metadata: { effectiveDatePredicate: "filingDate >= 2024-03-15 → 31 months else 48 months" },
    },
    buildRule({
      packKey: "india-patents", packVersion: version, ruleKey: "in.fer_response", ruleVersion: version,
      office: "IN", jurisdiction: "IN", triggerEvents: ["fer_issued", "office_action"],
      citation: "Patents Act 1970 s.21; Patents Rules 2003 Rule 24B(3)",
      base: "event", months: 6,
    }),
    buildRule({
      packKey: "india-patents", packVersion: version, ruleKey: "in.provisional_complete", ruleVersion: version,
      office: "IN", jurisdiction: "IN", triggerEvents: ["filing"],
      citation: "Patents Act 1970 s.9 (12 months from provisional filing)",
      base: "filing", months: 12,
      appliesWhen: (context) => context.application.applicationType === "provisional",
    }),
  ];
}

function usRules(packVersion: string): DeadlineRule[] {
  const version = packVersion;
  const oaMonths = version === "2026.1" ? 2 : 3;
  const noaMonths = version === "2026.1" ? 4 : 3;
  return [
    buildRule({
      packKey: "us-37cfr", packVersion: version, ruleKey: "us.ids.initial", ruleVersion: version,
      office: "US", jurisdiction: "US", triggerEvents: ["filing"],
      citation: "37 CFR §1.97(b) initial IDS window",
      rolloverCitation: "35 U.S.C. §21(b)",
      base: "filing", months: 3,
      appliesWhen: (context) => context.application.office === "US",
      metadata: { category: "ids" },
    }),
    buildRule({
      packKey: "us-37cfr", packVersion: version, ruleKey: "us.ids.after_action", ruleVersion: version,
      office: "US", jurisdiction: "US", triggerEvents: ["office_action", "first_action", "notice_of_allowance"],
      citation: "37 CFR §1.97(c)-(e) IDS window after action",
      rolloverCitation: "35 U.S.C. §21(b)",
      base: "event", months: 3,
      metadata: { category: "ids" },
    }),
    buildRule({
      packKey: "us-37cfr", packVersion: version, ruleKey: "us.oa_response", ruleVersion: version,
      office: "US", jurisdiction: "US", triggerEvents: ["office_action", "first_action"],
      citation: "35 U.S.C. §133; 37 CFR §1.134/§1.136 shortened statutory period",
      rolloverCitation: "35 U.S.C. §21(b)",
      base: "event", months: oaMonths,
      metadata: { category: "office_action", extendable: true },
    }),
    buildRule({
      packKey: "us-37cfr", packVersion: version, ruleKey: "us.noa_issue_fee", ruleVersion: version,
      office: "US", jurisdiction: "US", triggerEvents: ["notice_of_allowance"],
      citation: "35 U.S.C. §151; 37 CFR §1.311 non-extendable issue fee",
      rolloverCitation: "35 U.S.C. §21(b)",
      base: "event", months: noaMonths, nonextendable: true,
      metadata: { category: "issue_fee" },
    }),
    buildRule({
      packKey: "us-37cfr", packVersion: version, ruleKey: "us.maintenance_3_5", ruleVersion: version,
      office: "US", jurisdiction: "US", triggerEvents: ["patent_grant"],
      citation: "35 U.S.C. §41(b); 37 CFR §1.362 3.5-year maintenance fee",
      rolloverCitation: "35 U.S.C. §21(b)",
      base: "grant", months: 42,
      metadata: { category: "maintenance", graceMonths: 6 },
    }),
    buildRule({
      packKey: "us-37cfr", packVersion: version, ruleKey: "us.maintenance_7_5", ruleVersion: version,
      office: "US", jurisdiction: "US", triggerEvents: ["patent_grant"],
      citation: "35 U.S.C. §41(b); 37 CFR §1.362 7.5-year maintenance fee",
      rolloverCitation: "35 U.S.C. §21(b)",
      base: "grant", months: 90,
      metadata: { category: "maintenance", graceMonths: 6 },
    }),
    buildRule({
      packKey: "us-37cfr", packVersion: version, ruleKey: "us.maintenance_11_5", ruleVersion: version,
      office: "US", jurisdiction: "US", triggerEvents: ["patent_grant"],
      citation: "35 U.S.C. §41(b); 37 CFR §1.362 11.5-year maintenance fee",
      rolloverCitation: "35 U.S.C. §21(b)",
      base: "grant", months: 138,
      metadata: { category: "maintenance", graceMonths: 6 },
    }),
    buildRule({
      packKey: "us-37cfr", packVersion: version, ruleKey: "us.rce_checkpoint", ruleVersion: version,
      office: "US", jurisdiction: "US", triggerEvents: ["office_action", "first_action"],
      citation: "37 CFR §1.114 RCE/continuation human-owned checkpoint",
      base: "event", months: 3,
      humanCheckpoint: { taskCode: "RCE_OR_CONTINUATION_REVIEW", ownerRole: "matter_lead" },
    }),
    buildRule({
      packKey: "us-37cfr", packVersion: version, ruleKey: "us.continuation_checkpoint", ruleVersion: version,
      office: "US", jurisdiction: "US", triggerEvents: ["notice_of_allowance"],
      citation: "35 U.S.C. §120/§121 continuation human-owned checkpoint",
      base: "event", months: 3,
      humanCheckpoint: { taskCode: "CONTINUATION_REVIEW", ownerRole: "practitioner_reviewer" },
    }),
  ];
}

function pctRules(): DeadlineRule[] {
  return [buildRule({
    packKey: "pct-national-phase", packVersion: "2025.1", ruleKey: "pct.national_phase", ruleVersion: "2025.1",
    office: "PCT", jurisdiction: "PCT", triggerEvents: ["pct_filing", "filing"],
    citation: "PCT Articles 22/39; PCT Rule 80.5 (30-month national phase)",
    rolloverCitation: "PCT Rule 80.5",
    base: "priority", months: 30,
    appliesWhen: (context) => context.application.applicationType === "pct" ||
      context.application.office === "PCT" || context.application.applicationType === "national_phase",
  })];
}

export const activeRulePackVersions = {
  IN: { packKey: "india-patents", version: "2025.1" },
  US: { packKey: "us-37cfr", version: "2025.1" },
  PCT: { packKey: "pct-national-phase", version: "2025.1" },
  GENERIC: { packKey: "generic-annuity", version: "2025.1" },
} as const;

export const rulePackCatalog: Record<string, DeadlineRule[]> = {
  "india-patents@2024.1": indiaRules("2024.1"),
  "india-patents@2025.1": indiaRules("2025.1"),
  "us-37cfr@2025.1": usRules("2025.1"),
  "us-37cfr@2026.1": usRules("2026.1"),
  "pct-national-phase@2025.1": pctRules(),
};

export function rulesForPack(packKey: string, version: string): DeadlineRule[] {
  return rulePackCatalog[`${packKey}@${version}`] ?? [];
}

export function canonicalEventType(eventType: string): string {
  const aliases: Record<string, string> = {
    application_filed: "filing",
    filed: "filing",
    filing_receipt: "filing",
    oa: "office_action",
    office_action_mailed: "office_action",
    first_office_action: "first_action",
    fer: "fer_issued",
    notice_of_allowance_mailed: "notice_of_allowance",
    noa: "notice_of_allowance",
    noa_mailed: "notice_of_allowance",
    issuance: "patent_grant",
    patent_granted: "patent_grant",
    grant: "patent_grant",
    fee_paid: "fee_payment",
    issue_fee_paid: "fee_payment",
    response_mailed: "response_filed",
    ids_submitted: "ids_filed",
  };
  return aliases[eventType] ?? eventType;
}

export function packForApplication(application: ApplicationRecord): { packKey: string; version: string } | null {
  if (application.office === "US") return activeRulePackVersions.US;
  if (application.office === "IN") return activeRulePackVersions.IN;
  if (application.office === "PCT" || application.applicationType === "pct" || application.applicationType === "national_phase") {
    return activeRulePackVersions.PCT;
  }
  return null;
}

export type DueComputation = {
  rawDueDate: string | null;
  dueDate: string | null;
  dueAt: Date | null;
  rolloverApplied: boolean;
  statusOverride: "needs_review" | "needs_verification" | null;
  reasonCode: string | null;
  months: number | null;
};

export function computeRuleDueDate(
  rule: DeadlineRule,
  context: RuleContext,
  holidays: ReadonlySet<string>,
): DueComputation {
  let ambiguous = rule.ambiguousWhen?.(context) ?? false;
  const baseDate = rule.baseDate(context);
  if (!baseDate || !isValidCivilDate(baseDate)) ambiguous = true;
  let months: number | null = null;
  if (!ambiguous) {
    if (rule.effectiveMonths) {
      months = rule.effectiveMonths(context);
      if (months === null) ambiguous = true;
    } else if (rule.months !== undefined) {
      months = rule.months;
    } else if (rule.years !== undefined) {
      months = rule.years * 12;
    }
  }
  if (ambiguous || !baseDate || months === null) {
    return {
      rawDueDate: null, dueDate: null, dueAt: null, rolloverApplied: false,
      statusOverride: "needs_review", reasonCode: "ambiguous_trigger", months,
    };
  }
  let rawDueDate: string;
  if (rule.days !== undefined) rawDueDate = addDaysCivil(baseDate, rule.days);
  else rawDueDate = addMonthsCivil(baseDate, months);
  let cursor = rawDueDate;
  let rolloverApplied = false;
  let guard = 0;
  while ((isWeekendCivil(cursor) || holidays.has(cursor)) && guard < 30) {
    if (!rule.rolloverCitation) {
      return {
        rawDueDate, dueDate: rawDueDate, dueAt: officeCivilDueInstant(rawDueDate, rule.office),
        rolloverApplied: false, statusOverride: "needs_verification",
        reasonCode: "rollover_requires_verification", months,
      };
    }
    cursor = addDaysCivil(cursor, 1);
    rolloverApplied = true;
    guard += 1;
  }
  return {
    rawDueDate, dueDate: cursor, dueAt: officeCivilDueInstant(cursor, rule.office),
    rolloverApplied, statusOverride: null, reasonCode: rolloverApplied ? "statutory_rollover" : null, months,
  };
}

function mapApplication(row: Record<string, any>): ApplicationRecord {
  return {
    applicationId: row.application_id,
    tenantId: row.tenant_id,
    matterId: row.matter_id,
    familyId: row.family_id,
    office: row.office as Office,
    applicationNumber: row.application_number,
    applicationType: row.application_type as ApplicationType,
    filingDate: dateOnly(row.filing_date),
    priorityDate: dateOnly(row.priority_date),
    grantDate: dateOnly(row.grant_date),
    status: row.status,
    assigneeUserId: row.assignee_user_id ?? null,
  };
}

function dateOnly(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    const y = value.getFullYear();
    const m = String(value.getMonth() + 1).padStart(2, "0");
    const d = String(value.getDate()).padStart(2, "0");
    return `${y}-${m}-${d}`;
  }
  if (typeof value === "string") return value.slice(0, 10);
  return null;
}

function mapDeadline(row: Record<string, any>) {
  return {
    deadlineInstanceId: row.deadline_instance_id as string,
    tenantId: row.tenant_id as string,
    matterId: row.matter_id as string,
    applicationId: row.application_id as string,
    triggerEventId: row.trigger_event_id as string | null,
    rulePackKey: row.rule_pack_key as string,
    rulePackVersion: row.rule_pack_version as string,
    ruleKey: row.rule_key as string,
    ruleVersion: row.rule_version as string,
    deadlineKind: row.deadline_kind as string,
    office: row.office as Office,
    dueDate: dateOnly(row.due_date),
    dueAt: row.due_at ? new Date(row.due_at).toISOString() : null,
    officeTimezone: row.office_timezone as string,
    citation: row.citation as string,
    status: row.status as DeadlineStatus,
    statutory: row.statutory as boolean,
    cadence: row.cadence as "standard" | "short",
    requiresHumanAcceptance: row.requires_human_acceptance as boolean,
    supersedesDeadlineId: row.supersedes_deadline_id as string | null,
    extendedFromDeadlineId: row.extended_from_deadline_id as string | null,
    metadata: row.metadata as Record<string, unknown>,
    statusReasonCode: row.status_reason_code as string | null,
    createdAt: new Date(row.created_at).toISOString(),
    armedAt: row.armed_at ? new Date(row.armed_at).toISOString() : null,
    updatedAt: new Date(row.updated_at).toISOString(),
  };
}

function mapEvent(row: Record<string, any>): DocketEventRecord & { createdAt: string } {
  return {
    eventId: row.event_id,
    tenantId: row.tenant_id,
    matterId: row.matter_id,
    applicationId: row.application_id,
    eventType: row.event_type,
    source: row.source,
    payload: row.payload ?? {},
    receiptSha256: row.receipt_sha256 ?? null,
    verificationState: row.verification_state,
    humanConfirmed: row.human_confirmed,
    supersedesEventId: row.supersedes_event_id ?? null,
    confirmsEventId: row.confirms_event_id ?? null,
    actorUserId: row.actor_user_id,
    recordedAt: new Date(row.recorded_at).toISOString(),
    createdAt: new Date(row.created_at).toISOString(),
  };
}

function cadenceFor(now: Date, dueDate: string, office: Office): "standard" | "short" {
  const today = officeLocalDate(now, office);
  const days = civilDateDiff(today, dueDate);
  return days < 30 ? "short" : "standard";
}

function jurisdictionForOffice(office: Office): DeadlineJurisdiction {
  if (office === "US" || office === "IN" || office === "EP" || office === "PCT") return office;
  return "GENERIC";
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

const noStore = { "cache-control": "private, no-store" };
function reply(body: unknown, status: number): Response {
  return Response.json(body, { status, headers: noStore });
}
function failure(status: number, error: string): Response {
  return reply({ error }, status);
}

class DocketError extends Error {
  constructor(public readonly status: number, public readonly code: string) {
    super(code);
  }
}

function sqlFailure(error: unknown, label: string): Response {
  if (error instanceof DocketError) return failure(error.status, error.code);
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  if (message.includes("matter_deletion_blocked_open_incident")) {
    return failure(409, "matter_deletion_blocked_open_incident");
  }
  if (message.includes("verified_practitioner_required")) return failure(403, "verified_practitioner_required");
  if (message.includes("append_only_table")) return failure(409, "append_only_table");
  process.stderr.write(`${label}\n`);
  return failure(503, "Docketing is temporarily unavailable.");
}

async function loadHolidays(client: PoolClient, office: Office): Promise<Set<string>> {
  const version = holidayTableVersions[office];
  if (!version) return new Set();
  const res = await client.query<{ holiday_date: string | Date }>(
    `SELECT holiday_date FROM patent.office_holidays WHERE office = $1 AND table_version = $2`,
    [office, version],
  );
  return new Set(res.rows.map((row) => dateOnly(row.holiday_date)!).filter(Boolean));
}

async function upsertContact(client: PoolClient, tenantId: string, userId: string, email: string, now: Date) {
  await client.query(
    `INSERT INTO patent.notification_contacts (tenant_id, user_id, email, updated_at)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (tenant_id, user_id) DO UPDATE SET email = EXCLUDED.email, updated_at = EXCLUDED.updated_at`,
    [tenantId, userId, email, now.toISOString()],
  );
}

export type DocketingOptions = {
  now?: () => Date;
  epProfileActive?: boolean | ((now: Date) => boolean | Promise<boolean>);
};

export function makeDocketingOperations(pool: Pool, readIdentity: ReadIdentity, options: DocketingOptions = {}) {
  const now = options.now ?? (() => new Date());

  type Actor = {
    tenantId: string;
    tenantKind: "personal" | "firm";
    userId: string;
    email: string;
    orgRole: string;
  };

  async function getActor(): Promise<Actor | null> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      return null;
    }
    if (!requireVerifiedIdentity(identity)) return null;
    const context = await provisionContext(pool, identity, now());
    return {
      tenantId: context.tenantId,
      tenantKind: context.tenantKind,
      userId: context.userId,
      email: context.email,
      orgRole: context.orgRole,
    };
  }

  async function requireActor(): Promise<Actor> {
    const actor = await getActor();
    if (!actor) throw new DocketError(401, "authentication_required");
    return actor;
  }

  async function loadApplication(client: PoolClient, applicationId: string): Promise<ApplicationRecord> {
    if (!isUuid(applicationId)) throw new DocketError(404, "application_not_found");
    const res = await client.query(
      "SELECT * FROM patent.applications WHERE application_id = $1",
      [applicationId],
    );
    if (!res.rows[0]) throw new DocketError(404, "application_not_found");
    return mapApplication(res.rows[0]);
  }

  async function enqueueCommand(
    client: PoolClient,
    input: { tenantId: string; matterId: string; commandType: string; payload: Record<string, unknown>; at: Date },
  ): Promise<string> {
    const commandId = randomUUID();
    const key = `${input.matterId}:docket:${commandId}`;
    await client.query(
      `INSERT INTO patent.docket_workflow_commands
         (command_id, tenant_id, matter_id, command_key, command_type, payload, status, attempts,
          available_at, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'queued', 0, $7, $7, $7)`,
      [
        commandId, input.tenantId, input.matterId, key, input.commandType,
        JSON.stringify(input.payload), input.at.toISOString(),
      ],
    );
    return commandId;
  }

  async function insertDeadline(
    client: PoolClient,
    input: {
      tenantId: string;
      matterId: string;
      application: ApplicationRecord;
      triggerEventId: string | null;
      rule: DeadlineRule;
      due: DueComputation;
      status: DeadlineStatus;
      cadence: "standard" | "short";
      metadata: Record<string, unknown>;
      at: Date;
      requiresHumanAcceptance?: boolean;
      supersedesDeadlineId?: string | null;
      extendedFromDeadlineId?: string | null;
      statusReasonCode?: string | null;
    },
  ): Promise<Record<string, any>> {
    const id = randomUUID();
    const armed = input.status === "armed" || input.status === "overdue";
    const res = await client.query(
      `INSERT INTO patent.deadline_instances
         (deadline_instance_id, tenant_id, matter_id, application_id, trigger_event_id,
          rule_pack_key, rule_pack_version, rule_key, rule_version, deadline_kind, office,
          due_date, due_at, office_timezone, citation, status, statutory, cadence,
          requires_human_acceptance, supersedes_deadline_id, extended_from_deadline_id, metadata,
          status_reason_code, created_at, armed_at, updated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'statutory', $10, $11, $12, $13, $14, $15, true,
               $16, $17, $18, $19, $20, $21, $22, $23, $22)
       RETURNING *`,
      [
        id, input.tenantId, input.matterId, input.application.applicationId, input.triggerEventId,
        input.rule.packKey, input.rule.packVersion, input.rule.ruleKey, input.rule.ruleVersion,
        input.application.office,
        input.due.dueDate, input.due.dueAt ? input.due.dueAt.toISOString() : null,
        officeTimezones[input.application.office], input.rule.citation, input.status,
        input.cadence, Boolean(input.requiresHumanAcceptance), input.supersedesDeadlineId ?? null,
        input.extendedFromDeadlineId ?? null, JSON.stringify(input.metadata),
        input.statusReasonCode ?? input.due.reasonCode ?? null, input.at.toISOString(),
        armed ? input.at.toISOString() : null,
      ],
    );
    return res.rows[0];
  }

  async function evaluateEventRules(
    client: PoolClient,
    actor: { tenantId: string; userId: string },
    application: ApplicationRecord,
    event: DocketEventRecord | null,
    options: { targetPackVersion?: string; triggerEventType?: string; at: Date; onlyRules?: string[] },
  ): Promise<{ deadlines: Record<string, any>[]; actions: Record<string, any>[] }> {
    const pack = packForApplication(application);
    const deadlines: Record<string, any>[] = [];
    const actions: Record<string, any>[] = [];
    if (!pack) return { deadlines, actions };
    const version = options.targetPackVersion ?? pack.version;
    const rules = [...rulesForPack(pack.packKey, version)];
    if (application.applicationType === "pct" || application.applicationType === "national_phase" ||
        application.office === "PCT") {
      for (const pctRule of rulesForPack(activeRulePackVersions.PCT.packKey, activeRulePackVersions.PCT.version)) {
        if (!rules.some((rule) => rule.ruleKey === pctRule.ruleKey)) rules.push(pctRule);
      }
    }
    if (rules.length === 0) return { deadlines, actions };
    const holidays = await loadHolidays(client, application.office);
    const payload = event?.payload ?? {};
    const context: RuleContext = { application, payload, now: options.at };
    const triggerType = options.triggerEventType ? canonicalEventType(options.triggerEventType) : null;
    for (const rule of rules) {
      if (options.onlyRules && !options.onlyRules.includes(rule.ruleKey)) continue;
      if (!triggerType || !rule.triggerEvents.includes(triggerType)) continue;
      if (rule.appliesWhen && !rule.appliesWhen(context)) continue;
      const due = computeRuleDueDate(rule, context, holidays);
      if (rule.humanCheckpoint) {
        const actionId = randomUUID();
        const actionDue = due.dueDate;
        const inserted = await client.query(
          `INSERT INTO patent.deadline_actions
             (action_id, tenant_id, matter_id, application_id, deadline_instance_id, rule_pack_key,
              rule_pack_version, rule_key, action_type, task_code, owner_role, due_date, human_owned,
              status, metadata, created_at, updated_at)
           VALUES ($1, $2, $3, $4, NULL, $5, $6, $7, 'human_checkpoint', $8, $9, $10, true, 'open', $11, $12, $12)
           RETURNING *`,
          [
            actionId, actor.tenantId, application.matterId, application.applicationId,
            rule.packKey, rule.packVersion, rule.ruleKey, rule.humanCheckpoint.taskCode,
            rule.humanCheckpoint.ownerRole, actionDue,
            JSON.stringify({ citation: rule.citation, rulePackVersion: rule.packVersion }),
            options.at.toISOString(),
          ],
        );
        actions.push(inserted.rows[0]);
        continue;
      }
      const ambiguousStatus = due.statusOverride;
      let status: DeadlineStatus;
      let metadata: Record<string, unknown> = {
        rawDueDate: due.rawDueDate,
        rolloverApplied: due.rolloverApplied,
        rolloverCitation: rule.rolloverCitation ?? null,
        nonextendable: Boolean(rule.nonextendable),
        ...(rule.metadata ?? {}),
      };
      if (ambiguousStatus) {
        status = ambiguousStatus;
        metadata = { ...metadata, computedStatus: ambiguousStatus };
      } else if (event && event.verificationState === "unverified") {
        status = "provisional";
        metadata = { ...metadata, computedStatus: "armed", verificationRequired: true };
      } else {
        status = due.dueAt && due.dueAt.getTime() <= options.at.getTime() ? "overdue" : "armed";
        metadata = { ...metadata, computedStatus: status };
      }
      const cadence = due.dueDate
        ? cadenceFor(options.at, due.dueDate, application.office)
        : "standard";
      const row = await insertDeadline(client, {
        tenantId: actor.tenantId,
        matterId: application.matterId,
        application,
        triggerEventId: event?.eventId ?? null,
        rule,
        due,
        status,
        cadence,
        metadata,
        at: options.at,
      });
      deadlines.push(row);
    }
    return { deadlines, actions };
  }

  async function requireAuthority(
    client: PoolClient,
    actor: Actor,
    input: {
      application: ApplicationRecord;
      deadlineId: string;
      actionType: "legal_extension" | "deadline_override" | "missed_declaration" | "later_date_acceptance";
      reason: string;
      disclaimerAcknowledged?: boolean;
      jurisdictionInput?: unknown;
      allowModeAOwnerDisclaimer?: boolean;
      allowHumanAcceptance?: boolean;
    },
  ): Promise<{ actorMode: "verified_practitioner" | "mode_a_owner_disclaimer" | "human_acceptance"; verificationId: string | null; jurisdiction: DeadlineJurisdiction }> {
    const officeJurisdiction = jurisdictionForOffice(input.application.office);
    const jurisdiction = (isValidJurisdiction(input.jurisdictionInput) ? input.jurisdictionInput : officeJurisdiction) as DeadlineJurisdiction;
    const member = await client.query<{ ok: boolean }>(
      `SELECT EXISTS (
         SELECT 1 FROM patent.matter_members
          WHERE tenant_id = $1 AND matter_id = $2 AND user_id = $3 AND revoked_at IS NULL
       ) AS ok`,
      [actor.tenantId, input.application.matterId, actor.userId],
    );
    if (!member.rows[0]?.ok) throw new DocketError(404, "matter_not_found");
    if (input.allowHumanAcceptance) {
      await client.query(
        `INSERT INTO patent.docket_authority_actions
           (authority_action_id, tenant_id, matter_id, application_id, deadline_instance_id,
            actor_user_id, actor_mode, action_type, jurisdiction, verification_id, reason, details, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'human_acceptance', $7, $8, NULL, $9, $10, $11)`,
        [
          randomUUID(), actor.tenantId, input.application.matterId, input.application.applicationId,
          input.deadlineId, actor.userId, input.actionType, jurisdiction, input.reason,
          JSON.stringify({ source: "explicit_human_acceptance" }), now().toISOString(),
        ],
      );
      return { actorMode: "human_acceptance", verificationId: null, jurisdiction };
    }
    if (actor.tenantKind === "firm") {
      const verification = await client.query<{ id: string | null; ok: boolean }>(
        `SELECT patent.is_verified_practitioner($1, $2, $3, $4) AS ok,
                (SELECT verification_id FROM patent.practitioner_verifications
                  WHERE tenant_id = $1 AND user_id = $2 AND jurisdiction = $3
                    AND verified_at <= $4 AND expires_at > $4
                  ORDER BY verified_at DESC LIMIT 1) AS id`,
        [actor.tenantId, actor.userId, jurisdiction === "GENERIC" || jurisdiction === "EP" || jurisdiction === "PCT" ? "US" : jurisdiction, now().toISOString()],
      );
      if (!verification.rows[0]?.ok || !verification.rows[0]?.id) {
        throw new DocketError(403, "verified_practitioner_required");
      }
      await client.query(
        `INSERT INTO patent.docket_authority_actions
           (authority_action_id, tenant_id, matter_id, application_id, deadline_instance_id,
            actor_user_id, actor_mode, action_type, jurisdiction, verification_id, reason, details, created_at)
         VALUES ($1, $2, $3, $4, $5, $6, 'verified_practitioner', $7, $8, $9, $10, $11, $12)`,
        [
          randomUUID(), actor.tenantId, input.application.matterId, input.application.applicationId,
          input.deadlineId, actor.userId, input.actionType, jurisdiction, verification.rows[0].id,
          input.reason, JSON.stringify({ source: "verified_practitioner" }), now().toISOString(),
        ],
      );
      return { actorMode: "verified_practitioner", verificationId: verification.rows[0].id, jurisdiction };
    }
    if (!input.allowModeAOwnerDisclaimer) throw new DocketError(403, "mode_a_forbidden");
    const owner = await client.query<{ personal_owner_user_id: string | null }>(
      "SELECT personal_owner_user_id FROM patent.tenants WHERE tenant_id = $1",
      [actor.tenantId],
    );
    if (owner.rows[0]?.personal_owner_user_id !== actor.userId) {
      throw new DocketError(403, "mode_a_owner_required");
    }
    if (input.disclaimerAcknowledged !== true) throw new DocketError(422, "disclaimer_required");
    await client.query(
      `INSERT INTO patent.docket_authority_actions
         (authority_action_id, tenant_id, matter_id, application_id, deadline_instance_id,
          actor_user_id, actor_mode, action_type, jurisdiction, verification_id, reason, details, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, 'mode_a_owner_disclaimer', $7, $8, NULL, $9, $10, $11)`,
      [
        randomUUID(), actor.tenantId, input.application.matterId, input.application.applicationId,
        input.deadlineId, actor.userId, input.actionType, jurisdiction, input.reason,
        JSON.stringify({ disclaimerAcknowledged: true }), now().toISOString(),
      ],
    );
    return { actorMode: "mode_a_owner_disclaimer", verificationId: null, jurisdiction };
  }

  function isValidJurisdiction(value: unknown): value is DeadlineJurisdiction {
    return value === "US" || value === "IN" || value === "EP" || value === "PCT" || value === "GENERIC";
  }

  async function applyEventDeadlineTransition(
    client: PoolClient,
    actor: { tenantId: string; userId: string },
    application: ApplicationRecord,
    event: DocketEventRecord,
    at: Date,
  ): Promise<string | null> {
    const payload = event.payload ?? {};
    const targetId = typeof payload.deadlineInstanceId === "string" && isUuid(payload.deadlineInstanceId)
      ? payload.deadlineInstanceId
      : null;
    if (!targetId) return null;
    const satisfiedEvents = new Set([
      "deadline_satisfied", "fee_payment", "response_filed", "ids_filed", "document_filed",
    ]);
    const canonicalType = canonicalEventType(event.eventType);
    if (satisfiedEvents.has(canonicalType)) {
      const updated = await client.query(
        `UPDATE patent.deadline_instances
            SET status = 'satisfied', status_reason_code = 'satisfied_by_event', updated_at = $1,
                metadata = metadata || $2::jsonb
          WHERE tenant_id = $3 AND application_id = $4 AND deadline_instance_id = $5
            AND status IN ('armed', 'overdue')
          RETURNING deadline_instance_id`,
        [
          at.toISOString(), JSON.stringify({ satisfiedByEventId: event.eventId }),
          actor.tenantId, application.applicationId, targetId,
        ],
      );
      return updated.rows[0]?.deadline_instance_id ?? null;
    }
    if (canonicalType === "deadline_not_applicable") {
      const updated = await client.query(
        `UPDATE patent.deadline_instances
            SET status = 'not_applicable', status_reason_code = 'not_applicable_by_event', updated_at = $1,
                metadata = metadata || $2::jsonb
          WHERE tenant_id = $3 AND application_id = $4 AND deadline_instance_id = $5
            AND status IN ('provisional', 'armed', 'overdue', 'needs_review', 'needs_verification')
          RETURNING deadline_instance_id`,
        [
          at.toISOString(), JSON.stringify({ notApplicableByEventId: event.eventId }),
          actor.tenantId, application.applicationId, targetId,
        ],
      );
      return updated.rows[0]?.deadline_instance_id ?? null;
    }
    return null;
  }

  async function run(
    label: string,
    fn: (actor: Actor) => Promise<Response>,
  ): Promise<Response> {
    try {
      const actor = await requireActor();
      return await fn(actor);
    } catch (error) {
      return sqlFailure(error, label);
    }
  }

  return {
    async createFamily(matterId: string, input: unknown): Promise<Response> {
      return run("web.docket_create_family_failed", async (actor) => {
        if (!isUuid(matterId)) return failure(404, "matter_not_found");
        const body = isRecord(input) ? input : {};
        const rawFamilyRef = body.familyRef;
        if (!isNonEmptyText(rawFamilyRef, 120)) return failure(422, "family_ref_required");
        const familyRef = rawFamilyRef.trim();
        const at = now();
        const familyId = randomUUID();
        const created = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          await upsertContact(client, actor.tenantId, actor.userId, actor.email, at);
          const res = await client.query(
            `INSERT INTO patent.patent_families
               (family_id, tenant_id, matter_id, family_ref, created_by_user_id, created_at)
             VALUES ($1, $2, $3, $4, $5, $6) RETURNING *`,
            [familyId, actor.tenantId, matterId, familyRef, actor.userId, at.toISOString()],
          );
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId, actorUserId: actor.userId, eventType: "docket_family_created",
            subjectId: familyId, details: { familyRef }, createdAt: at,
          });
          return res.rows[0];
        });
        return reply({
          familyId: created.family_id,
          tenantId: created.tenant_id,
          matterId: created.matter_id,
          familyRef: created.family_ref,
          createdAt: new Date(created.created_at).toISOString(),
        }, 201);
      });
    },

    async listFamilies(matterId: string): Promise<Response> {
      return run("web.docket_list_families_failed", async (actor) => {
        if (!isUuid(matterId)) return failure(404, "matter_not_found");
        const rows = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: now() }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.patent_families WHERE matter_id = $1 ORDER BY created_at, family_id",
            [matterId],
          );
          return res.rows.map((row) => ({
            familyId: row.family_id as string,
            matterId: row.matter_id as string,
            familyRef: row.family_ref as string,
            createdAt: new Date(row.created_at).toISOString(),
          }));
        });
        return reply(rows, 200);
      });
    },

    async createApplication(matterId: string, input: unknown): Promise<Response> {
      return run("web.docket_create_application_failed", async (actor) => {
        if (!isUuid(matterId)) return failure(404, "matter_not_found");
        const body = isRecord(input) ? input : {};
        const office = body.office;
        if (typeof office !== "string" || !["US", "IN", "EP", "PCT", "CN", "JP", "KR", "OTHER"].includes(office)) {
          return failure(422, "office_invalid");
        }
        const appType = body.applicationType;
        if (typeof appType !== "string" || !["utility", "provisional", "pct", "ep", "national_phase", "design", "other"].includes(appType)) {
          return failure(422, "application_type_invalid");
        }
        const rawApplicationNumber = body.applicationNumber;
        if (!isNonEmptyText(rawApplicationNumber, 120)) return failure(422, "application_number_required");
        const applicationNumber = rawApplicationNumber.trim();
        for (const field of ["filingDate", "priorityDate", "grantDate"]) {
          if (body[field] !== undefined && body[field] !== null && !isValidCivilDate(body[field])) {
            return failure(422, `${field}_invalid`);
          }
        }
        if (body.assigneeUserId !== undefined && body.assigneeUserId !== null && !isNonEmptyText(body.assigneeUserId, 200)) {
          return failure(422, "assignee_invalid");
        }
        if (body.familyId !== undefined && !isUuid(body.familyId)) return failure(422, "family_invalid");
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          await upsertContact(client, actor.tenantId, actor.userId, actor.email, at);
          let familyId = body.familyId as string | undefined;
          if (familyId) {
            const family = await client.query(
              "SELECT family_id FROM patent.patent_families WHERE family_id = $1 AND tenant_id = $2 AND matter_id = $3",
              [familyId, actor.tenantId, matterId],
            );
            if (!family.rows[0]) throw new DocketError(404, "family_not_found");
          } else {
            const familyRef = isNonEmptyText(body.familyRef, 120) ? body.familyRef.trim() : `family-${applicationNumber}`;
            const existing = await client.query(
              "SELECT family_id FROM patent.patent_families WHERE tenant_id = $1 AND matter_id = $2 AND family_ref = $3",
              [actor.tenantId, matterId, familyRef],
            );
            if (existing.rows[0]) {
              familyId = existing.rows[0].family_id;
            } else {
              familyId = randomUUID();
              await client.query(
                `INSERT INTO patent.patent_families
                   (family_id, tenant_id, matter_id, family_ref, created_by_user_id, created_at)
                 VALUES ($1, $2, $3, $4, $5, $6)`,
                [familyId, actor.tenantId, matterId, familyRef, actor.userId, at.toISOString()],
              );
            }
          }
          const applicationId = randomUUID();
          const res = await client.query(
            `INSERT INTO patent.applications
               (application_id, tenant_id, matter_id, family_id, office, application_number,
                application_type, filing_date, priority_date, grant_date, status, assignee_user_id,
                created_by_user_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, 'pending', $11, $12, $13, $13)
             RETURNING *`,
            [
              applicationId, actor.tenantId, matterId, familyId, office, applicationNumber,
              appType, body.filingDate ?? null, body.priorityDate ?? null, body.grantDate ?? null,
              body.assigneeUserId ?? null, actor.userId, at.toISOString(),
            ],
          );
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId, actorUserId: actor.userId, eventType: "docket_application_created",
            subjectId: applicationId, details: { office, applicationType: appType }, createdAt: at,
          });
          return { row: res.rows[0], familyId };
        });
        return reply({ ...mapApplication(result.row), createdAt: new Date(result.row.created_at).toISOString() }, 201);
      });
    },

    async listApplications(matterId: string): Promise<Response> {
      return run("web.docket_list_applications_failed", async (actor) => {
        if (!isUuid(matterId)) return failure(404, "matter_not_found");
        const rows = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: now() }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.applications WHERE matter_id = $1 ORDER BY created_at, application_id",
            [matterId],
          );
          return res.rows.map((row) => ({
            ...mapApplication(row),
            createdAt: new Date(row.created_at).toISOString(),
            updatedAt: new Date(row.updated_at).toISOString(),
          }));
        });
        return reply(rows, 200);
      });
    },

    async recordEvent(applicationId: string, input: unknown): Promise<Response> {
      return this.ingestEvent(applicationId, input, "manual");
    },

    async ingestFeedSuggestion(applicationId: string, input: unknown): Promise<Response> {
      const body = isRecord(input) ? input : {};
      const feed = typeof body.feed === "string" ? body.feed.toLowerCase() : "";
      const source = feedNameToSource[feed];
      if (!source) return failure(422, "feed_invalid");
      return this.ingestEvent(applicationId, { ...body, feed }, source);
    },

    async ingestEvent(applicationId: string, input: unknown, forcedSource?: DocketSource): Promise<Response> {
      return run("web.docket_record_event_failed", async (actor) => {
        const body = isRecord(input) ? input : {};
        const rawEventType = body.eventType;
        if (!isNonEmptyText(rawEventType, 80)) return failure(422, "event_type_required");
        const eventTypeValue = rawEventType.trim();
        const source: DocketSource = forcedSource ??
          (typeof body.source === "string" && (body.source === "manual" || feedSources.includes(body.source as FeedSource))
            ? body.source as DocketSource
            : "manual");
        let receiptSha256: string | null = null;
        if (source === "manual" || source === "correction") {
          if (typeof body.receiptContent === "string") {
            receiptSha256 = createHash("sha256").update(body.receiptContent).digest("hex");
          } else if (typeof body.receiptSha256 === "string" && sha256Pattern.test(body.receiptSha256)) {
            receiptSha256 = body.receiptSha256;
          } else {
            return failure(422, "receipt_sha256_required");
          }
        } else if (typeof body.receiptSha256 === "string" && sha256Pattern.test(body.receiptSha256)) {
          receiptSha256 = body.receiptSha256;
        }
        const payload = isRecord(body.payload) ? body.payload : {};
        for (const key of ["mailDate", "eventDate", "date", "filedDate", "grantDate", "priorityDate", "filingDate"]) {
          if (body[key] !== undefined) {
            if (!isValidCivilDate(body[key])) return failure(422, `${key}_invalid`);
            payload[key] = body[key];
          }
        }
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          await upsertContact(client, actor.tenantId, actor.userId, actor.email, at);
          const application = await loadApplication(client, applicationId);
          const eventId = randomUUID();
          const verified = source === "manual" && body.unverified !== true;
          const events = await client.query(
            `INSERT INTO patent.docket_events
               (event_id, tenant_id, matter_id, application_id, event_type, source, payload,
                receipt_sha256, verification_state, human_confirmed, actor_user_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, false, $10, $11)
             RETURNING *`,
            [
              eventId, actor.tenantId, application.matterId, application.applicationId,
              eventTypeValue, source, JSON.stringify(payload), receiptSha256,
              verified ? "verified" : "unverified", actor.userId, at.toISOString(),
            ],
          );
          const event = mapEvent(events.rows[0]);
          const evaluated = await evaluateEventRules(client, actor, application, event, {
            triggerEventType: event.eventType, at,
          });
          let satisfiedDeadlineId: string | null = null;
          if (verified) {
            satisfiedDeadlineId = await applyEventDeadlineTransition(client, actor, application, event, at);
          }
          const commandId = await enqueueCommand(client, {
            tenantId: actor.tenantId, matterId: application.matterId,
            commandType: "docket.process_application",
            payload: { applicationId: application.applicationId }, at,
          });
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: application.matterId, actorUserId: actor.userId,
            eventType: "docket_event_recorded", subjectId: event.eventId,
            details: {
              source, eventType: event.eventType, verified, deadlineCount: evaluated.deadlines.length,
              ...(satisfiedDeadlineId ? { satisfiedDeadlineId } : {}),
            },
            createdAt: at,
          });
          return { event, ...evaluated, commandId, satisfiedDeadlineId };
        });
        return reply({
          event: result.event,
          deadlines: result.deadlines.map(mapDeadline),
          actions: result.actions.map((row) => ({
            actionId: row.action_id,
            taskCode: row.task_code,
            actionType: row.action_type,
            ownerRole: row.owner_role,
            dueDate: dateOnly(row.due_date),
            status: row.status,
          })),
          commandId: result.commandId,
          satisfiedDeadlineId: result.satisfiedDeadlineId,
        }, 201);
      });
    },

    async confirmEvent(eventId: string, input?: unknown): Promise<Response> {
      return run("web.docket_confirm_event_failed", async (actor) => {
        if (!isUuid(eventId)) return failure(404, "event_not_found");
        const body = isRecord(input) ? input : {};
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          await upsertContact(client, actor.tenantId, actor.userId, actor.email, at);
          const eventRes = await client.query(
            "SELECT * FROM patent.docket_events WHERE event_id = $1",
            [eventId],
          );
          if (!eventRes.rows[0]) throw new DocketError(404, "event_not_found");
          const event = mapEvent(eventRes.rows[0]);
          if (event.verificationState === "verified") throw new DocketError(409, "event_already_verified");
          const superseded = await client.query(
            "SELECT 1 FROM patent.docket_events WHERE supersedes_event_id = $1 LIMIT 1",
            [eventId],
          );
          if (superseded.rows[0]) throw new DocketError(409, "event_superseded");
          const confirmationId = randomUUID();
          const confirmation = await client.query(
            `INSERT INTO patent.docket_events
               (event_id, tenant_id, matter_id, application_id, event_type, source, payload,
                verification_state, human_confirmed, confirms_event_id, actor_user_id, recorded_at)
             VALUES ($1, $2, $3, $4, 'human_confirmation', 'human_confirmation', $5,
                     'verified', true, $6, $7, $8) RETURNING *`,
            [
              confirmationId, actor.tenantId, event.matterId, event.applicationId,
              JSON.stringify({ confirmedEventId: eventId, note: isNonEmptyText(body.note, 200) ? body.note.trim() : null }),
              eventId, actor.userId, at.toISOString(),
            ],
          );
          const provisional = await client.query(
            `SELECT * FROM patent.deadline_instances
              WHERE tenant_id = $1 AND application_id = $2 AND trigger_event_id = $3
                AND status = 'provisional' AND requires_human_acceptance = false`,
            [actor.tenantId, event.applicationId, eventId],
          );
          const armed: Record<string, any>[] = [];
          for (const row of provisional.rows) {
            const computed = isRecord(row.metadata) && typeof row.metadata.computedStatus === "string"
              ? row.metadata.computedStatus
              : "armed";
            let nextStatus: DeadlineStatus = "armed";
            let reason: string | null = "human_confirmed";
            if (computed === "needs_review" || computed === "needs_verification") {
              nextStatus = computed as DeadlineStatus;
              reason = computed === "needs_review" ? "ambiguous_trigger" : "rollover_requires_verification";
            }
            const cadence = row.due_date ? cadenceFor(at, dateOnly(row.due_date)!, row.office as Office) : "standard";
            const updated = await client.query(
              `UPDATE patent.deadline_instances
                  SET status = $1, cadence = $2, armed_at = CASE WHEN $1 = 'armed' THEN $3 ELSE armed_at END,
                      status_reason_code = $4, metadata = metadata || $5::jsonb, updated_at = $3
                WHERE deadline_instance_id = $6 RETURNING *`,
              [
                nextStatus, cadence, at.toISOString(), reason,
                JSON.stringify({ confirmedByEventId: confirmationId }), row.deadline_instance_id,
              ],
            );
            armed.push(updated.rows[0]);
          }
          const application = await loadApplication(client, event.applicationId);
          const satisfiedDeadlineId = await applyEventDeadlineTransition(
            client, actor, application, event, at,
          );
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: event.matterId, actorUserId: actor.userId,
            eventType: "docket_event_confirmed", subjectId: eventId,
            details: {
              confirmationEventId: confirmationId, armedCount: armed.length,
              ...(satisfiedDeadlineId ? { satisfiedDeadlineId } : {}),
            },
            createdAt: at,
          });
          return { confirmation: mapEvent(confirmation.rows[0]), armed, satisfiedDeadlineId };
        });
        return reply({
          confirmation: result.confirmation,
          armedDeadlines: result.armed.map(mapDeadline),
          satisfiedDeadlineId: result.satisfiedDeadlineId,
        }, 201);
      });
    },

    async correctEvent(targetEventId: string, input: unknown): Promise<Response> {
      return run("web.docket_correct_event_failed", async (actor) => {
        if (!isUuid(targetEventId)) return failure(404, "event_not_found");
        const body = isRecord(input) ? input : {};
        const rawCorrectedEventType = body.eventType;
        if (!isNonEmptyText(rawCorrectedEventType, 80)) return failure(422, "event_type_required");
        const eventType = rawCorrectedEventType.trim();
        let receiptSha256: string | null = null;
        if (typeof body.receiptContent === "string") {
          receiptSha256 = createHash("sha256").update(body.receiptContent).digest("hex");
        } else if (typeof body.receiptSha256 === "string" && sha256Pattern.test(body.receiptSha256)) {
          receiptSha256 = body.receiptSha256;
        } else {
          return failure(422, "receipt_sha256_required");
        }
        const payload = isRecord(body.payload) ? body.payload : {};
        for (const key of ["mailDate", "eventDate", "date", "filedDate", "grantDate", "priorityDate", "filingDate"]) {
          if (body[key] !== undefined) {
            if (!isValidCivilDate(body[key])) return failure(422, `${key}_invalid`);
            payload[key] = body[key];
          }
        }
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          await upsertContact(client, actor.tenantId, actor.userId, actor.email, at);
          const targetRes = await client.query(
            "SELECT * FROM patent.docket_events WHERE event_id = $1",
            [targetEventId],
          );
          if (!targetRes.rows[0]) throw new DocketError(404, "event_not_found");
          const target = mapEvent(targetRes.rows[0]);
          const application = await loadApplication(client, target.applicationId);
          const correctionId = randomUUID();
          const inserted = await client.query(
            `INSERT INTO patent.docket_events
               (event_id, tenant_id, matter_id, application_id, event_type, source, payload,
                receipt_sha256, verification_state, human_confirmed, supersedes_event_id,
                actor_user_id, recorded_at)
             VALUES ($1, $2, $3, $4, $5, 'correction', $6, $7, 'verified', false, $8, $9, $10)
             RETURNING *`,
            [
              correctionId, actor.tenantId, application.matterId, application.applicationId,
              eventType, JSON.stringify(payload), receiptSha256, targetEventId, actor.userId, at.toISOString(),
            ],
          );
          const superseded = await client.query(
            `UPDATE patent.deadline_instances
                SET status = 'superseded', status_reason_code = 'corrected_event', updated_at = $1
              WHERE tenant_id = $2 AND trigger_event_id = $3
                AND status IN ('provisional', 'armed', 'overdue', 'needs_review', 'needs_verification')
              RETURNING deadline_instance_id`,
            [at.toISOString(), actor.tenantId, targetEventId],
          );
          const correction = mapEvent(inserted.rows[0]);
          const evaluated = await evaluateEventRules(client, actor, application, correction, {
            triggerEventType: eventType, at,
          });
          await enqueueCommand(client, {
            tenantId: actor.tenantId, matterId: application.matterId,
            commandType: "docket.process_application",
            payload: { applicationId: application.applicationId }, at,
          });
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: application.matterId, actorUserId: actor.userId,
            eventType: "docket_event_corrected", subjectId: correctionId,
            details: {
              supersedesEventId: targetEventId,
              supersededDeadlineCount: superseded.rowCount ?? 0,
              newDeadlineCount: evaluated.deadlines.length,
            },
            createdAt: at,
          });
          return { correction, ...evaluated, supersededIds: superseded.rows.map((row) => row.deadline_instance_id) };
        });
        return reply({
          correction: result.correction,
          deadlines: result.deadlines.map(mapDeadline),
          supersededDeadlineIds: result.supersededIds,
        }, 201);
      });
    },

    async listEvents(applicationId: string): Promise<Response> {
      return run("web.docket_list_events_failed", async (actor) => {
        if (!isUuid(applicationId)) return failure(404, "application_not_found");
        const rows = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: now() }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.docket_events WHERE application_id = $1 ORDER BY recorded_at, event_id",
            [applicationId],
          );
          return res.rows.map(mapEvent);
        });
        return reply(rows, 200);
      });
    },

    async listDeadlines(applicationId?: string): Promise<Response> {
      return run("web.docket_list_deadlines_failed", async (actor) => {
        const rows = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: now() }, async (client) => {
          const res = applicationId
            ? await client.query(
                "SELECT * FROM patent.deadline_instances WHERE application_id = $1 ORDER BY created_at, deadline_instance_id",
                [applicationId],
              )
            : await client.query(
                "SELECT * FROM patent.deadline_instances WHERE tenant_id = $1 ORDER BY created_at, deadline_instance_id",
                [actor.tenantId],
              );
          return res.rows.map(mapDeadline);
        });
        return reply(rows, 200);
      });
    },

    async listActions(applicationId: string): Promise<Response> {
      return run("web.docket_list_actions_failed", async (actor) => {
        if (!isUuid(applicationId)) return failure(404, "application_not_found");
        const rows = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: now() }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.deadline_actions WHERE application_id = $1 ORDER BY created_at, action_id",
            [applicationId],
          );
          return res.rows.map((row) => ({
            actionId: row.action_id as string,
            applicationId: row.application_id as string,
            deadlineInstanceId: row.deadline_instance_id as string | null,
            actionType: row.action_type as string,
            taskCode: row.task_code as string,
            ownerRole: row.owner_role as string,
            dueDate: dateOnly(row.due_date),
            humanOwned: row.human_owned as boolean,
            status: row.status as string,
          }));
        });
        return reply(rows, 200);
      });
    },

    async recomputeApplicationDeadlines(applicationId: string, input?: unknown): Promise<Response> {
      return run("web.docket_recompute_failed", async (actor) => {
        if (!isUuid(applicationId)) return failure(404, "application_not_found");
        const body = isRecord(input) ? input : {};
        if (!isNonEmptyText(body.rulePackVersion, 40)) return failure(422, "rule_pack_version_required");
        const targetVersion = body.rulePackVersion.trim();
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          const application = await loadApplication(client, applicationId);
          const pack = packForApplication(application);
          if (!pack) throw new DocketError(422, "rule_pack_unavailable");
          const targetRules = rulesForPack(pack.packKey, targetVersion);
          if (targetRules.length === 0) throw new DocketError(422, "rule_pack_version_unknown");
          const holidays = await loadHolidays(client, application.office);
          const active = await client.query(
            `SELECT * FROM patent.deadline_instances
              WHERE tenant_id = $1 AND application_id = $2
                AND rule_pack_key = $3 AND status IN ('armed', 'overdue')
              ORDER BY created_at, deadline_instance_id`,
            [actor.tenantId, application.applicationId, pack.packKey],
          );
          const applied: Record<string, any>[] = [];
          const pending: Record<string, any>[] = [];
          for (const old of active.rows) {
            const rule = targetRules.find((candidate) => candidate.ruleKey === old.rule_key);
            if (!rule || rule.humanCheckpoint) continue;
            let event: DocketEventRecord | null = null;
            if (old.trigger_event_id) {
              const eventRes = await client.query(
                "SELECT * FROM patent.docket_events WHERE event_id = $1",
                [old.trigger_event_id],
              );
              if (eventRes.rows[0]) event = mapEvent(eventRes.rows[0]);
            }
            const due = computeRuleDueDate(rule, { application, payload: event?.payload ?? {}, now: at }, holidays);
            if (!due.dueDate || due.statusOverride) continue;
            const oldDue = dateOnly(old.due_date);
            if (!oldDue || oldDue === due.dueDate) continue;
            const metadata = {
              ...(isRecord(old.metadata) ? old.metadata : {}),
              recomputedFromDeadlineId: old.deadline_instance_id,
              upgradeFromPackVersion: old.rule_pack_version,
              upgradeToPackVersion: targetVersion,
              alert: true,
            };
            if (due.dueDate < oldDue) {
              const newRow = await insertDeadline(client, {
                tenantId: actor.tenantId, matterId: application.matterId, application,
                triggerEventId: old.trigger_event_id, rule, due,
                status: due.dueAt && due.dueAt.getTime() <= at.getTime() ? "overdue" : "armed",
                cadence: cadenceFor(at, due.dueDate, application.office),
                metadata, at, supersedesDeadlineId: old.deadline_instance_id,
                statusReasonCode: "rule_pack_upgrade_earlier",
              });
              await client.query(
                `UPDATE patent.deadline_instances
                    SET status = 'superseded', status_reason_code = 'rule_pack_upgrade_earlier', updated_at = $1
                  WHERE deadline_instance_id = $2`,
                [at.toISOString(), old.deadline_instance_id],
              );
              await enqueueNotifications(client, {
                tenantId: actor.tenantId, matterId: application.matterId,
                applicationId: application.applicationId, deadlineInstanceId: newRow.deadline_instance_id,
                bucket: "earlier_date_shift", alertType: "earlier_date_applied",
                dueDate: due.dueDate, office: application.office, now: at,
                roles: ["assignee", "matter_lead", "practitioner_reviewer", "tenant_owner"],
                immediate: true, includeIcs: true,
                occurrence: `upgrade-${targetVersion}`,
                payload: { previousDueDate: oldDue, newDueDate: due.dueDate, ruleKey: rule.ruleKey },
              });
              applied.push(newRow);
            } else {
              const newRow = await insertDeadline(client, {
                tenantId: actor.tenantId, matterId: application.matterId, application,
                triggerEventId: old.trigger_event_id, rule, due,
                status: "provisional", cadence: cadenceFor(at, due.dueDate, application.office),
                metadata, at, requiresHumanAcceptance: true,
                supersedesDeadlineId: old.deadline_instance_id,
                statusReasonCode: "rule_pack_upgrade_later_requires_acceptance",
              });
              pending.push(newRow);
            }
          }
          await enqueueCommand(client, {
            tenantId: actor.tenantId, matterId: application.matterId,
            commandType: "docket.process_application",
            payload: { applicationId: application.applicationId }, at,
          });
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: application.matterId, actorUserId: actor.userId,
            eventType: "docket_rule_pack_recomputed", subjectId: application.applicationId,
            details: {
              rulePackKey: pack.packKey, targetVersion,
              earlierApplied: applied.length, laterPending: pending.length,
            },
            createdAt: at,
          });
          return { applied, pending };
        });
        return reply({
          earlierApplied: result.applied.map(mapDeadline),
          laterPendingAcceptance: result.pending.map(mapDeadline),
        }, 200);
      });
    },

    async acceptLaterDeadline(deadlineInstanceId: string): Promise<Response> {
      return run("web.docket_accept_later_failed", async (actor) => {
        if (!isUuid(deadlineInstanceId)) return failure(404, "deadline_not_found");
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.deadline_instances WHERE deadline_instance_id = $1",
            [deadlineInstanceId],
          );
          if (!res.rows[0]) throw new DocketError(404, "deadline_not_found");
          const deadline = res.rows[0];
          if (deadline.status !== "provisional" || !deadline.requires_human_acceptance) {
            throw new DocketError(409, "deadline_not_awaiting_acceptance");
          }
          const application = await loadApplication(client, deadline.application_id);
          await requireAuthority(client, actor, {
            application, deadlineId: deadlineInstanceId,
            actionType: "later_date_acceptance",
            reason: "human_acceptance_of_later_recomputed_deadline",
            allowModeAOwnerDisclaimer: true,
            allowHumanAcceptance: true,
          });
          const dueAt = deadline.due_at ? new Date(deadline.due_at) : null;
          const nextStatus: DeadlineStatus = dueAt && dueAt.getTime() <= at.getTime() ? "overdue" : "armed";
          const updated = await client.query(
            `UPDATE patent.deadline_instances
                SET status = $1, requires_human_acceptance = false, armed_at = $2,
                    status_reason_code = 'later_date_accepted',
                    metadata = metadata || $3::jsonb, updated_at = $2
              WHERE deadline_instance_id = $4 RETURNING *`,
            [
              nextStatus, at.toISOString(),
              JSON.stringify({ acceptedByUserId: actor.userId, acceptedAt: at.toISOString() }),
              deadlineInstanceId,
            ],
          );
          if (deadline.supersedes_deadline_id) {
            await client.query(
              `UPDATE patent.deadline_instances
                  SET status = 'superseded', status_reason_code = 'rule_pack_upgrade_later_accepted', updated_at = $1
                WHERE deadline_instance_id = $2 AND status IN ('armed', 'overdue')`,
              [at.toISOString(), deadline.supersedes_deadline_id],
            );
          }
          await enqueueCommand(client, {
            tenantId: actor.tenantId, matterId: application.matterId,
            commandType: "docket.process_application",
            payload: { applicationId: application.applicationId }, at,
          });
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: application.matterId, actorUserId: actor.userId,
            eventType: "docket_later_deadline_accepted", subjectId: deadlineInstanceId,
            details: { previousDeadlineId: deadline.supersedes_deadline_id }, createdAt: at,
          });
          return updated.rows[0];
        });
        return reply(mapDeadline(result), 200);
      });
    },

    async extendDeadline(deadlineInstanceId: string, input: unknown): Promise<Response> {
      return run("web.docket_extend_failed", async (actor) => {
        if (!isUuid(deadlineInstanceId)) return failure(404, "deadline_not_found");
        const body = isRecord(input) ? input : {};
        const newDueDateRaw = body.newDueDate;
        if (!isValidCivilDate(newDueDateRaw)) return failure(422, "new_due_date_invalid");
        const newDueDate = newDueDateRaw;
        const rawReason = body.reason;
        if (!isNonEmptyText(rawReason, 1000)) return failure(422, "reason_required");
        const reason = rawReason.trim();
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.deadline_instances WHERE deadline_instance_id = $1 FOR UPDATE",
            [deadlineInstanceId],
          );
          if (!res.rows[0]) throw new DocketError(404, "deadline_not_found");
          const deadline = res.rows[0];
          if (!["armed", "overdue"].includes(deadline.status)) throw new DocketError(409, "deadline_not_extendable");
          const oldDue = dateOnly(deadline.due_date)!;
          if (newDueDate <= oldDue) throw new DocketError(422, "extension_must_be_later");
          const application = await loadApplication(client, deadline.application_id);
          await requireAuthority(client, actor, {
            application, deadlineId: deadlineInstanceId, actionType: "legal_extension",
            reason, jurisdictionInput: body.jurisdiction,
            allowModeAOwnerDisclaimer: false,
          });
          const dueInstant = officeCivilDueInstant(newDueDate, application.office);
          const nextStatus: DeadlineStatus = dueInstant.getTime() <= at.getTime() ? "overdue" : "armed";
          const newId = randomUUID();
          const inserted = await client.query(
            `INSERT INTO patent.deadline_instances
               (deadline_instance_id, tenant_id, matter_id, application_id, trigger_event_id,
                rule_pack_key, rule_pack_version, rule_key, rule_version, deadline_kind, office,
                due_date, due_at, office_timezone, citation, status, statutory, cadence,
                requires_human_acceptance, extended_from_deadline_id, metadata, status_reason_code,
                created_at, armed_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'statutory', $10, $11, $12, $13, $14, $15,
                     true, $16, false, $17, $18, 'legal_extension', $19, $19, $19)
             RETURNING *`,
            [
              newId, actor.tenantId, application.matterId, application.applicationId, deadline.trigger_event_id,
              deadline.rule_pack_key, deadline.rule_pack_version, deadline.rule_key, deadline.rule_version,
              application.office, newDueDate, dueInstant.toISOString(), officeTimezones[application.office],
              `${deadline.citation}; legal extension granted`, nextStatus,
              cadenceFor(at, newDueDate, application.office), deadlineInstanceId,
              JSON.stringify({ extensionOf: deadlineInstanceId, previousDueDate: oldDue }),
              at.toISOString(),
            ],
          );
          await client.query(
            `UPDATE patent.deadline_instances
                SET status = 'extended', status_reason_code = 'legal_extension', updated_at = $1
              WHERE deadline_instance_id = $2`,
            [at.toISOString(), deadlineInstanceId],
          );
          await enqueueCommand(client, {
            tenantId: actor.tenantId, matterId: application.matterId,
            commandType: "docket.process_application",
            payload: { applicationId: application.applicationId }, at,
          });
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: application.matterId, actorUserId: actor.userId,
            eventType: "docket_deadline_extended", subjectId: deadlineInstanceId,
            details: { newDueDate, newDeadlineId: newId }, createdAt: at,
          });
          return inserted.rows[0];
        });
        return reply(mapDeadline(result), 201);
      });
    },

    async overrideDeadline(deadlineInstanceId: string, input: unknown): Promise<Response> {
      return run("web.docket_override_failed", async (actor) => {
        if (!isUuid(deadlineInstanceId)) return failure(404, "deadline_not_found");
        const body = isRecord(input) ? input : {};
        const overrideDueDateRaw = body.dueDate;
        if (!isValidCivilDate(overrideDueDateRaw)) return failure(422, "due_date_invalid");
        const overrideDueDate = overrideDueDateRaw;
        const overrideReasonRaw = body.reason;
        if (!isNonEmptyText(overrideReasonRaw, 1000)) return failure(422, "reason_required");
        const overrideReason = overrideReasonRaw.trim();
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.deadline_instances WHERE deadline_instance_id = $1 FOR UPDATE",
            [deadlineInstanceId],
          );
          if (!res.rows[0]) throw new DocketError(404, "deadline_not_found");
          const deadline = res.rows[0];
          if (["satisfied", "superseded", "not_applicable", "extended"].includes(deadline.status)) {
            throw new DocketError(409, "deadline_not_overridable");
          }
          const application = await loadApplication(client, deadline.application_id);
          await requireAuthority(client, actor, {
            application, deadlineId: deadlineInstanceId, actionType: "deadline_override",
            reason: overrideReason, jurisdictionInput: body.jurisdiction,
            allowModeAOwnerDisclaimer: false,
          });
          const dueInstant = officeCivilDueInstant(overrideDueDate, application.office);
          const nextStatus: DeadlineStatus = dueInstant.getTime() <= at.getTime() ? "overdue" : "armed";
          const newId = randomUUID();
          const inserted = await client.query(
            `INSERT INTO patent.deadline_instances
               (deadline_instance_id, tenant_id, matter_id, application_id, trigger_event_id,
                rule_pack_key, rule_pack_version, rule_key, rule_version, deadline_kind, office,
                due_date, due_at, office_timezone, citation, status, statutory, cadence,
                requires_human_acceptance, supersedes_deadline_id, metadata, status_reason_code,
                created_at, armed_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, 'statutory', $10, $11, $12, $13, $14, $15,
                     true, $16, false, $17, $18, 'deadline_override', $19, $19, $19)
             RETURNING *`,
            [
              newId, actor.tenantId, application.matterId, application.applicationId, deadline.trigger_event_id,
              deadline.rule_pack_key, deadline.rule_pack_version, deadline.rule_key, deadline.rule_version,
              application.office, overrideDueDate, dueInstant.toISOString(), officeTimezones[application.office],
              `${deadline.citation}; practitioner deadline override`, nextStatus,
              cadenceFor(at, overrideDueDate, application.office), deadlineInstanceId,
              JSON.stringify({ overrideOf: deadlineInstanceId, previousDueDate: dateOnly(deadline.due_date) }),
              at.toISOString(),
            ],
          );
          await client.query(
            `UPDATE patent.deadline_instances
                SET status = 'superseded', status_reason_code = 'deadline_override', updated_at = $1
              WHERE deadline_instance_id = $2`,
            [at.toISOString(), deadlineInstanceId],
          );
          await enqueueCommand(client, {
            tenantId: actor.tenantId, matterId: application.matterId,
            commandType: "docket.process_application",
            payload: { applicationId: application.applicationId }, at,
          });
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: application.matterId, actorUserId: actor.userId,
            eventType: "docket_deadline_overridden", subjectId: deadlineInstanceId,
            details: { dueDate: overrideDueDate, newDeadlineId: newId }, createdAt: at,
          });
          return inserted.rows[0];
        });
        return reply(mapDeadline(result), 201);
      });
    },

    async declareMissed(deadlineInstanceId: string, input: unknown): Promise<Response> {
      return run("web.docket_declare_missed_failed", async (actor) => {
        if (!isUuid(deadlineInstanceId)) return failure(404, "deadline_not_found");
        const body = isRecord(input) ? input : {};
        const missedReasonRaw = body.reason;
        if (!isNonEmptyText(missedReasonRaw, 1000)) return failure(422, "reason_required");
        const missedReason = missedReasonRaw.trim();
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          await upsertContact(client, actor.tenantId, actor.userId, actor.email, at);
          const res = await client.query(
            "SELECT * FROM patent.deadline_instances WHERE deadline_instance_id = $1 FOR UPDATE",
            [deadlineInstanceId],
          );
          if (!res.rows[0]) throw new DocketError(404, "deadline_not_found");
          const deadline = res.rows[0];
          if (!["armed", "overdue"].includes(deadline.status)) throw new DocketError(409, "deadline_not_armed");
          const application = await loadApplication(client, deadline.application_id);
          const authority = await requireAuthority(client, actor, {
            application, deadlineId: deadlineInstanceId, actionType: "missed_declaration",
            reason: missedReason, jurisdictionInput: body.jurisdiction,
            disclaimerAcknowledged: body.disclaimerAcknowledged === true,
            allowModeAOwnerDisclaimer: true,
          });
          const incidentId = randomUUID();
          const incident = await client.query(
            `INSERT INTO patent.missed_deadline_incidents
               (incident_id, tenant_id, matter_id, application_id, deadline_instance_id,
                declared_by_user_id, declared_by_mode, jurisdiction, verification_id,
                disclaimer_acknowledged, reason, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
             RETURNING *`,
            [
              incidentId, actor.tenantId, application.matterId, application.applicationId, deadlineInstanceId,
              actor.userId, authority.actorMode, authority.jurisdiction, authority.verificationId,
              authority.actorMode === "mode_a_owner_disclaimer", missedReason, at.toISOString(),
            ],
          );
          const checklistCodes = [
            "assess_late_filing_options", "preserve_evidence", "notify_owner",
            "practitioner_review", "record_late_evidence",
          ];
          const checklist: Record<string, any>[] = [];
          for (const code of checklistCodes) {
            const item = await client.query(
              `INSERT INTO patent.incident_remediation_items
                 (item_id, tenant_id, incident_id, matter_id, item_code, required, status, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, true, 'open', $6, $6) RETURNING *`,
              [randomUUID(), actor.tenantId, incidentId, application.matterId, code, at.toISOString()],
            );
            checklist.push(item.rows[0]);
          }
          await client.query(
            `UPDATE patent.deadline_instances
                SET status = 'missed', status_reason_code = 'human_declared_missed', updated_at = $1
              WHERE deadline_instance_id = $2`,
            [at.toISOString(), deadlineInstanceId],
          );
          await enqueueNotifications(client, {
            tenantId: actor.tenantId, matterId: application.matterId,
            applicationId: application.applicationId, deadlineInstanceId,
            bucket: "MISSED", alertType: "missed_declared", dueDate: dateOnly(deadline.due_date),
            office: application.office, now: at,
            roles: ["assignee", "matter_lead", "practitioner_reviewer", "tenant_owner"],
            immediate: true, includeIcs: true, occurrence: `missed-${incidentId}`,
            payload: { incidentId },
          });
          await enqueueCommand(client, {
            tenantId: actor.tenantId, matterId: application.matterId,
            commandType: "docket.process_application",
            payload: { applicationId: application.applicationId }, at,
          });
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: application.matterId, actorUserId: actor.userId,
            eventType: "docket_missed_declared", subjectId: incidentId,
            details: { deadlineInstanceId, mode: authority.actorMode }, createdAt: at,
          });
          let lateEvidence: Record<string, any> | null = null;
          if (isRecord(body.lateEvidence)) {
            const evidence = await insertLateEvidence(client, actor, {
              tenantId: actor.tenantId,
              matterId: application.matterId,
              applicationId: application.applicationId,
              incidentId,
              input: body.lateEvidence,
              at,
            });
            lateEvidence = evidence;
          }
          return { incident: incident.rows[0], checklist, lateEvidence };
        });
        return reply({
          incidentId: result.incident.incident_id,
          matterId: result.incident.matter_id,
          deadlineInstanceId: result.incident.deadline_instance_id,
          declaredByMode: result.incident.declared_by_mode,
          disclaimerAcknowledged: result.incident.disclaimer_acknowledged,
          reason: result.incident.reason,
          createdAt: new Date(result.incident.created_at).toISOString(),
          checklist: result.checklist.map((row) => ({
            itemId: row.item_id,
            itemCode: row.item_code,
            required: row.required,
            status: row.status,
          })),
          lateEvidence: result.lateEvidence,
        }, 201);
      });
    },

    async recordLateEvidence(incidentId: string, input: unknown): Promise<Response> {
      return run("web.docket_late_evidence_failed", async (actor) => {
        if (!isUuid(incidentId)) return failure(404, "incident_not_found");
        const body = isRecord(input) ? input : {};
        const at = now();
        const created = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          const incident = await client.query(
            "SELECT * FROM patent.missed_deadline_incidents WHERE incident_id = $1",
            [incidentId],
          );
          if (!incident.rows[0]) throw new DocketError(404, "incident_not_found");
          const row = incident.rows[0];
          return insertLateEvidence(client, actor, {
            tenantId: actor.tenantId, matterId: row.matter_id, applicationId: row.application_id,
            incidentId, input: body, at,
          });
        });
        return reply(created, 201);
      });
    },

    async completeRemediationItem(itemId: string): Promise<Response> {
      return run("web.docket_remediation_failed", async (actor) => {
        if (!isUuid(itemId)) return failure(404, "remediation_item_not_found");
        const at = now();
        const row = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          const res = await client.query(
            `UPDATE patent.incident_remediation_items
                SET status = 'completed', completed_by_user_id = $1, completed_at = $2, updated_at = $2
              WHERE item_id = $3 AND status = 'open' RETURNING *`,
            [actor.userId, at.toISOString(), itemId],
          );
          if (!res.rows[0]) throw new DocketError(404, "remediation_item_not_found");
          return res.rows[0];
        });
        return reply({
          itemId: row.item_id,
          incidentId: row.incident_id,
          itemCode: row.item_code,
          status: row.status,
          completedAt: new Date(row.completed_at).toISOString(),
        }, 200);
      });
    },

    async resolveIncident(incidentId: string, input: unknown): Promise<Response> {
      return run("web.docket_resolve_incident_failed", async (actor) => {
        if (!isUuid(incidentId)) return failure(404, "incident_not_found");
        const body = isRecord(input) ? input : {};
        const rawResolutionCode = body.resolutionCode;
        if (!isNonEmptyText(rawResolutionCode, 120)) return failure(422, "resolution_code_required");
        const resolutionCode = rawResolutionCode.trim();
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          const incident = await client.query(
            "SELECT * FROM patent.missed_deadline_incidents WHERE incident_id = $1",
            [incidentId],
          );
          if (!incident.rows[0]) throw new DocketError(404, "incident_not_found");
          const open = await client.query<{ count: string }>(
            `SELECT count(*)::text AS count FROM patent.incident_remediation_items
              WHERE incident_id = $1 AND required AND status <> 'completed'`,
            [incidentId],
          );
          if (Number(open.rows[0]?.count ?? "0") > 0) throw new DocketError(409, "remediation_incomplete");
          const existing = await client.query(
            "SELECT 1 FROM patent.incident_resolutions WHERE incident_id = $1",
            [incidentId],
          );
          if (existing.rows[0]) throw new DocketError(409, "incident_already_resolved");
          const resolution = await client.query(
            `INSERT INTO patent.incident_resolutions
               (resolution_id, tenant_id, incident_id, matter_id, resolved_by_user_id,
                resolution_code, note_code, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING *`,
            [
              randomUUID(), actor.tenantId, incidentId, incident.rows[0].matter_id, actor.userId,
              resolutionCode, isNonEmptyText(body.noteCode, 120) ? body.noteCode.trim() : null,
              at.toISOString(),
            ],
          );
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: incident.rows[0].matter_id, actorUserId: actor.userId,
            eventType: "docket_missed_resolved", subjectId: incidentId,
            details: { resolutionCode }, createdAt: at,
          });
          return resolution.rows[0];
        });
        return reply({
          resolutionId: result.resolution_id,
          incidentId: result.incident_id,
          resolutionCode: result.resolution_code,
          resolvedAt: new Date(result.created_at).toISOString(),
        }, 201);
      });
    },

    async listIncidents(matterId?: string): Promise<Response> {
      return run("web.docket_list_incidents_failed", async (actor) => {
        const rows = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: now() }, async (client) => {
          const res = matterId
            ? await client.query(
                `SELECT i.*, (SELECT resolution_id FROM patent.incident_resolutions r WHERE r.incident_id = i.incident_id) AS resolution_id
                   FROM patent.missed_deadline_incidents i WHERE i.matter_id = $1 ORDER BY i.created_at, i.incident_id`,
                [matterId],
              )
            : await client.query(
                `SELECT i.*, (SELECT resolution_id FROM patent.incident_resolutions r WHERE r.incident_id = i.incident_id) AS resolution_id
                   FROM patent.missed_deadline_incidents i WHERE i.tenant_id = $1 ORDER BY i.created_at, i.incident_id`,
                [actor.tenantId],
              );
          return res.rows.map((row) => ({
            incidentId: row.incident_id as string,
            matterId: row.matter_id as string,
            applicationId: row.application_id as string,
            deadlineInstanceId: row.deadline_instance_id as string,
            declaredByMode: row.declared_by_mode as string,
            disclaimerAcknowledged: row.disclaimer_acknowledged as boolean,
            reason: row.reason as string,
            resolved: Boolean(row.resolution_id),
            resolutionId: (row.resolution_id as string | null) ?? null,
            createdAt: new Date(row.created_at).toISOString(),
          }));
        });
        return reply(rows, 200);
      });
    },

    async computeAnnuitySchedule(applicationId: string): Promise<Response> {
      return run("web.docket_annuity_failed", async (actor) => {
        if (!isUuid(applicationId)) return failure(404, "application_not_found");
        const at = now();
        const result = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          await upsertContact(client, actor.tenantId, actor.userId, actor.email, at);
          const application = await loadApplication(client, applicationId);
          const holidays = await loadHolidays(client, application.office);
          let entries: Array<{ ruleKey: string; dueDate: string; dueAt: string; status: DeadlineStatus; citation: string }> = [];
          if (application.office === "EP") {
            const active = typeof options.epProfileActive === "function"
              ? await options.epProfileActive(at)
              : options.epProfileActive === true;
            if (!active) {
              const action = await insertManualAnnuityTask(client, actor, application, "EPO_PROFILE_VERIFICATION_REQUIRED", at);
              return { office: "EP", status: "gated" as const, reasonCode: "epo_profile_verification_required", entries: [], manualTask: action };
            }
            entries = buildAnnuityEntries("EP", application, holidays);
          } else if (application.office === "IN" || application.office === "US") {
            entries = buildAnnuityEntries(application.office, application, holidays);
          } else {
            const action = await insertManualAnnuityTask(client, actor, application, "UNSUPPORTED_OFFICE_MANUAL_ANNUITY", at);
            return { office: application.office, status: "unsupported" as const, reasonCode: "office_not_supported", entries: [], manualTask: action };
          }
          const pack = activeRulePackVersions.GENERIC;
          const persisted: Record<string, any>[] = [];
          for (const entry of entries) {
            const existing = await client.query(
              `SELECT deadline_instance_id FROM patent.deadline_instances
                WHERE tenant_id = $1 AND application_id = $2 AND rule_key = $3
                  AND status NOT IN ('superseded') LIMIT 1`,
              [actor.tenantId, application.applicationId, entry.ruleKey],
            );
            if (existing.rows[0]) continue;
            const rule: DeadlineRule = {
              packKey: pack.packKey, packVersion: pack.version, ruleKey: entry.ruleKey, ruleVersion: pack.version,
              office: application.office, jurisdiction: jurisdictionForOffice(application.office),
              triggerEvents: [], citation: entry.citation,
              rolloverCitation: application.office === "US" ? "35 U.S.C. §21(b)" : undefined,
              baseDate: () => entry.dueDate,
              months: 0,
              metadata: { category: "annuity" },
            };
            const due = computeRuleDueDate(rule, { application, payload: {}, now: at }, holidays);
            const status: DeadlineStatus = due.statusOverride ?? entry.status;
            const inserted = await insertDeadline(client, {
              tenantId: actor.tenantId, matterId: application.matterId, application,
              triggerEventId: null, rule, due, status,
              cadence: cadenceFor(at, due.dueDate ?? entry.dueDate, application.office),
              metadata: { category: "annuity", ruleKey: entry.ruleKey }, at,
            });
            persisted.push(inserted);
          }
          return {
            office: application.office,
            status: "active" as const,
            entries: entries.map((entry, index) => ({
              ...entry,
              deadlineInstanceId: persisted[index]?.deadline_instance_id ?? null,
              pinnedStatus: persisted[index]?.status ?? entry.status,
            })),
            manualTask: null,
          };
        });
        return reply(result, 200);
      });
    },

    async satisfyDeadline(deadlineInstanceId: string, input?: unknown): Promise<Response> {
      return run("web.docket_satisfy_failed", async (actor) => {
        if (!isUuid(deadlineInstanceId)) return failure(404, "deadline_not_found");
        const body = isRecord(input) ? input : {};
        const reasonCode = isNonEmptyText(body.reasonCode, 120) ? body.reasonCode.trim() : "human_satisfied";
        const at = now();
        const row = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          const current = await client.query(
            "SELECT * FROM patent.deadline_instances WHERE deadline_instance_id = $1 FOR UPDATE",
            [deadlineInstanceId],
          );
          if (!current.rows[0]) throw new DocketError(404, "deadline_not_found");
          if (!["armed", "overdue"].includes(current.rows[0].status)) {
            throw new DocketError(409, "deadline_not_satisfiable");
          }
          const updated = await client.query(
            `UPDATE patent.deadline_instances
                SET status = 'satisfied', status_reason_code = $1,
                    metadata = metadata || $2::jsonb, updated_at = $3
              WHERE deadline_instance_id = $4 RETURNING *`,
            [
              reasonCode, JSON.stringify({ satisfiedByUserId: actor.userId }), at.toISOString(), deadlineInstanceId,
            ],
          );
          await enqueueCommand(client, {
            tenantId: actor.tenantId, matterId: current.rows[0].matter_id,
            commandType: "docket.process_application",
            payload: { applicationId: current.rows[0].application_id }, at,
          });
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: current.rows[0].matter_id, actorUserId: actor.userId,
            eventType: "docket_deadline_satisfied", subjectId: deadlineInstanceId,
            details: { reasonCode }, createdAt: at,
          });
          return updated.rows[0];
        });
        return reply(mapDeadline(row), 200);
      });
    },

    async markDeadlineNotApplicable(deadlineInstanceId: string, input?: unknown): Promise<Response> {
      return run("web.docket_not_applicable_failed", async (actor) => {
        if (!isUuid(deadlineInstanceId)) return failure(404, "deadline_not_found");
        const body = isRecord(input) ? input : {};
        const reasonCode = isNonEmptyText(body.reasonCode, 120) ? body.reasonCode.trim() : "marked_not_applicable";
        const at = now();
        const row = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          const current = await client.query(
            "SELECT * FROM patent.deadline_instances WHERE deadline_instance_id = $1 FOR UPDATE",
            [deadlineInstanceId],
          );
          if (!current.rows[0]) throw new DocketError(404, "deadline_not_found");
          if (["satisfied", "superseded", "not_applicable", "extended", "missed"].includes(current.rows[0].status)) {
            throw new DocketError(409, "deadline_terminal");
          }
          const updated = await client.query(
            `UPDATE patent.deadline_instances
                SET status = 'not_applicable', status_reason_code = $1,
                    metadata = metadata || $2::jsonb, updated_at = $3
              WHERE deadline_instance_id = $4 RETURNING *`,
            [
              reasonCode, JSON.stringify({ notApplicableByUserId: actor.userId }), at.toISOString(), deadlineInstanceId,
            ],
          );
          await enqueueCommand(client, {
            tenantId: actor.tenantId, matterId: current.rows[0].matter_id,
            commandType: "docket.process_application",
            payload: { applicationId: current.rows[0].application_id }, at,
          });
          await recordAudit(client, {
            tenantId: actor.tenantId, matterId: current.rows[0].matter_id, actorUserId: actor.userId,
            eventType: "docket_deadline_not_applicable", subjectId: deadlineInstanceId,
            details: { reasonCode }, createdAt: at,
          });
          return updated.rows[0];
        });
        return reply(mapDeadline(row), 200);
      });
    },

    async createInternalReminder(applicationId: string, input: unknown): Promise<Response> {
      return run("web.docket_internal_reminder_failed", async (actor) => {
        if (!isUuid(applicationId)) return failure(404, "application_not_found");
        const body = isRecord(input) ? input : {};
        const rawLabelCode = body.labelCode;
        if (!isNonEmptyText(rawLabelCode, 120)) return failure(422, "label_code_required");
        const labelCode = rawLabelCode.trim();
        const remindAtRaw = body.remindAt;
        if (typeof remindAtRaw !== "string" || Number.isNaN(new Date(remindAtRaw).getTime())) {
          return failure(422, "remind_at_invalid");
        }
        const remindAt = new Date(remindAtRaw).toISOString();
        const at = now();
        const created = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
          const application = await loadApplication(client, applicationId);
          const res = await client.query(
            `INSERT INTO patent.internal_reminders
               (reminder_id, tenant_id, matter_id, application_id, label_code, remind_at, status,
                created_by_user_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, 'open', $7, $8, $8) RETURNING *`,
            [
              randomUUID(), actor.tenantId, application.matterId, application.applicationId,
              labelCode, remindAt, actor.userId, at.toISOString(),
            ],
          );
          return res.rows[0];
        });
        return reply({
          reminderId: created.reminder_id,
          applicationId: created.application_id,
          labelCode: created.label_code,
          remindAt: new Date(created.remind_at).toISOString(),
          status: created.status,
        }, 201);
      });
    },

    async listInternalReminders(applicationId: string): Promise<Response> {
      return run("web.docket_list_internal_reminders_failed", async (actor) => {
        if (!isUuid(applicationId)) return failure(404, "application_not_found");
        const rows = await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: now() }, async (client) => {
          const res = await client.query(
            "SELECT * FROM patent.internal_reminders WHERE application_id = $1 ORDER BY remind_at, reminder_id",
            [applicationId],
          );
          return res.rows.map((row) => ({
            reminderId: row.reminder_id as string,
            applicationId: row.application_id as string,
            labelCode: row.label_code as string,
            remindAt: new Date(row.remind_at).toISOString(),
            status: row.status as string,
          }));
        });
        return reply(rows, 200);
      });
    },

    async deleteMatter(matterId: string): Promise<Response> {
      return run("web.docket_delete_matter_failed", async (actor) => {
        if (!isUuid(matterId)) return failure(404, "matter_not_found");
        const at = now();
        try {
          await withTenantContext(pool, { tenantId: actor.tenantId, userId: actor.userId, now: at }, async (client) => {
            await client.query("SELECT patent.delete_matter($1)", [matterId]);
          });
          return reply({ deleted: true, matterId }, 200);
        } catch (error) {
          return sqlFailure(error, "web.docket_delete_matter_failed");
        }
      });
    },
  };

  async function insertLateEvidence(
    client: PoolClient,
    actor: Actor,
    input: {
      tenantId: string;
      matterId: string;
      applicationId: string;
      incidentId: string;
      input: Record<string, unknown>;
      at: Date;
    },
  ): Promise<Record<string, any>> {
    const raw = input.input;
    const filedAt = typeof raw.filedAt === "string" ? new Date(raw.filedAt) : null;
    const recordedAt = typeof raw.recordedAt === "string" ? new Date(raw.recordedAt) : input.at;
    if (!filedAt || Number.isNaN(filedAt.getTime()) || Number.isNaN(recordedAt.getTime())) {
      throw new DocketError(422, "late_evidence_timestamps_invalid");
    }
    if (recordedAt.getTime() < filedAt.getTime()) {
      throw new DocketError(422, "recorded_at_before_filed_at");
    }
    const hash = typeof raw.evidenceSha256 === "string" && sha256Pattern.test(raw.evidenceSha256)
      ? raw.evidenceSha256
      : createHash("sha256").update(`${filedAt.toISOString()}|${recordedAt.toISOString()}`).digest("hex");
    const res = await client.query(
      `INSERT INTO patent.late_filing_evidence
         (evidence_id, tenant_id, matter_id, application_id, incident_id, filed_at, recorded_at,
          evidence_sha256, recorded_by_user_id, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) RETURNING *`,
      [
        randomUUID(), input.tenantId, input.matterId, input.applicationId, input.incidentId,
        filedAt.toISOString(), recordedAt.toISOString(), hash, actor.userId, input.at.toISOString(),
      ],
    );
    const row = res.rows[0];
    return {
      evidenceId: row.evidence_id,
      incidentId: row.incident_id,
      filedAt: new Date(row.filed_at).toISOString(),
      recordedAt: new Date(row.recorded_at).toISOString(),
      evidenceSha256: row.evidence_sha256,
    };
  }

  async function insertManualAnnuityTask(
    client: PoolClient,
    actor: Actor,
    application: ApplicationRecord,
    taskCode: string,
    at: Date,
  ): Promise<Record<string, unknown>> {
    const res = await client.query(
      `INSERT INTO patent.deadline_actions
         (action_id, tenant_id, matter_id, application_id, action_type, task_code, owner_role,
          human_owned, status, metadata, created_at, updated_at)
       VALUES ($1, $2, $3, $4, 'manual_task', $5, 'matter_lead', true, 'open', $6, $7, $7)
       RETURNING *`,
      [
        randomUUID(), actor.tenantId, application.matterId, application.applicationId, taskCode,
        JSON.stringify({ office: application.office }), at.toISOString(),
      ],
    );
    return {
      actionId: res.rows[0].action_id,
      taskCode: res.rows[0].task_code,
      actionType: res.rows[0].action_type,
      status: res.rows[0].status,
    };
  }
}

function buildAnnuityEntries(
  office: "IN" | "US" | "EP",
  application: ApplicationRecord,
  holidays: ReadonlySet<string>,
): Array<{ ruleKey: string; dueDate: string; dueAt: string; status: DeadlineStatus; citation: string }> {
  const entries: Array<{ ruleKey: string; dueDate: string; dueAt: string; status: DeadlineStatus; citation: string }> = [];
  if (office === "IN") {
    if (!application.filingDate) return entries;
    for (let year = 3; year <= 20; year += 1) {
      const raw = addMonthsCivil(application.filingDate, (year - 1) * 12);
      const dueDate = raw;
      const weekendOrHoliday = isWeekendCivil(dueDate) || holidays.has(dueDate);
      entries.push({
        ruleKey: `annuity.in.year.${year}`,
        dueDate,
        dueAt: officeCivilDueInstant(dueDate, "IN").toISOString(),
        status: weekendOrHoliday ? "needs_verification" : "armed",
        citation: `Patents Rules 2003 Rule 80 / First Schedule renewal year ${year}`,
      });
    }
    return entries;
  }
  if (office === "US") {
    if (!application.grantDate) return entries;
    const windows: Array<[string, number, string]> = [
      ["annuity.us.maintenance_3_5", 42, "35 U.S.C. §41(b) 3.5-year maintenance fee"],
      ["annuity.us.maintenance_7_5", 90, "35 U.S.C. §41(b) 7.5-year maintenance fee"],
      ["annuity.us.maintenance_11_5", 138, "35 U.S.C. §41(b) 11.5-year maintenance fee"],
    ];
    for (const [ruleKey, months, citation] of windows) {
      const raw = addMonthsCivil(application.grantDate, months);
      let cursor = raw;
      while (isWeekendCivil(cursor) || holidays.has(cursor)) cursor = addDaysCivil(cursor, 1);
      entries.push({
        ruleKey, dueDate: cursor, dueAt: officeCivilDueInstant(cursor, "US").toISOString(),
        status: "armed", citation,
      });
    }
    return entries;
  }
  if (!application.filingDate) return entries;
  for (let year = 3; year <= 20; year += 1) {
    const raw = addMonthsCivil(application.filingDate, (year - 1) * 12);
    const weekendOrHoliday = isWeekendCivil(raw) || holidays.has(raw);
    entries.push({
      ruleKey: `annuity.ep.year.${year}`,
      dueDate: raw,
      dueAt: officeCivilDueInstant(raw, "EP").toISOString(),
      status: weekendOrHoliday ? "needs_verification" : "armed",
      citation: `EPC Rule 51(1) renewal year ${year}`,
    });
  }
  return entries;
}
