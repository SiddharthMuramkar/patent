import type { NextRequest } from "next/server";
import { getSearchDatabasePool, getSearchSessionSecret, makeSearchSandboxOperations } from "../../../../../../src/search-sandbox";

export async function POST(request: NextRequest, context: { params: Promise<{ queryId: string }> }) {
  const { queryId } = await context.params;
  const ops = makeSearchSandboxOperations(getSearchDatabasePool(), {
    sessionSecret: getSearchSessionSecret(),
  });
  const token = request.headers.get("x-search-session") ?? request.headers.get("authorization");
  return ops.approveDispatch(token, queryId, await request.json().catch(() => null));
}
