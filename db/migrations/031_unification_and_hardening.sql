-- 031: Unification, privilege hardening, RLS unification, subsystem sync, and catalog refresh.
-- Idempotent migration for PostgreSQL 17.12+. Apply as patent_schema after 030_docket_enterprise.sql.
BEGIN;

-- ---------------------------------------------------------------------------
-- (a) Migration tracking table (patent_schema owner only)
-- ---------------------------------------------------------------------------

CREATE TABLE IF NOT EXISTS patent.schema_migrations (
    version text PRIMARY KEY,
    checksum text NOT NULL,
    applied_at timestamptz NOT NULL DEFAULT now()
);

ALTER TABLE patent.schema_migrations ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.schema_migrations FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS schema_migrations_owner ON patent.schema_migrations;
CREATE POLICY schema_migrations_owner ON patent.schema_migrations
    FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');

REVOKE ALL ON TABLE patent.schema_migrations FROM PUBLIC;
REVOKE ALL ON TABLE patent.schema_migrations
    FROM patent_web, patent_worker, dbos_worker, search_worker, drafting_worker;

-- ---------------------------------------------------------------------------
-- (b) Platform operator privilege gate & global-control RPC hardening
--     NOTE: Inside SECURITY DEFINER functions owned by patent_schema,
--     current_user is always 'patent_schema'; use session_user to distinguish
--     the real calling login role.
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION patent.is_platform_operator()
RETURNS boolean
LANGUAGE sql STABLE
AS $$
    SELECT (
        current_user = 'patent_schema'
        AND session_user NOT IN ('patent_web', 'patent_worker', 'dbos_worker', 'search_worker', 'drafting_worker')
    );
$$;
REVOKE ALL ON FUNCTION patent.is_platform_operator() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.is_platform_operator()
    TO patent_web, patent_worker, dbos_worker, search_worker, drafting_worker;

-- Strictly platform-operator global controls (solo Mode A tenant_owner denied).

CREATE OR REPLACE FUNCTION patent.set_real_data_unlock(
    p_enabled boolean,
    p_reason text,
    p_now timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_user text := COALESCE(NULLIF(btrim(COALESCE(patent.app_user_id(), '')), ''), session_user);
BEGIN
    IF NOT patent.is_platform_operator() THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    IF p_reason IS NULL OR char_length(btrim(p_reason)) < 1 OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    UPDATE patent.release_gate_controls
       SET real_data_unlock_enabled = p_enabled,
           reason = btrim(p_reason),
           updated_by_user_id = v_user,
           updated_at = p_now
     WHERE control_id = 1;
    INSERT INTO patent.real_data_unlock_events (event_id, enabled, actor_user_id, reason, created_at)
    VALUES (gen_random_uuid(), p_enabled, v_user, btrim(p_reason), p_now);
    RETURN p_enabled;
END;
$$;

CREATE OR REPLACE FUNCTION patent.record_zdr_catalog_verification(
    p_catalog_version text,
    p_endpoint text,
    p_status text,
    p_checked_at timestamptz,
    p_expires_at timestamptz,
    p_evidence jsonb
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_id uuid := gen_random_uuid();
BEGIN
    IF NOT patent.is_platform_operator() THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    IF p_status NOT IN ('passed', 'failed') THEN
        RAISE EXCEPTION 'invalid_verification_status' USING ERRCODE = '22023';
    END IF;
    IF p_expires_at <= p_checked_at OR p_expires_at > p_checked_at + interval '30 days' THEN
        RAISE EXCEPTION 'verification_expiry_invalid' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.zdr_catalog_verifications
        (verification_id, catalog_version, endpoint, status, checked_at, expires_at, evidence, created_at)
    VALUES (v_id, btrim(p_catalog_version), btrim(p_endpoint), p_status, p_checked_at, p_expires_at,
            COALESCE(p_evidence, '{}'::jsonb), p_checked_at);
    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION patent.register_profile_verification(p_payload jsonb, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := COALESCE(NULLIF(btrim(COALESCE(patent.app_user_id(), '')), ''), session_user);
    v_profile_key text := btrim(COALESCE(p_payload->>'profileKey', ''));
    v_profile_version text := btrim(COALESCE(p_payload->>'profileVersion', ''));
    v_profile_kind text;
    v_default_schedule text;
    v_fee_schedule_id text;
    v_primary_sources jsonb := p_payload->'primarySources';
    v_research_notes text := btrim(COALESCE(p_payload->>'researchNotes', ''));
    v_ci jsonb := p_payload->'ciGolden';
    v_rules jsonb := p_payload->'rules';
    v_fees jsonb := p_payload->'fees';
    v_creds jsonb := p_payload->'credentials';
    v_audit jsonb := p_payload->'auditedEnablement';
    v_rows jsonb := p_payload->'fflLocusRows';
    v_ci_suite text;
    v_ci_hash text;
    v_ci_passed timestamptz;
    v_rules_verified timestamptz;
    v_rules_expires timestamptz;
    v_fee_verified timestamptz;
    v_fee_expires timestamptz;
    v_cred_verified timestamptz;
    v_cred_expires timestamptz;
    v_audit_reason text;
    v_id uuid := gen_random_uuid();
    v_row jsonb;
    v_row_jur text;
    v_row_cat text;
    v_row_authority text;
    v_row_locator text;
BEGIN
    IF NOT patent.is_platform_operator() THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    SELECT profile_kind INTO v_profile_kind
      FROM patent.international_profiles
     WHERE profile_key = v_profile_key AND profile_version = v_profile_version;
    IF v_profile_kind IS NULL THEN
        RAISE EXCEPTION 'profile_not_allowlisted' USING ERRCODE = '22023';
    END IF;
    SELECT schedule_id INTO v_default_schedule
      FROM patent.profile_fee_schedules
     WHERE profile_key = v_profile_key AND profile_version = v_profile_version
     ORDER BY effective_from DESC, version DESC LIMIT 1;
    IF v_default_schedule IS NULL THEN
        RAISE EXCEPTION 'fee_schedule_missing' USING ERRCODE = '22023';
    END IF;
    v_fee_schedule_id := COALESCE(NULLIF(btrim(COALESCE(v_fees->>'scheduleId', '')), ''), v_default_schedule);
    IF NOT EXISTS (
        SELECT 1 FROM patent.profile_fee_schedules
         WHERE schedule_id = v_fee_schedule_id AND profile_key = v_profile_key AND profile_version = v_profile_version
    ) THEN
        RAISE EXCEPTION 'fee_schedule_missing' USING ERRCODE = '22023';
    END IF;
    IF v_primary_sources IS NULL OR jsonb_typeof(v_primary_sources) <> 'array'
       OR jsonb_array_length(v_primary_sources) = 0 THEN
        RAISE EXCEPTION 'primary_sources_required' USING ERRCODE = '22023';
    END IF;
    FOR v_row IN SELECT value FROM jsonb_array_elements(v_primary_sources) LOOP
        IF jsonb_typeof(v_row) <> 'object'
           OR NULLIF(btrim(COALESCE(v_row->>'sourceUrl', '')), '') IS NULL
           OR NULLIF(btrim(COALESCE(v_row->>'checkedAt', '')), '') IS NULL
           OR (v_row->>'snapshotSha256') !~ '^[0-9a-f]{64}$' THEN
            RAISE EXCEPTION 'primary_sources_invalid' USING ERRCODE = '22023';
        END IF;
    END LOOP;
    IF v_research_notes = '' OR char_length(v_research_notes) > 4000 THEN
        RAISE EXCEPTION 'research_notes_required' USING ERRCODE = '22023';
    END IF;
    IF v_ci IS NULL OR jsonb_typeof(v_ci) <> 'object'
       OR NULLIF(btrim(COALESCE(v_ci->>'suiteVersion', '')), '') IS NULL
       OR (v_ci->>'fixtureSha256') !~ '^[0-9a-f]{64}$'
       OR NULLIF(btrim(COALESCE(v_ci->>'passedAt', '')), '') IS NULL THEN
        RAISE EXCEPTION 'ci_golden_fixtures_required' USING ERRCODE = '22023';
    END IF;
    v_ci_suite := btrim(v_ci->>'suiteVersion');
    v_ci_hash := v_ci->>'fixtureSha256';
    v_ci_passed := (v_ci->>'passedAt')::timestamptz;
    IF v_ci_passed > p_now THEN
        RAISE EXCEPTION 'ci_golden_fixtures_required' USING ERRCODE = '22023';
    END IF;
    IF v_rules IS NULL OR jsonb_typeof(v_rules) <> 'object' THEN
        RAISE EXCEPTION 'rules_verification_required' USING ERRCODE = '22023';
    END IF;
    v_rules_verified := NULLIF(btrim(COALESCE(v_rules->>'verifiedAt', '')), '')::timestamptz;
    v_rules_expires := NULLIF(btrim(COALESCE(v_rules->>'expiresAt', '')), '')::timestamptz;
    IF v_rules_verified IS NULL OR v_rules_expires IS NULL
       OR v_rules_expires <= v_rules_verified
       OR v_rules_expires > v_rules_verified + interval '12 months'
       OR v_rules_expires <= p_now THEN
        RAISE EXCEPTION 'rules_verification_expired' USING ERRCODE = '22023';
    END IF;
    IF v_fees IS NULL OR jsonb_typeof(v_fees) <> 'object' THEN
        RAISE EXCEPTION 'fee_schedule_verification_required' USING ERRCODE = '22023';
    END IF;
    v_fee_verified := NULLIF(btrim(COALESCE(v_fees->>'verifiedAt', '')), '')::timestamptz;
    v_fee_expires := NULLIF(btrim(COALESCE(v_fees->>'expiresAt', '')), '')::timestamptz;
    IF v_fee_verified IS NULL OR v_fee_expires IS NULL
       OR v_fee_expires <= v_fee_verified
       OR v_fee_expires > v_fee_verified + interval '90 days'
       OR v_fee_expires <= p_now THEN
        RAISE EXCEPTION 'fee_schedule_verification_expired' USING ERRCODE = '22023';
    END IF;
    IF v_creds IS NULL OR jsonb_typeof(v_creds) <> 'object' THEN
        RAISE EXCEPTION 'credentials_verification_required' USING ERRCODE = '22023';
    END IF;
    v_cred_verified := NULLIF(btrim(COALESCE(v_creds->>'verifiedAt', '')), '')::timestamptz;
    v_cred_expires := NULLIF(btrim(COALESCE(v_creds->>'expiresAt', '')), '')::timestamptz;
    IF v_cred_verified IS NULL OR v_cred_expires IS NULL
       OR v_cred_expires <= v_cred_verified
       OR v_cred_expires > v_cred_verified + interval '12 months'
       OR v_cred_expires <= p_now THEN
        RAISE EXCEPTION 'credentials_verification_expired' USING ERRCODE = '22023';
    END IF;
    IF v_audit IS NULL OR jsonb_typeof(v_audit) <> 'object'
       OR NULLIF(btrim(COALESCE(v_audit->>'reason', '')), '') IS NULL
       OR char_length(btrim(v_audit->>'reason')) > 1000 THEN
        RAISE EXCEPTION 'audited_enablement_required' USING ERRCODE = '22023';
    END IF;
    v_audit_reason := btrim(v_audit->>'reason');
    IF v_rows IS NULL OR jsonb_typeof(v_rows) <> 'array' OR jsonb_array_length(v_rows) = 0 THEN
        RAISE EXCEPTION 'required_ffl_locus_rows_missing' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.profile_verification_records
        (verification_id, profile_key, profile_version, status, primary_sources, research_notes,
         ci_golden_suite_version, ci_golden_fixture_sha256, ci_golden_passed_at,
         rules_verified_at, rules_expires_at, fee_schedule_id, fee_verified_at, fee_expires_at,
         credentials_verified_at, credentials_expires_at, audited_enablement_by,
         audited_enablement_at, audited_enablement_reason, created_at)
    VALUES
        (v_id, v_profile_key, v_profile_version, 'active', v_primary_sources, v_research_notes,
         v_ci_suite, v_ci_hash, v_ci_passed, v_rules_verified, v_rules_expires,
         v_fee_schedule_id, v_fee_verified, v_fee_expires, v_cred_verified, v_cred_expires,
         v_user, p_now, v_audit_reason, p_now);
    FOR v_row IN SELECT value FROM jsonb_array_elements(v_rows) LOOP
        IF jsonb_typeof(v_row) <> 'object' THEN
            RAISE EXCEPTION 'required_ffl_locus_rows_missing' USING ERRCODE = '22023';
        END IF;
        v_row_jur := btrim(COALESCE(v_row->>'jurisdiction', ''));
        v_row_cat := btrim(COALESCE(v_row->>'category', ''));
        v_row_authority := btrim(COALESCE(v_row->>'authority', ''));
        v_row_locator := btrim(COALESCE(v_row->>'locus', ''));
        IF v_row_jur NOT IN ('PCT', 'EP', 'CN', 'JP', 'KR')
           OR v_row_cat NOT IN ('ffl', 'locus', 'secrecy', 'member_state', 'local_agent', 'residency')
           OR v_row_locator = '' OR v_row_authority = ''
           OR NULLIF(btrim(COALESCE(v_row->>'finding', '')), '') IS NULL
           OR NULLIF(btrim(COALESCE(v_row->>'requirement', '')), '') IS NULL
           OR NULLIF(btrim(COALESCE(v_row->>'sourceUrl', '')), '') IS NULL
           OR (v_row->>'sourceUrl') !~ '^https?://'
           OR (v_row->>'sourceSha256') !~ '^[0-9a-f]{64}$'
           OR NULLIF(btrim(COALESCE(v_row->>'independentReviewer', '')), '') IS NULL
           OR COALESCE((v_row->>'verified')::boolean, true) IS NOT TRUE THEN
            RAISE EXCEPTION 'required_ffl_locus_rows_missing' USING ERRCODE = '22023';
        END IF;
        IF (v_row->>'verifiedAt')::timestamptz IS NULL
           OR (v_row->>'expiresAt')::timestamptz IS NULL
           OR (v_row->>'expiresAt')::timestamptz <= (v_row->>'verifiedAt')::timestamptz
           OR (v_row->>'expiresAt')::timestamptz > (v_row->>'verifiedAt')::timestamptz + interval '12 months'
           OR (v_row->>'expiresAt')::timestamptz <= p_now THEN
            RAISE EXCEPTION 'ffl_locus_expired' USING ERRCODE = '22023';
        END IF;
        INSERT INTO patent.profile_ffl_locus_rows
            (row_id, verification_id, profile_key, profile_version, jurisdiction, locus, category,
             authority, finding, requirement, verified, verified_at, expires_at, source_url,
             source_sha256, independent_reviewer, created_at)
        VALUES
            (gen_random_uuid(), v_id, v_profile_key, v_profile_version, v_row_jur,
             v_row_locator, v_row_cat, v_row_authority, btrim(v_row->>'finding'),
             btrim(v_row->>'requirement'), true, (v_row->>'verifiedAt')::timestamptz,
             (v_row->>'expiresAt')::timestamptz, btrim(v_row->>'sourceUrl'),
             v_row->>'sourceSha256', btrim(v_row->>'independentReviewer'), p_now);
    END LOOP;
    IF v_profile_key = 'pct-chapter-i-en' THEN
        IF NOT EXISTS (SELECT 1 FROM patent.profile_ffl_locus_rows
                        WHERE verification_id = v_id AND jurisdiction = 'PCT') THEN
            RAISE EXCEPTION 'required_ffl_locus_rows_missing' USING ERRCODE = '22023';
        END IF;
    ELSIF v_profile_key = 'epo' THEN
        IF NOT EXISTS (SELECT 1 FROM patent.profile_ffl_locus_rows
                        WHERE verification_id = v_id AND jurisdiction = 'EP'
                          AND category = 'member_state')
           OR NOT EXISTS (SELECT 1 FROM patent.profile_ffl_locus_rows
                           WHERE verification_id = v_id AND jurisdiction = 'EP'
                             AND (authority ILIKE '%133(2)%' OR finding ILIKE '%133(2)%' OR requirement ILIKE '%133(2)%'))
           OR NOT EXISTS (SELECT 1 FROM patent.profile_ffl_locus_rows
                           WHERE verification_id = v_id AND jurisdiction = 'EP'
                             AND (authority ILIKE '%134%' OR finding ILIKE '%134%' OR requirement ILIKE '%134%')) THEN
            RAISE EXCEPTION 'required_ffl_locus_rows_missing' USING ERRCODE = '22023';
        END IF;
    ELSIF v_profile_key = 'cn-national-phase' THEN
        IF NOT EXISTS (SELECT 1 FROM patent.profile_ffl_locus_rows
                        WHERE verification_id = v_id AND jurisdiction = 'CN'
                          AND (authority ILIKE '%Art. 19%' OR finding ILIKE '%Art. 19%' OR requirement ILIKE '%Art. 19%')) THEN
            RAISE EXCEPTION 'required_ffl_locus_rows_missing' USING ERRCODE = '22023';
        END IF;
    ELSIF v_profile_key = 'jp-national-phase' THEN
        IF NOT EXISTS (SELECT 1 FROM patent.profile_ffl_locus_rows
                        WHERE verification_id = v_id AND jurisdiction = 'JP') THEN
            RAISE EXCEPTION 'required_ffl_locus_rows_missing' USING ERRCODE = '22023';
        END IF;
    ELSIF v_profile_key = 'kr-national-phase' THEN
        IF NOT EXISTS (SELECT 1 FROM patent.profile_ffl_locus_rows
                        WHERE verification_id = v_id AND jurisdiction = 'KR') THEN
            RAISE EXCEPTION 'required_ffl_locus_rows_missing' USING ERRCODE = '22023';
        END IF;
    END IF;
    IF v_tenant IS NOT NULL THEN
        INSERT INTO patent.audit_events
            (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
        VALUES (gen_random_uuid(), v_tenant, NULL, v_user, 'profile_verification_registered',
                v_id::text, v_audit_reason,
                jsonb_build_object('profileKey', v_profile_key, 'profileVersion', v_profile_version,
                                   'ciGoldenSuiteVersion', v_ci_suite, 'feeScheduleId', v_fee_schedule_id),
                p_now);
    END IF;
    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION patent.enable_profile_route(
    p_profile_key text,
    p_profile_version text,
    p_verification_id uuid,
    p_reason text,
    p_now timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := COALESCE(NULLIF(btrim(COALESCE(patent.app_user_id(), '')), ''), session_user);
    v_record patent.profile_verification_records%ROWTYPE;
BEGIN
    IF NOT patent.is_platform_operator() THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM patent.international_profiles
         WHERE profile_key = p_profile_key AND profile_version = p_profile_version
    ) THEN
        RAISE EXCEPTION 'profile_not_allowlisted' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_record FROM patent.profile_verification_records r
     WHERE r.verification_id = p_verification_id
       AND r.profile_key = p_profile_key AND r.profile_version = p_profile_version;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'verification_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_record.status <> 'active'
       OR v_record.rules_expires_at <= p_now
       OR v_record.fee_expires_at <= p_now
       OR v_record.credentials_expires_at <= p_now
       OR NOT EXISTS (
           SELECT 1 FROM patent.profile_ffl_locus_rows r
            WHERE r.verification_id = v_record.verification_id
       )
       OR EXISTS (
           SELECT 1 FROM patent.profile_ffl_locus_rows r
            WHERE r.verification_id = v_record.verification_id
              AND (NOT r.verified OR r.expires_at <= p_now)
       ) THEN
        RAISE EXCEPTION 'profile_verification_expired' USING ERRCODE = '22023';
    END IF;
    UPDATE patent.international_profiles
       SET enabled = true
     WHERE profile_key = p_profile_key AND profile_version = p_profile_version;
    IF v_tenant IS NOT NULL THEN
        INSERT INTO patent.audit_events
            (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
        VALUES (gen_random_uuid(), v_tenant, NULL, v_user, 'profile_enabled',
                p_profile_key || '@' || p_profile_version, btrim(p_reason),
                jsonb_build_object('profileKey', p_profile_key, 'profileVersion', p_profile_version,
                                   'verificationId', p_verification_id), p_now);
    END IF;
    RETURN true;
END;
$$;

-- Eval & hosted-release RPCs: allow platform operator or drafting/patent workers.

CREATE OR REPLACE FUNCTION patent.register_eval_fixture(
    p_fixture_id text,
    p_suite_version text,
    p_fixture_type text,
    p_tier text,
    p_metadata jsonb,
    p_now timestamptz
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT (session_user IN ('patent_schema', 'patent_worker', 'drafting_worker') OR patent.is_platform_operator()) THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    IF p_metadata IS NULL OR (p_metadata->>'synthetic')::boolean IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'synthetic_metadata_required' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (SELECT 1 FROM patent.eval_fixture_registry WHERE fixture_id = p_fixture_id) THEN
        RAISE EXCEPTION 'fixture_id_reused' USING ERRCODE = '23505';
    END IF;
    IF p_tier NOT IN ('T0', 'T1', 'T2') THEN
        RAISE EXCEPTION 'invalid_eval_tier' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.eval_fixture_registry
        (fixture_id, suite_version, fixture_type, tier, lifecycle, synthetic, version, metadata, created_at, updated_at)
    VALUES (p_fixture_id, p_suite_version, p_fixture_type, p_tier, 'draft', true, 1, p_metadata, p_now, p_now);
    RETURN p_fixture_id;
END;
$$;

CREATE OR REPLACE FUNCTION patent.transition_eval_fixture(
    p_fixture_id text,
    p_to_lifecycle text,
    p_metadata jsonb,
    p_now timestamptz
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_current text;
    v_version integer;
BEGIN
    IF NOT (session_user IN ('patent_schema', 'patent_worker', 'drafting_worker') OR patent.is_platform_operator()) THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    SELECT lifecycle, version INTO v_current, v_version
      FROM patent.eval_fixture_registry WHERE fixture_id = p_fixture_id FOR UPDATE;
    IF v_current IS NULL THEN
        RAISE EXCEPTION 'fixture_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_current = 'retired' THEN
        RAISE EXCEPTION 'fixture_retired_terminal' USING ERRCODE = '55000';
    END IF;
    IF NOT (
        (v_current = 'draft' AND p_to_lifecycle = 'calibrated')
        OR (v_current = 'calibrated' AND p_to_lifecycle = 'active')
        OR (v_current IN ('draft', 'calibrated', 'active') AND p_to_lifecycle = 'retired')
    ) THEN
        RAISE EXCEPTION 'invalid_fixture_lifecycle' USING ERRCODE = '55000';
    END IF;
    UPDATE patent.eval_fixture_registry
       SET lifecycle = p_to_lifecycle,
           metadata = COALESCE(p_metadata, metadata),
           updated_at = p_now,
           retired_at = CASE WHEN p_to_lifecycle = 'retired' THEN p_now ELSE NULL END,
           version = CASE WHEN p_to_lifecycle = 'calibrated' THEN version + 1 ELSE version END
     WHERE fixture_id = p_fixture_id;
    RETURN p_fixture_id;
END;
$$;

CREATE OR REPLACE FUNCTION patent.record_escaped_defect(
    p_escaped_from_version text,
    p_description_code text,
    p_regression_fixture_id text,
    p_now timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_id uuid := gen_random_uuid();
BEGIN
    IF NOT (session_user IN ('patent_schema', 'patent_worker', 'drafting_worker') OR patent.is_platform_operator()) THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    IF p_regression_fixture_id IS NOT NULL
       AND NOT EXISTS (SELECT 1 FROM patent.eval_fixture_registry WHERE fixture_id = p_regression_fixture_id) THEN
        RAISE EXCEPTION 'regression_fixture_missing' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO patent.eval_escaped_defects
        (defect_id, escaped_from_version, description_code, regression_fixture_id, recorded_at, created_at)
    VALUES (v_id, p_escaped_from_version, p_description_code, p_regression_fixture_id, p_now, p_now);
    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION patent.record_eval_tier_result(
    p_suite_version text,
    p_tier text,
    p_runner_version text,
    p_status text,
    p_repeats integer,
    p_summary jsonb,
    p_spend_cents integer,
    p_started_at timestamptz,
    p_finished_at timestamptz,
    p_expires_at timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_id uuid := gen_random_uuid();
BEGIN
    IF NOT (session_user IN ('patent_schema', 'patent_worker', 'drafting_worker') OR patent.is_platform_operator()) THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    IF p_summary IS NULL OR jsonb_typeof(p_summary) <> 'object' THEN
        RAISE EXCEPTION 'structured_summary_required' USING ERRCODE = '22023';
    END IF;
    IF p_tier NOT IN ('T0', 'T1', 'T2') THEN
        RAISE EXCEPTION 'invalid_tier' USING ERRCODE = '22023';
    END IF;
    IF p_tier = 'T0' AND (p_spend_cents <> 0 OR p_repeats < 1) THEN
        RAISE EXCEPTION 't0_spend_must_be_zero' USING ERRCODE = '22023';
    END IF;
    IF p_tier = 'T1' AND p_spend_cents > 2500 THEN
        RAISE EXCEPTION 't1_spend_cap_exceeded' USING ERRCODE = '22023';
    END IF;
    IF p_tier = 'T2' AND p_spend_cents > 7500 THEN
        RAISE EXCEPTION 't2_spend_cap_exceeded' USING ERRCODE = '22023';
    END IF;
    IF p_status = 'passed' AND p_tier IN ('T1', 'T2') THEN
        IF p_repeats < 3
           OR COALESCE((p_summary->>'bandAgreement')::numeric, 0) <> 100
           OR COALESCE((p_summary->>'falsePasses')::integer, -1) <> 0
           OR COALESCE((p_summary->>'falseBlocks')::integer, -1) <> 0 THEN
            RAISE EXCEPTION 'stability_gate_not_met' USING ERRCODE = '22023';
        END IF;
    END IF;
    INSERT INTO patent.eval_tier_results
        (result_id, suite_version, tier, runner_version, status, repeats, summary, spend_cents,
         started_at, finished_at, expires_at, created_at)
    VALUES (v_id, p_suite_version, p_tier, p_runner_version, p_status, p_repeats, p_summary,
            p_spend_cents, p_started_at, p_finished_at, p_expires_at, p_finished_at);
    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION patent.record_eval_signoff(
    p_fixture_id text,
    p_suite_version text,
    p_benchmark_owner text,
    p_reviewer_one text,
    p_reviewer_two text,
    p_practitioner_name text,
    p_practitioner_registration text,
    p_jurisdiction text,
    p_rule_version text,
    p_signed_at timestamptz,
    p_expires_at timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_id uuid := gen_random_uuid();
BEGIN
    IF NOT (session_user IN ('patent_schema', 'patent_worker', 'drafting_worker') OR patent.is_platform_operator()) THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    IF p_reviewer_one = p_reviewer_two OR p_benchmark_owner IN (p_reviewer_one, p_reviewer_two) THEN
        RAISE EXCEPTION 'dual_review_required' USING ERRCODE = '22023';
    END IF;
    IF p_expires_at <= p_signed_at OR p_expires_at > p_signed_at + interval '12 months' THEN
        RAISE EXCEPTION 'signoff_expiry_invalid' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM patent.eval_fixture_registry WHERE fixture_id = p_fixture_id) THEN
        RAISE EXCEPTION 'fixture_not_found' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO patent.eval_calibration_signoffs
        (signoff_id, fixture_id, suite_version, benchmark_owner, reviewer_one, reviewer_two,
         practitioner_name, practitioner_registration, jurisdiction, rule_version, signed_at,
         expires_at, status, created_at)
    VALUES (v_id, p_fixture_id, p_suite_version, btrim(p_benchmark_owner), btrim(p_reviewer_one),
            btrim(p_reviewer_two), btrim(p_practitioner_name), btrim(p_practitioner_registration),
            p_jurisdiction, p_rule_version, p_signed_at, p_expires_at, 'active', p_signed_at);
    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION patent.reserve_eval_spend(
    p_suite_version text,
    p_tier text,
    p_window_key text,
    p_run_id uuid,
    p_amount_cents integer,
    p_operator_rerun boolean,
    p_now timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_used integer;
    v_reruns integer;
    v_id uuid := gen_random_uuid();
BEGIN
    IF NOT (session_user IN ('patent_schema', 'patent_worker', 'drafting_worker') OR patent.is_platform_operator()) THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    IF p_amount_cents < 0 THEN
        RAISE EXCEPTION 'invalid_spend_amount' USING ERRCODE = '22023';
    END IF;
    SELECT COALESCE(SUM(amount_cents), 0), COUNT(*) FILTER (WHERE operator_rerun)
      INTO v_used, v_reruns
      FROM patent.eval_spend_ledger l
     WHERE l.suite_version = p_suite_version AND l.tier = p_tier
       AND l.window_key = p_window_key;
    IF p_tier = 'T0' AND p_amount_cents <> 0 THEN
        RAISE EXCEPTION 't0_must_cost_zero' USING ERRCODE = '22023';
    ELSIF p_tier = 'T1' AND v_used + p_amount_cents > 2500 THEN
        RAISE EXCEPTION 't1_nightly_cap_exceeded' USING ERRCODE = '22023';
    ELSIF p_tier = 'T2' THEN
        IF p_operator_rerun AND v_reruns >= 1 THEN
            RAISE EXCEPTION 't2_rerun_cap_exceeded' USING ERRCODE = '22023';
        END IF;
        IF p_operator_rerun AND v_used = 0 THEN
            RAISE EXCEPTION 't2_rerun_requires_prior_run' USING ERRCODE = '22023';
        END IF;
        IF v_used + p_amount_cents > 7500 THEN
            RAISE EXCEPTION 't2_rc_cap_exceeded' USING ERRCODE = '22023';
        END IF;
    END IF;
    INSERT INTO patent.eval_spend_ledger
        (entry_id, suite_version, tier, window_key, run_id, amount_cents, operator_rerun, created_at)
    VALUES (v_id, p_suite_version, p_tier, p_window_key, p_run_id, p_amount_cents, p_operator_rerun, p_now);
    RETURN v_id;
END;
$$;

CREATE OR REPLACE FUNCTION patent.record_hosted_release_run(
    p_target text,
    p_suite_version text,
    p_status text,
    p_started_at timestamptz,
    p_finished_at timestamptz,
    p_expires_at timestamptz,
    p_checks jsonb,
    p_report_sha256 text
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_id uuid := gen_random_uuid();
BEGIN
    IF NOT (session_user IN ('patent_schema', 'patent_worker', 'drafting_worker') OR patent.is_platform_operator()) THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    IF p_checks IS NULL OR jsonb_typeof(p_checks) <> 'object' THEN
        RAISE EXCEPTION 'structured_checks_required' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.hosted_release_runs
        (run_id, target, suite_version, status, started_at, finished_at, expires_at, checks, report_sha256, created_at)
    VALUES (v_id, p_target, p_suite_version, p_status, p_started_at, p_finished_at, p_expires_at,
            p_checks, p_report_sha256, p_finished_at);
    RETURN v_id;
END;
$$;

-- Restrict global-control RPCs strictly to patent_schema (platform operator)
-- and eval/hosted-release RPCs to patent_schema / patent_worker / drafting_worker.
REVOKE ALL ON FUNCTION patent.set_real_data_unlock(boolean, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_zdr_catalog_verification(text, text, text, timestamptz, timestamptz, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.register_profile_verification(jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.enable_profile_route(text, text, uuid, text, timestamptz) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION patent.set_real_data_unlock(boolean, text, timestamptz)
    FROM patent_web, patent_worker, dbos_worker, search_worker, drafting_worker;
REVOKE EXECUTE ON FUNCTION patent.record_zdr_catalog_verification(text, text, text, timestamptz, timestamptz, jsonb)
    FROM patent_web, patent_worker, dbos_worker, search_worker, drafting_worker;
REVOKE EXECUTE ON FUNCTION patent.register_profile_verification(jsonb, timestamptz)
    FROM patent_web, patent_worker, dbos_worker, search_worker, drafting_worker;
REVOKE EXECUTE ON FUNCTION patent.enable_profile_route(text, text, uuid, text, timestamptz)
    FROM patent_web, patent_worker, dbos_worker, search_worker, drafting_worker;

REVOKE ALL ON FUNCTION patent.register_eval_fixture(text, text, text, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.transition_eval_fixture(text, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_escaped_defect(text, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_eval_tier_result(text, text, text, text, integer, jsonb, integer, timestamptz, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_eval_signoff(text, text, text, text, text, text, text, text, text, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.reserve_eval_spend(text, text, text, uuid, integer, boolean, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_hosted_release_run(text, text, text, timestamptz, timestamptz, timestamptz, jsonb, text) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION patent.register_eval_fixture(text, text, text, text, jsonb, timestamptz)
    FROM patent_web, dbos_worker, search_worker;
REVOKE EXECUTE ON FUNCTION patent.transition_eval_fixture(text, text, jsonb, timestamptz)
    FROM patent_web, dbos_worker, search_worker;
REVOKE EXECUTE ON FUNCTION patent.record_escaped_defect(text, text, text, timestamptz)
    FROM patent_web, dbos_worker, search_worker;
REVOKE EXECUTE ON FUNCTION patent.record_eval_tier_result(text, text, text, text, integer, jsonb, integer, timestamptz, timestamptz, timestamptz)
    FROM patent_web, dbos_worker, search_worker;
REVOKE EXECUTE ON FUNCTION patent.record_eval_signoff(text, text, text, text, text, text, text, text, text, timestamptz, timestamptz)
    FROM patent_web, dbos_worker, search_worker;
REVOKE EXECUTE ON FUNCTION patent.reserve_eval_spend(text, text, text, uuid, integer, boolean, timestamptz)
    FROM patent_web, dbos_worker, search_worker;
REVOKE EXECUTE ON FUNCTION patent.record_hosted_release_run(text, text, text, timestamptz, timestamptz, timestamptz, jsonb, text)
    FROM patent_web, dbos_worker, search_worker;
GRANT EXECUTE ON FUNCTION patent.register_eval_fixture(text, text, text, text, jsonb, timestamptz)
    TO patent_worker, drafting_worker;
GRANT EXECUTE ON FUNCTION patent.transition_eval_fixture(text, text, jsonb, timestamptz)
    TO patent_worker, drafting_worker;
GRANT EXECUTE ON FUNCTION patent.record_escaped_defect(text, text, text, timestamptz)
    TO patent_worker, drafting_worker;
GRANT EXECUTE ON FUNCTION patent.record_eval_tier_result(text, text, text, text, integer, jsonb, integer, timestamptz, timestamptz, timestamptz)
    TO patent_worker, drafting_worker;
GRANT EXECUTE ON FUNCTION patent.record_eval_signoff(text, text, text, text, text, text, text, text, text, timestamptz, timestamptz)
    TO patent_worker, drafting_worker;
GRANT EXECUTE ON FUNCTION patent.reserve_eval_spend(text, text, text, uuid, integer, boolean, timestamptz)
    TO patent_worker, drafting_worker;
GRANT EXECUTE ON FUNCTION patent.record_hosted_release_run(text, text, text, timestamptz, timestamptz, timestamptz, jsonb, text)
    TO patent_worker, drafting_worker;

-- ---------------------------------------------------------------------------
-- (c) Close USING (true) cross-tenant bypass on compliance_evidence_*
-- ---------------------------------------------------------------------------

DROP POLICY IF EXISTS compliance_evidence_records_read ON patent.compliance_evidence_records;
DROP POLICY IF EXISTS compliance_evidence_records_insert ON patent.compliance_evidence_records;
DROP POLICY IF EXISTS compliance_evidence_records_operator_insert ON patent.compliance_evidence_records;
DROP POLICY IF EXISTS compliance_evidence_drafts_rw ON patent.compliance_evidence_drafts;
DROP POLICY IF EXISTS compliance_evidence_drafts_read ON patent.compliance_evidence_drafts;
DROP POLICY IF EXISTS compliance_evidence_drafts_operator_insert ON patent.compliance_evidence_drafts;
DROP POLICY IF EXISTS compliance_evidence_drafts_operator_update ON patent.compliance_evidence_drafts;
DROP POLICY IF EXISTS compliance_evidence_drafts_operator_delete ON patent.compliance_evidence_drafts;

CREATE POLICY compliance_evidence_records_read ON patent.compliance_evidence_records
    FOR SELECT TO patent_schema, patent_web, patent_worker, drafting_worker
    USING (
        scope_tenant_id IS NULL
        OR scope_tenant_id = patent.app_tenant_id()
        OR patent.is_platform_operator()
    );
CREATE POLICY compliance_evidence_records_operator_insert ON patent.compliance_evidence_records
    FOR INSERT TO patent_schema
    WITH CHECK (patent.is_platform_operator());

CREATE POLICY compliance_evidence_drafts_read ON patent.compliance_evidence_drafts
    FOR SELECT TO patent_schema, patent_web, patent_worker, drafting_worker
    USING (
        scope_tenant_id IS NULL
        OR scope_tenant_id = patent.app_tenant_id()
        OR patent.is_platform_operator()
    );
CREATE POLICY compliance_evidence_drafts_operator_insert ON patent.compliance_evidence_drafts
    FOR INSERT TO patent_schema
    WITH CHECK (patent.is_platform_operator());
CREATE POLICY compliance_evidence_drafts_operator_update ON patent.compliance_evidence_drafts
    FOR UPDATE TO patent_schema
    USING (patent.is_platform_operator())
    WITH CHECK (patent.is_platform_operator());
CREATE POLICY compliance_evidence_drafts_operator_delete ON patent.compliance_evidence_drafts
    FOR DELETE TO patent_schema
    USING (patent.is_platform_operator());

REVOKE INSERT, UPDATE, DELETE ON TABLE patent.compliance_evidence_records FROM patent_web;
REVOKE INSERT, UPDATE, DELETE ON TABLE patent.compliance_evidence_drafts FROM patent_web;

DROP POLICY IF EXISTS enterprise_governance_audit_owner ON patent.enterprise_governance_audit;
CREATE POLICY enterprise_governance_audit_owner ON patent.enterprise_governance_audit
    FOR ALL TO patent_schema
    USING (true)
    WITH CHECK (true);

-- ---------------------------------------------------------------------------
-- (d) FORCE RLS on global reference tables & revoke unauthorized INSERTs
-- ---------------------------------------------------------------------------

ALTER TABLE patent.deadline_rule_packs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.deadline_rule_packs FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.office_holidays ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.office_holidays FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.legal_clause_matrices ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.legal_clause_matrices FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.subprocessor_reviews ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.subprocessor_reviews FORCE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS deadline_rule_packs_owner ON patent.deadline_rule_packs;
CREATE POLICY deadline_rule_packs_owner ON patent.deadline_rule_packs
    FOR ALL TO patent_schema USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS office_holidays_owner ON patent.office_holidays;
CREATE POLICY office_holidays_owner ON patent.office_holidays
    FOR ALL TO patent_schema USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS legal_clause_matrices_owner ON patent.legal_clause_matrices;
CREATE POLICY legal_clause_matrices_owner ON patent.legal_clause_matrices
    FOR ALL TO patent_schema USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS subprocessor_reviews_owner ON patent.subprocessor_reviews;
CREATE POLICY subprocessor_reviews_owner ON patent.subprocessor_reviews
    FOR ALL TO patent_schema USING (true) WITH CHECK (true);

DROP POLICY IF EXISTS subprocessor_reviews_operator_insert ON patent.subprocessor_reviews;
CREATE POLICY subprocessor_reviews_operator_insert ON patent.subprocessor_reviews
    FOR INSERT TO patent_schema WITH CHECK (patent.is_platform_operator());

REVOKE INSERT, UPDATE, DELETE ON TABLE patent.subprocessor_reviews FROM patent_web;
REVOKE INSERT ON TABLE patent.application_versions FROM patent_web;

-- ---------------------------------------------------------------------------
-- (e) Unified patent.has_matter_access(tenant_id, matter_id) & RLS migration
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION patent.has_matter_access(p_tenant uuid, p_matter uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = patent, pg_temp
AS $$
DECLARE
    v_app_tenant uuid := patent.app_tenant_id();
    v_user text := NULLIF(btrim(COALESCE(patent.app_user_id(), '')), '');
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
    v_exists boolean := false;
    v_member boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL THEN
        RETURN false;
    END IF;

    -- Trusted backend roles: allow scoped worker access (or cross-tenant sweeps when app.tenant_id is unset).
    IF session_user IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        IF session_user = 'patent_schema' THEN
            RETURN (v_app_tenant IS NULL OR p_tenant = v_app_tenant);
        END IF;
        RETURN (v_app_tenant IS NULL OR p_tenant = v_app_tenant);
    END IF;

    -- Interactive web callers (patent_web and fail-closed fallback): require tenant + user context.
    IF v_app_tenant IS NULL OR v_user IS NULL THEN
        RETURN false;
    END IF;

    -- Ethical wall (with valid dual-approved active break-glass handled by ethical_wall_denied).
    IF patent.ethical_wall_denied(p_tenant, p_matter, v_user) THEN
        RETURN false;
    END IF;

    -- Verify matter exists in patent.matters under p_tenant.
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.matters m
         WHERE m.matter_id = p_matter AND m.tenant_id = p_tenant
    ) INTO v_exists;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);

    IF NOT v_exists THEN
        RETURN false;
    END IF;

    -- Branch 1: active same-tenant matter member.
    IF p_tenant = v_app_tenant THEN
        SELECT EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = p_tenant
               AND mm.matter_id = p_matter
               AND mm.user_id = v_user
               AND mm.revoked_at IS NULL
        ) INTO v_member;
        IF v_member THEN
            RETURN true;
        END IF;
    END IF;

    -- Branch 2: active External Guest / Mode A Handoff grant (leave app.tenant_id = v_app_tenant).
    SELECT EXISTS (
        SELECT 1 FROM patent.matter_members gm
         WHERE gm.tenant_id = p_tenant
           AND gm.matter_id = p_matter
           AND gm.user_id = v_user
           AND gm.is_external_guest = true
           AND gm.external_tenant_id = v_app_tenant
           AND gm.revoked_at IS NULL
    ) INTO v_member;

    RETURN COALESCE(v_member, false);
END;
$$;
REVOKE ALL ON FUNCTION patent.has_matter_access(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.has_matter_access(uuid, uuid)
    TO patent_web, patent_worker, dbos_worker, drafting_worker;

-- Stricter write helper: excludes external guests and read-only guest_reader roles.
CREATE OR REPLACE FUNCTION patent.can_write_matter(p_tenant uuid, p_matter uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = patent, pg_temp
AS $$
DECLARE
    v_app_tenant uuid := patent.app_tenant_id();
    v_user text := NULLIF(btrim(COALESCE(patent.app_user_id(), '')), '');
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
    v_exists boolean := false;
    v_ok boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL THEN
        RETURN false;
    END IF;

    IF session_user IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        RETURN (v_app_tenant IS NULL OR p_tenant = v_app_tenant);
    END IF;

    IF v_app_tenant IS NULL OR v_user IS NULL OR p_tenant IS DISTINCT FROM v_app_tenant THEN
        RETURN false;
    END IF;

    IF patent.ethical_wall_denied(p_tenant, p_matter, v_user) THEN
        RETURN false;
    END IF;

    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.matters m
         WHERE m.matter_id = p_matter AND m.tenant_id = p_tenant
    ) INTO v_exists;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);

    IF NOT v_exists THEN
        RETURN false;
    END IF;

    SELECT EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.tenant_id = p_tenant
           AND mm.matter_id = p_matter
           AND mm.user_id = v_user
           AND mm.is_external_guest = false
           AND mm.role <> 'guest_reader'
           AND mm.revoked_at IS NULL
    ) INTO v_ok;

    RETURN COALESCE(v_ok, false);
END;
$$;
REVOKE ALL ON FUNCTION patent.can_write_matter(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.can_write_matter(uuid, uuid)
    TO patent_web, patent_worker, dbos_worker, drafting_worker;

-- Delegate g2_matter_access and docket_matter_access to unified helper.
CREATE OR REPLACE FUNCTION patent.g2_matter_access(p_tenant uuid, p_matter uuid)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = patent, pg_temp
AS $$
    SELECT patent.has_matter_access(p_tenant, p_matter);
$$;
REVOKE ALL ON FUNCTION patent.g2_matter_access(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.g2_matter_access(uuid, uuid)
    TO patent_web, patent_worker, drafting_worker;

CREATE OR REPLACE FUNCTION patent.docket_matter_access(p_tenant uuid, p_matter uuid)
RETURNS boolean
LANGUAGE sql SECURITY DEFINER SET search_path = patent, pg_temp
AS $$
    SELECT patent.has_matter_access(p_tenant, p_matter);
$$;
REVOKE ALL ON FUNCTION patent.docket_matter_access(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.docket_matter_access(uuid, uuid)
    TO patent_web, patent_worker;

CREATE OR REPLACE FUNCTION patent.docket_can_write_matter(p_tenant uuid, p_matter uuid)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = patent, pg_temp
AS $$
DECLARE
    v_user text := NULLIF(btrim(COALESCE(patent.app_user_id(), '')), '');
    v_old text := current_setting('app.tenant_id', true);
    v_ok boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL OR v_user IS NULL OR p_tenant IS DISTINCT FROM patent.app_tenant_id() THEN
        RETURN false;
    END IF;
    IF patent.ethical_wall_denied(p_tenant, p_matter, v_user) THEN
        RETURN false;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.tenant_id = p_tenant AND mm.matter_id = p_matter
           AND mm.user_id = v_user AND mm.is_external_guest = false
           AND mm.role <> 'guest_reader' AND mm.revoked_at IS NULL
    ) INTO v_ok;
    PERFORM set_config('app.tenant_id', COALESCE(v_old, ''), true);
    RETURN COALESCE(v_ok, false);
END;
$$;
REVOKE ALL ON FUNCTION patent.docket_can_write_matter(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.docket_can_write_matter(uuid, uuid)
    TO patent_web;

-- System policies for patent_schema during delete_matter() / decide_handoff('transfer').
DO $$
DECLARE
    v_table text;
    v_sys_tables text[] := ARRAY[
        'matters', 'matter_members', 'matter_uploads',
        'matter_dek_shares', 'matter_encrypted_records', 'matter_blobs', 'matter_lifecycle',
        'litigation_holds', 'litigation_hold_events', 'prior_art_review_queue',
        'workflow_commands', 'workflow_checkpoints', 'workflow_steps',
        'gateway_reservations', 'gateway_call_pauses',
        'compliance_gates', 'compliance_ffl_evidence', 'compliance_entity_proofs',
        'kg_revisions', 'kg_sources', 'kg_audit_events', 'kg_hypotheses',
        'kg_interview_sessions', 'kg_interview_turns', 'kg_coverage_gaps',
        'kg_spec_bindings', 'kg_export_state', 'claim_revisions', 'claim_elements',
        'claim_freeze_events', 'claim_revision_impacts', 'spec_slots',
        'as_filed_baselines', 'added_matter_resolutions', 'spec_revisions',
        'review_reports', 'review_finding_lifecycles', 'verification_runs',
        'verification_rounds', 'verification_waivers',
        'filing_packages', 'package_artifacts', 'package_lifecycle_events',
        'search_litigation_holds', 'matter_export_posture', 'ids_references',
        'ids_promotion_events', 'ids_submissions', 'ids_submission_items',
        'filing_package_artifacts', 'ids_foreign_counterparts', 'ephemeral_review_outputs',
        'ids_prior_art_review_queue',
        'word_addin_revisions', 'word_addin_revision_heads', 'word_addin_working_copies',
        'word_addin_sessions', 'word_addin_anchors', 'word_addin_snapshots',
        'word_addin_findings', 'word_addin_provenance', 'word_addin_comments',
        'word_addin_annotations', 'word_addin_verification_queue', 'word_addin_claim_revisions',
        'word_addin_revision_slots', 'word_addin_presence', 'word_addin_block_locks',
        'word_addin_rebase_events',
        'drawing_revisions', 'reference_numerals', 'drawing_handoffs',
        'drawing_illustrator_grants', 'illustrator_signoffs', 'drawing_approvals',
        'drawing_provenance_manifests', 'drawing_revision_seals',
        'profile_ir_snapshots', 'profile_route_selections', 'profile_claim_revisions',
        'profile_claim_variants', 'profile_claim_variant_approvals', 'profile_packages',
        'profile_package_events', 'profile_local_agent_grants', 'profile_translation_handoffs',
        'profile_handoff_events', 'profile_translation_uploads', 'profile_translation_attestations',
        'profile_ep_attestations', 'profile_handoff_only_attestations',
        'patent_families', 'applications', 'docket_events', 'deadline_instances',
        'deadline_actions', 'internal_reminders', 'docket_authority_actions',
        'missed_deadline_incidents', 'incident_remediation_items', 'incident_resolutions',
        'late_filing_evidence', 'docket_workflow_commands', 'deadline_notification'
    ];
BEGIN
    FOREACH v_table IN ARRAY v_sys_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_system_ops', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR ALL TO patent_schema
             USING (
                COALESCE(current_setting(''app.system_matter_purge'', true), '''') = ''on''
                OR COALESCE(current_setting(''app.system_matter_handoff'', true), '''') = ''on''
             )
             WITH CHECK (
                COALESCE(current_setting(''app.system_matter_purge'', true), '''') = ''on''
                OR COALESCE(current_setting(''app.system_matter_handoff'', true), '''') = ''on''
             )',
            v_table || '_system_ops', v_table
        );
    END LOOP;
END;
$$;

-- 022: matter_uploads policies -> has_matter_access (SELECT) / can_write_matter (writes)
DROP POLICY IF EXISTS matter_uploads_select ON patent.matter_uploads;
CREATE POLICY matter_uploads_select ON patent.matter_uploads
    FOR SELECT TO PUBLIC
    USING (patent.has_matter_access(tenant_id, matter_id));

DROP POLICY IF EXISTS matter_uploads_insert ON patent.matter_uploads;
CREATE POLICY matter_uploads_insert ON patent.matter_uploads
    FOR INSERT TO PUBLIC
    WITH CHECK (patent.can_write_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS matter_uploads_delete ON patent.matter_uploads;
CREATE POLICY matter_uploads_delete ON patent.matter_uploads
    FOR DELETE TO PUBLIC
    USING (patent.can_write_matter(tenant_id, matter_id));

-- 023: litigation_holds & litigation_hold_events preserve Mode B tenant_admin / compliance_actor authority
-- (existing restrictive *_wall_deny policies from 023 remain active).
DROP POLICY IF EXISTS litigation_holds_access ON patent.litigation_holds;
DROP POLICY IF EXISTS litigation_holds_select ON patent.litigation_holds;
DROP POLICY IF EXISTS litigation_holds_insert ON patent.litigation_holds;
DROP POLICY IF EXISTS litigation_holds_update ON patent.litigation_holds;
DROP POLICY IF EXISTS litigation_holds_delete ON patent.litigation_holds;
CREATE POLICY litigation_holds_select ON patent.litigation_holds
    FOR SELECT TO PUBLIC
    USING (
        patent.has_matter_access(tenant_id, matter_id)
        OR (
            tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_holds.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            )
        )
    );
CREATE POLICY litigation_holds_insert ON patent.litigation_holds
    FOR INSERT TO PUBLIC
    WITH CHECK (
        patent.can_write_matter(tenant_id, matter_id)
        OR (
            tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_holds.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            )
        )
    );
CREATE POLICY litigation_holds_update ON patent.litigation_holds
    FOR UPDATE TO PUBLIC
    USING (
        patent.can_write_matter(tenant_id, matter_id)
        OR (
            tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_holds.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            )
        )
    )
    WITH CHECK (
        patent.can_write_matter(tenant_id, matter_id)
        OR (
            tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_holds.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            )
        )
    );
CREATE POLICY litigation_holds_delete ON patent.litigation_holds
    FOR DELETE TO PUBLIC
    USING (
        patent.can_write_matter(tenant_id, matter_id)
        OR (
            tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_holds.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            )
        )
    );

DROP POLICY IF EXISTS litigation_hold_events_access ON patent.litigation_hold_events;
DROP POLICY IF EXISTS litigation_hold_events_select ON patent.litigation_hold_events;
DROP POLICY IF EXISTS litigation_hold_events_insert ON patent.litigation_hold_events;
DROP POLICY IF EXISTS litigation_hold_events_update ON patent.litigation_hold_events;
DROP POLICY IF EXISTS litigation_hold_events_delete ON patent.litigation_hold_events;
CREATE POLICY litigation_hold_events_select ON patent.litigation_hold_events
    FOR SELECT TO PUBLIC
    USING (
        patent.has_matter_access(tenant_id, matter_id)
        OR (
            tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_hold_events.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            )
        )
    );
CREATE POLICY litigation_hold_events_insert ON patent.litigation_hold_events
    FOR INSERT TO PUBLIC
    WITH CHECK (
        patent.can_write_matter(tenant_id, matter_id)
        OR (
            tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_hold_events.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            )
        )
    );
CREATE POLICY litigation_hold_events_update ON patent.litigation_hold_events
    FOR UPDATE TO PUBLIC
    USING (
        patent.can_write_matter(tenant_id, matter_id)
        OR (
            tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_hold_events.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            )
        )
    )
    WITH CHECK (
        patent.can_write_matter(tenant_id, matter_id)
        OR (
            tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_hold_events.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            )
        )
    );
CREATE POLICY litigation_hold_events_delete ON patent.litigation_hold_events
    FOR DELETE TO PUBLIC
    USING (
        patent.can_write_matter(tenant_id, matter_id)
        OR (
            tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_hold_events.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            )
        )
    );

-- 023: remaining 12 matter-scoped tables -> split SELECT (has_matter_access) vs writes (can_write_matter)
DO $$
DECLARE
    v_table text;
    v_tables text[] := ARRAY[
        'matter_dek_shares', 'matter_encrypted_records', 'matter_blobs', 'matter_lifecycle',
        'prior_art_review_queue',
        'workflow_commands', 'workflow_checkpoints', 'workflow_steps',
        'gateway_reservations', 'compliance_gates', 'compliance_ffl_evidence',
        'compliance_entity_proofs'
    ];
BEGIN
    FOREACH v_table IN ARRAY v_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_access', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_select', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_insert', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_update', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_delete', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR SELECT TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.has_matter_access(tenant_id, matter_id))
             )',
            v_table || '_select', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR INSERT TO PUBLIC
             WITH CHECK (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_insert', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR UPDATE TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )
             WITH CHECK (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_update', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR DELETE TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_delete', v_table
        );
    END LOOP;
END;
$$;

-- 024: all 22 G2 tables -> split SELECT (has_matter_access) vs writes (can_write_matter)
DO $$
DECLARE
    v_table text;
    v_tables text[] := ARRAY[
        'kg_revisions', 'kg_sources', 'kg_audit_events', 'kg_hypotheses',
        'kg_interview_sessions', 'kg_interview_turns', 'kg_coverage_gaps',
        'kg_spec_bindings', 'kg_export_state', 'claim_revisions', 'claim_elements',
        'claim_freeze_events', 'claim_revision_impacts', 'spec_slots',
        'as_filed_baselines', 'added_matter_resolutions', 'spec_revisions',
        'review_reports', 'review_finding_lifecycles', 'verification_runs',
        'verification_rounds', 'verification_waivers'
    ];
BEGIN
    FOREACH v_table IN ARRAY v_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_access', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_select', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_insert', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_update', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_delete', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR SELECT TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.has_matter_access(tenant_id, matter_id))
             )',
            v_table || '_select', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR INSERT TO PUBLIC
             WITH CHECK (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_insert', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR UPDATE TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )
             WITH CHECK (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_update', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR DELETE TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_delete', v_table
        );
    END LOOP;
END;
$$;

-- 025: filing_packages, package_artifacts, package_lifecycle_events -> split SELECT / writes
DO $$
DECLARE
    v_table text;
BEGIN
    FOREACH v_table IN ARRAY ARRAY['filing_packages', 'package_artifacts', 'package_lifecycle_events'] LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_tenant', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_select', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_insert', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_update', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_delete', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR SELECT TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.has_matter_access(tenant_id, matter_id))
             )',
            v_table || '_select', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR INSERT TO PUBLIC
             WITH CHECK (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_insert', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR UPDATE TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )
             WITH CHECK (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_update', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR DELETE TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_delete', v_table
        );
    END LOOP;
END;
$$;

-- 026: 10 patent.* tables -> split SELECT (has_matter_access) / writes (can_write_matter)
DROP POLICY IF EXISTS search_litigation_holds_tenant_read ON patent.search_litigation_holds;
CREATE POLICY search_litigation_holds_tenant_read ON patent.search_litigation_holds
    FOR SELECT TO PUBLIC
    USING (
        (
            matter_id IS NULL
            AND tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = search_litigation_holds.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            )
        )
        OR (matter_id IS NOT NULL AND patent.has_matter_access(tenant_id, matter_id))
    );

DO $$
DECLARE
    v_table text;
BEGIN
    FOREACH v_table IN ARRAY ARRAY[
        'matter_export_posture', 'ids_submissions', 'ids_submission_items',
        'filing_package_artifacts', 'ids_foreign_counterparts', 'ids_prior_art_review_queue'
    ] LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_member', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_member_select', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_member_insert', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_member_update', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_member_delete', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR SELECT TO PUBLIC
             USING (patent.has_matter_access(tenant_id, matter_id))',
            v_table || '_member_select', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR INSERT TO PUBLIC
             WITH CHECK (patent.can_write_matter(tenant_id, matter_id))',
            v_table || '_member_insert', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR UPDATE TO PUBLIC
             USING (patent.can_write_matter(tenant_id, matter_id))
             WITH CHECK (patent.can_write_matter(tenant_id, matter_id))',
            v_table || '_member_update', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR DELETE TO PUBLIC
             USING (patent.can_write_matter(tenant_id, matter_id))',
            v_table || '_member_delete', v_table
        );
    END LOOP;
END;
$$;

DROP POLICY IF EXISTS ids_references_member_read ON patent.ids_references;
CREATE POLICY ids_references_member_read ON patent.ids_references
    FOR SELECT TO PUBLIC
    USING (patent.has_matter_access(tenant_id, matter_id));

DROP POLICY IF EXISTS ids_promotion_events_member_read ON patent.ids_promotion_events;
CREATE POLICY ids_promotion_events_member_read ON patent.ids_promotion_events
    FOR SELECT TO PUBLIC
    USING (patent.has_matter_access(tenant_id, matter_id));

DROP POLICY IF EXISTS ephemeral_review_outputs_member_read ON patent.ephemeral_review_outputs;
CREATE POLICY ephemeral_review_outputs_member_read ON patent.ephemeral_review_outputs
    FOR SELECT TO PUBLIC
    USING (patent.has_matter_access(tenant_id, matter_id));

DROP POLICY IF EXISTS ephemeral_review_outputs_member_insert ON patent.ephemeral_review_outputs;
CREATE POLICY ephemeral_review_outputs_member_insert ON patent.ephemeral_review_outputs
    FOR INSERT TO PUBLIC
    WITH CHECK (
        created_by_user_id = patent.app_user_id()
        AND patent.can_write_matter(tenant_id, matter_id)
    );

-- 027: all 16 word_addin_* tables -> split SELECT (has_matter_access) / writes (can_write_matter)
DO $$
DECLARE
    v_table text;
    v_tables text[] := ARRAY[
        'word_addin_revisions', 'word_addin_revision_heads', 'word_addin_working_copies',
        'word_addin_sessions', 'word_addin_anchors', 'word_addin_snapshots',
        'word_addin_findings', 'word_addin_provenance', 'word_addin_comments',
        'word_addin_annotations', 'word_addin_verification_queue', 'word_addin_claim_revisions',
        'word_addin_revision_slots', 'word_addin_presence', 'word_addin_block_locks',
        'word_addin_rebase_events'
    ];
BEGIN
    FOREACH v_table IN ARRAY v_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_access', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_select', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_insert', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_update', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_delete', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR SELECT TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.has_matter_access(tenant_id, matter_id))
             )',
            v_table || '_select', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR INSERT TO PUBLIC
             WITH CHECK (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_insert', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR UPDATE TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )
             WITH CHECK (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_update', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR DELETE TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_delete', v_table
        );
    END LOOP;
END;
$$;

-- 028: drawing_* SELECT policies -> include has_matter_access while preserving Track B grants
DROP POLICY IF EXISTS drawing_revisions_select ON patent.drawing_revisions;
CREATE POLICY drawing_revisions_select ON patent.drawing_revisions
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR patent.has_matter_access(tenant_id, matter_id)
        OR EXISTS (
            SELECT 1 FROM patent.drawing_illustrator_grants g
             WHERE g.tenant_id = drawing_revisions.tenant_id
               AND g.handoff_id = drawing_revisions.source_handoff_id
               AND g.illustrator_user_id = patent.app_user_id()
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.revoked_at IS NULL
        )
    );

DROP POLICY IF EXISTS reference_numerals_select ON patent.reference_numerals;
CREATE POLICY reference_numerals_select ON patent.reference_numerals
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR patent.has_matter_access(tenant_id, matter_id)
        OR EXISTS (
            SELECT 1 FROM patent.drawing_illustrator_grants g
             WHERE g.tenant_id = reference_numerals.tenant_id
               AND g.matter_id = reference_numerals.matter_id
               AND g.illustrator_user_id = patent.app_user_id()
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.revoked_at IS NULL
        )
    );

DROP POLICY IF EXISTS drawing_handoffs_select ON patent.drawing_handoffs;
CREATE POLICY drawing_handoffs_select ON patent.drawing_handoffs
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR patent.has_matter_access(tenant_id, matter_id)
        OR EXISTS (
            SELECT 1 FROM patent.drawing_illustrator_grants g
             WHERE g.handoff_id = drawing_handoffs.handoff_id
               AND g.illustrator_user_id = patent.app_user_id()
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.revoked_at IS NULL
        )
    );

DROP POLICY IF EXISTS drawing_illustrator_grants_select ON patent.drawing_illustrator_grants;
CREATE POLICY drawing_illustrator_grants_select ON patent.drawing_illustrator_grants
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR (tenant_id = patent.app_tenant_id() AND patent.drawing_internal_member(tenant_id, matter_id))
        OR patent.has_matter_access(tenant_id, matter_id)
        OR (external_tenant_id = patent.app_tenant_id() AND illustrator_user_id = patent.app_user_id())
    );

DROP POLICY IF EXISTS illustrator_signoffs_select ON patent.illustrator_signoffs;
CREATE POLICY illustrator_signoffs_select ON patent.illustrator_signoffs
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR patent.has_matter_access(tenant_id, matter_id)
        OR (external_tenant_id = patent.app_tenant_id() AND illustrator_user_id = patent.app_user_id())
    );

DROP POLICY IF EXISTS drawing_approvals_select ON patent.drawing_approvals;
CREATE POLICY drawing_approvals_select ON patent.drawing_approvals
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR patent.has_matter_access(tenant_id, matter_id)
    );

DROP POLICY IF EXISTS drawing_provenance_manifests_select ON patent.drawing_provenance_manifests;
CREATE POLICY drawing_provenance_manifests_select ON patent.drawing_provenance_manifests
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR patent.has_matter_access(tenant_id, matter_id)
    );

DROP POLICY IF EXISTS drawing_revision_seals_select ON patent.drawing_revision_seals;
CREATE POLICY drawing_revision_seals_select ON patent.drawing_revision_seals
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR patent.has_matter_access(tenant_id, matter_id)
    );

-- 029: profile_* policies -> has_matter_access while preserving local_agent_grants branch
DROP POLICY IF EXISTS local_agent_grants_select ON patent.profile_local_agent_grants;
CREATE POLICY local_agent_grants_select ON patent.profile_local_agent_grants
    FOR SELECT TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR patent.has_matter_access(tenant_id, matter_id)
        OR (external_tenant_id = patent.app_tenant_id()
            AND local_agent_user_id = patent.app_user_id()
            AND revoked_at IS NULL)
    );

DO $$
DECLARE
    v_table text;
    v_tables text[] := ARRAY[
        'profile_ir_snapshots', 'profile_route_selections', 'profile_claim_revisions',
        'profile_claim_variants', 'profile_claim_variant_approvals', 'profile_packages',
        'profile_package_events', 'profile_translation_handoffs', 'profile_handoff_events',
        'profile_translation_uploads', 'profile_translation_attestations',
        'profile_ep_attestations', 'profile_handoff_only_attestations'
    ];
    v_local_agent_write_tables text[] := ARRAY[
        'profile_translation_handoffs', 'profile_handoff_events',
        'profile_translation_uploads', 'profile_translation_attestations'
    ];
BEGIN
    FOREACH v_table IN ARRAY v_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_access', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_select', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_insert', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_update', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_delete', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR SELECT TO PUBLIC
             USING (
                patent.has_matter_access(tenant_id, matter_id)
                OR EXISTS (
                    SELECT 1 FROM patent.profile_local_agent_grants g
                     WHERE g.tenant_id = %I.tenant_id
                       AND g.matter_id = %I.matter_id
                       AND g.external_tenant_id = patent.app_tenant_id()
                       AND g.local_agent_user_id = patent.app_user_id()
                       AND g.revoked_at IS NULL
                )
             )',
            v_table || '_select', v_table, v_table, v_table
        );
        IF v_table = ANY (v_local_agent_write_tables) THEN
            EXECUTE format(
                'CREATE POLICY %I ON patent.%I FOR INSERT TO PUBLIC
                 WITH CHECK (
                    patent.can_write_matter(tenant_id, matter_id)
                    OR EXISTS (
                        SELECT 1 FROM patent.profile_local_agent_grants g
                         WHERE g.tenant_id = %I.tenant_id
                           AND g.matter_id = %I.matter_id
                           AND g.external_tenant_id = patent.app_tenant_id()
                           AND g.local_agent_user_id = patent.app_user_id()
                           AND g.revoked_at IS NULL
                    )
                 )',
                v_table || '_insert', v_table, v_table, v_table
            );
            EXECUTE format(
                'CREATE POLICY %I ON patent.%I FOR UPDATE TO PUBLIC
                 USING (
                    patent.can_write_matter(tenant_id, matter_id)
                    OR EXISTS (
                        SELECT 1 FROM patent.profile_local_agent_grants g
                         WHERE g.tenant_id = %I.tenant_id
                           AND g.matter_id = %I.matter_id
                           AND g.external_tenant_id = patent.app_tenant_id()
                           AND g.local_agent_user_id = patent.app_user_id()
                           AND g.revoked_at IS NULL
                    )
                 )
                 WITH CHECK (
                    patent.can_write_matter(tenant_id, matter_id)
                    OR EXISTS (
                        SELECT 1 FROM patent.profile_local_agent_grants g
                         WHERE g.tenant_id = %I.tenant_id
                           AND g.matter_id = %I.matter_id
                           AND g.external_tenant_id = patent.app_tenant_id()
                           AND g.local_agent_user_id = patent.app_user_id()
                           AND g.revoked_at IS NULL
                    )
                 )',
                v_table || '_update', v_table, v_table, v_table, v_table, v_table
            );
        ELSE
            EXECUTE format(
                'CREATE POLICY %I ON patent.%I FOR INSERT TO PUBLIC
                 WITH CHECK (patent.can_write_matter(tenant_id, matter_id))',
                v_table || '_insert', v_table
            );
            EXECUTE format(
                'CREATE POLICY %I ON patent.%I FOR UPDATE TO PUBLIC
                 USING (patent.can_write_matter(tenant_id, matter_id))
                 WITH CHECK (patent.can_write_matter(tenant_id, matter_id))',
                v_table || '_update', v_table
            );
        END IF;
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR DELETE TO PUBLIC
             USING (patent.can_write_matter(tenant_id, matter_id))',
            v_table || '_delete', v_table
        );
    END LOOP;
END;
$$;

-- 030: tighten docket_workflow_commands & deadline_notification (SELECT vs writes)
DROP POLICY IF EXISTS docket_workflow_commands_isolation ON patent.docket_workflow_commands;
DROP POLICY IF EXISTS docket_workflow_commands_select ON patent.docket_workflow_commands;
DROP POLICY IF EXISTS docket_workflow_commands_insert ON patent.docket_workflow_commands;
DROP POLICY IF EXISTS docket_workflow_commands_update ON patent.docket_workflow_commands;
DROP POLICY IF EXISTS docket_workflow_commands_delete ON patent.docket_workflow_commands;
CREATE POLICY docket_workflow_commands_select ON patent.docket_workflow_commands
    FOR SELECT TO patent_web
    USING (patent.has_matter_access(tenant_id, matter_id));
CREATE POLICY docket_workflow_commands_insert ON patent.docket_workflow_commands
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY docket_workflow_commands_update ON patent.docket_workflow_commands
    FOR UPDATE TO patent_web
    USING (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id))
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY docket_workflow_commands_delete ON patent.docket_workflow_commands
    FOR DELETE TO patent_web
    USING (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS deadline_notification_isolation ON patent.deadline_notification;
DROP POLICY IF EXISTS deadline_notification_select ON patent.deadline_notification;
DROP POLICY IF EXISTS deadline_notification_insert ON patent.deadline_notification;
DROP POLICY IF EXISTS deadline_notification_update ON patent.deadline_notification;
DROP POLICY IF EXISTS deadline_notification_delete ON patent.deadline_notification;
CREATE POLICY deadline_notification_select ON patent.deadline_notification
    FOR SELECT TO patent_web
    USING (patent.has_matter_access(tenant_id, matter_id));
CREATE POLICY deadline_notification_insert ON patent.deadline_notification
    FOR INSERT TO patent_web
    WITH CHECK (patent.can_write_matter(tenant_id, matter_id));
CREATE POLICY deadline_notification_update ON patent.deadline_notification
    FOR UPDATE TO patent_web
    USING (patent.can_write_matter(tenant_id, matter_id))
    WITH CHECK (patent.can_write_matter(tenant_id, matter_id));
CREATE POLICY deadline_notification_delete ON patent.deadline_notification
    FOR DELETE TO patent_web
    USING (patent.can_write_matter(tenant_id, matter_id));

DROP POLICY IF EXISTS docket_workflow_commands_worker ON patent.docket_workflow_commands;
CREATE POLICY docket_workflow_commands_worker ON patent.docket_workflow_commands
    FOR ALL TO patent_worker, drafting_worker
    USING (current_user IN ('patent_worker', 'drafting_worker'))
    WITH CHECK (current_user IN ('patent_worker', 'drafting_worker'));

DROP POLICY IF EXISTS deadline_notification_worker ON patent.deadline_notification;
CREATE POLICY deadline_notification_worker ON patent.deadline_notification
    FOR ALL TO patent_worker, drafting_worker
    USING (current_user IN ('patent_worker', 'drafting_worker'))
    WITH CHECK (current_user IN ('patent_worker', 'drafting_worker'));

-- ---------------------------------------------------------------------------
-- (f) Restrictive ethical-wall RLS policies on all 24 unprotected tables
-- ---------------------------------------------------------------------------

-- 1. patent.usage_ledger (nullable matter_id)
DROP POLICY IF EXISTS usage_ledger_ethical_wall_deny ON patent.usage_ledger;
CREATE POLICY usage_ledger_ethical_wall_deny ON patent.usage_ledger
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        matter_id IS NULL
        OR current_user IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker')
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    )
    WITH CHECK (
        matter_id IS NULL
        OR current_user IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker')
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    );

-- 2. patent.search_litigation_holds (nullable matter_id)
DROP POLICY IF EXISTS search_litigation_holds_ethical_wall_deny ON patent.search_litigation_holds;
CREATE POLICY search_litigation_holds_ethical_wall_deny ON patent.search_litigation_holds
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        matter_id IS NULL
        OR current_user IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker')
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    )
    WITH CHECK (
        matter_id IS NULL
        OR current_user IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker')
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    );

-- 3–24. Remaining 9 tables from 026 + all 13 docketing tables from 030 (all have tenant_id + matter_id)
DO $$
DECLARE
    v_table text;
    v_wall_tables text[] := ARRAY[
        -- 026 (9 remaining)
        'matter_export_posture', 'ids_references', 'ids_promotion_events',
        'ids_submissions', 'ids_submission_items', 'filing_package_artifacts',
        'ids_foreign_counterparts', 'ephemeral_review_outputs', 'ids_prior_art_review_queue',
        -- 030 (13 docketing tables)
        'patent_families', 'applications', 'docket_events', 'deadline_instances',
        'deadline_actions', 'internal_reminders', 'docket_authority_actions',
        'missed_deadline_incidents', 'incident_remediation_items', 'incident_resolutions',
        'late_filing_evidence', 'docket_workflow_commands', 'deadline_notification'
    ];
BEGIN
    FOREACH v_table IN ARRAY v_wall_tables LOOP
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_ethical_wall_deny', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I AS RESTRICTIVE FOR ALL TO PUBLIC
             USING (
                current_user IN (''patent_schema'', ''patent_worker'', ''dbos_worker'', ''drafting_worker'')
                OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
             )
             WITH CHECK (
                current_user IN (''patent_schema'', ''patent_worker'', ''dbos_worker'', ''drafting_worker'')
                OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
             )',
            v_table || '_ethical_wall_deny', v_table
        );
    END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- (g) Harden 023 SECURITY DEFINER RPCs, 026 complete_ephemeral_purge, and deny_docket_mutation
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION patent.get_workflow_command(p_command_id uuid)
RETURNS SETOF patent.workflow_commands
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_row patent.workflow_commands%ROWTYPE;
BEGIN
    SELECT * INTO v_row FROM patent.workflow_commands wc WHERE wc.command_id = p_command_id;
    IF NOT FOUND THEN
        RETURN;
    END IF;
    IF session_user NOT IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        IF NOT patent.has_matter_access(v_row.tenant_id, v_row.matter_id) THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEXT v_row;
END;
$$;
REVOKE ALL ON FUNCTION patent.get_workflow_command(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.get_workflow_command(uuid) TO patent_web, patent_worker, drafting_worker;

CREATE OR REPLACE FUNCTION patent.get_workflow_checkpoint(p_checkpoint_id uuid)
RETURNS SETOF patent.workflow_checkpoints
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_row patent.workflow_checkpoints%ROWTYPE;
BEGIN
    SELECT * INTO v_row FROM patent.workflow_checkpoints c WHERE c.checkpoint_id = p_checkpoint_id;
    IF NOT FOUND THEN
        RETURN;
    END IF;
    IF session_user NOT IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        IF NOT patent.has_matter_access(v_row.tenant_id, v_row.matter_id) THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
    END IF;
    RETURN NEXT v_row;
END;
$$;
REVOKE ALL ON FUNCTION patent.get_workflow_checkpoint(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.get_workflow_checkpoint(uuid) TO patent_web, patent_worker, drafting_worker;

CREATE OR REPLACE FUNCTION patent.record_matter_audit(
    p_tenant uuid,
    p_matter uuid,
    p_actor text,
    p_event_type text,
    p_subject text,
    p_reason text,
    p_details jsonb,
    p_created_at timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_id uuid := gen_random_uuid();
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_old_user text := current_setting('app.user_id', true);
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
    v_matter_exists boolean := false;
    v_allowed boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_actor IS NULL OR btrim(p_actor) = '' THEN
        RAISE EXCEPTION 'audit_identity_required' USING ERRCODE = '22023';
    END IF;
    IF session_user NOT IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        IF p_tenant IS DISTINCT FROM patent.app_tenant_id()
           OR btrim(p_actor) IS DISTINCT FROM patent.app_user_id() THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
        IF p_matter IS NULL THEN
            SELECT (
                EXISTS (
                    SELECT 1 FROM patent.tenants t
                     WHERE t.tenant_id = p_tenant
                       AND t.tenant_kind = 'personal'
                       AND t.personal_owner_user_id = btrim(p_actor)
                ) OR EXISTS (
                    SELECT 1 FROM patent.tenant_members tm
                     WHERE tm.tenant_id = p_tenant
                       AND tm.user_id = btrim(p_actor)
                       AND tm.revoked_at IS NULL
                       AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
                )
            ) INTO v_allowed;
            IF NOT COALESCE(v_allowed, false) THEN
                RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
            END IF;
        ELSIF NOT patent.can_write_matter(p_tenant, p_matter) THEN
            -- Allow non-walled Mode B tenant_admin / compliance_actor hold auditing on same-tenant matters.
            IF patent.ethical_wall_denied(p_tenant, p_matter, btrim(p_actor)) THEN
                RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
            END IF;
            PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
            SELECT EXISTS (
                SELECT 1 FROM patent.matters m
                 WHERE m.matter_id = p_matter AND m.tenant_id = p_tenant
            ) INTO v_matter_exists;
            PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
            IF NOT v_matter_exists THEN
                RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
            END IF;
            SELECT EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = p_tenant
                   AND tm.user_id = btrim(p_actor)
                   AND tm.revoked_at IS NULL
                   AND (
                       tm.org_role = 'tenant_admin'
                       OR tm.is_compliance_actor
                       OR (
                           tm.org_role <> 'tenant_owner'
                           AND (
                               patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'US', patent.request_now())
                               OR patent.is_verified_practitioner(tm.tenant_id, tm.user_id, 'IN', patent.request_now())
                           )
                       )
                   )
            ) INTO v_allowed;
            IF NOT COALESCE(v_allowed, false) THEN
                RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
            END IF;
        END IF;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    PERFORM set_config('app.user_id', btrim(p_actor), true);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (v_id, p_tenant, p_matter, btrim(p_actor), p_event_type, p_subject, p_reason,
            COALESCE(p_details, '{}'::jsonb), p_created_at);
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    PERFORM set_config('app.user_id', COALESCE(v_old_user, ''), true);
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION patent.record_matter_audit(uuid, uuid, text, text, text, text, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.record_matter_audit(uuid, uuid, text, text, text, text, jsonb, timestamptz)
    TO patent_web, patent_worker, drafting_worker;

CREATE OR REPLACE FUNCTION patent.pin_application_version(
    p_application_version text,
    p_git_sha text,
    p_created_by text,
    p_now timestamptz
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF NOT (session_user IN ('patent_schema', 'patent_worker', 'drafting_worker') OR patent.is_platform_operator()) THEN
        RAISE EXCEPTION 'platform_operator_required' USING ERRCODE = '42501';
    END IF;
    IF p_application_version IS NULL OR btrim(p_application_version) = ''
       OR char_length(btrim(p_application_version)) > 120 THEN
        RAISE EXCEPTION 'application_version_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_git_sha IS NULL OR btrim(p_git_sha) = '' OR char_length(btrim(p_git_sha)) > 120 THEN
        RAISE EXCEPTION 'git_sha_invalid' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.application_versions
        (application_version, git_sha, created_by_user_id, created_at)
    VALUES (btrim(p_application_version), btrim(p_git_sha), COALESCE(NULLIF(btrim(p_created_by), ''), 'system'), p_now)
    ON CONFLICT (application_version) DO NOTHING;
    RETURN btrim(p_application_version);
END;
$$;
REVOKE ALL ON FUNCTION patent.pin_application_version(text, text, text, timestamptz) FROM PUBLIC;
REVOKE EXECUTE ON FUNCTION patent.pin_application_version(text, text, text, timestamptz) FROM patent_web;
GRANT EXECUTE ON FUNCTION patent.pin_application_version(text, text, text, timestamptz) TO patent_worker;

CREATE OR REPLACE FUNCTION patent.set_org_monthly_ceiling(
    p_tenant uuid,
    p_month_start date,
    p_ceiling_usd numeric,
    p_actor text,
    p_reason text,
    p_now timestamptz
)
RETURNS TABLE (tenant_id uuid, month_start date, ceiling_usd numeric)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_allowed boolean := false;
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_old_user text := current_setting('app.user_id', true);
    v_row patent.org_monthly_ceilings%ROWTYPE;
BEGIN
    IF p_tenant IS NULL OR p_month_start IS NULL OR p_ceiling_usd IS NULL OR p_ceiling_usd < 0 THEN
        RAISE EXCEPTION 'ceiling_input_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_actor IS NULL OR btrim(p_actor) = '' OR p_reason IS NULL OR btrim(p_reason) = '' THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    IF session_user NOT IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        IF p_tenant IS DISTINCT FROM patent.app_tenant_id()
           OR btrim(p_actor) IS DISTINCT FROM patent.app_user_id() THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    PERFORM set_config('app.user_id', btrim(p_actor), true);
    IF EXISTS (
        SELECT 1 FROM patent.tenants t WHERE t.tenant_id = p_tenant
          AND t.tenant_kind = 'personal' AND t.personal_owner_user_id = btrim(p_actor)
    ) OR EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = p_tenant AND tm.user_id = btrim(p_actor) AND tm.revoked_at IS NULL
           AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
    ) THEN
        v_allowed := true;
    END IF;
    IF NOT v_allowed THEN
        PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
        PERFORM set_config('app.user_id', COALESCE(v_old_user, ''), true);
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    INSERT INTO patent.org_monthly_ceilings
        (tenant_id, month_start, ceiling_usd, set_by_user_id, reason, created_at, updated_at)
    VALUES (p_tenant, p_month_start, p_ceiling_usd, btrim(p_actor), btrim(p_reason), p_now, p_now)
    ON CONFLICT ON CONSTRAINT org_monthly_ceilings_pkey DO UPDATE
      SET ceiling_usd = EXCLUDED.ceiling_usd, set_by_user_id = EXCLUDED.set_by_user_id,
          reason = EXCLUDED.reason, updated_at = EXCLUDED.updated_at
    RETURNING * INTO v_row;
    PERFORM patent.record_matter_audit(
        p_tenant, NULL, btrim(p_actor), 'org_monthly_ceiling_set', p_month_start::text,
        btrim(p_reason), jsonb_build_object('ceilingUsd', p_ceiling_usd), p_now
    );
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    PERFORM set_config('app.user_id', COALESCE(v_old_user, ''), true);
    RETURN QUERY SELECT v_row.tenant_id, v_row.month_start, v_row.ceiling_usd;
END;
$$;
REVOKE ALL ON FUNCTION patent.set_org_monthly_ceiling(uuid, date, numeric, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.set_org_monthly_ceiling(uuid, date, numeric, text, text, timestamptz)
    TO patent_web, patent_worker;

CREATE OR REPLACE FUNCTION patent.enqueue_workflow_command(
    p_tenant uuid,
    p_matter uuid,
    p_revision uuid,
    p_phase text,
    p_turn_seq integer,
    p_application_version text,
    p_payload jsonb,
    p_payload_bytes integer,
    p_now timestamptz
)
RETURNS TABLE (command_id uuid, workflow_id text, status text, deduplicated boolean)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_workflow_id text;
    v_existing patent.workflow_commands%ROWTYPE;
    v_new_id uuid := gen_random_uuid();
    v_payload jsonb := COALESCE(p_payload, '{}'::jsonb);
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_old_matter text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL OR p_revision IS NULL THEN
        RAISE EXCEPTION 'workflow_command_identity_required' USING ERRCODE = '22023';
    END IF;
    IF session_user NOT IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        IF p_tenant IS DISTINCT FROM patent.app_tenant_id()
           OR NOT patent.can_write_matter(p_tenant, p_matter) THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
    END IF;
    IF p_phase IS NULL OR p_phase !~ '^[a-z][a-z0-9_]{0,40}$' THEN
        RAISE EXCEPTION 'workflow_phase_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_turn_seq IS NULL OR p_turn_seq < 1 OR p_turn_seq > 1000000000 THEN
        RAISE EXCEPTION 'workflow_turn_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_payload_bytes IS NULL OR p_payload_bytes < 0 OR p_payload_bytes >= 2097152
       OR octet_length(v_payload::text) >= 2097152 THEN
        RAISE EXCEPTION 'workflow_payload_too_large' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    IF NOT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = p_tenant
    ) THEN
        PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
        PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_matter, ''), true);
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_matter, ''), true);
    IF NOT EXISTS (
        SELECT 1 FROM patent.application_versions av WHERE av.application_version = btrim(p_application_version)
    ) THEN
        RAISE EXCEPTION 'application_version_missing' USING ERRCODE = '22023';
    END IF;
    v_workflow_id := p_matter::text || ':' || p_revision::text || ':' || p_phase || ':' || p_turn_seq::text;
    SELECT * INTO v_existing FROM patent.workflow_commands wc
     WHERE wc.matter_id = p_matter AND wc.revision_id = p_revision
       AND wc.phase = p_phase AND wc.turn_seq = p_turn_seq;
    IF FOUND THEN
        RETURN QUERY SELECT v_existing.command_id, v_existing.workflow_id, v_existing.status, true;
        RETURN;
    END IF;
    IF EXISTS (
        SELECT 1 FROM patent.workflow_commands wc
         WHERE wc.matter_id = p_matter AND wc.status IN ('queued', 'claimed', 'running')
    ) THEN
        RAISE EXCEPTION 'active_turn_exists' USING ERRCODE = '55000';
    END IF;
    INSERT INTO patent.workflow_commands
        (command_id, tenant_id, matter_id, revision_id, phase, turn_seq, workflow_id,
         status, application_version, payload, payload_bytes, created_at, updated_at)
    VALUES
        (v_new_id, p_tenant, p_matter, p_revision, p_phase, p_turn_seq, v_workflow_id,
         'queued', btrim(p_application_version), v_payload, p_payload_bytes, p_now, p_now);
    RETURN QUERY SELECT v_new_id, v_workflow_id, 'queued'::text, false;
END;
$$;
REVOKE ALL ON FUNCTION patent.enqueue_workflow_command(uuid, uuid, uuid, text, integer, text, jsonb, integer, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.enqueue_workflow_command(uuid, uuid, uuid, text, integer, text, jsonb, integer, timestamptz)
    TO patent_web, patent_worker;

CREATE OR REPLACE FUNCTION patent.cancel_workflow_command(
    p_command_id uuid,
    p_operator text,
    p_reason text,
    p_now timestamptz
)
RETURNS TABLE (command_id uuid, status text, workflow_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cmd patent.workflow_commands%ROWTYPE;
BEGIN
    IF p_operator IS NULL OR btrim(p_operator) = '' THEN
        RAISE EXCEPTION 'operator_required' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_cmd FROM patent.workflow_commands wc WHERE wc.command_id = p_command_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'workflow_command_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF session_user NOT IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        IF v_cmd.tenant_id IS DISTINCT FROM patent.app_tenant_id()
           OR btrim(p_operator) IS DISTINCT FROM patent.app_user_id()
           OR NOT patent.can_write_matter(v_cmd.tenant_id, v_cmd.matter_id) THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
    END IF;
    IF v_cmd.status IN ('completed', 'cancelled') THEN
        RAISE EXCEPTION 'workflow_command_terminal' USING ERRCODE = '55000';
    END IF;
    UPDATE patent.workflow_commands wc
       SET status = 'cancelled', claim_token = NULL, lease_until = NULL,
           last_error = 'operator_cancelled', updated_at = p_now
     WHERE wc.command_id = p_command_id;
    PERFORM patent.record_matter_audit(
        v_cmd.tenant_id, v_cmd.matter_id, btrim(p_operator), 'workflow_command_cancelled',
        p_command_id::text, btrim(p_reason), jsonb_build_object('workflowId', v_cmd.workflow_id), p_now
    );
    RETURN QUERY SELECT p_command_id, 'cancelled'::text, v_cmd.workflow_id;
END;
$$;
REVOKE ALL ON FUNCTION patent.cancel_workflow_command(uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.cancel_workflow_command(uuid, text, text, timestamptz)
    TO patent_web, patent_worker, drafting_worker;

CREATE OR REPLACE FUNCTION patent.delay_workflow_command(
    p_command_id uuid,
    p_not_before timestamptz,
    p_now timestamptz
)
RETURNS TABLE (command_id uuid, status text, not_before timestamptz)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cmd patent.workflow_commands%ROWTYPE;
BEGIN
    IF p_not_before IS NULL OR p_now IS NULL THEN
        RAISE EXCEPTION 'delay_time_required' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_cmd FROM patent.workflow_commands wc WHERE wc.command_id = p_command_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'workflow_command_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF session_user NOT IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        IF v_cmd.tenant_id IS DISTINCT FROM patent.app_tenant_id()
           OR NOT patent.can_write_matter(v_cmd.tenant_id, v_cmd.matter_id) THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
    END IF;
    IF v_cmd.status IN ('completed', 'cancelled') THEN
        RAISE EXCEPTION 'workflow_command_terminal' USING ERRCODE = '55000';
    END IF;
    UPDATE patent.workflow_commands wc
       SET status = 'queued', not_before = p_not_before,
           claimed_by = NULL, claim_token = NULL, claimed_at = NULL,
           lease_until = NULL, last_error = 'delayed_retry_after', updated_at = p_now
     WHERE wc.command_id = p_command_id;
    RETURN QUERY SELECT p_command_id, 'queued'::text, p_not_before;
END;
$$;
REVOKE ALL ON FUNCTION patent.delay_workflow_command(uuid, timestamptz, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.delay_workflow_command(uuid, timestamptz, timestamptz)
    TO patent_web, patent_worker, drafting_worker;

CREATE OR REPLACE FUNCTION patent.requeue_workflow_command(
    p_command_id uuid,
    p_operator text,
    p_target_application_version text,
    p_now timestamptz
)
RETURNS TABLE (command_id uuid, status text, workflow_id text, application_version text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_cmd patent.workflow_commands%ROWTYPE;
    v_version text;
BEGIN
    IF p_operator IS NULL OR btrim(p_operator) = '' THEN
        RAISE EXCEPTION 'operator_required' USING ERRCODE = '22023';
    END IF;
    SELECT * INTO v_cmd FROM patent.workflow_commands wc WHERE wc.command_id = p_command_id FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'workflow_command_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF session_user NOT IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        IF v_cmd.tenant_id IS DISTINCT FROM patent.app_tenant_id()
           OR btrim(p_operator) IS DISTINCT FROM patent.app_user_id()
           OR NOT patent.can_write_matter(v_cmd.tenant_id, v_cmd.matter_id) THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
    END IF;
    IF v_cmd.status IN ('completed') THEN
        RAISE EXCEPTION 'workflow_command_terminal' USING ERRCODE = '55000';
    END IF;
    v_version := COALESCE(NULLIF(btrim(COALESCE(p_target_application_version, '')), ''), v_cmd.application_version);
    IF NOT EXISTS (SELECT 1 FROM patent.application_versions av WHERE av.application_version = v_version) THEN
        RAISE EXCEPTION 'application_version_missing' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
        SELECT 1 FROM patent.workflow_commands wc
         WHERE wc.matter_id = v_cmd.matter_id AND wc.command_id <> p_command_id
           AND wc.status IN ('queued', 'claimed', 'running')
    ) THEN
        RAISE EXCEPTION 'active_turn_exists' USING ERRCODE = '55000';
    END IF;
    UPDATE patent.workflow_commands wc
       SET status = 'queued', application_version = v_version,
           claimed_by = NULL, claim_token = NULL, claimed_at = NULL,
           lease_until = NULL, not_before = NULL, updated_at = p_now
     WHERE wc.command_id = p_command_id;
    PERFORM patent.record_matter_audit(
        v_cmd.tenant_id, v_cmd.matter_id, btrim(p_operator), 'workflow_command_requeued',
        p_command_id::text, NULL,
        jsonb_build_object('workflowId', v_cmd.workflow_id, 'applicationVersion', v_version), p_now
    );
    RETURN QUERY SELECT p_command_id, 'queued'::text, v_cmd.workflow_id, v_version;
END;
$$;
REVOKE ALL ON FUNCTION patent.requeue_workflow_command(uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.requeue_workflow_command(uuid, text, text, timestamptz)
    TO patent_web, patent_worker, drafting_worker;

CREATE OR REPLACE FUNCTION patent.complete_ephemeral_purge(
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
    IF session_user NOT IN ('patent_schema', 'patent_worker', 'dbos_worker', 'drafting_worker') THEN
        IF v_tenant IS DISTINCT FROM patent.app_tenant_id()
           OR NOT patent.can_write_matter(v_tenant, v_matter) THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
    END IF;
    IF v_purged IS NOT NULL THEN
        RETURN false;
    END IF;
    IF EXISTS (
        SELECT 1 FROM patent.search_litigation_holds lh
         WHERE lh.tenant_id = v_tenant AND lh.released_at IS NULL
           AND (lh.matter_id IS NULL OR lh.matter_id = v_matter)
    ) OR EXISTS (
        SELECT 1 FROM patent.litigation_holds lh
         WHERE lh.tenant_id = v_tenant AND lh.matter_id = v_matter AND lh.status = 'active'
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
REVOKE ALL ON FUNCTION patent.complete_ephemeral_purge(uuid, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.complete_ephemeral_purge(uuid, jsonb, timestamptz)
    TO patent_web, patent_worker, drafting_worker;

CREATE OR REPLACE FUNCTION patent.deny_docket_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE'
       AND current_user = 'patent_schema'
       AND COALESCE(current_setting('app.system_matter_purge', true), '') = 'on' THEN
        IF TG_LEVEL = 'STATEMENT' THEN
            RETURN NULL;
        END IF;
        RETURN OLD;
    END IF;
    IF TG_OP = 'UPDATE'
       AND current_user = 'patent_schema'
       AND COALESCE(current_setting('app.system_matter_handoff', true), '') = 'on' THEN
        IF TG_LEVEL = 'STATEMENT' THEN
            RETURN NULL;
        END IF;
        RETURN NEW;
    END IF;
    RAISE EXCEPTION 'append_only_table' USING ERRCODE = '55000';
END;
$$;
REVOKE ALL ON FUNCTION patent.deny_docket_mutation() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.deny_docket_mutation() TO patent_web, patent_worker;

-- ---------------------------------------------------------------------------
-- (i) Unify disconnected subsystems: sync triggers, intl creds, new tables
-- ---------------------------------------------------------------------------

-- Hold sync policies for patent_schema
DROP POLICY IF EXISTS litigation_holds_sync ON patent.litigation_holds;
CREATE POLICY litigation_holds_sync ON patent.litigation_holds
    FOR ALL TO patent_schema
    USING (COALESCE(current_setting('app.syncing_hold', true), '') = 'on')
    WITH CHECK (COALESCE(current_setting('app.syncing_hold', true), '') = 'on');

DROP POLICY IF EXISTS search_litigation_holds_sync ON patent.search_litigation_holds;
CREATE POLICY search_litigation_holds_sync ON patent.search_litigation_holds
    FOR ALL TO patent_schema
    USING (COALESCE(current_setting('app.syncing_hold', true), '') = 'on')
    WITH CHECK (COALESCE(current_setting('app.syncing_hold', true), '') = 'on');

DROP POLICY IF EXISTS matter_export_posture_gate_sync ON patent.matter_export_posture;
CREATE POLICY matter_export_posture_gate_sync ON patent.matter_export_posture
    FOR ALL TO patent_schema
    USING (COALESCE(current_setting('app.syncing_gate', true), '') = 'on')
    WITH CHECK (COALESCE(current_setting('app.syncing_gate', true), '') = 'on');

CREATE OR REPLACE FUNCTION patent.sync_litigation_hold_to_search()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = patent, pg_temp
AS $$
DECLARE
    v_old_sync text := current_setting('app.syncing_hold', true);
    v_actor text := COALESCE(NULLIF(btrim(COALESCE(patent.app_user_id(), '')), ''), NEW.activated_by_user_id);
BEGIN
    IF COALESCE(current_setting('app.syncing_hold', true), '') = 'on'
       OR COALESCE(current_setting('app.system_matter_handoff', true), '') = 'on'
       OR COALESCE(current_setting('app.system_matter_purge', true), '') = 'on' THEN
        RETURN NEW;
    END IF;
    PERFORM set_config('app.syncing_hold', 'on', true);
    IF NEW.status = 'active' THEN
        BEGIN
            INSERT INTO patent.search_litigation_holds
                (hold_id, tenant_id, matter_id, reason, activated_by_user_id, activated_at)
            VALUES (NEW.hold_id, NEW.tenant_id, NEW.matter_id, NEW.reason, NEW.activated_by_user_id, NEW.activated_at)
            ON CONFLICT (hold_id) DO NOTHING;
        EXCEPTION WHEN unique_violation THEN
            NULL;
        END;
    ELSIF NEW.status = 'released' THEN
        UPDATE patent.search_litigation_holds sh
           SET released_at = GREATEST(COALESCE(NEW.released_at, clock_timestamp()), sh.activated_at),
               released_by_user_id = v_actor,
               release_reason = COALESCE(NULLIF(btrim(NEW.reason), ''), 'litigation_hold_released')
         WHERE sh.tenant_id = NEW.tenant_id
           AND sh.matter_id = NEW.matter_id
           AND sh.released_at IS NULL;
    END IF;
    PERFORM set_config('app.syncing_hold', COALESCE(v_old_sync, ''), true);
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION patent.sync_litigation_hold_to_search() FROM PUBLIC;

CREATE OR REPLACE FUNCTION patent.sync_search_hold_to_litigation()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = patent, pg_temp
AS $$
DECLARE
    v_old_sync text := current_setting('app.syncing_hold', true);
BEGIN
    IF NEW.matter_id IS NULL
       OR COALESCE(current_setting('app.syncing_hold', true), '') = 'on'
       OR COALESCE(current_setting('app.system_matter_handoff', true), '') = 'on'
       OR COALESCE(current_setting('app.system_matter_purge', true), '') = 'on' THEN
        RETURN NEW;
    END IF;
    PERFORM set_config('app.syncing_hold', 'on', true);
    IF NEW.released_at IS NULL THEN
        IF NOT EXISTS (
            SELECT 1 FROM patent.litigation_holds lh
             WHERE lh.tenant_id = NEW.tenant_id
               AND lh.matter_id = NEW.matter_id
               AND lh.status = 'active'
        ) THEN
            INSERT INTO patent.litigation_holds
                (hold_id, tenant_id, matter_id, status, reason, activated_by_user_id, activated_at)
            VALUES (NEW.hold_id, NEW.tenant_id, NEW.matter_id, 'active', NEW.reason, NEW.activated_by_user_id, NEW.activated_at)
            ON CONFLICT (hold_id) DO NOTHING;
        END IF;
    ELSE
        UPDATE patent.litigation_holds lh
           SET status = 'released',
               released_at = GREATEST(NEW.released_at, lh.activated_at)
         WHERE lh.tenant_id = NEW.tenant_id
           AND lh.matter_id = NEW.matter_id
           AND lh.status = 'active';
    END IF;
    PERFORM set_config('app.syncing_hold', COALESCE(v_old_sync, ''), true);
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION patent.sync_search_hold_to_litigation() FROM PUBLIC;

DROP TRIGGER IF EXISTS litigation_holds_sync_to_search ON patent.litigation_holds;
CREATE TRIGGER litigation_holds_sync_to_search
    AFTER INSERT OR UPDATE ON patent.litigation_holds
    FOR EACH ROW EXECUTE FUNCTION patent.sync_litigation_hold_to_search();

DROP TRIGGER IF EXISTS search_litigation_holds_sync_to_litigation ON patent.search_litigation_holds;
CREATE TRIGGER search_litigation_holds_sync_to_litigation
    AFTER INSERT OR UPDATE ON patent.search_litigation_holds
    FOR EACH ROW EXECUTE FUNCTION patent.sync_search_hold_to_litigation();

CREATE OR REPLACE FUNCTION patent.sync_compliance_gate_to_export_posture()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = patent, pg_temp
AS $$
DECLARE
    v_old_sync text := current_setting('app.syncing_gate', true);
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
    v_matter_exists boolean := false;
    v_raw_origin text;
    v_explicit_origin text;
    v_raw_jur text;
    v_explicit_jur text;
    v_ffl_cleared boolean;
    v_evidence jsonb;
BEGIN
    IF COALESCE(current_setting('app.system_matter_handoff', true), '') = 'on'
       OR COALESCE(current_setting('app.system_matter_purge', true), '') = 'on' THEN
        RETURN NEW;
    END IF;

    PERFORM set_config('app.lookup_matter_id', NEW.matter_id::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.matters m
         WHERE m.matter_id = NEW.matter_id AND m.tenant_id = NEW.tenant_id
    ) INTO v_matter_exists;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);

    IF NOT v_matter_exists THEN
        RETURN NEW;
    END IF;

    v_raw_origin := upper(COALESCE(
        NULLIF(btrim(NEW.facts->>'originJurisdiction'), ''),
        NULLIF(btrim(NEW.facts->>'origin_jurisdiction'), ''),
        NULLIF(btrim(NEW.facts->>'inventionOrigin'), '')
    ));
    v_explicit_origin := CASE
        WHEN v_raw_origin IS NULL THEN NULL
        WHEN v_raw_origin IN ('US', 'IN', 'EU', 'OTHER') THEN v_raw_origin
        ELSE 'OTHER'
    END;

    v_raw_jur := upper(COALESCE(
        NULLIF(btrim(NEW.facts->>'matterJurisdiction'), ''),
        NULLIF(btrim(NEW.facts->>'matter_jurisdiction'), '')
    ));
    v_explicit_jur := CASE
        WHEN v_raw_jur IS NULL THEN NULL
        WHEN v_raw_jur IN ('US', 'IN') THEN v_raw_jur
        ELSE NULL
    END;

    v_ffl_cleared := (
        NEW.status = 'cleared'
        AND COALESCE((NEW.last_evaluation->>'blocked')::boolean, false) = false
    );
    v_evidence := jsonb_build_object(
        'gateStatus', NEW.status,
        'fflSequencePinned', NEW.ffl_sequence_pinned,
        'syncedFromComplianceGate', true
    );

    PERFORM set_config('app.syncing_gate', 'on', true);
    INSERT INTO patent.matter_export_posture (
        tenant_id, matter_id, origin_jurisdiction, matter_jurisdiction,
        published, ffl_cleared, ffl_evidence, updated_by_user_id, updated_at
    ) VALUES (
        NEW.tenant_id, NEW.matter_id,
        COALESCE(v_explicit_origin, 'US'),
        COALESCE(v_explicit_jur, 'US'),
        false, v_ffl_cleared, v_evidence, NEW.updated_by_user_id, NEW.updated_at
    )
    ON CONFLICT (tenant_id, matter_id) DO UPDATE SET
        origin_jurisdiction = COALESCE(v_explicit_origin, patent.matter_export_posture.origin_jurisdiction),
        matter_jurisdiction = COALESCE(v_explicit_jur, patent.matter_export_posture.matter_jurisdiction),
        ffl_cleared = EXCLUDED.ffl_cleared,
        ffl_evidence = patent.matter_export_posture.ffl_evidence || EXCLUDED.ffl_evidence,
        updated_by_user_id = EXCLUDED.updated_by_user_id,
        updated_at = GREATEST(patent.matter_export_posture.updated_at, EXCLUDED.updated_at);
    PERFORM set_config('app.syncing_gate', COALESCE(v_old_sync, ''), true);
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION patent.sync_compliance_gate_to_export_posture() FROM PUBLIC;

DROP TRIGGER IF EXISTS compliance_gates_sync_export_posture ON patent.compliance_gates;
CREATE TRIGGER compliance_gates_sync_export_posture
    AFTER INSERT OR UPDATE ON patent.compliance_gates
    FOR EACH ROW EXECUTE FUNCTION patent.sync_compliance_gate_to_export_posture();

-- International practitioner credentials on docketing tables
ALTER TABLE patent.docket_authority_actions
    ADD COLUMN IF NOT EXISTS international_credential_id uuid
        REFERENCES patent.international_practitioner_credentials (credential_id);
GRANT INSERT (international_credential_id) ON patent.docket_authority_actions TO patent_web;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conname = 'docket_authority_actions_verified_cred_check'
           AND conrelid = 'patent.docket_authority_actions'::regclass
    ) THEN
        ALTER TABLE patent.docket_authority_actions
            ADD CONSTRAINT docket_authority_actions_verified_cred_check
            CHECK (actor_mode <> 'verified_practitioner' OR num_nonnulls(verification_id, international_credential_id) >= 1);
    END IF;
END;
$$;

ALTER TABLE patent.missed_deadline_incidents
    ADD COLUMN IF NOT EXISTS international_credential_id uuid
        REFERENCES patent.international_practitioner_credentials (credential_id);
GRANT INSERT (international_credential_id) ON patent.missed_deadline_incidents TO patent_web;

DO $$
BEGIN
    IF NOT EXISTS (
        SELECT 1 FROM pg_constraint
         WHERE conname = 'missed_deadline_incidents_verified_cred_check'
           AND conrelid = 'patent.missed_deadline_incidents'::regclass
    ) THEN
        ALTER TABLE patent.missed_deadline_incidents
            ADD CONSTRAINT missed_deadline_incidents_verified_cred_check
            CHECK (declared_by_mode <> 'verified_practitioner' OR num_nonnulls(verification_id, international_credential_id) >= 1);
    END IF;
END;
$$;

-- New unified tables
CREATE TABLE IF NOT EXISTS patent.profile_package_artifacts (
    artifact_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    package_id uuid NOT NULL REFERENCES patent.profile_packages (package_id) ON DELETE CASCADE,
    filename text NOT NULL CHECK (char_length(btrim(filename)) BETWEEN 1 AND 255),
    content_type text NOT NULL CHECK (char_length(btrim(content_type)) BETWEEN 1 AND 200),
    byte_size integer NOT NULL CHECK (byte_size >= 0),
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    content_bytes bytea NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS profile_package_artifacts_pkg
    ON patent.profile_package_artifacts (tenant_id, matter_id, package_id);

CREATE TABLE IF NOT EXISTS patent.matter_upload_blobs (
    blob_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    upload_id uuid NOT NULL REFERENCES patent.matter_uploads (upload_id) ON DELETE CASCADE,
    ciphertext bytea NOT NULL,
    nonce bytea NOT NULL,
    auth_tag bytea NOT NULL,
    key_version integer NOT NULL DEFAULT 1 CHECK (key_version >= 1),
    extracted_text text,
    extraction_status text NOT NULL DEFAULT 'pending'
        CHECK (extraction_status IN ('pending', 'extracted', 'failed', 'skipped')),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS matter_upload_blobs_upload_unique
    ON patent.matter_upload_blobs (upload_id);

CREATE TABLE IF NOT EXISTS patent.matter_legacy_links (
    link_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    legacy_project_id text,
    legacy_job_id uuid,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (legacy_project_id IS NOT NULL OR legacy_job_id IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS matter_legacy_links_project_unique
    ON patent.matter_legacy_links (legacy_project_id)
    WHERE legacy_project_id IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS matter_legacy_links_job_unique
    ON patent.matter_legacy_links (legacy_job_id)
    WHERE legacy_job_id IS NOT NULL;

DO $$
DECLARE
    v_table text;
BEGIN
    FOREACH v_table IN ARRAY ARRAY[
        'profile_package_artifacts', 'matter_upload_blobs', 'matter_legacy_links'
    ] LOOP
        EXECUTE format('ALTER TABLE patent.%I ENABLE ROW LEVEL SECURITY', v_table);
        EXECUTE format('ALTER TABLE patent.%I FORCE ROW LEVEL SECURITY', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_access', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_select', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_insert', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_update', v_table);
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_delete', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR SELECT TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.has_matter_access(tenant_id, matter_id))
             )',
            v_table || '_select', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR INSERT TO PUBLIC
             WITH CHECK (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_insert', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR UPDATE TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )
             WITH CHECK (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_update', v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR DELETE TO PUBLIC
             USING (
                 (current_user IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                  AND tenant_id = patent.app_tenant_id())
                 OR (current_user NOT IN (''patent_worker'', ''drafting_worker'', ''dbos_worker'')
                     AND patent.can_write_matter(tenant_id, matter_id))
             )',
            v_table || '_delete', v_table
        );
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_ethical_wall_deny', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I AS RESTRICTIVE FOR ALL TO PUBLIC
             USING (
                current_user IN (''patent_schema'', ''patent_worker'', ''dbos_worker'', ''drafting_worker'')
                OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
             )
             WITH CHECK (
                current_user IN (''patent_schema'', ''patent_worker'', ''dbos_worker'', ''drafting_worker'')
                OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
             )',
            v_table || '_ethical_wall_deny', v_table
        );
        EXECUTE format('DROP POLICY IF EXISTS %I ON patent.%I', v_table || '_system_ops', v_table);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR ALL TO patent_schema
             USING (
                COALESCE(current_setting(''app.system_matter_purge'', true), '''') = ''on''
                OR COALESCE(current_setting(''app.system_matter_handoff'', true), '''') = ''on''
             )
             WITH CHECK (
                COALESCE(current_setting(''app.system_matter_purge'', true), '''') = ''on''
                OR COALESCE(current_setting(''app.system_matter_handoff'', true), '''') = ''on''
             )',
            v_table || '_system_ops', v_table
        );
    END LOOP;
END;
$$;

-- Make circular drawing_revisions <-> drawing_handoffs FKs DEFERRABLE so delete_matter handles Track B cleanly.
DO $$
DECLARE
    v_con record;
BEGIN
    SELECT conname INTO v_con
      FROM pg_constraint
     WHERE conrelid = 'patent.drawing_revisions'::regclass
       AND confrelid = 'patent.drawing_handoffs'::regclass
       AND contype = 'f'
     LIMIT 1;
    IF FOUND THEN
        EXECUTE format('ALTER TABLE patent.drawing_revisions DROP CONSTRAINT %I', v_con.conname);
    END IF;
    ALTER TABLE patent.drawing_revisions
        ADD CONSTRAINT drawing_revisions_source_handoff_fk
        FOREIGN KEY (source_handoff_id) REFERENCES patent.drawing_handoffs (handoff_id)
        DEFERRABLE INITIALLY IMMEDIATE;

    SELECT conname INTO v_con
      FROM pg_constraint
     WHERE conrelid = 'patent.drawing_handoffs'::regclass
       AND confrelid = 'patent.drawing_revisions'::regclass
       AND contype = 'f'
     LIMIT 1;
    IF FOUND THEN
        EXECUTE format('ALTER TABLE patent.drawing_handoffs DROP CONSTRAINT %I', v_con.conname);
    END IF;
    ALTER TABLE patent.drawing_handoffs
        ADD CONSTRAINT drawing_handoffs_source_revision_fk
        FOREIGN KEY (source_revision_id) REFERENCES patent.drawing_revisions (revision_id)
        DEFERRABLE INITIALLY IMMEDIATE;
END;
$$;

-- ---------------------------------------------------------------------------
-- (j) Fix append-only / immutability guards, decide_handoff('transfer'), delete_matter()
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION patent.deny_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_TABLE_SCHEMA = 'patent'
       AND current_user = 'patent_schema'
       AND TG_TABLE_NAME NOT IN (
           'audit_events', 'ethical_wall_blocks', 'break_glass_sessions', 'break_glass_approvals',
           'practitioner_verifications', 'practitioner_authority_actions', 'policy_acceptances',
           'client_authority_attestations', 'cross_border_disclosures', 'billing_configs',
           'gateway_pricing_configs', 'application_versions', 'usage_ledger',
           'compliance_bootstrap_acceptances', 'zdr_catalog_verifications',
           'eval_escaped_defects', 'eval_tier_results', 'eval_calibration_signoffs',
           'eval_spend_ledger', 'real_data_unlock_events', 'hosted_release_runs',
           'profile_verification_records', 'profile_ffl_locus_rows',
           'international_practitioner_credentials', 'docket_sweep_alert',
           'compliance_evidence_records', 'enterprise_gate_override_actions',
           'enterprise_governance_audit', 'subprocessor_reviews', 'legal_clause_acceptances',
           'siem_events', 'siem_dlq_alerts', 'siem_replays', 'byo_kms_audit',
           'private_link_inbound_requests'
       ) THEN
        IF TG_OP = 'DELETE' AND COALESCE(current_setting('app.system_matter_purge', true), '') = 'on' THEN
            IF TG_LEVEL = 'STATEMENT' THEN
                RETURN NULL;
            END IF;
            RETURN OLD;
        END IF;
        IF TG_OP = 'UPDATE' AND COALESCE(current_setting('app.system_matter_handoff', true), '') = 'on' THEN
            IF TG_LEVEL = 'STATEMENT' THEN
                RETURN NULL;
            END IF;
            RETURN NEW;
        END IF;
    END IF;
    RAISE EXCEPTION 'append_only_table' USING ERRCODE = '55000';
END;
$$;
REVOKE ALL ON FUNCTION patent.deny_mutation() FROM PUBLIC;

CREATE OR REPLACE FUNCTION patent.guard_claim_revision()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        IF current_user = 'patent_schema'
           AND COALESCE(current_setting('app.system_matter_purge', true), '') = 'on' THEN
            RETURN OLD;
        END IF;
        RAISE EXCEPTION 'claim_revision_immutable' USING ERRCODE = '55000';
    END IF;
    IF current_user = 'patent_schema'
       AND COALESCE(current_setting('app.system_matter_handoff', true), '') = 'on' THEN
        IF NEW.claim_tree IS DISTINCT FROM OLD.claim_tree
           OR NEW.canonical_json IS DISTINCT FROM OLD.canonical_json
           OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
           OR NEW.revision_number IS DISTINCT FROM OLD.revision_number
           OR NEW.parent_revision_id IS DISTINCT FROM OLD.parent_revision_id
           OR NEW.matter_id IS DISTINCT FROM OLD.matter_id THEN
            RAISE EXCEPTION 'claim_revision_content_immutable' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.is_frozen OR OLD.status = 'frozen' THEN
        RAISE EXCEPTION 'claim_revision_immutable' USING ERRCODE = '55000';
    END IF;
    IF NEW.claim_tree IS DISTINCT FROM OLD.claim_tree
       OR NEW.canonical_json IS DISTINCT FROM OLD.canonical_json
       OR NEW.content_hash IS DISTINCT FROM OLD.content_hash
       OR NEW.revision_number IS DISTINCT FROM OLD.revision_number
       OR NEW.parent_revision_id IS DISTINCT FROM OLD.parent_revision_id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.matter_id IS DISTINCT FROM OLD.matter_id THEN
        RAISE EXCEPTION 'claim_revision_content_immutable' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION patent.guard_claim_revision() FROM PUBLIC;

CREATE OR REPLACE FUNCTION patent.filing_packages_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
    IF current_user = 'patent_schema'
       AND COALESCE(current_setting('app.system_matter_handoff', true), '') = 'on' THEN
        IF NEW.package_id <> OLD.package_id
           OR NEW.matter_id <> OLD.matter_id
           OR NEW.manifest_sha256 <> OLD.manifest_sha256 THEN
            RAISE EXCEPTION 'filing_package_immutable' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.package_id <> OLD.package_id OR NEW.tenant_id <> OLD.tenant_id
       OR NEW.matter_id <> OLD.matter_id OR NEW.created_by_user_id <> OLD.created_by_user_id
       OR NEW.jurisdiction <> OLD.jurisdiction OR NEW.filing_kind <> OLD.filing_kind
       OR NEW.created_at <> OLD.created_at
       OR NEW.ir_revision IS DISTINCT FROM OLD.ir_revision
       OR NEW.ir_revision_hash <> OLD.ir_revision_hash
       OR NEW.parent_ir_revision IS DISTINCT FROM OLD.parent_ir_revision
       OR NEW.parent_ir_revision_hash IS DISTINCT FROM OLD.parent_ir_revision_hash
       OR NEW.adapter_version <> OLD.adapter_version OR NEW.rule_version <> OLD.rule_version
       OR NEW.fee_schedule_version <> OLD.fee_schedule_version
       OR NEW.gate_snapshot IS DISTINCT FROM OLD.gate_snapshot
       OR NEW.entity_snapshot IS DISTINCT FROM OLD.entity_snapshot
       OR NEW.manifest IS DISTINCT FROM OLD.manifest
       OR NEW.manifest_sha256 <> OLD.manifest_sha256
       OR NEW.deadline_schedule IS DISTINCT FROM OLD.deadline_schedule THEN
        RAISE EXCEPTION 'filing_package_immutable' USING ERRCODE = '55000';
    END IF;
    IF NEW.status <> OLD.status THEN
        IF NOT (
            (OLD.status = 'blocked' AND NEW.status = 'draft')
            OR (OLD.status = 'draft' AND NEW.status = 'ready_for_human_signature')
            OR (OLD.status = 'ready_for_human_signature' AND NEW.status = 'ready_for_human_filing')
            OR (OLD.status = 'ready_for_human_filing' AND NEW.status = 'filed')
            OR (OLD.status <> 'superseded' AND NEW.status = 'superseded')
        ) THEN
            RAISE EXCEPTION 'invalid_package_transition' USING ERRCODE = '55000';
        END IF;
        IF NEW.status = 'filed' AND (NEW.human_attested_by IS NULL OR NEW.human_attested_at IS NULL) THEN
            RAISE EXCEPTION 'human_attestation_required' USING ERRCODE = '55000';
        END IF;
        IF NEW.status = 'superseded' AND OLD.status = 'filed'
           AND NEW.human_attested_by IS NULL THEN
            NEW.human_attested_by := OLD.human_attested_by;
            NEW.human_attested_at := OLD.human_attested_at;
        END IF;
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION patent.filing_packages_guard() FROM PUBLIC;

CREATE OR REPLACE FUNCTION patent.word_addin_anchor_guard()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF current_user = 'patent_schema'
       AND COALESCE(current_setting('app.system_matter_handoff', true), '') = 'on' THEN
        IF NEW.anchor_tag IS DISTINCT FROM OLD.anchor_tag
           OR NEW.matter_id IS DISTINCT FROM OLD.matter_id
           OR NEW.kind IS DISTINCT FROM OLD.kind
           OR NEW.first_revision_id IS DISTINCT FROM OLD.first_revision_id THEN
            RAISE EXCEPTION 'anchor_identity_immutable' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;
    IF OLD.status IN ('deleted', 'merged') AND NEW.status = 'active' THEN
        RAISE EXCEPTION 'anchor_reuse_forbidden' USING ERRCODE = '23514';
    END IF;
    IF NEW.anchor_tag IS DISTINCT FROM OLD.anchor_tag
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.matter_id IS DISTINCT FROM OLD.matter_id
       OR NEW.kind IS DISTINCT FROM OLD.kind
       OR NEW.first_revision_id IS DISTINCT FROM OLD.first_revision_id THEN
        RAISE EXCEPTION 'anchor_identity_immutable' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION patent.word_addin_anchor_guard() FROM PUBLIC;

CREATE OR REPLACE FUNCTION patent.prevent_profile_handoff_content_mutation()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF current_user = 'patent_schema'
       AND COALESCE(current_setting('app.system_matter_handoff', true), '') = 'on' THEN
        IF NEW.handoff_id IS DISTINCT FROM OLD.handoff_id
           OR NEW.matter_id IS DISTINCT FROM OLD.matter_id
           OR NEW.translation_kit_sha256 IS DISTINCT FROM OLD.translation_kit_sha256 THEN
            RAISE EXCEPTION 'handoff_content_immutable' USING ERRCODE = '55000';
        END IF;
        RETURN NEW;
    END IF;
    IF NEW.handoff_id IS DISTINCT FROM OLD.handoff_id
       OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.matter_id IS DISTINCT FROM OLD.matter_id
       OR NEW.jurisdiction IS DISTINCT FROM OLD.jurisdiction
       OR NEW.profile_key IS DISTINCT FROM OLD.profile_key
       OR NEW.profile_version IS DISTINCT FROM OLD.profile_version
       OR NEW.local_agent_grant_id IS DISTINCT FROM OLD.local_agent_grant_id
       OR NEW.source_ir_revision_id IS DISTINCT FROM OLD.source_ir_revision_id
       OR NEW.source_ir_sha256 IS DISTINCT FROM OLD.source_ir_sha256
       OR NEW.source_language IS DISTINCT FROM OLD.source_language
       OR NEW.target_language IS DISTINCT FROM OLD.target_language
       OR NEW.route_kind IS DISTINCT FROM OLD.route_kind
       OR NEW.translation_kit IS DISTINCT FROM OLD.translation_kit
       OR NEW.translation_kit_sha256 IS DISTINCT FROM OLD.translation_kit_sha256
       OR NEW.reference_draft IS DISTINCT FROM OLD.reference_draft
       OR NEW.reference_draft_sha256 IS DISTINCT FROM OLD.reference_draft_sha256
       OR NEW.created_by_user_id IS DISTINCT FROM OLD.created_by_user_id
       OR NEW.created_at IS DISTINCT FROM OLD.created_at THEN
        RAISE EXCEPTION 'handoff_content_immutable' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION patent.prevent_profile_handoff_content_mutation() FROM PUBLIC;

CREATE OR REPLACE FUNCTION patent.enforce_deadline_pin_immutable()
RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF current_user = 'patent_schema'
       AND COALESCE(current_setting('app.system_matter_handoff', true), '') = 'on' THEN
        RETURN NEW;
    END IF;
    IF NEW.due_date IS DISTINCT FROM OLD.due_date
       OR NEW.due_at IS DISTINCT FROM OLD.due_at
       OR NEW.rule_pack_key IS DISTINCT FROM OLD.rule_pack_key
       OR NEW.rule_pack_version IS DISTINCT FROM OLD.rule_pack_version
       OR NEW.rule_key IS DISTINCT FROM OLD.rule_key
       OR NEW.rule_version IS DISTINCT FROM OLD.rule_version
       OR NEW.citation IS DISTINCT FROM OLD.citation
       OR NEW.application_id IS DISTINCT FROM OLD.application_id
       OR NEW.trigger_event_id IS DISTINCT FROM OLD.trigger_event_id
       OR NEW.deadline_kind IS DISTINCT FROM OLD.deadline_kind
       OR NEW.statutory IS DISTINCT FROM OLD.statutory
       OR NEW.office IS DISTINCT FROM OLD.office THEN
        RAISE EXCEPTION 'deadline_pin_immutable' USING ERRCODE = '55000';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION patent.enforce_deadline_pin_immutable() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.enforce_deadline_pin_immutable() TO patent_web, patent_worker;

CREATE OR REPLACE FUNCTION patent.decide_handoff(
    p_handoff uuid,
    p_decision text,
    p_reason text,
    p_now timestamptz
)
RETURNS TABLE (handoff_id uuid, status text, result_matter_id uuid, target_tenant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_source uuid := patent.app_tenant_id();
    v_caller text := patent.app_user_id();
    v_kind text;
    v_personal_owner text;
    v_handoff patent.matter_handoffs%ROWTYPE;
    v_title text;
    v_owner text;
    v_created_by text;
    v_derived uuid;
    v_created_at timestamptz;
    v_uploads jsonb;
    v_new_matter uuid;
    v_i integer;
    v_new_status text;
    v_reason text := COALESCE(NULLIF(btrim(COALESCE(p_reason, '')), ''), 'inventor approved handoff');
    v_old_system_member text := current_setting('app.system_matter_member_write', true);
    v_old_handoff text := current_setting('app.system_matter_handoff', true);
    v_table text;
    v_transfer_tables text[] := ARRAY[
        'matter_uploads', 'matter_upload_blobs', 'matter_legacy_links',
        'matter_dek_shares', 'matter_encrypted_records', 'matter_blobs', 'matter_lifecycle',
        'litigation_holds', 'litigation_hold_events', 'prior_art_review_queue',
        'workflow_commands', 'workflow_checkpoints', 'workflow_steps',
        'gateway_reservations', 'gateway_call_pauses',
        'compliance_gates', 'compliance_ffl_evidence', 'compliance_entity_proofs',
        'kg_revisions', 'kg_sources', 'kg_audit_events', 'kg_hypotheses',
        'kg_interview_sessions', 'kg_interview_turns', 'kg_coverage_gaps',
        'kg_spec_bindings', 'kg_export_state', 'claim_revisions', 'claim_elements',
        'claim_freeze_events', 'claim_revision_impacts', 'spec_slots',
        'as_filed_baselines', 'added_matter_resolutions', 'spec_revisions',
        'review_reports', 'review_finding_lifecycles', 'verification_runs',
        'verification_rounds', 'verification_waivers',
        'filing_packages', 'package_artifacts', 'package_lifecycle_events',
        'search_litigation_holds', 'matter_export_posture', 'ids_references',
        'ids_promotion_events', 'ids_submissions', 'ids_submission_items',
        'filing_package_artifacts', 'ids_foreign_counterparts', 'ephemeral_review_outputs',
        'ids_prior_art_review_queue',
        'word_addin_revisions', 'word_addin_revision_heads', 'word_addin_working_copies',
        'word_addin_sessions', 'word_addin_anchors', 'word_addin_snapshots',
        'word_addin_findings', 'word_addin_provenance', 'word_addin_comments',
        'word_addin_annotations', 'word_addin_verification_queue', 'word_addin_claim_revisions',
        'word_addin_revision_slots', 'word_addin_presence', 'word_addin_block_locks',
        'word_addin_rebase_events',
        'drawing_revisions', 'reference_numerals', 'drawing_handoffs',
        'drawing_illustrator_grants', 'illustrator_signoffs', 'drawing_approvals',
        'drawing_provenance_manifests', 'drawing_revision_seals',
        'profile_ir_snapshots', 'profile_route_selections', 'profile_claim_revisions',
        'profile_claim_variants', 'profile_claim_variant_approvals', 'profile_packages',
        'profile_package_events', 'profile_package_artifacts', 'profile_local_agent_grants',
        'profile_translation_handoffs', 'profile_handoff_events', 'profile_translation_uploads',
        'profile_translation_attestations', 'profile_ep_attestations',
        'profile_handoff_only_attestations',
        'patent_families', 'applications', 'docket_events', 'deadline_instances',
        'deadline_actions', 'internal_reminders', 'docket_authority_actions',
        'missed_deadline_incidents', 'incident_remediation_items', 'incident_resolutions',
        'late_filing_evidence', 'docket_workflow_commands', 'deadline_notification'
    ];
BEGIN
    IF v_source IS NULL OR v_caller IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_decision NOT IN ('transfer', 'copy') THEN
        RAISE EXCEPTION 'invalid_handoff_decision' USING ERRCODE = '22023';
    END IF;
    SELECT t.tenant_kind, t.personal_owner_user_id INTO v_kind, v_personal_owner
      FROM patent.tenants t WHERE t.tenant_id = v_source;
    IF v_kind IS DISTINCT FROM 'personal' OR v_personal_owner IS DISTINCT FROM v_caller THEN
        RAISE EXCEPTION 'mode_a_owner_required' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_handoff FROM patent.matter_handoffs h
     WHERE h.handoff_id = p_handoff AND h.tenant_id = v_source FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'handoff_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_handoff.status <> 'guest_granted' THEN
        RAISE EXCEPTION 'handoff_already_decided' USING ERRCODE = '55000';
    END IF;
    SELECT m.title, m.owner_user_id, m.created_by_user_id, m.derived_from_matter_id, m.created_at
      INTO v_title, v_owner, v_created_by, v_derived, v_created_at
      FROM patent.matters m
     WHERE m.matter_id = v_handoff.matter_id AND m.tenant_id = v_source;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;

    -- Block handoff while any litigation hold (023 or 026) is active.
    IF EXISTS (
        SELECT 1 FROM patent.litigation_holds lh
         WHERE lh.tenant_id = v_source AND lh.matter_id = v_handoff.matter_id AND lh.status = 'active'
    ) OR EXISTS (
        SELECT 1 FROM patent.search_litigation_holds sh
         WHERE sh.tenant_id = v_source AND sh.released_at IS NULL
           AND (sh.matter_id IS NULL OR sh.matter_id = v_handoff.matter_id)
    ) THEN
        RAISE EXCEPTION 'litigation_hold_active' USING ERRCODE = '55000';
    END IF;

    IF p_decision = 'transfer' THEN
        v_new_matter := v_handoff.matter_id;
        v_new_status := 'transferred';
        PERFORM set_config('app.system_matter_handoff', 'on', true);
        PERFORM set_config('app.system_matter_member_write', 'on', true);

        -- Transfer matter row in place (never delete, preserving all 023-031 FKs and artifacts).
        UPDATE patent.matters m
           SET tenant_id = v_handoff.target_tenant_id,
               owner_user_id = v_handoff.target_user_id,
               updated_at = p_now
         WHERE m.tenant_id = v_source AND m.matter_id = v_handoff.matter_id;

        -- Transfer all matter-scoped child tables in place.
        FOREACH v_table IN ARRAY v_transfer_tables LOOP
            EXECUTE format(
                'UPDATE patent.%I SET tenant_id = $1 WHERE tenant_id = $2 AND matter_id = $3',
                v_table
            ) USING v_handoff.target_tenant_id, v_source, v_handoff.matter_id;
        END LOOP;

        -- Revoke old source-tenant matter_members rows (preserving rows for word_addin_* member_id FKs).
        UPDATE patent.matter_members mm
           SET revoked_at = p_now,
               revoked_by_user_id = v_caller,
               revoke_reason = 'transferred'
         WHERE mm.tenant_id = v_source
           AND mm.matter_id = v_handoff.matter_id
           AND mm.revoked_at IS NULL;

        -- Grant new matter_lead in the target tenant.
        PERFORM set_config('app.tenant_id', v_handoff.target_tenant_id::text, true);
        PERFORM set_config('app.user_id', v_handoff.target_user_id, true);
        INSERT INTO patent.matter_members
            (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id,
             granted_by_user_id, created_at)
        VALUES (gen_random_uuid(), v_handoff.target_tenant_id, v_new_matter, v_handoff.target_user_id,
                'matter_lead', false, NULL, v_caller, p_now);

        PERFORM set_config('app.system_matter_member_write', COALESCE(v_old_system_member, ''), true);
        PERFORM set_config('app.system_matter_handoff', COALESCE(v_old_handoff, ''), true);
    ELSE
        SELECT COALESCE(jsonb_agg(jsonb_build_object(
                   'uploaded_by_user_id', mu.uploaded_by_user_id,
                   'filename', mu.filename,
                   'content_sha256', mu.content_sha256,
                   'byte_size', mu.byte_size,
                   'created_at', mu.created_at
               ) ORDER BY mu.created_at), '[]'::jsonb)
          INTO v_uploads
          FROM patent.matter_uploads mu
         WHERE mu.tenant_id = v_source AND mu.matter_id = v_handoff.matter_id;
        v_new_matter := gen_random_uuid();
        v_new_status := 'copied';
        PERFORM set_config('app.tenant_id', v_handoff.target_tenant_id::text, true);
        PERFORM set_config('app.user_id', v_handoff.target_user_id, true);
        INSERT INTO patent.matters
            (matter_id, tenant_id, title, owner_user_id, created_by_user_id, derived_from_matter_id, created_at, updated_at)
        VALUES (v_new_matter, v_handoff.target_tenant_id, v_title, v_handoff.target_user_id, v_created_by,
                v_handoff.matter_id, v_created_at, p_now);
        PERFORM set_config('app.system_matter_member_write', 'on', true);
        INSERT INTO patent.matter_members
            (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id,
             granted_by_user_id, created_at)
        VALUES (gen_random_uuid(), v_handoff.target_tenant_id, v_new_matter, v_handoff.target_user_id,
                'matter_lead', false, NULL, v_caller, p_now);
        PERFORM set_config('app.system_matter_member_write', COALESCE(v_old_system_member, ''), true);
        FOR v_i IN 0 .. jsonb_array_length(v_uploads) - 1
        LOOP
            INSERT INTO patent.matter_uploads
                (upload_id, tenant_id, matter_id, uploaded_by_user_id, filename, content_sha256, byte_size, created_at)
            VALUES (gen_random_uuid(), v_handoff.target_tenant_id, v_new_matter,
                    v_uploads->v_i->>'uploaded_by_user_id', v_uploads->v_i->>'filename',
                    v_uploads->v_i->>'content_sha256',
                    (v_uploads->v_i->>'byte_size')::integer, (v_uploads->v_i->>'created_at')::timestamptz);
        END LOOP;
    END IF;

    PERFORM set_config('app.tenant_id', v_handoff.target_tenant_id::text, true);
    PERFORM set_config('app.user_id', v_caller, true);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_handoff.target_tenant_id, v_new_matter, v_caller, 'matter_handoff_received',
            p_handoff::text, v_reason,
            jsonb_build_object('decision', p_decision, 'sourceTenantId', v_source,
                               'resultMatterId', v_new_matter), p_now);
    PERFORM set_config('app.tenant_id', v_source::text, true);
    PERFORM set_config('app.user_id', v_caller, true);
    UPDATE patent.matter_handoffs AS h
       SET status = v_new_status, result_matter_id = v_new_matter, decision_mode = p_decision,
           decision_reason = v_reason, decided_by_user_id = v_caller, decided_at = p_now
     WHERE h.handoff_id = p_handoff AND h.tenant_id = v_source;
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_source, v_handoff.matter_id, v_caller,
            CASE WHEN p_decision = 'transfer' THEN 'handoff_transferred' ELSE 'handoff_copied' END,
            p_handoff::text, v_reason,
            jsonb_build_object('decision', p_decision, 'targetTenantId', v_handoff.target_tenant_id,
                               'resultMatterId', v_new_matter, 'guestMemberId', v_handoff.guest_member_id), p_now);
    RETURN QUERY SELECT p_handoff, v_new_status, v_new_matter, v_handoff.target_tenant_id;
END;
$$;
REVOKE ALL ON FUNCTION patent.decide_handoff(uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.decide_handoff(uuid, text, text, timestamptz) TO patent_web;

CREATE OR REPLACE FUNCTION patent.delete_matter(p_matter uuid)
RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_allowed boolean := false;
    v_old_purge text := current_setting('app.system_matter_purge', true);
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
    v_exists boolean := false;
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = v_user AND tm.revoked_at IS NULL
           AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
    ) INTO v_allowed;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;

    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = v_tenant
    ) INTO v_exists;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
    IF NOT v_exists THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;

    -- Block deletion while any litigation hold (023 or 026) is active.
    IF EXISTS (
        SELECT 1 FROM patent.litigation_holds lh
         WHERE lh.tenant_id = v_tenant AND lh.matter_id = p_matter AND lh.status = 'active'
    ) OR EXISTS (
        SELECT 1 FROM patent.search_litigation_holds sh
         WHERE sh.tenant_id = v_tenant AND sh.released_at IS NULL
           AND (sh.matter_id IS NULL OR sh.matter_id = p_matter)
    ) THEN
        RAISE EXCEPTION 'litigation_hold_active' USING ERRCODE = '55000';
    END IF;

    -- Preserve open-incident guard before cascading child deletions.
    IF EXISTS (
        SELECT 1 FROM patent.missed_deadline_incidents mi
         WHERE mi.tenant_id = v_tenant AND mi.matter_id = p_matter
           AND NOT patent.missed_incident_resolved(mi.incident_id)
    ) THEN
        RAISE EXCEPTION 'matter_deletion_blocked_open_incident' USING ERRCODE = '55000';
    END IF;

    PERFORM set_config('app.system_matter_purge', 'on', true);

    -- 029 profile_* (non-cascading FKs to matters)
    DELETE FROM patent.profile_handoff_only_attestations WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_ep_attestations WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_translation_attestations WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_translation_uploads WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_handoff_events WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_translation_handoffs WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_local_agent_grants WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_package_artifacts WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_package_events WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_packages WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_claim_variant_approvals WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_claim_variants WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_claim_revisions WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_route_selections WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.profile_ir_snapshots WHERE tenant_id = v_tenant AND matter_id = p_matter;

    -- 028 drawings (defer circular handoff <-> revision FKs)
    SET CONSTRAINTS patent.drawing_revisions_source_handoff_fk, patent.drawing_handoffs_source_revision_fk DEFERRED;
    DELETE FROM patent.drawing_revision_seals WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.drawing_provenance_manifests WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.drawing_approvals WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.illustrator_signoffs WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.drawing_illustrator_grants WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.reference_numerals WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.drawing_handoffs WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.drawing_revisions WHERE tenant_id = v_tenant AND matter_id = p_matter;
    SET CONSTRAINTS patent.drawing_revisions_source_handoff_fk, patent.drawing_handoffs_source_revision_fk IMMEDIATE;

    -- 026 search/IDS patent.* tables (non-cascading FKs to matters)
    DELETE FROM patent.ids_prior_art_review_queue WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.ephemeral_review_outputs WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.ids_foreign_counterparts WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.filing_package_artifacts WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.ids_submission_items WHERE tenant_id = v_tenant AND matter_id = p_matter;
    UPDATE patent.ids_submissions SET parent_matter_id = NULL WHERE parent_matter_id = p_matter;
    DELETE FROM patent.ids_submissions WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.ids_promotion_events WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.ids_references WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.matter_export_posture WHERE tenant_id = v_tenant AND matter_id = p_matter;

    -- 025 packages (non-cascading FKs to matters)
    DELETE FROM patent.package_lifecycle_events WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.package_artifacts WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.filing_packages WHERE tenant_id = v_tenant AND matter_id = p_matter;

    -- 023 core matter tables (no FK cascade)
    DELETE FROM patent.compliance_entity_proofs WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.compliance_ffl_evidence WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.compliance_gates WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.gateway_call_pauses WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.gateway_reservations WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.workflow_steps WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.workflow_checkpoints WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.workflow_commands WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.prior_art_review_queue WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.litigation_hold_events WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.litigation_holds WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.matter_lifecycle WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.matter_blobs WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.matter_encrypted_records WHERE tenant_id = v_tenant AND matter_id = p_matter;
    DELETE FROM patent.matter_dek_shares WHERE tenant_id = v_tenant AND matter_id = p_matter;

    -- Clear self-referencing derived_from_matter_id pointers before delete.
    UPDATE patent.matters SET derived_from_matter_id = NULL WHERE derived_from_matter_id = p_matter;

    -- Cascades 022 (matter_members, matter_uploads), 024, 027, 030, and 031 tables.
    -- Fires matters_block_open_incident trigger and deny_docket_mutation() purge allowance.
    DELETE FROM patent.matters WHERE matter_id = p_matter AND tenant_id = v_tenant;

    PERFORM set_config('app.system_matter_purge', COALESCE(v_old_purge, ''), true);
END;
$$;
REVOKE ALL ON FUNCTION patent.delete_matter(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.delete_matter(uuid) TO patent_web;

-- ---------------------------------------------------------------------------
-- (k) Fix provision_identity(): fast-path SELECT, admin mapping, member_revoked, default entitlement
-- ---------------------------------------------------------------------------

CREATE OR REPLACE FUNCTION patent.provision_identity(
    p_user_id text,
    p_org_id text,
    p_org_role text,
    p_display_name text,
    p_now timestamptz
)
RETURNS TABLE (tenant_id uuid, tenant_kind text, workos_org_id text, org_role text, personal_owner_user_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_now timestamptz := COALESCE(p_now, clock_timestamp());
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_old_user text := current_setting('app.user_id', true);
    v_old_lookup text := current_setting('app.lookup_org_id', true);
    v_org_key text;
    v_tenant uuid;
    v_kind text;
    v_role text;
    v_owner text;
    v_existing_revoked timestamptz;
    v_requested_role text;
    v_normalized_role text;
    v_display text;
    v_is_personal boolean;
    v_default_plan text;
    v_config_version text;
BEGIN
    IF p_user_id IS NULL OR btrim(p_user_id) = '' THEN
        RAISE EXCEPTION 'invalid_user' USING ERRCODE = '22023';
    END IF;

    IF p_org_id IS NULL OR btrim(p_org_id) = '' OR btrim(p_org_id) = ('personal:' || p_user_id) THEN
        v_is_personal := true;
    ELSE
        IF left(btrim(p_org_id), 9) = 'personal:' THEN
            RAISE EXCEPTION 'personal_org_forbidden' USING ERRCODE = '42501';
        END IF;
        v_is_personal := false;
    END IF;
    v_org_key := CASE WHEN v_is_personal THEN 'personal:' || p_user_id ELSE btrim(p_org_id) END;
    v_normalized_role := CASE WHEN p_org_role = 'admin' THEN 'tenant_admin' ELSE p_org_role END;

    -- Fast-path read before acquiring advisory lock (avoids serializing normal logins/requests).
    PERFORM set_config('app.lookup_org_id', v_org_key, true);
    SELECT w.tenant_id INTO v_tenant
      FROM patent.workos_organizations w
     WHERE w.workos_org_id = v_org_key;
    IF v_tenant IS NOT NULL THEN
        PERFORM set_config('app.tenant_id', v_tenant::text, true);
        PERFORM set_config('app.user_id', p_user_id, true);
        SELECT t.tenant_kind, t.personal_owner_user_id
          INTO v_kind, v_owner
          FROM patent.tenants t WHERE t.tenant_id = v_tenant;
        IF v_kind = 'personal' AND v_owner IS DISTINCT FROM p_user_id THEN
            PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
            PERFORM set_config('app.user_id', COALESCE(v_old_user, ''), true);
            PERFORM set_config('app.lookup_org_id', COALESCE(v_old_lookup, ''), true);
            RAISE EXCEPTION 'personal_org_forbidden' USING ERRCODE = '42501';
        END IF;
        SELECT tm.org_role, tm.revoked_at
          INTO v_role, v_existing_revoked
          FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = p_user_id;
        IF FOUND THEN
            PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
            PERFORM set_config('app.user_id', COALESCE(v_old_user, ''), true);
            PERFORM set_config('app.lookup_org_id', COALESCE(v_old_lookup, ''), true);
            IF v_existing_revoked IS NOT NULL THEN
                RAISE EXCEPTION 'member_revoked' USING ERRCODE = '42501';
            END IF;
            IF v_kind IS NULL THEN
                RAISE EXCEPTION 'tenant_mapping_invalid' USING ERRCODE = '55000';
            END IF;
            RETURN QUERY SELECT v_tenant, v_kind, v_org_key, v_role, v_owner;
            RETURN;
        END IF;
    END IF;

    -- Slow path: serialize creation / new membership under advisory transaction lock.
    PERFORM pg_advisory_xact_lock(hashtext('patent.provision_identity'), hashtext(v_org_key));
    PERFORM set_config('app.lookup_org_id', v_org_key, true);

    SELECT w.tenant_id INTO v_tenant
      FROM patent.workos_organizations w
     WHERE w.workos_org_id = v_org_key;

    IF v_tenant IS NOT NULL THEN
        PERFORM set_config('app.tenant_id', v_tenant::text, true);
        PERFORM set_config('app.user_id', p_user_id, true);
        SELECT t.tenant_kind, t.personal_owner_user_id, t.display_name
          INTO v_kind, v_owner, v_display
          FROM patent.tenants t WHERE t.tenant_id = v_tenant;
        IF v_kind IS NULL THEN
            RAISE EXCEPTION 'tenant_mapping_invalid' USING ERRCODE = '55000';
        END IF;
        IF v_kind = 'personal' AND v_owner IS DISTINCT FROM p_user_id THEN
            RAISE EXCEPTION 'personal_org_forbidden' USING ERRCODE = '42501';
        END IF;
        SELECT tm.org_role, tm.revoked_at
          INTO v_role, v_existing_revoked
          FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = p_user_id;
        IF FOUND THEN
            IF v_existing_revoked IS NOT NULL THEN
                PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
                PERFORM set_config('app.user_id', COALESCE(v_old_user, ''), true);
                PERFORM set_config('app.lookup_org_id', COALESCE(v_old_lookup, ''), true);
                RAISE EXCEPTION 'member_revoked' USING ERRCODE = '42501';
            END IF;
        ELSE
            IF v_kind = 'personal' THEN
                RAISE EXCEPTION 'personal_org_forbidden' USING ERRCODE = '42501';
            END IF;
            v_requested_role := CASE WHEN v_normalized_role IN ('tenant_owner', 'tenant_admin', 'practitioner', 'searcher', 'member')
                                     THEN v_normalized_role ELSE 'member' END;
            INSERT INTO patent.tenant_members (tenant_id, user_id, org_role, created_at)
            VALUES (v_tenant, p_user_id, v_requested_role, v_now);
            v_role := v_requested_role;
        END IF;
    ELSE
        v_tenant := gen_random_uuid();
        v_kind := CASE WHEN v_is_personal THEN 'personal' ELSE 'firm' END;
        v_owner := CASE WHEN v_is_personal THEN p_user_id ELSE NULL END;
        v_display := COALESCE(NULLIF(btrim(p_display_name), ''),
                              CASE WHEN v_is_personal THEN 'Personal workspace' ELSE 'Firm workspace' END);
        IF v_is_personal THEN
            v_role := 'tenant_owner';
        ELSE
            v_role := CASE WHEN v_normalized_role IN ('tenant_owner', 'tenant_admin', 'practitioner', 'searcher', 'member')
                           THEN v_normalized_role ELSE 'tenant_owner' END;
        END IF;
        PERFORM set_config('app.tenant_id', v_tenant::text, true);
        PERFORM set_config('app.user_id', p_user_id, true);
        INSERT INTO patent.tenants (tenant_id, tenant_kind, display_name, personal_owner_user_id, created_by_user_id, created_at)
        VALUES (v_tenant, v_kind, v_display, v_owner, p_user_id, v_now);
        INSERT INTO patent.workos_organizations (workos_org_id, tenant_id, organization_name, created_at)
        VALUES (v_org_key, v_tenant, COALESCE(NULLIF(btrim(p_display_name), ''),
                                              CASE WHEN v_is_personal THEN 'Personal organization' ELSE 'Firm organization' END), v_now);
        INSERT INTO patent.tenant_members (tenant_id, user_id, org_role, created_at)
        VALUES (v_tenant, p_user_id, v_role, v_now);

        v_default_plan := CASE WHEN v_is_personal THEN 'solo_trial' ELSE 'firm_pilot' END;
        SELECT bc.version INTO v_config_version
          FROM patent.billing_configs bc
         WHERE bc.plan = v_default_plan AND bc.active AND bc.effective_at <= v_now
         ORDER BY bc.effective_at DESC, bc.version DESC
         LIMIT 1;
        IF v_config_version IS NULL THEN
            SELECT bc.version INTO v_config_version
              FROM patent.billing_configs bc
             WHERE bc.plan = v_default_plan AND bc.active
             ORDER BY bc.effective_at ASC, bc.version ASC
             LIMIT 1;
        END IF;
        IF v_config_version IS NOT NULL THEN
            INSERT INTO patent.tenant_entitlements (
                entitlement_id, tenant_id, plan, config_version, status,
                started_at, overrides, created_at, updated_at
            ) VALUES (
                gen_random_uuid(), v_tenant, v_default_plan, v_config_version, 'active',
                v_now, '{}'::jsonb, v_now, v_now
            );
        END IF;
    END IF;

    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    PERFORM set_config('app.user_id', COALESCE(v_old_user, ''), true);
    PERFORM set_config('app.lookup_org_id', COALESCE(v_old_lookup, ''), true);

    RETURN QUERY SELECT v_tenant, v_kind, v_org_key, v_role, v_owner;
END;
$$;
REVOKE ALL ON FUNCTION patent.provision_identity(text, text, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.provision_identity(text, text, text, text, timestamptz) TO patent_web;

-- ---------------------------------------------------------------------------
-- (h) Least-privilege worker grants across 023-031
--     Keep drafting_worker ZERO grants on search.* and search_worker ZERO on patent.*
-- ---------------------------------------------------------------------------

REVOKE ALL ON SCHEMA search FROM patent_web, patent_worker, drafting_worker;
REVOKE ALL ON SCHEMA patent FROM search_worker;
REVOKE ALL ON SCHEMA dbos FROM patent_web, patent_worker, drafting_worker, search_worker;

GRANT USAGE ON SCHEMA patent TO drafting_worker;

-- New 031 table grants
GRANT SELECT, INSERT ON patent.profile_package_artifacts TO patent_web, patent_worker, drafting_worker;
GRANT SELECT, INSERT, UPDATE ON patent.matter_upload_blobs TO patent_web, patent_worker, drafting_worker;
GRANT SELECT, INSERT, UPDATE ON patent.matter_legacy_links TO patent_web, patent_worker, drafting_worker;

-- patent_worker least-privilege additions across 026-029
GRANT SELECT ON
    patent.search_litigation_holds,
    patent.matter_export_posture,
    patent.ids_references,
    patent.ids_promotion_events,
    patent.ephemeral_review_outputs,
    patent.ids_prior_art_review_queue
TO patent_worker;
GRANT EXECUTE ON FUNCTION patent.complete_ephemeral_purge(uuid, jsonb, timestamptz) TO patent_worker;

GRANT SELECT ON
    patent.word_addin_revisions, patent.word_addin_revision_heads,
    patent.word_addin_working_copies, patent.word_addin_sessions,
    patent.word_addin_anchors, patent.word_addin_snapshots,
    patent.word_addin_findings, patent.word_addin_provenance,
    patent.word_addin_comments, patent.word_addin_annotations,
    patent.word_addin_verification_queue, patent.word_addin_claim_revisions,
    patent.word_addin_revision_slots, patent.word_addin_presence,
    patent.word_addin_block_locks, patent.word_addin_rebase_events
TO patent_worker;
GRANT UPDATE (verification_status) ON patent.word_addin_revisions TO patent_worker;
GRANT UPDATE (status) ON patent.word_addin_verification_queue TO patent_worker;
GRANT INSERT (finding_id, tenant_id, matter_id, revision_id, anchor_tag, rule_id, severity,
              message, status, waiver_action_id, created_at, updated_at)
   ON patent.word_addin_findings TO patent_worker;
GRANT UPDATE (status, waiver_action_id, updated_at) ON patent.word_addin_findings TO patent_worker;
GRANT INSERT (provenance_id, tenant_id, matter_id, revision_id, anchor_tag, source_ref,
              kg_node_id, quote, eligible, created_at)
   ON patent.word_addin_provenance TO patent_worker;

GRANT INSERT (package_id, tenant_id, matter_id, profile_key, profile_version, route_kind,
              language, status, handoff_id, handoff_mode, verification_id, ir_sha256, manifest,
              manifest_sha256, sealed_by_user_id, sealed_at, created_by_user_id, created_at)
   ON patent.profile_packages TO patent_worker;
GRANT INSERT (event_id, tenant_id, matter_id, package_id, event_type, actor_user_id, reason,
              details, created_at)
   ON patent.profile_package_events TO patent_worker;
GRANT INSERT (revision_id, tenant_id, matter_id, revision_number, track, source_handoff_id,
              derived_from_revision_id, sheet_number, sheet_count, template, profile,
              drawing_ir, ir_canonical, ir_sha256, svg, svg_sha256, pdfa, pdf_sha256,
              preflight, created_by_user_id, created_at)
   ON patent.drawing_revisions TO patent_worker, drafting_worker;
GRANT INSERT (numeral_id, tenant_id, matter_id, numeral, ref_id, bound_revision_id,
              kg_node_ids, claim_element_ids, paragraph_anchors, figure_ids,
              created_by_user_id, created_at)
   ON patent.reference_numerals TO patent_worker, drafting_worker;
GRANT INSERT (handoff_id, tenant_id, matter_id, source_revision_id, sheet_number, sheet_count,
              figure_label, template_svg, manifest, svg_sha256, manifest_sha256,
              created_by_user_id, created_at)
   ON patent.drawing_handoffs TO patent_worker, drafting_worker;

-- drafting_worker least-privilege grants (drafting, verification, packages, drawings,
-- word-addin queue, profile artifacts, docket outbox; ZERO grants on search.* or dbos.*).
GRANT SELECT ON
    patent.tenants, patent.tenant_members, patent.matters, patent.matter_members,
    patent.matter_uploads,
    patent.ethical_wall_blocks, patent.break_glass_sessions, patent.break_glass_approvals,
    patent.practitioner_verifications,
    patent.billing_configs, patent.gateway_pricing_configs, patent.application_versions,
    patent.tenant_entitlements, patent.usage_ledger, patent.org_monthly_ceilings,
    patent.matter_dek_shares, patent.matter_encrypted_records, patent.matter_blobs,
    patent.matter_lifecycle, patent.litigation_holds, patent.litigation_hold_events,
    patent.prior_art_review_queue, patent.workflow_commands, patent.workflow_checkpoints,
    patent.workflow_steps, patent.gateway_reservations, patent.gateway_call_pauses,
    patent.compliance_gates, patent.compliance_ffl_evidence, patent.compliance_entity_proofs,
    patent.kg_revisions, patent.kg_sources, patent.kg_audit_events, patent.kg_hypotheses,
    patent.kg_interview_sessions, patent.kg_interview_turns, patent.kg_coverage_gaps,
    patent.kg_spec_bindings, patent.kg_export_state, patent.claim_revisions,
    patent.claim_elements, patent.claim_freeze_events, patent.claim_revision_impacts,
    patent.spec_slots, patent.as_filed_baselines, patent.added_matter_resolutions,
    patent.spec_revisions, patent.review_reports, patent.review_finding_lifecycles,
    patent.verification_runs, patent.verification_rounds, patent.verification_waivers,
    patent.filing_packages, patent.package_artifacts, patent.package_lifecycle_events,
    patent.compliance_bootstrap_records, patent.compliance_bootstrap_acceptances,
    patent.zdr_catalog_verifications, patent.eval_fixture_registry,
    patent.eval_escaped_defects, patent.eval_tier_results, patent.eval_calibration_signoffs,
    patent.eval_spend_ledger, patent.release_gate_controls, patent.real_data_unlock_events,
    patent.hosted_release_runs,
    patent.search_litigation_holds, patent.matter_export_posture, patent.ids_references,
    patent.ids_promotion_events, patent.ephemeral_review_outputs,
    patent.ids_prior_art_review_queue,
    patent.word_addin_revisions, patent.word_addin_revision_heads,
    patent.word_addin_working_copies, patent.word_addin_sessions,
    patent.word_addin_anchors, patent.word_addin_snapshots,
    patent.word_addin_findings, patent.word_addin_provenance,
    patent.word_addin_comments, patent.word_addin_annotations,
    patent.word_addin_verification_queue, patent.word_addin_claim_revisions,
    patent.word_addin_revision_slots, patent.word_addin_presence,
    patent.word_addin_block_locks, patent.word_addin_rebase_events,
    patent.drawing_revisions, patent.reference_numerals, patent.drawing_handoffs,
    patent.drawing_illustrator_grants, patent.illustrator_signoffs,
    patent.drawing_approvals, patent.drawing_provenance_manifests,
    patent.drawing_revision_seals,
    patent.international_profiles, patent.profile_fee_schedules,
    patent.profile_verification_records, patent.profile_ffl_locus_rows,
    patent.international_practitioner_credentials, patent.profile_ir_snapshots,
    patent.profile_route_selections, patent.profile_claim_revisions,
    patent.profile_claim_variants, patent.profile_claim_variant_approvals,
    patent.profile_packages, patent.profile_package_events,
    patent.profile_local_agent_grants, patent.profile_translation_handoffs,
    patent.profile_handoff_events, patent.profile_translation_uploads,
    patent.profile_translation_attestations, patent.profile_ep_attestations,
    patent.profile_handoff_only_attestations,
    patent.deadline_rule_packs, patent.office_holidays, patent.legal_clause_matrices,
    patent.compliance_evidence_records, patent.compliance_evidence_drafts,
    patent.docket_workflow_commands, patent.deadline_notification
TO drafting_worker;

GRANT INSERT ON
    patent.usage_ledger, patent.prior_art_review_queue,
    patent.kg_revisions, patent.kg_sources, patent.kg_audit_events, patent.kg_hypotheses,
    patent.kg_interview_sessions, patent.kg_interview_turns, patent.kg_coverage_gaps,
    patent.kg_spec_bindings, patent.kg_export_state, patent.claim_revisions,
    patent.claim_elements, patent.claim_freeze_events, patent.claim_revision_impacts,
    patent.spec_slots, patent.as_filed_baselines, patent.added_matter_resolutions,
    patent.spec_revisions, patent.review_reports, patent.review_finding_lifecycles,
    patent.verification_runs, patent.verification_rounds, patent.verification_waivers
TO drafting_worker;

GRANT INSERT, UPDATE ON
    patent.matter_dek_shares, patent.matter_encrypted_records, patent.matter_blobs,
    patent.matter_lifecycle, patent.workflow_commands, patent.workflow_checkpoints,
    patent.workflow_steps, patent.gateway_reservations, patent.gateway_call_pauses
TO drafting_worker;

GRANT UPDATE ON
    patent.kg_hypotheses, patent.kg_interview_sessions, patent.kg_interview_turns,
    patent.kg_coverage_gaps, patent.kg_spec_bindings, patent.kg_export_state,
    patent.spec_slots, patent.review_finding_lifecycles, patent.verification_runs,
    patent.claim_revisions
TO drafting_worker;

GRANT INSERT (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
   ON patent.audit_events TO drafting_worker;

GRANT INSERT (package_id, tenant_id, matter_id, created_by_user_id, jurisdiction, filing_kind,
              status, status_changed_at, created_at, updated_at, ir_revision, ir_revision_hash,
              parent_ir_revision, parent_ir_revision_hash, adapter_version, rule_version,
              fee_schedule_version, gate_snapshot, entity_snapshot, manifest, manifest_sha256,
              deadline_schedule)
   ON patent.filing_packages TO drafting_worker;
GRANT UPDATE (status, status_changed_at, updated_at, superseded_by, invalidation_reason,
              human_attested_by, human_attested_at)
   ON patent.filing_packages TO drafting_worker;
GRANT INSERT (artifact_id, package_id, tenant_id, matter_id, name, artifact_kind, mime_type,
              content, content_sha256, byte_size, created_at)
   ON patent.package_artifacts TO drafting_worker;
GRANT INSERT (event_id, package_id, tenant_id, matter_id, from_status, to_status,
              actor_user_id, reason, details, created_at)
   ON patent.package_lifecycle_events TO drafting_worker;

GRANT UPDATE (verification_status) ON patent.word_addin_revisions TO drafting_worker;
GRANT UPDATE (status) ON patent.word_addin_verification_queue TO drafting_worker;
GRANT INSERT (finding_id, tenant_id, matter_id, revision_id, anchor_tag, rule_id, severity,
              message, status, waiver_action_id, created_at, updated_at)
   ON patent.word_addin_findings TO drafting_worker;
GRANT UPDATE (status, waiver_action_id, updated_at) ON patent.word_addin_findings TO drafting_worker;
GRANT INSERT (provenance_id, tenant_id, matter_id, revision_id, anchor_tag, source_ref,
              kg_node_id, quote, eligible, created_at)
   ON patent.word_addin_provenance TO drafting_worker;

GRANT INSERT (package_id, tenant_id, matter_id, profile_key, profile_version, route_kind,
              language, status, handoff_id, handoff_mode, verification_id, ir_sha256, manifest,
              manifest_sha256, sealed_by_user_id, sealed_at, created_by_user_id, created_at)
   ON patent.profile_packages TO drafting_worker;
GRANT INSERT (event_id, tenant_id, matter_id, package_id, event_type, actor_user_id, reason,
              details, created_at)
   ON patent.profile_package_events TO drafting_worker;

GRANT INSERT (command_id, tenant_id, matter_id, command_key, command_type, payload, status,
              attempts, available_at, created_at, updated_at)
   ON patent.docket_workflow_commands TO drafting_worker;
GRANT UPDATE (status, attempts, lease_token, lease_until, available_at, last_error_code, updated_at)
   ON patent.docket_workflow_commands TO drafting_worker;
GRANT INSERT (notification_id, tenant_id, matter_id, application_id, deadline_instance_id,
              channel, recipient_role, recipient_user_id, recipient_email, bucket, alert_type,
              template_code, opaque_link_token, payload, include_ics, status, scheduled_for,
              digest_bucket_date, attempts, dedupe_key, created_at, updated_at)
   ON patent.deadline_notification TO drafting_worker;
GRANT UPDATE (status, attempts, sent_at, last_error_code, updated_at, recipient_email)
   ON patent.deadline_notification TO drafting_worker;

GRANT USAGE, SELECT ON SEQUENCE
    patent.kg_revisions_created_seq_seq,
    patent.spec_revisions_created_seq_seq,
    patent.review_reports_created_seq_seq
TO drafting_worker;

GRANT EXECUTE ON FUNCTION patent.app_tenant_id() TO patent_web, patent_worker, drafting_worker;
GRANT EXECUTE ON FUNCTION patent.app_user_id() TO patent_web, patent_worker, drafting_worker;
GRANT EXECUTE ON FUNCTION patent.request_now() TO patent_web, patent_worker, drafting_worker, patent_wall_eval;
REVOKE ALL ON FUNCTION patent.app_tenant_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.app_user_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.request_now() FROM PUBLIC;
REVOKE ALL ON FUNCTION search.app_tenant_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION search.app_actor_id() FROM PUBLIC;
REVOKE ALL ON FUNCTION search.app_scope() FROM PUBLIC;
GRANT EXECUTE ON FUNCTION search.app_tenant_id() TO search_worker;
GRANT EXECUTE ON FUNCTION search.app_actor_id() TO search_worker;
GRANT EXECUTE ON FUNCTION search.app_scope() TO search_worker;
GRANT EXECUTE ON FUNCTION patent.ethical_wall_denied(uuid, uuid, text) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.record_matter_audit(uuid, uuid, text, text, text, text, jsonb, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.get_workflow_command(uuid) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.get_workflow_checkpoint(uuid) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.workflow_drain_status(text) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.claim_workflow_command(text, text, integer, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.transition_workflow_command(uuid, uuid, text, jsonb, timestamptz, text, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.delay_workflow_command(uuid, timestamptz, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.cancel_workflow_command(uuid, text, text, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.requeue_workflow_command(uuid, text, text, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.record_soft_tier_waiver(uuid, uuid, text, text, text, text, jsonb, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.is_verified_practitioner(uuid, text, text, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.invalidate_stale_filing_packages(uuid, jsonb, jsonb, jsonb, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.canonical_json(jsonb) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.drawing_internal_member(uuid, uuid) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.register_eval_fixture(text, text, text, text, jsonb, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.transition_eval_fixture(text, text, jsonb, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.record_escaped_defect(text, text, text, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.record_eval_tier_result(text, text, text, text, integer, jsonb, integer, timestamptz, timestamptz, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.record_eval_signoff(text, text, text, text, text, text, text, text, text, timestamptz, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.reserve_eval_spend(text, text, text, uuid, integer, boolean, timestamptz) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.record_hosted_release_run(text, text, text, timestamptz, timestamptz, timestamptz, jsonb, text) TO drafting_worker;
GRANT EXECUTE ON FUNCTION patent.complete_ephemeral_purge(uuid, jsonb, timestamptz) TO drafting_worker;

-- ---------------------------------------------------------------------------
-- (l) Real catalog-ready ZDR model pricing config & production contact email
--     Preserve append-only gateway-us-zdr-v1 for historical reservations and legacy tests;
--     runtime selection in worker/patent_worker/gateway.py:583 orders by
--     effective_at DESC, created_at DESC, version DESC LIMIT 1, resolving gateway-us-zdr-v2.
-- ---------------------------------------------------------------------------

INSERT INTO patent.gateway_pricing_configs (version, config, effective_at, active, created_at)
VALUES (
    'gateway-us-zdr-v2',
    '{
      "currency":"USD",
      "tiers":["lean","heavy"],
      "caps":{
        "lean":{"costUsd":1.50,"tokens":1200000,"requests":24},
        "heavy":{"costUsd":7.50,"tokens":2000000,"requests":40}
      },
      "stageBudgets":{
        "lean":{
          "extract":{"costUsd":0.08,"tokens":100000,"requests":3},
          "interview_draft":{"costUsd":0.90,"tokens":600000,"requests":10},
          "trajectory_guard":{"costUsd":0.04,"tokens":120000,"requests":4},
          "verification":{"costUsd":0.48,"tokens":380000,"requests":7}
        },
        "heavy":{
          "extract":{"costUsd":0.40,"tokens":150000,"requests":3},
          "interview_draft":{"costUsd":3.20,"tokens":900000,"requests":12},
          "trajectory_guard":{"costUsd":0.50,"tokens":250000,"requests":6},
          "verification":{"costUsd":3.40,"tokens":700000,"requests":19}
        }
      },
      "regionalHostingSurchargeRatio":0.05,
      "perRequestFeesUsd":{"zdr":0.00010,"regionPinning":0.00010},
      "inputCeilings":{"extract":90000,"interview_draft":200000,"trajectory_guard":90000,"structured_verify":250000,"reasoned_verify":250000},
      "models":{
        "anthropic/claude-haiku-4.5":{
          "inputPerMillion":1.00,"outputPerMillion":5.00,"cacheReadPerMillion":0.10,"cacheWritePerMillion":1.25,
          "providerAllowlist":["anthropic","vertexAnthropic","bedrock"]
        },
        "anthropic/claude-sonnet-4.5":{
          "inputPerMillion":3.00,"outputPerMillion":15.00,"cacheReadPerMillion":0.30,"cacheWritePerMillion":3.75,
          "providerAllowlist":["anthropic","vertexAnthropic","bedrock"]
        },
        "anthropic/claude-opus-4.5":{
          "inputPerMillion":5.00,"outputPerMillion":25.00,"cacheReadPerMillion":0.50,"cacheWritePerMillion":6.25,
          "providerAllowlist":["anthropic","vertexAnthropic","bedrock"]
        },
        "openai/gpt-4.1-mini":{
          "inputPerMillion":0.40,"outputPerMillion":1.60,"cacheReadPerMillion":0.10,"cacheWritePerMillion":0.40,
          "providerAllowlist":["openai"]
        },
        "openai/gpt-4.1":{
          "inputPerMillion":2.00,"outputPerMillion":8.00,"cacheReadPerMillion":0.50,"cacheWritePerMillion":2.00,
          "providerAllowlist":["openai"]
        }
      }
    }'::jsonb,
    '2026-06-01T00:00:00Z',
    true,
    '2026-06-01T00:00:00Z'
)
ON CONFLICT (version) DO NOTHING;

UPDATE patent.compliance_bootstrap_records
   SET summary = replace(summary, 'security@patent-studio.example', 'contact@patentxts.online'),
       content = replace(content::text, 'security@patent-studio.example', 'contact@patentxts.online')::jsonb
 WHERE summary LIKE '%security@patent-studio.example%'
    OR content::text LIKE '%security@patent-studio.example%';

INSERT INTO patent.application_versions (application_version, git_sha, created_by_user_id, created_at)
VALUES ('patent-worker-v1', 'unified-platform', 'patent_schema', '2026-06-01T00:00:00Z')
ON CONFLICT (application_version) DO NOTHING;

COMMIT;
