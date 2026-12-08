import { authkitProxy } from "@workos-inc/authkit-nextjs";
import { NextResponse, type NextFetchEvent, type NextRequest } from "next/server";
import { getWorkosConfig } from "./src/workos-config";

export const config = { matcher: ["/", "/public-references", "/sign-out"] };

export async function proxy(request: NextRequest, event: NextFetchEvent) {
  const settings = getWorkosConfig();
  if (!settings) return NextResponse.next();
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
