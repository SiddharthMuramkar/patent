import { authkitProxy } from "@workos-inc/authkit-nextjs";
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { studioPageRedirect } from "./src/studio-paths";
import { getWorkosConfig } from "./src/workos-config";

export const config = { matcher: ["/", "/workspace", "/public-references", "/sign-in", "/sign-out"] };

export async function proxy(request: NextRequest, event: NextFetchEvent) {
  const settings = getWorkosConfig();
  if (request.method === "GET" || request.method === "HEAD") {
    const destination = studioPageRedirect(new URL(request.url), settings?.origin, process.env.PATENT_STUDIO_CANONICAL_ORIGIN);
    if (destination) return NextResponse.redirect(destination, {
      status: 307,
      headers: { "cache-control": "private, no-store" },
    });
  }
  if (!settings || request.nextUrl.pathname === "/" || request.nextUrl.pathname === "/sign-in") {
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
