import type { NextRequest } from "next/server";
import { withDrawings } from "../../../../../../../../src/drawing-workflow";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ matterId: string; revisionId: string }> },
) {
  const { matterId, revisionId } = await context.params;
  return withDrawings(request, async (ops) =>
    ops.recordIllustratorSignoff(matterId, revisionId, await request.json().catch(() => null)));
}
