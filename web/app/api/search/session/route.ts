import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../src/database";
import { getSearchDatabasePool, getSearchSessionSecret, makeSearchSandboxOperations } from "../../../../src/search-sandbox";
import { makeTenancyOperations } from "../../../../src/tenancy";
import { getWorkosConfig } from "../../../../src/workos-config";
import { withWorkosRequest } from "../../../../src/workos-request";

export async function POST(request: NextRequest) {
  const config = getWorkosConfig();
  return withWorkosRequest(request, config, async (readIdentity) => {
    const tenancy = makeTenancyOperations(getWebDatabasePool(), readIdentity);
    const contextResponse = await tenancy.context();
    if (contextResponse.status !== 200) return contextResponse;
    const context = await contextResponse.json() as { tenantId: string; userId: string };
    const input = await request.json().catch(() => null) as { matterId?: string | null } | null;
    const ops = makeSearchSandboxOperations(getSearchDatabasePool(), {
      sessionSecret: getSearchSessionSecret(),
    });
    return ops.issueSession({
      tenantId: context.tenantId,
      actorUserId: context.userId,
      matterId: input?.matterId ?? null,
    });
  });
}
