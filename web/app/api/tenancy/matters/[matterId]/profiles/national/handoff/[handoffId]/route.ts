import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../../../../src/database";
import { makeNationalPhaseOperations } from "../../../../../../../../../src/national-phase";
import { getWorkosConfig } from "../../../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../../../src/workos-request";

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string; handoffId: string }> }) {
  const { matterId, handoffId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), (readIdentity) =>
    makeNationalPhaseOperations(getWebDatabasePool(), readIdentity).getHandoff(matterId, handoffId));
}
