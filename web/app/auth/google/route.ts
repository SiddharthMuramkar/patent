import { getWorkOS } from "@workos-inc/authkit-nextjs";
import { cookies } from "next/headers";
import type { NextRequest } from "next/server";
import {
  GOOGLE_PKCE_COOKIE_PREFIX,
  MAX_GOOGLE_PKCE_COOKIES,
  googlePkceCookieName,
  googlePkceCookieOptions,
  sealGooglePkceState,
} from "../../../src/google-pkce";
import { queryTrackingJob, signInPath, workspacePath } from "../../../src/studio-paths";
import { getWorkosConfig } from "../../../src/workos-config";

const noStoreHeaders = {
  "cache-control": "private, no-store",
  vary: "Cookie",
};

export async function GET(request: NextRequest) {
  const config = getWorkosConfig();
  const password = process.env.WORKOS_COOKIE_PASSWORD;
  const job = queryTrackingJob(request.nextUrl.searchParams);
  if (!config || !password) {
    return new Response(null, {
      status: 303,
      headers: { ...noStoreHeaders, location: signInPath(job, "google_unavailable") },
    });
  }

  try {
    const pkce = await getWorkOS().pkce.generate();
    const state = sealGooglePkceState(
      {
        codeVerifier: pkce.codeVerifier,
        returnPathname: workspacePath(job),
        redirectUri: config.googleRedirectUri,
      },
      password,
    );
    const cookieName = googlePkceCookieName(state);
    const cookieStore = await cookies();
    const existing = cookieStore
      .getAll()
      .filter((item) => item.name.startsWith(GOOGLE_PKCE_COOKIE_PREFIX) && item.name !== cookieName);
    const overflow = existing.length - (MAX_GOOGLE_PKCE_COOKIES - 1);
    for (let i = 0; i < overflow; i++) {
      cookieStore.set(existing[i].name, "", googlePkceCookieOptions(config.origin, true));
    }
    cookieStore.set(cookieName, state, googlePkceCookieOptions(config.origin));

    const authorizationUrl = getWorkOS().userManagement.getAuthorizationUrl({
      provider: "GoogleOAuth",
      clientId: config.clientId,
      redirectUri: config.googleRedirectUri,
      state,
      codeChallenge: pkce.codeChallenge,
      codeChallengeMethod: pkce.codeChallengeMethod,
    });

    return new Response(null, {
      status: 303,
      headers: { ...noStoreHeaders, location: authorizationUrl },
    });
  } catch {
    process.stderr.write("web.auth_google_start_failed\n");
    return new Response(null, {
      status: 303,
      headers: { ...noStoreHeaders, location: new URL(signInPath(job, "google_unavailable"), config.origin).toString() },
    });
  }
}
