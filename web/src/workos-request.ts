import { authkit } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import type { ReadIdentity } from "./access";
import type { WorkosConfig } from "./workos-config";

export async function withWorkosRequest(
  request: NextRequest,
  access: WorkosConfig | null,
  run: (identity: ReadIdentity) => Promise<Response>,
): Promise<Response> {
  let refreshedCookies: string[] = [];
  const response = await run(async () => {
    if (!access) return null;
    // Verify the actual cookie; direct APIs cannot trust caller-supplied auth headers.
    const { session, headers } = await authkit(request, { redirectUri: access.redirectUri });
    if (!session.user) return null;
    refreshedCookies = headers.getSetCookie();
    return {
      id: session.user.id,
      email: session.user.email,
      emailVerified: session.user.emailVerified && !session.impersonator,
      firstName: session.user.firstName,
      lastName: session.user.lastName,
      profilePictureUrl: session.user.profilePictureUrl,
    };
  });
  for (const cookie of refreshedCookies) response.headers.append("set-cookie", cookie);
  return response;
}
