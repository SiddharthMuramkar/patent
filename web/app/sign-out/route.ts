import { signOut } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import { getWorkosConfig } from "../../src/workos-config";

export async function POST(request: NextRequest) {
  const config = getWorkosConfig();
  const headers = { "cache-control": "private, no-store" };
  if (!config) return new Response("Sign-in is temporarily unavailable.", { status: 503, headers });
  if (request.headers.get("origin") !== config.origin) {
    return new Response("Sign out from Patent Studio.", { status: 403, headers });
  }
  await signOut({ returnTo: config.origin });
  return new Response(null, {
    status: 303,
    headers: { ...headers, location: config.origin },
  });
}
