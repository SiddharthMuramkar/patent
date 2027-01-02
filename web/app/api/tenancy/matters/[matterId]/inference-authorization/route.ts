import type { NextRequest } from "next/server";
import { jsonError, jsonOk, readJsonBody } from "../../../../../../src/api-guard";
import { getWebDatabasePool } from "../../../../../../src/database";
import { evaluateGateData } from "../../../../../../src/release-gate";
import { isUuid, provisionContext, recordAudit, requireVerifiedIdentity, withTenantContext } from "../../../../../../src/tenancy";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";

function currentProvider(): "vercel_gateway" | "openrouter" | null {
  const provider = process.env.PATENT_LLM_PROVIDER?.trim().toLowerCase();
  return provider === "vercel_gateway" || provider === "openrouter" ? provider : null;
}

async function handle(request: NextRequest, matterId: string) {
  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const identity = await readIdentity();
    if (!identity) return jsonError(401, "UNAUTHENTICATED", "Sign in to continue.");
    if (!requireVerifiedIdentity(identity)) return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to continue.");
    if (!isUuid(matterId)) return jsonError(404, "MATTER_NOT_FOUND", "Matter not found.");
    const pool = getWebDatabasePool();
    const now = new Date();
    const provider = currentProvider();
    const ctx = await provisionContext(pool, identity, now);
    try {
      return await withTenantContext(pool, { tenantId: ctx.tenantId, userId: ctx.userId, now }, async (client) => {
        const matter = await client.query<{ owner_user_id: string }>(
          "SELECT owner_user_id FROM patent.matters WHERE tenant_id = $1 AND matter_id = $2",
          [ctx.tenantId, matterId],
        );
        if (!matter.rows[0]) return jsonError(404, "MATTER_NOT_FOUND", "Matter not found.");
        if (matter.rows[0].owner_user_id !== identity.id) {
          return jsonError(403, "MATTER_OWNER_REQUIRED", "Only the matter owner can grant or revoke disclosure authorization.");
        }
        if (request.method === "GET") {
          const records = await client.query(
            `SELECT provider, verification_id, authorized_at, revoked_at FROM patent.matter_inference_authorizations
              WHERE tenant_id = $1 AND matter_id = $2 ORDER BY provider`,
            [ctx.tenantId, matterId],
          );
          const gate = provider ? await evaluateGateData(client, now) : null;
          const route = provider ? await client.query<{ verification_id: string; endpoint: string; status: string; expires_at: Date; evidence: Record<string, unknown> }>(
            `SELECT verification_id, endpoint, status, expires_at, evidence FROM patent.zdr_catalog_verifications
              WHERE evidence->>'provider' = $1 AND checked_at <= $2
              ORDER BY checked_at DESC, created_at DESC, verification_id DESC LIMIT 1`,
            [provider, now.toISOString()],
          ) : null;
          const evidence = route?.rows[0];
          const verified = Boolean(evidence && evidence.status === "passed" && evidence.expires_at > now &&
            evidence.evidence.auditedZdr === true && evidence.evidence.noTraining === true &&
            evidence.evidence.usOnly === true && typeof evidence.evidence.keySha256 === "string");
          return jsonOk({ provider, canAuthorize: verified && gate?.unlocked === true, endpoint: verified ? evidence?.endpoint : null, authorizations: records.rows });
        }

        const parsed = await readJsonBody<Record<string, unknown>>(request);
        if (!parsed.ok) return parsed.response;
        const action = parsed.value?.action;
        if (action === "revoke") {
          // Revocation remains available even when hosted inference is disabled or a different provider becomes active.
          const selected = parsed.value?.provider;
          if (selected !== "vercel_gateway" && selected !== "openrouter") return jsonError(422, "INVALID_PROVIDER", "Choose the authorization to revoke.");
          const updated = await client.query(
            `UPDATE patent.matter_inference_authorizations SET revoked_at = $4
              WHERE tenant_id = $1 AND matter_id = $2 AND provider = $3 AND revoked_at IS NULL`,
            [ctx.tenantId, matterId, selected, now.toISOString()],
          );
          if (updated.rowCount) await recordAudit(client, { tenantId: ctx.tenantId, matterId, actorUserId: ctx.userId, eventType: "matter_inference_revoked", details: { provider: selected }, createdAt: now });
          return jsonOk({ provider: selected, authorized: false });
        }
        if (action !== "grant" || parsed.value?.disclosureAuthorityConfirmed !== true) {
          return jsonError(422, "DISCLOSURE_AUTHORITY_REQUIRED", "Explicitly confirm authority to disclose this matter to the approved hosted inference provider.");
        }
        if (!provider || parsed.value?.provider !== provider) return jsonError(409, "HOSTED_PROVIDER_UNAVAILABLE", "The requested hosted inference provider is not configured.");
        const gate = await evaluateGateData(client, now);
        if (gate.unlocked !== true) return jsonError(409, "RELEASE_GATE_CLOSED", "Hosted disclosure is blocked by the release gate.");
        const route = await client.query<{ verification_id: string; endpoint: string; status: string; expires_at: Date; evidence: Record<string, unknown> }>(
          `SELECT verification_id, endpoint, status, expires_at, evidence FROM patent.zdr_catalog_verifications
            WHERE evidence->>'provider' = $1 AND checked_at <= $2
            ORDER BY checked_at DESC, created_at DESC, verification_id DESC LIMIT 1`,
          [provider, now.toISOString()],
        );
        const verified = route.rows[0];
        if (!verified || verified.status !== "passed" || verified.expires_at <= now || verified.endpoint !== parsed.value?.endpoint ||
            verified.evidence.auditedZdr !== true || verified.evidence.noTraining !== true || verified.evidence.usOnly !== true ||
            verified.evidence.hasZdr !== true || verified.evidence.rejectedHasZdrFalse !== true ||
            (provider === "openrouter" && verified.evidence.safetyRetentionExcluded !== true) ||
            typeof verified.evidence.keySha256 !== "string" || !/^[0-9a-f]{64}$/i.test(verified.evidence.keySha256) ||
            !verified.evidence.modelProviders || typeof verified.evidence.modelProviders !== "object") {
          return jsonError(409, "EXACT_ROUTE_UNVERIFIED", "Review the current verified inference route before granting disclosure authorization.");
        }
        const compliance = await client.query<{ status: string }>(
          "SELECT status FROM patent.compliance_gates WHERE tenant_id = $1 AND matter_id = $2",
          [ctx.tenantId, matterId],
        );
        if (compliance.rows[0]?.status !== "cleared") return jsonError(409, "COMPLIANCE_GATE_CLOSED", "Clear the matter's compliance gate first.");
        if (ctx.tenantKind === "firm") {
          const authority = await client.query(
            `SELECT 1 FROM patent.client_authority_attestations a
              JOIN patent.compliance_policies p ON p.policy_key = a.policy_key AND p.version = a.policy_version AND p.jurisdiction = a.jurisdiction
             WHERE a.tenant_id = $1 AND (a.matter_id IS NULL OR a.matter_id = $2)
               AND a.client_authority_warranted AND a.zdr_informed_consent AND p.active LIMIT 1`,
            [ctx.tenantId, matterId],
          );
          if (!authority.rowCount) return jsonError(409, "CLIENT_AUTHORITY_REQUIRED", "Record current client disclosure authority and informed consent first.");
        }
        await client.query(
          `INSERT INTO patent.matter_inference_authorizations (tenant_id,matter_id,provider,verification_id,authorized_by_user_id,authorized_at)
           VALUES ($1,$2,$3,$4,$5,$6)
           ON CONFLICT (tenant_id,matter_id,provider) DO UPDATE
             SET verification_id = EXCLUDED.verification_id, authorized_by_user_id = EXCLUDED.authorized_by_user_id, authorized_at = EXCLUDED.authorized_at, revoked_at = NULL`,
          [ctx.tenantId, matterId, provider, verified.verification_id, ctx.userId, now.toISOString()],
        );
        await recordAudit(client, { tenantId: ctx.tenantId, matterId, actorUserId: ctx.userId, eventType: "matter_inference_authorized", details: { provider, endpoint: verified.endpoint }, createdAt: now });
        return jsonOk({ provider, authorized: true });
      });
    } catch {
      return jsonError(503, "INFERENCE_AUTHORIZATION_UNAVAILABLE", "Could not update disclosure authorization.");
    }
  });
}

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  return handle(request, (await context.params).matterId);
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  return handle(request, (await context.params).matterId);
}
