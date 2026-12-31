import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../../src/database";
import { makeInternationalProfileOperations } from "../../../../../../../src/international-profiles";
import { getWorkosConfig } from "../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../src/workos-request";

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), (readIdentity) =>
    makeInternationalProfileOperations(getWebDatabasePool(), readIdentity).listPackages(matterId));
}
