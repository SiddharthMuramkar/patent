import type { NextRequest } from "next/server";
import { makeJobOperations } from "./jobs";
import { getJobStore } from "./database";
import { getWorkosConfig } from "./workos-config";
import { withWorkosRequest } from "./workos-request";

export function withWorkosJobs(
  request: NextRequest,
  run: (ops: ReturnType<typeof makeJobOperations>) => Promise<Response>,
): Promise<Response> {
  const config = getWorkosConfig();
  return withWorkosRequest(request, config, (identity) => run(makeJobOperations(config, identity, getJobStore)));
}
