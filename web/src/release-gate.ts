import type { Pool, PoolClient } from "pg";
import type { ReadIdentity } from "./access";
import { isPlatformOperatorEmail } from "./api-guard";
import {
  complianceDocumentKeys,
  evaluateComplianceBootstrap,
  type ComplianceRecordView,
} from "./compliance-bootstrap";
import {
  failure,
  isNonEmptyText,
  isUuid,
  provisionContext,
  reply,
  withTenantContext,
} from "./tenancy";

export const releaseGateVersion = "phase1-release-gate-v1";
export const requiredEvalTiers = ["T0", "T1", "T2"] as const;
export type EvalTier = (typeof requiredEvalTiers)[number];

export const zdrCatalogVersion = "us-audited-zdr-2026-01";
export const zdrGatewayBaseUrlDefault = "https://gateway.patent-studio.example/v1";
export const blockedZdrModels = ["claude-opus-5.6", "claude-fable-5.2"] as const;
export const forbiddenZdrProviders = ["azure", "claudeaws", "baseten", "modal"] as const;

export type FetchLike = (input: string, init?: RequestInit) => Promise<Response>;

export type ZdrCatalogModel = {
  id: string;
  has_zdr?: boolean;
  hasZdr?: boolean;
  provider?: string;
  inference_region?: string;
  inferenceRegion?: string;
  region?: string;
};

export type ZdrProbeResult = {
  catalogVersion: string;
  endpoint: string;
  checkedAt: string;
  expiresAt: string;
  headers: { zdr: string; region: string };
  modelsChecked: number;
  allowedModelId: string;
  rejectedModelId: string;
  evidence: {
    hasZdr: true;
    rejectedHasZdrFalse: true;
    usOnly: true;
    catalogVersion: string;
    endpoint: string;
    headers: { zdr: string; region: string };
    modelsChecked: number;
    allowedModelId: string;
    rejectedModelId: string;
    localGuardRejectedBeforeSend: true;
  };
};

export class ZdrVerificationError extends Error {
  code: string;
  constructor(code: string, message?: string) {
    super(message ?? code);
    this.code = code;
  }
}

function normalizedHasZdr(model: ZdrCatalogModel): boolean {
  return model.has_zdr === true || model.hasZdr === true;
}

function normalizedRegion(model: ZdrCatalogModel): string {
  return String(model.inference_region ?? model.inferenceRegion ?? model.region ?? "").toLowerCase();
}

function normalizedProvider(model: ZdrCatalogModel): string {
  return String(model.provider ?? "").toLowerCase();
}

export function zdrGuard(model: ZdrCatalogModel): { allowed: boolean; reason: string | null } {
  if (!normalizedHasZdr(model)) return { allowed: false, reason: "has_zdr_false" };
  if ((blockedZdrModels as readonly string[]).includes(model.id)) return { allowed: false, reason: "blocked_model" };
  const provider = normalizedProvider(model);
  if ((forbiddenZdrProviders as readonly string[]).includes(provider)) {
    return { allowed: false, reason: "non_us_metadata_provider" };
  }
  if (provider.includes("cn") || provider.includes("china")) return { allowed: false, reason: "cn_endpoint_forbidden" };
  if (normalizedRegion(model) !== "us") return { allowed: false, reason: "non_us_region" };
  return { allowed: true, reason: null };
}

export async function verifyUsAuditedZdrCatalog(options: {
  fetchFn: FetchLike;
  baseUrl?: string;
  catalogVersion?: string;
  now?: Date;
  requestHeaders?: Record<string, string>;
}): Promise<ZdrProbeResult> {
  const baseUrl = (options.baseUrl ?? zdrGatewayBaseUrlDefault).replace(/\/+$/, "");
  const catalogVersion = options.catalogVersion ?? zdrCatalogVersion;
  const at = options.now ?? new Date();
  const headers: Record<string, string> = {
    accept: "application/json",
    "x-vercel-ai-gateway-zdr": "standard-audited",
    "x-vercel-ai-gateway-region": "us",
    ...(options.requestHeaders ?? {}),
  };
  let response: Response;
  try {
    response = await options.fetchFn(`${baseUrl}/models`, {
      method: "GET",
      headers,
      redirect: "error",
      signal: AbortSignal.timeout(8_000),
    });
  } catch {
    throw new ZdrVerificationError("zdr_catalog_fetch_failed");
  }
  if (!response.ok) throw new ZdrVerificationError("zdr_catalog_status");
  const responseZdr = response.headers.get("x-vercel-ai-gateway-zdr") ?? "";
  const responseRegion = (response.headers.get("x-vercel-ai-gateway-region") ?? "").toLowerCase();
  if (responseZdr !== "standard-audited") throw new ZdrVerificationError("zdr_headers_invalid");
  if (responseRegion !== "us") throw new ZdrVerificationError("zdr_region_not_us");
  let payload: unknown;
  try {
    payload = await response.json();
  } catch {
    throw new ZdrVerificationError("zdr_catalog_invalid_json");
  }
  const list = Array.isArray(payload)
    ? payload
    : payload && typeof payload === "object" && Array.isArray((payload as { data?: unknown }).data)
      ? ((payload as { data: unknown[] }).data)
      : payload && typeof payload === "object" && Array.isArray((payload as { models?: unknown }).models)
        ? ((payload as { models: unknown[] }).models)
        : null;
  if (!list) throw new ZdrVerificationError("zdr_catalog_invalid_shape");
  const models = list.filter(
    (item): item is ZdrCatalogModel => Boolean(item && typeof item === "object" && typeof (item as { id?: unknown }).id === "string"),
  );
  if (models.length === 0) throw new ZdrVerificationError("zdr_catalog_empty");
  const allowed = models.filter((model) => zdrGuard(model).allowed);
  const rejected = models.filter((model) => !zdrGuard(model).allowed && zdrGuard(model).reason === "has_zdr_false");
  const blockedKnown = models.filter(
    (model) => !normalizedHasZdr(model) || (blockedZdrModels as readonly string[]).includes(model.id),
  );
  if (allowed.length === 0) throw new ZdrVerificationError("zdr_no_us_allowed_model");
  if (rejected.length === 0 || blockedKnown.length === 0) {
    throw new ZdrVerificationError("zdr_blocked_model_probe_missing");
  }
  // local guard must reject before any request is sent
  for (const model of blockedKnown) {
    if (zdrGuard(model).allowed) throw new ZdrVerificationError("zdr_blocked_model_not_rejected");
  }
  const rejectedModel = rejected[0] ?? blockedKnown[0];
  const allowedModel = allowed[0];
  const expiresAt = new Date(at.getTime() + 7 * 24 * 60 * 60 * 1000);
  const evidence = {
    hasZdr: true as const,
    rejectedHasZdrFalse: true as const,
    usOnly: true as const,
    catalogVersion,
    endpoint: `${baseUrl}/models`,
    headers: { zdr: responseZdr, region: responseRegion },
    modelsChecked: models.length,
    allowedModelId: allowedModel!.id,
    rejectedModelId: rejectedModel!.id,
    localGuardRejectedBeforeSend: true as const,
  };
  return {
    catalogVersion,
    endpoint: `${baseUrl}/models`,
    checkedAt: at.toISOString(),
    expiresAt: expiresAt.toISOString(),
    headers: { zdr: responseZdr, region: responseRegion },
    modelsChecked: models.length,
    allowedModelId: allowedModel!.id,
    rejectedModelId: rejectedModel!.id,
    evidence,
  };
}

type ComplianceRow = {
  record_key: string;
  version: string;
  title: string;
  summary: string;
  path: string;
  effective_at: string | Date;
  expires_at: string | Date | null;
  active: boolean;
};

type ZdrRow = {
  verification_id: string;
  catalog_version: string;
  endpoint: string;
  status: "passed" | "failed";
  checked_at: string | Date;
  expires_at: string | Date;
  evidence: Record<string, unknown>;
};

type EvalRow = {
  result_id: string;
  suite_version: string;
  tier: EvalTier;
  runner_version: string;
  status: "passed" | "failed";
  repeats: number;
  summary: Record<string, unknown>;
  spend_cents: number;
  finished_at: string | Date;
  expires_at: string | Date;
};

type SignOffRow = {
  signoff_id: string;
  fixture_id: string;
  status: "active" | "revoked";
  rule_version: string;
  signed_at: string | Date;
  expires_at: string | Date;
};

type FixtureRow = {
  fixture_id: string;
  fixture_type: string;
  tier: EvalTier;
  lifecycle: "draft" | "calibrated" | "active" | "retired";
  metadata: Record<string, unknown>;
};

type DefectRow = {
  defect_id: string;
  description_code: string;
  regression_fixture_id: string | null;
};

function iso(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asBody(input: unknown): Record<string, unknown> {
  return isRecord(input) ? input : {};
}

export function validateStructuredEvalSummary(
  tier: EvalTier,
  status: "passed" | "failed",
  repeats: number,
  spendCents: number,
  summary: Record<string, unknown>,
): string[] {
  const reasons: string[] = [];
  if (summary.structuredOnly !== true) reasons.push("eval_summary_not_structured_only");
  if (spendCents < 0) reasons.push("eval_spend_invalid");
  if (tier === "T0" && spendCents !== 0) reasons.push("t0_spend_must_be_zero");
  if (tier === "T1" && spendCents > 2500) reasons.push("t1_spend_cap_exceeded");
  if (tier === "T2" && spendCents > 7500) reasons.push("t2_spend_cap_exceeded");
  if (status === "passed") {
    if (tier === "T0") {
      if (summary.deterministic !== true) reasons.push("t0_deterministic_pass_required");
    } else {
      if (repeats < 3) reasons.push("stability_requires_three_repeats");
      if (summary.bandAgreement !== 100) reasons.push("band_agreement_not_100");
      if (summary.falsePasses !== 0) reasons.push("false_pass_detected");
      if (summary.falseBlocks !== 0) reasons.push("false_block_detected");
      if (summary.awaitingHumanExpected !== summary.awaitingHumanObserved) {
        reasons.push("awaiting_human_escalation_mismatch");
      }
      if (typeof summary.ruleVersion !== "string" || summary.ruleVersion.trim().length === 0) {
        reasons.push("rule_version_required");
      }
    }
  }
  return reasons;
}

export async function evaluateGateData(pool: Pool | PoolClient, now: Date): Promise<Record<string, unknown>> {
  const reasons: string[] = [];

  const complianceRows = (await pool.query<ComplianceRow>(
    `SELECT record_key, version, title, summary, path, effective_at, expires_at, active
       FROM patent.compliance_bootstrap_records WHERE active`,
  )).rows;
  const recordViews: ComplianceRecordView[] = complianceRows.map((row) => ({
    recordKey: row.record_key as ComplianceRecordView["recordKey"],
    version: row.version,
    docType: row.record_key as ComplianceRecordView["docType"],
    title: row.title,
    summary: row.summary,
    path: row.path,
    effectiveAt: iso(row.effective_at) as string,
    expiresAt: iso(row.expires_at),
    active: row.active,
    expired: row.expires_at !== null && new Date(row.expires_at) <= now,
  }));
  const complianceEvaluation = evaluateComplianceBootstrap(recordViews, now);
  const complianceReasons = [...complianceEvaluation.reasons];
  if (complianceReasons.length === 0) {
    for (const key of complianceDocumentKeys) {
      if (!complianceEvaluation.current[key]) complianceReasons.push(`compliance_record_missing:${key}`);
    }
  }
  reasons.push(...complianceReasons);

  const zdrRows = (await pool.query<ZdrRow>(
    `SELECT verification_id, catalog_version, endpoint, status, checked_at, expires_at, evidence
       FROM patent.zdr_catalog_verifications
      WHERE checked_at <= $1
      ORDER BY checked_at DESC, created_at DESC, verification_id DESC LIMIT 1`,
    [now.toISOString()],
  )).rows;
  const zdr = zdrRows[0] ?? null;
  const zdrReasons: string[] = [];
  if (!zdr) {
    zdrReasons.push("zdr_verification_missing");
  } else {
    if (zdr.status !== "passed") zdrReasons.push("zdr_verification_failed");
    if (new Date(zdr.expires_at) <= now) zdrReasons.push("zdr_verification_expired");
    if (zdr.evidence.hasZdr !== true) zdrReasons.push("zdr_has_zdr_missing");
    if (zdr.evidence.rejectedHasZdrFalse !== true) zdrReasons.push("zdr_blocked_model_not_verified");
    if (zdr.evidence.usOnly !== true) zdrReasons.push("zdr_us_only_missing");
  }
  reasons.push(...zdrReasons);

  const evalRows = (await pool.query<EvalRow>(
    `SELECT result_id, suite_version, tier, runner_version, status, repeats, summary, spend_cents,
            finished_at, expires_at
       FROM patent.eval_tier_results
      WHERE finished_at <= $1
      ORDER BY finished_at DESC, created_at DESC, result_id DESC`,
    [now.toISOString()],
  )).rows;
  const latestByTier: Partial<Record<EvalTier, EvalRow>> = {};
  for (const row of evalRows) {
    if (!latestByTier[row.tier]) latestByTier[row.tier] = row;
  }
  const evalReasons: string[] = [];
  const tierViews: Record<string, unknown> = {};
  for (const tier of requiredEvalTiers) {
    const row = latestByTier[tier];
    if (!row) {
      evalReasons.push(`eval_tier_missing:${tier}`);
      tierViews[tier] = { passed: false, reasons: ["missing"] };
      continue;
    }
    const tierReasons: string[] = [];
    if (row.status !== "passed") tierReasons.push("status_failed");
    if (new Date(row.expires_at) <= now) tierReasons.push("expired");
    tierReasons.push(...validateStructuredEvalSummary(tier, row.status, row.repeats, row.spend_cents, row.summary));
    evalReasons.push(...tierReasons.map((reason) => `eval_${tier}_${reason}`));
    tierViews[tier] = {
      passed: tierReasons.length === 0,
      status: row.status,
      repeats: row.repeats,
      spendCents: row.spend_cents,
      finishedAt: iso(row.finished_at),
      expiresAt: iso(row.expires_at),
      reasons: tierReasons,
    };
  }
  const latestT2 = latestByTier.T2;
  const requiredRuleVersion = typeof latestT2?.summary.ruleVersion === "string"
    ? latestT2.summary.ruleVersion
    : null;

  const fixtureRows = (await pool.query<FixtureRow>(
    "SELECT fixture_id, fixture_type, tier, lifecycle, metadata FROM patent.eval_fixture_registry ORDER BY fixture_id",
  )).rows;
  const signoffRows = (await pool.query<SignOffRow>(
    `SELECT signoff_id, fixture_id, status, rule_version, signed_at, expires_at
       FROM patent.eval_calibration_signoffs ORDER BY signed_at DESC, created_at DESC`,
  )).rows;
  const defectRows = (await pool.query<DefectRow>(
    "SELECT defect_id, description_code, regression_fixture_id FROM patent.eval_escaped_defects ORDER BY recorded_at",
  )).rows;
  const governanceReasons: string[] = [];
  const provisionalFixtures: string[] = [];
  const t2Fixtures = fixtureRows.filter((fixture) => fixture.tier === "T2" && fixture.lifecycle !== "retired");
  if (t2Fixtures.length === 0) governanceReasons.push("t2_fixtures_missing");
  for (const fixture of fixtureRows) {
    if (fixture.metadata && fixture.metadata.quarantined === true) {
      governanceReasons.push(`quarantined_fixture:${fixture.fixture_id}`);
    }
  }
  for (const fixture of t2Fixtures) {
    if (fixture.lifecycle !== "active") {
      governanceReasons.push(`t2_fixture_inactive:${fixture.fixture_id}:${fixture.lifecycle}`);
      provisionalFixtures.push(fixture.fixture_id);
      continue;
    }
    const signoffs = signoffRows.filter((signoff) => signoff.fixture_id === fixture.fixture_id);
    let valid = false;
    let status = "unsigned";
    for (const signoff of signoffs) {
      if (signoff.status !== "active") {
        status = "revoked";
        continue;
      }
      if (requiredRuleVersion && signoff.rule_version !== requiredRuleVersion) {
        status = "rule_changed";
        continue;
      }
      if (new Date(signoff.signed_at) > now) {
        status = "not_yet_signed";
        continue;
      }
      if (new Date(signoff.expires_at) <= now) {
        status = "expired";
        continue;
      }
      valid = true;
      status = "valid";
      break;
    }
    if (!valid) {
      if (status !== "revoked") provisionalFixtures.push(fixture.fixture_id);
      governanceReasons.push(`t2_signoff_${status}:${fixture.fixture_id}`);
    }
  }
  const fixtureById = new Map(fixtureRows.map((fixture) => [fixture.fixture_id, fixture]));
  for (const defect of defectRows) {
    if (!defect.regression_fixture_id) {
      governanceReasons.push(`escaped_defect_missing_regression_fixture:${defect.description_code}`);
      continue;
    }
    const fixture = fixtureById.get(defect.regression_fixture_id);
    if (!fixture) {
      governanceReasons.push(`escaped_defect_regression_fixture_missing:${defect.regression_fixture_id}`);
      continue;
    }
    if (fixture.lifecycle !== "active") {
      governanceReasons.push(`escaped_defect_regression_fixture_not_active:${defect.regression_fixture_id}`);
    }
  }
  reasons.push(...evalReasons, ...governanceReasons);

  const controlRows = (await pool.query<{
    real_data_unlock_enabled: boolean;
    reason: string | null;
    updated_by_user_id: string | null;
    updated_at: string | Date;
  }>("SELECT real_data_unlock_enabled, reason, updated_by_user_id, updated_at FROM patent.release_gate_controls WHERE control_id = 1")).rows;
  const control = controlRows[0];
  const controlEnabled = control?.real_data_unlock_enabled === true;
  if (!controlEnabled) reasons.push("real_data_unlock_disabled");

  const components = {
    compliance: { passed: complianceReasons.length === 0, reasons: complianceReasons },
    zdr: {
      passed: zdrReasons.length === 0,
      reasons: zdrReasons,
      verificationId: zdr?.verification_id ?? null,
      catalogVersion: zdr?.catalog_version ?? null,
      checkedAt: zdr ? iso(zdr.checked_at) : null,
      expiresAt: zdr ? iso(zdr.expires_at) : null,
    },
    evals: { passed: evalReasons.length === 0, reasons: evalReasons, tiers: tierViews, ruleVersion: requiredRuleVersion },
    governance: {
      passed: governanceReasons.length === 0,
      reasons: governanceReasons,
      t2FixtureCount: t2Fixtures.length,
      provisionalFixtures: [...new Set(provisionalFixtures)].sort(),
      escapedDefectCount: defectRows.length,
    },
  };
  const uniqueReasons = [...new Set(reasons)].sort();
  const unlocked = controlEnabled && components.compliance.passed && components.zdr.passed && components.evals.passed && components.governance.passed;
  return {
    gateVersion: releaseGateVersion,
    checkedAt: now.toISOString(),
    unlocked,
    controlEnabled,
    disabledByDefault: !controlEnabled,
    components,
    reasons: uniqueReasons,
  };
}

export type ReleaseGateOptions = {
  now?: () => Date;
  operatorPool?: Pool;
  isOperatorEmail?: (email: string) => boolean;
  fetchFn?: FetchLike;
  zdrBaseUrl?: string;
  catalogVersion?: string;
  requestHeaders?: Record<string, string>;
};

const sqlErrorMap: Record<string, [number, string]> = {
  tenant_context_required: [401, "Sign in to continue."],
  forbidden: [403, "A compliance actor is required for this action."],
  platform_operator_required: [403, "Platform operator role is required for this action."],
  invalid_verification_status: [422, "Provide a valid verification status."],
  verification_expiry_invalid: [422, "ZDR verification expiry must be within 30 days."],
  structured_summary_required: [422, "Provide a structured evaluation summary."],
  invalid_tier: [422, "Provide a valid evaluation tier."],
  t0_spend_must_be_zero: [422, "T0 evaluations must cost $0."],
  t1_spend_cap_exceeded: [422, "T1 nightly evaluation spend cap is $25."],
  t2_spend_cap_exceeded: [422, "T2 RC evaluation spend cap is $75."],
  stability_gate_not_met: [422, "T1/T2 stability gate requires 3 repeats, 100% band agreement and zero false passes/blocks."],
  fixture_id_reused: [409, "Fixture IDs are never reused, including retired fixtures."],
  fixture_retired_terminal: [409, "Retired fixtures are terminal and cannot be advanced or reused."],
  invalid_fixture_lifecycle: [409, "That fixture lifecycle transition is not permitted."],
  synthetic_metadata_required: [422, "Synthetic fixture metadata is mandatory."],
  dual_review_required: [422, "A named Benchmark Owner plus two distinct human reviewers are required."],
  signoff_expiry_invalid: [422, "Practitioner sign-off expiry must be within 12 months."],
  fixture_not_found: [404, "Evaluation fixture not found."],
  regression_fixture_missing: [422, "Escaped defects require a registered regression fixture."],
  reason_required: [422, "Provide a reason."],
};

function sqlFailure(error: unknown, label: string): Response {
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  const mapped = sqlErrorMap[message];
  if (mapped) return failure(mapped[0], mapped[1]);
  if (code === "42501") return failure(403, "Platform operator role is required for this action.");
  process.stderr.write(`${label}\n`);
  return failure(503, "Release gate evidence is temporarily unavailable.");
}

function isIsoDate(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const parsed = new Date(value);
  return !Number.isNaN(parsed.getTime());
}

export function makeReleaseGateOperations(pool: Pool, readIdentity: ReadIdentity, options: ReleaseGateOptions = {}) {
  const now = options.now ?? (() => new Date());
  const operatorPool = options.operatorPool ?? pool;
  const isOperatorEmail = options.isOperatorEmail ?? isPlatformOperatorEmail;

  async function actorContext(requireOperator = false) {
    let identity;
    try {
      identity = await readIdentity();
    } catch {
      return { ok: false as const, response: failure(503, "Release gate evidence is temporarily unavailable.") };
    }
    if (!identity) return { ok: false as const, response: failure(401, "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true) return { ok: false as const, response: failure(403, "Verify your email to continue.") };
    if (typeof identity.id !== "string" || identity.id.trim().length === 0) {
      return { ok: false as const, response: failure(403, "Verify your email to continue.") };
    }
    if (requireOperator && !isOperatorEmail(identity.email)) {
      return { ok: false as const, response: failure(403, "Platform operator role is required for this action.") };
    }
    try {
      const context = await provisionContext(pool, { ...identity, id: identity.id }, now());
      return { ok: true as const, context };
    } catch (error) {
      return { ok: false as const, response: sqlFailure(error, "web.release_gate_provision_failed") };
    }
  }

  return {
    async status(): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      try {
        return reply(await evaluateGateData(pool, now()), 200);
      } catch (error) {
        return sqlFailure(error, "web.release_gate_status_failed");
      }
    },

    async verifyZdrAndRecord(): Promise<Response> {
      const actor = await actorContext(true);
      if (!actor.ok) return actor.response;
      const { context } = actor;
      try {
        const privileges = await operatorPool.query<{ allowed: boolean }>(
          `SELECT has_function_privilege(
             'patent.record_zdr_catalog_verification(text,text,text,timestamptz,timestamptz,jsonb)', 'EXECUTE'
           ) AS allowed`,
        );
        if (!privileges.rows[0]?.allowed) return failure(403, "Platform operator role is required for this action.");
      } catch (error) {
        return sqlFailure(error, "web.release_gate_zdr_privilege_failed");
      }
      const fetchFn = options.fetchFn ?? (typeof globalThis.fetch === "function" ? globalThis.fetch.bind(globalThis) : undefined);
      if (!fetchFn) return failure(503, "ZDR verification transport is unavailable.");
      const configuredUrl = options.zdrBaseUrl ?? process.env.PATENT_ZDR_CATALOG_URL;
      let baseUrl: URL;
      try {
        baseUrl = new URL(configuredUrl ?? "");
        if (baseUrl.protocol !== "https:" || baseUrl.username || baseUrl.password || baseUrl.search || baseUrl.hash) {
          return failure(503, "ZDR catalog URL is not configured.");
        }
      } catch {
        return failure(503, "ZDR catalog URL is not configured.");
      }
      const at = now();
      let probe;
      try {
        probe = await verifyUsAuditedZdrCatalog({
          fetchFn,
          baseUrl: baseUrl.toString(),
          catalogVersion: options.catalogVersion ?? zdrCatalogVersion,
          now: at,
          requestHeaders: options.requestHeaders,
        });
      } catch (error) {
        const code = error instanceof ZdrVerificationError ? error.code : "zdr_verification_failed";
        return Response.json({ error: "US Audited ZDR catalog verification failed.", code }, {
          status: 422,
          headers: { "cache-control": "private, no-store" },
        });
      }
      try {
        const result = await withTenantContext(operatorPool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const inserted = await client.query<{ verification_id: string }>(
            `SELECT patent.record_zdr_catalog_verification($1, $2, $3, $4, $5, $6) AS verification_id`,
            [
              probe.catalogVersion,
              probe.endpoint,
              "passed",
              probe.checkedAt,
              probe.expiresAt,
              JSON.stringify(probe.evidence),
            ],
          );
          return inserted.rows[0]?.verification_id ?? null;
        });
        if (!result) return failure(503, "Release gate evidence is temporarily unavailable.");
        return reply(
          {
            verificationId: result,
            status: "passed",
            catalogVersion: probe.catalogVersion,
            endpoint: probe.endpoint,
            checkedAt: probe.checkedAt,
            expiresAt: probe.expiresAt,
            evidence: probe.evidence,
          },
          201,
        );
      } catch (error) {
        return sqlFailure(error, "web.release_gate_zdr_record_failed");
      }
    },

    async setEnabled(input: unknown): Promise<Response> {
      const actor = await actorContext(true);
      if (!actor.ok) return actor.response;
      const { context } = actor;
      const body = asBody(input);
      if (typeof body.enabled !== "boolean") return failure(422, "Provide an enabled boolean.");
      if (!isNonEmptyText(body.reason, 1000)) return failure(422, "Provide a reason for the release gate change.");
      const enabled = body.enabled;
      const reason = body.reason.trim();
      const at = now();
      if (enabled) {
        const evaluation = (await evaluateGateData(pool, at)) as {
          components: Record<string, { passed: boolean; reasons: string[] }>;
          reasons: string[];
        };
        const prerequisiteReasons = [
          ...evaluation.components.compliance.reasons,
          ...evaluation.components.zdr.reasons,
          ...evaluation.components.evals.reasons,
          ...evaluation.components.governance.reasons,
        ];
        if (prerequisiteReasons.length > 0) {
          return Response.json(
            {
              error: "Real-data unlock prerequisites are not satisfied.",
              code: "real_data_unlock_prerequisites_missing",
              reasons: [...new Set(prerequisiteReasons)].sort(),
            },
            { status: 409, headers: { "cache-control": "private, no-store" } },
          );
        }
      }
      try {
        const updated = await withTenantContext(operatorPool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<{ set_real_data_unlock: boolean }>(
            "SELECT patent.set_real_data_unlock($1, $2, $3) AS set_real_data_unlock",
            [enabled, reason, at.toISOString()],
          );
          return result.rows[0]?.set_real_data_unlock ?? null;
        });
        if (updated === null) return failure(503, "Release gate evidence is temporarily unavailable.");
        const status = await evaluateGateData(pool, at);
        return reply(status, 200);
      } catch (error) {
        return sqlFailure(error, "web.release_gate_set_enabled_failed");
      }
    },

    async recordEvalResult(input: unknown): Promise<Response> {
      const actor = await actorContext(true);
      if (!actor.ok) return actor.response;
      const { context } = actor;
      const body = asBody(input);
      if (!isNonEmptyText(body.suiteVersion, 120)) return failure(422, "Provide a suite version.");
      if (body.tier !== "T0" && body.tier !== "T1" && body.tier !== "T2") return failure(422, "Provide a valid tier.");
      if (!isNonEmptyText(body.runnerVersion, 120)) return failure(422, "Provide a runner version.");
      if (body.status !== "passed" && body.status !== "failed") return failure(422, "Provide a valid status.");
      if (!Number.isInteger(body.repeats) || (body.repeats as number) < 1) return failure(422, "Provide a positive repeat count.");
      if (!isRecord(body.summary)) return failure(422, "Provide a structured evaluation summary.");
      if (!Number.isInteger(body.spendCents) || (body.spendCents as number) < 0) return failure(422, "Provide non-negative spend in cents.");
      for (const field of ["startedAt", "finishedAt", "expiresAt"] as const) {
        if (!isIsoDate(body[field])) return failure(422, `Provide a valid ${field} timestamp.`);
      }
      const tier = body.tier as EvalTier;
      const status = body.status as "passed" | "failed";
      const repeats = body.repeats as number;
      const spendCents = body.spendCents as number;
      const summary = body.summary;
      const structuredReasons = validateStructuredEvalSummary(tier, status, repeats, spendCents, summary);
      if (structuredReasons.length > 0) {
        return failure(422, `Evaluation summary is incomplete: ${structuredReasons.join(", ")}.`);
      }
      const startedAt = new Date(body.startedAt as string);
      const finishedAt = new Date(body.finishedAt as string);
      const expiresAt = new Date(body.expiresAt as string);
      if (finishedAt.getTime() < startedAt.getTime() || expiresAt.getTime() <= finishedAt.getTime()) {
        return failure(422, "Evaluation timestamps must be ordered and unexpired.");
      }
      const at = now();
      try {
        const resultId = await withTenantContext(operatorPool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<{ result_id: string }>(
            `SELECT patent.record_eval_tier_result($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) AS result_id`,
            [
              body.suiteVersion as string,
              tier,
              body.runnerVersion as string,
              status,
              repeats,
              JSON.stringify(summary),
              spendCents,
              startedAt.toISOString(),
              finishedAt.toISOString(),
              expiresAt.toISOString(),
            ],
          );
          return result.rows[0]?.result_id ?? null;
        });
        return resultId ? reply({ resultId, tier, status, suiteVersion: body.suiteVersion }, 201) : failure(503, "Release gate evidence is temporarily unavailable.");
      } catch (error) {
        return sqlFailure(error, "web.release_gate_eval_result_failed");
      }
    },

    async registerFixture(input: unknown): Promise<Response> {
      const actor = await actorContext(true);
      if (!actor.ok) return actor.response;
      const { context } = actor;
      const body = asBody(input);
      if (typeof body.fixtureId !== "string" || !/^EVAL-[A-Z0-9_]+-[0-9]{4}$/.test(body.fixtureId)) {
        return failure(422, "Provide a valid fixture id.");
      }
      if (!isNonEmptyText(body.suiteVersion, 120)) return failure(422, "Provide a suite version.");
      if (!["E2E_MATTER", "COMPONENT_CONTRACT", "ARTIFACT_REGRESSION", "ADVERSARIAL_JUDGE", "NEGATIVE_CONTROL"].includes(String(body.fixtureType))) {
        return failure(422, "Provide a valid fixture type.");
      }
      if (body.tier !== "T0" && body.tier !== "T1" && body.tier !== "T2") return failure(422, "Provide a valid tier.");
      const metadata = isRecord(body.metadata) ? body.metadata : { synthetic: true };
      if (metadata.synthetic !== true) return failure(422, "Synthetic fixture metadata is required.");
      if (metadata.quarantined === true && (!metadata.quarantineOwner || !metadata.quarantineReason)) {
        return failure(422, "Explicit quarantine governance is required; silent quarantine is refused.");
      }
      const at = now();
      try {
        const id = await withTenantContext(operatorPool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<{ id: string }>(
            "SELECT patent.register_eval_fixture($1, $2, $3, $4, $5, $6) AS id",
            [body.fixtureId as string, body.suiteVersion as string, body.fixtureType as string, body.tier as string, JSON.stringify(metadata), at.toISOString()],
          );
          return result.rows[0]?.id ?? null;
        });
        return id ? reply({ fixtureId: id, lifecycle: "draft", synthetic: true }, 201) : failure(503, "Release gate evidence is temporarily unavailable.");
      } catch (error) {
        return sqlFailure(error, "web.release_gate_register_fixture_failed");
      }
    },

    async advanceFixture(fixtureId: string, input: unknown): Promise<Response> {
      const actor = await actorContext(true);
      if (!actor.ok) return actor.response;
      const { context } = actor;
      const body = asBody(input);
      if (!["draft", "calibrated", "active", "retired"].includes(String(body.lifecycle))) {
        return failure(422, "Provide a valid fixture lifecycle state.");
      }
      const metadata = isRecord(body.metadata) ? body.metadata : null;
      const at = now();
      try {
        const id = await withTenantContext(operatorPool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<{ id: string }>(
            "SELECT patent.transition_eval_fixture($1, $2, $3, $4) AS id",
            [fixtureId, body.lifecycle as string, metadata ? JSON.stringify(metadata) : null, at.toISOString()],
          );
          return result.rows[0]?.id ?? null;
        });
        return id ? reply({ fixtureId: id, lifecycle: body.lifecycle }, 200) : failure(404, "Evaluation fixture not found.");
      } catch (error) {
        return sqlFailure(error, "web.release_gate_advance_fixture_failed");
      }
    },

    async recordSignoff(input: unknown): Promise<Response> {
      const actor = await actorContext(true);
      if (!actor.ok) return actor.response;
      const { context } = actor;
      const body = asBody(input);
      for (const field of ["fixtureId", "suiteVersion", "benchmarkOwner", "reviewerOne", "reviewerTwo", "practitionerName", "practitionerRegistration", "ruleVersion"] as const) {
        if (!isNonEmptyText(body[field], 200)) return failure(422, `Provide ${field}.`);
      }
      if (body.jurisdiction !== "US" && body.jurisdiction !== "IN") return failure(422, "Provide jurisdiction US or IN.");
      if (!isIsoDate(body.signedAt) || !isIsoDate(body.expiresAt)) return failure(422, "Provide valid sign-off timestamps.");
      const signedAt = new Date(body.signedAt as string);
      const expiresAt = new Date(body.expiresAt as string);
      if (expiresAt.getTime() <= signedAt.getTime()) return failure(422, "Sign-off must expire after signing.");
      const maxExpiry = new Date(signedAt.getTime());
      maxExpiry.setUTCFullYear(maxExpiry.getUTCFullYear() + 1);
      if (expiresAt.getTime() > maxExpiry.getTime()) return failure(422, "Practitioner sign-off expiry must be within 12 months.");
      const at = now();
      try {
        const id = await withTenantContext(operatorPool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<{ id: string }>(
            "SELECT patent.record_eval_signoff($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) AS id",
            [
              body.fixtureId as string,
              body.suiteVersion as string,
              body.benchmarkOwner as string,
              body.reviewerOne as string,
              body.reviewerTwo as string,
              body.practitionerName as string,
              body.practitionerRegistration as string,
              body.jurisdiction as string,
              body.ruleVersion as string,
              signedAt.toISOString(),
              expiresAt.toISOString(),
            ],
          );
          return result.rows[0]?.id ?? null;
        });
        return id ? reply({ signoffId: id, fixtureId: body.fixtureId, status: "active" }, 201) : failure(503, "Release gate evidence is temporarily unavailable.");
      } catch (error) {
        return sqlFailure(error, "web.release_gate_record_signoff_failed");
      }
    },

    async recordEscapedDefect(input: unknown): Promise<Response> {
      const actor = await actorContext(true);
      if (!actor.ok) return actor.response;
      const { context } = actor;
      const body = asBody(input);
      if (!isNonEmptyText(body.escapedFromVersion, 120)) return failure(422, "Provide the escaped-from version.");
      if (!isNonEmptyText(body.descriptionCode, 120)) return failure(422, "Provide a defect description code.");
      const fixtureId = body.regressionFixtureId === undefined || body.regressionFixtureId === null
        ? null
        : typeof body.regressionFixtureId === "string" && /^EVAL-[A-Z0-9_]+-[0-9]{4}$/.test(body.regressionFixtureId)
          ? body.regressionFixtureId
          : null;
      if (body.regressionFixtureId !== undefined && body.regressionFixtureId !== null && fixtureId === null) {
        return failure(422, "Provide a valid regression fixture id.");
      }
      const at = now();
      try {
        const id = await withTenantContext(operatorPool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<{ id: string }>(
            "SELECT patent.record_escaped_defect($1, $2, $3, $4) AS id",
            [body.escapedFromVersion as string, body.descriptionCode as string, fixtureId, at.toISOString()],
          );
          return result.rows[0]?.id ?? null;
        });
        return id ? reply({ defectId: id, regressionFixtureId: fixtureId }, 201) : failure(503, "Release gate evidence is temporarily unavailable.");
      } catch (error) {
        return sqlFailure(error, "web.release_gate_record_defect_failed");
      }
    },
  };
}

export function isReleaseGateUuid(value: string): boolean {
  return isUuid(value);
}
