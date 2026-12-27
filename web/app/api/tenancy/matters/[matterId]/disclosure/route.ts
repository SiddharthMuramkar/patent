import type { NextRequest } from "next/server";
import { getWebDatabasePool } from "../../../../../../src/database";
import { makeDisclosureOperations } from "../../../../../../src/disclosure-kg";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";

function rejectAction(): Response {
  return Response.json(
    { error: "Provide a valid disclosure action." },
    { status: 422, headers: { "cache-control": "private, no-store" } },
  );
}

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), (identity) =>
    makeDisclosureOperations(getWebDatabasePool(), identity).getState(matterId));
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), async (identity) => {
    const ops = makeDisclosureOperations(getWebDatabasePool(), identity);
    const body = await request.json().catch(() => null) as Record<string, any> | null;
    if (!body || typeof body.action !== "string") return rejectAction();
    switch (body.action) {
      case "create_revision":
        return ops.createRevision(matterId, body);
      case "decide_hypothesis":
        return ops.decideHypothesis(matterId, body);
      case "register_binding":
        return ops.registerSpecBinding(matterId, body);
      case "checklist":
        return ops.checklist(matterId);
      case "start_interview":
        return ops.startInterview(matterId, body);
      case "answer_interview":
        if (typeof body.sessionId !== "string") return rejectAction();
        return ops.answerInterview(matterId, body.sessionId, body);
      case "waive_gap":
        if (typeof body.sessionId !== "string" || typeof body.gapId !== "string") return rejectAction();
        return ops.waiveGap(matterId, body.sessionId, body.gapId, body);
      case "confirm_advance":
        if (typeof body.sessionId !== "string") return rejectAction();
        return ops.confirmAdvance(matterId, body.sessionId);
      case "export_gate":
        return ops.exportGate(matterId);
      default:
        return rejectAction();
    }
  });
}
