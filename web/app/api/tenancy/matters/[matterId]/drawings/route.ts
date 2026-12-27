import type { NextRequest } from "next/server";
import { withDrawings } from "../../../../../../src/drawing-workflow";

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withDrawings(request, (ops) => ops.listRevisions(matterId));
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withDrawings(request, async (ops) =>
    ops.createTrackARevision(matterId, await request.json().catch(() => null)));
}
