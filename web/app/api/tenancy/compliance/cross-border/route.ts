import type { NextRequest } from "next/server";
import { withTenancy } from "../../../../../src/workos-tenancy";

export async function POST(request: NextRequest) {
  return withTenancy(request, async (ops) =>
    ops.acceptCrossBorderDisclosure(await request.json().catch(() => null)));
}
