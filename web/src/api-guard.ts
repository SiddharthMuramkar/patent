import { createHmac, hkdfSync, timingSafeEqual } from "node:crypto";
import {
  emailPattern,
  projectIdPattern,
  type AccessMode,
  type OrgRole,
  type ReadIdentity,
  type UserIdentity,
} from "./access";

export const E2E_SESSION_COOKIE_NAME = "ps_e2e_session";
export const AUTH_NEXT_COOKIE_NAME = "ps_auth_next";
export const AUTH_NEXT_TTL_SECONDS = 600;
export const WORD_ADDIN_AUDIENCE = "patent-word-addin";
export const E2E_SESSION_AUDIENCE = "patent-e2e-session";
export const MAX_WORD_ADDIN_TOKEN_TTL_SECONDS = 900;
const DEFAULT_E2E_SESSION_TTL_SECONDS = 3600;
const DEFAULT_MAX_JSON_BYTES = 1_048_576;

const validOrgRoles: readonly OrgRole[] = [
  "tenant_owner",
  "tenant_admin",
  "practitioner",
  "searcher",
  "member",
];

const WORD_ADDIN_HKDF_SALT = Buffer.from("patent-studio-word-addin-salt-v1", "utf8");
const WORD_ADDIN_HKDF_INFO = Buffer.from("patent-studio-word-addin-bearer-v1", "utf8");

export type VerifiedIdentity = UserIdentity & {
  platformOperator: boolean;
};

export type AccessConfig = {
  accessMode: AccessMode;
  ownerEmail?: string;
  projectId?: string;
};

export type E2eTestSessionPayload = {
  id: string;
  email: string;
  emailVerified: boolean;
  firstName?: string | null;
  lastName?: string | null;
  profilePictureUrl?: string | null;
  orgId?: string;
  orgRole?: string;
  orgName?: string;
  ttlSeconds?: number;
};

export type WordAddinBearerClaims = {
  sub: string;
  email: string;
  emailVerified: boolean;
  orgId?: string;
  orgRole?: string;
  orgName?: string;
  firstName?: string | null;
  lastName?: string | null;
  ttlSeconds?: number;
};

export type VerifiedWordAddinBearer = VerifiedIdentity & {
  id: string;
  aud: typeof WORD_ADDIN_AUDIENCE;
  exp: number;
};

export type GuardMutatingApiOptions = {
  allowedOrigin?: string;
  maxBytes?: number;
  skipCsrfForBearer?: boolean;
  requireJson?: boolean;
  readIdentity?: ReadIdentity;
  checkInviteOnly?: boolean;
};

export function isLocalDevAllowed(): boolean {
  return (
    process.env.PATENT_ALLOW_LOCAL_DB === "1" &&
    process.env.NODE_ENV !== "production" &&
    process.env.VERCEL_ENV !== "production"
  );
}

export function isPlatformOperatorEmail(email: string | undefined | null): boolean {
  if (typeof email !== "string") return false;
  const normalized = email.trim().toLowerCase();
  if (!normalized) return false;
  const configured = process.env.PATENT_PLATFORM_OPERATOR_EMAILS;
  if (!configured) return false;
  return configured
    .split(",")
    .map((entry) => entry.trim().toLowerCase())
    .filter(Boolean)
    .includes(normalized);
}

export function normalizeOrgRole(role: unknown): OrgRole | undefined {
  if (typeof role !== "string") return undefined;
  const trimmed = role.trim();
  if (trimmed === "admin") return "tenant_admin";
  return (validOrgRoles as readonly string[]).includes(trimmed)
    ? (trimmed as OrgRole)
    : undefined;
}

export function isSafeNextPath(next: string | null | undefined): string {
  if (typeof next !== "string" || next.length === 0) return "/workspace";
  if (!next.startsWith("/") || next.startsWith("//") || /[\u0000-\u001f\u007f\\]/.test(next)) {
    return "/workspace";
  }
  try {
    const parsed = new URL(next, "https://internal.invalid");
    if (
      parsed.origin !== "https://internal.invalid" ||
      !parsed.pathname.startsWith("/") ||
      parsed.pathname.startsWith("//")
    ) {
      return "/workspace";
    }
    return `${parsed.pathname}${parsed.search}`;
  } catch {
    return "/workspace";
  }
}

export function getAccessConfig(): AccessConfig {
  const explicit = process.env.PATENT_ACCESS_MODE?.trim().toLowerCase();
  const accessMode: AccessMode =
    explicit === "open"
      ? "open"
      : explicit === "invite-only"
        ? "invite-only"
        : process.env.PATENT_WORKOS_INVITE_ONLY === "confirmed"
          ? "invite-only"
          : "invite-only";
  const rawOwnerEmail = process.env.PATENT_OWNER_EMAIL?.trim() || undefined;
  const rawProjectId = process.env.PATENT_PROJECT_ID?.trim() || undefined;
  return {
    accessMode,
    ...(rawOwnerEmail && emailPattern.test(rawOwnerEmail) ? { ownerEmail: rawOwnerEmail } : {}),
    ...(rawProjectId && projectIdPattern.test(rawProjectId) ? { projectId: rawProjectId } : {}),
  };
}

export function jsonError(
  status: number,
  code: string,
  error: string,
  details?: unknown,
): Response {
  const payload = details === undefined ? { code, error } : { code, error, details };
  return Response.json(payload, {
    status,
    headers: { "cache-control": "no-store" },
  });
}

export function jsonOk(
  body: unknown,
  status = 200,
  headers?: Record<string, string>,
): Response {
  const responseHeaders = new Headers(headers);
  if (!responseHeaders.has("cache-control")) {
    responseHeaders.set("cache-control", "no-store");
  }
  return Response.json(body, { status, headers: responseHeaders });
}

export function checkCsrfOrigin(
  request: Request,
  allowedOrigin: string,
  options?: { skipCsrfForBearer?: boolean },
): Response | null {
  const method = request.method.toUpperCase();
  if (method === "GET" || method === "HEAD") return null;
  if (options?.skipCsrfForBearer === true) return null;
  const origin = request.headers.get("origin");
  if (!allowedOrigin || !origin || origin !== allowedOrigin) {
    return jsonError(
      403,
      "CSRF_ORIGIN_MISMATCH",
      "Cross-origin or missing Origin header is not permitted.",
    );
  }
  return null;
}

export async function readJsonBody<T = unknown>(
  request: Request,
  maxBytes = DEFAULT_MAX_JSON_BYTES,
): Promise<{ ok: true; value: T } | { ok: false; response: Response }> {
  const contentType = request.headers.get("content-type")?.toLowerCase() ?? "";
  if (!contentType.includes("application/json")) {
    return {
      ok: false,
      response: jsonError(415, "UNSUPPORTED_MEDIA_TYPE", "Content-Type must be application/json."),
    };
  }
  const limit = Number.isFinite(maxBytes) && maxBytes > 0 ? Math.floor(maxBytes) : DEFAULT_MAX_JSON_BYTES;
  const contentLength = request.headers.get("content-length")?.trim();
  if (contentLength && /^\d+$/.test(contentLength) && Number(contentLength) > limit) {
    return {
      ok: false,
      response: jsonError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds maximum allowed size."),
    };
  }
  if (!request.body) {
    return {
      ok: false,
      response: jsonError(400, "INVALID_JSON", "Request body must be valid JSON."),
    };
  }
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > limit) {
        await reader.cancel().catch(() => {});
        return {
          ok: false,
          response: jsonError(413, "PAYLOAD_TOO_LARGE", "Request body exceeds maximum allowed size."),
        };
      }
      chunks.push(value);
    }
  } catch {
    await reader.cancel().catch(() => {});
    return {
      ok: false,
      response: jsonError(400, "INVALID_JSON", "Request body could not be read."),
    };
  }
  if (totalBytes === 0) {
    return {
      ok: false,
      response: jsonError(400, "INVALID_JSON", "Request body must be valid JSON."),
    };
  }
  const combined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  let text: string;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(combined);
  } catch {
    return {
      ok: false,
      response: jsonError(400, "INVALID_JSON", "Request body must be valid UTF-8 JSON."),
    };
  }
  try {
    return { ok: true, value: JSON.parse(text) as T };
  } catch {
    return {
      ok: false,
      response: jsonError(400, "INVALID_JSON", "Request body must be valid JSON."),
    };
  }
}

export function enforceInviteOnlyAccess(
  identity: { email?: string; emailVerified?: boolean } | null,
): Response | null {
  const access = getAccessConfig();
  if (access.accessMode !== "invite-only") return null;
  if (!identity) return null;
  const isOwner = Boolean(
    identity.emailVerified === true &&
    access.ownerEmail &&
    identity.email &&
    identity.email.toLowerCase() === access.ownerEmail.toLowerCase(),
  );
  if (!isOwner) {
    return jsonError(403, "INVITE_ONLY_RESTRICTED", "This workspace is invite-only.");
  }
  return null;
}

export async function guardMutatingApi<T = unknown>(
  request: Request,
  options: GuardMutatingApiOptions = {},
): Promise<
  | { ok: true; value: T; identity: UserIdentity | null }
  | { ok: false; response: Response }
> {
  const allowedOrigin = options.allowedOrigin ?? process.env.PATENT_ORIGIN?.trim() ?? "";
  if (!options.skipCsrfForBearer) {
    const method = request.method.toUpperCase();
    if (method !== "GET" && method !== "HEAD" && !allowedOrigin) {
      return {
        ok: false,
        response: jsonError(503, "ORIGIN_UNCONFIGURED", "Application origin is not configured."),
      };
    }
    const csrfFailure = checkCsrfOrigin(request, allowedOrigin, {
      skipCsrfForBearer: options.skipCsrfForBearer,
    });
    if (csrfFailure) return { ok: false, response: csrfFailure };
  }

  let identity: UserIdentity | null = null;
  if (options.readIdentity) {
    try {
      identity = await options.readIdentity();
    } catch {
      return {
        ok: false,
        response: jsonError(503, "AUTH_UNAVAILABLE", "Authentication is temporarily unavailable."),
      };
    }
    if (!identity) {
      return {
        ok: false,
        response: jsonError(401, "UNAUTHENTICATED", "Sign in to continue."),
      };
    }
    if (identity.emailVerified !== true) {
      return {
        ok: false,
        response: jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to continue."),
      };
    }
    if (options.checkInviteOnly !== false) {
      const inviteDenied = enforceInviteOnlyAccess(identity);
      if (inviteDenied) return { ok: false, response: inviteDenied };
    }
  }

  if (options.requireJson === false) {
    return { ok: true, value: undefined as T, identity };
  }
  const parsed = await readJsonBody<T>(request, options.maxBytes ?? DEFAULT_MAX_JSON_BYTES);
  if (!parsed.ok) return { ok: false, response: parsed.response };
  return { ok: true, value: parsed.value, identity };
}

function encodeBase64Url(input: string | Buffer): string {
  return Buffer.from(input).toString("base64url");
}

function signHs256Jwt(payload: Record<string, unknown>, secret: string): string {
  const headerSegment = encodeBase64Url(JSON.stringify({ alg: "HS256", typ: "JWT" }));
  const payloadSegment = encodeBase64Url(JSON.stringify(payload));
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const signature = createHmac("sha256", secret).update(signingInput, "utf8").digest("base64url");
  return `${signingInput}.${signature}`;
}

function verifyHs256Jwt(token: string, secret: string): Record<string, unknown> | null {
  if (!token || secret.length < 32) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerSegment, payloadSegment, sigSegment] = parts;
  if (!headerSegment || !payloadSegment || !sigSegment) return null;
  const signingInput = `${headerSegment}.${payloadSegment}`;
  const expectedSig = createHmac("sha256", secret).update(signingInput, "utf8").digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sigSegment, "base64url");
    if (providedSig.toString("base64url") !== sigSegment) return null;
  } catch {
    return null;
  }
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    return null;
  }
  try {
    const header = JSON.parse(Buffer.from(headerSegment, "base64url").toString("utf8")) as unknown;
    if (
      typeof header !== "object" ||
      header === null ||
      (header as Record<string, unknown>).alg !== "HS256"
    ) {
      return null;
    }
    const payload = JSON.parse(Buffer.from(payloadSegment, "base64url").toString("utf8")) as unknown;
    if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
      return null;
    }
    return payload as Record<string, unknown>;
  } catch {
    return null;
  }
}

export function isE2eTestAuthEnabled(): boolean {
  const secret = process.env.PATENT_E2E_TEST_AUTH_SECRET;
  return isLocalDevAllowed() && Boolean(secret && secret.length >= 32);
}

export function signE2eTestSession(
  payload: E2eTestSessionPayload,
  secret = process.env.PATENT_E2E_TEST_AUTH_SECRET,
): string {
  if (!isLocalDevAllowed() || !secret || secret.length < 32) {
    throw new Error("e2e_test_auth_disabled");
  }
  if (!payload.id || !payload.email || !emailPattern.test(payload.email)) {
    throw new Error("invalid_e2e_test_session_payload");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const ttl = payload.ttlSeconds ?? DEFAULT_E2E_SESSION_TTL_SECONDS;
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > 86_400) {
    throw new Error("invalid_e2e_test_session_ttl");
  }
  const orgRole = normalizeOrgRole(payload.orgRole);
  return signHs256Jwt(
    {
      aud: E2E_SESSION_AUDIENCE,
      sub: payload.id,
      email: payload.email,
      emailVerified: Boolean(payload.emailVerified),
      ...(payload.firstName !== undefined ? { firstName: payload.firstName } : {}),
      ...(payload.lastName !== undefined ? { lastName: payload.lastName } : {}),
      ...(payload.profilePictureUrl !== undefined ? { profilePictureUrl: payload.profilePictureUrl } : {}),
      ...(payload.orgId ? { orgId: payload.orgId } : {}),
      ...(orgRole ? { orgRole } : {}),
      ...(payload.orgName ? { orgName: payload.orgName } : {}),
      iat: nowSec,
      exp: nowSec + Math.floor(ttl),
    },
    secret,
  );
}

export function verifyE2eTestSession(
  cookieValue: string | null | undefined,
  secret = process.env.PATENT_E2E_TEST_AUTH_SECRET,
): (VerifiedIdentity & { id: string }) | null {
  if (!isE2eTestAuthEnabled() || !cookieValue || !secret || secret.length < 32) {
    return null;
  }
  const payload = verifyHs256Jwt(cookieValue, secret);
  if (!payload) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    payload.aud !== E2E_SESSION_AUDIENCE ||
    typeof payload.sub !== "string" ||
    payload.sub.trim().length === 0 ||
    typeof payload.email !== "string" ||
    !emailPattern.test(payload.email) ||
    typeof payload.emailVerified !== "boolean" ||
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec
  ) {
    return null;
  }
  const orgRole = normalizeOrgRole(payload.orgRole);
  const emailVerified = payload.emailVerified;
  return {
    id: payload.sub,
    email: payload.email,
    emailVerified,
    firstName: typeof payload.firstName === "string" ? payload.firstName : null,
    lastName: typeof payload.lastName === "string" ? payload.lastName : null,
    profilePictureUrl: typeof payload.profilePictureUrl === "string" ? payload.profilePictureUrl : null,
    ...(typeof payload.orgId === "string" && payload.orgId ? { orgId: payload.orgId } : {}),
    ...(orgRole ? { orgRole } : {}),
    ...(typeof payload.orgName === "string" && payload.orgName ? { orgName: payload.orgName } : {}),
    platformOperator: emailVerified ? isPlatformOperatorEmail(payload.email) : false,
  };
}

function resolveWordAddinSecret(explicitSecret?: string): string | null {
  if (typeof explicitSecret === "string" && explicitSecret.length >= 32) {
    return explicitSecret;
  }
  const envSecret = process.env.PATENT_WORD_ADDIN_TOKEN_SECRET;
  if (typeof envSecret === "string" && envSecret.length >= 32) {
    return envSecret;
  }
  if (isLocalDevAllowed()) {
    const cookiePassword = process.env.WORKOS_COOKIE_PASSWORD;
    if (typeof cookiePassword === "string" && cookiePassword.length >= 32) {
      return Buffer.from(
        hkdfSync(
          "sha256",
          Buffer.from(cookiePassword, "utf8"),
          WORD_ADDIN_HKDF_SALT,
          WORD_ADDIN_HKDF_INFO,
          32,
        ),
      ).toString("base64url");
    }
  }
  return null;
}

export function signWordAddinBearer(
  claims: WordAddinBearerClaims,
  secret?: string,
): string {
  const signingSecret = resolveWordAddinSecret(secret);
  if (!signingSecret) {
    throw new Error("word_addin_token_secret_unconfigured");
  }
  if (!claims.sub || !claims.sub.trim() || !claims.email || !emailPattern.test(claims.email)) {
    throw new Error("invalid_word_addin_claims");
  }
  const ttl = claims.ttlSeconds ?? MAX_WORD_ADDIN_TOKEN_TTL_SECONDS;
  if (!Number.isFinite(ttl) || ttl <= 0 || ttl > MAX_WORD_ADDIN_TOKEN_TTL_SECONDS) {
    throw new Error("invalid_word_addin_token_ttl");
  }
  const nowSec = Math.floor(Date.now() / 1000);
  const orgRole = normalizeOrgRole(claims.orgRole);
  return signHs256Jwt(
    {
      aud: WORD_ADDIN_AUDIENCE,
      sub: claims.sub,
      email: claims.email,
      emailVerified: Boolean(claims.emailVerified),
      ...(claims.orgId ? { orgId: claims.orgId } : {}),
      ...(orgRole ? { orgRole } : {}),
      ...(claims.orgName ? { orgName: claims.orgName } : {}),
      ...(claims.firstName !== undefined ? { firstName: claims.firstName } : {}),
      ...(claims.lastName !== undefined ? { lastName: claims.lastName } : {}),
      iat: nowSec,
      exp: nowSec + Math.floor(ttl),
    },
    signingSecret,
  );
}

export function verifyWordAddinBearer(
  authorizationOrToken: string | null | undefined,
  secret?: string,
): VerifiedWordAddinBearer | null {
  if (typeof authorizationOrToken !== "string") return null;
  const trimmed = authorizationOrToken.trim();
  if (!trimmed) return null;
  let token = trimmed;
  if (/\s/.test(trimmed)) {
    const match = /^bearer\s+(\S+)$/i.exec(trimmed);
    if (!match) return null;
    token = match[1];
  }
  const signingSecret = resolveWordAddinSecret(secret);
  if (!signingSecret) return null;
  const payload = verifyHs256Jwt(token, signingSecret);
  if (!payload) return null;
  const nowSec = Math.floor(Date.now() / 1000);
  if (
    payload.aud !== WORD_ADDIN_AUDIENCE ||
    typeof payload.sub !== "string" ||
    payload.sub.trim().length === 0 ||
    typeof payload.email !== "string" ||
    !emailPattern.test(payload.email) ||
    typeof payload.emailVerified !== "boolean" ||
    typeof payload.iat !== "number" ||
    !Number.isFinite(payload.iat) ||
    typeof payload.exp !== "number" ||
    !Number.isFinite(payload.exp) ||
    payload.exp <= nowSec ||
    payload.exp - payload.iat <= 0 ||
    payload.exp - payload.iat > MAX_WORD_ADDIN_TOKEN_TTL_SECONDS ||
    payload.exp - nowSec > MAX_WORD_ADDIN_TOKEN_TTL_SECONDS
  ) {
    return null;
  }
  const orgRole = normalizeOrgRole(payload.orgRole);
  const emailVerified = payload.emailVerified;
  return {
    id: payload.sub,
    email: payload.email,
    emailVerified,
    firstName: typeof payload.firstName === "string" ? payload.firstName : null,
    lastName: typeof payload.lastName === "string" ? payload.lastName : null,
    ...(typeof payload.orgId === "string" && payload.orgId ? { orgId: payload.orgId } : {}),
    ...(orgRole ? { orgRole } : {}),
    ...(typeof payload.orgName === "string" && payload.orgName ? { orgName: payload.orgName } : {}),
    platformOperator: emailVerified ? isPlatformOperatorEmail(payload.email) : false,
    aud: WORD_ADDIN_AUDIENCE,
    exp: payload.exp,
  };
}

export function authNextCookieOptions(origin: string, expired = false) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    secure: origin.startsWith("https://"),
    path: "/",
    maxAge: expired ? 0 : AUTH_NEXT_TTL_SECONDS,
  };
}

export function serializeExpiredAuthNextCookie(origin: string): string {
  const parts = [
    `${AUTH_NEXT_COOKIE_NAME}=`,
    "Path=/",
    "Max-Age=0",
    "HttpOnly",
    "SameSite=Lax",
  ];
  if (origin.startsWith("https://")) parts.push("Secure");
  return parts.join("; ");
}
