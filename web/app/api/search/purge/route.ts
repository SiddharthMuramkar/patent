import type { NextRequest } from "next/server";
import { makeSearchSandboxOperations, getSearchDatabasePool } from "../../../../src/search-sandbox";

export async function POST(_request: NextRequest) {
  const ops = makeSearchSandboxOperations(getSearchDatabasePool(), {
    sessionSecret: process.env.PATENT_SEARCH_SESSION_SECRET ?? "",
  });
  return ops.purgeExpiredHits();
}
