import type { NextRequest } from "next/server";
import { withTenancy } from "../../../../../src/workos-tenancy";

export async function POST(request: NextRequest) {
  return withTenancy(request, (ops) => ops.createSampleMatter());
}
