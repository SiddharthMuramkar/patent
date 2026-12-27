import type { NextRequest } from "next/server";
import { makeWordAddinOperations, snapshotCipherFromEnv } from "../../../../../../src/word-addin";
import { getWebDatabasePool } from "../../../../../../src/database";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";

function withRoute(request: NextRequest, run: (ops: ReturnType<typeof makeWordAddinOperations>) => Promise<Response>) {
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    run(makeWordAddinOperations(getWebDatabasePool(), identity, { snapshotCipher: snapshotCipherFromEnv() ?? undefined })));
}


export async function GET(request: NextRequest, context: { params: Promise<{ workingCopyId: string }> }) {
  const { workingCopyId } = await context.params;
  return withRoute(request, (ops) => ops.downloadWorkingCopy(workingCopyId));
}