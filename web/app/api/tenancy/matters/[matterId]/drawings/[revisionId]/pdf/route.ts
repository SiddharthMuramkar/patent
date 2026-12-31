import type { NextRequest } from "next/server";
import { withDrawings } from "../../../../../../../../src/drawing-workflow";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ matterId: string; revisionId: string }> },
) {
  const { matterId, revisionId } = await context.params;
  return withDrawings(request, (ops) => ops.getRevisionPdf(matterId, revisionId));
}
