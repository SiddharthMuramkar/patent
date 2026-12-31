import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../../../src/database";
import { makeNationalPhaseOperations } from "../../../../../../../../src/national-phase";
import { getWorkosConfig } from "../../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../../src/workos-request";

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), (readIdentity) =>
    makeNationalPhaseOperations(getWebDatabasePool(), readIdentity).listHandoffs(matterId));
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  const body = await request.json().catch(() => null);
  return withWorkosRequest(request, getWorkosConfig(), (readIdentity) =>
    makeNationalPhaseOperations(getWebDatabasePool(), readIdentity).createNationalPhaseHandoff(matterId, body));
}
