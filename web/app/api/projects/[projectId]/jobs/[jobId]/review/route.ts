import type { NextRequest } from "next/server";
import { withWorkosJobs } from "../../../../../../../src/workos-jobs";

export async function GET(request: NextRequest, context: { params: Promise<{ projectId: string; jobId: string }> }) {
  const { projectId, jobId } = await context.params;
  return withWorkosJobs(request, (ops) => ops.review(projectId, jobId));
}
