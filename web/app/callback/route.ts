import { handleAuth } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import {
  AUTH_NEXT_COOKIE_NAME,
  isSafeNextPath,
  serializeExpiredAuthNextCookie,
} from "../../src/api-guard";
import { queryTrackingJob, signInPath } from "../../src/studio-paths";
import { getWorkosConfig } from "../../src/workos-config";

function clearNextCookie(response: Response, origin: string): Response {
  const cookieHeader = serializeExpiredAuthNextCookie(origin);
  try {
    response.headers.append("set-cookie", cookieHeader);
    return response;
  } catch {
    const headers = new Headers(response.headers);
    headers.append("set-cookie", cookieHeader);
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  }
}

export async function GET(request: NextRequest) {
  const headers = { "cache-control": "private, no-store", vary: "Cookie" };
  const config = getWorkosConfig();
  if (!config) return new Response("Sign-in is temporarily unavailable.", { status: 503, headers });
  const nextCookie = request.cookies?.get?.(AUTH_NEXT_COOKIE_NAME)?.value;
  const returnPathname = nextCookie ? isSafeNextPath(nextCookie) : "/workspace";
  const nextJob = nextCookie
    ? queryTrackingJob(new URL(returnPathname, config.origin).searchParams)
    : undefined;
  const response = await handleAuth({
    baseURL: config.origin,
    returnPathname,
    onError: ({ request: failedRequest }) => {
      process.stderr.write("web.auth_callback_failed\n");
      const failedUrl = failedRequest.nextUrl ?? new URL(failedRequest.url);
      const job = queryTrackingJob(failedUrl.searchParams) ?? nextJob;
      const errorCode = failedUrl.searchParams.get("error") === "access_denied" ? "cancelled" : "auth_failed";
      return new Response(null, {
        status: 303,
        headers: { ...headers, location: new URL(signInPath(job, errorCode), config.origin).toString() },
      });
    },
  })(request);
  return clearNextCookie(response, config.origin);
}
