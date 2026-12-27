import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../../../src/database";
import { makeInternationalProfileOperations } from "../../../../../../../../src/international-profiles";
import { getWorkosConfig } from "../../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../../src/workos-request";

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  if (typeof body !== "object" || body === null) {
    return Response.json({ error: "Provide profileKey, profileVersion, verificationId and reason.", code: "invalid_input" }, { status: 422 });
  }
  const record = body as Record<string, unknown>;
  if (typeof record.profileKey !== "string" || typeof record.profileVersion !== "string") {
    return Response.json({ error: "Provide profileKey and profileVersion.", code: "invalid_input" }, { status: 422 });
  }
  return withWorkosRequest(request, getWorkosConfig(), (readIdentity) =>
    makeInternationalProfileOperations(getWebDatabasePool(), readIdentity).enableProfile(record.profileKey as string, record.profileVersion as string, body));
}
