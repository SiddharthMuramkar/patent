import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../../../../src/database";
import { makeIdsLedgerOperations } from "../../../../../../../../../src/ids-ledger";
import { getWorkosConfig } from "../../../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../../../src/workos-request";

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string; submissionId: string }> }) {
  const { matterId, submissionId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeIdsLedgerOperations(getWebDatabasePool(), identity).generateIdsArtifacts(matterId, submissionId));
}
