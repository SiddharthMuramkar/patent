import type { NextRequest } from "next/server";
import { withTenancy } from "../../../../../src/workos-tenancy";

export async function POST(request: NextRequest, context: { params: Promise<{ handoffId: string }> }) {
  const { handoffId } = await context.params;
  return withTenancy(request, async (ops) =>
    ops.decideHandoff(handoffId, await request.json().catch(() => null)));
}
