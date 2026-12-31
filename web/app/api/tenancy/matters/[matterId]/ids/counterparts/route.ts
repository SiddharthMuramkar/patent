import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../../src/database";
import { makeIdsLedgerOperations } from "../../../../../../../src/ids-ledger";
import { getWorkosConfig } from "../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../src/workos-request";

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeIdsLedgerOperations(getWebDatabasePool(), identity).listForeignCounterparts(matterId));
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), async (identity) =>
    makeIdsLedgerOperations(getWebDatabasePool(), identity).upsertForeignCounterpart(
      matterId, await request.json().catch(() => null)));
}
