import { authkit } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import { makeJobOperations } from "./jobs";
import { getJobStore } from "./database";
import { getWorkosConfig } from "./workos-config";

export async function withWorkosJobs(
  request: NextRequest,
  run: (ops: ReturnType<typeof makeJobOperations>) => Promise<Response>,
): Promise<Response> {
  const config = getWorkosConfig();
  let setCookies: string[] = [];
  const operations = makeJobOperations(config, async () => {
    if (!config) return null;
    // Validate the actual cookie on every direct API request, not an inbound auth header.
    const { session, headers } = await authkit(request, { redirectUri: config.redirectUri });
    if (!session.user) return null;
    setCookies = headers.getSetCookie();
    return { email: session.user.email, emailVerified: session.user.emailVerified && !session.impersonator };
  }, getJobStore);
  const response = await run(operations);
  for (const cookie of setCookies) response.headers.append("set-cookie", cookie);
  return response;
}
