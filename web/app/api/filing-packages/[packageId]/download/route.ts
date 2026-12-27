import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../src/database";
import { makeFilingPackageOperations } from "../../../../../src/filing-packages";
import { getWorkosConfig } from "../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../src/workos-request";

export async function GET(request: NextRequest, context: { params: Promise<{ packageId: string }> }) {
  const { packageId } = await context.params;
  const name = new URL(request.url).searchParams.get("name") ?? "";
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeFilingPackageOperations(getWebDatabasePool(), identity).download(packageId, name),
  );
}
