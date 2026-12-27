import type { NextRequest } from "next/server";
import { withTenancy } from "../../../../../../src/workos-tenancy";

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withTenancy(request, (ops) => ops.listAuthorityActions(matterId));
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withTenancy(request, async (ops) =>
    ops.exercisePractitionerAuthority(matterId, await request.json().catch(() => null)));
}
