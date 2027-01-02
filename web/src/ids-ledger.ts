import { createHash, randomUUID } from "node:crypto";
import type { Pool } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import { failure, isUuid, provisionContext, recordAudit, reply, withTenantContext } from "./tenancy";
import { normalizeFamilyId, normalizePublicationNumber } from "./search-sandbox";

export const idsNoMaterialityFraming = "37 CFR §1.97(h)" as const;
export const idsFeeCitation = "37 CFR §1.17(v)" as const;
export const idsFeeAssertionCitation = "37 CFR §1.98(a)(4)" as const;
export const form3Citation = "Patents Act, 1970 §8; Patents Rules, 2003 Rule 12" as const;
export const ephemeralProseTtlDays = 30;
export const idsFeeTiers = { first: 200, second: 500, third: 800 } as const;

export const modeANonAdviceNotice =
  "Patent Studio is not a lawyer and does not provide legal advice. I am promoting this reference on my own behalf with no materiality or patentability admission under 37 CFR §1.97(h)." as const;

export type IdsTier = 0 | 200 | 500 | 800;
export type IdsFeeComputation = {
  countedItemCount: number;
  priorItemCount: number;
  cumulativeItemCount: number;
  tierFeeDollars: IdsTier;
  priorPaidDollars: number;
  feeDueDollars: number;
  feeAssertion: {
    citation: typeof idsFeeAssertionCitation;
    feeCitation: typeof idsFeeCitation;
    exactDollarAmount: number;
    noFeeRequired: boolean;
    text: string;
  };
};

export function idsTierFee(cumulativeItemCount: number): IdsTier {
  if (!Number.isInteger(cumulativeItemCount) || cumulativeItemCount < 0) {
    throw new Error("invalid_ids_item_count");
  }
  if (cumulativeItemCount <= 50) return 0;
  if (cumulativeItemCount <= 100) return idsFeeTiers.first;
  if (cumulativeItemCount <= 200) return idsFeeTiers.second;
  return idsFeeTiers.third;
}

export function idsFeeAssertion(feeDueDollars: number): IdsFeeComputation["feeAssertion"] {
  if (!Number.isInteger(feeDueDollars) || feeDueDollars < 0) throw new Error("invalid_ids_fee");
  if (feeDueDollars === 0) {
    return {
      citation: idsFeeAssertionCitation,
      feeCitation: idsFeeCitation,
      exactDollarAmount: 0,
      noFeeRequired: true,
      text: `Under 37 CFR §1.98(a)(4), applicant asserts that no ${idsFeeCitation} fee is required.`,
    };
  }
  return {
    citation: idsFeeAssertionCitation,
    feeCitation: idsFeeCitation,
    exactDollarAmount: feeDueDollars,
    noFeeRequired: false,
    text: `Under 37 CFR §1.98(a)(4), applicant asserts that the ${idsFeeCitation} fee of $${feeDueDollars} accompanies this IDS.`,
  };
}

export function computeIdsSizeFee(input: {
  countedItemCount: number;
  priorItemCount: number;
  priorPaidDollars: number;
}): IdsFeeComputation {
  if (!Number.isInteger(input.countedItemCount) || input.countedItemCount < 0 ||
      !Number.isInteger(input.priorItemCount) || input.priorItemCount < 0 ||
      !Number.isInteger(input.priorPaidDollars) || input.priorPaidDollars < 0) {
    throw new Error("invalid_ids_fee_input");
  }
  const cumulativeItemCount = input.priorItemCount + input.countedItemCount;
  const tierFeeDollars = idsTierFee(cumulativeItemCount);
  const feeDueDollars = Math.max(0, tierFeeDollars - input.priorPaidDollars);
  return {
    countedItemCount: input.countedItemCount,
    priorItemCount: input.priorItemCount,
    cumulativeItemCount,
    tierFeeDollars,
    priorPaidDollars: input.priorPaidDollars,
    feeDueDollars,
    feeAssertion: idsFeeAssertion(feeDueDollars),
  };
}

const priorArtPattern =
  /\b(?:US|EP|WO|IN|CN|JP|KR|DE|FR|GB)\s*[-/]?\s*\d[\d,/\-]{3,}\s*-?\s*[A-Z]\d?|\b(?:US|EP|WO|IN|CN|JP|KR|DE|FR|GB)\s*[-/]?\s*\d[\d,/\-]{4,}/gi;

export function normalizePriorArtIdentifier(identifier: string): string {
  return identifier.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function extractPriorArtIdentifiers(prose: string, extra?: unknown): string[] {
  const found = new Map<string, string>();
  const add = (raw: string) => {
    const value = raw.trim().replace(/\s+/g, " ").replace(/[.,;:]+$/g, "");
    if (value.length < 3 || value.length > 200) return;
    const normalized = normalizePriorArtIdentifier(value);
    if (!normalized) return;
    if (!found.has(normalized)) found.set(normalized, value);
  };
  for (const match of prose.matchAll(priorArtPattern)) {
    add(match[0]);
  }
  if (Array.isArray(extra)) {
    for (const item of extra) {
      if (typeof item === "string") add(item);
    }
  }
  return [...found.values()].sort((a, b) => normalizePriorArtIdentifier(a).localeCompare(normalizePriorArtIdentifier(b)));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function dateOnly(value: unknown): string | null {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) {
    if (Number.isNaN(value.getTime())) return null;
    // node-postgres parses DATE values into local-midnight Date objects.
    const year = value.getFullYear();
    const month = String(value.getMonth() + 1).padStart(2, "0");
    const day = String(value.getDate()).padStart(2, "0");
    return `${year}-${month}-${day}`;
  }
  if (typeof value !== "string") return null;
  return value.slice(0, 10);
}

const validCounterpartStatuses = new Set(["pending", "granted", "rejected", "abandoned", "lapsed", "disposed"]);
const validCounterpartSources = new Set(["manual", "epo_ops", "odp", "wipo_manual"]);
const isoDatePattern = /^\d{4}-\d{2}-\d{2}$/;

function validateIsoDate(value: unknown): { ok: true; value: string | null } | { ok: false } {
  if (value === null || value === undefined || value === "") return { ok: true, value: null };
  if (typeof value !== "string" || !isoDatePattern.test(value)) return { ok: false };
  const parsed = new Date(`${value}T00:00:00.000Z`);
  if (Number.isNaN(parsed.getTime()) || parsed.toISOString().slice(0, 10) !== value) return { ok: false };
  return { ok: true, value };
}

const idsSqlErrorMap: Record<string, [number, string]> = {
  tenant_context_required: [401, "Sign in with a verified account to continue."],
  forbidden: [403, "You do not have permission for this action."],
  promotion_authority_forbidden: [403, "Use the promotion mode that matches this tenant."],
  non_advice_notice_required: [422, "Mode A inventor promotion requires the explicit non-advice notice."],
  verified_practitioner_required: [403, "Mode B promotion requires an active, jurisdiction-matched Verified Practitioner."],
  jurisdiction_invalid: [422, "Jurisdiction must be US or IN."],
  jurisdiction_mismatch: [422, "The Verified Practitioner jurisdiction must match the matter jurisdiction."],
  matter_not_found: [404, "Matter not found."],
  candidate_not_found: [404, "Curated Reference candidate not found."],
  candidate_rejected: [422, "A rejected candidate cannot be promoted."],
  reference_required: [422, "Provide a Curated Reference or a staged search candidate."],
  reference_title_required: [422, "Provide a reference title."],
  invalid_publication_number: [422, "Provide a valid publication number."],
  output_not_found: [404, "Ephemeral review output not found."],
  now_required: [422, "Provide a timestamp."],
};

function idsFailure(error: unknown, label: string): Response {
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  const mapped = idsSqlErrorMap[message];
  if (mapped) return failure(mapped[0], mapped[1]);
  if (code === "P0002") return failure(404, "Not found.");
  if (code === "42501") return failure(403, "You do not have permission for this action.");
  if (code === "22023") return failure(422, "Provide valid input.");
  process.stderr.write(`${label}\n`);
  return failure(503, "IDS Ledger is temporarily unavailable.");
}

export function makeIdsLedgerOperations(
  pool: Pool,
  readIdentity: ReadIdentity,
  options: { now?: () => Date } = {},
) {
  const now = options.now ?? (() => new Date());

  async function actorContext(): Promise<{ tenantId: string; userId: string; tenantKind: "personal" | "firm" } | { denied: Response }> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      return { denied: failure(503, "IDS Ledger is temporarily unavailable.") };
    }
    if (!identity) return { denied: failure(401, "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true || typeof identity.id !== "string" || !identity.id.trim()) {
      return { denied: failure(403, "Verify your email to continue.") };
    }
    try {
      const context = await provisionContext(pool, { ...identity, id: identity.id }, now());
      return { tenantId: context.tenantId, userId: context.userId, tenantKind: context.tenantKind };
    } catch {
      return { denied: failure(503, "IDS Ledger is temporarily unavailable.") };
    }
  }

  async function actorForMatter(matterId: string): Promise<{ tenantId: string; userId: string; tenantKind: "personal" | "firm" } | { denied: Response }> {
    const auth = await actorContext();
    if ("denied" in auth) return auth;
    if (!isUuid(matterId)) return { denied: failure(404, "Matter not found.") };
    return auth;
  }

  async function invalidateCurrentArtifacts(
    client: { query: Pool["query"] },
    tenantId: string,
    matterId: string,
    reason: string,
    at: Date,
  ): Promise<number> {
    const result = await client.query(
      `UPDATE patent.filing_package_artifacts
          SET status = 'stale', invalidated_at = $3, invalidation_reason = $4
        WHERE tenant_id = $1 AND matter_id = $2 AND status = 'current'`,
      [tenantId, matterId, at.toISOString(), reason],
    );
    return result.rowCount ?? 0;
  }

  async function persistArtifact(
    client: { query: Pool["query"] },
    input: {
      tenantId: string;
      matterId: string;
      kind: "us_ids_sb08_package" | "india_form3_package";
      data: Record<string, unknown>;
      generatedByUserId: string;
      generatedAt: Date;
    },
  ) {
    const at = input.generatedAt;
    await client.query(
      `UPDATE patent.filing_package_artifacts
          SET status = 'stale', invalidated_at = $3, invalidation_reason = 'superseded'
        WHERE tenant_id = $1 AND matter_id = $2 AND kind = $4 AND status = 'current'`,
      [input.tenantId, input.matterId, at.toISOString(), input.kind],
    );
    const versionRes = await client.query<{ next: number }>(
      `SELECT COALESCE(MAX(version), 0) + 1 AS next
         FROM patent.filing_package_artifacts
        WHERE tenant_id = $1 AND matter_id = $2 AND kind = $3`,
      [input.tenantId, input.matterId, input.kind],
    );
    const version = versionRes.rows[0]?.next ?? 1;
    const artifactId = randomUUID();
    const contentSha256 = sha256(JSON.stringify(input.data));
    await client.query(
      `INSERT INTO patent.filing_package_artifacts
         (artifact_id, tenant_id, matter_id, kind, version, data, content_sha256, status,
          generated_by_user_id, generated_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, 'current', $8, $9)`,
      [
        artifactId, input.tenantId, input.matterId, input.kind, version,
        JSON.stringify(input.data), contentSha256, input.generatedByUserId, at.toISOString(),
      ],
    );
    return { artifactId, version, contentSha256 };
  }

  return {
    async promoteReference(matterId: string, input: unknown): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      const body = isRecord(input) ? input : {};
      const expectedMode = auth.tenantKind === "personal" ? "mode_a_inventor" : "mode_b_practitioner";
      const requestedMode = body.mode === undefined ? expectedMode : body.mode;
      if (requestedMode !== "mode_a_inventor" && requestedMode !== "mode_b_practitioner") {
        return failure(422, "Promotion mode must be mode_a_inventor or mode_b_practitioner.");
      }
      if (requestedMode !== expectedMode) {
        return failure(403, "Use the promotion mode that matches this tenant.");
      }
      if (expectedMode === "mode_a_inventor" && body.nonAdviceNotice !== true) {
        return reply({
          error: "Mode A inventor promotion requires explicit acknowledgment of the non-advice notice.",
          code: "non_advice_notice_required",
          nonAdviceNotice: modeANonAdviceNotice,
        }, 422);
      }
      const candidateId = body.candidateId === undefined || body.candidateId === null ? null : body.candidateId;
      if (candidateId !== null && !isUuid(candidateId)) return failure(422, "Provide a valid candidate id.");
      if (body.reference !== undefined && body.reference !== null && !isRecord(body.reference)) {
        return failure(422, "Provide a reference object.");
      }
      if (candidateId === null && !isRecord(body.reference)) {
        return failure(422, "Provide a staged search candidate or a reference object.");
      }
      let reference: Record<string, unknown> | null = isRecord(body.reference) ? { ...body.reference } : null;
      if (reference && reference.reviewQueueId !== undefined && reference.reviewQueueId !== null && !isUuid(reference.reviewQueueId)) {
        return failure(422, "Provide a valid review queue id.");
      }
      const jurisdiction = expectedMode === "mode_b_practitioner"
        ? (typeof body.jurisdiction === "string" ? body.jurisdiction : null)
        : null;
      if (expectedMode === "mode_b_practitioner" && jurisdiction !== "US" && jurisdiction !== "IN") {
        return failure(422, "Jurisdiction must be US or IN.");
      }
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const result = await client.query<{
            reference_id: string;
            deduplicated: boolean;
            framing_citation: string;
            promotion_mode: string;
            verification_id: string | null;
            non_advice_notice: string | null;
          }>(
            `SELECT reference_id, deduplicated, framing_citation, promotion_mode, verification_id, non_advice_notice
               FROM patent.promote_curated_reference($1, $2, $3, $4, $5, $6, $7)`,
            [
              matterId, requestedMode, jurisdiction, candidateId,
              reference ? JSON.stringify(reference) : null,
              body.nonAdviceNotice === true, at.toISOString(),
            ],
          );
          const row = result.rows[0];
          if (!row) return failure(503, "IDS Ledger is temporarily unavailable.");
          const status = row.deduplicated ? 200 : 201;
          return reply({
            referenceId: row.reference_id,
            deduplicated: row.deduplicated,
            matterId,
            framingCitation: row.framing_citation,
            noMaterialityFraming: true,
            promotionMode: row.promotion_mode,
            promotionJurisdiction: row.promotion_mode === "mode_b_practitioner" ? jurisdiction : null,
            verificationId: row.verification_id,
            nonAdviceNotice: row.non_advice_notice,
            promotedByUserId: auth.userId,
            promotedAt: at.toISOString(),
          }, status);
        });
      } catch (error) {
        void reference;
        return idsFailure(error, "web.ids_promote_reference_failed");
      }
    },

    async listReferences(matterId: string): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      try {
        const references = await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const rows = await client.query(
            `SELECT reference_id, publication_number, normalized_publication_number, family_id,
                    title, source_url, prior_art_identifiers, framing_citation, no_materiality_framing,
                    promotion_mode, promoted_by_user_id, promotion_jurisdiction, verification_id,
                    non_advice_notice, promoted_at
               FROM patent.ids_references WHERE matter_id = $1 ORDER BY promoted_at, reference_id`,
            [matterId],
          );
          return rows.rows.map((row) => ({
            referenceId: row.reference_id,
            publicationNumber: row.publication_number,
            normalizedPublicationNumber: row.normalized_publication_number,
            familyId: row.family_id,
            title: row.title,
            sourceUrl: row.source_url,
            priorArtIdentifiers: row.prior_art_identifiers,
            framingCitation: row.framing_citation,
            noMaterialityFraming: row.no_materiality_framing,
            promotionMode: row.promotion_mode,
            promotedByUserId: row.promoted_by_user_id,
            promotionJurisdiction: row.promotion_jurisdiction,
            verificationId: row.verification_id,
            nonAdviceNotice: row.non_advice_notice,
            promotedAt: new Date(row.promoted_at).toISOString(),
          }));
        });
        return reply(references, 200);
      } catch (error) {
        return idsFailure(error, "web.ids_list_references_failed");
      }
    },

    async createSubmission(matterId: string, input: unknown): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      const body = isRecord(input) ? input : {};
      if (typeof body.applicationNumber !== "string" || !body.applicationNumber.trim() || body.applicationNumber.trim().length > 120) {
        return failure(422, "Provide an application number.");
      }
      const applicationNumber = body.applicationNumber.trim();
      const parentMatterId = body.parentMatterId === undefined || body.parentMatterId === null ? null : body.parentMatterId;
      if (parentMatterId !== null && !isUuid(parentMatterId)) return failure(422, "Provide a valid parent matter id.");
      if (parentMatterId === matterId) return failure(422, "A submission cannot point to itself as its parent matter.");
      if (body.includeParentReferences !== undefined && typeof body.includeParentReferences !== "boolean") {
        return failure(422, "includeParentReferences must be a boolean.");
      }
      const includeParentReferences = body.includeParentReferences === true;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const matter = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          if (parentMatterId !== null) {
            const parent = await client.query(
              "SELECT matter_id FROM patent.matters WHERE matter_id = $1", [parentMatterId],
            );
            if (!parent.rows[0]) return failure(422, "Parent matter not found.");
          }
          const seqRes = await client.query<{ next: number }>(
            `SELECT COALESCE(MAX(sequence), 0) + 1 AS next
               FROM patent.ids_submissions
              WHERE tenant_id = $1 AND matter_id = $2 AND application_number = $3`,
            [auth.tenantId, matterId, applicationNumber],
          );
          const sequence = seqRes.rows[0]?.next ?? 1;
          const submissionId = randomUUID();
          await client.query(
            `INSERT INTO patent.ids_submissions
               (submission_id, tenant_id, matter_id, application_number, sequence, parent_matter_id,
                include_parent_references, status, created_by_user_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'draft', $8, $9, $9)`,
            [
              submissionId, auth.tenantId, matterId, applicationNumber, sequence, parentMatterId,
              includeParentReferences, auth.userId, at.toISOString(),
            ],
          );
          await recordAudit(client, {
            tenantId: auth.tenantId,
            matterId,
            actorUserId: auth.userId,
            eventType: "ids_submission_created",
            subjectId: submissionId,
            details: { applicationNumber, sequence, includeParentReferences },
            createdAt: at,
          });
          return reply({
            submissionId,
            tenantId: auth.tenantId,
            matterId,
            applicationNumber,
            sequence,
            parentMatterId,
            includeParentReferences,
            status: "draft",
            createdAt: at.toISOString(),
            updatedAt: at.toISOString(),
          }, 201);
        });
      } catch (error) {
        return idsFailure(error, "web.ids_create_submission_failed");
      }
    },

    async generateIdsArtifacts(matterId: string, submissionId: string): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      if (!isUuid(submissionId)) return failure(404, "IDS submission not found.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const submissionRes = await client.query<{
            submission_id: string;
            application_number: string;
            sequence: number;
            parent_matter_id: string | null;
            include_parent_references: boolean;
          }>(
            `SELECT submission_id, application_number, sequence, parent_matter_id, include_parent_references
               FROM patent.ids_submissions
              WHERE submission_id = $1 AND matter_id = $2 FOR UPDATE`,
            [submissionId, matterId],
          );
          const submission = submissionRes.rows[0];
          if (!submission) return failure(404, "IDS submission not found.");

          const refsRes = await client.query<{
            reference_id: string;
            publication_number: string;
            normalized_publication_number: string;
            family_id: string | null;
            normalized_family_id: string | null;
            title: string;
            source_url: string | null;
            prior_art_identifiers: unknown;
          }>(
            `SELECT reference_id, publication_number, normalized_publication_number, family_id,
                    normalized_family_id, title, source_url, prior_art_identifiers
               FROM patent.ids_references WHERE matter_id = $1 ORDER BY promoted_at, reference_id`,
            [matterId],
          );
          const parentPubs = new Set<string>();
          const parentFams = new Set<string>();
          if (submission.parent_matter_id) {
            const parentKeys = await client.query<{ normalized_publication_number: string; normalized_family_id: string | null }>(
              "SELECT normalized_publication_number, normalized_family_id FROM patent.ids_parent_reference_keys($1)",
              [submission.parent_matter_id],
            );
            for (const row of parentKeys.rows) {
              parentPubs.add(row.normalized_publication_number);
              if (row.normalized_family_id) parentFams.add(row.normalized_family_id);
            }
          }
          const priorListedRes = await client.query<{ reference_id: string }>(
            `SELECT i.reference_id
               FROM patent.ids_submission_items i
               JOIN patent.ids_submissions s ON s.submission_id = i.submission_id
              WHERE i.tenant_id = $1 AND i.matter_id = $2
                AND s.application_number = $3 AND s.sequence < $4
                AND i.listed`,
            [auth.tenantId, matterId, submission.application_number, submission.sequence],
          );
          const previouslyListed = new Set(priorListedRes.rows.map((row) => row.reference_id));
          const evaluated = refsRes.rows.map((ref) => {
            const parentMatch = parentPubs.has(ref.normalized_publication_number) ||
              Boolean(ref.normalized_family_id && parentFams.has(ref.normalized_family_id));
            const parentExcluded = parentMatch && !submission.include_parent_references;
            const alreadyListed = previouslyListed.has(ref.reference_id);
            const listed = !parentExcluded && !alreadyListed;
            return { ...ref, parentMatch, parentExcluded, alreadyListed, listed, counted: listed };
          });
          for (let index = 0; index < evaluated.length; index += 1) {
            const item = evaluated[index]!;
            await client.query(
              `INSERT INTO patent.ids_submission_items
                 (item_id, tenant_id, matter_id, submission_id, reference_id, listed, parent_excluded,
                  counted, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $9)
               ON CONFLICT (submission_id, reference_id) DO UPDATE SET
                 listed = EXCLUDED.listed,
                 parent_excluded = EXCLUDED.parent_excluded,
                 counted = EXCLUDED.counted,
                 updated_at = EXCLUDED.updated_at`,
              [
                randomUUID(), auth.tenantId, matterId, submissionId, item.reference_id,
                item.listed, item.parentExcluded, item.counted, at.toISOString(),
              ],
            );
          }
          const listed = evaluated.filter((ref) => ref.listed);
          const excludedParent = evaluated.filter((ref) => !ref.listed);
          const priorRes = await client.query<{ prior_count: number; prior_paid: number }>(
            `SELECT COALESCE(SUM(counted_item_count), 0)::int AS prior_count,
                    COALESCE(SUM(CASE WHEN last_generated_at IS NOT NULL THEN fee_due_dollars ELSE 0 END), 0)::int AS prior_paid
               FROM patent.ids_submissions
              WHERE tenant_id = $1 AND matter_id = $2 AND application_number = $3 AND sequence < $4`,
            [auth.tenantId, matterId, submission.application_number, submission.sequence],
          );
          const priorItemCount = priorRes.rows[0]?.prior_count ?? 0;
          const priorPaidDollars = priorRes.rows[0]?.prior_paid ?? 0;
          const computation = computeIdsSizeFee({
            countedItemCount: listed.length,
            priorItemCount,
            priorPaidDollars,
          });
          const fees = {
            citation: idsFeeCitation,
            countedItemCount: computation.countedItemCount,
            priorItemCount: computation.priorItemCount,
            cumulativeItemCount: computation.cumulativeItemCount,
            tierFeeDollars: computation.tierFeeDollars,
            priorPaidDollars: computation.priorPaidDollars,
            feeDueDollars: computation.feeDueDollars,
          };
          const references = listed.map((ref, index) => ({
            rank: index + 1,
            referenceId: ref.reference_id,
            publicationNumber: ref.publication_number,
            familyId: ref.family_id,
            title: ref.title,
            sourceUrl: ref.source_url,
            priorArtIdentifiers: ref.prior_art_identifiers,
          }));
          const excludedParentReferences = excludedParent.map((ref) => ({
            referenceId: ref.reference_id,
            publicationNumber: ref.publication_number,
            familyId: ref.family_id,
            title: ref.title,
            reason: "MPEP 609.02 parent-application citation excluded unless explicitly relisted",
          }));
          const generatedAt = at.toISOString();
          const forms: Record<string, unknown>[] = [];
          if (references.length > 0) {
            forms.push({
              form: "PTO/SB/08",
              formTitle: "Information Disclosure Statement by Applicant",
              conditional: true,
              submissionId,
              applicationNumber: submission.application_number,
              matterId,
              references,
              totalCount: references.length,
              fees,
              feeAssertion: computation.feeAssertion,
              generatedAt,
            });
            forms.push({
              form: "PTO/SB/08c",
              formTitle: "Information Disclosure Statement by Applicant (Continuation Sheet)",
              conditional: true,
              submissionId,
              applicationNumber: submission.application_number,
              matterId,
              references,
              totalCount: references.length,
              fees,
              feeAssertion: computation.feeAssertion,
              generatedAt,
            });
          }
          const packageData: Record<string, unknown> = {
            kind: "us_ids_sb08_package",
            submissionId,
            applicationNumber: submission.application_number,
            matterId,
            references,
            totalCount: references.length,
            excludedParentReferences,
            fees,
            feeAssertion: computation.feeAssertion,
            forms,
            generatedAt,
          };
          const persisted = await persistArtifact(client, {
            tenantId: auth.tenantId,
            matterId,
            kind: "us_ids_sb08_package",
            data: packageData,
            generatedByUserId: auth.userId,
            generatedAt: at,
          });
          await client.query(
            `UPDATE patent.ids_submissions
                SET status = 'generated', counted_item_count = $2, cumulative_item_count = $3,
                    tier_fee_dollars = $4, prior_paid_dollars = $5, fee_due_dollars = $6,
                    fee_assertion_text = $7, last_generated_at = $8, updated_at = $8
              WHERE submission_id = $1`,
            [
              submissionId, computation.countedItemCount, computation.cumulativeItemCount,
              computation.tierFeeDollars, computation.priorPaidDollars, computation.feeDueDollars,
              computation.feeAssertion.text, at.toISOString(),
            ],
          );
          await recordAudit(client, {
            tenantId: auth.tenantId,
            matterId,
            actorUserId: auth.userId,
            eventType: "ids_artifacts_generated",
            subjectId: persisted.artifactId,
            details: {
              submissionId, cumulativeItemCount: computation.cumulativeItemCount,
              feeDueDollars: computation.feeDueDollars,
            },
            createdAt: at,
          });
          return reply({
            submissionId,
            matterId,
            applicationNumber: submission.application_number,
            status: "generated",
            countedItemCount: computation.countedItemCount,
            cumulativeItemCount: computation.cumulativeItemCount,
            tierFeeDollars: computation.tierFeeDollars,
            priorPaidDollars: computation.priorPaidDollars,
            feeDueDollars: computation.feeDueDollars,
            feeAssertion: computation.feeAssertion,
            forms,
            excludedParentReferences,
            artifactId: persisted.artifactId,
            artifactVersion: persisted.version,
            contentSha256: persisted.contentSha256,
            generatedAt,
          }, 201);
        });
      } catch (error) {
        return idsFailure(error, "web.ids_generate_artifacts_failed");
      }
    },

    async upsertForeignCounterpart(matterId: string, input: unknown): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      const body = isRecord(input) ? input : {};
      if (typeof body.countryCode !== "string" || !/^[A-Za-z]{2}$/.test(body.countryCode.trim())) {
        return failure(422, "Provide a two-letter country code.");
      }
      const countryCode = body.countryCode.trim().toUpperCase();
      if (typeof body.applicationNumber !== "string" || !body.applicationNumber.trim() || body.applicationNumber.trim().length > 120) {
        return failure(422, "Provide a foreign application number.");
      }
      const applicationNumber = body.applicationNumber.trim();
      if (typeof body.status !== "string" || !validCounterpartStatuses.has(body.status)) {
        return failure(422, "Provide a valid foreign application status.");
      }
      const status = body.status;
      const source = body.source === undefined ? "manual" : body.source;
      if (typeof source !== "string" || !validCounterpartSources.has(source)) {
        return failure(422, "Provide a valid counterpart source.");
      }
      const referenceId = body.referenceId === undefined || body.referenceId === null ? null : body.referenceId;
      if (referenceId !== null && !isUuid(referenceId)) return failure(422, "Provide a valid reference id.");
      const familyId = typeof body.familyId === "string" && body.familyId.trim() ? body.familyId.trim().slice(0, 200) : null;
      const publicationNumber = typeof body.publicationNumber === "string" && body.publicationNumber.trim()
        ? body.publicationNumber.trim().slice(0, 240) : null;
      const filingDate = validateIsoDate(body.filingDate);
      const publicationDate = validateIsoDate(body.publicationDate);
      const disposalDate = validateIsoDate(body.disposalDate);
      if (!filingDate.ok || !publicationDate.ok || !disposalDate.ok) {
        return failure(422, "Dates must be ISO YYYY-MM-DD values.");
      }
      if (body.active !== undefined && typeof body.active !== "boolean") return failure(422, "active must be a boolean.");
      const active = body.active !== false;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const matter = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          if (referenceId !== null) {
            const ref = await client.query(
              "SELECT reference_id FROM patent.ids_references WHERE reference_id = $1 AND matter_id = $2",
              [referenceId, matterId],
            );
            if (!ref.rows[0]) return failure(422, "The referenced Curated Reference is not in this matter's IDS Ledger.");
          }
          const saved = await client.query(
            `INSERT INTO patent.ids_foreign_counterparts
               (counterpart_id, tenant_id, matter_id, reference_id, family_id, country_code,
                application_number, publication_number, filing_date, publication_date, status,
                disposal_date, source, active, created_by_user_id, created_at, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $16)
             ON CONFLICT (tenant_id, matter_id, country_code, application_number) DO UPDATE SET
               reference_id = EXCLUDED.reference_id,
               family_id = EXCLUDED.family_id,
               publication_number = EXCLUDED.publication_number,
               filing_date = EXCLUDED.filing_date,
               publication_date = EXCLUDED.publication_date,
               status = EXCLUDED.status,
               disposal_date = EXCLUDED.disposal_date,
               source = EXCLUDED.source,
               active = EXCLUDED.active,
               updated_at = EXCLUDED.updated_at
             RETURNING counterpart_id, reference_id, family_id, country_code, application_number,
                       publication_number, filing_date, publication_date, status, disposal_date,
                       source, active, created_at, updated_at`,
            [
              randomUUID(), auth.tenantId, matterId, referenceId, familyId, countryCode,
              applicationNumber, publicationNumber, filingDate.value, publicationDate.value, status,
              disposalDate.value, source, active, auth.userId, at.toISOString(),
            ],
          );
          const invalidated = await invalidateCurrentArtifacts(
            client, auth.tenantId, matterId, "foreign_counterpart_changed", at,
          );
          await recordAudit(client, {
            tenantId: auth.tenantId,
            matterId,
            actorUserId: auth.userId,
            eventType: "ids_foreign_counterpart_upserted",
            subjectId: saved.rows[0].counterpart_id as string,
            details: { countryCode, applicationNumber, status, invalidatedArtifacts: invalidated },
            createdAt: at,
          });
          const row = saved.rows[0];
          return reply({
            counterpartId: row.counterpart_id,
            matterId,
            referenceId: row.reference_id,
            familyId: row.family_id,
            countryCode: row.country_code,
            applicationNumber: row.application_number,
            publicationNumber: row.publication_number,
            filingDate: dateOnly(row.filing_date),
            publicationDate: dateOnly(row.publication_date),
            status: row.status,
            disposalDate: dateOnly(row.disposal_date),
            source: row.source,
            active: row.active,
            invalidatedArtifacts: invalidated,
            createdAt: new Date(row.created_at).toISOString(),
            updatedAt: new Date(row.updated_at).toISOString(),
          }, 200);
        });
      } catch (error) {
        return idsFailure(error, "web.ids_upsert_counterpart_failed");
      }
    },

    async listForeignCounterparts(matterId: string): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      try {
        const rows = await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const result = await client.query(
            `SELECT counterpart_id, reference_id, family_id, country_code, application_number,
                    publication_number, filing_date, publication_date, status, disposal_date,
                    source, active, created_at, updated_at
               FROM patent.ids_foreign_counterparts
              WHERE matter_id = $1 ORDER BY country_code, application_number, counterpart_id`,
            [matterId],
          );
          return result.rows.map((row) => ({
            counterpartId: row.counterpart_id,
            matterId,
            referenceId: row.reference_id,
            familyId: row.family_id,
            countryCode: row.country_code,
            applicationNumber: row.application_number,
            publicationNumber: row.publication_number,
            filingDate: dateOnly(row.filing_date),
            publicationDate: dateOnly(row.publication_date),
            status: row.status,
            disposalDate: dateOnly(row.disposal_date),
            source: row.source,
            active: row.active,
            createdAt: new Date(row.created_at).toISOString(),
            updatedAt: new Date(row.updated_at).toISOString(),
          }));
        });
        return reply(rows, 200);
      } catch (error) {
        return idsFailure(error, "web.ids_list_counterparts_failed");
      }
    },

    async generateIndiaForm3Package(matterId: string): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const matter = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          const refsRes = await client.query(
            `SELECT reference_id, publication_number, family_id, title
               FROM patent.ids_references WHERE matter_id = $1 ORDER BY promoted_at, reference_id`,
            [matterId],
          );
          const counterpartsRes = await client.query(
            `SELECT counterpart_id, reference_id, family_id, country_code, application_number,
                    publication_number, filing_date, publication_date, status, disposal_date, source
               FROM patent.ids_foreign_counterparts
              WHERE matter_id = $1 AND active
              ORDER BY country_code, application_number, counterpart_id`,
            [matterId],
          );
          const familyRecords = counterpartsRes.rows.map((row) => ({
            counterpartId: row.counterpart_id as string,
            country: row.country_code as string,
            countryCode: row.country_code as string,
            applicationNumber: row.application_number as string,
            dateOfApplication: dateOnly(row.filing_date),
            status: row.status as string,
            publicationNumber: (row.publication_number as string | null) ?? null,
            dateOfPublication: dateOnly(row.publication_date),
            dateOfDisposal: dateOnly(row.disposal_date),
            familyId: (row.family_id as string | null) ?? null,
            referenceId: (row.reference_id as string | null) ?? null,
            source: row.source as string,
          }));
          const curatedReferences = refsRes.rows.map((row) => ({
            referenceId: row.reference_id as string,
            publicationNumber: row.publication_number as string,
            familyId: (row.family_id as string | null) ?? null,
            title: row.title as string,
          }));
          const generatedAt = at.toISOString();
          const data: Record<string, unknown> = {
            kind: "india_form3_package",
            form: "Form 3",
            formTitle: "Statement regarding foreign applications filed in respect of the same or substantially same invention",
            citation: form3Citation,
            matterId,
            generatedAt,
            familyRecords,
            counterparts: familyRecords,
            curatedReferences,
            referenceCount: curatedReferences.length,
            counterpartCount: familyRecords.length,
          };
          const persisted = await persistArtifact(client, {
            tenantId: auth.tenantId,
            matterId,
            kind: "india_form3_package",
            data,
            generatedByUserId: auth.userId,
            generatedAt: at,
          });
          await recordAudit(client, {
            tenantId: auth.tenantId,
            matterId,
            actorUserId: auth.userId,
            eventType: "india_form3_package_generated",
            subjectId: persisted.artifactId,
            details: { counterpartCount: familyRecords.length, referenceCount: curatedReferences.length },
            createdAt: at,
          });
          return reply({
            artifactId: persisted.artifactId,
            artifactVersion: persisted.version,
            contentSha256: persisted.contentSha256,
            matterId,
            form: "Form 3",
            citation: form3Citation,
            generatedAt,
            familyRecords,
            counterparts: familyRecords,
            curatedReferences,
            counterpartCount: familyRecords.length,
          }, 201);
        });
      } catch (error) {
        return idsFailure(error, "web.ids_generate_form3_failed");
      }
    },

    async ingestEphemeralReviewOutput(matterId: string, input: unknown): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      const body = isRecord(input) ? input : {};
      if (body.kind !== "adversarial_critique" && body.kind !== "fto") {
        return failure(422, "Provide an adversarial_critique or fto output kind.");
      }
      const kind = body.kind;
      if (typeof body.prose !== "string" || !body.prose.trim() || body.prose.length > 500_000) {
        return failure(422, "Provide synthetic critique or FTO prose within 500,000 characters.");
      }
      const prose = body.prose;
      const identifiers = extractPriorArtIdentifiers(prose, body.priorArtIdentifiers);
      const at = now();
      const purgeAfter = new Date(at.getTime() + ephemeralProseTtlDays * 24 * 3600 * 1000);
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const matter = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          const outputId = randomUUID();
          await client.query(
            `INSERT INTO patent.ephemeral_review_outputs
               (output_id, tenant_id, matter_id, kind, created_by_user_id, prose, prose_sha256,
                created_at, purge_after)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)`,
            [
              outputId, auth.tenantId, matterId, kind, auth.userId, prose, sha256(prose),
              at.toISOString(), purgeAfter.toISOString(),
            ],
          );
          const queueRows: Array<{ queueId: string; identifier: string; normalizedIdentifier: string; status: string }> = [];
          for (const identifier of identifiers) {
            const normalized = normalizePriorArtIdentifier(identifier);
            const inserted = await client.query<{ queue_id: string }>(
              `INSERT INTO patent.ids_prior_art_review_queue
                 (queue_id, tenant_id, matter_id, identifier, normalized_identifier, source_kind,
                  source_output_id, status, created_at, updated_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending_review', $8, $8)
               ON CONFLICT (tenant_id, matter_id, normalized_identifier) DO NOTHING
               RETURNING queue_id`,
              [
                randomUUID(), auth.tenantId, matterId, identifier, normalized,
                kind, outputId, at.toISOString(),
              ],
            );
            if (inserted.rows[0]) {
              queueRows.push({ queueId: inserted.rows[0].queue_id, identifier, normalizedIdentifier: normalized, status: "pending_review" });
            } else {
              const existing = await client.query<{ queue_id: string; identifier: string; status: string }>(
                `SELECT queue_id, identifier, status FROM patent.ids_prior_art_review_queue
                  WHERE tenant_id = $1 AND matter_id = $2 AND normalized_identifier = $3`,
                [auth.tenantId, matterId, normalized],
              );
              const row = existing.rows[0];
              if (row) {
                queueRows.push({ queueId: row.queue_id, identifier: row.identifier, normalizedIdentifier: normalized, status: row.status });
              }
            }
          }
          return reply({
            outputId,
            matterId,
            kind,
            createdAt: at.toISOString(),
            purgeAfter: purgeAfter.toISOString(),
            extractedIdentifiers: identifiers,
            reviewQueue: queueRows,
          }, 201);
        });
      } catch (error) {
        return idsFailure(error, "web.ids_ingest_ephemeral_output_failed");
      }
    },

    async purgeExpiredEphemeralOutputs(matterId?: string): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (matterId !== undefined && !isUuid(matterId)) return failure(404, "Matter not found.");
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          if (matterId) {
            const matter = await client.query<{ writable: boolean }>(
              `SELECT patent.can_write_matter(tenant_id, matter_id) AS writable FROM patent.matters WHERE matter_id = $1`,
              [matterId],
            );
            if (!matter.rows[0]) return failure(404, "Matter not found.");
            if (!matter.rows[0].writable) return failure(403, "You do not have permission to purge this matter.");
          }
          const due = await client.query<{ output_id: string; prose: string; matter_id: string }>(
            `SELECT output_id, prose, matter_id
               FROM patent.ephemeral_review_outputs
              WHERE purged_at IS NULL AND purge_after <= $1 AND ($2::uuid IS NULL OR matter_id = $2)
              ORDER BY created_at, output_id`,
            [at.toISOString(), matterId ?? null],
          );
          let purged = 0;
          let skippedHeld = 0;
          const extracted = new Set<string>();
          for (const output of due.rows) {
            const identifiers = extractPriorArtIdentifiers(output.prose);
            const result = await client.query<{ purged: boolean }>(
              "SELECT patent.complete_ephemeral_purge($1, $2, $3) AS purged",
              [output.output_id, JSON.stringify(identifiers), at.toISOString()],
            );
            if (result.rows[0]?.purged) {
              purged += 1;
              for (const identifier of identifiers) extracted.add(identifier);
            } else skippedHeld += 1;
          }
          return reply({
            purged,
            skippedHeld,
            extractedIdentifiers: [...extracted].sort(),
            at: at.toISOString(),
          }, 200);
        });
      } catch (error) {
        return idsFailure(error, "web.ids_purge_ephemeral_failed");
      }
    },

    async listPriorArtReviewQueue(matterId: string): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      try {
        const rows = await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const result = await client.query(
            `SELECT queue_id, identifier, normalized_identifier, source_kind, source_output_id,
                    status, created_at, updated_at
               FROM patent.ids_prior_art_review_queue
              WHERE matter_id = $1 ORDER BY created_at, normalized_identifier`,
            [matterId],
          );
          return result.rows.map((row) => ({
            queueId: row.queue_id,
            matterId,
            identifier: row.identifier,
            normalizedIdentifier: row.normalized_identifier,
            sourceKind: row.source_kind,
            sourceOutputId: row.source_output_id,
            status: row.status,
            createdAt: new Date(row.created_at).toISOString(),
            updatedAt: new Date(row.updated_at).toISOString(),
          }));
        });
        return reply(rows, 200);
      } catch (error) {
        return idsFailure(error, "web.ids_list_review_queue_failed");
      }
    },

    async getEphemeralOutputs(matterId: string): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      try {
        const rows = await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const result = await client.query(
            `SELECT output_id, kind, prose, created_at, purge_after, purged_at
               FROM patent.ephemeral_review_outputs
              WHERE matter_id = $1 ORDER BY created_at, output_id`,
            [matterId],
          );
          return result.rows.map((row) => ({
            outputId: row.output_id,
            matterId,
            kind: row.kind,
            prose: row.prose,
            createdAt: new Date(row.created_at).toISOString(),
            purgeAfter: new Date(row.purge_after).toISOString(),
            purgedAt: row.purged_at ? new Date(row.purged_at).toISOString() : null,
          }));
        });
        return reply(rows, 200);
      } catch (error) {
        return idsFailure(error, "web.ids_get_ephemeral_outputs_failed");
      }
    },

    async listArtifacts(matterId: string): Promise<Response> {
      const auth = await actorForMatter(matterId);
      if ("denied" in auth) return auth.denied;
      try {
        const rows = await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          const result = await client.query(
            `SELECT artifact_id, kind, version, data, content_sha256, status, generated_by_user_id,
                    generated_at, invalidated_at, invalidation_reason
               FROM patent.filing_package_artifacts
              WHERE matter_id = $1 ORDER BY kind, version`,
            [matterId],
          );
          return result.rows.map((row) => ({
            artifactId: row.artifact_id,
            matterId,
            kind: row.kind,
            version: row.version,
            data: row.data,
            contentSha256: row.content_sha256,
            status: row.status,
            generatedByUserId: row.generated_by_user_id,
            generatedAt: new Date(row.generated_at).toISOString(),
            invalidatedAt: row.invalidated_at ? new Date(row.invalidated_at).toISOString() : null,
            invalidationReason: row.invalidation_reason,
          }));
        });
        return reply(rows, 200);
      } catch (error) {
        return idsFailure(error, "web.ids_list_artifacts_failed");
      }
    },
  };
}

// Re-exported for deterministic tests and callers that want canonical forms.
export { normalizeFamilyId, normalizePublicationNumber };
