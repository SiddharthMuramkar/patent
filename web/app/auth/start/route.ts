import { getSignInUrl, getSignUpUrl } from "@workos-inc/authkit-nextjs";
import { NextResponse, type NextRequest } from "next/server";
import { emailPattern } from "../../../src/access";
import {
  AUTH_NEXT_COOKIE_NAME,
  authNextCookieOptions,
  isSafeNextPath,
} from "../../../src/api-guard";
import { queryTrackingJob, signInPath, signUpPath, workspacePath } from "../../../src/studio-paths";
import { getWorkosConfig } from "../../../src/workos-config";

const noStoreHeaders = {
  "cache-control": "private, no-store",
  vary: "Cookie",
};

export async function GET(request: NextRequest) {
  const config = getWorkosConfig();
  const mode = request.nextUrl.searchParams.get("mode") === "sign-up" ? "sign-up" : "sign-in";
  const job = queryTrackingJob(request.nextUrl.searchParams);
  const rawNext = request.nextUrl.searchParams.get("next");
  const returnTo = rawNext !== null ? isSafeNextPath(rawNext) : workspacePath(job);
  const rawEmail = request.nextUrl.searchParams.get("email")?.trim() ?? "";
  const loginHint = rawEmail.length <= 254 && emailPattern.test(rawEmail) ? rawEmail : undefined;
  const fallbackPath = mode === "sign-up" ? signUpPath(job, "auth_failed") : signInPath(job, "auth_failed");

  if (!config) {
    return new Response(null, {
      status: 303,
      headers: { ...noStoreHeaders, location: fallbackPath },
    });
  }

  try {
    const options = {
      redirectUri: config.redirectUri,
      returnTo,
      ...(loginHint ? { loginHint } : {}),
    };
    const url = mode === "sign-up" ? await getSignUpUrl(options) : await getSignInUrl(options);
    const response = new NextResponse(null, {
      status: 303,
      headers: { ...noStoreHeaders, location: url },
    });
    response.cookies.set(AUTH_NEXT_COOKIE_NAME, returnTo, authNextCookieOptions(config.origin));
    return response;
  } catch {
    process.stderr.write("web.auth_start_failed\n");
    return new Response(null, {
      status: 303,
      headers: { ...noStoreHeaders, location: new URL(fallbackPath, config.origin).toString() },
    });
  }
}
