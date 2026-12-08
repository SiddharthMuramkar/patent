import type { NextRequest } from "next/server";
import { withWorkosJobs } from "../../../../../../../src/workos-jobs";

export async function POST(request: NextRequest, context: { params: Promise<{ projectId: string; jobId: string }> }) {
  const { projectId, jobId } = await context.params;
  return withWorkosJobs(request, async (ops) => {
    const response = await ops.resume(request, projectId, jobId);
    if (response.ok && request.headers.get("accept")?.includes("text/html")) {
      // Native form submission returns to the private tracking page.
      return new Response(null, {
        status: 303,
        headers: { location: `/?job=${encodeURIComponent(jobId)}`, "cache-control": "private, no-store" },
      });
    }
    return response;
  });
}
