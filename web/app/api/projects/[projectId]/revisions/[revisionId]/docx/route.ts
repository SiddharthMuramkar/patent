import type { NextRequest } from "next/server";
import { withWorkosJobs } from "../../../../../../../src/workos-jobs";

export async function GET(request: NextRequest, context: { params: Promise<{ projectId: string; revisionId: string }> }) {
  const { projectId, revisionId } = await context.params;
  return withWorkosJobs(request, (ops) => ops.download(projectId, revisionId));
}
