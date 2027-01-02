import { createHash, randomUUID } from "node:crypto";
import type { Pool, PoolClient } from "pg";
import type { ReadIdentity } from "./access";
import { isLocalDevAllowed, jsonError, jsonOk } from "./api-guard";
import { makeCryptoOperations } from "./crypto";
import { eligibleNodeIds, normalizeDisclosureKG } from "./disclosure-kg";
import {
  failure,
  isNonEmptyText,
  isUuid,
  provisionContext,
  recordAudit,
  reply,
  requireVerifiedIdentity,
  withTenantContext,
  type TenantContext,
} from "./tenancy";

export const ALLOWED_WORKFLOW_PHASES = [
  "disclosure_extract",
  "claim_generate",
  "draft_spec",
  "verify_spec",
  "render_package",
  "render_drawing",
  "profile_package",
  "word_addin_sync",
] as const;
export type WorkflowPhase = (typeof ALLOWED_WORKFLOW_PHASES)[number];

export type RuntimeStatus = {
  provider: "vercel_gateway" | "openrouter" | "synthetic";
  engineMode: "vercel_gateway_zdr" | "openrouter_zdr" | "synthetic_demo" | "unavailable";
  providerConfigured: boolean;
  syntheticDemo: boolean;
  localDev: boolean;
  workerRpcConfigured: boolean;
  applicationVersion: string;
};

export function getRuntimeStatus(): RuntimeStatus {
  const explicit = (process.env.PATENT_LLM_PROVIDER ?? "").trim().toLowerCase();
  const hasGateway = Boolean(process.env.VERCEL_AI_GATEWAY_API_KEY?.trim());
  const hasOpenRouter = Boolean(process.env.PATENT_OPENROUTER_API_KEY?.trim());
  const provider: RuntimeStatus["provider"] =
    explicit === "vercel_gateway" || explicit === "openrouter" ? explicit : "synthetic";
  const providerConfigured =
    explicit === "vercel_gateway" ? hasGateway :
    explicit === "openrouter" ? hasOpenRouter :
    explicit === "" || explicit === "synthetic";
  const engineMode: RuntimeStatus["engineMode"] = !providerConfigured
    ? "unavailable"
    : provider === "vercel_gateway"
      ? "vercel_gateway_zdr"
      : provider === "openrouter"
        ? "openrouter_zdr"
        : "synthetic_demo";

  return {
    provider,
    engineMode,
    syntheticDemo: providerConfigured && provider === "synthetic",
    providerConfigured,
    localDev: isLocalDevAllowed(),
    workerRpcConfigured: Boolean(process.env.PATENT_WORKER_RPC_URL?.trim()),
    applicationVersion: process.env.PATENT_APPLICATION_VERSION?.trim() || "patent-worker-v1",
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function iso(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return value.toISOString();
  const d = new Date(String(value));
  return Number.isNaN(d.getTime()) ? String(value) : d.toISOString();
}

function sha256Hex(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex");
}

function stableStringify(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  if (isRecord(value)) {
    const keys = Object.keys(value)
      .filter((k) => value[k] !== undefined)
      .sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

async function resolveActor(
  pool: Pool,
  readIdentity: ReadIdentity,
  now: Date,
): Promise<{ context: TenantContext } | { denied: Response }> {
  let identity;
  try {
    identity = await readIdentity();
  } catch {
    return { denied: jsonError(503, "AUTH_UNAVAILABLE", "Authentication is temporarily unavailable.") };
  }
  if (!identity) return { denied: jsonError(401, "UNAUTHENTICATED", "Sign in to continue.") };
  if (!requireVerifiedIdentity(identity)) {
    return { denied: jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to continue.") };
  }
  try {
    const context = await provisionContext(pool, identity, now);
    return { context };
  } catch (error) {
    const msg = error instanceof Error ? error.message : "";
    if (msg === "member_revoked") return { denied: jsonError(403, "MEMBER_REVOKED", "Your membership has been revoked.") };
    return { denied: jsonError(503, "TENANCY_UNAVAILABLE", "Workspace context is temporarily unavailable.") };
  }
}

async function assertMatterExists(client: PoolClient, matterId: string): Promise<boolean> {
  const res = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
  return Boolean(res.rows[0]);
}

async function enqueueCommandInTx(
  client: PoolClient,
  context: TenantContext,
  matterId: string,
  phase: WorkflowPhase,
  payload: Record<string, unknown>,
  now: Date,
): Promise<{ commandId: string; workflowId: string; status: string; deduplicated: boolean; phase: WorkflowPhase }> {
  const runtime = getRuntimeStatus();
  const gate = await client.query<{ status: string }>(
    "SELECT status FROM patent.compliance_gates WHERE matter_id = $1 AND tenant_id = $2",
    [matterId, context.tenantId],
  );
  if (gate.rows[0]?.status !== "cleared") throw new Error("compliance_gate_not_cleared");
  const safePayload = {
    ...payload,
    actorUserId: context.userId, // Always bound to verified identity, never client-spoofable.
  };
  const payloadJson = JSON.stringify(safePayload);
  const payloadBytes = Buffer.byteLength(payloadJson, "utf8");
  if (payloadBytes >= 2 * 1024 * 1024) {
    throw new Error("workflow_payload_too_large");
  }
  const revisionId = randomUUID();
  const verRes = await client.query<{ application_version: string }>(
    `SELECT application_version FROM patent.application_versions
      ORDER BY (application_version = $1) DESC, created_at DESC LIMIT 1`,
    [runtime.applicationVersion],
  );
  const appVersion = verRes.rows[0]?.application_version ?? runtime.applicationVersion;
  const res = await client.query<{
    command_id: string;
    workflow_id: string;
    status: string;
    deduplicated: boolean;
  }>(
    "SELECT * FROM patent.enqueue_workflow_command($1, $2, $3, $4, 1, $5, $6::jsonb, $7, $8)",
    [
      context.tenantId,
      matterId,
      revisionId,
      phase,
      appVersion,
      payloadJson,
      payloadBytes,
      now.toISOString(),
    ],
  );
  const row = res.rows[0];
  return {
    commandId: row.command_id,
    workflowId: row.workflow_id,
    status: row.status,
    deduplicated: row.deduplicated,
    phase,
  };
}

export function makeMatterWorkflowOperations(
  pool: Pool,
  readIdentity: ReadIdentity,
  options: { now?: () => Date } = {},
) {
  const now = options.now ?? (() => new Date());

  return {
    async listWorkflows(matterId: string): Promise<Response> {
      const auth = await resolveActor(pool, readIdentity, now());
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.context.tenantId, userId: auth.context.userId, now: at }, async (client) => {
          if (!(await assertMatterExists(client, matterId))) return failure(404, "Matter not found.");
          const res = await client.query<Record<string, unknown>>(
            `SELECT command_id, workflow_id, phase, turn_seq, status, application_version,
                    attempts, result, last_error, created_at, updated_at
               FROM patent.workflow_commands
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC
              LIMIT 40`,
            [auth.context.tenantId, matterId],
          );
          return jsonOk({
            matterId,
            runtime: getRuntimeStatus(),
            commands: res.rows.map((row) => ({
              commandId: row.command_id,
              workflowId: row.workflow_id,
              phase: row.phase,
              turnSeq: row.turn_seq,
              status: row.status,
              applicationVersion: row.application_version,
              attempts: row.attempts,
              result: row.result ?? null,
              lastError: row.last_error ?? null,
              createdAt: iso(row.created_at),
              updatedAt: iso(row.updated_at),
            })),
          });
        });
      } catch {
        return jsonError(503, "WORKFLOWS_UNAVAILABLE", "Workflows are temporarily unavailable.");
      }
    },

    async dispatchWorkflow(matterId: string, input: unknown): Promise<Response> {
      const auth = await resolveActor(pool, readIdentity, now());
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = isRecord(input) ? input : {};
      const at = now();

      try {
        return await withTenantContext(pool, { tenantId: auth.context.tenantId, userId: auth.context.userId, now: at }, async (client) => {
          if (!(await assertMatterExists(client, matterId))) return failure(404, "Matter not found.");

          if ((body.action === "cancel" || body.action === "requeue") && isUuid(body.commandId)) {
            const command = await client.query(
              "SELECT command_id FROM patent.workflow_commands WHERE command_id = $1 AND matter_id = $2",
              [body.commandId, matterId],
            );
            if (!command.rowCount) return failure(404, "Workflow not found.");
          }
          if (body.action === "cancel" && isUuid(body.commandId)) {
            const reason = isNonEmptyText(body.reason, 400) ? body.reason.trim() : "Cancelled by user";
            const res = await client.query<Record<string, unknown>>(
              "SELECT * FROM patent.cancel_workflow_command($1, $2, $3, $4)",
              [body.commandId, auth.context.userId, reason, at.toISOString()],
            );
            return jsonOk({ cancelled: res.rows[0] ?? null });
          }

          if (body.action === "requeue" && isUuid(body.commandId)) {
            const res = await client.query<Record<string, unknown>>(
              "SELECT * FROM patent.requeue_workflow_command($1, $2, $3, $4)",
              [body.commandId, auth.context.userId, getRuntimeStatus().applicationVersion, at.toISOString()],
            );
            return jsonOk({ requeued: res.rows[0] ?? null });
          }

          const phase = typeof body.phase === "string" ? body.phase : "";
          if (!(ALLOWED_WORKFLOW_PHASES as readonly string[]).includes(phase)) {
            return jsonError(422, "INVALID_WORKFLOW_PHASE", "Unsupported workflow phase.");
          }
          const input = isRecord(body.payload) ? body.payload : {};
          const payload: Record<string, unknown> = {};
          // Internal rendering and sync operations have dedicated, validated entry points.
          if (phase !== "disclosure_extract" && phase !== "claim_generate" &&
              phase !== "draft_spec" && phase !== "verify_spec") {
            return jsonError(422, "USE_STAGE_ENDPOINT", "Start this operation from its dedicated matter stage.");
          }
          if (input.tier === "lean" || input.tier === "heavy") payload.tier = input.tier;
          if (phase === "draft_spec" && isUuid(input.claimRevisionId)) payload.claimRevisionId = input.claimRevisionId;
          if (phase === "verify_spec" && isUuid(input.specRevisionId)) payload.specRevisionId = input.specRevisionId;
          const enqueued = await enqueueCommandInTx(
            client,
            auth.context,
            matterId,
            phase as WorkflowPhase,
            payload,
            at,
          );
          await recordAudit(client, {
            tenantId: auth.context.tenantId,
            matterId,
            actorUserId: auth.context.userId,
            eventType: "workflow_enqueued",
            subjectId: enqueued.commandId,
            details: { phase: enqueued.phase },
            createdAt: at,
          });
          return jsonOk({ ...enqueued, runtime: getRuntimeStatus() }, 201);
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : "";
        if (msg === "compliance_gate_not_cleared") {
          return jsonError(409, "COMPLIANCE_REQUIRED", "Complete the matter compliance declarations before continuing.");
        }
        if (msg.includes("active_turn_exists")) {
          return jsonError(409, "ACTIVE_WORKFLOW_EXISTS", "A workflow is already queued or running for this stage.");
        }
        if (msg.includes("forbidden") || msg.includes("42501")) {
          return jsonError(403, "FORBIDDEN", "You do not have permission to start workflows on this matter.");
        }
        return jsonError(503, "WORKFLOW_DISPATCH_FAILED", "Could not start workflow right now.");
      }
    },

    async getDraftDesk(matterId: string): Promise<Response> {
      const auth = await resolveActor(pool, readIdentity, now());
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.context.tenantId, userId: auth.context.userId, now: at }, async (client) => {
          if (!(await assertMatterExists(client, matterId))) return failure(404, "Matter not found.");
          const specRes = await client.query<Record<string, unknown>>(
            `SELECT spec_revision_id, claim_revision_id, parent_spec_revision_id, assembly, content_hash, status, created_by_user_id, created_at
               FROM patent.spec_revisions
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_seq DESC, created_at DESC
              LIMIT 10`,
            [auth.context.tenantId, matterId],
          );
          const slotsRes = await client.query<Record<string, unknown>>(
            `SELECT slot_id, kind, heading, status, content, content_hash, updated_at
               FROM patent.spec_slots
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY slot_id ASC`,
            [auth.context.tenantId, matterId],
          );
          const reportRes = await client.query<Record<string, unknown>>(
            `SELECT rr.report_id, rr.run_id, rr.stage, rr.verdict, rr.report, rr.blocked, rr.created_at
               FROM patent.review_reports rr
               JOIN patent.verification_runs vr ON vr.report_id = rr.report_id
              WHERE rr.tenant_id = $1 AND rr.matter_id = $2
                AND vr.spec_revision_id = $3
              ORDER BY rr.created_seq DESC, rr.created_at DESC
              LIMIT 5`,
            [auth.context.tenantId, matterId, specRes.rows[0]?.spec_revision_id ?? null],
          );
          const findingsRes = await client.query<Record<string, unknown>>(
            `SELECT run_id, signature_key, rule_id, target_id, code, status, first_seen_round, last_seen_round, resolved_round, waiver_id, updated_at
               FROM patent.review_finding_lifecycles
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY updated_at DESC
              LIMIT 100`,
            [auth.context.tenantId, matterId],
          );
          const runsRes = await client.query<Record<string, unknown>>(
            `SELECT run_id, claim_revision_id, spec_revision_id, status, current_round, escalation_code, cost_used, created_at, updated_at
               FROM patent.verification_runs
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC
              LIMIT 10`,
            [auth.context.tenantId, matterId],
          );
          const targetRunId = (reportRes.rows[0]?.run_id ?? runsRes.rows[0]?.run_id ?? null) as string | null;
          const latestRoundRes = targetRunId
            ? await client.query<Record<string, unknown>>(
                `SELECT round_no, l1_report, l2_report, judge_records, verdict, created_at
                   FROM patent.verification_rounds
                  WHERE tenant_id = $1 AND matter_id = $2 AND run_id = $3
                  ORDER BY round_no DESC
                  LIMIT 1`,
                [auth.context.tenantId, matterId, targetRunId],
              )
            : { rows: [] as Array<Record<string, unknown>> };
          const latestRound = latestRoundRes.rows[0] ?? null;
          const l2Report = isRecord(latestRound?.l2_report) ? latestRound.l2_report : null;
          const l2Axes = isRecord(l2Report?.axes) ? l2Report.axes : null;
          const waiversRes = await client.query<Record<string, unknown>>(
            `SELECT waiver_id, run_id, axis, tier, jurisdiction, mode, verified_practitioner, reason, actor_user_id, created_at
               FROM patent.verification_waivers
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC
              LIMIT 30`,
            [auth.context.tenantId, matterId],
          );
          const claimRes = await client.query<Record<string, unknown>>(
            `SELECT revision_id, revision_number, status, is_frozen, content_hash, claim_tree, frozen_at
               FROM patent.claim_revisions
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY is_frozen DESC, revision_number DESC
              LIMIT 1`,
            [auth.context.tenantId, matterId],
          );
          const kgRes = await client.query<Record<string, unknown>>(
            `SELECT revision_id, revision_hash, document, created_at
               FROM patent.kg_revisions
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_seq DESC
              LIMIT 1`,
            [auth.context.tenantId, matterId],
          );
          const cmdRes = await client.query<Record<string, unknown>>(
            `SELECT command_id, phase, status, result, last_error, created_at, updated_at
               FROM patent.workflow_commands
              WHERE tenant_id = $1 AND matter_id = $2 AND phase IN ('draft_spec', 'verify_spec')
              ORDER BY created_at DESC
              LIMIT 10`,
            [auth.context.tenantId, matterId],
          );

          const latestSpec = specRes.rows[0] ?? null;
          const latestReport = reportRes.rows[0] ?? null;
          const latestClaim = claimRes.rows[0] ?? null;
          const latestKg = kgRes.rows[0] ?? null;

          return jsonOk({
            matterId,
            runtime: getRuntimeStatus(),
            tenantKind: auth.context.tenantKind,
            latestClaimRevision: latestClaim
              ? {
                  revisionId: latestClaim.revision_id,
                  revisionNumber: latestClaim.revision_number,
                  status: latestClaim.status,
                  isFrozen: latestClaim.is_frozen,
                  contentHash: latestClaim.content_hash,
                  claimTree: latestClaim.claim_tree,
                  frozenAt: iso(latestClaim.frozen_at),
                }
              : null,
            latestKgRevision: latestKg
              ? {
                  revisionId: latestKg.revision_id,
                  revisionHash: latestKg.revision_hash,
                  document: latestKg.document,
                  createdAt: iso(latestKg.created_at),
                }
              : null,
            latestSpec: latestSpec
              ? {
                  specRevisionId: latestSpec.spec_revision_id,
                  claimRevisionId: latestSpec.claim_revision_id,
                  assembly: latestSpec.assembly,
                  contentHash: latestSpec.content_hash,
                  status: latestSpec.status,
                  createdByUserId: latestSpec.created_by_user_id,
                  createdAt: iso(latestSpec.created_at),
                }
              : null,
            specRevisions: specRes.rows.map((r) => ({
              specRevisionId: r.spec_revision_id,
              status: r.status,
              contentHash: r.content_hash,
              createdAt: iso(r.created_at),
            })),
            slots: slotsRes.rows.map((s) => ({
              slotId: s.slot_id,
              kind: s.kind,
              heading: s.heading,
              status: s.status,
              content: s.content,
              updatedAt: iso(s.updated_at),
            })),
            latestReport: latestReport
              ? (() => {
                  const baseReport = isRecord(latestReport.report) ? { ...latestReport.report } : {};
                  if (l2Axes) {
                    const rubrics: Record<string, unknown> = {};
                    for (const [axisKey, rawAxis] of Object.entries(l2Axes)) {
                      if (!isRecord(rawAxis)) continue;
                      const band = typeof rawAxis.band === "string" ? rawAxis.band : "evaluated";
                      const verdict =
                        band === "pass"
                          ? "pass"
                          : band === "hard"
                            ? "hard_block"
                            : band === "soft"
                              ? "soft_block"
                              : band;
                      rubrics[axisKey] = {
                        axis: axisKey,
                        score: typeof rawAxis.score === "number" ? rawAxis.score : null,
                        judgeScores: Array.isArray(rawAxis.judgeScores) ? rawAxis.judgeScores : [],
                        rationales: Array.isArray(rawAxis.rationales) ? rawAxis.rationales : [],
                        band,
                        verdict,
                        requiresWaiverTier: rawAxis.requiresWaiverTier ?? null,
                      };
                    }
                    baseReport.rubrics = rubrics;
                  }
                  if (l2Report && Array.isArray(l2Report.disagreements) && !Array.isArray(baseReport.disagreements)) {
                    baseReport.disagreements = l2Report.disagreements;
                  }
                  return {
                    reportId: latestReport.report_id,
                    runId: latestReport.run_id,
                    stage: latestReport.stage,
                    verdict: latestReport.verdict,
                    blocked: latestReport.blocked,
                    report: baseReport,
                    createdAt: iso(latestReport.created_at),
                  };
                })()
              : null,
            findings: findingsRes.rows.map((f) => ({
              runId: f.run_id,
              signatureKey: f.signature_key,
              ruleId: f.rule_id,
              targetId: f.target_id,
              code: f.code,
              status: f.status,
              firstSeenRound: f.first_seen_round,
              lastSeenRound: f.last_seen_round,
              resolvedRound: f.resolved_round,
              waiverId: f.waiver_id,
              updatedAt: iso(f.updated_at),
            })),
            runs: runsRes.rows.map((r) => ({
              runId: r.run_id,
              status: r.status,
              currentRound: r.current_round,
              escalationCode: r.escalation_code,
              costUsed: Number(r.cost_used ?? 0),
              createdAt: iso(r.created_at),
              updatedAt: iso(r.updated_at),
            })),
            waivers: waiversRes.rows.map((w) => ({
              waiverId: w.waiver_id,
              runId: w.run_id,
              axis: w.axis,
              tier: w.tier,
              jurisdiction: w.jurisdiction,
              mode: w.mode,
              verifiedPractitioner: w.verified_practitioner,
              reason: w.reason,
              actorUserId: w.actor_user_id,
              createdAt: iso(w.created_at),
            })),
            workflows: cmdRes.rows.map((c) => ({
              commandId: c.command_id,
              phase: c.phase,
              status: c.status,
              result: c.result ?? null,
              lastError: c.last_error ?? null,
              createdAt: iso(c.created_at),
              updatedAt: iso(c.updated_at),
            })),
          });
        });
      } catch {
        return jsonError(503, "DRAFT_DESK_UNAVAILABLE", "Draft review desk is temporarily unavailable.");
      }
    },

    async mutateDraftDesk(matterId: string, input: unknown): Promise<Response> {
      const auth = await resolveActor(pool, readIdentity, now());
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = isRecord(input) ? input : {};
      const action = typeof body.action === "string" ? body.action : "";
      const at = now();

      try {
        return await withTenantContext(pool, { tenantId: auth.context.tenantId, userId: auth.context.userId, now: at }, async (client) => {
          if (!(await assertMatterExists(client, matterId))) return failure(404, "Matter not found.");

          if (action === "start_draft") {
            const payload: Record<string, unknown> = {};
            if (isUuid(body.claimRevisionId)) payload.claimRevisionId = body.claimRevisionId;
            if (body.tier === "heavy" || body.tier === "lean") payload.tier = body.tier;
            const enqueued = await enqueueCommandInTx(client, auth.context, matterId, "draft_spec", payload, at);
            return jsonOk({ ...enqueued, runtime: getRuntimeStatus() }, 201);
          }

          if (action === "reverify") {
            const payload: Record<string, unknown> = {};
            if (isUuid(body.specRevisionId)) payload.specRevisionId = body.specRevisionId;
            const enqueued = await enqueueCommandInTx(client, auth.context, matterId, "verify_spec", payload, at);
            return jsonOk({ ...enqueued, runtime: getRuntimeStatus() }, 201);
          }

          if (action === "edit_slot") {
            if (!isNonEmptyText(body.slotId, 120)) return jsonError(422, "SLOT_ID_REQUIRED", "Provide a slotId.");
            const paragraphsInput = Array.isArray(body.paragraphs) ? body.paragraphs : null;
            if (!paragraphsInput || paragraphsInput.length === 0) {
              return jsonError(422, "PARAGRAPHS_REQUIRED", "Provide at least one grounded paragraph.");
            }
            const latestRes = await client.query<Record<string, unknown>>(
              `SELECT spec_revision_id, claim_revision_id, assembly, baseline_id
                 FROM patent.spec_revisions
                WHERE tenant_id = $1 AND matter_id = $2
                ORDER BY created_seq DESC, created_at DESC
                LIMIT 1`,
              [auth.context.tenantId, matterId],
            );
            const base = latestRes.rows[0];
            if (!base) return jsonError(404, "SPEC_REVISION_NOT_FOUND", "No specification draft exists yet.");
            const assembly = JSON.parse(JSON.stringify(base.assembly)) as Record<string, unknown>;
            const sections = Array.isArray(assembly.sections) ? (assembly.sections as Array<Record<string, unknown>>) : [];
            const target = sections.find((s) => s.slotId === body.slotId);
            if (!target) return jsonError(404, "SLOT_NOT_FOUND", "Target specification slot not found.");

            const kgResult = await client.query<{ document: unknown }>(
              `SELECT document FROM patent.kg_revisions
                WHERE tenant_id = $1 AND matter_id = $2 ORDER BY created_seq DESC LIMIT 1`,
              [auth.context.tenantId, matterId],
            );
            if (!kgResult.rows[0]) return jsonError(409, "KG_REQUIRED", "Create a disclosure graph before editing the draft.");
            const eligible = eligibleNodeIds(normalizeDisclosureKG(kgResult.rows[0].document));
            const normalizedParagraphs = paragraphsInput.map((raw, idx) => {
              const p = isRecord(raw) ? raw : {};
              const text = typeof p.text === "string" ? p.text.trim() : "";
              if (!text || text.length > 1600) throw new Error("invalid_paragraph_text");
              const evidenceRefs = Array.isArray(p.evidenceRefs)
                ? p.evidenceRefs.filter((r): r is string => typeof r === "string" && r.length > 0)
                : [];
              if (evidenceRefs.some((ref) => !eligible.has(ref)) ||
                  (target.kind !== "drawings" && evidenceRefs.length === 0)) {
                throw new Error("missing_grounding");
              }
              return {
                paragraphId: `${body.slotId}-p${String(idx + 1).padStart(2, "0")}`,
                text,
                evidenceRefs,
                figureRefs: Array.isArray(p.figureRefs) ? p.figureRefs.filter((r): r is string => typeof r === "string") : [],
                paragraphRefs: Array.isArray(p.paragraphRefs) ? p.paragraphRefs.filter((r): r is string => typeof r === "string") : [],
              };
            });

            target.paragraphs = normalizedParagraphs;
            let num = 0;
            for (const sec of sections) {
              const paras = Array.isArray(sec.paragraphs) ? (sec.paragraphs as Array<Record<string, unknown>>) : [];
              for (const para of paras) {
                if (sec.kind !== "abstract") {
                  num += 1;
                  para.number = `[${String(num).padStart(4, "0")}]`;
                }
              }
            }
            const withoutHash = { ...assembly };
            delete withoutHash.contentHash;
            const canonical = stableStringify(withoutHash);
            const contentHash = sha256Hex(canonical);
            assembly.contentHash = contentHash;

            const inserted = await client.query<{ spec_revision_id: string }>(
              `INSERT INTO patent.spec_revisions
                 (tenant_id, matter_id, claim_revision_id, parent_spec_revision_id, assembly, canonical_json,
                  content_hash, baseline_id, status, created_by_user_id, created_at)
               VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, 'draft', $9, $10)
               RETURNING spec_revision_id`,
              [
                auth.context.tenantId,
                matterId,
                base.claim_revision_id,
                base.spec_revision_id,
                JSON.stringify(assembly),
                canonical,
                contentHash,
                base.baseline_id ?? null,
                auth.context.userId,
                at.toISOString(),
              ],
            );
            await client.query(
              `UPDATE patent.spec_slots
                  SET status = 'needs_reverify', content = $1::jsonb, content_hash = $2, updated_at = $3
                WHERE tenant_id = $4 AND matter_id = $5 AND slot_id = $6`,
              [
                JSON.stringify({
                  paragraphs: normalizedParagraphs,
                  questions: target.questions ?? [],
                  claimElementIds: target.elementIds ?? [],
                  claimIds: target.claimIds ?? [],
                }),
                contentHash,
                at.toISOString(),
                auth.context.tenantId,
                matterId,
                body.slotId,
              ],
            );
            await recordAudit(client, {
              tenantId: auth.context.tenantId,
              matterId,
              actorUserId: auth.context.userId,
              eventType: "spec_slot_edited",
              subjectId: inserted.rows[0].spec_revision_id,
              details: { slotId: body.slotId },
              createdAt: at,
            });
            const verification = await enqueueCommandInTx(
              client, auth.context, matterId, "verify_spec",
              { specRevisionId: inserted.rows[0].spec_revision_id }, at,
            );
            return jsonOk({
              specRevisionId: inserted.rows[0].spec_revision_id,
              commandId: verification.commandId,
              contentHash,
              slotId: body.slotId,
              claimFreezePreserved: true,
              needsReverify: true,
            }, 201);
          }

          if (action === "record_waiver") {
            if (!isUuid(body.runId)) return jsonError(422, "RUN_ID_REQUIRED", "Provide a verification runId.");
            const axis = typeof body.axis === "string" ? body.axis : "";
            const tier = typeof body.tier === "string" ? body.tier : "";
            const jurisdiction = body.jurisdiction === "IN" ? "IN" : "US";
            const reason = isNonEmptyText(body.reason, 1000) ? body.reason.trim() : "";
            if (!reason) return jsonError(422, "REASON_REQUIRED", "Provide an explicit waiver rationale.");
            const res = await client.query<Record<string, unknown>>(
              "SELECT * FROM patent.record_soft_tier_waiver($1, $2, $3, $4, $5, $6, $7::jsonb, $8)",
              [
                body.runId,
                matterId,
                axis,
                tier,
                jurisdiction,
                reason,
                JSON.stringify(isRecord(body.details) ? body.details : {}),
                at.toISOString(),
              ],
            );
            return jsonOk({ waiver: res.rows[0] ?? null }, 201);
          }

          return jsonError(422, "UNKNOWN_ACTION", "Unsupported draft desk action.");
        });
      } catch (error) {
        const msg = error instanceof Error ? error.message : "";
        if (msg === "compliance_gate_not_cleared") {
          return jsonError(409, "COMPLIANCE_REQUIRED", "Complete the matter compliance declarations before continuing.");
        }
        if (msg === "missing_grounding") {
          return jsonError(422, "MISSING_GROUNDING", "Every edited paragraph must link to at least one eligible KG node.");
        }
        if (msg === "invalid_paragraph_text") {
          return jsonError(422, "INVALID_PARAGRAPH_TEXT", "Paragraph text must be between 1 and 1600 characters.");
        }
        if (msg.includes("verified_practitioner_required") || msg.includes("jurisdiction_mismatch") || msg.includes("forbidden")) {
          return jsonError(403, "WAIVER_AUTHORITY_DENIED", msg);
        }
        if (msg.includes("hard_block_cannot_be_waived")) {
          return jsonError(409, "HARD_BLOCK_CANNOT_BE_WAIVED", "Hard-block findings cannot be waived.");
        }
        return jsonError(503, "DRAFT_ACTION_FAILED", "Could not complete draft action.");
      }
    },

    async listPackages(matterId: string): Promise<Response> {
      const auth = await resolveActor(pool, readIdentity, now());
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.context.tenantId, userId: auth.context.userId, now: at }, async (client) => {
          if (!(await assertMatterExists(client, matterId))) return failure(404, "Matter not found.");
          const pkgRes = await client.query<Record<string, unknown>>(
            `SELECT package_id, jurisdiction, filing_kind, status, status_changed_at, created_at,
                    ir_revision_hash, adapter_version, rule_version, fee_schedule_version,
                    gate_snapshot, entity_snapshot, manifest, manifest_sha256, deadline_schedule,
                    superseded_by, invalidation_reason, human_attested_by, human_attested_at
               FROM patent.filing_packages
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC`,
            [auth.context.tenantId, matterId],
          );
          const artRes = await client.query<Record<string, unknown>>(
            `SELECT artifact_id, package_id, name, artifact_kind, mime_type, content_sha256, byte_size, created_at
               FROM patent.package_artifacts
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY name ASC`,
            [auth.context.tenantId, matterId],
          );
          const evtRes = await client.query<Record<string, unknown>>(
            `SELECT event_id, package_id, from_status, to_status, actor_user_id, reason, created_at
               FROM patent.package_lifecycle_events
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC
              LIMIT 50`,
            [auth.context.tenantId, matterId],
          );
          const gateRes = await client.query<Record<string, unknown>>(
            "SELECT status, ffl_sequence_pinned, last_evaluation FROM patent.compliance_gates WHERE tenant_id = $1 AND matter_id = $2",
            [auth.context.tenantId, matterId],
          );
          const artifactsByPkg = new Map<string, Array<Record<string, unknown>>>();
          for (const a of artRes.rows) {
            const key = String(a.package_id);
            const list = artifactsByPkg.get(key) ?? [];
            list.push({
              artifactId: a.artifact_id,
              name: a.name,
              artifactKind: a.artifact_kind,
              mimeType: a.mime_type,
              contentSha256: a.content_sha256,
              byteSize: a.byte_size,
              downloadUrl: `/api/filing-packages/${key}/download?name=${encodeURIComponent(String(a.name))}`,
              createdAt: iso(a.created_at),
            });
            artifactsByPkg.set(key, list);
          }
          return jsonOk({
            matterId,
            complianceGate: gateRes.rows[0] ?? null,
            packages: pkgRes.rows.map((p) => ({
              packageId: p.package_id,
              jurisdiction: p.jurisdiction,
              filingKind: p.filing_kind,
              status: p.status,
              statusChangedAt: iso(p.status_changed_at),
              createdAt: iso(p.created_at),
              irRevisionHash: p.ir_revision_hash,
              adapterVersion: p.adapter_version,
              ruleVersion: p.rule_version,
              feeScheduleVersion: p.fee_schedule_version,
              gateSnapshot: p.gate_snapshot,
              entitySnapshot: p.entity_snapshot,
              manifest: p.manifest,
              manifestSha256: p.manifest_sha256,
              deadlineSchedule: p.deadline_schedule,
              supersededBy: p.superseded_by,
              invalidationReason: p.invalidation_reason,
              humanAttestedBy: p.human_attested_by,
              humanAttestedAt: iso(p.human_attested_at),
              artifacts: artifactsByPkg.get(String(p.package_id)) ?? [],
            })),
            events: evtRes.rows.map((e) => ({
              eventId: e.event_id,
              packageId: e.package_id,
              fromStatus: e.from_status,
              toStatus: e.to_status,
              actorUserId: e.actor_user_id,
              reason: e.reason,
              createdAt: iso(e.created_at),
            })),
          });
        });
      } catch {
        return jsonError(503, "PACKAGES_UNAVAILABLE", "Filing packages are temporarily unavailable.");
      }
    },

    async createPackage(matterId: string, input: unknown): Promise<Response> {
      const auth = await resolveActor(pool, readIdentity, now());
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = isRecord(input) ? input : {};
      const filingKind = typeof body.filingKind === "string" ? body.filingKind : "US_UTILITY";
      if (!["IN_PROVISIONAL", "IN_COMPLETE", "US_PROVISIONAL", "US_UTILITY"].includes(filingKind)) {
        return jsonError(422, "INVALID_FILING_KIND", "Filing kind must be IN_PROVISIONAL, IN_COMPLETE, US_PROVISIONAL, or US_UTILITY.");
      }
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.context.tenantId, userId: auth.context.userId, now: at }, async (client) => {
          if (!(await assertMatterExists(client, matterId))) return failure(404, "Matter not found.");
          const enqueued = await enqueueCommandInTx(
            client,
            auth.context,
            matterId,
            "render_package",
            {
              filingKind,
              ...(isUuid(body.specRevisionId) ? { specRevisionId: body.specRevisionId } : {}),
            },
            at,
          );
          return jsonOk({ ...enqueued, filingKind }, 201);
        });
      } catch (error) {
        if (error instanceof Error && error.message === "compliance_gate_not_cleared") {
          return jsonError(409, "COMPLIANCE_REQUIRED", "Complete the matter compliance declarations before continuing.");
        }
        return jsonError(503, "PACKAGE_ENQUEUE_FAILED", "Could not queue filing package generation.");
      }
    },

    async getMatterGovernance(matterId: string): Promise<Response> {
      const auth = await resolveActor(pool, readIdentity, now());
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.context.tenantId, userId: auth.context.userId, now: at }, async (client) => {
          if (!(await assertMatterExists(client, matterId))) return failure(404, "Matter not found.");
          const wallsRes = await client.query<Record<string, unknown>>(
            `SELECT block_id, blocked_user_id, reason, created_by_user_id, created_at
               FROM patent.ethical_wall_blocks
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC`,
            [auth.context.tenantId, matterId],
          );
          const bgRes = await client.query<Record<string, unknown>>(
            `SELECT session_id, subject_user_id, requested_by_user_id, reason, expires_at, created_at
               FROM patent.break_glass_sessions
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC
              LIMIT 20`,
            [auth.context.tenantId, matterId],
          );
          const holdsRes = await client.query<Record<string, unknown>>(
            `SELECT hold_id, status, reason, activated_by_user_id, activated_at, released_at
               FROM patent.litigation_holds
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY activated_at DESC`,
            [auth.context.tenantId, matterId],
          );
          const keysRes = await client.query<Record<string, unknown>>(
            `SELECT key_version, status, created_at, rotated_at, erased_at
               FROM patent.matter_dek_shares
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY key_version DESC`,
            [auth.context.tenantId, matterId],
          );
          const lifeRes = await client.query<Record<string, unknown>>(
            `SELECT status, deletion_requested_at, deletion_grace_until, crypto_erased_at, updated_at
               FROM patent.matter_lifecycle
              WHERE tenant_id = $1 AND matter_id = $2`,
            [auth.context.tenantId, matterId],
          );
          const auditRes = await client.query<Record<string, unknown>>(
            `SELECT event_id, event_type, actor_user_id, subject_id, reason, created_at
               FROM patent.audit_events
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC
              LIMIT 40`,
            [auth.context.tenantId, matterId],
          );
          const membersRes = await client.query<Record<string, unknown>>(
            `SELECT member_id, user_id, role, is_external_guest, created_at, revoked_at
               FROM patent.list_matter_members($1)
              WHERE revoked_at IS NULL
              ORDER BY created_at ASC`,
            [matterId],
          );
          return jsonOk({
            matterId,
            tenantKind: auth.context.tenantKind,
            members: membersRes.rows,
            ethicalWalls: wallsRes.rows,
            breakGlassSessions: bgRes.rows,
            litigationHolds: holdsRes.rows,
            dekKeys: keysRes.rows,
            lifecycle: lifeRes.rows[0] ?? { status: "active" },
            auditEvents: auditRes.rows,
          });
        });
      } catch {
        return jsonError(503, "GOVERNANCE_UNAVAILABLE", "Matter governance state is temporarily unavailable.");
      }
    },

    async mutateMatterGovernance(matterId: string, input: unknown): Promise<Response> {
      const auth = await resolveActor(pool, readIdentity, now());
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = isRecord(input) ? input : {};
      const action = typeof body.action === "string" ? body.action : "";
      const cryptoOps = makeCryptoOperations(pool, readIdentity, { now });

      try {
        if (action === "activate_hold") {
          const reason = isNonEmptyText(body.reason, 500) ? body.reason.trim() : "";
          if (!reason) return jsonError(422, "REASON_REQUIRED", "Provide a litigation hold reason.");
          const res = await cryptoOps.activateLitigationHold(matterId, { reason });
          return jsonOk(res, 201);
        }
        if (action === "release_hold") {
          const reason = isNonEmptyText(body.reason, 500) ? body.reason.trim() : "";
          if (!reason) return jsonError(422, "REASON_REQUIRED", "Provide a hold release reason.");
          const res = await cryptoOps.releaseLitigationHold(matterId, { reason });
          return jsonOk(res);
        }
        if (action === "request_deletion") {
          const reason = isNonEmptyText(body.reason, 500) ? body.reason.trim() : "User requested matter deletion";
          const res = await cryptoOps.requestDeletion(matterId, { reason });
          return jsonOk(res, 201);
        }
        if (action === "cancel_deletion") {
          const res = await cryptoOps.cancelDeletion(matterId);
          return jsonOk(res);
        }
        if (action === "rotate_dek") {
          const reason = isNonEmptyText(body.reason, 500) ? body.reason.trim() : "";
          if (!reason) return jsonError(422, "REASON_REQUIRED", "Manual DEK rotation requires an explicit reason.");
          const res = await cryptoOps.rotateMatterKey(matterId, { reason });
          return jsonOk(res);
        }
        return jsonError(422, "UNKNOWN_ACTION", "Unsupported governance action.");
      } catch (error) {
        const msg = error instanceof Error ? error.message : "governance_error";
        const code = isRecord(error) && typeof error.code === "string" ? error.code : msg;
        if (code === "litigation_hold_active") return jsonError(409, "LITIGATION_HOLD_ACTIVE", "Active Litigation Hold blocks deletion or erasure.");
        if (code === "second_approver_required") return jsonError(409, "SECOND_APPROVER_REQUIRED", "Mode B Litigation Hold release requires a second approver.");
        if (code === "forbidden" || code === "not_authorized_for_hold") return jsonError(403, "FORBIDDEN", "Not authorized for this governance action.");
        return jsonError(422, "GOVERNANCE_ACTION_FAILED", msg);
      }
    },

    async getWordAddinOverview(matterId: string): Promise<Response> {
      const auth = await resolveActor(pool, readIdentity, now());
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.context.tenantId, userId: auth.context.userId, now: at }, async (client) => {
          if (!(await assertMatterExists(client, matterId))) return failure(404, "Matter not found.");
          const wcRes = await client.query<Record<string, unknown>>(
            `SELECT working_copy_id, base_revision_id, base_ir_hash, edit_mode, document_sha256, created_at
               FROM patent.word_addin_working_copies
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC LIMIT 20`,
            [auth.context.tenantId, matterId],
          );
          const sessRes = await client.query<Record<string, unknown>>(
            `SELECT session_id, working_copy_id, user_id, edit_mode, expires_at, revoked_at, created_at
               FROM patent.word_addin_sessions
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC LIMIT 20`,
            [auth.context.tenantId, matterId],
          );
          const findRes = await client.query<Record<string, unknown>>(
            `SELECT finding_id, anchor_tag, rule_id, severity, message, status, created_at
               FROM patent.word_addin_findings
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC LIMIT 50`,
            [auth.context.tenantId, matterId],
          );
          const annRes = await client.query<Record<string, unknown>>(
            `SELECT annotation_id, anchor_tag, body, status, source, created_by_user_id, created_at
               FROM patent.word_addin_annotations
              WHERE tenant_id = $1 AND matter_id = $2
              ORDER BY created_at DESC LIMIT 50`,
            [auth.context.tenantId, matterId],
          );
          const lockRes = await client.query<Record<string, unknown>>(
            `SELECT lock_id, anchor_tag, holder_user_id, expires_at
               FROM patent.word_addin_block_locks
              WHERE tenant_id = $1 AND matter_id = $2 AND released_at IS NULL AND expires_at > $3`,
            [auth.context.tenantId, matterId, at.toISOString()],
          );
          const presRes = await client.query<Record<string, unknown>>(
            `SELECT presence_id, user_id, anchor_tag, status, expires_at
               FROM patent.word_addin_presence
              WHERE tenant_id = $1 AND matter_id = $2 AND expires_at > $3`,
            [auth.context.tenantId, matterId, at.toISOString()],
          );
          return jsonOk({
            matterId,
            workingCopies: wcRes.rows,
            sessions: sessRes.rows,
            findings: findRes.rows,
            annotations: annRes.rows,
            locks: lockRes.rows,
            presence: presRes.rows,
            taskpaneUrl: "/word-addin/taskpane.html",
            manifestUrl: "/word-addin/manifest.xml",
          });
        });
      } catch {
        return jsonError(503, "WORD_ADDIN_UNAVAILABLE", "Word Add-in status is temporarily unavailable.");
      }
    },
  };
}
