-- Apply directly as patent_schema, not through a runtime connection or pooler.
BEGIN;

CREATE SCHEMA patent;

CREATE TABLE patent.revisions (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    project_id text NOT NULL,
    fingerprint text NOT NULL,
    intake jsonb NOT NULL,
    versions jsonb NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    UNIQUE (project_id, fingerprint),
    CHECK (intake @> '{"dataClass":"synthetic","syntheticAttestation":true}'::jsonb)
);

CREATE TABLE patent.jobs (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    revision_id uuid NOT NULL UNIQUE REFERENCES patent.revisions (id),
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'succeeded', 'failed')),
    stage text NOT NULL DEFAULT 'queued',
    error_code text,
    lease_token uuid,
    lease_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX jobs_pending ON patent.jobs (created_at, id) WHERE status IN ('queued', 'running');

REVOKE ALL ON SCHEMA patent FROM PUBLIC;
GRANT USAGE ON SCHEMA patent TO patent_web, patent_worker;
GRANT SELECT (id, project_id, fingerprint) ON patent.revisions TO patent_web;
GRANT INSERT (project_id, fingerprint, intake, versions) ON patent.revisions TO patent_web;
GRANT SELECT (id, revision_id, status, stage, error_code) ON patent.jobs TO patent_web;
GRANT INSERT (revision_id) ON patent.jobs TO patent_web;
GRANT SELECT (id, project_id, intake, versions) ON patent.revisions TO patent_worker;
GRANT SELECT ON patent.jobs TO patent_worker;
GRANT UPDATE (status, stage, error_code, lease_token, lease_until, updated_at) ON patent.jobs TO patent_worker;

COMMIT;
