-- Phase 2 air-gapped Search Sandbox (search schema) and Curated Reference / IDS
-- Ledger / India Form 3 integration (patent schema). Search runtime data is
-- physically separated in its own schema; search_worker has zero grants on the
-- patent drafting schema and patent_web/patent_worker/drafting_worker have zero
-- grants on the search schema. Cross-boundary promotion runs only through the
-- explicit SECURITY DEFINER Curated Reference promotion action.
BEGIN;

-- ---------------------------------------------------------------------------
-- Search schema: separate runtime schema, grants, session scope and tables.
-- ---------------------------------------------------------------------------
CREATE SCHEMA search;
REVOKE ALL ON SCHEMA search FROM PUBLIC;
REVOKE ALL ON SCHEMA search FROM patent_web, patent_worker, drafting_worker;
GRANT USAGE ON SCHEMA search TO search_worker;
-- search_worker must not have even schema usage on the drafting schema.
REVOKE ALL ON SCHEMA patent FROM search_worker;

CREATE FUNCTION search.app_tenant_id() RETURNS uuid
LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.search_tenant_id', true), '')::uuid $$;

CREATE FUNCTION search.app_actor_id() RETURNS text
LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.search_actor_id', true), '') $$;

CREATE FUNCTION search.app_scope() RETURNS text
LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.search_scope', true), '') $$;

CREATE TABLE search.search_sessions (
    session_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    matter_id uuid,
    actor_user_id text NOT NULL CHECK (char_length(btrim(actor_user_id)) BETWEEN 1 AND 200),
    scope text NOT NULL CHECK (scope = 'search_sandbox'),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '12 hours')
);

CREATE TABLE search.search_queries (
    query_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    matter_id uuid,
    created_by_user_id text NOT NULL CHECK (char_length(btrim(created_by_user_id)) BETWEEN 1 AND 200),
    scrubbed_payload jsonb NOT NULL CHECK (jsonb_typeof(scrubbed_payload) = 'object'),
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    scrubber_version text NOT NULL,
    status text NOT NULL DEFAULT 'pending_approval'
        CHECK (status IN ('pending_approval', 'approved', 'dispatched', 'completed', 'rejected')),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CHECK (expires_at > created_at)
);
CREATE INDEX search_queries_tenant_created ON search.search_queries (tenant_id, created_at);

CREATE TABLE search.search_dispatch_approvals (
    approval_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    query_id uuid NOT NULL REFERENCES search.search_queries (query_id),
    tenant_id uuid NOT NULL,
    matter_id uuid,
    approved_by_user_id text NOT NULL CHECK (char_length(btrim(approved_by_user_id)) BETWEEN 1 AND 200),
    payload_approved boolean NOT NULL CHECK (payload_approved),
    endpoint_approved boolean NOT NULL CHECK (endpoint_approved),
    residency_approved boolean NOT NULL CHECK (residency_approved),
    payload_sha256 text NOT NULL CHECK (payload_sha256 ~ '^[0-9a-f]{64}$'),
    endpoint text NOT NULL CHECK (endpoint ~ '^https://' AND endpoint !~* 'api\.parallel\.ai|iprsearch\.ipindia'),
    provider text NOT NULL CHECK (provider IN (
        'uspto_odp', 'google_patents_bigquery', 'epo_ops', 'eu_parallel_search', 'eu_parallel_extract'
    )),
    residency text NOT NULL CHECK (residency IN ('US', 'EU')),
    mode text CHECK (mode IS NULL OR mode IN ('turbo', 'fast', 'basic')),
    provider_options jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(provider_options) = 'object'),
    export_clearance text NOT NULL CHECK (export_clearance IN (
        'not_required', 'publication', 'ffl_clearance', 'non_us_origin'
    )),
    export_checked_at timestamptz NOT NULL,
    approved_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CHECK (expires_at > approved_at),
    CHECK (provider <> 'eu_parallel_search' OR mode IN ('turbo', 'fast', 'basic')),
    CHECK (provider <> 'eu_parallel_extract' OR mode = 'fast'),
    UNIQUE (query_id, endpoint, residency)
);
CREATE INDEX search_approvals_tenant ON search.search_dispatch_approvals (tenant_id, approved_at);

CREATE TABLE search.search_runs (
    run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    query_id uuid NOT NULL REFERENCES search.search_queries (query_id),
    approval_id uuid NOT NULL REFERENCES search.search_dispatch_approvals (approval_id),
    tenant_id uuid NOT NULL,
    matter_id uuid,
    provider text NOT NULL CHECK (provider IN (
        'uspto_odp', 'google_patents_bigquery', 'epo_ops', 'eu_parallel_search', 'eu_parallel_extract'
    )),
    endpoint text NOT NULL,
    mode text,
    status text NOT NULL CHECK (status IN ('pending', 'succeeded', 'failed', 'blocked', 'quota_limited')),
    request_units integer NOT NULL DEFAULT 0 CHECK (request_units >= 0),
    response_bytes bigint NOT NULL DEFAULT 0 CHECK (response_bytes >= 0),
    error_code text CHECK (error_code IS NULL OR char_length(error_code) <= 120),
    created_at timestamptz NOT NULL,
    completed_at timestamptz
);
CREATE INDEX search_runs_tenant_created ON search.search_runs (tenant_id, created_at);

CREATE TABLE search.search_hits (
    hit_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL REFERENCES search.search_runs (run_id),
    tenant_id uuid NOT NULL,
    matter_id uuid,
    provider text NOT NULL,
    publication_number text NOT NULL CHECK (char_length(btrim(publication_number)) BETWEEN 1 AND 240),
    family_id text,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 500),
    source_url text,
    raw_payload jsonb NOT NULL,
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CHECK (expires_at > created_at)
);
CREATE INDEX search_hits_expiry ON search.search_hits (expires_at);
CREATE INDEX search_hits_tenant_matter_pub ON search.search_hits (tenant_id, matter_id, publication_number);

CREATE TABLE search.curated_candidates (
    candidate_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL,
    matter_id uuid NOT NULL,
    staged_by_user_id text NOT NULL CHECK (char_length(btrim(staged_by_user_id)) BETWEEN 1 AND 200),
    source_hit_id uuid REFERENCES search.search_hits (hit_id) ON DELETE SET NULL,
    publication_number text NOT NULL CHECK (char_length(btrim(publication_number)) BETWEEN 1 AND 240),
    normalized_publication_number text NOT NULL CHECK (char_length(normalized_publication_number) >= 1),
    family_id text,
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 500),
    source_url text,
    prior_art_identifiers jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(prior_art_identifiers) = 'array'),
    status text NOT NULL DEFAULT 'staged' CHECK (status IN ('staged', 'promoted', 'rejected')),
    promoted_reference_id uuid,
    staged_at timestamptz NOT NULL,
    promoted_at timestamptz,
    UNIQUE (tenant_id, matter_id, normalized_publication_number)
);
CREATE INDEX curated_candidates_matter ON search.curated_candidates (tenant_id, matter_id, status);

-- Global provider quota/rate-limit counters and per-key concurrency locks are
-- search-schema-only state; no drafting table or index is shared with them.
CREATE TABLE search.provider_usage (
    provider text NOT NULL,
    quota_key text NOT NULL,
    period_start timestamptz NOT NULL,
    requests integer NOT NULL DEFAULT 0 CHECK (requests >= 0),
    bytes_used bigint NOT NULL DEFAULT 0 CHECK (bytes_used >= 0),
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (provider, quota_key, period_start)
);

CREATE TABLE search.odp_key_locks (
    key_sha256 text PRIMARY KEY CHECK (key_sha256 ~ '^[0-9a-f]{64}$'),
    lease_id uuid NOT NULL,
    acquired_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CHECK (expires_at > acquired_at)
);

ALTER TABLE search.search_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE search.search_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE search.search_queries ENABLE ROW LEVEL SECURITY;
ALTER TABLE search.search_queries FORCE ROW LEVEL SECURITY;
ALTER TABLE search.search_dispatch_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE search.search_dispatch_approvals FORCE ROW LEVEL SECURITY;
ALTER TABLE search.search_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE search.search_runs FORCE ROW LEVEL SECURITY;
ALTER TABLE search.search_hits ENABLE ROW LEVEL SECURITY;
ALTER TABLE search.search_hits FORCE ROW LEVEL SECURITY;
ALTER TABLE search.curated_candidates ENABLE ROW LEVEL SECURITY;
ALTER TABLE search.curated_candidates FORCE ROW LEVEL SECURITY;

CREATE POLICY search_sessions_owner ON search.search_sessions
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY search_sessions_tenant ON search.search_sessions
    FOR ALL TO PUBLIC
    USING (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox')
    WITH CHECK (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox');

CREATE POLICY search_queries_owner ON search.search_queries
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY search_queries_tenant ON search.search_queries
    FOR ALL TO PUBLIC
    USING (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox')
    WITH CHECK (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox');

CREATE POLICY search_approvals_owner ON search.search_dispatch_approvals
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY search_approvals_tenant ON search.search_dispatch_approvals
    FOR ALL TO PUBLIC
    USING (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox')
    WITH CHECK (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox');

CREATE POLICY search_runs_owner ON search.search_runs
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY search_runs_tenant ON search.search_runs
    FOR ALL TO PUBLIC
    USING (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox')
    WITH CHECK (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox');

CREATE POLICY search_hits_owner ON search.search_hits
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY search_hits_tenant ON search.search_hits
    FOR ALL TO PUBLIC
    USING (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox')
    WITH CHECK (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox');

CREATE POLICY curated_candidates_owner ON search.curated_candidates
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY curated_candidates_tenant ON search.curated_candidates
    FOR ALL TO PUBLIC
    USING (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox')
    WITH CHECK (tenant_id = search.app_tenant_id() AND search.app_scope() = 'search_sandbox');

REVOKE ALL ON ALL TABLES IN SCHEMA search FROM PUBLIC, patent_web, patent_worker, drafting_worker;
GRANT SELECT, INSERT, UPDATE ON
    search.search_sessions,
    search.search_queries,
    search.search_dispatch_approvals,
    search.search_runs,
    search.search_hits,
    search.curated_candidates,
    search.provider_usage
TO search_worker;
GRANT SELECT, INSERT, UPDATE, DELETE ON search.odp_key_locks TO search_worker;

-- ---------------------------------------------------------------------------
-- Patent schema: Litigation Hold, export posture, Curated Reference / IDS
-- Ledger, submissions/fees, artifacts, India Form 3 counterparts and
-- ephemeral critique/FTO prior-art extraction review queue.
-- ---------------------------------------------------------------------------
CREATE TABLE patent.search_litigation_holds (
    hold_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    activated_by_user_id text NOT NULL CHECK (char_length(btrim(activated_by_user_id)) BETWEEN 1 AND 200),
    activated_at timestamptz NOT NULL,
    released_by_user_id text,
    released_at timestamptz,
    release_reason text,
    CHECK (
        (released_at IS NULL AND released_by_user_id IS NULL AND release_reason IS NULL)
        OR (released_at IS NOT NULL AND released_by_user_id IS NOT NULL
            AND char_length(btrim(release_reason)) BETWEEN 1 AND 1000)
    ),
    CHECK (released_at IS NULL OR released_at >= activated_at)
);
CREATE UNIQUE INDEX search_litigation_holds_one_active
    ON patent.search_litigation_holds (tenant_id, COALESCE(matter_id, '00000000-0000-0000-0000-000000000000'::uuid))
    WHERE released_at IS NULL;

CREATE TABLE patent.matter_export_posture (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    origin_jurisdiction text NOT NULL CHECK (origin_jurisdiction IN ('US', 'IN', 'EU', 'OTHER')),
    matter_jurisdiction text NOT NULL DEFAULT 'US' CHECK (matter_jurisdiction IN ('US', 'IN')),
    published boolean NOT NULL DEFAULT false,
    publication_reference text,
    published_at timestamptz,
    ffl_cleared boolean NOT NULL DEFAULT false,
    ffl_evidence jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(ffl_evidence) = 'object'),
    updated_by_user_id text NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, matter_id)
);

CREATE TABLE patent.ids_references (
    reference_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    publication_number text NOT NULL CHECK (char_length(btrim(publication_number)) BETWEEN 1 AND 240),
    normalized_publication_number text NOT NULL CHECK (char_length(normalized_publication_number) >= 1),
    family_id text,
    normalized_family_id text CHECK (normalized_family_id IS NULL OR char_length(normalized_family_id) >= 1),
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 500),
    source_url text,
    prior_art_identifiers jsonb NOT NULL DEFAULT '[]'::jsonb
        CHECK (jsonb_typeof(prior_art_identifiers) = 'array'),
    framing_citation text NOT NULL DEFAULT '37 CFR §1.97(h)'
        CHECK (framing_citation = '37 CFR §1.97(h)'),
    no_materiality_framing boolean NOT NULL DEFAULT true CHECK (no_materiality_framing),
    -- There is deliberately no legal materiality or patentability opinion
    -- column that can ever be populated on an IDS Ledger record.
    materiality_opinion text CHECK (materiality_opinion IS NULL),
    patentability_opinion text CHECK (patentability_opinion IS NULL),
    source_candidate_id uuid,
    promotion_mode text NOT NULL CHECK (promotion_mode IN ('mode_a_inventor', 'mode_b_practitioner')),
    promoted_by_user_id text NOT NULL CHECK (char_length(btrim(promoted_by_user_id)) BETWEEN 1 AND 200),
    promotion_jurisdiction text CHECK (promotion_jurisdiction IS NULL OR promotion_jurisdiction IN ('US', 'IN')),
    verification_id uuid REFERENCES patent.practitioner_verifications (verification_id),
    non_advice_notice text,
    promoted_at timestamptz NOT NULL,
    CHECK (
        promotion_mode <> 'mode_a_inventor'
        OR (non_advice_notice IS NOT NULL AND verification_id IS NULL AND promotion_jurisdiction IS NULL)
    ),
    CHECK (
        promotion_mode <> 'mode_b_practitioner'
        OR (verification_id IS NOT NULL AND promotion_jurisdiction IS NOT NULL AND non_advice_notice IS NULL)
    )
);
CREATE UNIQUE INDEX ids_references_publication_unique
    ON patent.ids_references (tenant_id, matter_id, normalized_publication_number);
CREATE UNIQUE INDEX ids_references_family_unique
    ON patent.ids_references (tenant_id, matter_id, normalized_family_id)
    WHERE normalized_family_id IS NOT NULL;

CREATE TABLE patent.ids_promotion_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    reference_id uuid NOT NULL REFERENCES patent.ids_references (reference_id),
    actor_user_id text NOT NULL,
    promotion_mode text NOT NULL CHECK (promotion_mode IN ('mode_a_inventor', 'mode_b_practitioner')),
    jurisdiction text CHECK (jurisdiction IS NULL OR jurisdiction IN ('US', 'IN')),
    verification_id uuid,
    candidate_id uuid,
    review_queue_id uuid,
    non_advice_notice text,
    framing_citation text NOT NULL CHECK (framing_citation = '37 CFR §1.97(h)'),
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.ids_submissions (
    submission_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    application_number text NOT NULL CHECK (char_length(btrim(application_number)) BETWEEN 1 AND 120),
    sequence integer NOT NULL CHECK (sequence >= 1),
    parent_matter_id uuid REFERENCES patent.matters (matter_id),
    include_parent_references boolean NOT NULL DEFAULT false,
    status text NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'generated', 'filed')),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    counted_item_count integer NOT NULL DEFAULT 0 CHECK (counted_item_count >= 0),
    cumulative_item_count integer NOT NULL DEFAULT 0 CHECK (cumulative_item_count >= 0),
    tier_fee_dollars integer NOT NULL DEFAULT 0 CHECK (tier_fee_dollars IN (0, 200, 500, 800)),
    prior_paid_dollars integer NOT NULL DEFAULT 0 CHECK (prior_paid_dollars >= 0),
    fee_due_dollars integer NOT NULL DEFAULT 0 CHECK (fee_due_dollars >= 0),
    fee_assertion_text text,
    last_generated_at timestamptz,
    UNIQUE (tenant_id, matter_id, application_number, sequence)
);

CREATE TABLE patent.ids_submission_items (
    item_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    submission_id uuid NOT NULL REFERENCES patent.ids_submissions (submission_id),
    reference_id uuid NOT NULL REFERENCES patent.ids_references (reference_id),
    listed boolean NOT NULL DEFAULT true,
    parent_excluded boolean NOT NULL DEFAULT false,
    counted boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (submission_id, reference_id)
);

CREATE TABLE patent.filing_package_artifacts (
    artifact_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    kind text NOT NULL CHECK (kind IN ('us_ids_sb08_package', 'india_form3_package')),
    version integer NOT NULL CHECK (version >= 1),
    data jsonb NOT NULL CHECK (jsonb_typeof(data) = 'object'),
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    status text NOT NULL DEFAULT 'current' CHECK (status IN ('current', 'stale')),
    generated_by_user_id text NOT NULL,
    generated_at timestamptz NOT NULL,
    invalidated_at timestamptz,
    invalidation_reason text,
    UNIQUE (tenant_id, matter_id, kind, version)
);
CREATE UNIQUE INDEX filing_package_artifacts_one_current
    ON patent.filing_package_artifacts (tenant_id, matter_id, kind)
    WHERE status = 'current';

CREATE TABLE patent.ids_foreign_counterparts (
    counterpart_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    reference_id uuid REFERENCES patent.ids_references (reference_id),
    family_id text,
    country_code text NOT NULL CHECK (country_code ~ '^[A-Z]{2}$'),
    application_number text NOT NULL CHECK (char_length(btrim(application_number)) BETWEEN 1 AND 120),
    publication_number text,
    filing_date date,
    publication_date date,
    status text NOT NULL CHECK (status IN ('pending', 'granted', 'rejected', 'abandoned', 'lapsed', 'disposed')),
    disposal_date date,
    source text NOT NULL CHECK (source IN ('manual', 'epo_ops', 'odp', 'wipo_manual')),
    active boolean NOT NULL DEFAULT true,
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, country_code, application_number)
);

CREATE TABLE patent.ephemeral_review_outputs (
    output_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    kind text NOT NULL CHECK (kind IN ('adversarial_critique', 'fto')),
    created_by_user_id text NOT NULL,
    prose text NOT NULL CHECK (char_length(prose) BETWEEN 0 AND 500000),
    prose_sha256 text NOT NULL CHECK (prose_sha256 ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL,
    purge_after timestamptz NOT NULL,
    purged_at timestamptz,
    CHECK (purge_after > created_at),
    CHECK (purged_at IS NULL OR purged_at >= created_at),
    CHECK (purged_at IS NOT NULL OR char_length(btrim(prose)) > 0)
);

CREATE TABLE patent.ids_prior_art_review_queue (
    queue_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    identifier text NOT NULL CHECK (char_length(btrim(identifier)) BETWEEN 3 AND 200),
    normalized_identifier text NOT NULL CHECK (char_length(normalized_identifier) >= 1),
    source_kind text NOT NULL CHECK (source_kind IN ('adversarial_critique', 'fto')),
    source_output_id uuid REFERENCES patent.ephemeral_review_outputs (output_id),
    status text NOT NULL DEFAULT 'pending_review'
        CHECK (status IN ('pending_review', 'promoted', 'dismissed')),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, normalized_identifier)
);

ALTER TABLE patent.search_litigation_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.search_litigation_holds FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_export_posture ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_export_posture FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_references ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_references FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_promotion_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_promotion_events FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_submissions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_submissions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_submission_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_submission_items FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.filing_package_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.filing_package_artifacts FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_foreign_counterparts ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_foreign_counterparts FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.ephemeral_review_outputs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.ephemeral_review_outputs FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_prior_art_review_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.ids_prior_art_review_queue FORCE ROW LEVEL SECURITY;

CREATE POLICY search_litigation_holds_owner ON patent.search_litigation_holds
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY search_litigation_holds_tenant_read ON patent.search_litigation_holds
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = search_litigation_holds.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            )
            OR (matter_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = search_litigation_holds.matter_id
                   AND mm.tenant_id = search_litigation_holds.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            ))
        )
    );

CREATE POLICY matter_export_posture_owner ON patent.matter_export_posture
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY matter_export_posture_member ON patent.matter_export_posture
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = matter_export_posture.matter_id
               AND mm.tenant_id = matter_export_posture.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = matter_export_posture.matter_id
               AND mm.tenant_id = matter_export_posture.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE POLICY ids_references_owner ON patent.ids_references
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY ids_references_member_read ON patent.ids_references
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ids_references.matter_id
               AND mm.tenant_id = ids_references.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE POLICY ids_promotion_events_owner ON patent.ids_promotion_events
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY ids_promotion_events_member_read ON patent.ids_promotion_events
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ids_promotion_events.matter_id
               AND mm.tenant_id = ids_promotion_events.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE POLICY ids_submissions_owner ON patent.ids_submissions
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY ids_submissions_member ON patent.ids_submissions
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ids_submissions.matter_id
               AND mm.tenant_id = ids_submissions.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ids_submissions.matter_id
               AND mm.tenant_id = ids_submissions.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE POLICY ids_submission_items_owner ON patent.ids_submission_items
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY ids_submission_items_member ON patent.ids_submission_items
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ids_submission_items.matter_id
               AND mm.tenant_id = ids_submission_items.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ids_submission_items.matter_id
               AND mm.tenant_id = ids_submission_items.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE POLICY filing_package_artifacts_owner ON patent.filing_package_artifacts
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY filing_package_artifacts_member ON patent.filing_package_artifacts
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = filing_package_artifacts.matter_id
               AND mm.tenant_id = filing_package_artifacts.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = filing_package_artifacts.matter_id
               AND mm.tenant_id = filing_package_artifacts.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE POLICY ids_foreign_counterparts_owner ON patent.ids_foreign_counterparts
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY ids_foreign_counterparts_member ON patent.ids_foreign_counterparts
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ids_foreign_counterparts.matter_id
               AND mm.tenant_id = ids_foreign_counterparts.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ids_foreign_counterparts.matter_id
               AND mm.tenant_id = ids_foreign_counterparts.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE POLICY ephemeral_review_outputs_owner ON patent.ephemeral_review_outputs
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY ephemeral_review_outputs_member_read ON patent.ephemeral_review_outputs
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ephemeral_review_outputs.matter_id
               AND mm.tenant_id = ephemeral_review_outputs.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );
CREATE POLICY ephemeral_review_outputs_member_insert ON patent.ephemeral_review_outputs
    FOR INSERT TO PUBLIC
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND created_by_user_id = patent.app_user_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ephemeral_review_outputs.matter_id
               AND mm.tenant_id = ephemeral_review_outputs.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE POLICY ids_prior_art_review_queue_owner ON patent.ids_prior_art_review_queue
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY ids_prior_art_review_queue_member ON patent.ids_prior_art_review_queue
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ids_prior_art_review_queue.matter_id
               AND mm.tenant_id = ids_prior_art_review_queue.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = ids_prior_art_review_queue.matter_id
               AND mm.tenant_id = ids_prior_art_review_queue.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE TRIGGER ids_references_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.ids_references
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER ids_promotion_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.ids_promotion_events
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

-- ---------------------------------------------------------------------------
-- Functions.
-- ---------------------------------------------------------------------------
CREATE FUNCTION patent.set_litigation_hold(
    p_matter uuid,
    p_reason text,
    p_now timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_actor text := patent.app_user_id();
    v_kind text;
    v_personal_owner text;
    v_matter_owner text;
    v_role text;
    v_compliance boolean := false;
    v_authorized boolean := false;
    v_hold uuid := gen_random_uuid();
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF v_tenant IS NULL OR v_actor IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_now IS NULL THEN
        RAISE EXCEPTION 'now_required' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    SELECT tenant_kind, personal_owner_user_id INTO v_kind, v_personal_owner
      FROM patent.tenants WHERE tenant_id = v_tenant;
    IF v_kind IS NULL THEN
        RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    SELECT owner_user_id INTO v_matter_owner
      FROM patent.matters WHERE matter_id = p_matter AND tenant_id = v_tenant;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
    IF v_matter_owner IS NULL THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_kind = 'personal' THEN
        v_authorized := (v_personal_owner = v_actor OR v_matter_owner = v_actor);
    ELSE
        SELECT tm.org_role, tm.is_compliance_actor INTO v_role, v_compliance
          FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = v_actor AND tm.revoked_at IS NULL;
        IF v_role IS NOT NULL THEN
            v_authorized := v_role IN ('tenant_owner', 'tenant_admin') OR COALESCE(v_compliance, false);
            IF NOT v_authorized AND v_role = 'practitioner' THEN
                v_authorized := patent.is_verified_practitioner(v_tenant, v_actor, 'US', p_now)
                    OR patent.is_verified_practitioner(v_tenant, v_actor, 'IN', p_now);
            END IF;
        END IF;
    END IF;
    IF NOT v_authorized THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    BEGIN
        INSERT INTO patent.search_litigation_holds
            (hold_id, tenant_id, matter_id, reason, activated_by_user_id, activated_at)
        VALUES (v_hold, v_tenant, p_matter, btrim(p_reason), v_actor, p_now);
    EXCEPTION WHEN unique_violation THEN
        RAISE EXCEPTION 'litigation_hold_active' USING ERRCODE = '23505';
    END;
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_actor, 'litigation_hold_activated',
            v_hold::text, btrim(p_reason), jsonb_build_object('holdId', v_hold), p_now);
    RETURN v_hold;
END;
$$;

CREATE FUNCTION patent.release_litigation_hold(
    p_hold uuid,
    p_reason text,
    p_now timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_actor text := patent.app_user_id();
    v_kind text;
    v_personal_owner text;
    v_matter_id uuid;
    v_matter_owner text;
    v_role text;
    v_compliance boolean := false;
    v_authorized boolean := false;
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF v_tenant IS NULL OR v_actor IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_now IS NULL THEN
        RAISE EXCEPTION 'now_required' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    SELECT tenant_kind, personal_owner_user_id INTO v_kind, v_personal_owner
      FROM patent.tenants WHERE tenant_id = v_tenant;
    IF v_kind IS NULL THEN
        RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
    END IF;
    SELECT matter_id, activated_at INTO v_matter_id
      FROM patent.search_litigation_holds
     WHERE hold_id = p_hold AND tenant_id = v_tenant AND released_at IS NULL;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'litigation_hold_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_matter_id IS NOT NULL THEN
        PERFORM set_config('app.lookup_matter_id', v_matter_id::text, true);
        SELECT owner_user_id INTO v_matter_owner
          FROM patent.matters WHERE matter_id = v_matter_id AND tenant_id = v_tenant;
        PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
    END IF;
    IF v_kind = 'personal' THEN
        v_authorized := (v_personal_owner = v_actor OR v_matter_owner = v_actor);
    ELSE
        SELECT tm.org_role, tm.is_compliance_actor INTO v_role, v_compliance
          FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = v_actor AND tm.revoked_at IS NULL;
        IF v_role IS NOT NULL THEN
            v_authorized := v_role IN ('tenant_owner', 'tenant_admin') OR COALESCE(v_compliance, false);
            IF NOT v_authorized AND v_role = 'practitioner' THEN
                v_authorized := patent.is_verified_practitioner(v_tenant, v_actor, 'US', p_now)
                    OR patent.is_verified_practitioner(v_tenant, v_actor, 'IN', p_now);
            END IF;
        END IF;
    END IF;
    IF NOT v_authorized THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    UPDATE patent.search_litigation_holds
       SET released_by_user_id = v_actor, released_at = p_now, release_reason = btrim(p_reason)
     WHERE hold_id = p_hold AND tenant_id = v_tenant AND released_at IS NULL;
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, v_matter_id, v_actor, 'litigation_hold_released',
            p_hold::text, btrim(p_reason), jsonb_build_object('holdId', p_hold), p_now);
    RETURN p_hold;
END;
$$;

CREATE FUNCTION patent.promote_curated_reference(
    p_matter uuid,
    p_mode text,
    p_jurisdiction text,
    p_candidate_id uuid,
    p_reference jsonb,
    p_non_advice_notice boolean,
    p_now timestamptz
)
RETURNS TABLE (
    reference_id uuid,
    deduplicated boolean,
    framing_citation text,
    promotion_mode text,
    verification_id uuid,
    non_advice_notice text
)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_actor text := patent.app_user_id();
    v_kind text;
    v_personal_owner text;
    v_matter_owner text;
    v_matter_jurisdiction text := 'US';
    v_role text;
    v_authorized boolean := false;
    v_verification uuid;
    v_mode text;
    v_jurisdiction text;
    v_notice text;
    v_cand_pub text;
    v_cand_family text;
    v_cand_title text;
    v_cand_url text;
    v_cand_prior jsonb := '[]'::jsonb;
    v_cand_status text;
    v_cand_ref uuid;
    v_pub text;
    v_pub_norm text;
    v_family text;
    v_family_norm text;
    v_title text;
    v_source_url text;
    v_prior jsonb := '[]'::jsonb;
    v_queue uuid;
    v_ref uuid := gen_random_uuid();
    v_dedup boolean := false;
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF v_tenant IS NULL OR v_actor IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_now IS NULL THEN
        RAISE EXCEPTION 'now_required' USING ERRCODE = '22023';
    END IF;
    IF p_matter IS NULL THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    SELECT tenant_kind, personal_owner_user_id INTO v_kind, v_personal_owner
      FROM patent.tenants WHERE tenant_id = v_tenant;
    IF v_kind IS NULL THEN
        RAISE EXCEPTION 'tenant_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    SELECT owner_user_id INTO v_matter_owner
      FROM patent.matters WHERE matter_id = p_matter AND tenant_id = v_tenant;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
    IF v_matter_owner IS NULL THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;

    IF v_kind = 'personal' THEN
        IF p_mode IS DISTINCT FROM 'mode_a_inventor' THEN
            RAISE EXCEPTION 'promotion_authority_forbidden' USING ERRCODE = '42501';
        END IF;
        IF p_non_advice_notice IS DISTINCT FROM true THEN
            RAISE EXCEPTION 'non_advice_notice_required' USING ERRCODE = '22023';
        END IF;
        IF v_matter_owner <> v_actor AND NOT EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = p_matter AND mm.tenant_id = v_tenant
               AND mm.user_id = v_actor AND mm.revoked_at IS NULL
        ) THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
        v_mode := 'mode_a_inventor';
        v_jurisdiction := NULL;
        v_verification := NULL;
        v_notice := 'Patent Studio is not a lawyer and does not provide legal advice. I am promoting this reference on my own behalf with no materiality or patentability admission under 37 CFR §1.97(h).';
    ELSE
        IF p_mode IS DISTINCT FROM 'mode_b_practitioner' THEN
            RAISE EXCEPTION 'promotion_authority_forbidden' USING ERRCODE = '42501';
        END IF;
        IF p_jurisdiction IS NULL OR p_jurisdiction NOT IN ('US', 'IN') THEN
            RAISE EXCEPTION 'jurisdiction_invalid' USING ERRCODE = '22023';
        END IF;
        SELECT COALESCE(
            (SELECT mp.matter_jurisdiction FROM patent.matter_export_posture mp
              WHERE mp.tenant_id = v_tenant AND mp.matter_id = p_matter),
            'US'
        ) INTO v_matter_jurisdiction;
        IF v_matter_jurisdiction <> p_jurisdiction THEN
            RAISE EXCEPTION 'jurisdiction_mismatch' USING ERRCODE = '22023';
        END IF;
        IF NOT patent.is_verified_practitioner(v_tenant, v_actor, p_jurisdiction, p_now) THEN
            RAISE EXCEPTION 'verified_practitioner_required' USING ERRCODE = '42501';
        END IF;
        SELECT v.verification_id INTO v_verification
          FROM patent.practitioner_verifications v
         WHERE v.tenant_id = v_tenant AND v.user_id = v_actor
           AND v.jurisdiction = p_jurisdiction
           AND v.verified_at <= p_now AND v.expires_at > p_now
         ORDER BY v.verified_at DESC LIMIT 1;
        IF v_verification IS NULL THEN
            RAISE EXCEPTION 'verified_practitioner_required' USING ERRCODE = '42501';
        END IF;
        IF NOT EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = p_matter AND mm.tenant_id = v_tenant
               AND mm.user_id = v_actor AND mm.revoked_at IS NULL
        ) THEN
            RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
        END IF;
        v_mode := 'mode_b_practitioner';
        v_jurisdiction := p_jurisdiction;
        v_notice := NULL;
    END IF;

    IF p_candidate_id IS NOT NULL THEN
        SELECT c.publication_number, c.family_id, c.title, c.source_url,
               c.prior_art_identifiers, c.status, c.promoted_reference_id
          INTO v_cand_pub, v_cand_family, v_cand_title, v_cand_url,
               v_cand_prior, v_cand_status, v_cand_ref
          FROM search.curated_candidates c
         WHERE c.candidate_id = p_candidate_id
           AND c.tenant_id = v_tenant AND c.matter_id = p_matter;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'candidate_not_found' USING ERRCODE = 'P0002';
        END IF;
        IF v_cand_status = 'rejected' THEN
            RAISE EXCEPTION 'candidate_rejected' USING ERRCODE = '22023';
        END IF;
        IF v_cand_status = 'promoted' AND v_cand_ref IS NOT NULL THEN
            RETURN QUERY SELECT v_cand_ref, true, '37 CFR §1.97(h)'::text, v_mode, v_verification, v_notice;
            RETURN;
        END IF;
    END IF;

    IF p_reference IS NOT NULL AND jsonb_typeof(p_reference) = 'object' THEN
        v_pub := COALESCE(NULLIF(btrim(COALESCE(p_reference->>'publicationNumber', p_reference->>'publication_number', '')), ''), v_cand_pub);
        v_family := COALESCE(NULLIF(btrim(COALESCE(p_reference->>'familyId', p_reference->>'family_id', '')), ''), v_cand_family);
        v_title := COALESCE(NULLIF(btrim(COALESCE(p_reference->>'title', '')), ''), v_cand_title);
        v_source_url := COALESCE(NULLIF(btrim(COALESCE(p_reference->>'sourceUrl', p_reference->>'source_url', '')), ''), v_cand_url);
        v_prior := COALESCE(p_reference->'priorArtIdentifiers', p_reference->'prior_art_identifiers', v_cand_prior);
        v_queue := NULLIF(COALESCE(p_reference->>'reviewQueueId', p_reference->>'review_queue_id', ''), '')::uuid;
    ELSE
        v_pub := v_cand_pub;
        v_family := v_cand_family;
        v_title := v_cand_title;
        v_source_url := v_cand_url;
        v_prior := v_cand_prior;
    END IF;
    IF v_prior IS NULL OR jsonb_typeof(v_prior) <> 'array' THEN
        v_prior := '[]'::jsonb;
    END IF;
    IF v_pub IS NULL OR btrim(v_pub) = '' THEN
        RAISE EXCEPTION 'reference_required' USING ERRCODE = '22023';
    END IF;
    IF v_title IS NULL OR btrim(v_title) = '' THEN
        RAISE EXCEPTION 'reference_title_required' USING ERRCODE = '22023';
    END IF;
    v_pub_norm := upper(regexp_replace(btrim(v_pub), '[^A-Za-z0-9]', '', 'g'));
    IF v_pub_norm = '' THEN
        RAISE EXCEPTION 'invalid_publication_number' USING ERRCODE = '22023';
    END IF;
    IF v_family IS NULL OR btrim(v_family) = '' THEN
        v_family := NULL;
        v_family_norm := NULL;
    ELSE
        v_family := btrim(v_family);
        v_family_norm := lower(regexp_replace(v_family, '[^A-Za-z0-9]', '', 'g'));
        IF v_family_norm = '' THEN v_family_norm := NULL; END IF;
    END IF;

    SELECT r.reference_id INTO v_ref
      FROM patent.ids_references r
     WHERE r.tenant_id = v_tenant AND r.matter_id = p_matter
       AND (
           r.normalized_publication_number = v_pub_norm
           OR (v_family_norm IS NOT NULL AND r.normalized_family_id = v_family_norm)
       )
     ORDER BY r.promoted_at, r.reference_id LIMIT 1;
    IF v_ref IS NOT NULL THEN
        v_dedup := true;
    ELSE
        v_ref := gen_random_uuid();
        BEGIN
            INSERT INTO patent.ids_references
                (reference_id, tenant_id, matter_id, publication_number, normalized_publication_number,
                 family_id, normalized_family_id, title, source_url, prior_art_identifiers,
                 framing_citation, no_materiality_framing, source_candidate_id, promotion_mode,
                 promoted_by_user_id, promotion_jurisdiction, verification_id, non_advice_notice, promoted_at)
            VALUES
                (v_ref, v_tenant, p_matter, btrim(v_pub), v_pub_norm, v_family, v_family_norm,
                 btrim(v_title), v_source_url, v_prior, '37 CFR §1.97(h)', true, p_candidate_id,
                 v_mode, v_actor, v_jurisdiction, v_verification, v_notice, p_now);
        EXCEPTION WHEN unique_violation THEN
            v_dedup := true;
            SELECT r.reference_id INTO v_ref
              FROM patent.ids_references r
             WHERE r.tenant_id = v_tenant AND r.matter_id = p_matter
               AND (
                   r.normalized_publication_number = v_pub_norm
                   OR (v_family_norm IS NOT NULL AND r.normalized_family_id = v_family_norm)
               )
             ORDER BY r.promoted_at, r.reference_id LIMIT 1;
        END;
    END IF;

    IF p_candidate_id IS NOT NULL THEN
        UPDATE search.curated_candidates
           SET status = 'promoted', promoted_reference_id = v_ref,
               promoted_at = COALESCE(promoted_at, p_now)
         WHERE candidate_id = p_candidate_id AND tenant_id = v_tenant AND matter_id = p_matter;
    END IF;
    IF v_queue IS NOT NULL THEN
        UPDATE patent.ids_prior_art_review_queue
           SET status = 'promoted', updated_at = p_now
         WHERE queue_id = v_queue AND tenant_id = v_tenant AND matter_id = p_matter;
    END IF;
    IF NOT v_dedup THEN
        INSERT INTO patent.ids_promotion_events
            (event_id, tenant_id, matter_id, reference_id, actor_user_id, promotion_mode,
             jurisdiction, verification_id, candidate_id, review_queue_id, non_advice_notice,
             framing_citation, created_at)
        VALUES
            (gen_random_uuid(), v_tenant, p_matter, v_ref, v_actor, v_mode,
             v_jurisdiction, v_verification, p_candidate_id, v_queue, v_notice,
             '37 CFR §1.97(h)', p_now);
        INSERT INTO patent.audit_events
            (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, details, created_at)
        VALUES
            (gen_random_uuid(), v_tenant, p_matter, v_actor, 'curated_reference_promoted',
             v_ref::text,
             jsonb_build_object('referenceId', v_ref, 'promotionMode', v_mode,
                                'framingCitation', '37 CFR §1.97(h)',
                                'candidateId', p_candidate_id, 'verificationId', v_verification),
             p_now);
        UPDATE patent.filing_package_artifacts
           SET status = 'stale', invalidated_at = p_now,
               invalidation_reason = 'curated_reference_changed'
         WHERE tenant_id = v_tenant AND matter_id = p_matter AND status = 'current';
    END IF;
    RETURN QUERY SELECT v_ref, v_dedup, '37 CFR §1.97(h)'::text, v_mode, v_verification, v_notice;
END;
$$;

CREATE FUNCTION patent.ids_parent_reference_keys(p_parent_matter uuid)
RETURNS TABLE (normalized_publication_number text, normalized_family_id text)
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT r.normalized_publication_number, r.normalized_family_id
      FROM patent.ids_references r
     WHERE r.tenant_id = patent.app_tenant_id()
       AND r.matter_id = p_parent_matter
$$;

CREATE FUNCTION patent.complete_ephemeral_purge(
    p_output uuid,
    p_identifiers jsonb,
    p_now timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid;
    v_matter uuid;
    v_kind text;
    v_purged timestamptz;
    v_raw text;
    v_identifier text;
    v_normalized text;
BEGIN
    IF p_now IS NULL THEN
        RAISE EXCEPTION 'now_required' USING ERRCODE = '22023';
    END IF;
    SELECT o.tenant_id, o.matter_id, o.kind, o.purged_at
      INTO v_tenant, v_matter, v_kind, v_purged
      FROM patent.ephemeral_review_outputs o
     WHERE o.output_id = p_output;
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'output_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_purged IS NOT NULL THEN
        RETURN false;
    END IF;
    IF EXISTS (
        SELECT 1 FROM patent.search_litigation_holds lh
         WHERE lh.tenant_id = v_tenant AND lh.released_at IS NULL
           AND (lh.matter_id IS NULL OR lh.matter_id = v_matter)
    ) THEN
        RETURN false;
    END IF;
    IF p_identifiers IS NOT NULL AND jsonb_typeof(p_identifiers) = 'array' THEN
        FOR v_raw IN SELECT jsonb_array_elements_text(p_identifiers) LOOP
            v_identifier := btrim(v_raw);
            IF char_length(v_identifier) >= 3 THEN
                v_normalized := upper(regexp_replace(v_identifier, '[^A-Za-z0-9]', '', 'g'));
                IF char_length(v_normalized) >= 1 THEN
                    INSERT INTO patent.ids_prior_art_review_queue
                        (queue_id, tenant_id, matter_id, identifier, normalized_identifier,
                         source_kind, source_output_id, status, created_at, updated_at)
                    VALUES
                        (gen_random_uuid(), v_tenant, v_matter, v_identifier, v_normalized,
                         v_kind, p_output, 'pending_review', p_now, p_now)
                    ON CONFLICT (tenant_id, matter_id, normalized_identifier) DO NOTHING;
                END IF;
            END IF;
        END LOOP;
    END IF;
    UPDATE patent.ephemeral_review_outputs
       SET prose = '', purged_at = p_now
     WHERE output_id = p_output AND purged_at IS NULL;
    RETURN true;
END;
$$;

CREATE FUNCTION search.export_clearance(
    p_tenant uuid,
    p_matter uuid,
    p_now timestamptz
)
RETURNS TABLE (allowed boolean, origin_jurisdiction text, basis text)
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_origin text;
    v_published boolean;
    v_ffl boolean;
    v_allowed boolean := false;
    v_basis text;
BEGIN
    IF p_now IS NULL THEN
        RAISE EXCEPTION 'now_required' USING ERRCODE = '22023';
    END IF;
    IF p_matter IS NULL THEN
        RETURN QUERY SELECT true, NULL::text, 'not_required'::text;
        RETURN;
    END IF;
    SELECT mp.origin_jurisdiction, mp.published, mp.ffl_cleared
      INTO v_origin, v_published, v_ffl
      FROM patent.matter_export_posture mp
     WHERE mp.tenant_id = p_tenant AND mp.matter_id = p_matter;
    IF NOT FOUND THEN
        -- Fail closed: an unverified matter is treated as an unpublished US-origin matter.
        RETURN QUERY SELECT false, 'US'::text, 'unverified'::text;
        RETURN;
    END IF;
    IF v_origin = 'US' THEN
        IF v_published THEN
            v_allowed := true;
            v_basis := 'publication';
        ELSIF v_ffl THEN
            v_allowed := true;
            v_basis := 'ffl_clearance';
        ELSE
            v_allowed := false;
            v_basis := 'us_origin_uncleared';
        END IF;
    ELSE
        v_allowed := true;
        v_basis := 'non_us_origin';
    END IF;
    RETURN QUERY SELECT v_allowed, v_origin, v_basis;
END;
$$;

CREATE FUNCTION search.purge_expired_hits(p_now timestamptz)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_deleted integer := 0;
BEGIN
    IF p_now IS NULL THEN
        RAISE EXCEPTION 'now_required' USING ERRCODE = '22023';
    END IF;
    DELETE FROM search.search_hits h
     WHERE h.expires_at <= p_now
       AND NOT EXISTS (
           SELECT 1 FROM patent.search_litigation_holds lh
            WHERE lh.tenant_id = h.tenant_id AND lh.released_at IS NULL
              AND (lh.matter_id IS NULL OR lh.matter_id = h.matter_id)
       );
    GET DIAGNOSTICS v_deleted = ROW_COUNT;
    RETURN v_deleted;
END;
$$;

-- Function execution privileges (explicit, no PUBLIC execute).
REVOKE ALL ON FUNCTION patent.set_litigation_hold(uuid, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.release_litigation_hold(uuid, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.promote_curated_reference(uuid, text, text, uuid, jsonb, boolean, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.ids_parent_reference_keys(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.complete_ephemeral_purge(uuid, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION search.export_clearance(uuid, uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION search.purge_expired_hits(timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION patent.set_litigation_hold(uuid, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.release_litigation_hold(uuid, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.promote_curated_reference(uuid, text, text, uuid, jsonb, boolean, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.ids_parent_reference_keys(uuid) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.complete_ephemeral_purge(uuid, jsonb, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION search.export_clearance(uuid, uuid, timestamptz) TO search_worker;
GRANT EXECUTE ON FUNCTION search.purge_expired_hits(timestamptz) TO search_worker;

-- Runtime table privileges on the patent side (no DELETE/TRUNCATE/TRIGGER grants).
GRANT SELECT ON patent.search_litigation_holds TO patent_web;
GRANT SELECT, INSERT, UPDATE ON
    patent.matter_export_posture,
    patent.ids_submissions,
    patent.ids_submission_items,
    patent.filing_package_artifacts,
    patent.ids_foreign_counterparts,
    patent.ids_prior_art_review_queue
TO patent_web;
GRANT SELECT, INSERT ON patent.ephemeral_review_outputs TO patent_web;
GRANT SELECT ON patent.ids_references, patent.ids_promotion_events TO patent_web;

COMMIT;
