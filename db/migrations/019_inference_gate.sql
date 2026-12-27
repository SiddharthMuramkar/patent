-- Apply as patent_schema. Starts empty; neither runtime can grant approval.
BEGIN;

CREATE TABLE patent.inference_route_approvals (
    id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    model text NOT NULL,
    canonical_model text NOT NULL,
    endpoint text NOT NULL,
    policy_version text NOT NULL,
    render_service_id text NOT NULL,
    key_sha256 text NOT NULL CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
    approved_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at timestamptz
);
CREATE UNIQUE INDEX one_approved_inference_route
    ON patent.inference_route_approvals ((true)) WHERE revoked_at IS NULL;

CREATE TABLE patent.inference_project_opt_ins (
    project_id text NOT NULL,
    route_id uuid NOT NULL REFERENCES patent.inference_route_approvals (id),
    opted_in_at timestamptz NOT NULL DEFAULT clock_timestamp(),
    revoked_at timestamptz,
    PRIMARY KEY (project_id, route_id)
);

-- A paid run must never silently switch to the scripted adapter on resume.
ALTER TABLE patent.jobs ADD COLUMN inference_started boolean NOT NULL DEFAULT false;

GRANT SELECT ON patent.inference_route_approvals, patent.inference_project_opt_ins TO patent_worker;
GRANT UPDATE (inference_started) ON patent.jobs TO patent_worker;

COMMIT;
