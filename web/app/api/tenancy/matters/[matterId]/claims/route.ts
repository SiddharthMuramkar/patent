import type { NextRequest } from "next/server";
import { makeClaimTreeOperations } from "../../../../../../src/claim-tree";
import { getWebDatabasePool } from "../../../../../../src/database";
import { getWorkosConfig } from "../../../../../../src/workos-config";
import { withWorkosRequest } from "../../../../../../src/workos-request";

function rejectAction(): Response {
  return Response.json(
    { error: "Provide a valid claim action." },
    { status: 422, headers: { "cache-control": "private, no-store" } },
  );
}

export async function GET(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  const view = new URL(request.url).searchParams.get("view");
  return withWorkosRequest(request, getWorkosConfig(), (identity) => {
    const ops = makeClaimTreeOperations(getWebDatabasePool(), identity);
    return view === "revisions" ? ops.listRevisions(matterId) : ops.getLatest(matterId);
  });
}

export async function POST(request: NextRequest, context: { params: Promise<{ matterId: string }> }) {
  const { matterId } = await context.params;
  return withWorkosRequest(request, getWorkosConfig(), async (identity) => {
    const ops = makeClaimTreeOperations(getWebDatabasePool(), identity);
    const body = await request.json().catch(() => null) as Record<string, any> | null;
    if (!body || typeof body.action !== "string") return rejectAction();
    switch (body.action) {
      case "generate":
        return ops.generate(matterId, body);
      case "import_supplied":
        return ops.importSupplied(matterId, body);
      case "create_draft":
        return ops.createDraft(matterId, body);
      case "freeze":
        return ops.freeze(matterId, body);
      case "edit_frozen":
        return ops.editFrozen(matterId, body);
      default:
        return rejectAction();
    }
  });
}
