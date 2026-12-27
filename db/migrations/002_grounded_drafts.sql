-- Apply directly as patent_schema, after 001_foundation.sql.
BEGIN;

ALTER TABLE patent.jobs DROP CONSTRAINT jobs_status_check;
ALTER TABLE patent.jobs ADD CHECK (status IN ('queued', 'running', 'succeeded', 'blocked', 'failed'));

-- Checkpoints are for exactly one frozen job/revision. Outline order is
-- retained in an array; slot results are keyed by code-assigned stable ID.
CREATE TABLE patent.drafts (
    job_id uuid PRIMARY KEY REFERENCES patent.jobs (id),
    outline jsonb,
    blocks jsonb NOT NULL DEFAULT '{}'::jsonb,
    attempts jsonb NOT NULL DEFAULT '{}'::jsonb,
    report jsonb
);

GRANT SELECT (job_id, report) ON patent.drafts TO patent_web;
GRANT SELECT, INSERT ON patent.drafts TO patent_worker;
GRANT UPDATE (outline, blocks, attempts, report) ON patent.drafts TO patent_worker;

COMMIT;
