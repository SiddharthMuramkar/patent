import type { NextRequest } from "next/server";
import { withTenancy } from "../../../../../../../src/workos-tenancy";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ matterId: string; memberId: string }> },
) {
  const { matterId, memberId } = await context.params;
  return withTenancy(request, async (ops) =>
    ops.revokeMatterMember(matterId, memberId, await request.json().catch(() => null)));
}
