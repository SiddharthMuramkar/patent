import type { NextRequest } from "next/server";
import { withTenancy } from "../../../../../../src/workos-tenancy";

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ userId: string }> },
) {
  const { userId } = await context.params;
  const jurisdiction = new URL(request.url).searchParams.get("jurisdiction") ?? "";
  return withTenancy(request, (ops) => ops.practitionerStatus(userId, jurisdiction));
}
