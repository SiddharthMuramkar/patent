import { handleAuth } from "@workos-inc/authkit-nextjs";
import type { NextRequest } from "next/server";
import { getWorkosConfig } from "../../src/workos-config";

export async function GET(request: NextRequest) {
  const headers = { "cache-control": "private, no-store" };
  const config = getWorkosConfig();
  if (!config) return new Response("Sign-in is temporarily unavailable.", { status: 503, headers });
  return handleAuth({
    baseURL: config.origin,
    onError: () => {
      process.stderr.write("web.auth_callback_failed\n");
      return new Response("Sign-in could not be completed. Return to the pilot and try again.", { status: 400, headers });
    },
  })(request);
}
