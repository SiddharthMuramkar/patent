-- Stop workers before applying. New revisions declare their adapter in versions;
-- legacy v1 jobs pin the adapter once rather than switching on Resume.
BEGIN;

ALTER TABLE patent.jobs ADD COLUMN draft_adapter text CHECK (draft_adapter IN ('scripted', 'live-synthetic'));

UPDATE patent.jobs j
   SET draft_adapter = CASE
       WHEN j.inference_started OR j.error_code IN (
           'inference_approval_required', 'inference_unavailable', 'inference_context_limit'
       ) THEN 'live-synthetic'
       ELSE 'scripted' END
 WHERE j.inference_started OR j.error_code IN (
           'inference_approval_required', 'inference_unavailable', 'inference_context_limit', 'scripted_adapter_failed'
       ) OR EXISTS (
           SELECT 1 FROM patent.drafts d WHERE d.job_id = j.id
           AND (d.outline IS NOT NULL OR d.blocks <> '{}' OR d.attempts <> '{}')
       );

-- A fixed-size request cannot be made smaller by retrying this revision.
UPDATE patent.jobs
   SET status = 'blocked', updated_at = clock_timestamp()
 WHERE status = 'paused' AND error_code = 'inference_context_limit';

GRANT UPDATE (draft_adapter) ON patent.jobs TO patent_worker;

COMMIT;
