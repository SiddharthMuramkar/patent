import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../src/database";
import { makeReleaseGateOperations } from "../../../src/release-gate";
import { getWorkosConfig } from "../../../src/workos-config";
import { withWorkosRequest } from "../../../src/workos-request";

export async function GET(request: NextRequest) {
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeReleaseGateOperations(getWebDatabasePool(), identity).status(),
  );
}

export async function POST(request: NextRequest) {
  const body = await request.json().catch(() => null);
  const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
  const action = typeof record.action === "string" ? record.action : "";
  return withWorkosRequest(request, getWorkosConfig(), async (identity) => {
    const ops = makeReleaseGateOperations(getWebDatabasePool(), identity);
    if (action === "verify_zdr") {
      return ops.verifyZdrAndRecord(record);
    }
    if (action === "set_enabled") {
      return ops.setEnabled(record);
    }
    if (action === "record_eval_result") {
      return ops.recordEvalResult(record);
    }
    if (action === "register_fixture") {
      return ops.registerFixture(record);
    }
    if (action === "record_signoff") {
      return ops.recordSignoff(record);
    }
    if (action === "record_escaped_defect") {
      return ops.recordEscapedDefect(record);
    }
    return Response.json({ error: "Unsupported release gate action." }, {
      status: 422,
      headers: { "cache-control": "private, no-store" },
    });
  });
}
