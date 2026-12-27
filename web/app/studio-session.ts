import { withAuth } from "@workos-inc/authkit-nextjs";
import {
  isOwnerIdentity,
  workspaceProjectId,
  type UserIdentity,
} from "../src/access";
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
    const { user, impersonator } = await withAuth();
    if (!user) return { state: "signed-out", config };
    const identity: UserIdentity = {
      id: user.id,
      email: user.email,
      emailVerified: user.emailVerified && !impersonator,
      firstName: user.firstName,
      lastName: user.lastName,
      profilePictureUrl: user.profilePictureUrl,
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
