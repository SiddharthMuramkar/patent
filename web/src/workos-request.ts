import { authkit } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import type { ReadIdentity, UserIdentity } from "./access";
import {
  E2E_SESSION_COOKIE_NAME,
  checkCsrfOrigin,
  enforceInviteOnlyAccess,
  isE2eTestAuthEnabled,
  isLocalDevAllowed,
  isPlatformOperatorEmail,
  normalizeOrgRole,
  verifyE2eTestSession,
  verifyWordAddinBearer,
} from "./api-guard";
import type { WorkosConfig } from "./workos-config";

export type WorkosIdentity = UserIdentity & {
  platformOperator: boolean;
};

export type WorkosRequestOptions = {
  allowWordAddinBearer?: boolean;
  skipCsrf?: boolean;
};

type CachedIdentityResult = {
  identity: WorkosIdentity | null;
  refreshedCookies: string[];
};

type CacheEntry = {
  allowBearer: boolean;
  promise: Promise<CachedIdentityResult>;
};

const requestIdentityCache = new WeakMap<Request, CacheEntry>();

function isWordAddinPath(request: NextRequest): boolean {
  const pathname = request.nextUrl?.pathname ?? new URL(request.url).pathname;
  if (pathname.includes("..") || pathname === "/api/word-addin/token") return false;
  return pathname === "/api/word-addin" || pathname.startsWith("/api/word-addin/");
}

function readCookieValue(request: NextRequest, name: string): string | undefined {
  const fromNext = request.cookies?.get?.(name)?.value;
  if (fromNext !== undefined) return fromNext;
  const header = request.headers.get("cookie");
  if (!header) return undefined;
  for (const part of header.split(";")) {
    const eq = part.indexOf("=");
    if (eq === -1) continue;
    if (part.slice(0, eq).trim() === name) {
      return decodeURIComponent(part.slice(eq + 1).trim());
    }
  }
  return undefined;
}

async function resolveRequestIdentity(
  request: NextRequest,
  access: WorkosConfig | null,
  allowBearer: boolean,
): Promise<CachedIdentityResult> {
  if (allowBearer) {
    const authHeader = request.headers.get("authorization");
    if (authHeader && /^bearer\s+/i.test(authHeader.trim())) {
      const verified = verifyWordAddinBearer(authHeader);
      if (!verified) return { identity: null, refreshedCookies: [] };
      return {
        identity: {
          id: verified.id,
          email: verified.email,
          emailVerified: verified.emailVerified,
          firstName: verified.firstName,
          lastName: verified.lastName,
          ...(verified.orgId ? { orgId: verified.orgId } : {}),
          ...(verified.orgRole ? { orgRole: verified.orgRole } : {}),
          ...(verified.orgName ? { orgName: verified.orgName } : {}),
          platformOperator: verified.platformOperator,
        },
        refreshedCookies: [],
      };
    }
  }

  if (isE2eTestAuthEnabled()) {
    const e2eCookie = readCookieValue(request, E2E_SESSION_COOKIE_NAME);
    if (e2eCookie) {
      const verified = verifyE2eTestSession(e2eCookie);
      if (!verified) return { identity: null, refreshedCookies: [] };
      return { identity: verified, refreshedCookies: [] };
    }
  }

  if (!access) return { identity: null, refreshedCookies: [] };
  // Verify the actual cookie; direct APIs cannot trust caller-supplied auth headers.
  const { session, headers } = await authkit(request, { redirectUri: access.redirectUri });
  if (!session.user) return { identity: null, refreshedCookies: [] };
  const emailVerified = session.user.emailVerified && !session.impersonator;
  const orgRole = normalizeOrgRole(session.role);
  return {
    identity: {
      id: session.user.id,
      email: session.user.email,
      emailVerified,
      firstName: session.user.firstName,
      lastName: session.user.lastName,
      profilePictureUrl: session.user.profilePictureUrl,
      ...(session.organizationId ? { orgId: session.organizationId } : {}),
      ...(orgRole ? { orgRole } : {}),
      platformOperator: emailVerified ? isPlatformOperatorEmail(session.user.email) : false,
    },
    refreshedCookies: headers.getSetCookie(),
  };
}

export async function withWorkosRequest(
  request: NextRequest,
  access: WorkosConfig | null,
  run: (identity: ReadIdentity) => Promise<Response>,
  options?: WorkosRequestOptions,
): Promise<Response> {
  const allowBearer = options?.allowWordAddinBearer ?? isWordAddinPath(request);
  const hasBearer = allowBearer && /^bearer\s+\S+$/i.test((request.headers.get("authorization") ?? "").trim());
  const method = request.method.toUpperCase();
  if (!options?.skipCsrf && !hasBearer && method !== "GET" && method !== "HEAD" && method !== "OPTIONS") {
    const requestOrigin = request.nextUrl?.origin ?? new URL(request.url).origin;
    const allowedOrigin = access?.origin || process.env.PATENT_ORIGIN?.trim() || (isLocalDevAllowed() ? requestOrigin : "");
    const csrfDenied = checkCsrfOrigin(request, allowedOrigin);
    if (csrfDenied) return csrfDenied;
  }

  let refreshedCookies: string[] = [];
  const readIdentity: ReadIdentity = async () => {
    let entry = requestIdentityCache.get(request);
    if (!entry || entry.allowBearer !== allowBearer) {
      entry = {
        allowBearer,
        promise: resolveRequestIdentity(request, access, allowBearer),
      };
      requestIdentityCache.set(request, entry);
    }
    const resolved = await entry.promise;
    refreshedCookies = resolved.refreshedCookies;
    return resolved.identity;
  };
  const identity = await readIdentity();
  if (identity) {
    const inviteDenied = enforceInviteOnlyAccess(identity);
    if (inviteDenied) return inviteDenied;
  }
  const response = await run(readIdentity);
  for (const cookie of refreshedCookies) response.headers.append("set-cookie", cookie);
  return response;
}
