import { handleAuth } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import { signInPath } from "../../src/studio-paths";
import { getWorkosConfig } from "../../src/workos-config";

export async function GET(request: NextRequest) {
  const headers = { "cache-control": "private, no-store", vary: "Cookie" };
  const config = getWorkosConfig();
  if (!config) return new Response("Sign-in is temporarily unavailable.", { status: 503, headers });
  return handleAuth({
    baseURL: config.origin,
    returnPathname: "/workspace",
    onError: ({ request: failedRequest }) => {
      process.stderr.write("web.auth_callback_failed\n");
      const failedUrl = failedRequest.nextUrl ?? new URL(failedRequest.url);
      const errorCode = failedUrl.searchParams.get("error") === "access_denied" ? "cancelled" : "auth_failed";
      return new Response(null, {
        status: 303,
        headers: { ...headers, location: new URL(signInPath(undefined, errorCode), config.origin).toString() },
      });
    },
  })(request);
}
