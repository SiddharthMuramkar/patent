import { withAuth } from "@workos-inc/authkit-nextjs";
import {
  isOwnerIdentity,
  workspaceProjectId,
  type OrgRole,
  type UserIdentity,
} from "../src/access";

const orgRoles: readonly string[] = ["tenant_owner", "tenant_admin", "practitioner", "searcher", "member"];
import { getWorkosConfig, type WorkosConfig } from "../src/workos-config";

export type StudioSession =
  | {
      state: "authenticated";
      config: WorkosConfig;
      user: UserIdentity;
      projectId: string;
      isOwner: boolean;
    }
  | { state: "unverified"; config: WorkosConfig; user: UserIdentity }
  | { state: "restricted"; config: WorkosConfig; user: UserIdentity }
  | { state: "signed-out"; config: WorkosConfig }
  | { state: "preview" }
  | { state: "unavailable" };

export async function readStudioSession(): Promise<StudioSession> {
  const config = getWorkosConfig();
  if (!config) {
    return { state: process.env.VERCEL_ENV === "preview" ? "preview" : "unavailable" };
  }
  try {
    const { user, impersonator, organizationId, role } = await withAuth();
    if (!user) return { state: "signed-out", config };
    const orgRole = typeof role === "string" && orgRoles.includes(role) ? role as OrgRole : undefined;
    const identity: UserIdentity = {
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified && !impersonator,
      firstName: user.firstName,
      lastName: user.lastName,
      profilePictureUrl: user.profilePictureUrl,
      ...(organizationId ? { orgId: organizationId } : {}),
      ...(orgRole ? { orgRole } : {}),
    };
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
  } catch {
    process.stderr.write("web.auth_page_failed\n");
    return { state: "unavailable" };
  }
}
