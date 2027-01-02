import type { NextRequest } from "next/server";
import {
  MAX_WORD_ADDIN_TOKEN_TTL_SECONDS,
  jsonError,
  jsonOk,
  signWordAddinBearer,
} from "../../../../src/api-guard";
import { getWorkosConfig } from "../../../../src/workos-config";
import { withWorkosRequest } from "../../../../src/workos-request";

export async function POST(request: NextRequest) {
  return withWorkosRequest(request, getWorkosConfig(), async (readIdentity) => {
    const identity = await readIdentity();
    if (!identity) return jsonError(401, "UNAUTHENTICATED", "Sign in to continue.");
    if (identity.emailVerified !== true || !identity.id) {
      return jsonError(403, "EMAIL_NOT_VERIFIED", "Verify your email to mint a Word Add-in token.");
    }
    try {
      const token = signWordAddinBearer({
        sub: identity.id,
        email: identity.email,
        emailVerified: true,
        orgId: identity.orgId,
        orgRole: identity.orgRole,
        orgName: identity.orgName,
        firstName: identity.firstName,
        lastName: identity.lastName,
        ttlSeconds: MAX_WORD_ADDIN_TOKEN_TTL_SECONDS,
      });
      return jsonOk({
        accessToken: token,
        tokenType: "Bearer",
        expiresIn: MAX_WORD_ADDIN_TOKEN_TTL_SECONDS,
        memoryOnly: true,
      }, 201);
    } catch {
      return jsonError(503, "WORD_ADDIN_TOKEN_UNCONFIGURED", "Word Add-in token signing is not configured.");
    }
  }, { allowWordAddinBearer: false });
}
