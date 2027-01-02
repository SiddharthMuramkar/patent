import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../src/database";
import { makeTenancyOperations } from "../../../../src/tenancy";
import { getWorkosConfig } from "../../../../src/workos-config";
import { withWorkosRequest } from "../../../../src/workos-request";

export async function GET(request: NextRequest) {
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeTenancyOperations(getWebDatabasePool(), identity).listMatters());
}
