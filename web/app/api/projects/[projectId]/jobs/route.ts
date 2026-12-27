import type { NextRequest } from "next/server";
import { withWorkosJobs } from "../../../../../src/workos-jobs";

export async function POST(request: NextRequest, context: { params: Promise<{ projectId: string }> }) {
  const { projectId } = await context.params;
  return withWorkosJobs(request, (ops) => ops.submit(request, projectId));
}
