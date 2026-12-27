import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../src/database";
import { makeComplianceGateOperations } from "../../../../../../src/compliance-gate";
import { failure } from "../../../../../../src/tenancy";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";

function withCompliance(
  request: NextRequest,
  run: (ops: ReturnType<typeof makeComplianceGateOperations>) => Promise<Response>,
): Promise<Response> {
  const config = getWorkosConfig();
  return withWorkosRequest(request, config, (identity) =>
    run(makeComplianceGateOperations(getWebDatabasePool(), identity)));
}

export async function GET(
  request: NextRequest,
  context: { params: Promise<{ matterId: string }> },
) {
  const { matterId } = await context.params;
  return withCompliance(request, (ops) => ops.getGate(matterId));
}

export async function POST(
  request: NextRequest,
  context: { params: Promise<{ matterId: string }> },
) {
  const { matterId } = await context.params;
  const body = await request.json().catch(() => null);
  const record = typeof body === "object" && body !== null && !Array.isArray(body)
    ? body as Record<string, unknown>
    : {};
  const action = typeof record.action === "string" ? record.action : "declarations";
  return withCompliance(request, async (ops) => {
    switch (action) {
      case "declarations":
      case "submit_declarations":
        return ops.submitDeclarations(matterId, record.facts ?? record);
      case "pin_ffl_sequence":
        return ops.pinFflSequence(matterId, record);
      case "record_ffl_evidence":
        return ops.recordFflEvidence(matterId, record);
      case "record_entity_proof":
        return ops.recordEntityProof(matterId, record);
      case "revalidate_entity_status":
        return ops.revalidateEntityStatus(matterId, record);
      case "check_feature":
        return ops.checkFeature(matterId, typeof record.feature === "string" ? record.feature : "");
      default:
        return failure(422, "Unknown compliance action.");
    }
  });
}
