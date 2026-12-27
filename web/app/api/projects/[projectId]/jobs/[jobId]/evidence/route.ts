import type { NextRequest } from "next/server";
import { withWorkosJobs } from "../../../../../../../src/workos-jobs";

type Context = { params: Promise<{ projectId: string; jobId: string }> };

export async function GET(request: NextRequest, context: Context) {
  const { projectId, jobId } = await context.params;
  return withWorkosJobs(request, (ops) => ops.evidence(projectId, jobId));
}

export async function POST(request: NextRequest, context: Context) {
  const { projectId, jobId } = await context.params;
  return withWorkosJobs(request, (ops) => ops.changeEvidence(request, projectId, jobId));
}
