import { createHash } from "node:crypto";
import { Pool } from "pg";
import { isLocalDevAllowed } from "./api-guard";
import type { EvidenceCommand, EvidenceFollowUp } from "./evidence-followup";
import type { Intake } from "./intake";
import type { DraftReview } from "./draft-review";
import { readDraftProfile, type DraftProfile } from "./draft-profile";

export type Job = {
  jobId: string;
  revisionId: string;
  status: "queued" | "running" | "paused" | "succeeded" | "blocked" | "failed";
  stage: string;
  errorCode: string | null;
};

export type JobStore = {
  evidence(projectId: string, jobId: string): Promise<EvidenceFollowUp[] | null>;
  changeEvidence(projectId: string, jobId: string, command: EvidenceCommand): Promise<{ status: number; body: Job | null }>;
  submit(projectId: string, intake: Intake, drawingFiles?: Buffer[]): Promise<Job>;
  resume(projectId: string, jobId: string): Promise<Job | null>;
  status(projectId: string, jobId: string): Promise<Job | null>;
  review(projectId: string, jobId: string): Promise<DraftReview | null>;
  download(projectId: string, revisionId: string): Promise<Buffer | null>;
};

// Revisions freeze the drafting and template versions used by the worker.
function revisionVersions(inference: DraftProfile | null) {
  if (!inference) throw new Error("invalid_draft_profile");
  return {
    intake: "synthetic-intake-v1",
    profile: "pilot-profile-v1",
    prompt: "grounded-draft-v2",
    schema: "grounded-outline-slot-v1",
    renderer: "review-docx-v1",
    inference,
  };
}

const jobColumns = `j.id AS "jobId", j.revision_id AS "revisionId", j.status, j.stage, j.error_code AS "errorCode"`;

export function makePostgresJobStore(pool: Pool, profile = readDraftProfile()): JobStore {
  return {
    async evidence(projectId, jobId) {
      const result = await pool.query<{ items: EvidenceFollowUp[] | null }>(
        "SELECT patent.read_evidence_followups($1, $2) AS items", [projectId, jobId],
      );
      return result.rows[0]?.items ?? null;
    },
    async changeEvidence(projectId, jobId, command) {
      const result = await pool.query<{ status: number; body: Job | null }>(
        `SELECT result_status AS status, result_body AS body FROM patent.change_evidence_followup($1, $2, $3, $4)`,
        [projectId, jobId, JSON.stringify(command), JSON.stringify(command.action === "approve" ? revisionVersions(profile) : {})],
      );
      return result.rows[0] ?? { status: 503, body: null };
    },
    async submit(projectId, intake, drawingFiles = []) {
      const baseVersions = revisionVersions(profile);
      const frozenVersions = drawingFiles.length ? {
        ...baseVersions, intake: "synthetic-intake-v2", renderer: "review-docx-v2",
      } : baseVersions;
      const snapshot = JSON.stringify(intake);
      const versions = JSON.stringify(frozenVersions);
      const hash = createHash("sha256").update(JSON.stringify([intake, frozenVersions]));
      for (const bytes of drawingFiles) hash.update(createHash("sha256").update(bytes).digest());
      const fingerprint = hash.digest("hex");
      const client = await pool.connect();
      let discard = false;
      try {
        await client.query("BEGIN ISOLATION LEVEL READ COMMITTED");
        const revision = await client.query<{ id: string }>(
          `INSERT INTO patent.revisions (project_id, fingerprint, intake, versions, drawing_files)
           VALUES ($1, $2, $3, $4, $5)
           ON CONFLICT (project_id, fingerprint) DO NOTHING
           RETURNING id`,
          [projectId, fingerprint, snapshot, versions, drawingFiles],
        );
        if (revision.rows[0]) {
          await client.query("INSERT INTO patent.jobs (revision_id) VALUES ($1)", [revision.rows[0].id]);
        }
        const result = await client.query<Job>(
          `SELECT ${jobColumns}
             FROM patent.jobs j JOIN patent.revisions r ON r.id = j.revision_id
            WHERE r.project_id = $1 AND r.fingerprint = $2`,
          [projectId, fingerprint],
        );
        if (!result.rows[0]) throw new Error("job_missing_after_submit");
        await client.query("COMMIT");
        return result.rows[0];
      } catch (error) {
        try {
          await client.query("ROLLBACK");
        } catch {
          // Don't reuse a connection that failed to roll back.
          discard = true;
        }
        throw error;
      } finally {
        client.release(discard);
      }
    },
    async resume(projectId, jobId) {
      const result = await pool.query<Job>(
        `SELECT job_id AS "jobId", revision_id AS "revisionId", status, stage, error_code AS "errorCode"
           FROM patent.resume_paused_job($1, $2)`,
        [projectId, jobId],
      );
      return result.rows[0] ?? null;
    },
    async status(projectId, jobId) {
      const result = await pool.query<Job>(
        `SELECT ${jobColumns}
           FROM patent.jobs j JOIN patent.revisions r ON r.id = j.revision_id
          WHERE r.project_id = $1 AND j.id = $2`,
        [projectId, jobId],
      );
      return result.rows[0] ?? null;
    },
    async download(projectId, revisionId) {
      const result = await pool.query<{ contents: Buffer }>(
        `SELECT a.contents
           FROM patent.docx_exports a JOIN patent.revisions r ON r.id = a.revision_id
           JOIN patent.jobs j ON j.revision_id = r.id
          WHERE r.project_id = $1 AND r.id = $2 AND j.status = 'succeeded'`,
        [projectId, revisionId],
      );
      return result.rows[0]?.contents ?? null;
    },
    async review(projectId, jobId) {
      const result = await pool.query<DraftReview>(
        `SELECT ${jobColumns}, CASE WHEN j.status NOT IN ('queued', 'running') THEN d.report END AS report,
                jsonb_build_object(
                  'current', j.status = 'succeeded' AND EXISTS (
                    SELECT 1 FROM patent.docx_exports a WHERE a.revision_id = r.id
                  ),
                  'history', COALESCE((
                    SELECT jsonb_agg(previous.id ORDER BY previous.created_at DESC, previous.id DESC)
                      FROM patent.revisions previous
                      JOIN patent.docx_exports a ON a.revision_id = previous.id
                      JOIN patent.jobs completed ON completed.revision_id = previous.id
                     WHERE previous.project_id = r.project_id AND completed.status = 'succeeded'
                       AND (previous.created_at, previous.id) < (r.created_at, r.id)
                  ), '[]'::jsonb)
                ) AS exports
           FROM patent.jobs j JOIN patent.revisions r ON r.id = j.revision_id
           LEFT JOIN patent.drafts d ON d.job_id = j.id
          WHERE r.project_id = $1 AND j.id = $2`,
        [projectId, jobId],
      );
      return result.rows[0] ?? null;
    },
  };
}

function resolvePoolMax(): number {
  const raw = process.env.PATENT_WEB_DB_POOL_MAX?.trim();
  if (!raw || !/^\d+$/.test(raw)) return 8;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed)) return 8;
  return Math.max(1, Math.min(20, parsed));
}

let webPool: Pool | undefined;
export function getWebDatabasePool(): Pool {
  if (webPool) return webPool;
  const url = new URL(process.env.PATENT_WEB_DATABASE_URL ?? "");
  const isLocalHost = url.hostname === "127.0.0.1" || url.hostname === "localhost";
  const max = resolvePoolMax();
  if (isLocalDevAllowed() && isLocalHost) {
    if ((url.protocol !== "postgresql:" && url.protocol !== "postgres:") || !url.username) {
      throw new Error("invalid_web_database_config");
    }
    const sslmode = url.searchParams.get("sslmode");
    const useSsl = sslmode === "require" || sslmode === "verify-full";
    url.search = "";
    const pool = new Pool({
      connectionString: url.toString(),
      ...(useSsl ? { ssl: { rejectUnauthorized: sslmode === "verify-full", servername: url.hostname } } : {}),
      max,
      connectionTimeoutMillis: 5_000,
      query_timeout: 10_000,
      idleTimeoutMillis: 20_000,
    });
    pool.on("error", () => process.stderr.write("web.database_idle_connection_failed\n"));
    webPool = pool;
    return pool;
  }
  if (url.protocol !== "postgresql:" || url.username !== "patent_web" || !url.password ||
      !url.hostname.endsWith(".neon.tech") || !url.hostname.includes("-pooler.") ||
      url.searchParams.get("sslmode") !== "verify-full") {
    throw new Error("invalid_web_database_config");
  }
  // Never let URL options override verification or redirect the connection.
  url.search = "";
  const pool = new Pool({
    connectionString: url.toString(),
    ssl: { rejectUnauthorized: true, servername: url.hostname },
    enableChannelBinding: true,
    max,
    connectionTimeoutMillis: 5_000,
    query_timeout: 10_000,
    idleTimeoutMillis: 20_000,
  });
  pool.on("error", () => process.stderr.write("web.database_idle_connection_failed\n"));
  webPool = pool;
  return pool;
}

let store: JobStore | undefined;
export function getJobStore(): JobStore {
  return store ??= makePostgresJobStore(getWebDatabasePool());
}
