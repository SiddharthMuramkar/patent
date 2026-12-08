import { authkit } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../src/database";
import { readLookupPolicy } from "../../../src/public-reference-approval";
import { reservePublicReferenceAttempt } from "../../../src/public-reference-quota";
import { makePublicReferenceLookup } from "../../../src/public-references";
import { getWorkosConfig } from "../../../src/workos-config";

export async function POST(request: NextRequest) {
  const access = getWorkosConfig();
  let refreshedCookies: string[] = [];
  const lookup = makePublicReferenceLookup({
    access,
    identity: async () => {
      if (!access) return null;
      const { session, headers } = await authkit(request, { redirectUri: access.redirectUri });
      if (!session.user) return null;
      refreshedCookies = headers.getSetCookie();
      return { email: session.user.email, emailVerified: session.user.emailVerified && !session.impersonator };
    },
    policy: () => access ? readLookupPolicy(access.origin) : null,
    reserve: (limit) => reservePublicReferenceAttempt(getWebDatabasePool(), limit),
    send: fetch,
  });
  const response = await lookup(request);
  for (const cookie of refreshedCookies) response.headers.append("set-cookie", cookie);
  return response;
}
