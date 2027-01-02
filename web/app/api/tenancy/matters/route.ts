import type { NextRequest } from "next/server";
import { withTenancy } from "../../../../src/workos-tenancy";

export async function GET(request: NextRequest) {
  return withTenancy(request, (ops) => ops.listMatters(true));
}

export async function POST(request: NextRequest) {
  return withTenancy(request, async (ops) => ops.createMatter(await request.json().catch(() => null)));
}
