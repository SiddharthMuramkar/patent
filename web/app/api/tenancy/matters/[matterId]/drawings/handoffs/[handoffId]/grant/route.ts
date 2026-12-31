import type { NextRequest } from "next/server";
import { withDrawings } from "../../../../../../../../../src/drawing-workflow";

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ matterId: string; handoffId: string }> },
) {
  const { matterId, handoffId } = await context.params;
  const body = await request.json().catch(() => ({}));
  return withDrawings(request, (ops) =>
    ops.assignIllustrator(matterId, { ...(body && typeof body === "object" ? body : {}), handoffId }));
}
