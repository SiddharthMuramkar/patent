import type { NextRequest } from "next/server";
import { withTenancy } from "../../../../../src/workos-tenancy";

export async function POST(request: NextRequest, context: { params: Promise<{ sessionId: string }> }) {
  const { sessionId } = await context.params;
  return withTenancy(request, (ops) => ops.approveBreakGlass(sessionId));
}
