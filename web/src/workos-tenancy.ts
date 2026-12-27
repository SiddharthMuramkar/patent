import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "./database";
import { makeTenancyOperations } from "./tenancy";
import { getWorkosConfig } from "./workos-config";
import { withWorkosRequest } from "./workos-request";

export function withTenancy(
  request: NextRequest,
  run: (ops: ReturnType<typeof makeTenancyOperations>) => Promise<Response>,
): Promise<Response> {
  const config = getWorkosConfig();
  return withWorkosRequest(request, config, (identity) =>
    run(makeTenancyOperations(getWebDatabasePool(), identity)));
}
