import { getWorkOS, saveSession } from "@workos-inc/authkit-nextjs";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import {
  AUTH_NEXT_COOKIE_NAME,
  authNextCookieOptions,
  isSafeNextPath,
} from "../../../../src/api-guard";
import {
  googlePkceCookieName,
  googlePkceCookieOptions,
  unsealGooglePkceState,
} from "../../../../src/google-pkce";
import { queryTrackingJob, signInPath } from "../../../../src/studio-paths";
import { getWorkosConfig } from "../../../../src/workos-config";

const noStoreHeaders = {
  "cache-control": "private, no-store",
  vary: "Cookie",
};

function extractJob(path: string | undefined, origin: string): string | undefined {
  if (!path) return undefined;
  try {
    return queryTrackingJob(new URL(isSafeNextPath(path), origin).searchParams);
  } catch {
    return undefined;
  }
}

export async function GET(request: NextRequest) {
  const config = getWorkosConfig();
  const password = process.env.WORKOS_COOKIE_PASSWORD;
  if (!config || !password) {
    return new Response("Sign-in is temporarily unavailable.", { status: 503, headers: noStoreHeaders });
  }

  const requestUrl = request.nextUrl ?? new URL(request.url);
  const code = requestUrl.searchParams.get("code");
  const state = requestUrl.searchParams.get("state");
  const providerError = requestUrl.searchParams.get("error");
  const cookieStore = await cookies();
  const cookieName = state ? googlePkceCookieName(state) : null;
  const cookieValue = cookieName ? cookieStore.get(cookieName)?.value ?? "" : "";
  const nextCookie = cookieStore.get(AUTH_NEXT_COOKIE_NAME)?.value;
  const fallbackJob = queryTrackingJob(requestUrl.searchParams) ?? extractJob(nextCookie, config.origin);

  const expireAuthCookies = () => {
    if (cookieName) {
      cookieStore.set(cookieName, "", googlePkceCookieOptions(config.origin, true));
    }
    cookieStore.set(AUTH_NEXT_COOKIE_NAME, "", authNextCookieOptions(config.origin, true));
  };

  if (providerError) {
    expireAuthCookies();
    const errorCode = providerError === "access_denied" ? "cancelled" : "google_unavailable";
    return new Response(null, {
      status: 303,
      headers: { ...noStoreHeaders, location: new URL(signInPath(fallbackJob, errorCode), config.origin).toString() },
    });
  }

  if (!code || !state || !cookieValue) {
    expireAuthCookies();
    return new Response(null, {
      status: 303,
      headers: { ...noStoreHeaders, location: new URL(signInPath(fallbackJob, "session_expired"), config.origin).toString() },
    });
  }

  const unsealed = unsealGooglePkceState(state, cookieValue, password);
  expireAuthCookies();
  if (!unsealed || unsealed.redirectUri !== config.googleRedirectUri) {
    process.stderr.write("web.auth_google_state_invalid\n");
    return new Response(null, {
      status: 303,
      headers: { ...noStoreHeaders, location: new URL(signInPath(fallbackJob, "session_expired"), config.origin).toString() },
    });
  }

  const job = fallbackJob ?? extractJob(unsealed.returnPathname, config.origin);
  const destination =
    unsealed.returnPathname && unsealed.returnPathname !== "/workspace"
      ? isSafeNextPath(unsealed.returnPathname)
      : nextCookie
        ? isSafeNextPath(nextCookie)
        : isSafeNextPath(unsealed.returnPathname);

  try {
    const authResponse = await getWorkOS().userManagement.authenticateWithCode({
      clientId: config.clientId,
      code,
      codeVerifier: unsealed.codeVerifier,
    });
    if (!authResponse.accessToken || !authResponse.refreshToken) {
      throw new Error("missing_tokens");
    }
    await saveSession(authResponse, config.origin);
    return new Response(null, {
      status: 303,
      headers: {
        ...noStoreHeaders,
        location: new URL(destination, config.origin).toString(),
      },
    });
  } catch {
    process.stderr.write("web.auth_google_callback_failed\n");
    return new Response(null, {
      status: 303,
      headers: { ...noStoreHeaders, location: new URL(signInPath(job, "google_unavailable"), config.origin).toString() },
    });
  }
}
