import type { NextRequest } from "next/server";
import { jsonError, readJsonBody } from "../../../src/api-guard";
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
  return withWorkosRequest(request, getWorkosConfig(), async (identity) => {
    if (!await identity()) return jsonError(401, "UNAUTHENTICATED", "Sign in to continue.");
    const parsed = await readJsonBody<unknown>(request);
    if (!parsed.ok) return parsed.response;
    const body = parsed.value;
    const record = body && typeof body === "object" && !Array.isArray(body) ? (body as Record<string, unknown>) : {};
    const action = typeof record.action === "string" ? record.action : "";
    const ops = makeReleaseGateOperations(getWebDatabasePool(), identity);
    if (action === "verify_zdr") {
      return ops.verifyZdrAndRecord();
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
