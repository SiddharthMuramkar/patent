import type { NextRequest } from "next/server";
import { withDrawings } from "../../../../../../../../src/drawing-workflow";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ matterId: string; grantId: string }> },
) {
  const { matterId, grantId } = await context.params;
  return withDrawings(request, async (ops) =>
    ops.revokeIllustratorGrant(matterId, grantId, await request.json().catch(() => null)));
}
