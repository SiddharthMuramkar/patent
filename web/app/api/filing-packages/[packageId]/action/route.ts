import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../src/database";
import { makeFilingPackageOperations } from "../../../../../src/filing-packages";
import { getWorkosConfig } from "../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../src/workos-request";

export async function POST(request: NextRequest, context: { params: Promise<{ packageId: string }> }) {
  const { packageId } = await context.params;
  const body = await request.json().catch(() => null);
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeFilingPackageOperations(getWebDatabasePool(), identity).requestAction(packageId, body),
  );
}
