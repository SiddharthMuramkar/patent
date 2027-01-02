import type { NextRequest } from "next/server";
import { getSearchDatabasePool, getSearchSessionSecret, makeSearchSandboxOperations } from "../../../../src/search-sandbox";

export async function POST(request: NextRequest) {
  const ops = makeSearchSandboxOperations(getSearchDatabasePool(), {
    sessionSecret: getSearchSessionSecret(),
  });
  const token = request.headers.get("x-search-session") ?? request.headers.get("authorization");
  return ops.requestManualInpass(token, await request.json().catch(() => null));
}
