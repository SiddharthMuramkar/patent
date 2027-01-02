import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../src/database";
import { makeMatterWorkflowOperations } from "../../../../../../src/matter-workflows";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeMatterWorkflowOperations(getWebDatabasePool(), identity).getMatterGovernance(matterId),
  );
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  const body = await request.json().catch(() => null);
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeMatterWorkflowOperations(getWebDatabasePool(), identity).mutateMatterGovernance(matterId, body),
  );
}
