import { createHash, createHmac, randomUUID, timingSafeEqual } from "node:crypto";
import { Pool, type PoolClient } from "pg";
import type { ReadIdentity, UserIdentity } from "./access";
import { isLocalDevAllowed } from "./api-guard";
import { makeCryptoOperations } from "./crypto";
import { failure, isUuid, provisionContext, recordAudit, reply, withTenantContext } from "./tenancy";

export const searchSandboxScope = "search_sandbox" as const;
export const rawHitTtlDays = 90;
export const scrubberVersion = "search-scrubber-v1";
export const modeAApprovalTtlMs = 60 * 60 * 1000;
export const searchSessionTtlSeconds = 4 * 60 * 60;

export const searchEndpoints = {
  usptoOdpSearch: "https://api.uspto.gov/api/v1/patent/applications/search",
  usptoOdpEnrichedCitations:
    "https://api.uspto.gov/api/v1/patent/oa/enriched_cited_reference_metadata/v3/records",
  googlePatentsBigQuery:
    "https://bigquery.googleapis.com/bigquery/v2/projects/patents-public-data/queries",
  epoOpsSearch: "https://ops.epo.org/3.2/rest-services/published-data/search",
  euParallelSearch: "https://eu.parallel.ai/v1/search",
  euParallelExtract: "https://eu.parallel.ai/v1/extract",
} as const;

export const parallelPaygHost = "api.parallel.ai" as const;
export const parallelEuHost = "eu.parallel.ai" as const;
export const inpassManualUrl = "https://iprsearch.ipindia.gov.in/PublicSearch/" as const;

export const providerPolicies = {
  uspto_odp: {
    residency: "US",
    endpoints: [searchEndpoints.usptoOdpSearch, searchEndpoints.usptoOdpEnrichedCitations],
    modes: [] as string[],
  },
  google_patents_bigquery: {
    residency: "US",
    endpoints: [searchEndpoints.googlePatentsBigQuery],
    modes: [] as string[],
  },
  epo_ops: {
    residency: "EU",
    endpoints: [searchEndpoints.epoOpsSearch],
    modes: [] as string[],
  },
  eu_parallel_search: {
    residency: "EU",
    endpoints: [searchEndpoints.euParallelSearch],
    modes: ["turbo", "fast", "basic"],
  },
  eu_parallel_extract: {
    residency: "EU",
    endpoints: [searchEndpoints.euParallelExtract],
    modes: ["fast"],
  },
} as const;

export type SearchProvider = keyof typeof providerPolicies;
export type ScrubbedSearchPayload = {
  keywords: string[];
  cpc: string[];
  ipc: string[];
  publicTerms: string[];
};
export type ScrubRejectionCode =
  | "invalid_input"
  | "unsupported_field"
  | "claim_text"
  | "inventor_or_company_name"
  | "pii"
  | "codename"
  | "unpublished_parameter"
  | "invalid_keyword"
  | "invalid_cpc"
  | "invalid_ipc"
  | "empty_query";
export type ScrubResult =
  | { ok: true; payload: ScrubbedSearchPayload; payloadSha256: string }
  | { ok: false; code: ScrubRejectionCode; reason: string };

const allowedAcronyms = new Set([
  "NIST", "IEEE", "ISO", "ASTM", "ANSI", "USPTO", "EPO", "WIPO", "PCT", "CRISPR",
  "DNA", "RNA", "AI", "ML", "CPU", "GPU", "USB", "PCI", "LTE", "5G", "HTTP", "TCP",
  "IP", "UV", "LED", "OLED", "LCD", "SOC", "IOT", "API", "SDK", "RF", "MEMS", "CMOS",
]);

const companySuffix = /\b(?:inc|llc|l\.l\.c|ltd|limited|corp|corporation|gmbh|ag|sa|s\.a|bv|b\.v|plc|pvt|private\s+limited|co|company)\b\.?/i;
const roleMarker = /\b(?:inventor|assignee|applicant|attorney|agent|counsel|author|customer|client|employee)\s*[:]/i;
const honorific = /\b(?:mr|mrs|ms|dr|prof)\.?\s+[\p{L}]/iu;
const claimMarkers = [
  /\bclaim\s*(?:no\.?\s*)?\d+\b/i,
  /\bwherein\b/i,
  /\bcomprising\b/i,
  /\bconsisting\s+(?:essentially\s+)?of\b/i,
  /\bthereof\b/i,
  /\baccording\s+to\s+claim\b/i,
  /\bthe\s+invention\b/i,
  /\bembodiment\b/i,
  /\bfigure\s+\d+\b/i,
  /\b(?:a|an)\s+(?:method|system|apparatus|device)\b/i,
];
const piiPatterns = [
  /[\p{L}\p{N}._%+-]+@[\p{L}\p{N}.-]+\.[\p{L}]{2,}/iu,
  /\b\d{3}-\d{2}-\d{4}\b/,
  /(?:\+?\d[\d\s().-]{8,}\d)/,
  /\b\d+\s+[\p{L}]+\s+(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd)\b/iu,
  /\b\d{1,3}(?:\.\d{1,3}){3}\b/,
  /\b\d{5}(?:-\d{4})?\b/,
];
const codenameMarkers = [
  /\b(?:project|codename|code\s*name|programme|program|initiative|operation)\s+[\p{L}\p{N}][\p{L}\p{N}-]*/iu,
  /\b(?:internal|confidential|proprietary|unpublished|secret|draft|preliminary|prototype|experimental)\b/i,
  /(?:^|\s)(?:prj|proj|int|code|cn|op|sec)-[a-z0-9]+(?:\s|$)/i,
];
const parameterPatterns = [
  /\b\d+\.\d+\b/,
  /\b\d+(?:\.\d+)?\s*(?:%|°[cfk]|deg(?:rees)?\s*[cf]?|mm|cm|nm|µm|um|km|m|ms|µs|us|s|min|hz|khz|mhz|ghz|w|kw|mw|v|mv|a|ma|bar|kpa|mpa|pa|psi|rpm|l|ml|kg|g|mg|n·m)\b/i,
  /(?:<=|>=|=>|[<>]=?|=)/,
  /\b(?:threshold|parameter|setpoint|tunable|calibrated)\b.*\d/i,
  /\b(?:approximately|about|at\s+least|at\s+most)\s+\d/i,
  /\b\d+\s*-\s*\d+\b/,
];
const forbiddenChars = /[^\p{L}\p{N}\s'-]/u;

function reject(code: ScrubRejectionCode, reason: string): ScrubResult {
  return { ok: false, code, reason };
}

export function normalizePublicationNumber(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/g, "");
}

export function normalizeFamilyId(value: string | null | undefined): string | null {
  if (value === null || value === undefined) return null;
  const normalized = value.toLowerCase().replace(/[^a-z0-9]/g, "");
  return normalized.length > 0 ? normalized : null;
}

export function canonicalScrubbedPayload(payload: ScrubbedSearchPayload): string {
  return JSON.stringify({
    keywords: [...payload.keywords].sort(),
    cpc: [...payload.cpc].sort(),
    ipc: [...payload.ipc].sort(),
    publicTerms: [...payload.publicTerms].sort(),
  });
}

export function scrubbedPayloadSha256(payload: ScrubbedSearchPayload): string {
  return createHash("sha256").update(canonicalScrubbedPayload(payload)).digest("hex");
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function rejectForField(key: string): ScrubResult | null {
  const lower = key.toLowerCase();
  if (/claim/.test(lower)) return reject("claim_text", "Claim text is not allowed in an outbound search query.");
  if (/inventor|assignee|company|person|name/.test(lower)) {
    return reject("inventor_or_company_name", "Inventor and company names are not allowed in an outbound search query.");
  }
  if (/pii|email|phone|ssn|address/.test(lower)) {
    return reject("pii", "Personal data is not allowed in an outbound search query.");
  }
  if (/codename|project|secret/.test(lower)) {
    return reject("codename", "Project codenames are not allowed in an outbound search query.");
  }
  if (/param|threshold|measurement|metric/.test(lower)) {
    return reject("unpublished_parameter", "Unpublished parameters are not allowed in an outbound search query.");
  }
  return null;
}

function validateTerm(raw: string, kind: "keyword" | "publicTerm"): { ok: true; value: string } | ScrubResult {
  if (raw.length === 0 || raw.length > 120) {
    return reject("invalid_keyword", "Each search term must be 1-120 characters.");
  }
  if (!raw.isWellFormed() || /[\u0000-\u001f\u007f-\u009f\u2028-\u202e\u2066-\u2069]/u.test(raw)) {
    return reject("invalid_keyword", "Control or bidirectional characters are not allowed.");
  }
  const trimmed = raw.trim().replace(/\s+/g, " ");
  if (trimmed.length === 0) return reject("empty_query", "Search terms cannot be blank.");
  if (trimmed.split(" ").length > 14) {
    return reject("claim_text", "Long prose or claim language is not allowed.");
  }
  if (claimMarkers.some((pattern) => pattern.test(trimmed))) {
    return reject("claim_text", "Claim language is not allowed in an outbound search query.");
  }
  if (companySuffix.test(trimmed) || roleMarker.test(trimmed) || honorific.test(trimmed)) {
    return reject("inventor_or_company_name", "Inventor and company names are not allowed in an outbound search query.");
  }
  if (piiPatterns.some((pattern) => pattern.test(trimmed))) {
    return reject("pii", "Personal data is not allowed in an outbound search query.");
  }
  if (codenameMarkers.some((pattern) => pattern.test(trimmed))) {
    return reject("codename", "Project codenames are not allowed in an outbound search query.");
  }
  if (parameterPatterns.some((pattern) => pattern.test(trimmed))) {
    return reject("unpublished_parameter", "Unpublished parameters are not allowed in an outbound search query.");
  }
  if (/[.;:\n\r]/.test(trimmed)) {
    return reject("claim_text", "Sentence or claim punctuation is not allowed.");
  }
  if (forbiddenChars.test(trimmed)) {
    return reject("invalid_keyword", "Only generic words, spaces, apostrophes and hyphens are permitted.");
  }
  const tokens = trimmed.split(" ");
  for (const token of tokens) {
    if (!/[\p{L}]/u.test(token) && !/^\d+$/.test(token)) {
      return reject("invalid_keyword", "Each term must contain words.");
    }
    if (/[A-Z]{2,}/u.test(token) && !allowedAcronyms.has(token.toUpperCase())) {
      return reject("codename", "Unknown uppercase identifiers or codenames are not allowed.");
    }
    if (/[A-Z]/u.test(token) && !allowedAcronyms.has(token)) {
      return reject("inventor_or_company_name", "Mixed-case names are not allowed; use generic lowercase keywords.");
    }
    if (/\d/.test(token) && !allowedAcronyms.has(token.toUpperCase())) {
      return reject("unpublished_parameter", "Numeric values are not allowed in generic terms.");
    }
  }
  // Canonical generic casing: preserve only recognized public acronyms.
  const normalized = tokens.map((token) => {
    const upper = token.toUpperCase();
    return allowedAcronyms.has(upper) ? upper : token.toLowerCase();
  }).join(" ");
  void kind;
  return { ok: true, value: normalized };
}

function normalizeClassification(
  raw: unknown,
  field: "cpc" | "ipc",
): { ok: true; values: string[] } | ScrubResult {
  if (raw === undefined) return { ok: true, values: [] };
  if (!Array.isArray(raw)) return reject(field === "cpc" ? "invalid_cpc" : "invalid_ipc", `${field.toUpperCase()} must be an array.`);
  if (raw.length > 8) return reject(field === "cpc" ? "invalid_cpc" : "invalid_ipc", `At most 8 ${field.toUpperCase()} codes are allowed.`);
  const values = new Set<string>();
  for (const value of raw) {
    if (typeof value !== "string" || value.length > 32) {
      return reject(field === "cpc" ? "invalid_cpc" : "invalid_ipc", `${field.toUpperCase()} codes must be short strings.`);
    }
    const normalized = value.trim().toUpperCase().replace(/\s+/g, "");
    if (!/^[A-H]\d{2}[A-Z](?:\d{1,4})?(?:\/\d{1,6})?$/.test(normalized)) {
      return reject(field === "cpc" ? "invalid_cpc" : "invalid_ipc", `Each ${field.toUpperCase()} code must be a valid classification symbol.`);
    }
    values.add(normalized);
  }
  return { ok: true, values: [...values].sort() };
}

export function scrubSearchQuery(input: unknown): ScrubResult {
  let source: Record<string, unknown>;
  if (typeof input === "string") {
    source = { keywords: [input] };
  } else if (isRecord(input)) {
    source = input;
  } else {
    return reject("invalid_input", "Provide a structured scrubbed query.");
  }
  for (const key of Object.keys(source)) {
    if (!["keywords", "cpc", "ipc", "publicTerms"].includes(key)) {
      return rejectForField(key) ?? reject("unsupported_field", "Only keywords, CPC, IPC and public terms may be sent.");
    }
  }
  const keywordRaw = source.keywords;
  const publicRaw = source.publicTerms;
  if (keywordRaw !== undefined && (!Array.isArray(keywordRaw) || keywordRaw.length > 12)) {
    return reject("invalid_keyword", "Provide at most 12 keywords.");
  }
  if (publicRaw !== undefined && (!Array.isArray(publicRaw) || publicRaw.length > 12)) {
    return reject("invalid_keyword", "Provide at most 12 public terms.");
  }
  const keywords = new Set<string>();
  for (const value of (keywordRaw as unknown[] | undefined) ?? []) {
    if (typeof value !== "string") return reject("invalid_keyword", "Each keyword must be a string.");
    const checked = validateTerm(value, "keyword");
    if ("ok" in checked && checked.ok === false) return checked;
    if ("value" in checked) keywords.add(checked.value);
  }
  const publicTerms = new Set<string>();
  for (const value of (publicRaw as unknown[] | undefined) ?? []) {
    if (typeof value !== "string") return reject("invalid_keyword", "Each public term must be a string.");
    const checked = validateTerm(value, "publicTerm");
    if ("ok" in checked && checked.ok === false) return checked;
    if ("value" in checked) publicTerms.add(checked.value);
  }
  const cpc = normalizeClassification(source.cpc, "cpc");
  if (!("values" in cpc)) return cpc;
  const ipc = normalizeClassification(source.ipc, "ipc");
  if (!("values" in ipc)) return ipc;
  const payload: ScrubbedSearchPayload = {
    keywords: [...keywords].sort(),
    cpc: cpc.values,
    ipc: ipc.values,
    publicTerms: [...publicTerms].sort(),
  };
  if (payload.keywords.length + payload.cpc.length + payload.ipc.length + payload.publicTerms.length === 0) {
    return reject("empty_query", "Provide at least one generic keyword, classification code or public term.");
  }
  return { ok: true, payload, payloadSha256: scrubbedPayloadSha256(payload) };
}

export type SearchSessionClaims = {
  sessionId: string;
  tenantId: string;
  matterId: string | null;
  actorUserId: string;
  scope: typeof searchSandboxScope;
  issuedAt: number;
  expiresAt: number;
};

function base64url(value: string | Buffer): string {
  return Buffer.from(value).toString("base64url");
}

export function issueSearchSessionToken(
  input: { tenantId: string; matterId?: string | null; actorUserId: string; sessionId: string; now: Date; ttlSeconds?: number },
  secret: string,
): { token: string; claims: SearchSessionClaims } {
  if (!secret || secret.length < 16) throw new Error("search_session_secret_required");
  if (!isUuid(input.tenantId) || (input.matterId !== null && input.matterId !== undefined && !isUuid(input.matterId))) {
    throw new Error("search_session_scope_invalid");
  }
  if (!input.actorUserId.trim()) throw new Error("search_session_actor_required");
  const ttl = input.ttlSeconds ?? searchSessionTtlSeconds;
  if (!Number.isInteger(ttl) || ttl < 60 || ttl > 12 * 3600) throw new Error("search_session_ttl_invalid");
  const claims: SearchSessionClaims = {
    sessionId: input.sessionId,
    tenantId: input.tenantId,
    matterId: input.matterId ?? null,
    actorUserId: input.actorUserId,
    scope: searchSandboxScope,
    issuedAt: input.now.getTime(),
    expiresAt: input.now.getTime() + ttl * 1000,
  };
  const body = base64url(JSON.stringify(claims));
  const signature = base64url(createHmac("sha256", secret).update(body).digest());
  return { token: `${body}.${signature}`, claims };
}

export function verifySearchSessionToken(token: unknown, secret: string, now: Date): SearchSessionClaims | null {
  if (typeof token !== "string" || !secret || secret.length < 16) return null;
  const parts = token.split(".");
  if (parts.length !== 2 || !parts[0] || !parts[1]) return null;
  try {
    const expected = createHmac("sha256", secret).update(parts[0]).digest();
    const actual = Buffer.from(parts[1], "base64url");
    if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return null;
    const parsed = JSON.parse(Buffer.from(parts[0], "base64url").toString("utf8")) as Partial<SearchSessionClaims>;
    if (parsed.scope !== searchSandboxScope) return null;
    if (typeof parsed.sessionId !== "string" || typeof parsed.tenantId !== "string" ||
        typeof parsed.actorUserId !== "string" || !isUuid(parsed.sessionId) || !isUuid(parsed.tenantId) ||
        (parsed.matterId !== null && (typeof parsed.matterId !== "string" || !isUuid(parsed.matterId)))) return null;
    if (typeof parsed.issuedAt !== "number" || typeof parsed.expiresAt !== "number") return null;
    if (parsed.expiresAt <= now.getTime() || parsed.expiresAt <= parsed.issuedAt) return null;
    return parsed as SearchSessionClaims;
  } catch {
    return null;
  }
}

export function manualInpassLookup(query?: string): {
  provider: "inpass";
  mode: "manual_only";
  automatedDispatch: false;
  url: typeof inpassManualUrl;
  instructions: string[];
  query: string | null;
} {
  return {
    provider: "inpass",
    mode: "manual_only",
    automatedDispatch: false,
    url: inpassManualUrl,
    instructions: [
      "Open the IP India InPASS public search portal in a browser.",
      "Complete the CAPTCHA manually and perform the lookup as a human researcher.",
      "Record any relevant publication or application details manually as a Curated Reference candidate.",
    ],
    query: query?.trim() ? query.trim().slice(0, 120) : null,
  };
}

function isRecordBody(value: unknown): value is Record<string, unknown> {
  return isRecord(value);
}

function parseAuthToken(header: string | null | undefined): unknown {
  if (!header) return undefined;
  const trimmed = header.trim();
  if (trimmed.toLowerCase().startsWith("bearer ")) return trimmed.slice(7).trim();
  return trimmed;
}

function normalizeStoredPayload(value: unknown): ScrubbedSearchPayload | null {
  if (!isRecord(value)) return null;
  const keys = Object.keys(value).sort();
  if (keys.join(",") !== "cpc,ipc,keywords,publicTerms") return null;
  const arrays = ["keywords", "cpc", "ipc", "publicTerms"] as const;
  for (const key of arrays) {
    const field = value[key];
    if (!Array.isArray(field) || field.some((item) => typeof item !== "string")) return null;
  }
  return value as ScrubbedSearchPayload;
}

function validateProviderOptions(provider: SearchProvider, input: unknown):
  { ok: true; options: Record<string, unknown> } | { ok: false; error: string } {
  const raw = input === undefined ? {} : input;
  if (!isRecord(raw)) return { ok: false, error: "Provider options must be an object." };
  if (provider === "eu_parallel_extract") {
    const urls = raw.urls;
    if (!Array.isArray(urls) || urls.length < 1 || urls.length > 20) {
      return { ok: false, error: "Parallel Extract requires 1-20 public URLs." };
    }
    const normalized: string[] = [];
    for (const candidate of urls) {
      if (typeof candidate !== "string" || candidate.length > 2048) {
        return { ok: false, error: "Each Extract URL must be a valid https URL." };
      }
      try {
        const url = new URL(candidate);
        if (url.protocol !== "https:" || url.username || url.password) {
          return { ok: false, error: "Each Extract URL must be a valid https URL." };
        }
        if (url.hostname === "localhost" || url.hostname.endsWith(".local") ||
            /^127\./.test(url.hostname) || /^10\./.test(url.hostname) || /^192\.168\./.test(url.hostname) ||
            /^169\.254\./.test(url.hostname) || /^172\.(?:1[6-9]|2\d|3[01])\./.test(url.hostname)) {
          return { ok: false, error: "Extract URLs must be public internet endpoints." };
        }
      } catch {
        return { ok: false, error: "Each Extract URL must be a valid https URL." };
      }
      normalized.push(candidate);
    }
    return { ok: true, options: { urls: normalized } };
  }
  if (provider === "eu_parallel_search") {
    if (raw.maxResults === undefined) return { ok: true, options: {} };
    if (!Number.isInteger(raw.maxResults) || (raw.maxResults as number) < 1 || (raw.maxResults as number) > 20) {
      return { ok: false, error: "Parallel Search maxResults must be 1-20." };
    }
    return { ok: true, options: { maxResults: raw.maxResults } };
  }
  if (Object.keys(raw).length > 0) return { ok: false, error: "This provider does not accept provider options." };
  return { ok: true, options: {} };
}

export type SearchSandboxOptions = {
  now?: () => Date;
  sessionSecret?: string;
  approvalTtlMs?: number;
  sessionTtlSeconds?: number;
};

export function makeSearchSandboxOperations(pool: Pool, options: SearchSandboxOptions = {}) {
  const now = options.now ?? (() => new Date());
  const secret = options.sessionSecret ?? "";
  const approvalTtlMs = options.approvalTtlMs ?? modeAApprovalTtlMs;
  const sessionTtlSeconds = options.sessionTtlSeconds ?? searchSessionTtlSeconds;

  async function withSearchTransaction<T>(
    claims: SearchSessionClaims,
    run: (client: PoolClient, current: Date) => Promise<T>,
  ): Promise<T> {
    const client = await pool.connect();
    let discard = false;
    try {
      await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
      await client.query(
        "SELECT set_config('app.search_tenant_id', $1, true), set_config('app.search_actor_id', $2, true), set_config('app.search_scope', $3, true)",
        [claims.tenantId, claims.actorUserId, searchSandboxScope],
      );
      const current = now();
      const session = await client.query<{ session_id: string }>(
        `SELECT session_id FROM search.search_sessions
          WHERE session_id = $1 AND tenant_id = $2 AND actor_user_id = $3
            AND scope = $4 AND expires_at > $5 AND matter_id IS NOT DISTINCT FROM $6::uuid
            AND search.is_scope_authorized(tenant_id, actor_user_id, matter_id)`,
        [claims.sessionId, claims.tenantId, claims.actorUserId, searchSandboxScope, current.toISOString(), claims.matterId],
      );
      if (!session.rows[0]) throw new Error("search_session_invalid");
      const result = await run(client, current);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      try {
        await client.query("ROLLBACK");
      } catch {
        discard = true;
      }
      throw error;
    } finally {
      client.release(discard);
    }
  }

  async function authorize(token: unknown): Promise<SearchSessionClaims | null> {
    const claims = verifySearchSessionToken(token, secret, now());
    if (!claims) return null;
    try {
      return await withSearchTransaction(claims, async () => claims);
    } catch {
      return null;
    }
  }

  function requestToken(request: Request): unknown {
    return parseAuthToken(request.headers.get("x-search-session") ?? request.headers.get("authorization"));
  }

  return {
    async issueSession(input: unknown): Promise<Response> {
      try {
        if (!secret || secret.length < 16) return failure(503, "Search sandbox session configuration is unavailable.");
        if (!isRecordBody(input)) return failure(422, "Provide a search sandbox session scope.");
        const tenantId = input.tenantId;
        const actorUserId = typeof input.actorUserId === "string" ? input.actorUserId.trim() : "";
        const matterId = input.matterId === undefined || input.matterId === null ? null : input.matterId;
        if (!isUuid(tenantId) || !actorUserId || actorUserId.length > 200 ||
            (matterId !== null && !isUuid(matterId))) {
          return failure(422, "Provide a valid tenant, actor and matter scope.");
        }
        const at = now();
        const sessionId = randomUUID();
        const expiresAt = new Date(at.getTime() + sessionTtlSeconds * 1000);
        const client = await pool.connect();
        let discard = false;
        try {
          await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
          await client.query(
            "SELECT set_config('app.search_tenant_id', $1, true), set_config('app.search_actor_id', $2, true), set_config('app.search_scope', $3, true)",
            [tenantId, actorUserId, searchSandboxScope],
          );
          const allowed = await client.query<{ allowed: boolean }>(
            "SELECT search.is_scope_authorized($1, $2, $3) AS allowed", [tenantId, actorUserId, matterId],
          );
          if (!allowed.rows[0]?.allowed) {
            await client.query("ROLLBACK");
            return failure(404, "Search matter scope not found.");
          }
          await client.query(
            `INSERT INTO search.search_sessions
               (session_id, tenant_id, matter_id, actor_user_id, scope, created_at, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7)`,
            [sessionId, tenantId, matterId, actorUserId, searchSandboxScope, at.toISOString(), expiresAt.toISOString()],
          );
          await client.query("COMMIT");
        } catch (error) {
          try {
            await client.query("ROLLBACK");
          } catch {
            discard = true;
          }
          throw error;
        } finally {
          client.release(discard);
        }
        const { token, claims } = issueSearchSessionToken(
          { tenantId, matterId, actorUserId, sessionId, now: at, ttlSeconds: sessionTtlSeconds },
          secret,
        );
        return reply({
          token,
          sessionId: claims.sessionId,
          scope: claims.scope,
          tenantId: claims.tenantId,
          matterId: claims.matterId,
          actorUserId: claims.actorUserId,
          issuedAt: new Date(claims.issuedAt).toISOString(),
          expiresAt: new Date(claims.expiresAt).toISOString(),
        }, 201);
      } catch {
        return failure(503, "Search sandbox is temporarily unavailable.");
      }
    },

    async createQuery(token: unknown, input: unknown): Promise<Response> {
      const claims = await authorize(token);
      if (!claims) return failure(401, "A valid search sandbox session is required.");
      const scrubbed = scrubSearchQuery(input);
      if (!scrubbed.ok) {
        return reply({ error: "Query rejected by deterministic scrubber.", code: scrubbed.code, reason: scrubbed.reason }, 422);
      }
      try {
        return await withSearchTransaction(claims, async (client, at) => {
          const queryId = randomUUID();
          const expiresAt = new Date(at.getTime() + rawHitTtlDays * 24 * 3600 * 1000);
          await client.query(
            `INSERT INTO search.search_queries
               (query_id, tenant_id, matter_id, created_by_user_id, scrubbed_payload, payload_sha256,
                scrubber_version, status, created_at, expires_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending_approval', $8, $9)`,
            [
              queryId, claims.tenantId, claims.matterId, claims.actorUserId,
              JSON.stringify(scrubbed.payload), scrubbed.payloadSha256, scrubberVersion,
              at.toISOString(), expiresAt.toISOString(),
            ],
          );
          return reply({
            queryId,
            tenantId: claims.tenantId,
            matterId: claims.matterId,
            payload: scrubbed.payload,
            payloadSha256: scrubbed.payloadSha256,
            scrubberVersion,
            status: "pending_approval",
            createdAt: at.toISOString(),
            expiresAt: expiresAt.toISOString(),
          }, 201);
        });
      } catch {
        return failure(503, "Search sandbox is temporarily unavailable.");
      }
    },

    async approveDispatch(token: unknown, queryId: string, input: unknown): Promise<Response> {
      const claims = await authorize(token);
      if (!claims) return failure(401, "A valid search sandbox session is required.");
      if (!isUuid(queryId)) return failure(404, "Search query not found.");
      const body = isRecordBody(input) ? input : {};
      if (body.approvePayload !== true || body.approveEndpoint !== true || body.approveResidency !== true) {
        return reply({
          error: "Explicit human approval of the exact payload, endpoint and residency is required before dispatch.",
          code: "explicit_approval_required",
        }, 422);
      }
      const providerRaw = body.provider;
      const endpointRaw = body.endpoint;
      const residencyRaw = body.residency;
      const modeRaw = body.mode;
      if (typeof providerRaw !== "string" || typeof endpointRaw !== "string" || typeof residencyRaw !== "string") {
        return failure(422, "Provide the approved provider, endpoint and residency.");
      }
      if (providerRaw === "inpass" || providerRaw === "inpass_manual" || /iprsearch\.ipindia/i.test(endpointRaw)) {
        return reply({ error: "InPASS is manual-only and cannot be dispatched by an adapter.", code: "inpass_manual_only" }, 403);
      }
      let endpointHost = "";
      try {
        endpointHost = new URL(endpointRaw).hostname;
      } catch {
        return failure(422, "Provide a valid https endpoint.");
      }
      if (endpointHost === parallelPaygHost || /(^|\.)api\.parallel\.ai$/i.test(endpointHost) ||
          providerRaw === "parallel_payg" || providerRaw === "api_parallel") {
        return reply({
          error: "api.parallel.ai pay-as-you-go is hard-blocked for every matter-linked and search-sandbox query.",
          code: "parallel_payg_blocked",
        }, 403);
      }
      if (!(providerRaw in providerPolicies)) return failure(422, "Unsupported search provider.");
      const provider = providerRaw as SearchProvider;
      const policy = providerPolicies[provider];
      if (!(policy.endpoints as readonly string[]).includes(endpointRaw)) {
        return failure(422, "Endpoint does not match the approved provider target.");
      }
      if (residencyRaw !== policy.residency) {
        return failure(422, "Residency does not match the approved provider endpoint.");
      }
      let mode: string | null = null;
      if (provider === "eu_parallel_search") {
        if (typeof modeRaw !== "string" || !(policy.modes as readonly string[]).includes(modeRaw)) {
          return failure(422, "EU Parallel Search requires turbo, fast or basic mode.");
        }
        mode = modeRaw;
      } else if (provider === "eu_parallel_extract") {
        const candidate = modeRaw === undefined ? "fast" : modeRaw;
        if (candidate !== "fast") return failure(422, "EU Parallel Extract permits fast mode only.");
        mode = "fast";
      } else if (modeRaw !== undefined && modeRaw !== null) {
        return failure(422, "This provider does not accept a mode.");
      }
      const checkedOptions = validateProviderOptions(provider, body.options);
      if (!checkedOptions.ok) return failure(422, checkedOptions.error);
      const providerOptions = checkedOptions.options;

      try {
        return await withSearchTransaction(claims, async (client, at) => {
          const query = await client.query<{
            query_id: string;
            matter_id: string | null;
            scrubbed_payload: unknown;
            payload_sha256: string;
            status: string;
            expires_at: Date;
          }>(
            `SELECT query_id, matter_id, scrubbed_payload, payload_sha256, status, expires_at
               FROM search.search_queries WHERE query_id = $1 AND matter_id IS NOT DISTINCT FROM $2::uuid
                 AND (matter_id IS NOT NULL OR created_by_user_id = $3) FOR UPDATE`,
            [queryId, claims.matterId, claims.actorUserId],
          );
          const row = query.rows[0];
          if (!row) return failure(404, "Search query not found.");
          if (row.status !== "pending_approval" && row.status !== "approved") {
            return failure(409, "This search query cannot be approved in its current state.");
          }
          if (new Date(row.expires_at).getTime() <= at.getTime()) {
            return failure(409, "This search query has expired; create a new scrubbed query.");
          }
          const storedPayload = normalizeStoredPayload(row.scrubbed_payload);
          if (!storedPayload || scrubbedPayloadSha256(storedPayload) !== row.payload_sha256) {
            return failure(503, "Stored scrubbed query failed integrity validation.");
          }
          const recheck = scrubSearchQuery(storedPayload);
          if (!recheck.ok || recheck.payloadSha256 !== row.payload_sha256) {
            return failure(503, "Stored scrubbed query failed scrubber validation.");
          }
          let clearance = "not_required";
          if (provider === "eu_parallel_search" || provider === "eu_parallel_extract") {
            if (row.matter_id) {
              const gate = await client.query<{ allowed: boolean; origin_jurisdiction: string | null; basis: string }>(
                "SELECT allowed, origin_jurisdiction, basis FROM search.export_clearance($1, $2, $3)",
                [claims.tenantId, row.matter_id, at.toISOString()],
              );
              const decision = gate.rows[0];
              if (!decision || !decision.allowed ||
                  (decision.origin_jurisdiction === "US" &&
                    decision.basis !== "publication" && decision.basis !== "ffl_clearance")) {
                return reply({
                  error: "US-to-EU export blocked: prior publication or FFL clearance is required for US-origin matters.",
                  code: "us_eu_export_blocked",
                  basis: decision?.basis ?? "unverified",
                }, 403);
              }
              clearance = decision.basis;
            } else {
              clearance = "not_required";
            }
          }
          const approvalId = randomUUID();
          const expiresAt = new Date(at.getTime() + approvalTtlMs);
          await client.query(
            `INSERT INTO search.search_dispatch_approvals
               (approval_id, query_id, tenant_id, matter_id, approved_by_user_id,
                payload_approved, endpoint_approved, residency_approved, payload_sha256,
                endpoint, provider, residency, mode, provider_options, export_clearance,
                export_checked_at, approved_at, expires_at)
             VALUES ($1, $2, $3, $4, $5, true, true, true, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15)`,
            [
              approvalId, queryId, claims.tenantId, row.matter_id, claims.actorUserId,
              row.payload_sha256, endpointRaw, provider, residencyRaw, mode,
              JSON.stringify(providerOptions), clearance, at.toISOString(), at.toISOString(), expiresAt.toISOString(),
            ],
          );
          await client.query("UPDATE search.search_queries SET status = 'approved' WHERE query_id = $1", [queryId]);
          return reply({
            approvalId,
            queryId,
            tenantId: claims.tenantId,
            matterId: row.matter_id,
            approvedByUserId: claims.actorUserId,
            payloadSha256: row.payload_sha256,
            endpoint: endpointRaw,
            provider,
            residency: residencyRaw,
            mode,
            providerOptions,
            exportClearance: clearance,
            approvedAt: at.toISOString(),
            expiresAt: expiresAt.toISOString(),
          }, 201);
        });
      } catch (error) {
        if (isRecord(error) && error.code === "23505") return failure(409, "A dispatch approval already exists for this query and endpoint.");
        return failure(503, "Search sandbox is temporarily unavailable.");
      }
    },

    async recordRun(token: unknown, approvalId: string, input: unknown): Promise<Response> {
      const claims = await authorize(token);
      if (!claims) return failure(401, "A valid search sandbox session is required.");
      if (!isUuid(approvalId)) return failure(404, "Dispatch approval not found.");
      const body = isRecordBody(input) ? input : {};
      const status = body.status === undefined ? "succeeded" : body.status;
      if (!["pending", "succeeded", "failed", "blocked", "quota_limited"].includes(String(status))) {
        return failure(422, "Provide a valid run status.");
      }
      const hitsInput = body.hits === undefined ? [] : body.hits;
      if (!Array.isArray(hitsInput) || hitsInput.length > 500) return failure(422, "Provide a valid hit list.");
      const requestUnits = Number.isInteger(body.requestUnits) ? body.requestUnits as number : 0;
      const responseBytes = Number.isInteger(body.responseBytes) ? body.responseBytes as number : 0;
      if (requestUnits < 0 || responseBytes < 0) return failure(422, "Provide non-negative usage counters.");
      try {
        return await withSearchTransaction(claims, async (client, at) => {
          const approval = await client.query<{
            approval_id: string;
            query_id: string;
            matter_id: string | null;
            provider: string;
            endpoint: string;
            mode: string | null;
          }>(
            `SELECT approval_id, query_id, matter_id, provider, endpoint, mode
               FROM search.search_dispatch_approvals WHERE approval_id = $1
                 AND matter_id IS NOT DISTINCT FROM $2::uuid AND approved_by_user_id = $3`,
            [approvalId, claims.matterId, claims.actorUserId],
          );
          const approved = approval.rows[0];
          if (!approved) return failure(404, "Dispatch approval not found.");
          const runId = randomUUID();
          await client.query(
            `INSERT INTO search.search_runs
               (run_id, query_id, approval_id, tenant_id, matter_id, provider, endpoint, mode,
                status, request_units, response_bytes, created_at, completed_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13)`,
            [
              runId, approved.query_id, approvalId, claims.tenantId, approved.matter_id,
              approved.provider, approved.endpoint, approved.mode, status, requestUnits, responseBytes,
              at.toISOString(), status === "pending" ? null : at.toISOString(),
            ],
          );
          const hitIds: string[] = [];
          const expiresAt = new Date(at.getTime() + rawHitTtlDays * 24 * 3600 * 1000);
          for (const rawHit of hitsInput) {
            if (!isRecord(rawHit)) return failure(422, "Each hit must be an object.");
            const publicationNumber = typeof rawHit.publicationNumber === "string" ? rawHit.publicationNumber.trim() : "";
            const title = typeof rawHit.title === "string" ? rawHit.title.trim() : "";
            if (!publicationNumber || publicationNumber.length > 240 || !title || title.length > 500) {
              return failure(422, "Each hit requires a publication number and title.");
            }
            const familyId = typeof rawHit.familyId === "string" && rawHit.familyId.trim() ? rawHit.familyId.trim() : null;
            const sourceUrl = typeof rawHit.sourceUrl === "string" ? rawHit.sourceUrl.trim() : null;
            const rawPayload = isRecord(rawHit.rawPayload) ? rawHit.rawPayload : {};
            const hitId = randomUUID();
            await client.query(
              `INSERT INTO search.search_hits
                 (hit_id, run_id, tenant_id, matter_id, provider, publication_number, family_id, title,
                  source_url, raw_payload, created_at, expires_at)
               VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
              [
                hitId, runId, claims.tenantId, approved.matter_id, approved.provider,
                publicationNumber, familyId, title, sourceUrl, JSON.stringify(rawPayload),
                at.toISOString(), expiresAt.toISOString(),
              ],
            );
            hitIds.push(hitId);
          }
          await client.query("UPDATE search.search_queries SET status = 'completed' WHERE query_id = $1", [approved.query_id]);
          return reply({
            runId,
            approvalId,
            queryId: approved.query_id,
            status,
            hitIds,
            expiresAt: expiresAt.toISOString(),
          }, 201);
        });
      } catch {
        return failure(503, "Search sandbox is temporarily unavailable.");
      }
    },

    async listHits(token: unknown): Promise<Response> {
      const claims = await authorize(token);
      if (!claims) return failure(401, "A valid search sandbox session is required.");
      try {
        return await withSearchTransaction(claims, async (client) => {
          const rows = await client.query<{
            hit_id: string;
            publication_number: string;
            family_id: string | null;
            title: string;
            source_url: string | null;
            provider: string;
            created_at: Date;
            expires_at: Date;
          }>(
            `SELECT h.hit_id, h.publication_number, h.family_id, h.title, h.source_url, h.provider, h.created_at, h.expires_at
               FROM search.search_hits h JOIN search.search_runs r ON r.run_id = h.run_id
               JOIN search.search_queries q ON q.query_id = r.query_id
              WHERE (h.matter_id IS NOT NULL AND h.matter_id = $1)
                 OR (h.matter_id IS NULL AND q.created_by_user_id = $2)
              ORDER BY h.created_at, h.hit_id`,
            [claims.matterId, claims.actorUserId],
          );
          return reply(rows.rows.map((row) => ({
            hitId: row.hit_id,
            publicationNumber: row.publication_number,
            familyId: row.family_id,
            title: row.title,
            sourceUrl: row.source_url,
            provider: row.provider,
            createdAt: row.created_at.toISOString(),
            expiresAt: row.expires_at.toISOString(),
          })), 200);
        });
      } catch {
        return failure(503, "Search sandbox is temporarily unavailable.");
      }
    },

    async stageCandidate(token: unknown, input: unknown): Promise<Response> {
      const claims = await authorize(token);
      if (!claims) return failure(401, "A valid search sandbox session is required.");
      if (!claims.matterId) return failure(422, "Open a matter-linked search session before staging a Curated Reference.");
      const body = isRecordBody(input) ? input : {};
      try {
        return await withSearchTransaction(claims, async (client, at) => {
          let publicationNumber = typeof body.publicationNumber === "string" ? body.publicationNumber.trim() : "";
          let familyId = typeof body.familyId === "string" && body.familyId.trim() ? body.familyId.trim() : null;
          let title = typeof body.title === "string" ? body.title.trim() : "";
          let sourceUrl = typeof body.sourceUrl === "string" ? body.sourceUrl.trim() : null;
          let priorIdentifiers: string[] = Array.isArray(body.priorArtIdentifiers)
            ? body.priorArtIdentifiers.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean).slice(0, 50)
            : [];
          let sourceHitId: string | null = null;
          if (body.hitId !== undefined) {
            if (!isUuid(body.hitId)) return failure(422, "Provide a valid hit id.");
            const hitRes = await client.query<{
              hit_id: string;
              publication_number: string;
              family_id: string | null;
              title: string;
              source_url: string | null;
              matter_id: string | null;
            }>(
              `SELECT h.hit_id, h.publication_number, h.family_id, h.title, h.source_url, h.matter_id
                 FROM search.search_hits h JOIN search.search_runs r ON r.run_id = h.run_id
                 JOIN search.search_queries q ON q.query_id = r.query_id
                WHERE h.hit_id = $1 AND (h.matter_id = $2 OR (h.matter_id IS NULL AND q.created_by_user_id = $3))`,
              [body.hitId, claims.matterId, claims.actorUserId],
            );
            const hit = hitRes.rows[0];
            if (!hit || (hit.matter_id !== null && hit.matter_id !== claims.matterId)) return failure(404, "Search hit not found.");
            sourceHitId = hit.hit_id;
            if (!publicationNumber) publicationNumber = hit.publication_number;
            if (!familyId) familyId = hit.family_id;
            if (!title) title = hit.title;
            if (!sourceUrl) sourceUrl = hit.source_url;
          }
          if (!publicationNumber || publicationNumber.length > 240 || !title || title.length > 500) {
            return failure(422, "Provide a publication number and title for the Curated Reference candidate.");
          }
          const normalized = normalizePublicationNumber(publicationNumber);
          if (!normalized) return failure(422, "Provide a valid publication number.");
          const candidateId = randomUUID();
          const inserted = await client.query<{ candidate_id: string }>(
            `INSERT INTO search.curated_candidates
               (candidate_id, tenant_id, matter_id, staged_by_user_id, source_hit_id,
                publication_number, normalized_publication_number, family_id, title, source_url,
                prior_art_identifiers, status, staged_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, 'staged', $12)
             ON CONFLICT (tenant_id, matter_id, normalized_publication_number) DO UPDATE
               SET title = EXCLUDED.title, family_id = EXCLUDED.family_id, source_url = EXCLUDED.source_url,
                   prior_art_identifiers = EXCLUDED.prior_art_identifiers,
                   source_hit_id = COALESCE(EXCLUDED.source_hit_id, search.curated_candidates.source_hit_id),
                   staged_at = EXCLUDED.staged_at
               WHERE search.curated_candidates.status = 'staged'
             RETURNING candidate_id`,
            [
              candidateId, claims.tenantId, claims.matterId, claims.actorUserId, sourceHitId,
              publicationNumber, normalized, familyId, title, sourceUrl,
              JSON.stringify(priorIdentifiers), at.toISOString(),
            ],
          );
          let savedId = inserted.rows[0]?.candidate_id;
          if (!savedId) {
            const existing = await client.query<{ candidate_id: string; status: string }>(
              `SELECT candidate_id, status FROM search.curated_candidates
                WHERE tenant_id = $1 AND matter_id = $2 AND normalized_publication_number = $3`,
              [claims.tenantId, claims.matterId, normalized],
            );
            if (!existing.rows[0]) return failure(503, "Search sandbox is temporarily unavailable.");
            savedId = existing.rows[0].candidate_id;
          }
          const row = await client.query(
            `SELECT candidate_id, publication_number, family_id, title, source_url,
                    prior_art_identifiers, status, staged_at, promoted_at, promoted_reference_id
               FROM search.curated_candidates WHERE candidate_id = $1`,
            [savedId],
          );
          const saved = row.rows[0];
          return reply({
            candidateId: saved.candidate_id,
            tenantId: claims.tenantId,
            matterId: claims.matterId,
            stagedByUserId: claims.actorUserId,
            publicationNumber: saved.publication_number,
            familyId: saved.family_id,
            title: saved.title,
            sourceUrl: saved.source_url,
            priorArtIdentifiers: saved.prior_art_identifiers,
            status: saved.status,
            stagedAt: new Date(saved.staged_at).toISOString(),
            promotedAt: saved.promoted_at ? new Date(saved.promoted_at).toISOString() : null,
            promotedReferenceId: saved.promoted_reference_id,
          }, 201);
        });
      } catch {
        return failure(503, "Search sandbox is temporarily unavailable.");
      }
    },

    async requestManualInpass(token: unknown, input: unknown): Promise<Response> {
      const claims = await authorize(token);
      if (!claims) return failure(401, "A valid search sandbox session is required.");
      const body = isRecordBody(input) ? input : {};
      if (body.automated === true || body.scrape === true || typeof body.endpoint === "string") {
        return reply({ error: "InPASS is strictly manual-only; no scraper or endpoint is permitted.", code: "inpass_manual_only" }, 403);
      }
      const query = typeof body.query === "string" ? body.query : undefined;
      return reply(manualInpassLookup(query), 200);
    },

    async purgeExpiredHits(at?: Date): Promise<Response> {
      try {
        const effective = at ?? now();
        const result = await pool.query<{ purged: number }>(
          "SELECT search.purge_expired_hits($1) AS purged",
          [effective.toISOString()],
        );
        return reply({ purged: result.rows[0]?.purged ?? 0, at: effective.toISOString() }, 200);
      } catch {
        return failure(503, "Search sandbox purge is temporarily unavailable.");
      }
    },

    requestToken,
  };
}

const governanceSqlErrorMap: Record<string, [number, string]> = {
  tenant_context_required: [401, "Sign in with a verified account to continue."],
  forbidden: [403, "You do not have permission for this action."],
  matter_not_found: [404, "Matter not found."],
  reason_required: [422, "Provide a reason."],
  litigation_hold_active: [409, "A Litigation Hold is already active for this matter."],
  litigation_hold_not_found: [404, "Litigation Hold not found."],
  hold_not_active: [404, "Litigation Hold not found."],
  not_authorized_for_hold: [403, "You are not an authorized Litigation Hold approver."],
  second_approver_required: [409, "A different authorized approver must confirm the release."],
};

function governanceFailure(error: unknown, label: string): Response {
  const message = isRecord(error) && typeof error.message === "string" ? error.message : "";
  const code = isRecord(error) && typeof error.code === "string" ? error.code : "";
  const mapped = governanceSqlErrorMap[message];
  if (mapped) return failure(mapped[0], mapped[1]);
  if (code === "P0002") return failure(404, "Not found.");
  if (code === "42501") return failure(403, "You do not have permission for this action.");
  if (code === "22023") return failure(422, "Provide valid input.");
  process.stderr.write(`${label}\n`);
  return failure(503, "Search governance is temporarily unavailable.");
}

export function makeSearchGovernanceOperations(
  pool: Pool,
  readIdentity: ReadIdentity,
  options: { now?: () => Date } = {},
) {
  const now = options.now ?? (() => new Date());

  async function actorContext(): Promise<{ tenantId: string; userId: string } | { denied: Response }> {
    let identity: UserIdentity | null;
    try {
      identity = await readIdentity();
    } catch {
      return { denied: failure(503, "Search governance is temporarily unavailable.") };
    }
    if (!identity) return { denied: failure(401, "Sign in with a verified account to continue.") };
    if (identity.emailVerified !== true || typeof identity.id !== "string" || !identity.id.trim()) {
      return { denied: failure(403, "Verify your email to continue.") };
    }
    try {
      const context = await provisionContext(pool, { ...identity, id: identity.id }, now());
      return { tenantId: context.tenantId, userId: context.userId };
    } catch {
      return { denied: failure(503, "Search governance is temporarily unavailable.") };
    }
  }

  return {
    async setExportPosture(matterId: string, input: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = isRecordBody(input) ? input : {};
      const origin = body.originJurisdiction;
      if (origin !== "US" && origin !== "IN" && origin !== "EU" && origin !== "OTHER") {
        return failure(422, "Origin jurisdiction must be US, IN, EU or OTHER.");
      }
      const matterJurisdiction = body.matterJurisdiction === undefined ? "US" : body.matterJurisdiction;
      if (matterJurisdiction !== "US" && matterJurisdiction !== "IN") {
        return failure(422, "Matter jurisdiction must be US or IN.");
      }
      if (body.published !== undefined && typeof body.published !== "boolean") return failure(422, "Published must be a boolean.");
      if (body.fflCleared !== undefined && typeof body.fflCleared !== "boolean") return failure(422, "FFL clearance must be a boolean.");
      const published = body.published === true;
      const fflCleared = body.fflCleared === true;
      const publicationReference = typeof body.publicationReference === "string" && body.publicationReference.trim()
        ? body.publicationReference.trim().slice(0, 500) : null;
      if (published && !publicationReference) return failure(422, "Provide a publication reference for a published invention.");
      let publishedAt: Date | null = null;
      if (body.publishedAt !== undefined && body.publishedAt !== null) {
        if (typeof body.publishedAt !== "string") return failure(422, "Provide an ISO publication date.");
        const parsed = new Date(body.publishedAt);
        if (Number.isNaN(parsed.getTime())) return failure(422, "Provide an ISO publication date.");
        publishedAt = parsed;
      }
      const fflEvidence = isRecord(body.fflEvidence) ? body.fflEvidence : {};
      if (fflCleared && Object.keys(fflEvidence).length === 0) {
        return failure(422, "Provide FFL clearance evidence.");
      }
      const at = now();
      try {
        return await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const matter = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
          if (!matter.rows[0]) return failure(404, "Matter not found.");
          await client.query(
            `INSERT INTO patent.matter_export_posture
               (tenant_id, matter_id, origin_jurisdiction, matter_jurisdiction, published,
                publication_reference, published_at, ffl_cleared, ffl_evidence, updated_by_user_id, updated_at)
             VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
             ON CONFLICT (tenant_id, matter_id) DO UPDATE SET
               origin_jurisdiction = EXCLUDED.origin_jurisdiction,
               matter_jurisdiction = EXCLUDED.matter_jurisdiction,
               published = EXCLUDED.published,
               publication_reference = EXCLUDED.publication_reference,
               published_at = EXCLUDED.published_at,
               ffl_cleared = EXCLUDED.ffl_cleared,
               ffl_evidence = EXCLUDED.ffl_evidence,
               updated_by_user_id = EXCLUDED.updated_by_user_id,
               updated_at = EXCLUDED.updated_at`,
            [
              auth.tenantId, matterId, origin, matterJurisdiction, published, publicationReference,
              publishedAt ? publishedAt.toISOString() : null, fflCleared,
              JSON.stringify(fflEvidence), auth.userId, at.toISOString(),
            ],
          );
          await recordAudit(client, {
            tenantId: auth.tenantId,
            matterId,
            actorUserId: auth.userId,
            eventType: "search_export_posture_updated",
            subjectId: matterId,
            details: { originJurisdiction: origin, matterJurisdiction, published, fflCleared },
            createdAt: at,
          });
          return reply({
            tenantId: auth.tenantId,
            matterId,
            originJurisdiction: origin,
            matterJurisdiction,
            published,
            publicationReference,
            publishedAt: publishedAt ? publishedAt.toISOString() : null,
            fflCleared,
            fflEvidence,
            updatedByUserId: auth.userId,
            updatedAt: at.toISOString(),
          }, 200);
        });
      } catch (error) {
        return governanceFailure(error, "web.search_export_posture_failed");
      }
    },

    async setLitigationHold(matterId: string, input: unknown): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(matterId)) return failure(404, "Matter not found.");
      const body = isRecordBody(input) ? input : {};
      if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 1000) {
        return failure(422, "Provide a reason for the Litigation Hold.");
      }
      const holdReason = body.reason.trim();
      try {
        const hold = await makeCryptoOperations(pool, readIdentity, { now }).activateLitigationHold(matterId, { reason: holdReason });
        return reply({
          holdId: hold.holdId, matterId, tenantId: auth.tenantId, reason: holdReason,
          activatedByUserId: auth.userId, activatedAt: hold.activatedAt,
        }, 201);
      } catch (error) {
        return governanceFailure(error, "web.search_litigation_hold_failed");
      }
    },

    async releaseLitigationHold(holdId: string, input: unknown, matterId?: string): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (!isUuid(holdId) || (matterId !== undefined && !isUuid(matterId))) return failure(404, "Litigation Hold not found.");
      const body = isRecordBody(input) ? input : {};
      if (typeof body.reason !== "string" || !body.reason.trim() || body.reason.trim().length > 1000) {
        return failure(422, "Provide a reason for releasing the Litigation Hold.");
      }
      const releaseReason = body.reason.trim();
      const at = now();
      try {
        const scopedMatter = await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: at }, async (client) => {
          const result = await client.query<{ matter_id: string }>(
            `SELECT matter_id FROM patent.search_litigation_holds
              WHERE hold_id = $1 AND tenant_id = $2 AND released_at IS NULL AND ($3::uuid IS NULL OR matter_id = $3)`,
            [holdId, auth.tenantId, matterId ?? null],
          );
          return result.rows[0]?.matter_id;
        });
        if (!scopedMatter) return failure(404, "Litigation Hold not found.");
        const result = await makeCryptoOperations(pool, readIdentity, { now }).releaseLitigationHold(scopedMatter, { reason: releaseReason, holdId });
        return reply({
          ...result, releasedByUserId: result.released ? auth.userId : null, releaseReason,
        }, 200);
      } catch (error) {
        return governanceFailure(error, "web.search_litigation_hold_release_failed");
      }
    },

    async listLitigationHolds(matterId?: string): Promise<Response> {
      const auth = await actorContext();
      if ("denied" in auth) return auth.denied;
      if (matterId !== undefined && !isUuid(matterId)) return failure(404, "Matter not found.");
      try {
        const holds = await withTenantContext(pool, { tenantId: auth.tenantId, userId: auth.userId, now: now() }, async (client) => {
          if (matterId) {
            const matter = await client.query("SELECT matter_id FROM patent.matters WHERE matter_id = $1", [matterId]);
            if (!matter.rows[0]) return null;
          }
          const rows = await client.query(
            `SELECT hold_id, matter_id, reason, activated_by_user_id, activated_at,
                    released_by_user_id, released_at, release_reason
               FROM patent.search_litigation_holds
              WHERE ($1::uuid IS NULL OR matter_id = $1) ORDER BY activated_at, hold_id`,
            [matterId ?? null],
          );
          return rows.rows.map((row) => ({
            holdId: row.hold_id,
            matterId: row.matter_id,
            reason: row.reason,
            activatedByUserId: row.activated_by_user_id,
            activatedAt: new Date(row.activated_at).toISOString(),
            releasedByUserId: row.released_by_user_id,
            releasedAt: row.released_at ? new Date(row.released_at).toISOString() : null,
            releaseReason: row.release_reason,
          }));
        });
        return holds === null ? failure(404, "Matter not found.") : reply(holds, 200);
      } catch (error) {
        return governanceFailure(error, "web.search_litigation_hold_list_failed");
      }
    },
  };
}


let cachedSearchPool: Pool | undefined;

export function getSearchSessionSecret(): string {
  const configured = process.env.PATENT_SEARCH_SESSION_SECRET?.trim();
  if (configured && configured.length >= 16) return configured;
  if (isLocalDevAllowed()) {
    return createHash("sha256")
      .update(process.env.WORKOS_COOKIE_PASSWORD ?? "patent-studio-local-search-session-secret-v1")
      .digest("hex");
  }
  return "";
}

export function getSearchDatabasePool(): Pool {
  if (cachedSearchPool) return cachedSearchPool;
  const raw = process.env.PATENT_SEARCH_DATABASE_URL?.trim() || "";
  const url = new URL(raw);
  const isLocalHost = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  if (isLocalDevAllowed() && isLocalHost) {
    if ((url.protocol !== "postgresql:" && url.protocol !== "postgres:") || url.username !== "search_worker") {
      throw new Error("invalid_search_database_config");
    }
    url.search = "";
    const pool = new Pool({
      connectionString: url.toString(),
      max: 4,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      idleTimeoutMillis: 20_000,
    });
    pool.on("error", () => process.stderr.write("search.database_idle_connection_failed\n"));
    cachedSearchPool = pool;
    return pool;
  }
  if (url.protocol !== "postgresql:" || url.username !== "search_worker" || !url.password ||
      !url.hostname.endsWith(".neon.tech") || !url.hostname.includes("-pooler.") ||
      url.searchParams.get("sslmode") !== "verify-full") {
    throw new Error("invalid_search_database_config");
  }
  // Never let URL options override verification or redirect the connection.
  url.search = "";
  const pool = new Pool({
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: true, servername: url.hostname },
    enableChannelBinding: true,
    max: 3,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    idleTimeoutMillis: 20_000,
  });
  pool.on("error", () => process.stderr.write("search.database_idle_connection_failed\n"));
  cachedSearchPool = pool;
  return pool;
}
