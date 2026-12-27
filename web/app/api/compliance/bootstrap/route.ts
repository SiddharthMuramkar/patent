import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../src/database";
import { makeComplianceBootstrapOperations } from "../../../../src/compliance-bootstrap";
import { getWorkosConfig } from "../../../../src/workos-config";
import { withWorkosRequest } from "../../../../src/workos-request";

export async function GET() {
  return makeComplianceBootstrapOperations(getWebDatabasePool(), async () => null).publicRecords();
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  return withWorkosRequest(request, getWorkosConfig(), (identity) => {
    const ops = makeComplianceBootstrapOperations(getWebDatabasePool(), identity);
    if (body && typeof body === "object" && (body as { acceptAll?: unknown }).acceptAll === true) {
      return ops.acceptAll(body);
    }
    return ops.accept(body);
  });
}
