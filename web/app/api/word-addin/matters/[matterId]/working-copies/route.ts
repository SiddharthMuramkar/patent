import type { NextRequest } from "next/server";
import { makeMatterWorkflowOperations } from "../../../../../../src/matter-workflows";
import { makeWordAddinOperations, snapshotCipherFromEnv } from "../../../../../../src/word-addin";
import { getWebDatabasePool } from "../../../../../../src/database";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";

function withRoute(request: NextRequest, run: (ops: ReturnType<typeof makeWordAddinOperations>) => Promise<Response>) {
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    run(makeWordAddinOperations(getWebDatabasePool(), identity, { snapshotCipher: snapshotCipherFromEnv() ?? undefined })));
}


export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  const body = await request.json().catch(() => null);
  return withRoute(request, (ops) => ops.issueWorkingCopy(matterId, body));
}

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeMatterWorkflowOperations(getWebDatabasePool(), identity).getWordAddinOverview(matterId));
}
