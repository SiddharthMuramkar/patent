import { withAuth } from "@workos-inc/authkit-nextjs";
import { cookies } from "next/headers";
import {
  isOwnerIdentity,
  workspaceProjectId,
  type UserIdentity,
} from "../src/access";
import {
  E2E_SESSION_COOKIE_NAME,
  getAccessConfig,
  isE2eTestAuthEnabled,
  isPlatformOperatorEmail,
  normalizeOrgRole,
  verifyE2eTestSession,
} from "../src/api-guard";
import { getWorkosConfig, type WorkosConfig } from "../src/workos-config";

export type StudioUserIdentity = UserIdentity & {
  platformOperator?: boolean;
};

export type StudioSession =
  | {
      state: "authenticated";
      config: WorkosConfig;
      user: StudioUserIdentity;
      projectId: string;
      isOwner: boolean;
    }
  | { state: "unverified"; config: WorkosConfig; user: StudioUserIdentity }
  | { state: "restricted"; config: WorkosConfig; user: StudioUserIdentity }
  | { state: "signed-out"; config: WorkosConfig }
  | { state: "preview" }
  | { state: "unavailable" };

function buildLocalE2eFallbackConfig(): WorkosConfig {
  const origin = process.env.PATENT_ORIGIN?.trim() || "http://localhost:3000";
  const access = getAccessConfig();
  return {
    origin,
    accessMode: access.accessMode,
    clientId: "e2e-local",
    redirectUri: `${origin}/callback`,
    googleRedirectUri: `${origin}/auth/google/callback`,
    ...(access.ownerEmail ? { ownerEmail: access.ownerEmail } : {}),
    ...(access.projectId ? { projectId: access.projectId } : {}),
  };
}

function classifyIdentity(config: WorkosConfig, identity: StudioUserIdentity): StudioSession {
  if (!identity.emailVerified) {
    return { state: "unverified", config, user: identity };
  }
  const projectId = workspaceProjectId(config, identity);
  if (!projectId) {
    return { state: "restricted", config, user: identity };
  }
  return {
    state: "authenticated",
    config,
    user: identity,
    projectId,
    isOwner: isOwnerIdentity(config, identity),
  };
}

export async function readStudioSession(): Promise<StudioSession> {
  const config = getWorkosConfig();

  if (isE2eTestAuthEnabled()) {
    try {
      const e2eCookie = (await cookies()).get(E2E_SESSION_COOKIE_NAME)?.value;
      if (e2eCookie) {
        const verified = verifyE2eTestSession(e2eCookie);
        const effectiveConfig = config ?? buildLocalE2eFallbackConfig();
        if (!verified) return { state: "signed-out", config: effectiveConfig };
        return classifyIdentity(effectiveConfig, verified);
      }
    } catch {
      process.stderr.write("web.auth_e2e_session_failed\n");
    }
  }

  if (!config) {
    return { state: process.env.VERCEL_ENV === "preview" ? "preview" : "unavailable" };
  }
  try {
    const { user, impersonator, organizationId, role } = await withAuth();
    if (!user) return { state: "signed-out", config };
    const emailVerified = user.emailVerified && !impersonator;
    const orgRole = normalizeOrgRole(role);
    const identity: StudioUserIdentity = {
      id: user.id,
      email: user.email,
      emailVerified,
      firstName: user.firstName,
      lastName: user.lastName,
      profilePictureUrl: user.profilePictureUrl,
      ...(organizationId ? { orgId: organizationId } : {}),
      ...(orgRole ? { orgRole } : {}),
      platformOperator: emailVerified ? isPlatformOperatorEmail(user.email) : false,
    };
    return classifyIdentity(config, identity);
  } catch {
    process.stderr.write("web.auth_page_failed\n");
    return { state: "unavailable" };
  }
}
