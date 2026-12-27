import { authorizationFailure, type ProjectAccess, type ReadIdentity } from "./access";
import { readEvidenceCommand } from "./evidence-followup";
import { exceedsLiveOutlineLimit, liveDraftLimitMessage, readDraftProfile } from "./draft-profile";
import type { JobStore } from "./database";
import { readIntake } from "./intake";

import { jobIdPattern } from "./studio-paths";

export { jobIdPattern } from "./studio-paths";

const accessErrors = {
  401: "Sign in to continue.",
  403: "Verify your email to access this workspace.",
  404: "Project or job not found.",
  503: "Patent Studio is temporarily unavailable.",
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
  draftProfile = readDraftProfile(),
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
    async evidence(projectId: string, jobId: string): Promise<Response> {
      const denied = await check(projectId);
      if (denied) return denied;
      if (!jobIdPattern.test(jobId)) return reply({ error: accessErrors[404] }, 404);
      try {
        const items = await getStore().evidence(projectId, jobId);
        return items ? reply(items, 200) : reply({ error: accessErrors[404] }, 404);
      } catch {
        process.stderr.write("web.evidence_read_failed\n");
        return reply({ error: accessErrors[503] }, 503);
      }
    },
    async changeEvidence(request: Request, projectId: string, jobId: string): Promise<Response> {
      const denied = await check(projectId);
      if (denied) return denied;
      if (request.headers.get("origin") !== access?.origin) return reply({ error: "Submit from Patent Studio." }, 403);
      if (!jobIdPattern.test(jobId)) return reply({ error: accessErrors[404] }, 404);
      const errors: Record<number, string> = {
        400: "Provide valid UTF-8 JSON.",
        404: accessErrors[404],
        409: "This evidence edge or answer is no longer available for this action. Reload this revision to check.",
        413: "The request or resulting intake exceeds the size limit.",
        415: "Send uncompressed JSON (application/json).",
        422: "Provide a targeted question or a fictional answer and its confirmation.",
        503: accessErrors[503],
      };
      const result = await readEvidenceCommand(request);
      if ("status" in result) return reply({ error: errors[result.status] }, result.status);
      try {
        const { status, body } = await getStore().changeEvidence(projectId, jobId, result.command);
        return reply(status === 200 ? body ?? { saved: true } : { error: errors[status] }, status);
      } catch {
        process.stderr.write("web.evidence_mutation_failed\n");
        return reply({ error: accessErrors[503] }, 503);
      }
    },
    async submit(request: Request, projectId: string): Promise<Response> {
      const denied = await check(projectId);
      if (denied) return denied;
      if (request.headers.get("origin") !== access?.origin) return reply({ error: "Submit from Patent Studio." }, 403);
      if (!draftProfile) return reply({ error: accessErrors[503] }, 503);
      const result = await readIntake(request);
      if ("error" in result) {
        return reply({ error: result.error, issues: result.issues }, result.status);
      }
      try {
        if (draftProfile === "live-synthetic" && exceedsLiveOutlineLimit(result.intake)) {
          return reply({ error: liveDraftLimitMessage }, 413);
        }
        return reply(await getStore().submit(projectId, result.intake, result.drawingFiles), 200);
      } catch {
        process.stderr.write("web.job_submit_failed\n");
        return reply({ error: accessErrors[503] }, 503);
      }
    },
    async resume(request: Request, projectId: string, jobId: string): Promise<Response> {
      const denied = await check(projectId);
      if (denied) return denied;
      if (request.headers.get("origin") !== access?.origin) return reply({ error: "Resume from Patent Studio." }, 403);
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
