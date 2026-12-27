-- Apply directly as patent_schema after the grounded draft migration.
BEGIN;

-- A revision belongs to exactly one project. There is at most one immutable
-- export per revision; only the worker may insert it, in the publish transaction.
CREATE TABLE patent.docx_exports (
    revision_id uuid PRIMARY KEY REFERENCES patent.revisions (id),
    contents bytea NOT NULL CHECK (octet_length(contents) BETWEEN 1 AND 4194304)
);

CREATE INDEX revisions_project_history ON patent.revisions (project_id, created_at DESC, id DESC);

GRANT SELECT (created_at) ON patent.revisions TO patent_web;
GRANT SELECT (revision_id, contents) ON patent.docx_exports TO patent_web;
GRANT INSERT (revision_id, contents) ON patent.docx_exports TO patent_worker;

COMMIT;
