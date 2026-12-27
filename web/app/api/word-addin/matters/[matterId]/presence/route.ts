import type { NextRequest } from "next/server";
import { makeWordAddinCollabOperations } from "../../../../../../src/word-addin-collab";
import { getWebDatabasePool } from "../../../../../../src/database";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";

function withRoute(request: NextRequest, run: (ops: ReturnType<typeof makeWordAddinCollabOperations>) => Promise<Response>) {
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    run(makeWordAddinCollabOperations(getWebDatabasePool(), identity)));
}


export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withRoute(request, (ops) => ops.listPresence(matterId));
}