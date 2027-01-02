import type { NextRequest } from "next/server";
import { isPlatformOperatorEmail, jsonError } from "../../../../src/api-guard";
import { getSearchDatabasePool, getSearchSessionSecret, makeSearchSandboxOperations } from "../../../../src/search-sandbox";
import { getWorkosConfig } from "../../../../src/workos-config";
import { withWorkosRequest } from "../../../../src/workos-request";

export async function POST(request: NextRequest) {
  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const identity = await readIdentity();
    if (!identity || identity.emailVerified !== true) {
      return jsonError(401, "UNAUTHENTICATED", "Sign in to trigger search retention purge.");
    }
    if (!isPlatformOperatorEmail(identity.email)) {
      return jsonError(403, "FORBIDDEN", "Only a platform operator can trigger global search retention purge.");
    }
    const ops = makeSearchSandboxOperations(getSearchDatabasePool(), {
      sessionSecret: getSearchSessionSecret(),
    });
    return ops.purgeExpiredHits();
  });
}
