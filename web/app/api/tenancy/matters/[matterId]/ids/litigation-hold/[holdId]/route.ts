import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../../../src/database";
import { makeSearchGovernanceOperations } from "../../../../../../../../src/search-sandbox";
import { getWorkosConfig } from "../../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../../src/workos-request";

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string; holdId: string }> }) {
  const { matterId, holdId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), async (identity) =>
    makeSearchGovernanceOperations(getWebDatabasePool(), identity).releaseLitigationHold(
      holdId, await request.json().catch(() => null), matterId));
}
