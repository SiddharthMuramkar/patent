import { authkitProxy } from "@workos-inc/authkit-nextjs";
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { isStudioPublicOnly, studioPageRedirect } from "./src/studio-paths";
import { getWorkosConfig } from "./src/workos-config";

export const config = {
  matcher: [
    "/",
    "/sign-in",
    "/sign-up",
    "/workspace",
    "/onboarding",
    "/matters/:path*",
    "/search",
    "/docket",
    "/docket/open/:path*",
    "/compliance",
    "/settings/:path*",
    "/public-references",
    "/sign-out",
    "/callback",
    "/auth/:path*",
    "/api/:path*",
  ],
};
const authPages = new Set([
  "/",
  "/sign-in",
  "/sign-up",
  "/workspace",
  "/onboarding",
  "/search",
  "/docket",
  "/compliance",
  "/public-references",
  "/sign-out",
]);

function isAuthPage(pathname: string): boolean {
  return (
    authPages.has(pathname) ||
    pathname === "/matters" ||
    pathname.startsWith("/matters/") ||
    pathname === "/docket/open" ||
    pathname.startsWith("/docket/open/") ||
    pathname === "/settings" ||
    pathname.startsWith("/settings/")
  );
}

export async function proxy(request: NextRequest, event: NextFetchEvent) {
  const settings = getWorkosConfig();
  const url = new URL(request.url);
  const canonical = process.env.PATENT_STUDIO_CANONICAL_ORIGIN;
  const pageRequest = request.method === "GET" || request.method === "HEAD";
  if (isStudioPublicOnly(url, settings?.origin, canonical)) {
    if (pageRequest && url.pathname === "/") {
      return NextResponse.rewrite(new URL("/studio-overview", url));
    }
    if (pageRequest && isAuthPage(url.pathname)) {
      return NextResponse.redirect(new URL("/pilot-status", url), { status: 307, headers: { "cache-control": "private, no-store" } });
    }
    return new NextResponse("Patent Studio isn't open on this address.", {
      status: 503, headers: { "cache-control": "private, no-store" },
    });
  }
  if (pageRequest) {
    const destination = studioPageRedirect(url, settings?.origin, canonical);
    if (destination) return NextResponse.redirect(destination, {
      status: 307,
      headers: { "cache-control": "private, no-store" },
    });
  }
  if (!settings || !isAuthPage(url.pathname)) {
    return NextResponse.next();
  }
  try {
    return await authkitProxy({ redirectUri: settings.redirectUri })(request, event);
  } catch {
    process.stderr.write("web.auth_session_failed\n");
    return new NextResponse("Sign-in is temporarily unavailable.", {
      status: 503,
      headers: { "cache-control": "private, no-store" },
    });
  }
}
