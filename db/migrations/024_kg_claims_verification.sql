-- G2: provenance-gated Disclosure KG & interview, fee-aware Claim Tree &
-- Claim Freeze, grounded slot drafting / L1 / As-Filed Baseline / canonical
-- review report, and Layer 2 cross-family two-judge verification (tickets
-- #52-#55). Apply as patent_schema after 022_dual_mode_tenancy.sql.
BEGIN;

-- Matter-scoped access helper for all G2 tables. It relies on the existing
-- app.tenant_id / app.user_id transaction-local GUCs and the existing
-- matter_members RLS visibility (a caller can only see their own rows).
CREATE FUNCTION patent.g2_matter_access(p_tenant uuid, p_matter uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT p_tenant IS NOT NULL AND p_matter IS NOT NULL
       AND p_tenant = patent.app_tenant_id()
       AND EXISTS (
           SELECT 1 FROM patent.matter_members mm
            WHERE mm.tenant_id = p_tenant AND mm.matter_id = p_matter
              AND mm.revoked_at IS NULL
              AND mm.user_id = patent.app_user_id()
       );
$$;

-- ---------------------------------------------------------------------------
-- #52 Disclosure KG, immutable sources, quarantined hypotheses, audit,
-- interview sessions/gaps and KG edit invalidation bindings.
-- ---------------------------------------------------------------------------
CREATE TABLE patent.kg_revisions (
    revision_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_seq bigserial NOT NULL,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    parent_revision_id uuid REFERENCES patent.kg_revisions (revision_id),
    schema_version text NOT NULL DEFAULT 'disclosure-kg-v1' CHECK (schema_version = 'disclosure-kg-v1'),
    document jsonb NOT NULL CHECK (jsonb_typeof(document) = 'object'),
    canonical_json text NOT NULL,
    revision_hash text NOT NULL CHECK (revision_hash ~ '^[0-9a-f]{64}$'),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, revision_hash)
);
CREATE INDEX kg_revisions_matter_created ON patent.kg_revisions (tenant_id, matter_id, created_at DESC);

CREATE TABLE patent.kg_sources (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    source_id text NOT NULL CHECK (source_id ~ '^SRC[0-9]{4}$'),
    kind text NOT NULL CHECK (kind IN ('text', 'drawing')),
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    content_text text,
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, matter_id, source_id)
);

CREATE TABLE patent.kg_audit_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid REFERENCES patent.kg_revisions (revision_id),
    event_type text NOT NULL CHECK (char_length(btrim(event_type)) BETWEEN 1 AND 80),
    subject_id text,
    actor_user_id text NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.kg_hypotheses (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    hypothesis_id text NOT NULL CHECK (hypothesis_id ~ '^HYP[0-9]{4}$'),
    payload jsonb NOT NULL CHECK (jsonb_typeof(payload) = 'object'),
    status text NOT NULL CHECK (status IN ('pending', 'accepted', 'edited', 'rejected')),
    decision_reason text,
    decided_by_user_id text,
    decided_at timestamptz,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, matter_id, hypothesis_id)
);

CREATE TABLE patent.kg_interview_sessions (
    session_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    kg_revision_id uuid REFERENCES patent.kg_revisions (revision_id),
    status text NOT NULL CHECK (status IN ('collecting', 'awaiting_human', 'ready_to_advance', 'advanced')),
    turn integer NOT NULL DEFAULT 0 CHECK (turn >= 0),
    question_budget integer NOT NULL DEFAULT 3 CHECK (question_budget BETWEEN 1 AND 8),
    pending_questions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(pending_questions) = 'array'),
    pending_cards jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(pending_cards) = 'array'),
    answers jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(answers) = 'array'),
    confirmed_by_user_id text,
    confirmed_at timestamptz,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE TABLE patent.kg_interview_turns (
    turn_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    session_id uuid NOT NULL REFERENCES patent.kg_interview_sessions (session_id) ON DELETE CASCADE,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    turn_seq integer NOT NULL CHECK (turn_seq >= 1),
    status text NOT NULL CHECK (status IN ('awaiting_human', 'completed')),
    questions jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(questions) = 'array'),
    cards jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(cards) = 'array'),
    response jsonb,
    created_at timestamptz NOT NULL,
    completed_at timestamptz,
    UNIQUE (session_id, turn_seq)
);

CREATE TABLE patent.kg_coverage_gaps (
    gap_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    session_id uuid REFERENCES patent.kg_interview_sessions (session_id) ON DELETE CASCADE,
    checklist_key text NOT NULL CHECK (char_length(btrim(checklist_key)) BETWEEN 1 AND 80),
    description text NOT NULL CHECK (char_length(btrim(description)) BETWEEN 1 AND 1000),
    status text NOT NULL CHECK (status IN ('open', 'waived', 'closed')),
    dependent_slots text[] NOT NULL DEFAULT '{}',
    waived_by_user_id text,
    waiver_reason text,
    waived_at timestamptz,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE TABLE patent.kg_spec_bindings (
    binding_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    slot_id text NOT NULL,
    claim_element_id text NOT NULL DEFAULT '',
    kg_revision_id uuid REFERENCES patent.kg_revisions (revision_id),
    kg_node_ids text[] NOT NULL DEFAULT '{}',
    evidence_fingerprint text NOT NULL CHECK (evidence_fingerprint ~ '^[0-9a-f]{64}$'),
    status text NOT NULL CHECK (status IN ('fresh', 'stale')),
    stale_reason text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, slot_id, claim_element_id)
);

CREATE TABLE patent.kg_export_state (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    current_revision_id uuid REFERENCES patent.kg_revisions (revision_id),
    export_blocked boolean NOT NULL DEFAULT true,
    block_reasons jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(block_reasons) = 'array'),
    eligible_link_count integer NOT NULL DEFAULT 0 CHECK (eligible_link_count >= 0),
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, matter_id)
);

-- ---------------------------------------------------------------------------
-- #53 Fee-aware Claim Tree, immutable Claim Revisions, freeze audit and
-- selective post-freeze slot impacts.
-- ---------------------------------------------------------------------------
CREATE TABLE patent.claim_revisions (
    revision_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_number integer NOT NULL CHECK (revision_number >= 1),
    parent_revision_id uuid REFERENCES patent.claim_revisions (revision_id),
    claim_tree jsonb NOT NULL CHECK (jsonb_typeof(claim_tree) = 'object'),
    canonical_json text NOT NULL,
    content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    status text NOT NULL CHECK (status IN ('draft', 'frozen', 'superseded', 'blocked')),
    is_frozen boolean NOT NULL DEFAULT false,
    frozen_by_user_id text,
    frozen_at timestamptz,
    fee_acknowledgment jsonb,
    freeze_report jsonb,
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, revision_number)
);
CREATE INDEX claim_revisions_matter_created ON patent.claim_revisions (tenant_id, matter_id, revision_number DESC);

CREATE TABLE patent.claim_elements (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.claim_revisions (revision_id),
    element_id text NOT NULL CHECK (element_id ~ '^C[0-9]+\.E[0-9]+$'),
    claim_id text NOT NULL CHECK (claim_id ~ '^C[0-9]+$'),
    text text NOT NULL,
    start_offset integer NOT NULL CHECK (start_offset >= 0),
    end_offset integer NOT NULL CHECK (end_offset > start_offset),
    kg_node_ids text[] NOT NULL DEFAULT '{}',
    eligible_link_count integer NOT NULL DEFAULT 0 CHECK (eligible_link_count >= 0),
    created_at timestamptz NOT NULL,
    PRIMARY KEY (revision_id, element_id)
);

CREATE TABLE patent.claim_freeze_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.claim_revisions (revision_id),
    frozen_by_user_id text NOT NULL,
    content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    freeze_report jsonb NOT NULL CHECK (jsonb_typeof(freeze_report) = 'object'),
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.claim_revision_impacts (
    impact_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    from_revision_id uuid NOT NULL REFERENCES patent.claim_revisions (revision_id),
    to_revision_id uuid NOT NULL REFERENCES patent.claim_revisions (revision_id),
    slot_id text NOT NULL,
    impacted boolean NOT NULL,
    reason text NOT NULL,
    created_at timestamptz NOT NULL
);

-- Specification slots shared by claim-freeze impact and slot drafting/verification.
CREATE TABLE patent.spec_slots (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    slot_id text NOT NULL,
    claim_revision_id uuid REFERENCES patent.claim_revisions (revision_id),
    kind text NOT NULL CHECK (kind IN ('background', 'drawings', 'details', 'summary', 'abstract')),
    heading text NOT NULL,
    status text NOT NULL CHECK (status IN ('pending', 'drafted', 'accepted', 'needs_redraft', 'needs_reverify', 'blocked_stale')),
    content jsonb,
    content_hash text,
    updated_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, matter_id, slot_id)
);

-- ---------------------------------------------------------------------------
-- #54 As-Filed Baseline, spec revisions, canonical review reports, finding
-- lifecycles and #55 verification runs/rounds/waivers.
-- ---------------------------------------------------------------------------
CREATE TABLE patent.as_filed_baselines (
    baseline_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    kind text NOT NULL CHECK (kind IN ('provisional', 'priority')),
    ir jsonb NOT NULL CHECK (jsonb_typeof(ir) = 'object'),
    canonical_json text NOT NULL,
    sha256 text NOT NULL CHECK (sha256 ~ '^[0-9a-f]{64}$'),
    priority_claiming boolean NOT NULL DEFAULT false,
    sealed_by_user_id text NOT NULL,
    sealed_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, sha256)
);

CREATE TABLE patent.added_matter_resolutions (
    resolution_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    baseline_id uuid NOT NULL REFERENCES patent.as_filed_baselines (baseline_id),
    draft_hash text NOT NULL CHECK (draft_hash ~ '^[0-9a-f]{64}$'),
    decision text NOT NULL CHECK (decision IN ('narrowed', 'removed', 'non_priority_new_matter')),
    practitioner_user_id text NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.spec_revisions (
    spec_revision_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_seq bigserial NOT NULL,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    claim_revision_id uuid NOT NULL REFERENCES patent.claim_revisions (revision_id),
    parent_spec_revision_id uuid REFERENCES patent.spec_revisions (spec_revision_id),
    assembly jsonb NOT NULL CHECK (jsonb_typeof(assembly) = 'object'),
    canonical_json text NOT NULL,
    content_hash text NOT NULL CHECK (content_hash ~ '^[0-9a-f]{64}$'),
    baseline_id uuid REFERENCES patent.as_filed_baselines (baseline_id),
    status text NOT NULL CHECK (status IN ('draft', 'accepted', 'blocked')),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.review_reports (
    report_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    created_seq bigserial NOT NULL,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    run_id uuid,
    report_version text NOT NULL DEFAULT 'review-report-v1' CHECK (report_version = 'review-report-v1'),
    stage text NOT NULL CHECK (stage IN (
        'INTAKE', 'DISCLOSURE_KG', 'INTERVIEW', 'CLAIM_TREE', 'CLAIM_FREEZE',
        'SLOT_DRAFTING', 'LAYER1_CHECKS', 'LAYER2_JUDGES', 'FIX_LOOP',
        'AS_FILED_AUDIT', 'EXPORT', 'COMPLETE'
    )),
    verdict text NOT NULL CHECK (verdict IN ('PASS', 'BLOCKED', 'AWAITING_HUMAN', 'WARN')),
    report jsonb NOT NULL CHECK (jsonb_typeof(report) = 'object'),
    canonical_json text NOT NULL,
    report_hash text NOT NULL CHECK (report_hash ~ '^[0-9a-f]{64}$'),
    blocked boolean NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.review_finding_lifecycles (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    run_id uuid NOT NULL,
    signature_key text NOT NULL,
    rule_id text NOT NULL,
    target_id text NOT NULL,
    code text NOT NULL,
    status text NOT NULL CHECK (status IN ('open', 'resolved', 'waived', 'stale')),
    first_seen_round integer NOT NULL CHECK (first_seen_round >= 1),
    last_seen_round integer NOT NULL CHECK (last_seen_round >= 1),
    resolved_round integer,
    waiver_id uuid,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, matter_id, run_id, signature_key)
);

CREATE TABLE patent.verification_runs (
    run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    claim_revision_id uuid NOT NULL REFERENCES patent.claim_revisions (revision_id),
    spec_revision_id uuid REFERENCES patent.spec_revisions (spec_revision_id),
    baseline_id uuid REFERENCES patent.as_filed_baselines (baseline_id),
    drafter_family text NOT NULL CHECK (char_length(btrim(drafter_family)) BETWEEN 1 AND 80),
    rubric_version text NOT NULL CHECK (char_length(btrim(rubric_version)) BETWEEN 1 AND 80),
    status text NOT NULL CHECK (status IN ('in_progress', 'passed', 'blocked', 'awaiting_human')),
    current_round integer NOT NULL DEFAULT 0 CHECK (current_round BETWEEN 0 AND 3),
    max_rounds integer NOT NULL DEFAULT 3 CHECK (max_rounds = 3),
    cost_used numeric(12, 4) NOT NULL DEFAULT 0 CHECK (cost_used >= 0),
    cost_cap numeric(12, 4) NOT NULL CHECK (cost_cap >= 0),
    escalation_code text,
    report_id uuid REFERENCES patent.review_reports (report_id),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE TABLE patent.verification_rounds (
    round_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    run_id uuid NOT NULL REFERENCES patent.verification_runs (run_id) ON DELETE CASCADE,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    round_no integer NOT NULL CHECK (round_no BETWEEN 1 AND 3),
    l1_report jsonb,
    l2_report jsonb,
    judge_records jsonb NOT NULL DEFAULT '[]'::jsonb,
    fix_tasks jsonb NOT NULL DEFAULT '[]'::jsonb,
    spec_hash text NOT NULL CHECK (spec_hash ~ '^[0-9a-f]{64}$'),
    verdict text NOT NULL CHECK (verdict IN ('PASS', 'BLOCKED', 'AWAITING_HUMAN', 'WARN')),
    created_at timestamptz NOT NULL,
    UNIQUE (run_id, round_no)
);

CREATE TABLE patent.verification_waivers (
    waiver_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    run_id uuid REFERENCES patent.verification_runs (run_id) ON DELETE CASCADE,
    axis text NOT NULL CHECK (axis IN ('detectability', 'eligibility_101_3k')),
    tier text NOT NULL CHECK (tier IN ('detectability_soft', 'eligibility_101_3k_soft')),
    mode text NOT NULL CHECK (mode IN ('A', 'B')),
    actor_user_id text NOT NULL,
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('US', 'IN')),
    verified_practitioner boolean NOT NULL,
    authority_action_id uuid REFERENCES patent.practitioner_authority_actions (action_id),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
    created_at timestamptz NOT NULL,
    CHECK (tier = CASE axis WHEN 'detectability' THEN 'detectability_soft' ELSE 'eligibility_101_3k_soft' END)
);

-- ---------------------------------------------------------------------------
-- Immutability guard triggers.
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'kg_revisions', 'kg_sources', 'kg_audit_events', 'claim_elements',
        'claim_freeze_events', 'claim_revision_impacts', 'as_filed_baselines',
        'added_matter_resolutions', 'spec_revisions', 'review_reports',
        'verification_rounds', 'verification_waivers'
    ] LOOP
        EXECUTE format('CREATE TRIGGER %I_append_only BEFORE UPDATE OR DELETE ON patent.%I FOR EACH ROW EXECUTE FUNCTION patent.deny_mutation()', t, t);
    END LOOP;
END $$;

CREATE FUNCTION patent.guard_claim_revision() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    IF TG_OP = 'DELETE' THEN
        RAISE EXCEPTION 'claim_revision_immutable' USING ERRCODE = '55000';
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
CREATE TRIGGER claim_revisions_guard
    BEFORE UPDATE OR DELETE ON patent.claim_revisions
    FOR EACH ROW EXECUTE FUNCTION patent.guard_claim_revision();

-- ---------------------------------------------------------------------------
-- Soft-tier waiver authority RPC with append-only audit.
-- ---------------------------------------------------------------------------
CREATE FUNCTION patent.record_soft_tier_waiver(
    p_run uuid,
    p_matter uuid,
    p_axis text,
    p_tier text,
    p_jurisdiction text,
    p_reason text,
    p_details jsonb,
    p_now timestamptz
)
RETURNS TABLE (waiver_id uuid, mode text, verified_practitioner boolean, authority_action_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_kind text;
    v_member_role text;
    v_mode text;
    v_verified boolean := false;
    v_action uuid;
    v_id uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_axis IS NULL OR p_axis NOT IN ('detectability', 'eligibility_101_3k') THEN
        RAISE EXCEPTION 'waiver_axis_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_tier IS NULL OR p_tier NOT IN ('detectability_soft', 'eligibility_101_3k_soft') THEN
        RAISE EXCEPTION 'hard_block_not_waivable' USING ERRCODE = '22023';
    END IF;
    IF (p_axis = 'detectability' AND p_tier <> 'detectability_soft')
       OR (p_axis = 'eligibility_101_3k' AND p_tier <> 'eligibility_101_3k_soft') THEN
        RAISE EXCEPTION 'waiver_axis_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    IF p_jurisdiction IS NULL OR p_jurisdiction NOT IN ('US', 'IN') THEN
        RAISE EXCEPTION 'jurisdiction_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_matter IS NULL OR NOT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = v_tenant
    ) THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.matter_id = p_matter AND mm.tenant_id = v_tenant
           AND mm.user_id = v_user AND mm.revoked_at IS NULL
    ) THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF p_run IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM patent.verification_runs vr
         WHERE vr.run_id = p_run AND vr.matter_id = p_matter AND vr.tenant_id = v_tenant
    ) THEN
        RAISE EXCEPTION 'verification_run_not_found' USING ERRCODE = 'P0002';
    END IF;
    SELECT t.tenant_kind INTO v_kind FROM patent.tenants t WHERE t.tenant_id = v_tenant;
    IF v_kind = 'personal' THEN
        IF p_tier <> 'detectability_soft' THEN
            RAISE EXCEPTION 'mode_a_legal_waiver_forbidden' USING ERRCODE = '42501';
        END IF;
        v_mode := 'A';
        v_verified := false;
    ELSE
        v_mode := 'B';
        IF p_tier = 'eligibility_101_3k_soft' THEN
            v_action := patent.exercise_practitioner_authority(
                p_matter, 'legal_risk_soft_tier_waiver', p_jurisdiction,
                btrim(p_reason), COALESCE(p_details, '{}'::jsonb), p_now
            );
            v_verified := true;
        ELSIF patent.is_verified_practitioner(v_tenant, v_user, p_jurisdiction, p_now) THEN
            v_action := patent.exercise_practitioner_authority(
                p_matter, 'legal_risk_soft_tier_waiver', p_jurisdiction,
                btrim(p_reason), COALESCE(p_details, '{}'::jsonb), p_now
            );
            v_verified := true;
        ELSE
            SELECT mm.role INTO v_member_role
              FROM patent.matter_members mm
             WHERE mm.matter_id = p_matter AND mm.tenant_id = v_tenant
               AND mm.user_id = v_user AND mm.revoked_at IS NULL
             LIMIT 1;
            IF v_member_role IS NULL OR v_member_role NOT IN ('matter_lead', 'inventor_attester', 'applicant_attester') THEN
                RAISE EXCEPTION 'verified_practitioner_required' USING ERRCODE = '42501';
            END IF;
            v_verified := false;
        END IF;
    END IF;
    INSERT INTO patent.verification_waivers
        (waiver_id, tenant_id, matter_id, run_id, axis, tier, mode, actor_user_id,
         jurisdiction, verified_practitioner, authority_action_id, reason, details, created_at)
    VALUES
        (v_id, v_tenant, p_matter, p_run, p_axis, p_tier, v_mode, v_user,
         p_jurisdiction, v_verified, v_action, btrim(p_reason), COALESCE(p_details, '{}'::jsonb), p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES
        (gen_random_uuid(), v_tenant, p_matter, v_user, 'verification_soft_tier_waiver', v_id::text,
         btrim(p_reason), jsonb_build_object('axis', p_axis, 'tier', p_tier, 'mode', v_mode,
            'jurisdiction', p_jurisdiction, 'verifiedPractitioner', v_verified,
            'authorityActionId', v_action), p_now);
    RETURN QUERY SELECT v_id, v_mode, v_verified, v_action;
END;
$$;

-- ---------------------------------------------------------------------------
-- ENABLE + FORCE RLS with tenant/matter and restrictive ethical-wall policies.
-- ---------------------------------------------------------------------------
DO $$
DECLARE t text;
BEGIN
    FOREACH t IN ARRAY ARRAY[
        'kg_revisions', 'kg_sources', 'kg_audit_events', 'kg_hypotheses',
        'kg_interview_sessions', 'kg_interview_turns', 'kg_coverage_gaps',
        'kg_spec_bindings', 'kg_export_state', 'claim_revisions', 'claim_elements',
        'claim_freeze_events', 'claim_revision_impacts', 'spec_slots',
        'as_filed_baselines', 'added_matter_resolutions', 'spec_revisions',
        'review_reports', 'review_finding_lifecycles', 'verification_runs',
        'verification_rounds', 'verification_waivers'
    ] LOOP
        EXECUTE format('ALTER TABLE patent.%I ENABLE ROW LEVEL SECURITY', t);
        EXECUTE format('ALTER TABLE patent.%I FORCE ROW LEVEL SECURITY', t);
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR ALL TO PUBLIC USING (tenant_id = patent.app_tenant_id() AND patent.g2_matter_access(tenant_id, matter_id)) WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.g2_matter_access(tenant_id, matter_id))',
            t || '_access', t
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I AS RESTRICTIVE FOR ALL TO PUBLIC USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())) WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))',
            t || '_wall', t
        );
    END LOOP;
END $$;

-- ---------------------------------------------------------------------------
-- Function privileges and least-privilege runtime grants.
-- ---------------------------------------------------------------------------
REVOKE ALL ON FUNCTION patent.g2_matter_access(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.g2_matter_access(uuid, uuid) TO patent_web, patent_worker;
REVOKE ALL ON FUNCTION patent.record_soft_tier_waiver(uuid, uuid, text, text, text, text, jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.record_soft_tier_waiver(uuid, uuid, text, text, text, text, jsonb, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.is_verified_practitioner(uuid, text, text, timestamptz) TO patent_worker;

GRANT SELECT ON patent.kg_revisions, patent.kg_sources, patent.kg_audit_events, patent.kg_hypotheses,
      patent.kg_interview_sessions, patent.kg_interview_turns, patent.kg_coverage_gaps,
      patent.kg_spec_bindings, patent.kg_export_state, patent.claim_revisions, patent.claim_elements,
      patent.claim_freeze_events, patent.claim_revision_impacts, patent.spec_slots,
      patent.as_filed_baselines, patent.added_matter_resolutions, patent.spec_revisions,
      patent.review_reports, patent.review_finding_lifecycles, patent.verification_runs,
      patent.verification_rounds, patent.verification_waivers
   TO patent_web, patent_worker;

GRANT INSERT ON patent.kg_revisions, patent.kg_sources, patent.kg_audit_events, patent.kg_hypotheses,
      patent.kg_interview_sessions, patent.kg_interview_turns, patent.kg_coverage_gaps,
      patent.kg_spec_bindings, patent.kg_export_state, patent.claim_revisions, patent.claim_elements,
      patent.claim_freeze_events, patent.claim_revision_impacts, patent.spec_slots,
      patent.as_filed_baselines, patent.added_matter_resolutions, patent.spec_revisions,
      patent.review_reports, patent.review_finding_lifecycles, patent.verification_runs,
      patent.verification_rounds, patent.verification_waivers
   TO patent_web, patent_worker;

GRANT USAGE, SELECT ON SEQUENCE patent.kg_revisions_created_seq_seq,
      patent.spec_revisions_created_seq_seq, patent.review_reports_created_seq_seq
   TO patent_web, patent_worker;

GRANT INSERT (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
   ON patent.audit_events TO patent_worker;

GRANT UPDATE ON patent.kg_hypotheses, patent.kg_interview_sessions, patent.kg_interview_turns,
      patent.kg_coverage_gaps, patent.kg_spec_bindings, patent.kg_export_state,
      patent.spec_slots, patent.review_finding_lifecycles, patent.verification_runs,
      patent.claim_revisions
   TO patent_web, patent_worker;

COMMIT;
