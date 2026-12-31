import { createHash } from "node:crypto";
import type { Pool } from "pg";
import type { ReadIdentity } from "./access";
import { failure, isUuid, provisionContext, reply, withTenantContext } from "./tenancy";

export const REPORT_VERSION = "review-report-v1" as const;
export const reportStages = [
  "INTAKE", "DISCLOSURE_KG", "INTERVIEW", "CLAIM_TREE", "CLAIM_FREEZE",
  "SLOT_DRAFTING", "LAYER1_CHECKS", "LAYER2_JUDGES", "FIX_LOOP",
  "AS_FILED_AUDIT", "EXPORT", "COMPLETE",
] as const;
export const reportVerdicts = ["PASS", "BLOCKED", "AWAITING_HUMAN", "WARN"] as const;
export const findingStatuses = ["open", "resolved", "waived", "stale"] as const;
export const findingSeverities = ["hard_block", "soft_block", "warning", "advisory"] as const;
export const fixClasses = [
  "GROUNDING_GAP", "CLAIM_SCOPE", "SPEC_SUPPORT", "ELIGIBILITY_EVIDENCE", "FORMAT_PARITY",
] as const;

export type ReportStage = (typeof reportStages)[number];
export type ReportVerdict = (typeof reportVerdicts)[number];
export type FindingStatus = (typeof findingStatuses)[number];
export type FindingSeverity = (typeof findingSeverities)[number];
export type FixClass = (typeof fixClasses)[number];

export type FindingSignature = { ruleId: string; targetId: string; code: string; key: string };

export type ReportFinding = {
  ruleId: string;
  targetId: string;
  code: string;
  severity: FindingSeverity;
  message?: string;
  status: FindingStatus;
  signature: { ruleId: string; targetId: string; code: string };
  signatureKey: string;
  firstSeenRound: number;
  lastSeenRound: number;
  resolvedRound?: number;
  waiverId?: string;
  [key: string]: unknown;
};

export type ReviewReport = {
  schemaVersion: typeof REPORT_VERSION;
  runId: string;
  matterId: string;
  round: number;
  stage: ReportStage;
  verdict: ReportVerdict;
  blocked: boolean;
  findings: ReportFinding[];
  openQuestions: JsonObject[];
  questions: JsonObject[];
  judges: JsonObject[];
  disagreements: JsonObject[];
  waivers: JsonObject[];
  fixTasks: JsonObject[];
  escalations: JsonObject[];
  evidenceTraceMap: JsonObject;
  asFiledAudit: JsonObject | null;
  summary: {
    findingCount: number;
    openCount: number;
    resolvedCount: number;
    waivedCount: number;
    staleCount: number;
    hardBlockCount: number;
  };
  roundHistory?: JsonObject[];
  canonicalJson?: string;
  reportHash?: string;
  reportId?: string;
};

export type JsonObject = Record<string, unknown>;

const isRecord = (value: unknown): value is JsonObject =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value).filter((key) => value[key] !== undefined).sort()
      .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function sha256Hex(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export function findingSignature(ruleId: string, targetId: string, code: string): FindingSignature {
  return { ruleId, targetId, code, key: `${ruleId}|${targetId}|${code}` };
}

export function normalizeFinding(input: JsonObject, round: number): ReportFinding {
  for (const key of ["ruleId", "targetId", "code", "severity"]) {
    if (typeof input[key] !== "string" || !input[key]) {
      throw new Error(`finding_missing_${key}`);
    }
  }
  if (!(findingSeverities as readonly string[]).includes(String(input.severity))) {
    throw new Error("finding_severity_invalid");
  }
  const signature = findingSignature(String(input.ruleId), String(input.targetId), String(input.code));
  const status = (input.status === undefined ? "open" : String(input.status)) as FindingStatus;
  if (!(findingStatuses as readonly string[]).includes(status)) {
    throw new Error("finding_status_invalid");
  }
  const normalized: ReportFinding = {
    ...clone(input),
    ruleId: signature.ruleId,
    targetId: signature.targetId,
    code: signature.code,
    severity: input.severity as FindingSeverity,
    status,
    signature: { ruleId: signature.ruleId, targetId: signature.targetId, code: signature.code },
    signatureKey: signature.key,
    firstSeenRound: Number(input.firstSeenRound ?? round),
    lastSeenRound: round,
  };
  return normalized;
}

export function updateFindingLifecycle(
  previous: ReportFinding[] | null | undefined,
  current: JsonObject[] | null | undefined,
  options: {
    round: number;
    waivedSignatures?: Iterable<string>;
    staleTargets?: Iterable<string>;
  },
): ReportFinding[] {
  const waived = new Set(options.waivedSignatures ?? []);
  const stale = new Set(options.staleTargets ?? []);
  const prev = new Map((previous ?? []).map((finding) => [finding.signatureKey, finding]));
  const result = new Map<string, ReportFinding>();
  const currentNormalized = (current ?? []).map((finding) => normalizeFinding(finding, options.round));
  for (const finding of currentNormalized) {
    const old = prev.get(finding.signatureKey);
    if (old) {
      finding.firstSeenRound = old.firstSeenRound ?? options.round;
      if (old.status === "waived" && waived.has(finding.signatureKey)) {
        finding.status = "waived";
        if (old.waiverId) finding.waiverId = old.waiverId;
      } else if (old.status === "resolved") {
        finding.status = "open";
        finding.firstSeenRound = options.round;
      }
    }
    if (waived.has(finding.signatureKey)) finding.status = "waived";
    else if (finding.status !== "waived") finding.status = "open";
    result.set(finding.signatureKey, finding);
  }
  for (const [key, old] of prev) {
    if (result.has(key)) continue;
    const carried = clone(old);
    if (old.status === "open") {
      carried.status = stale.has(old.targetId) ? "stale" : "resolved";
      carried.resolvedRound = options.round;
    }
    carried.lastSeenRound = old.lastSeenRound ?? options.round;
    result.set(key, carried);
  }
  return [...result.values()].sort((a, b) => a.signatureKey.localeCompare(b.signatureKey));
}

export type BuildReportInput = {
  runId: string;
  matterId: string;
  round: number;
  stage: string;
  verdict: string;
  findings?: JsonObject[];
  questions?: JsonObject[];
  judges?: JsonObject[];
  disagreements?: JsonObject[];
  waivers?: JsonObject[];
  evidenceTraceMap?: JsonObject;
  fixTasks?: JsonObject[];
  escalations?: JsonObject[];
  asFiledAudit?: JsonObject | null;
  roundHistory?: JsonObject[];
};

export function buildReviewReport(input: BuildReportInput): ReviewReport {
  if (!(reportStages as readonly string[]).includes(input.stage)) throw new Error("report_stage_invalid");
  if (!(reportVerdicts as readonly string[]).includes(input.verdict)) throw new Error("report_verdict_invalid");
  const findings = (input.findings ?? []).map((finding) => normalizeFinding(finding, input.round));
  const report: ReviewReport = {
    schemaVersion: REPORT_VERSION,
    runId: input.runId,
    matterId: input.matterId,
    round: input.round,
    stage: input.stage as ReportStage,
    verdict: input.verdict as ReportVerdict,
    blocked: ["BLOCKED", "AWAITING_HUMAN"].includes(input.verdict),
    findings,
    openQuestions: (input.questions ?? []).filter((question) => question.status !== "answered"),
    questions: clone(input.questions ?? []),
    judges: clone(input.judges ?? []),
    disagreements: clone(input.disagreements ?? []),
    waivers: clone(input.waivers ?? []),
    fixTasks: clone(input.fixTasks ?? []),
    escalations: clone(input.escalations ?? []),
    evidenceTraceMap: clone(input.evidenceTraceMap ?? {}),
    asFiledAudit: input.asFiledAudit ? clone(input.asFiledAudit) : null,
    summary: {
      findingCount: findings.length,
      openCount: findings.filter((finding) => finding.status === "open").length,
      resolvedCount: findings.filter((finding) => finding.status === "resolved").length,
      waivedCount: findings.filter((finding) => finding.status === "waived").length,
      staleCount: findings.filter((finding) => finding.status === "stale").length,
      hardBlockCount: findings.filter((finding) => finding.severity === "hard_block" && finding.status === "open").length,
    },
  };
  if (input.roundHistory !== undefined) report.roundHistory = clone(input.roundHistory);
  const canonicalBody: JsonObject = { ...report };
  delete canonicalBody.canonicalJson;
  delete canonicalBody.reportHash;
  const canonicalJson = stableStringify(canonicalBody);
  report.canonicalJson = canonicalJson;
  report.reportHash = sha256Hex(canonicalJson);
  return report;
}

export function renderReviewReport(report: ReviewReport): string {
  const lines = [
    `# Review Report — ${report.verdict}`,
    `Stage: ${report.stage}`,
    `Matter: ${report.matterId}`,
    `Run: ${report.runId}`,
    `Round: ${report.round}`,
    "",
    "## Findings",
  ];
  for (const finding of report.findings) {
    lines.push(`- [${finding.status}] ${finding.ruleId} / ${finding.targetId} / ${finding.code} (${finding.severity}): ${String(finding.message ?? "")}`);
  }
  if (report.findings.length === 0) lines.push("- none");
  lines.push("", "## Judges");
  for (const rawJudge of report.judges) {
    const judge = isRecord(rawJudge) ? rawJudge : {};
    lines.push(`- ${String(judge.judgeId ?? "")} (${String(judge.kind ?? "")}, ${String(judge.family ?? "")}, temp=${String(judge.temperature ?? "")}, rubric=${String(judge.rubricVersion ?? "")})`);
    const axes = Array.isArray(judge.axes) ? judge.axes : [];
    for (const rawAxis of axes) {
      const axis = isRecord(rawAxis) ? rawAxis : {};
      lines.push(`  - ${String(axis.axis ?? "")}: score=${String(axis.score ?? "")} band=${String(axis.band ?? "")} rationale=${String(axis.rationale ?? "")}`);
    }
  }
  if (report.judges.length === 0) lines.push("- none");
  lines.push("", "## Disagreements");
  for (const disagreement of report.disagreements) {
    lines.push(`- ${String(disagreement.axis ?? "")}: ${String(disagreement.code ?? "")}`);
  }
  if (report.disagreements.length === 0) lines.push("- none");
  lines.push("", "## Waivers");
  for (const waiver of report.waivers) {
    lines.push(`- ${String(waiver.axis ?? "")} ${String(waiver.tier ?? "")} mode=${String(waiver.mode ?? "")} verified=${String(waiver.verifiedPractitioner ?? "")} reason=${String(waiver.reason ?? "")}`);
  }
  if (report.waivers.length === 0) lines.push("- none");
  lines.push("", "## Escalations");
  for (const escalation of report.escalations) {
    lines.push(`- ${String(escalation.code ?? "")}: ${String(escalation.message ?? "")}`);
  }
  if (report.escalations.length === 0) lines.push("- none");
  lines.push("", "## Open Questions");
  for (const question of report.openQuestions) {
    lines.push(`- ${String(question.questionId ?? "")} ${String(question.text ?? "")}`);
  }
  if (report.openQuestions.length === 0) lines.push("- none");
  lines.push("", "## Evidence Trace Map");
  for (const key of Object.keys(report.evidenceTraceMap).sort()) {
    lines.push(`- ${key}: ${stableStringify(report.evidenceTraceMap[key])}`);
  }
  lines.push("");
  return lines.join("\n");
}

export function reportHash(report: JsonObject): string {
  const body: JsonObject = { ...report };
  delete body.canonicalJson;
  delete body.reportHash;
  return sha256Hex(stableStringify(body));
}

export function makeReviewReportOperations(pool: Pool, readIdentity: ReadIdentity, options: { now?: () => Date } = {}) {
  const now = options.now ?? (() => new Date());

  async function actor(): Promise<{ tenantId: string; userId: string } | { denied: Response }> {
    let identity;
    try { identity = await readIdentity(); } catch { return { denied: failure(503, "Review report service is temporarily unavailable.") }; }
    if (!identity) return { denied: failure(401, "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true || typeof identity.id !== "string" || !identity.id.trim()) {
      return { denied: failure(403, "Verify your email to continue.") };
    }
    try {
      const context = await provisionContext(pool, { ...identity, id: identity.id }, now());
      return { tenantId: context.tenantId, userId: identity.id };
    } catch {
      process.stderr.write("web.review_report_provision_failed\n");
      return { denied: failure(503, "Review report service is temporarily unavailable.") };
    }
  }

  return {
    async persist(matterId: string, input: unknown): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = isRecord(input) ? input : {};
      const reportInput = isRecord(body.report) ? body.report : body;
      const at = now();
      let report: ReviewReport;
      try {
        report = buildReviewReport({
          runId: String(reportInput.runId ?? body.runId ?? "run-local"),
          matterId,
          round: Number(reportInput.round ?? body.round ?? 1),
          stage: String(reportInput.stage ?? body.stage ?? "COMPLETE"),
          verdict: String(reportInput.verdict ?? body.verdict ?? "BLOCKED"),
          findings: Array.isArray(reportInput.findings) ? reportInput.findings as JsonObject[] : [],
          questions: Array.isArray(reportInput.questions) ? reportInput.questions as JsonObject[] : [],
          judges: Array.isArray(reportInput.judges) ? reportInput.judges as JsonObject[] : [],
          disagreements: Array.isArray(reportInput.disagreements) ? reportInput.disagreements as JsonObject[] : [],
          waivers: Array.isArray(reportInput.waivers) ? reportInput.waivers as JsonObject[] : [],
          evidenceTraceMap: isRecord(reportInput.evidenceTraceMap) ? reportInput.evidenceTraceMap : {},
          fixTasks: Array.isArray(reportInput.fixTasks) ? reportInput.fixTasks as JsonObject[] : [],
          escalations: Array.isArray(reportInput.escalations) ? reportInput.escalations as JsonObject[] : [],
          asFiledAudit: isRecord(reportInput.asFiledAudit) ? reportInput.asFiledAudit : null,
          roundHistory: Array.isArray(reportInput.roundHistory) ? reportInput.roundHistory as JsonObject[] : undefined,
        });
      } catch (error) {
        if (error instanceof Error) return failure(422, `Invalid review report: ${error.message}`);
        return failure(422, "Invalid review report.");
      }
      try {
        const result = await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const matter = await client.query("SELECT 1 FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          const inserted = await client.query<{ report_id: string }>(
            `INSERT INTO patent.review_reports
               (tenant_id, matter_id, run_id, report_version, stage, verdict, report,
                canonical_json, report_hash, blocked, created_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             RETURNING report_id`,
            [auth.tenantId, matterId, report.runId, REPORT_VERSION, report.stage,
             report.verdict, JSON.stringify(report), report.canonicalJson!, report.reportHash!,
             report.blocked, at.toISOString()],
          );
          const reportId = inserted.rows[0]!.report_id;
          for (const finding of report.findings) {
            await client.query(
              `INSERT INTO patent.review_finding_lifecycles
                 (tenant_id, matter_id, run_id, signature_key, rule_id, target_id, code,
                  status, first_seen_round, last_seen_round, resolved_round, waiver_id, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)
               ON CONFLICT (tenant_id, matter_id, run_id, signature_key) DO UPDATE
                 SET status = EXCLUDED.status, last_seen_round = EXCLUDED.last_seen_round,
                     resolved_round = EXCLUDED.resolved_round, waiver_id = EXCLUDED.waiver_id,
                     updated_at = EXCLUDED.updated_at`,
              [auth.tenantId, matterId, report.runId, finding.signatureKey, finding.ruleId,
               finding.targetId, finding.code, finding.status, finding.firstSeenRound,
               finding.lastSeenRound, finding.resolvedRound ?? null,
               typeof finding.waiverId === "string" && /^[0-9a-f-]{36}$/.test(finding.waiverId) ? finding.waiverId : null,
               at.toISOString()],
            );
          }
          return reply({
            reportId, reportHash: report.reportHash, canonicalJson: report.canonicalJson,
            verdict: report.verdict, stage: report.stage, blocked: report.blocked,
            rendered: renderReviewReport({ ...report, reportId }),
          }, 201);
        });
        return result;
      } catch {
        process.stderr.write("web.review_report_persist_failed\n");
        return failure(503, "Review report service is temporarily unavailable.");
      }
    },

    async latest(matterId: string): Promise<Response> {
      const auth = await actor();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const row = await client.query<{
            report_id: string; report: ReviewReport; report_hash: string; created_at: Date;
          }>(
            `SELECT report_id, report, report_hash, created_at FROM patent.review_reports
              WHERE tenant_id = $1 AND matter_id = $2 ORDER BY created_seq DESC LIMIT 1`,
            [auth.tenantId, matterId],
          );
          const found = row.rows[0];
          if (!found) return failure(404, "No review report exists for this matter.");
          return reply({
            reportId: found.report_id, report: found.report, reportHash: found.report_hash,
            rendered: renderReviewReport(found.report),
            createdAt: new Date(found.created_at).toISOString(),
          }, 200);
        });
      } catch {
        process.stderr.write("web.review_report_read_failed\n");
        return failure(503, "Review report service is temporarily unavailable.");
      }
    },
  };
}
