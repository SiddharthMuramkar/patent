import { withAuth } from "@workos-inc/authkit-nextjs";
import { authorizationFailure } from "../src/access";
import { getWorkosConfig } from "../src/workos-config";

export async function readStudioSession() {
  const config = getWorkosConfig();
  if (!config) return { state: process.env.VERCEL_ENV === "preview" ? "preview" : "unavailable" } as const;
  try {
    const { user, impersonator } = await withAuth();
    const failure = authorizationFailure(config, user ? {
      email: user.email, emailVerified: user.emailVerified && !impersonator,
    } : null, config.projectId);
    if (failure === null) return { state: "owner", config } as const;
    return { state: failure === 401 ? "signed-out" : "restricted" } as const;
  } catch {
    process.stderr.write("web.auth_page_failed\n");
    return { state: "unavailable" } as const;
  }
}
