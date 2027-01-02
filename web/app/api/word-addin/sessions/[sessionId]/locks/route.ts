import type { NextRequest } from "next/server";
import { makeWordAddinCollabOperations } from "../../../../../../src/word-addin-collab";
import { getWebDatabasePool } from "../../../../../../src/database";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";

function withRoute(request: NextRequest, run: (ops: ReturnType<typeof makeWordAddinCollabOperations>) => Promise<Response>) {
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    run(makeWordAddinCollabOperations(getWebDatabasePool(), identity)));
}


export async function POST(request: NextRequest, context: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await context.params;
  const body = await request.json().catch(() => null);
  return withRoute(request, (ops) => ops.acquireLock(sessionId, body));
}

export async function DELETE(request: NextRequest, context: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await context.params;
  const anchorTag = request.nextUrl.searchParams.get("anchorTag") ?? "";
  return withRoute(request, (ops) => ops.releaseLock(sessionId, anchorTag));
}