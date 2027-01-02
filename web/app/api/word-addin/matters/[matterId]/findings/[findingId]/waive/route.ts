import type { NextRequest } from "next/server";
import { makeWordAddinOperations, snapshotCipherFromEnv } from "../../../../../../../../src/word-addin";
import { getWebDatabasePool } from "../../../../../../../../src/database";
import { getWorkosConfig } from "../../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../../src/workos-request";

function withRoute(request: NextRequest, run: (ops: ReturnType<typeof makeWordAddinOperations>) => Promise<Response>) {
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    run(makeWordAddinOperations(getWebDatabasePool(), identity, { snapshotCipher: snapshotCipherFromEnv() ?? undefined })));
}


export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string; findingId: string }> }) {
  const { matterId, findingId } = await context.params;
  const body = await request.json().catch(() => null);
  return withRoute(request, (ops) => ops.waiveFinding(matterId, findingId, body));
}