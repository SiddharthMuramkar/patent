import type { NextRequest } from "next/server";
import { withTenancy } from "../../../../../../src/workos-tenancy";

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withTenancy(request, async (ops) =>
    ops.inviteExternalGuest(matterId, await request.json().catch(() => null)));
}
