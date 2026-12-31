import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../../../../src/database";
import { makeInternationalProfileOperations } from "../../../../../../../../../src/international-profiles";
import { getWorkosConfig } from "../../../../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../../../../src/workos-request";

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string; variantId: string }> }) {
  const { matterId, variantId } = await context.params;
  const body = await request.json().catch(() => null);
  return withWorkosRequest(request, getWorkosConfig(), (readIdentity) =>
    makeInternationalProfileOperations(getWebDatabasePool(), readIdentity).approveClaimVariant(matterId, variantId, body));
}
