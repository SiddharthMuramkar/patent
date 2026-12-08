import { getSignInUrl } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import { getWorkosConfig } from "../../src/workos-config";
import { jobIdPattern } from "../../src/jobs";

export async function GET(request: NextRequest) {
  const headers = { "cache-control": "private, no-store" };
  const config = getWorkosConfig();
  if (config) {
    try {
      const job = request.nextUrl.searchParams.get("job");
      const url = await getSignInUrl({
        redirectUri: config.redirectUri,
        returnTo: job && jobIdPattern.test(job) ? `/?job=${job}` : "/",
      });
      return new Response(null, { status: 303, headers: { ...headers, location: url } });
    } catch {
      process.stderr.write("web.auth_sign_in_failed\n");
    }
  }
  return new Response("Sign-in is temporarily unavailable.", { status: 503, headers });
}
