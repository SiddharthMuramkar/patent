import { authorizationFailure, type ProjectAccess, type ReadIdentity } from "./access";
import type { JobStore } from "./database";
import { readIntake } from "./intake";

export const jobIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const accessErrors = {
  401: "Sign in to continue.",
  403: "This pilot is only available to the verified owner.",
  404: "Project or job not found.",
  503: "The pilot is unavailable.",
} as const;

function reply(body: unknown, status: number): Response {
  return Response.json(body, {
    status,
    headers: { "cache-control": "private, no-store" },
  });
}

export function makeJobOperations(
  access: ProjectAccess | null,
  readIdentity: ReadIdentity,
  getStore: () => JobStore,
) {
  async function check(projectId: string): Promise<Response | null> {
    let failure: keyof typeof accessErrors | null;
    try {
      failure = authorizationFailure(access, await readIdentity(), projectId);
    } catch {
      process.stderr.write("web.auth_job_request_failed\n");
      failure = 503;
    }
    return failure ? reply({ error: accessErrors[failure] }, failure) : null;
  }
  return {
    async submit(request: Request, projectId: string): Promise<Response> {
      const denied = await check(projectId);
      if (denied) return denied;
      if (request.headers.get("origin") !== access?.origin) return reply({ error: "Submit from the pilot site." }, 403);
      const result = await readIntake(request);
      if ("error" in result) {
        return reply({ error: result.error, issues: result.issues }, result.status);
      }
      try {
        return reply(await getStore().submit(projectId, result.intake, result.drawingFiles), 200);
      } catch {
        process.stderr.write("web.job_submit_failed\n");
        return reply({ error: accessErrors[503] }, 503);
      }
    },
    async resume(request: Request, projectId: string, jobId: string): Promise<Response> {
      const denied = await check(projectId);
      if (denied) return denied;
      if (request.headers.get("origin") !== access?.origin) return reply({ error: "Resume from the pilot site." }, 403);
      if (!jobIdPattern.test(jobId)) return reply({ error: accessErrors[404] }, 404);
      try {
        const store = getStore();
        const job = await store.resume(projectId, jobId);
        if (job) return reply(job, 200);
        return await store.status(projectId, jobId)
          ? reply({ error: "Only a paused revision can be resumed." }, 409)
          : reply({ error: accessErrors[404] }, 404);
      } catch {
        process.stderr.write("web.job_resume_failed\n");
        return reply({ error: accessErrors[503] }, 503);
      }
    },
    async review(projectId: string, jobId: string): Promise<Response> {
      const denied = await check(projectId);
      if (denied) return denied;
      if (!jobIdPattern.test(jobId)) return reply({ error: accessErrors[404] }, 404);
      try {
        const draft = await getStore().review(projectId, jobId);
        return draft ? reply(draft, 200) : reply({ error: accessErrors[404] }, 404);
      } catch {
        process.stderr.write("web.job_review_failed\n");
        return reply({ error: accessErrors[503] }, 503);
      }
    },
    async download(projectId: string, revisionId: string): Promise<Response> {
      const denied = await check(projectId);
      if (denied) return denied;
      const notFound = () => reply({ error: "No DOCX is available for this revision." }, 404);
      if (!jobIdPattern.test(revisionId)) return notFound();
      try {
        const bytes = await getStore().download(projectId, revisionId);
        if (!bytes) return notFound();
        return new Response(new Uint8Array(bytes), {
          headers: {
            "cache-control": "private, no-store",
            "content-type": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
            "content-disposition": `attachment; filename="draft-review-${revisionId}.docx"`,
            "content-length": String(bytes.length),
            "x-content-type-options": "nosniff",
          },
        });
      } catch {
        process.stderr.write("web.docx_download_failed\n");
        return reply({ error: accessErrors[503] }, 503);
      }
    },
    async status(projectId: string, jobId: string): Promise<Response> {
      const denied = await check(projectId);
      if (denied) return denied;
      if (!jobIdPattern.test(jobId)) return reply({ error: accessErrors[404] }, 404);
      try {
        const job = await getStore().status(projectId, jobId);
        return job ? reply(job, 200) : reply({ error: accessErrors[404] }, 404);
      } catch {
        process.stderr.write("web.job_status_failed\n");
        return reply({ error: accessErrors[503] }, 503);
      }
    },
  };
}
