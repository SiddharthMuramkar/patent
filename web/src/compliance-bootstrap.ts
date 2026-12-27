import type { Pool } from "pg";
import type { ReadIdentity } from "./access";
import {
  failure,
  isNonEmptyText,
  provisionContext,
  reply,
  withTenantContext,
} from "./tenancy";

export const complianceBootstrapVersion = "2026-01";
export const complianceBootstrapEffectiveAt = "2026-01-01T00:00:00Z";
export const complianceBootstrapExpiresAt = "2027-12-31T23:59:59Z";
export const securityContactEmail = "security@patent-studio.example";

export const complianceDocumentKeys = [
  "terms",
  "privacy",
  "dpa",
  "subprocessors",
  "security",
  "upl",
  "security_contact",
] as const;
export type ComplianceDocumentKey = (typeof complianceDocumentKeys)[number];

export type ComplianceSection = { heading: string; body: string };

export type ComplianceDocument = {
  key: ComplianceDocumentKey;
  version: string;
  title: string;
  path: string;
  summary: string;
  effectiveAt: string;
  expiresAt: string;
  sections: ComplianceSection[];
  subprocessors?: Array<{ name: string; purpose: string; region: string }>;
  contact?: string;
};

export const complianceSubprocessors = [
  { name: "Vercel", purpose: "Web hosting (US regions)", region: "US" },
  { name: "Neon", purpose: "PostgreSQL data plane (US regions)", region: "US" },
  { name: "Render", purpose: "Persistent worker runtime (US region)", region: "US" },
  { name: "WorkOS", purpose: "Authentication and organization directory", region: "US" },
  {
    name: "Vercel AI Gateway",
    purpose: "US Audited ZDR model routing (synthetic-only until real-data unlock)",
    region: "US",
  },
];

export const complianceBootstrapDocuments: Record<ComplianceDocumentKey, ComplianceDocument> = {
  terms: {
    key: "terms",
    version: complianceBootstrapVersion,
    title: "Terms of Service",
    path: "/legal/terms",
    summary:
      "Public Phase 1 Terms of Service including UPL/no-privilege disclosures and the no-autonomous-filing boundary.",
    effectiveAt: complianceBootstrapEffectiveAt,
    expiresAt: complianceBootstrapExpiresAt,
    sections: [
      {
        heading: "Software tools, not legal advice",
        body:
          "Patent Studio provides drafting software tools only. It is not a law firm and does not provide legal advice, legal representation, or patentability, validity, or non-infringement opinions.",
      },
      {
        heading: "No privilege for unrepresented users",
        body:
          "Use by an unrepresented inventor does not create attorney-client privilege. US: 35 U.S.C. §33, 37 CFR §11.18(b), and ABA Formal Opinion 512. India: Patents Act §§129/132.",
      },
      {
        heading: "Human signature and filing boundary",
        body:
          "Every signature field stays blank. Patent Studio hard-blocks auto-generated slash-delimited S-signatures, DSC/e-Sign insertion, and automated office submission. A human personally signs and files.",
      },
      {
        heading: "Synthetic-only Phase 1",
        body:
          "Real invention material remains disabled until the fail-closed real-data unlock gate is satisfied by active compliance bootstrap records, a passing live US Audited ZDR catalog verification, and passing Pydantic Evals T0/T1/T2 release-gate records.",
      },
    ],
  },
  privacy: {
    key: "privacy",
    version: complianceBootstrapVersion,
    title: "Privacy Policy",
    path: "/legal/privacy",
    summary: "Phase 1 Privacy Policy with US-only processing and ZDR-only model routing disclosures.",
    effectiveAt: complianceBootstrapEffectiveAt,
    expiresAt: complianceBootstrapExpiresAt,
    sections: [
      {
        heading: "US-only processing",
        body:
          "Phase 1 processes and stores invention disclosures, uploads, and drafting content in the United States only. Non-US residents receive an explicit cross-border disclosure before upload.",
      },
      {
        heading: "Zero Data Retention",
        body:
          "Model routing uses only US Audited Zero Data Retention endpoints with has_zdr=true, zeroDataRetention, disallowPromptTraining, and US inference regions. Any model with has_zdr=false is hard-blocked before a request is sent.",
      },
      {
        heading: "Retention and deletion",
        body:
          "Matter artifacts are retained until deletion. Retention windows, Litigation Hold, and Split-Key Crypto-Erasure apply as described in the DPA and security note.",
      },
    ],
  },
  dpa: {
    key: "dpa",
    version: complianceBootstrapVersion,
    title: "Data Processing Addendum",
    path: "/legal/dpa",
    summary: "Mode B processor DPA with ABA Formal Opinion 512 client-authority terms.",
    effectiveAt: complianceBootstrapEffectiveAt,
    expiresAt: complianceBootstrapExpiresAt,
    sections: [
      {
        heading: "Processor role",
        body:
          "In Mode B, the firm acts as controller and warrants client authority; Patent Studio acts as a data processor.",
      },
      {
        heading: "ABA Formal Opinion 512",
        body:
          "Consistent with ABA Formal Opinion 512, the firm confirms informed client consent covering AI assistance, human verification, zero data retention expectations, and supervision.",
      },
      {
        heading: "Subprocessors",
        body:
          "A current subprocessor list is published and versioned; material changes receive 30-day notice before onboarding.",
      },
    ],
  },
  subprocessors: {
    key: "subprocessors",
    version: complianceBootstrapVersion,
    title: "Subprocessor List",
    path: "/legal/subprocessors",
    summary: "Versioned Phase 1 subprocessor inventory with US-only hosting and ZDR inference.",
    effectiveAt: complianceBootstrapEffectiveAt,
    expiresAt: complianceBootstrapExpiresAt,
    sections: [
      {
        heading: "Phase 1 subprocessors",
        body:
          "All Phase 1 subprocessors run in US regions. No Chinese, non-US-metadata, or has_zdr=false inference route is permitted. Material changes receive 30-day customer notice.",
      },
    ],
    subprocessors: complianceSubprocessors,
  },
  security: {
    key: "security",
    version: complianceBootstrapVersion,
    title: "US-only ZDR and Security Note",
    path: "/legal/security",
    summary:
      "Security note covering US-only residency, Audited ZDR catalog verification, has_zdr=false blocking, content-free telemetry, and security contact.",
    effectiveAt: complianceBootstrapEffectiveAt,
    expiresAt: complianceBootstrapExpiresAt,
    sections: [
      {
        heading: "US-only residency",
        body:
          "Phase 1 runs in US regions only. Unsupported jurisdiction or non-US inference routes fail closed with zero fallback.",
      },
      {
        heading: "US Audited ZDR catalog verification",
        body:
          "Live catalog checks verify Standard Audited ZDR headers and hard-block any model with has_zdr=false before any request is sent.",
      },
      {
        heading: "Content-free telemetry",
        body:
          "Content-free telemetry: Logfire/OTel instrumentation sets include_content=False and include_binary_content=False; pgaudit uses log_parameter=off. Audit events carry codes, IDs, hashes, and counts only.",
      },
      {
        heading: "Security contact",
        body: `Report vulnerabilities or incidents to ${securityContactEmail}. Do not include customer invention content in reports.`,
      },
    ],
    contact: securityContactEmail,
  },
  upl: {
    key: "upl",
    version: complianceBootstrapVersion,
    title: "UPL and No-Privilege Disclosures",
    path: "/legal/terms#upl",
    summary: "Version-pinned unauthorized-practice-of-law and no-privilege click-through disclosures.",
    effectiveAt: complianceBootstrapEffectiveAt,
    expiresAt: complianceBootstrapExpiresAt,
    sections: [
      {
        heading: "United States",
        body:
          "Patent Studio is software only, not a law firm. No attorney-client privilege is created for unrepresented users. Citations: 35 U.S.C. §33, 37 CFR §11.18(b), ABA Formal Opinion 512. Legal-risk soft-tier waivers require a jurisdiction-matched Verified Practitioner.",
      },
      {
        heading: "India",
        body:
          "Unregistered individuals and bodies corporate must not hold out as patent agents. Citations: Patents Act §§129/132. The platform provides drafting tools only; a registered agent or the applicant signs and files.",
      },
    ],
  },
  security_contact: {
    key: "security_contact",
    version: complianceBootstrapVersion,
    title: "Security Contact",
    path: "/legal/security#contact",
    summary: "Public security reporting contact and safe-harbor acknowledgement.",
    effectiveAt: complianceBootstrapEffectiveAt,
    expiresAt: complianceBootstrapExpiresAt,
    sections: [
      {
        heading: "Report a vulnerability or incident",
        body: `Report suspected vulnerabilities or data incidents to ${securityContactEmail}. Do not include customer invention content in reports.`,
      },
    ],
    contact: securityContactEmail,
  },
};

export type ComplianceRecordRow = {
  record_key: ComplianceDocumentKey;
  version: string;
  doc_type: ComplianceDocumentKey;
  title: string;
  summary: string;
  path: string;
  content: Record<string, unknown>;
  effective_at: string | Date;
  expires_at: string | Date | null;
  active: boolean;
};

export type ComplianceRecordView = {
  recordKey: ComplianceDocumentKey;
  version: string;
  docType: ComplianceDocumentKey;
  title: string;
  summary: string;
  path: string;
  effectiveAt: string;
  expiresAt: string | null;
  active: boolean;
  expired: boolean;
};

export function evaluateComplianceBootstrap(
  records: ComplianceRecordView[],
  now: Date,
): { passed: boolean; reasons: string[]; current: Record<string, ComplianceRecordView> } {
  const reasons: string[] = [];
  const current: Record<string, ComplianceRecordView> = {};
  for (const key of complianceDocumentKeys) {
    const candidates = records
      .filter((record) => record.recordKey === key && record.active && new Date(record.effectiveAt) <= now)
      .sort((a, b) => new Date(b.effectiveAt).getTime() - new Date(a.effectiveAt).getTime() || b.version.localeCompare(a.version));
    const chosen = candidates[0];
    if (!chosen) {
      reasons.push(`compliance_record_missing:${key}`);
      continue;
    }
    if (chosen.expiresAt !== null && new Date(chosen.expiresAt) <= now) {
      reasons.push(`compliance_record_expired:${key}`);
      continue;
    }
    current[key] = chosen;
  }
  return { passed: reasons.length === 0, reasons, current };
}

function iso(value: string | Date | null): string | null {
  if (value === null) return null;
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}

function mapRecord(row: ComplianceRecordRow, now: Date): ComplianceRecordView {
  const expiresAt = iso(row.expires_at);
  return {
    recordKey: row.record_key,
    version: row.version,
    docType: row.doc_type,
    title: row.title,
    summary: row.summary,
    path: row.path,
    effectiveAt: iso(row.effective_at) as string,
    expiresAt,
    active: row.active,
    expired: expiresAt !== null && new Date(expiresAt) <= now,
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isComplianceKey(value: unknown): value is ComplianceDocumentKey {
  return typeof value === "string" && (complianceDocumentKeys as readonly string[]).includes(value);
}

const errorMap: Record<string, [number, string]> = {
  invalid_compliance_version: [422, "Use a current active compliance bootstrap version."],
  compliance_record_expired: [422, "That compliance bootstrap version has expired."],
  tenant_context_required: [401, "Sign in to continue."],
  forbidden: [403, "You do not have permission for this action."],
};

function sqlFailure(error: unknown, label: string): Response {
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  const mapped = errorMap[message];
  if (mapped) return failure(mapped[0], mapped[1]);
  process.stderr.write(`${label}\n`);
  return failure(503, "Compliance bootstrap is temporarily unavailable.");
}

export type ComplianceBootstrapOptions = { now?: () => Date };

export function makeComplianceBootstrapOperations(pool: Pool, readIdentity: ReadIdentity, options: ComplianceBootstrapOptions = {}) {
  const now = options.now ?? (() => new Date());

  async function actorContext() {
    let identity;
    try {
      identity = await readIdentity();
    } catch {
      return { ok: false as const, response: failure(503, "Compliance bootstrap is temporarily unavailable.") };
    }
    if (!identity) return { ok: false as const, response: failure(401, "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true) return { ok: false as const, response: failure(403, "Verify your email to continue.") };
    if (typeof identity.id !== "string" || identity.id.trim().length === 0) {
      return { ok: false as const, response: failure(403, "Verify your email to continue.") };
    }
    try {
      const context = await provisionContext(pool, { ...identity, id: identity.id }, now());
      return { ok: true as const, context };
    } catch (error) {
      return { ok: false as const, response: sqlFailure(error, "web.compliance_bootstrap_provision_failed") };
    }
  }

  async function readRecords(currentNow: Date): Promise<ComplianceRecordRow[]> {
    const result = await pool.query<ComplianceRecordRow>(
      `SELECT record_key, version, doc_type, title, summary, path, content, effective_at, expires_at, active
         FROM patent.compliance_bootstrap_records
        WHERE active
        ORDER BY record_key, version`,
    );
    return result.rows.filter((row) => new Date(row.effective_at) <= currentNow);
  }

  return {
    async publicRecords(): Promise<Response> {
      const at = now();
      try {
        const rows = await readRecords(at);
        const evaluation = evaluateComplianceBootstrap(rows.map((row) => mapRecord(row, at)), at);
        return reply(
          {
            version: complianceBootstrapVersion,
            effectiveAt: complianceBootstrapEffectiveAt,
            expiresAt: complianceBootstrapExpiresAt,
            records: rows.map((row) => mapRecord(row, at)),
            requiredKeys: [...complianceDocumentKeys],
            complete: evaluation.passed,
            reasons: evaluation.reasons,
          },
          200,
        );
      } catch (error) {
        return sqlFailure(error, "web.compliance_bootstrap_public_failed");
      }
    },

    async status(): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      const { context } = actor;
      const at = now();
      try {
        const records = await readRecords(at);
        const evaluation = evaluateComplianceBootstrap(records.map((row) => mapRecord(row, at)), at);
        const acceptances = await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const result = await client.query<{
            record_key: string;
            record_version: string;
            accepted_at: string | Date;
          }>(
            `SELECT record_key, record_version, accepted_at
               FROM patent.compliance_bootstrap_acceptances
              WHERE tenant_id = $1 AND user_id = $2
              ORDER BY accepted_at DESC`,
            [context.tenantId, context.userId],
          );
          return result.rows;
        });
        const acceptedKeys: Record<string, string> = {};
        for (const acceptance of acceptances) {
          const currentRecord = evaluation.current[acceptance.record_key];
          if (currentRecord && currentRecord.version === acceptance.record_version && !acceptedKeys[acceptance.record_key]) {
            acceptedKeys[acceptance.record_key] = iso(acceptance.accepted_at) as string;
          }
        }
        const pending = complianceDocumentKeys.filter((key) => !(key in acceptedKeys));
        return reply(
          {
            version: complianceBootstrapVersion,
            records: records.map((row) => mapRecord(row, at)),
            requiredKeys: [...complianceDocumentKeys],
            accepted: acceptedKeys,
            pending,
            allAccepted: evaluation.passed && pending.length === 0,
            complete: evaluation.passed,
            reasons: evaluation.reasons,
            versionPinned: true,
          },
          200,
        );
      } catch (error) {
        return sqlFailure(error, "web.compliance_bootstrap_status_failed");
      }
    },

    async accept(input: unknown): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      const { context } = actor;
      const body = isRecord(input) ? input : {};
      if (!isComplianceKey(body.recordKey)) return failure(422, "Provide a valid compliance bootstrap record key.");
      if (!isNonEmptyText(body.version, 80)) return failure(422, "Provide the version being accepted.");
      if (body.attestation !== undefined && !isRecord(body.attestation)) {
        return failure(422, "Attestation must be an object.");
      }
      const recordKey = body.recordKey;
      const version = body.version;
      const attestation = isRecord(body.attestation) ? body.attestation : {};
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const currentResult = await client.query<{ version: string; expires_at: string | Date | null }>(
            `SELECT version, expires_at FROM patent.compliance_bootstrap_records
              WHERE record_key = $1 AND active AND effective_at <= $2
              ORDER BY effective_at DESC, version DESC LIMIT 1`,
            [recordKey, at.toISOString()],
          );
          const current = currentResult.rows[0];
          if (!current) return failure(422, "That compliance bootstrap record is not active.");
          if (current.expires_at !== null && new Date(current.expires_at) <= at) {
            return failure(422, "That compliance bootstrap version has expired.");
          }
          if (current.version !== version) return failure(422, "Use the current compliance bootstrap version.");
          const accepted = await client.query<{ acceptance_id: string; doc_type: string }>(
            "SELECT acceptance_id, doc_type FROM patent.accept_compliance_bootstrap($1, $2, $3, $4)",
            [recordKey, version, JSON.stringify(attestation), at.toISOString()],
          );
          const row = accepted.rows[0];
          if (!row) return failure(503, "Compliance bootstrap is temporarily unavailable.");
          return reply(
            {
              acceptanceId: row.acceptance_id,
              recordKey,
              docType: row.doc_type,
              version,
              acceptedAt: at.toISOString(),
              versionPinned: true,
            },
            201,
          );
        });
      } catch (error) {
        return sqlFailure(error, "web.compliance_bootstrap_accept_failed");
      }
    },

    async acceptAll(input: unknown): Promise<Response> {
      const actor = await actorContext();
      if (!actor.ok) return actor.response;
      const { context } = actor;
      const body = isRecord(input) ? input : {};
      if (!isNonEmptyText(body.version, 80)) return failure(422, "Provide the version being accepted.");
      const version = body.version;
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: context.tenantId, userId: context.userId, now: at }, async (client) => {
          const recordsResult = await client.query<{ record_key: ComplianceDocumentKey; version: string; doc_type: string; expires_at: string | Date | null }>(
            `SELECT record_key, version, doc_type, expires_at
               FROM patent.compliance_bootstrap_records
              WHERE active AND effective_at <= $1 AND version = $2
              ORDER BY record_key`,
            [at.toISOString(), version],
          );
          const byKey = new Map(recordsResult.rows.map((row) => [row.record_key, row]));
          for (const key of complianceDocumentKeys) {
            const record = byKey.get(key);
            if (!record) return failure(422, `Missing active compliance bootstrap record for ${key} at version ${version}.`);
            if (record.expires_at !== null && new Date(record.expires_at) <= at) {
              return failure(422, `Compliance bootstrap record ${key} has expired.`);
            }
          }
          const acceptances: Array<{ acceptanceId: string; recordKey: string; docType: string; version: string }> = [];
          for (const key of complianceDocumentKeys) {
            const accepted = await client.query<{ acceptance_id: string; doc_type: string }>(
              "SELECT acceptance_id, doc_type FROM patent.accept_compliance_bootstrap($1, $2, $3, $4)",
              [key, version, JSON.stringify({ acceptedAll: true }), at.toISOString()],
            );
            const row = accepted.rows[0];
            if (!row) return failure(503, "Compliance bootstrap is temporarily unavailable.");
            acceptances.push({ acceptanceId: row.acceptance_id, recordKey: key, docType: row.doc_type, version });
          }
          return reply({ version, acceptances, acceptedAt: at.toISOString(), versionPinned: true }, 201);
        });
      } catch (error) {
        return sqlFailure(error, "web.compliance_bootstrap_accept_all_failed");
      }
    },
  };
}
