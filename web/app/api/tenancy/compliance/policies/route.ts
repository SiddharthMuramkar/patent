import type { NextRequest } from "next/server";
import { withTenancy } from "../../../../../src/workos-tenancy";

export async function GET(request: NextRequest) {
  return withTenancy(request, (ops) => ops.policyCatalog());
}
