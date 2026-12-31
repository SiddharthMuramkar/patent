import type { NextRequest } from "next/server";
import { withDrawings } from "../../../../../../../../src/drawing-workflow";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ matterId: string; handoffId: string }> },
) {
  const { handoffId } = await context.params;
  return withDrawings(request, (ops) => ops.getHandoff(handoffId));
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ matterId: string; handoffId: string }> },
) {
  const { matterId, handoffId } = await context.params;
  return withDrawings(request, async (ops) =>
    ops.submitTrackB(matterId, handoffId, await request.json().catch(() => null)));
}
