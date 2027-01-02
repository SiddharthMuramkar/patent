import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../../src/database";
import { makeSearchGovernanceOperations } from "../../../../../../../src/search-sandbox";
import { getWorkosConfig } from "../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../src/workos-request";

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeSearchGovernanceOperations(getWebDatabasePool(), identity).listLitigationHolds(matterId));
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), async (identity) =>
    makeSearchGovernanceOperations(getWebDatabasePool(), identity).setLitigationHold(
      matterId, await request.json().catch(() => null)));
}
