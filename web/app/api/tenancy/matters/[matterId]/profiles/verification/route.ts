import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../../src/database";
import { makeInternationalProfileOperations } from "../../../../../../../src/international-profiles";
import { getWorkosConfig } from "../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../src/workos-request";

export async function GET(request: NextRequest) {
  const url = new URL(request.url);
  const profileKey = url.searchParams.get("profileKey") ?? undefined;
  const profileVersion = url.searchParams.get("profileVersion") ?? undefined;
  return withWorkosRequest(request, getWorkosConfig(), (readIdentity) =>
    makeInternationalProfileOperations(getWebDatabasePool(), readIdentity).listVerificationRecords(profileKey, profileVersion));
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  return withWorkosRequest(request, getWorkosConfig(), (readIdentity) =>
    makeInternationalProfileOperations(getWebDatabasePool(), readIdentity).registerProfileVerification(body));
}
