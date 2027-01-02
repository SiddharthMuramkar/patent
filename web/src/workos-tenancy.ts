import type { NextRequest } from "next/server";
import { enforceInviteOnlyAccess } from "./api-guard";
import { getWebDatabasePool } from "./database";
import { makeTenancyOperations } from "./tenancy";
import { getWorkosConfig } from "./workos-config";
import { withWorkosRequest, type WorkosIdentity } from "./workos-request";

export function withTenancy(
  request: NextRequest,
  run: (ops: ReturnType<typeof makeTenancyOperations>) => Promise<Response>,
): Promise<Response> {
  const config = getWorkosConfig();
  return withWorkosRequest(request, config, async (readIdentity) => {
    const identity = await readIdentity();
    if (identity) {
      const denied = enforceInviteOnlyAccess(identity);
      if (denied) return denied;
    }
    const platformOperator = Boolean((identity as WorkosIdentity | null)?.platformOperator);
    const ops = makeTenancyOperations(getWebDatabasePool(), readIdentity);
    const wrappedOps: ReturnType<typeof makeTenancyOperations> = {
      ...ops,
      async context() {
        const res = await ops.context();
        if (res.status !== 200) return res;
        try {
          const data = (await res.clone().json()) as Record<string, unknown>;
          const headers = new Headers(res.headers);
          headers.delete("content-length");
          return Response.json(
            { ...data, platformOperator },
            { status: res.status, headers },
          );
        } catch {
          return res;
        }
      },
    };
    return run(wrappedOps);
  });
}
