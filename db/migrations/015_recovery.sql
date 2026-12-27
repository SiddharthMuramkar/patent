-- Apply directly as patent_schema, with workers stopped during the upgrade.
BEGIN;

ALTER TABLE patent.jobs DROP CONSTRAINT jobs_status_check;
ALTER TABLE patent.jobs ADD CHECK (status IN ('queued', 'running', 'paused', 'succeeded', 'blocked', 'failed'));

-- Earlier workers labeled this recoverable adapter failure as failed. Preserve
-- its revision, stage and checkpoints; don't requeue it without owner action.
UPDATE patent.jobs
   SET status = 'paused', lease_token = NULL, lease_until = NULL
 WHERE status = 'failed' AND error_code = 'scripted_adapter_failed';

-- The web role may only perform this conditional transition. Do not grant
-- direct writes on job status, leases, checkpoints or the frozen revision.
CREATE FUNCTION patent.resume_paused_job(target_project text, target_job uuid)
RETURNS TABLE (job_id uuid, revision_id uuid, status text, stage text, error_code text)
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    UPDATE patent.jobs j
       SET status = 'queued', error_code = NULL, updated_at = clock_timestamp()
      FROM patent.revisions r
     WHERE r.id = j.revision_id AND r.project_id = target_project AND j.id = target_job
       AND j.status = 'paused'
    RETURNING j.id, j.revision_id, j.status, j.stage, j.error_code
$$;
REVOKE ALL ON FUNCTION patent.resume_paused_job(text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.resume_paused_job(text, uuid) TO patent_web;

COMMIT;
