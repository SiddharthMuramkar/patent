-- Phase 3 docketing, notification outbox, enterprise evidence/Shared Domains/SIEM,
-- BYO KMS/S3 SSE-KMS and outbound PrivateLink. Self-contained on top of 022.
BEGIN;

-- ---------------------------------------------------------------------------
-- Shared content-free guard used by append-only metadata stores.
-- ---------------------------------------------------------------------------
CREATE FUNCTION patent.assert_content_free(p_value jsonb) RETURNS void
LANGUAGE plpgsql
AS $$
DECLARE
    v_key text;
    v_child jsonb;
BEGIN
    IF p_value IS NULL THEN
        RETURN;
    END IF;
    IF jsonb_typeof(p_value) = 'object' THEN
        FOR v_key, v_child IN SELECT key, value FROM jsonb_each(p_value) LOOP
            IF lower(v_key) = ANY (ARRAY[
                'title', 'matter_title', 'invention_title', 'claim', 'claims', 'claim_text',
                'description', 'invention', 'party_name', 'client_name', 'customer_name',
                'inventor_name', 'contract_text', 'summary', 'body', 'text', 'content',
                'email_body', 'notes', 'raw_text', 'filename'
            ]) THEN
                RAISE EXCEPTION 'content_not_allowed' USING ERRCODE = '22023';
            END IF;
            PERFORM patent.assert_content_free(v_child);
        END LOOP;
    ELSIF jsonb_typeof(p_value) = 'array' THEN
        FOR v_child IN SELECT jsonb_array_elements(p_value) LOOP
            PERFORM patent.assert_content_free(v_child);
        END LOOP;
    ELSIF jsonb_typeof(p_value) = 'string' THEN
        IF char_length(p_value #>> '{}') > 500 THEN
            RAISE EXCEPTION 'content_not_allowed' USING ERRCODE = '22023';
        END IF;
    END IF;
END;
$$;

CREATE FUNCTION patent.enforce_content_free_column() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    PERFORM patent.assert_content_free(to_jsonb(NEW) -> TG_ARGV[0]);
    RETURN NEW;
END;
$$;

-- ---------------------------------------------------------------------------
-- Built-in versioned reference catalogs (non-tenant-editable).
-- ---------------------------------------------------------------------------
CREATE TABLE patent.deadline_rule_packs (
    pack_key text NOT NULL CHECK (char_length(btrim(pack_key)) BETWEEN 1 AND 80),
    version text NOT NULL CHECK (char_length(btrim(version)) BETWEEN 1 AND 40),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('US', 'IN', 'EP', 'PCT', 'GENERIC')),
    office text NOT NULL,
    title text NOT NULL,
    effective_from date NOT NULL,
    effective_to date,
    rules jsonb NOT NULL CHECK (jsonb_typeof(rules) = 'array' AND jsonb_array_length(rules) > 0),
    statutory boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (pack_key, version),
    CHECK (effective_to IS NULL OR effective_to >= effective_from)
);

CREATE TABLE patent.office_holidays (
    office text NOT NULL CHECK (office IN ('US', 'IN', 'EP', 'PCT')),
    table_version text NOT NULL CHECK (char_length(btrim(table_version)) BETWEEN 1 AND 60),
    holiday_date date NOT NULL,
    name_code text NOT NULL CHECK (char_length(btrim(name_code)) BETWEEN 1 AND 80),
    PRIMARY KEY (office, table_version, holiday_date)
);

CREATE TABLE patent.legal_clause_matrices (
    matrix_key text NOT NULL CHECK (matrix_key IN (
        'msa', 'dpa', 'security_addendum', 'byo_kms_addendum', 'india_dpdp_addendum'
    )),
    version text NOT NULL CHECK (char_length(btrim(version)) BETWEEN 1 AND 20),
    title_code text NOT NULL,
    clauses jsonb NOT NULL CHECK (jsonb_typeof(clauses) = 'object'),
    effective_from date NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (matrix_key, version)
);

CREATE TABLE patent.subprocessor_reviews (
    review_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    subprocessor_code text NOT NULL CHECK (char_length(btrim(subprocessor_code)) BETWEEN 1 AND 80),
    tier integer NOT NULL CHECK (tier IN (1, 2)),
    review_kind text NOT NULL CHECK (review_kind IN ('pre_onboarding', 'annual', 'material_change')),
    evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
    review_codes jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(review_codes) = 'array'),
    reviewer_user_id text NOT NULL,
    reviewed_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    CHECK (expires_at > reviewed_at AND expires_at <= reviewed_at + interval '12 months')
);
CREATE INDEX subprocessor_reviews_lookup
    ON patent.subprocessor_reviews (subprocessor_code, reviewed_at DESC);

-- Built-in rule pack metadata. Rule evaluation lives in the typed docketing engine.
INSERT INTO patent.deadline_rule_packs
    (pack_key, version, jurisdiction, office, title, effective_from, rules, statutory, created_at)
VALUES
    ('india-patents', '2024.1', 'IN', 'IN', 'India Patents Rules deadline catalog',
     '2024-03-15',
     '[{"ruleKey":"in.rfe","ruleVersion":"2024.1"},{"ruleKey":"in.fer_response","ruleVersion":"2024.1"},{"ruleKey":"in.provisional_complete","ruleVersion":"2024.1"}]'::jsonb,
     true, '2024-03-15T00:00:00Z'),
    ('india-patents', '2025.1', 'IN', 'IN', 'India Patents Rules deadline catalog (revalidated)',
     '2025-01-01',
     '[{"ruleKey":"in.rfe","ruleVersion":"2025.1"},{"ruleKey":"in.fer_response","ruleVersion":"2025.1"},{"ruleKey":"in.provisional_complete","ruleVersion":"2025.1"}]'::jsonb,
     true, '2025-01-01T00:00:00Z'),
    ('us-37cfr', '2025.1', 'US', 'US', 'US 37 CFR deadline catalog',
     '2025-01-01',
     '[{"ruleKey":"us.ids.initial","ruleVersion":"2025.1"},{"ruleKey":"us.ids.after_action","ruleVersion":"2025.1"},{"ruleKey":"us.oa_response","ruleVersion":"2025.1"},{"ruleKey":"us.noa_issue_fee","ruleVersion":"2025.1"},{"ruleKey":"us.maintenance_3_5","ruleVersion":"2025.1"},{"ruleKey":"us.maintenance_7_5","ruleVersion":"2025.1"},{"ruleKey":"us.maintenance_11_5","ruleVersion":"2025.1"},{"ruleKey":"us.rce_checkpoint","ruleVersion":"2025.1"},{"ruleKey":"us.continuation_checkpoint","ruleVersion":"2025.1"}]'::jsonb,
     true, '2025-01-01T00:00:00Z'),
    ('us-37cfr', '2026.1', 'US', 'US', 'US 37 CFR deadline catalog (upgrade test pack)',
     '2026-01-01',
     '[{"ruleKey":"us.ids.initial","ruleVersion":"2026.1"},{"ruleKey":"us.ids.after_action","ruleVersion":"2026.1"},{"ruleKey":"us.oa_response","ruleVersion":"2026.1"},{"ruleKey":"us.noa_issue_fee","ruleVersion":"2026.1"},{"ruleKey":"us.maintenance_3_5","ruleVersion":"2026.1"},{"ruleKey":"us.maintenance_7_5","ruleVersion":"2026.1"},{"ruleKey":"us.maintenance_11_5","ruleVersion":"2026.1"},{"ruleKey":"us.rce_checkpoint","ruleVersion":"2026.1"},{"ruleKey":"us.continuation_checkpoint","ruleVersion":"2026.1"}]'::jsonb,
     true, '2026-01-01T00:00:00Z'),
    ('pct-national-phase', '2025.1', 'PCT', 'PCT', 'PCT national-phase entry catalog',
     '2025-01-01',
     '[{"ruleKey":"pct.national_phase","ruleVersion":"2025.1"}]'::jsonb,
     true, '2025-01-01T00:00:00Z'),
    ('generic-annuity', '2025.1', 'GENERIC', 'GENERIC', 'Generic annuity engine catalog',
     '2025-01-01',
     '[{"ruleKey":"annuity.in","ruleVersion":"2025.1"},{"ruleKey":"annuity.us","ruleVersion":"2025.1"},{"ruleKey":"annuity.ep","ruleVersion":"2025.1"}]'::jsonb,
     true, '2025-01-01T00:00:00Z');

-- Versioned holiday tables.
INSERT INTO patent.office_holidays (office, table_version, holiday_date, name_code) VALUES
    ('US', 'us-federal-2025.1', '2025-01-01', 'NEW_YEARS_DAY'),
    ('US', 'us-federal-2025.1', '2025-01-20', 'MLK_DAY'),
    ('US', 'us-federal-2025.1', '2025-02-17', 'PRESIDENTS_DAY'),
    ('US', 'us-federal-2025.1', '2025-05-26', 'MEMORIAL_DAY'),
    ('US', 'us-federal-2025.1', '2025-06-19', 'JUNETEENTH'),
    ('US', 'us-federal-2025.1', '2025-07-04', 'INDEPENDENCE_DAY'),
    ('US', 'us-federal-2025.1', '2025-09-01', 'LABOR_DAY'),
    ('US', 'us-federal-2025.1', '2025-10-13', 'COLUMBUS_DAY'),
    ('US', 'us-federal-2025.1', '2025-11-11', 'VETERANS_DAY'),
    ('US', 'us-federal-2025.1', '2025-11-27', 'THANKSGIVING'),
    ('US', 'us-federal-2025.1', '2025-12-25', 'CHRISTMAS'),
    ('US', 'us-federal-2025.1', '2026-01-01', 'NEW_YEARS_DAY'),
    ('US', 'us-federal-2025.1', '2026-01-19', 'MLK_DAY'),
    ('US', 'us-federal-2025.1', '2026-02-16', 'PRESIDENTS_DAY'),
    ('US', 'us-federal-2025.1', '2026-05-25', 'MEMORIAL_DAY'),
    ('US', 'us-federal-2025.1', '2026-06-19', 'JUNETEENTH'),
    ('US', 'us-federal-2025.1', '2026-07-03', 'INDEPENDENCE_DAY_OBSERVED'),
    ('US', 'us-federal-2025.1', '2026-09-07', 'LABOR_DAY'),
    ('US', 'us-federal-2025.1', '2026-10-12', 'COLUMBUS_DAY'),
    ('US', 'us-federal-2025.1', '2026-11-11', 'VETERANS_DAY'),
    ('US', 'us-federal-2025.1', '2026-11-26', 'THANKSGIVING'),
    ('US', 'us-federal-2025.1', '2026-12-25', 'CHRISTMAS'),
    ('US', 'us-federal-2025.1', '2027-01-01', 'NEW_YEARS_DAY'),
    ('US', 'us-federal-2025.1', '2027-07-05', 'INDEPENDENCE_DAY_OBSERVED'),
    ('US', 'us-federal-2025.1', '2027-12-24', 'CHRISTMAS_OBSERVED'),
    ('IN', 'in-central-2025.1', '2025-01-26', 'REPUBLIC_DAY'),
    ('IN', 'in-central-2025.1', '2025-08-15', 'INDEPENDENCE_DAY'),
    ('IN', 'in-central-2025.1', '2025-10-02', 'GANDHI_JAYANTI'),
    ('IN', 'in-central-2025.1', '2026-01-26', 'REPUBLIC_DAY'),
    ('IN', 'in-central-2025.1', '2026-08-15', 'INDEPENDENCE_DAY'),
    ('IN', 'in-central-2025.1', '2026-10-02', 'GANDHI_JAYANTI'),
    ('IN', 'in-central-2025.1', '2027-01-26', 'REPUBLIC_DAY'),
    ('IN', 'in-central-2025.1', '2027-08-15', 'INDEPENDENCE_DAY'),
    ('IN', 'in-central-2025.1', '2027-10-02', 'GANDHI_JAYANTI');

-- Versioned legal clause matrices (metadata only; zero customer contracts).
INSERT INTO patent.legal_clause_matrices (matrix_key, version, title_code, clauses, effective_from)
VALUES
    ('msa', 'v1', 'MSA_CLAUSE_MATRIX',
     '{"liabilityCapMonths":12,"superCapMultiplier":2,"superCapUsd":2000000,"uncappedCarveOuts":["IP_INFRINGEMENT","CONFIDENTIALITY_BREACH","GROSS_NEGLIGENCE","WILLFUL_MISCONDUCT"],"uplNoAdvice":true,"subprocessorNoticeDays":30,"governingLawCodes":["US_DE","US_CA","IN_BENGALURU"]}'::jsonb,
     '2026-01-01'),
    ('dpa', 'v1', 'DPA_CLAUSE_MATRIX',
     '{"processorRole":"PROCESSOR","breachNoticeHours":72,"subprocessorNoticeDays":30,"dataSubjectRightsDays":30,"returnOrDeleteDays":30,"auditRights":true,"transferMechanism":"US_ONLY_DISCLOSURE"}'::jsonb,
     '2026-01-01'),
    ('security_addendum', 'v1', 'SECURITY_ADDENDUM_MATRIX',
     '{"rtoHours":4,"rpoHours":1,"encryptionAtRest":"AES_256_GCM","encryptionInTransit":"TLS_1_2_PLUS","breachNoticeHours":24,"ciaTriad":["CC","A1","C1"],"penTestCadence":"ANNUAL","criticalRetestDays":7,"highRetestDays":30,"mediumRemediationDays":90}'::jsonb,
     '2026-01-01'),
    ('byo_kms_addendum', 'v1', 'BYO_KMS_ADDENDUM_MATRIX',
     '{"customerManagedKeyRequired":true,"crossAccountRole":true,"externalId":true,"awsManagedKeysProhibited":true,"s3BucketKeys":"DISABLED","blockPublicAccess":true,"tlsOnly":true,"revocationMode":"FAIL_CLOSED","platformKeyFallback":false,"dualKeyRotation":true}'::jsonb,
     '2026-01-01'),
    ('india_dpdp_addendum', 'v1', 'INDIA_DPDP_ADDENDUM_MATRIX',
     '{"consentNotice":true,"breachNoticeHours":72,"grievanceOfficerRole":"DPO","dataPrincipalRightsDays":30,"crossBorderUSOnlyDisclosure":true,"retentionMetadataYears":7}'::jsonb,
     '2026-01-01');

-- ---------------------------------------------------------------------------
-- Docketing aggregate: Matter -> PatentFamily -> Application (tenant scoped).
-- ---------------------------------------------------------------------------
CREATE TABLE patent.patent_families (
    family_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    family_ref text NOT NULL CHECK (char_length(btrim(family_ref)) BETWEEN 1 AND 120),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, family_ref)
);

CREATE TABLE patent.applications (
    application_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    family_id uuid NOT NULL REFERENCES patent.patent_families (family_id) ON DELETE CASCADE,
    office text NOT NULL CHECK (office IN ('US', 'IN', 'EP', 'PCT', 'CN', 'JP', 'KR', 'OTHER')),
    application_number text NOT NULL CHECK (char_length(btrim(application_number)) BETWEEN 1 AND 120),
    application_type text NOT NULL CHECK (application_type IN (
        'utility', 'provisional', 'pct', 'ep', 'national_phase', 'design', 'other'
    )),
    filing_date date,
    priority_date date,
    grant_date date,
    status text NOT NULL CHECK (status IN ('pending', 'allowed', 'granted', 'abandoned', 'closed')) DEFAULT 'pending',
    assignee_user_id text,
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (tenant_id, office, application_number)
);

CREATE TABLE patent.docket_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    application_id uuid NOT NULL REFERENCES patent.applications (application_id) ON DELETE CASCADE,
    event_type text NOT NULL CHECK (char_length(btrim(event_type)) BETWEEN 1 AND 80),
    source text NOT NULL CHECK (source IN (
        'manual', 'feed_odp', 'feed_ops', 'feed_patentscope', 'human_confirmation', 'correction'
    )),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
    receipt_sha256 text CHECK (receipt_sha256 IS NULL OR receipt_sha256 ~ '^[0-9a-f]{64}$'),
    verification_state text NOT NULL CHECK (verification_state IN ('unverified', 'verified')) DEFAULT 'verified',
    human_confirmed boolean NOT NULL DEFAULT false,
    supersedes_event_id uuid REFERENCES patent.docket_events (event_id),
    confirms_event_id uuid REFERENCES patent.docket_events (event_id),
    actor_user_id text NOT NULL,
    recorded_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK (source NOT IN ('feed_odp', 'feed_ops', 'feed_patentscope')
        OR (verification_state = 'unverified' AND human_confirmed = false)),
    CHECK (source <> 'human_confirmation' OR (confirms_event_id IS NOT NULL AND verification_state = 'verified' AND human_confirmed = true)),
    CHECK (source <> 'correction' OR supersedes_event_id IS NOT NULL),
    CHECK (supersedes_event_id IS NULL OR supersedes_event_id <> event_id)
);
CREATE INDEX docket_events_application ON patent.docket_events (tenant_id, application_id, recorded_at);
CREATE UNIQUE INDEX docket_events_one_confirmation
    ON patent.docket_events (confirms_event_id)
    WHERE source = 'human_confirmation';

CREATE TABLE patent.deadline_instances (
    deadline_instance_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    application_id uuid NOT NULL REFERENCES patent.applications (application_id) ON DELETE CASCADE,
    trigger_event_id uuid REFERENCES patent.docket_events (event_id),
    rule_pack_key text NOT NULL,
    rule_pack_version text NOT NULL,
    rule_key text NOT NULL,
    rule_version text NOT NULL,
    deadline_kind text NOT NULL DEFAULT 'statutory' CHECK (deadline_kind = 'statutory'),
    office text NOT NULL,
    due_date date,
    due_at timestamptz,
    office_timezone text NOT NULL,
    citation text NOT NULL CHECK (char_length(btrim(citation)) BETWEEN 1 AND 500),
    status text NOT NULL CHECK (status IN (
        'provisional', 'armed', 'satisfied', 'superseded', 'not_applicable', 'extended',
        'needs_review', 'needs_verification', 'overdue', 'missed'
    )),
    statutory boolean NOT NULL DEFAULT true,
    cadence text NOT NULL DEFAULT 'standard' CHECK (cadence IN ('standard', 'short')),
    requires_human_acceptance boolean NOT NULL DEFAULT false,
    supersedes_deadline_id uuid REFERENCES patent.deadline_instances (deadline_instance_id),
    extended_from_deadline_id uuid REFERENCES patent.deadline_instances (deadline_instance_id),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
    status_reason_code text,
    created_at timestamptz NOT NULL,
    armed_at timestamptz,
    updated_at timestamptz NOT NULL,
    CHECK (status = 'needs_review' OR (due_date IS NOT NULL AND due_at IS NOT NULL)),
    CHECK (status <> 'armed' OR armed_at IS NOT NULL)
);
CREATE INDEX deadline_instances_application ON patent.deadline_instances (tenant_id, application_id, status);
CREATE INDEX deadline_instances_due ON patent.deadline_instances (status, due_at);

CREATE TABLE patent.deadline_actions (
    action_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    application_id uuid NOT NULL REFERENCES patent.applications (application_id) ON DELETE CASCADE,
    deadline_instance_id uuid REFERENCES patent.deadline_instances (deadline_instance_id) ON DELETE CASCADE,
    rule_pack_key text,
    rule_pack_version text,
    rule_key text,
    action_type text NOT NULL CHECK (action_type IN (
        'human_checkpoint', 'manual_task', 'respond', 'pay_fee', 'file_document', 'renewal_review'
    )),
    task_code text NOT NULL CHECK (char_length(btrim(task_code)) BETWEEN 1 AND 120),
    owner_role text NOT NULL CHECK (owner_role IN (
        'assignee', 'matter_lead', 'practitioner_reviewer', 'tenant_owner'
    )),
    due_date date,
    human_owned boolean NOT NULL DEFAULT true,
    status text NOT NULL CHECK (status IN ('open', 'completed', 'cancelled')) DEFAULT 'open',
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    completed_at timestamptz
);

CREATE TABLE patent.internal_reminders (
    reminder_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    application_id uuid REFERENCES patent.applications (application_id) ON DELETE CASCADE,
    label_code text NOT NULL CHECK (char_length(btrim(label_code)) BETWEEN 1 AND 120),
    remind_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('open', 'completed', 'dismissed')) DEFAULT 'open',
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE TABLE patent.docket_authority_actions (
    authority_action_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    application_id uuid REFERENCES patent.applications (application_id) ON DELETE CASCADE,
    deadline_instance_id uuid REFERENCES patent.deadline_instances (deadline_instance_id),
    actor_user_id text NOT NULL,
    actor_mode text NOT NULL CHECK (actor_mode IN (
        'verified_practitioner', 'mode_a_owner_disclaimer', 'human_acceptance'
    )),
    action_type text NOT NULL CHECK (action_type IN (
        'legal_extension', 'deadline_override', 'missed_declaration', 'later_date_acceptance'
    )),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('US', 'IN', 'EP', 'PCT', 'GENERIC')),
    verification_id uuid REFERENCES patent.practitioner_verifications (verification_id),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.missed_deadline_incidents (
    incident_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    application_id uuid NOT NULL REFERENCES patent.applications (application_id) ON DELETE CASCADE,
    deadline_instance_id uuid NOT NULL REFERENCES patent.deadline_instances (deadline_instance_id),
    declared_by_user_id text NOT NULL,
    declared_by_mode text NOT NULL CHECK (declared_by_mode IN ('verified_practitioner', 'mode_a_owner_disclaimer')),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('US', 'IN', 'EP', 'PCT', 'GENERIC')),
    verification_id uuid REFERENCES patent.practitioner_verifications (verification_id),
    disclaimer_acknowledged boolean NOT NULL DEFAULT false,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    created_at timestamptz NOT NULL
);
CREATE INDEX missed_deadline_incidents_matter ON patent.missed_deadline_incidents (tenant_id, matter_id);

CREATE TABLE patent.incident_remediation_items (
    item_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    incident_id uuid NOT NULL REFERENCES patent.missed_deadline_incidents (incident_id) ON DELETE CASCADE,
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    item_code text NOT NULL CHECK (char_length(btrim(item_code)) BETWEEN 1 AND 120),
    required boolean NOT NULL DEFAULT true,
    status text NOT NULL CHECK (status IN ('open', 'completed')) DEFAULT 'open',
    completed_by_user_id text,
    completed_at timestamptz,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (incident_id, item_code)
);

CREATE TABLE patent.incident_resolutions (
    resolution_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    incident_id uuid NOT NULL REFERENCES patent.missed_deadline_incidents (incident_id) ON DELETE CASCADE,
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    resolved_by_user_id text NOT NULL,
    resolution_code text NOT NULL CHECK (char_length(btrim(resolution_code)) BETWEEN 1 AND 120),
    note_code text,
    created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX incident_resolutions_one_per_incident
    ON patent.incident_resolutions (incident_id);

CREATE TABLE patent.late_filing_evidence (
    evidence_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    application_id uuid NOT NULL REFERENCES patent.applications (application_id) ON DELETE CASCADE,
    incident_id uuid NOT NULL REFERENCES patent.missed_deadline_incidents (incident_id) ON DELETE CASCADE,
    filed_at timestamptz NOT NULL,
    recorded_at timestamptz NOT NULL,
    evidence_sha256 text NOT NULL CHECK (evidence_sha256 ~ '^[0-9a-f]{64}$'),
    recorded_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    CHECK (recorded_at >= filed_at)
);

CREATE TABLE patent.notification_contacts (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    user_id text NOT NULL,
    email text NOT NULL CHECK (char_length(email) BETWEEN 3 AND 320 AND position('@' IN email) > 1),
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, user_id)
);

-- ---------------------------------------------------------------------------
-- Workflow command outbox, notification outbox and sweep health.
-- ---------------------------------------------------------------------------
CREATE TABLE patent.docket_workflow_commands (
    command_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    command_key text NOT NULL UNIQUE CHECK (char_length(btrim(command_key)) BETWEEN 8 AND 200),
    command_type text NOT NULL CHECK (char_length(btrim(command_type)) BETWEEN 1 AND 100),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
    status text NOT NULL CHECK (status IN ('queued', 'running', 'succeeded', 'failed')) DEFAULT 'queued',
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    lease_token uuid,
    lease_until timestamptz,
    available_at timestamptz NOT NULL,
    last_error_code text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);
CREATE INDEX docket_workflow_commands_pending
    ON patent.docket_workflow_commands (status, available_at, created_at, command_id);

CREATE TABLE patent.deadline_notification (
    notification_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    application_id uuid REFERENCES patent.applications (application_id) ON DELETE CASCADE,
    deadline_instance_id uuid REFERENCES patent.deadline_instances (deadline_instance_id) ON DELETE CASCADE,
    channel text NOT NULL CHECK (channel IN ('in_app', 'email')),
    recipient_role text NOT NULL CHECK (recipient_role IN (
        'assignee', 'matter_lead', 'practitioner_reviewer', 'tenant_owner'
    )),
    recipient_user_id text NOT NULL,
    recipient_email text,
    bucket text NOT NULL CHECK (char_length(btrim(bucket)) BETWEEN 1 AND 40),
    alert_type text NOT NULL DEFAULT 'deadline_reminder' CHECK (alert_type IN (
        'deadline_reminder', 'earlier_date_applied', 'missed_declared', 'digest', 'heartbeat_alert', 'rule_upgrade'
    )),
    template_code text NOT NULL CHECK (char_length(btrim(template_code)) BETWEEN 1 AND 120),
    opaque_link_token text NOT NULL CHECK (char_length(btrim(opaque_link_token)) BETWEEN 8 AND 200),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
    include_ics boolean NOT NULL DEFAULT false,
    status text NOT NULL CHECK (status IN ('pending', 'batched', 'sent', 'failed', 'dlq')) DEFAULT 'pending',
    scheduled_for timestamptz NOT NULL,
    digest_bucket_date date,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    sent_at timestamptz,
    last_error_code text,
    dedupe_key text NOT NULL UNIQUE CHECK (char_length(btrim(dedupe_key)) BETWEEN 8 AND 300),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);
CREATE INDEX deadline_notification_due
    ON patent.deadline_notification (channel, status, scheduled_for);
CREATE INDEX deadline_notification_application
    ON patent.deadline_notification (tenant_id, application_id, created_at);

CREATE TABLE patent.docket_sweep_heartbeat (
    worker_id text PRIMARY KEY CHECK (char_length(btrim(worker_id)) BETWEEN 1 AND 120),
    last_sweep_at timestamptz NOT NULL,
    last_started_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('ok', 'degraded')),
    catch_up boolean NOT NULL DEFAULT false,
    processed_count integer NOT NULL DEFAULT 0,
    updated_at timestamptz NOT NULL
);

CREATE TABLE patent.docket_sweep_alert (
    alert_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    worker_id text NOT NULL,
    code text NOT NULL CHECK (code IN ('HEARTBEAT_MISSED')),
    detected_at timestamptz NOT NULL,
    last_sweep_at timestamptz,
    gap_seconds integer NOT NULL CHECK (gap_seconds > 0),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL
);

-- Immutable incident history blocks Matter deletion until formally resolved.
CREATE FUNCTION patent.block_matter_delete_with_open_incident() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF EXISTS (
        SELECT 1
          FROM patent.missed_deadline_incidents i
         WHERE i.matter_id = OLD.matter_id
           AND NOT EXISTS (
               SELECT 1 FROM patent.incident_resolutions r
                WHERE r.incident_id = i.incident_id
           )
    ) THEN
        RAISE EXCEPTION 'matter_deletion_blocked_open_incident' USING ERRCODE = '55000';
    END IF;
    RETURN OLD;
END;
$$;

CREATE TRIGGER matters_block_open_incident
    BEFORE DELETE ON patent.matters
    FOR EACH ROW EXECUTE FUNCTION patent.block_matter_delete_with_open_incident();

-- ---------------------------------------------------------------------------
-- Enterprise compliance evidence record, entitlements, overrides, Shared Domains.
-- ---------------------------------------------------------------------------
CREATE TABLE patent.compliance_evidence_records (
    cer_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    schema_version text NOT NULL CHECK (schema_version = 'compliance_evidence_record.v1'),
    scope_tenant_id uuid REFERENCES patent.tenants (tenant_id),
    version_seq integer NOT NULL CHECK (version_seq >= 1),
    supersedes_cer_id uuid REFERENCES patent.compliance_evidence_records (cer_id),
    body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
    compliance_lead_user_id text NOT NULL,
    compliance_lead_signature_hash text NOT NULL CHECK (compliance_lead_signature_hash ~ '^[0-9a-f]{64}$'),
    compliance_lead_signed_at timestamptz NOT NULL,
    cto_user_id text NOT NULL,
    cto_signature_hash text NOT NULL CHECK (cto_signature_hash ~ '^[0-9a-f]{64}$'),
    cto_signed_at timestamptz NOT NULL,
    issued_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    CHECK (compliance_lead_user_id <> cto_user_id),
    CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '12 months')
);
CREATE UNIQUE INDEX compliance_evidence_records_supersession
    ON patent.compliance_evidence_records (supersedes_cer_id)
    WHERE supersedes_cer_id IS NOT NULL;
CREATE INDEX compliance_evidence_records_scope
    ON patent.compliance_evidence_records (scope_tenant_id, version_seq DESC);

CREATE TABLE patent.compliance_evidence_drafts (
    draft_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    scope_tenant_id uuid REFERENCES patent.tenants (tenant_id),
    proposed_by_user_id text NOT NULL,
    proposed_by_role text NOT NULL CHECK (proposed_by_role = 'compliance_lead'),
    supersedes_cer_id uuid REFERENCES patent.compliance_evidence_records (cer_id),
    body jsonb NOT NULL CHECK (jsonb_typeof(body) = 'object'),
    issued_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('pending_cto', 'countersigned', 'rejected')) DEFAULT 'pending_cto',
    countersigned_cer_id uuid REFERENCES patent.compliance_evidence_records (cer_id),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CHECK (expires_at > issued_at AND expires_at <= issued_at + interval '12 months')
);

CREATE TABLE patent.enterprise_entitlements (
    tenant_id uuid PRIMARY KEY REFERENCES patent.tenants (tenant_id),
    flags jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(flags) = 'object'),
    suspended_reason_code text,
    updated_by_user_id text NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE TABLE patent.enterprise_gate_override_actions (
    action_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    override_id uuid NOT NULL,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    flag text NOT NULL CHECK (flag IN (
        'sso_scim', 'private_link', 'byo_kms_s3_cmek', 'siem_streaming', 'enterprise_sla', 'custom_dpa'
    )),
    event_type text NOT NULL CHECK (event_type IN ('requested', 'approved', 'revoked')),
    actor_user_id text NOT NULL,
    actor_role text NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL
);
CREATE INDEX enterprise_gate_override_actions_override ON patent.enterprise_gate_override_actions (override_id, created_at);

CREATE TABLE patent.enterprise_governance_audit (
    audit_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid REFERENCES patent.tenants (tenant_id),
    actor_user_id text NOT NULL,
    event_type text NOT NULL CHECK (char_length(btrim(event_type)) BETWEEN 1 AND 100),
    subject_id text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.legal_clause_acceptances (
    acceptance_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matrix_key text NOT NULL,
    matrix_version text NOT NULL,
    accepted_by_user_id text NOT NULL,
    accepted_at timestamptz NOT NULL,
    FOREIGN KEY (matrix_key, matrix_version) REFERENCES patent.legal_clause_matrices (matrix_key, version)
);

CREATE TABLE patent.subprocessor_notice_workflows (
    notice_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    subprocessor_code text NOT NULL,
    change_code text NOT NULL CHECK (char_length(btrim(change_code)) BETWEEN 1 AND 120),
    review_id uuid REFERENCES patent.subprocessor_reviews (review_id),
    notice_sent_at timestamptz NOT NULL,
    effective_at timestamptz NOT NULL,
    status text NOT NULL CHECK (status IN ('pending', 'effective', 'objected')) DEFAULT 'pending',
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    CHECK (effective_at >= notice_sent_at + interval '30 days')
);

CREATE TABLE patent.shared_domains (
    domain_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    domain text NOT NULL CHECK (domain ~ '^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$'),
    policy_mode text NOT NULL DEFAULT 'strict' CHECK (policy_mode = 'strict'),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (domain),
    UNIQUE (tenant_id, domain)
);
CREATE UNIQUE INDEX shared_domains_one_strict_policy_per_tenant
    ON patent.shared_domains (tenant_id)
    WHERE policy_mode = 'strict';

CREATE TABLE patent.shared_domain_organizations (
    mapping_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    domain_id uuid NOT NULL REFERENCES patent.shared_domains (domain_id) ON DELETE CASCADE,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    workos_org_id text NOT NULL CHECK (char_length(btrim(workos_org_id)) BETWEEN 1 AND 200),
    idp_connection_ref text,
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (workos_org_id)
);
CREATE INDEX shared_domain_organizations_domain ON patent.shared_domain_organizations (domain_id);

-- ---------------------------------------------------------------------------
-- SIEM streaming stores (content-free CloudEvents 1.0).
-- ---------------------------------------------------------------------------
CREATE TABLE patent.siem_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid REFERENCES patent.tenants (tenant_id),
    source text NOT NULL CHECK (source IN (
        'platform_audit', 'workos_log_stream', 'usage_ledger', 'cloudtrail', 'infra_log'
    )),
    source_ref_id text,
    event_type text NOT NULL CHECK (char_length(btrim(event_type)) BETWEEN 1 AND 100),
    occurred_at timestamptz NOT NULL,
    cloud_event jsonb NOT NULL CHECK (jsonb_typeof(cloud_event) = 'object'),
    received_at timestamptz NOT NULL,
    retain_until timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    CHECK (retain_until >= received_at + interval '12 months')
);
CREATE INDEX siem_events_tenant_occurred ON patent.siem_events (tenant_id, occurred_at);

CREATE TABLE patent.siem_subscriptions (
    subscription_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    target_type text NOT NULL CHECK (target_type IN ('webhook', 's3', 'splunk', 'datadog')),
    endpoint_url text NOT NULL CHECK (char_length(btrim(endpoint_url)) BETWEEN 8 AND 500),
    signing_secret text NOT NULL CHECK (char_length(signing_secret) >= 16),
    enabled boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (tenant_id, target_type, endpoint_url)
);

CREATE TABLE patent.siem_deliveries (
    delivery_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    subscription_id uuid NOT NULL REFERENCES patent.siem_subscriptions (subscription_id) ON DELETE CASCADE,
    event_id uuid NOT NULL REFERENCES patent.siem_events (event_id) ON DELETE CASCADE,
    target_type text NOT NULL CHECK (target_type IN ('webhook', 's3', 'splunk', 'datadog')),
    endpoint_url text NOT NULL,
    replay_generation integer NOT NULL DEFAULT 1 CHECK (replay_generation >= 1),
    status text NOT NULL CHECK (status IN ('pending', 'retrying', 'delivered', 'dlq')) DEFAULT 'pending',
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    first_attempt_at timestamptz,
    last_attempt_at timestamptz,
    next_attempt_at timestamptz NOT NULL,
    retry_deadline timestamptz NOT NULL,
    delivered_at timestamptz,
    last_status_code integer,
    last_error_code text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);
CREATE INDEX siem_deliveries_due
    ON patent.siem_deliveries (status, next_attempt_at);

CREATE TABLE patent.siem_dlq_alerts (
    alert_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    delivery_id uuid NOT NULL REFERENCES patent.siem_deliveries (delivery_id),
    subscription_id uuid NOT NULL REFERENCES patent.siem_subscriptions (subscription_id),
    event_id uuid NOT NULL REFERENCES patent.siem_events (event_id),
    target_type text NOT NULL,
    attempts integer NOT NULL,
    code text NOT NULL CHECK (code = 'SIEM_DELIVERY_DLQ'),
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.siem_replays (
    replay_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    requested_by_user_id text NOT NULL,
    from_time timestamptz NOT NULL,
    to_time timestamptz NOT NULL,
    event_count integer NOT NULL CHECK (event_count >= 0),
    created_at timestamptz NOT NULL
);

-- ---------------------------------------------------------------------------
-- BYO AWS KMS / S3 SSE-KMS and outbound PrivateLink.
-- ---------------------------------------------------------------------------
CREATE TABLE patent.byo_kms_onboarding (
    onboarding_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    cmk_arn text NOT NULL,
    role_arn text NOT NULL,
    external_id_hash text NOT NULL CHECK (external_id_hash ~ '^[0-9a-f]{64}$'),
    bucket text NOT NULL,
    region text NOT NULL,
    status text NOT NULL CHECK (status IN ('pending', 'active', 'rejected')) DEFAULT 'pending',
    failure_code text,
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    activated_at timestamptz
);

CREATE TABLE patent.byo_kms_config (
    config_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    status text NOT NULL CHECK (status IN ('active', 'revoked')),
    key_state text NOT NULL CHECK (key_state IN ('active', 'rotating', 'revoked')),
    cmk_arn text NOT NULL,
    previous_cmk_arn text,
    role_arn text NOT NULL,
    external_id_hash text NOT NULL CHECK (external_id_hash ~ '^[0-9a-f]{64}$'),
    bucket text NOT NULL,
    region text NOT NULL CHECK (region IN ('us-east-1', 'us-west-2')),
    activated_at timestamptz NOT NULL,
    revoked_at timestamptz,
    revoked_reason_code text,
    rotation_started_at timestamptz,
    rotation_completed_at timestamptz,
    updated_at timestamptz NOT NULL,
    CHECK ((status = 'active' AND key_state IN ('active', 'rotating'))
        OR (status = 'revoked' AND key_state = 'revoked'))
);
CREATE UNIQUE INDEX byo_kms_config_one_active
    ON patent.byo_kms_config (tenant_id) WHERE status = 'active';

CREATE TABLE patent.byo_kms_share_ext (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    record_id text NOT NULL CHECK (char_length(btrim(record_id)) BETWEEN 1 AND 200),
    cmk_arn text NOT NULL,
    wrapped_dek text NOT NULL,
    dek_context_hash text NOT NULL CHECK (dek_context_hash ~ '^[0-9a-f]{64}$'),
    ciphertext text NOT NULL,
    iv text NOT NULL,
    auth_tag text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, record_id)
);

CREATE TABLE patent.byo_kms_audit (
    audit_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    event_type text NOT NULL CHECK (char_length(btrim(event_type)) BETWEEN 1 AND 100),
    actor_user_id text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.private_link_configs (
    config_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL UNIQUE REFERENCES patent.tenants (tenant_id),
    provider text NOT NULL CHECK (provider IN ('vercel_secure_compute', 'render_private_links')),
    region text NOT NULL CHECK (region IN ('us-east-1', 'us-west-2')),
    neon_endpoint text,
    kms_endpoint text NOT NULL,
    s3_endpoint text NOT NULL,
    siem_endpoint text NOT NULL,
    required boolean NOT NULL DEFAULT true,
    status text NOT NULL CHECK (status IN ('active', 'revoked')) DEFAULT 'active',
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE TABLE patent.private_link_inbound_requests (
    request_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    requester_user_id text NOT NULL,
    requested_direction text NOT NULL,
    rejection_code text NOT NULL CHECK (rejection_code = 'INBOUND_PRIVATELINK_UNSUPPORTED_V1'),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL
);

-- ---------------------------------------------------------------------------
-- Helpers: matter access, content-free triggers, append-only triggers.
-- ---------------------------------------------------------------------------
CREATE FUNCTION patent.docket_matter_access(p_tenant uuid, p_matter uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_user text := patent.app_user_id();
    v_app_tenant uuid := patent.app_tenant_id();
    v_old text := current_setting('app.tenant_id', true);
    v_ok boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL OR v_user IS NULL OR v_app_tenant IS NULL THEN
        RETURN false;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.tenant_id = p_tenant AND mm.matter_id = p_matter
           AND mm.user_id = v_user AND mm.revoked_at IS NULL
    ) INTO v_ok;
    IF NOT v_ok THEN
        PERFORM set_config('app.tenant_id', v_app_tenant::text, true);
        SELECT EXISTS (
            SELECT 1 FROM patent.matter_members gm
             WHERE gm.matter_id = p_matter AND gm.user_id = v_user
               AND gm.revoked_at IS NULL AND gm.is_external_guest
               AND gm.external_tenant_id = v_app_tenant
        ) INTO v_ok;
    END IF;
    PERFORM set_config('app.tenant_id', COALESCE(v_old, ''), true);
    RETURN COALESCE(v_ok, false);
END;
$$;

CREATE FUNCTION patent.docket_can_write_matter(p_tenant uuid, p_matter uuid) RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_user text := patent.app_user_id();
    v_old text := current_setting('app.tenant_id', true);
    v_ok boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL OR v_user IS NULL OR p_tenant <> patent.app_tenant_id() THEN
        RETURN false;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.tenant_id = p_tenant AND mm.matter_id = p_matter
           AND mm.user_id = v_user AND mm.revoked_at IS NULL
    ) INTO v_ok;
    PERFORM set_config('app.tenant_id', COALESCE(v_old, ''), true);
    RETURN COALESCE(v_ok, false);
END;
$$;

CREATE FUNCTION patent.docket_worker_recipients(
    p_tenant uuid,
    p_matter uuid,
    p_application uuid,
    p_role text
)
RETURNS TABLE (user_id text, email text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_old_user text := current_setting('app.user_id', true);
    v_old_matter text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL OR p_application IS NULL OR p_role IS NULL THEN
        RETURN;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    PERFORM set_config('app.user_id', '', true);
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    IF p_role = 'assignee' THEN
        RETURN QUERY
            SELECT DISTINCT u.uid, COALESCE(nc.email, '')
              FROM (
                  SELECT COALESCE(a.assignee_user_id, m.owner_user_id) AS uid
                    FROM patent.applications a
                    JOIN patent.matters m ON m.matter_id = a.matter_id AND m.tenant_id = a.tenant_id
                   WHERE a.application_id = p_application AND a.tenant_id = p_tenant
              ) u
              LEFT JOIN patent.notification_contacts nc
                ON nc.tenant_id = p_tenant AND nc.user_id = u.uid
             WHERE u.uid IS NOT NULL;
    ELSIF p_role IN ('matter_lead', 'practitioner_reviewer') THEN
        RETURN QUERY
            SELECT DISTINCT mm.user_id, COALESCE(nc.email, '')
              FROM patent.matter_members mm
              LEFT JOIN patent.notification_contacts nc
                ON nc.tenant_id = mm.tenant_id AND nc.user_id = mm.user_id
             WHERE mm.tenant_id = p_tenant AND mm.matter_id = p_matter
               AND mm.role = p_role AND mm.revoked_at IS NULL AND NOT mm.is_external_guest;
    ELSIF p_role = 'tenant_owner' THEN
        RETURN QUERY
            SELECT DISTINCT tm.user_id, COALESCE(nc.email, '')
              FROM patent.tenant_members tm
              LEFT JOIN patent.notification_contacts nc
                ON nc.tenant_id = tm.tenant_id AND nc.user_id = tm.user_id
             WHERE tm.tenant_id = p_tenant AND tm.org_role = 'tenant_owner' AND tm.revoked_at IS NULL;
    END IF;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    PERFORM set_config('app.user_id', COALESCE(v_old_user, ''), true);
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_matter, ''), true);
    RETURN;
END;
$$;

CREATE FUNCTION patent.delete_matter(p_matter uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_allowed boolean := false;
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
    PERFORM set_config('app.system_matter_purge', 'on', true);
    DELETE FROM patent.matters WHERE matter_id = p_matter AND tenant_id = v_tenant;
    PERFORM set_config('app.system_matter_purge', 'off', true);
END;
$$;

CREATE FUNCTION patent.missed_incident_resolved(p_incident uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (SELECT 1 FROM patent.incident_resolutions r WHERE r.incident_id = p_incident);
$$;

-- ---------------------------------------------------------------------------
-- Row Level Security. Every tenant-scoped table is ENABLE + FORCE RLS.
-- ---------------------------------------------------------------------------
ALTER TABLE patent.patent_families ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.patent_families FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.applications ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.applications FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.docket_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.docket_events FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.deadline_instances ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.deadline_instances FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.deadline_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.deadline_actions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.internal_reminders ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.internal_reminders FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.docket_authority_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.docket_authority_actions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.missed_deadline_incidents ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.missed_deadline_incidents FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.incident_remediation_items ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.incident_remediation_items FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.incident_resolutions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.incident_resolutions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.late_filing_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.late_filing_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.notification_contacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.notification_contacts FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.docket_workflow_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.docket_workflow_commands FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.deadline_notification ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.deadline_notification FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.docket_sweep_heartbeat ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.docket_sweep_heartbeat FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.docket_sweep_alert ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.docket_sweep_alert FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_evidence_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_evidence_records FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_evidence_drafts ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_evidence_drafts FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.enterprise_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.enterprise_entitlements FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.enterprise_gate_override_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.enterprise_gate_override_actions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.enterprise_governance_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.enterprise_governance_audit FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.legal_clause_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.legal_clause_acceptances FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.subprocessor_notice_workflows ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.subprocessor_notice_workflows FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.shared_domains ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.shared_domains FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.shared_domain_organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.shared_domain_organizations FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.siem_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.siem_events FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.siem_subscriptions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.siem_subscriptions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.siem_deliveries ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.siem_deliveries FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.siem_dlq_alerts ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.siem_dlq_alerts FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.siem_replays ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.siem_replays FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.byo_kms_onboarding ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.byo_kms_onboarding FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.byo_kms_config ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.byo_kms_config FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.byo_kms_share_ext ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.byo_kms_share_ext FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.byo_kms_audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.byo_kms_audit FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.private_link_configs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.private_link_configs FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.private_link_inbound_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.private_link_inbound_requests FORCE ROW LEVEL SECURITY;

-- Global reference tables: runtime reads only (no tenant data).
CREATE POLICY deadline_rule_packs_read ON patent.deadline_rule_packs FOR SELECT TO patent_web, patent_worker USING (true);
CREATE POLICY office_holidays_read ON patent.office_holidays FOR SELECT TO patent_web, patent_worker USING (true);
CREATE POLICY legal_clause_matrices_read ON patent.legal_clause_matrices FOR SELECT TO patent_web, patent_worker USING (true);
CREATE POLICY subprocessor_reviews_read ON patent.subprocessor_reviews FOR SELECT TO patent_web USING (true);
CREATE POLICY compliance_evidence_records_read ON patent.compliance_evidence_records FOR SELECT TO patent_web, patent_worker USING (true);
CREATE POLICY compliance_evidence_records_insert ON patent.compliance_evidence_records FOR INSERT TO patent_web WITH CHECK (true);
CREATE POLICY compliance_evidence_drafts_rw ON patent.compliance_evidence_drafts FOR ALL TO patent_web USING (true) WITH CHECK (true);

-- Docketing matter-scoped access policies.
CREATE POLICY patent_families_access ON patent.patent_families
    FOR ALL TO patent_web
    USING (patent.docket_matter_access(tenant_id, matter_id))
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY patent_families_system ON patent.patent_families
    FOR ALL TO patent_worker USING (current_user = 'patent_worker') WITH CHECK (current_user = 'patent_worker');

CREATE POLICY applications_access ON patent.applications
    FOR SELECT TO patent_web USING (patent.docket_matter_access(tenant_id, matter_id));
CREATE POLICY applications_write ON patent.applications
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY applications_update ON patent.applications
    FOR UPDATE TO patent_web
    USING (patent.docket_matter_access(tenant_id, matter_id))
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY applications_schema_read ON patent.applications
    FOR SELECT TO PUBLIC USING (current_user = 'patent_schema');
CREATE POLICY applications_system ON patent.applications
    FOR ALL TO patent_worker USING (current_user = 'patent_worker') WITH CHECK (current_user = 'patent_worker');

CREATE POLICY docket_events_access ON patent.docket_events
    FOR SELECT TO patent_web USING (patent.docket_matter_access(tenant_id, matter_id));
CREATE POLICY docket_events_insert ON patent.docket_events
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY docket_events_system ON patent.docket_events
    FOR SELECT TO patent_worker USING (current_user = 'patent_worker');

CREATE POLICY deadline_instances_access ON patent.deadline_instances
    FOR SELECT TO patent_web USING (patent.docket_matter_access(tenant_id, matter_id));
CREATE POLICY deadline_instances_insert ON patent.deadline_instances
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY deadline_instances_update ON patent.deadline_instances
    FOR UPDATE TO patent_web
    USING (patent.docket_matter_access(tenant_id, matter_id))
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY deadline_instances_system ON patent.deadline_instances
    FOR ALL TO patent_worker USING (current_user = 'patent_worker') WITH CHECK (current_user = 'patent_worker');

CREATE POLICY deadline_actions_access ON patent.deadline_actions
    FOR SELECT TO patent_web USING (patent.docket_matter_access(tenant_id, matter_id));
CREATE POLICY deadline_actions_insert ON patent.deadline_actions
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY deadline_actions_update ON patent.deadline_actions
    FOR UPDATE TO patent_web
    USING (patent.docket_matter_access(tenant_id, matter_id))
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));

CREATE POLICY internal_reminders_access ON patent.internal_reminders
    FOR ALL TO patent_web
    USING (patent.docket_matter_access(tenant_id, matter_id))
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));

CREATE POLICY docket_authority_actions_access ON patent.docket_authority_actions
    FOR SELECT TO patent_web USING (patent.docket_matter_access(tenant_id, matter_id));
CREATE POLICY docket_authority_actions_insert ON patent.docket_authority_actions
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));

CREATE POLICY missed_incidents_access ON patent.missed_deadline_incidents
    FOR SELECT TO patent_web USING (patent.docket_matter_access(tenant_id, matter_id));
CREATE POLICY missed_incidents_insert ON patent.missed_deadline_incidents
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));

CREATE POLICY missed_incidents_schema_read ON patent.missed_deadline_incidents
    FOR SELECT TO PUBLIC USING (current_user = 'patent_schema');
CREATE POLICY incident_resolutions_schema_read ON patent.incident_resolutions
    FOR SELECT TO PUBLIC USING (current_user = 'patent_schema');
CREATE POLICY remediation_items_access ON patent.incident_remediation_items
    FOR SELECT TO patent_web USING (patent.docket_matter_access(tenant_id, matter_id));
CREATE POLICY remediation_items_insert ON patent.incident_remediation_items
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY remediation_items_update ON patent.incident_remediation_items
    FOR UPDATE TO patent_web
    USING (patent.docket_matter_access(tenant_id, matter_id))
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));

CREATE POLICY incident_resolutions_access ON patent.incident_resolutions
    FOR SELECT TO patent_web USING (patent.docket_matter_access(tenant_id, matter_id));
CREATE POLICY incident_resolutions_insert ON patent.incident_resolutions
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));

CREATE POLICY late_evidence_access ON patent.late_filing_evidence
    FOR SELECT TO patent_web USING (patent.docket_matter_access(tenant_id, matter_id));
CREATE POLICY late_evidence_insert ON patent.late_filing_evidence
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));

CREATE POLICY notification_contacts_isolation ON patent.notification_contacts
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY notification_contacts_schema_read ON patent.notification_contacts
    FOR SELECT TO PUBLIC USING (current_user = 'patent_schema');
CREATE POLICY notification_contacts_worker ON patent.notification_contacts
    FOR SELECT TO patent_worker USING (current_user = 'patent_worker');

CREATE POLICY docket_workflow_commands_isolation ON patent.docket_workflow_commands
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id() AND patent.docket_can_write_matter(tenant_id, matter_id));
CREATE POLICY docket_workflow_commands_worker ON patent.docket_workflow_commands
    FOR ALL TO patent_worker USING (current_user = 'patent_worker') WITH CHECK (current_user = 'patent_worker');

CREATE POLICY deadline_notification_isolation ON patent.deadline_notification
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY deadline_notification_worker ON patent.deadline_notification
    FOR ALL TO patent_worker USING (current_user = 'patent_worker') WITH CHECK (current_user = 'patent_worker');

CREATE POLICY docket_sweep_heartbeat_worker ON patent.docket_sweep_heartbeat
    FOR ALL TO patent_worker USING (current_user = 'patent_worker') WITH CHECK (current_user = 'patent_worker');
CREATE POLICY docket_sweep_heartbeat_web_read ON patent.docket_sweep_heartbeat
    FOR SELECT TO patent_web USING (true);
CREATE POLICY docket_sweep_alert_worker ON patent.docket_sweep_alert
    FOR ALL TO patent_worker USING (current_user = 'patent_worker') WITH CHECK (current_user = 'patent_worker');
CREATE POLICY docket_sweep_alert_web_read ON patent.docket_sweep_alert
    FOR SELECT TO patent_web USING (true);

-- Enterprise policies.
CREATE POLICY enterprise_entitlements_isolation ON patent.enterprise_entitlements
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY enterprise_entitlements_worker ON patent.enterprise_entitlements
    FOR SELECT TO patent_worker USING (current_user = 'patent_worker');

CREATE POLICY enterprise_gate_overrides_isolation ON patent.enterprise_gate_override_actions
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY enterprise_governance_audit_access ON patent.enterprise_governance_audit
    FOR SELECT TO patent_web
    USING (tenant_id = patent.app_tenant_id() OR tenant_id IS NULL);
CREATE POLICY enterprise_governance_audit_insert ON patent.enterprise_governance_audit
    FOR INSERT TO patent_web
    WITH CHECK (tenant_id IS NULL OR tenant_id = patent.app_tenant_id());

CREATE POLICY legal_clause_acceptances_isolation ON patent.legal_clause_acceptances
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY subprocessor_notices_isolation ON patent.subprocessor_notice_workflows
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY shared_domains_isolation ON patent.shared_domains
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY shared_domains_schema_lookup ON patent.shared_domains
    FOR SELECT TO PUBLIC
    USING (current_user = 'patent_schema');
CREATE POLICY shared_domain_organizations_isolation ON patent.shared_domain_organizations
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY shared_domain_organizations_schema_lookup ON patent.shared_domain_organizations
    FOR SELECT TO PUBLIC
    USING (current_user = 'patent_schema');

-- SIEM policies.
CREATE POLICY siem_events_isolation ON patent.siem_events
    FOR ALL TO patent_web
    USING (tenant_id IS NULL OR tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id IS NULL OR tenant_id = patent.app_tenant_id());
CREATE POLICY siem_events_worker ON patent.siem_events
    FOR SELECT TO patent_worker USING (current_user = 'patent_worker');
CREATE POLICY siem_subscriptions_isolation ON patent.siem_subscriptions
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY siem_deliveries_isolation ON patent.siem_deliveries
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY siem_dlq_alerts_isolation ON patent.siem_dlq_alerts
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY siem_replays_isolation ON patent.siem_replays
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());

-- BYO KMS policies.
CREATE POLICY byo_kms_onboarding_isolation ON patent.byo_kms_onboarding
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY byo_kms_config_isolation ON patent.byo_kms_config
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY byo_kms_share_ext_isolation ON patent.byo_kms_share_ext
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY byo_kms_audit_isolation ON patent.byo_kms_audit
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY private_link_configs_isolation ON patent.private_link_configs
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY private_link_inbound_isolation ON patent.private_link_inbound_requests
    FOR ALL TO patent_web
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());

-- Worker lookup policies on existing membership tables (metadata only).

CREATE FUNCTION patent.deny_docket_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    IF TG_OP = 'DELETE' AND (current_setting('app.system_matter_purge', true) = 'on' OR pg_trigger_depth() > 0) THEN
        IF TG_LEVEL = 'STATEMENT' THEN
            RETURN NULL;
        END IF;
        RETURN OLD;
    END IF;
    RAISE EXCEPTION 'append_only_table' USING ERRCODE = '55000';
END;
$$;

-- ---------------------------------------------------------------------------
-- Append-only triggers.
-- ---------------------------------------------------------------------------
CREATE TRIGGER docket_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.docket_events
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_docket_mutation();
CREATE TRIGGER docket_authority_actions_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.docket_authority_actions
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_docket_mutation();
CREATE TRIGGER missed_deadline_incidents_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.missed_deadline_incidents
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_docket_mutation();
CREATE TRIGGER incident_resolutions_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.incident_resolutions
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_docket_mutation();
CREATE TRIGGER late_filing_evidence_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.late_filing_evidence
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_docket_mutation();
CREATE TRIGGER docket_sweep_alert_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.docket_sweep_alert
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER compliance_evidence_records_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.compliance_evidence_records
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER enterprise_gate_override_actions_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.enterprise_gate_override_actions
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER enterprise_governance_audit_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.enterprise_governance_audit
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER subprocessor_reviews_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.subprocessor_reviews
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER legal_clause_acceptances_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.legal_clause_acceptances
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER siem_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.siem_events
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER siem_dlq_alerts_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.siem_dlq_alerts
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER siem_replays_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.siem_replays
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER byo_kms_audit_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.byo_kms_audit
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER private_link_inbound_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.private_link_inbound_requests
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

CREATE FUNCTION patent.enforce_deadline_pin_immutable() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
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

CREATE TRIGGER deadline_instances_pin_immutable
    BEFORE UPDATE ON patent.deadline_instances
    FOR EACH ROW EXECUTE FUNCTION patent.enforce_deadline_pin_immutable();

-- Content-free validation triggers for streamed/outbox/evidence payloads.
CREATE TRIGGER deadline_notification_content_free
    BEFORE INSERT OR UPDATE ON patent.deadline_notification
    FOR EACH ROW EXECUTE FUNCTION patent.enforce_content_free_column('payload');
CREATE TRIGGER compliance_evidence_records_content_free
    BEFORE INSERT OR UPDATE ON patent.compliance_evidence_records
    FOR EACH ROW EXECUTE FUNCTION patent.enforce_content_free_column('body');
CREATE TRIGGER siem_events_content_free
    BEFORE INSERT OR UPDATE ON patent.siem_events
    FOR EACH ROW EXECUTE FUNCTION patent.enforce_content_free_column('cloud_event');
CREATE TRIGGER byo_kms_audit_content_free
    BEFORE INSERT OR UPDATE ON patent.byo_kms_audit
    FOR EACH ROW EXECUTE FUNCTION patent.enforce_content_free_column('details');
CREATE TRIGGER docket_sweep_alert_content_free
    BEFORE INSERT OR UPDATE ON patent.docket_sweep_alert
    FOR EACH ROW EXECUTE FUNCTION patent.enforce_content_free_column('details');

-- Shared Domains: enforce <=50 organizations per domain.
CREATE FUNCTION patent.enforce_shared_domain_org_limit() RETURNS trigger
LANGUAGE plpgsql
AS $$
DECLARE
    v_count integer;
BEGIN
    SELECT count(*) INTO v_count
      FROM patent.shared_domain_organizations o
     WHERE o.domain_id = NEW.domain_id;
    IF v_count >= 50 THEN
        RAISE EXCEPTION 'shared_domain_org_limit_exceeded' USING ERRCODE = '54000';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER shared_domain_org_limit
    BEFORE INSERT ON patent.shared_domain_organizations
    FOR EACH ROW EXECUTE FUNCTION patent.enforce_shared_domain_org_limit();

-- Shared-domain identity provisioning: multiple WorkOS Orgs under one Tenant.
CREATE FUNCTION patent.provision_shared_identity(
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
    v_tenant uuid;
    v_domain_id uuid;
    v_now timestamptz := COALESCE(p_now, clock_timestamp());
    v_old_lookup text := current_setting('app.lookup_org_id', true);
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_old_user text := current_setting('app.user_id', true);
    v_role text;
    v_kind text;
    v_owner text;
BEGIN
    IF p_user_id IS NULL OR btrim(p_user_id) = '' OR p_org_id IS NULL OR btrim(p_org_id) = '' THEN
        RAISE EXCEPTION 'invalid_user' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('app.lookup_org_id', btrim(p_org_id), true);
    SELECT o.domain_id, o.tenant_id INTO v_domain_id, v_tenant
      FROM patent.shared_domain_organizations o
     WHERE o.workos_org_id = btrim(p_org_id);
    PERFORM set_config('app.lookup_org_id', COALESCE(v_old_lookup, ''), true);
    IF v_tenant IS NULL THEN
        RETURN QUERY SELECT * FROM patent.provision_identity(p_user_id, p_org_id, p_org_role, p_display_name, p_now);
        RETURN;
    END IF;
    PERFORM set_config('app.tenant_id', v_tenant::text, true);
    PERFORM set_config('app.user_id', p_user_id, true);
    -- Ensure the WorkOS Organization row exists for the shared tenant.
    IF NOT EXISTS (SELECT 1 FROM patent.workos_organizations w WHERE w.workos_org_id = btrim(p_org_id)) THEN
        INSERT INTO patent.workos_organizations (workos_org_id, tenant_id, organization_name, created_at)
        VALUES (btrim(p_org_id), v_tenant, COALESCE(NULLIF(btrim(p_display_name), ''), 'Shared domain organization'), v_now);
    END IF;
    SELECT tm.org_role INTO v_role FROM patent.tenant_members tm
     WHERE tm.tenant_id = v_tenant AND tm.user_id = p_user_id AND tm.revoked_at IS NULL;
    IF v_role IS NULL THEN
        v_role := CASE WHEN p_org_role IN ('tenant_owner', 'tenant_admin', 'practitioner', 'searcher', 'member')
                       THEN p_org_role ELSE 'member' END;
        INSERT INTO patent.tenant_members (tenant_id, user_id, org_role, created_at)
        VALUES (v_tenant, p_user_id, v_role, v_now);
    END IF;
    SELECT t.tenant_kind, t.personal_owner_user_id INTO v_kind, v_owner
      FROM patent.tenants t WHERE t.tenant_id = v_tenant;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    PERFORM set_config('app.user_id', COALESCE(v_old_user, ''), true);
    RETURN QUERY
        SELECT v_tenant, v_kind, btrim(p_org_id), v_role, v_owner;
END;
$$;

-- Revoke legacy/public execution and grant only to intended roles.
REVOKE ALL ON FUNCTION patent.assert_content_free(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.enforce_content_free_column() FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.docket_matter_access(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.docket_can_write_matter(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.delete_matter(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.docket_worker_recipients(uuid, uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.missed_incident_resolved(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.provision_shared_identity(text, text, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.block_matter_delete_with_open_incident() FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.deny_docket_mutation() FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.enforce_deadline_pin_immutable() FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.enforce_shared_domain_org_limit() FROM PUBLIC;

GRANT EXECUTE ON FUNCTION patent.assert_content_free(jsonb) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.enforce_content_free_column() TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.docket_matter_access(uuid, uuid) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.docket_can_write_matter(uuid, uuid) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.delete_matter(uuid) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.docket_worker_recipients(uuid, uuid, uuid, text) TO patent_worker;
GRANT EXECUTE ON FUNCTION patent.missed_incident_resolved(uuid) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.provision_shared_identity(text, text, text, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.block_matter_delete_with_open_incident() TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.deny_docket_mutation() TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.enforce_deadline_pin_immutable() TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.enforce_shared_domain_org_limit() TO patent_web;

-- ---------------------------------------------------------------------------
-- Runtime privileges: minimal additive grants, no DELETE/TRUNCATE/TRIGGER.
-- ---------------------------------------------------------------------------
GRANT SELECT ON patent.deadline_rule_packs, patent.office_holidays, patent.legal_clause_matrices,
      patent.subprocessor_reviews
   TO patent_web, patent_worker;
GRANT SELECT, INSERT, UPDATE ON patent.compliance_evidence_drafts, patent.subprocessor_notice_workflows
   TO patent_web;
GRANT SELECT, INSERT ON patent.compliance_evidence_records TO patent_web;
GRANT SELECT ON patent.compliance_evidence_records TO patent_worker;

GRANT SELECT ON patent.patent_families, patent.applications, patent.docket_events,
      patent.deadline_instances, patent.deadline_actions, patent.internal_reminders,
      patent.docket_authority_actions, patent.missed_deadline_incidents,
      patent.incident_remediation_items, patent.incident_resolutions, patent.late_filing_evidence,
      patent.notification_contacts, patent.docket_workflow_commands, patent.deadline_notification,
      patent.docket_sweep_heartbeat, patent.docket_sweep_alert, patent.enterprise_entitlements,
      patent.enterprise_gate_override_actions, patent.enterprise_governance_audit,
      patent.legal_clause_acceptances, patent.shared_domains, patent.shared_domain_organizations,
      patent.siem_events, patent.siem_subscriptions, patent.siem_deliveries, patent.siem_dlq_alerts,
      patent.siem_replays, patent.byo_kms_onboarding, patent.byo_kms_config, patent.byo_kms_share_ext,
      patent.byo_kms_audit, patent.private_link_configs, patent.private_link_inbound_requests
   TO patent_web;

GRANT SELECT ON patent.applications, patent.deadline_instances, patent.deadline_notification,
      patent.docket_workflow_commands, patent.docket_sweep_heartbeat, patent.docket_sweep_alert,
      patent.notification_contacts, patent.enterprise_entitlements, patent.siem_events
   TO patent_worker;

GRANT INSERT (family_id, tenant_id, matter_id, family_ref, created_by_user_id, created_at)
   ON patent.patent_families TO patent_web;
GRANT INSERT (application_id, tenant_id, matter_id, family_id, office, application_number,
      application_type, filing_date, priority_date, grant_date, status, assignee_user_id,
      created_by_user_id, created_at, updated_at)
   ON patent.applications TO patent_web;
GRANT UPDATE (filing_date, priority_date, grant_date, status, assignee_user_id, updated_at)
   ON patent.applications TO patent_web;

GRANT INSERT (event_id, tenant_id, matter_id, application_id, event_type, source, payload,
      receipt_sha256, verification_state, human_confirmed, supersedes_event_id, confirms_event_id,
      actor_user_id, recorded_at, created_at)
   ON patent.docket_events TO patent_web;

GRANT INSERT (deadline_instance_id, tenant_id, matter_id, application_id, trigger_event_id,
      rule_pack_key, rule_pack_version, rule_key, rule_version, deadline_kind, office, due_date,
      due_at, office_timezone, citation, status, statutory, cadence, requires_human_acceptance,
      supersedes_deadline_id, extended_from_deadline_id, metadata, status_reason_code,
      created_at, armed_at, updated_at)
   ON patent.deadline_instances TO patent_web;
GRANT UPDATE (status, cadence, requires_human_acceptance, metadata, status_reason_code, armed_at, updated_at)
   ON patent.deadline_instances TO patent_web;
GRANT UPDATE (status, metadata, status_reason_code, updated_at)
   ON patent.deadline_instances TO patent_worker;

GRANT INSERT (action_id, tenant_id, matter_id, application_id, deadline_instance_id,
      rule_pack_key, rule_pack_version, rule_key, action_type, task_code, owner_role, due_date,
      human_owned, status, metadata, created_at, updated_at)
   ON patent.deadline_actions TO patent_web;
GRANT UPDATE (status, metadata, updated_at, completed_at) ON patent.deadline_actions TO patent_web;

GRANT INSERT (reminder_id, tenant_id, matter_id, application_id, label_code, remind_at, status,
      created_by_user_id, created_at, updated_at)
   ON patent.internal_reminders TO patent_web;
GRANT UPDATE (status, remind_at, updated_at) ON patent.internal_reminders TO patent_web;

GRANT INSERT (authority_action_id, tenant_id, matter_id, application_id, deadline_instance_id,
      actor_user_id, actor_mode, action_type, jurisdiction, verification_id, reason, details, created_at)
   ON patent.docket_authority_actions TO patent_web;

GRANT INSERT (incident_id, tenant_id, matter_id, application_id, deadline_instance_id,
      declared_by_user_id, declared_by_mode, jurisdiction, verification_id, disclaimer_acknowledged,
      reason, created_at)
   ON patent.missed_deadline_incidents TO patent_web;

GRANT INSERT (item_id, tenant_id, incident_id, matter_id, item_code, required, status,
      created_at, updated_at)
   ON patent.incident_remediation_items TO patent_web;
GRANT UPDATE (status, completed_by_user_id, completed_at, updated_at)
   ON patent.incident_remediation_items TO patent_web;

GRANT INSERT (resolution_id, tenant_id, incident_id, matter_id, resolved_by_user_id,
      resolution_code, note_code, created_at)
   ON patent.incident_resolutions TO patent_web;

GRANT INSERT (evidence_id, tenant_id, matter_id, application_id, incident_id, filed_at,
      recorded_at, evidence_sha256, recorded_by_user_id, created_at)
   ON patent.late_filing_evidence TO patent_web;

GRANT INSERT (tenant_id, user_id, email, updated_at) ON patent.notification_contacts TO patent_web;
GRANT UPDATE (email, updated_at) ON patent.notification_contacts TO patent_web;

GRANT INSERT (command_id, tenant_id, matter_id, command_key, command_type, payload, status,
      attempts, available_at, created_at, updated_at)
   ON patent.docket_workflow_commands TO patent_web;
GRANT UPDATE (status, attempts, lease_token, lease_until, available_at, last_error_code, updated_at)
   ON patent.docket_workflow_commands TO patent_web, patent_worker;

GRANT INSERT (notification_id, tenant_id, matter_id, application_id, deadline_instance_id,
      channel, recipient_role, recipient_user_id, recipient_email, bucket, alert_type,
      template_code, opaque_link_token, payload, include_ics, status, scheduled_for,
      digest_bucket_date, attempts, dedupe_key, created_at, updated_at)
   ON patent.deadline_notification TO patent_web;
GRANT INSERT (notification_id, tenant_id, matter_id, application_id, deadline_instance_id,
      channel, recipient_role, recipient_user_id, recipient_email, bucket, alert_type,
      template_code, opaque_link_token, payload, include_ics, status, scheduled_for,
      digest_bucket_date, attempts, dedupe_key, created_at, updated_at)
   ON patent.deadline_notification TO patent_worker;
GRANT UPDATE (status, attempts, sent_at, last_error_code, updated_at, recipient_email)
   ON patent.deadline_notification TO patent_worker;
GRANT UPDATE (status, attempts, sent_at, last_error_code, updated_at)
   ON patent.deadline_notification TO patent_web;

GRANT SELECT, INSERT, UPDATE ON patent.docket_sweep_heartbeat TO patent_worker;
GRANT INSERT ON patent.docket_sweep_alert TO patent_worker;

GRANT INSERT (tenant_id, flags, suspended_reason_code, updated_by_user_id, updated_at)
   ON patent.enterprise_entitlements TO patent_web;
GRANT UPDATE (flags, suspended_reason_code, updated_by_user_id, updated_at)
   ON patent.enterprise_entitlements TO patent_web;

GRANT INSERT (action_id, override_id, tenant_id, flag, event_type, actor_user_id, actor_role,
      reason, expires_at, created_at)
   ON patent.enterprise_gate_override_actions TO patent_web;
GRANT INSERT (audit_id, tenant_id, actor_user_id, event_type, subject_id, details, created_at)
   ON patent.enterprise_governance_audit TO patent_web;
GRANT INSERT (acceptance_id, tenant_id, matrix_key, matrix_version, accepted_by_user_id, accepted_at)
   ON patent.legal_clause_acceptances TO patent_web;
GRANT INSERT (review_id, subprocessor_code, tier, review_kind, evidence_sha256, review_codes,
      reviewer_user_id, reviewed_at, expires_at, created_at)
   ON patent.subprocessor_reviews TO patent_web;
GRANT INSERT (notice_id, tenant_id, subprocessor_code, change_code, review_id, notice_sent_at,
      effective_at, status, created_by_user_id, created_at)
   ON patent.subprocessor_notice_workflows TO patent_web;
GRANT UPDATE (status) ON patent.subprocessor_notice_workflows TO patent_web;

GRANT INSERT (domain_id, tenant_id, domain, policy_mode, created_by_user_id, created_at)
   ON patent.shared_domains TO patent_web;
GRANT INSERT (mapping_id, domain_id, tenant_id, workos_org_id, idp_connection_ref,
      created_by_user_id, created_at)
   ON patent.shared_domain_organizations TO patent_web;
GRANT INSERT (workos_org_id, tenant_id, organization_name, created_at)
   ON patent.workos_organizations TO patent_web;

GRANT INSERT (event_id, tenant_id, source, source_ref_id, event_type, occurred_at, cloud_event,
      received_at, retain_until, created_at)
   ON patent.siem_events TO patent_web;
GRANT INSERT (subscription_id, tenant_id, target_type, endpoint_url, signing_secret, enabled,
      created_at, updated_at)
   ON patent.siem_subscriptions TO patent_web;
GRANT UPDATE (endpoint_url, signing_secret, enabled, updated_at)
   ON patent.siem_subscriptions TO patent_web;
GRANT INSERT (delivery_id, tenant_id, subscription_id, event_id, target_type, endpoint_url,
      replay_generation, status, attempts, first_attempt_at, last_attempt_at, next_attempt_at,
      retry_deadline, delivered_at, last_status_code, last_error_code, created_at, updated_at)
   ON patent.siem_deliveries TO patent_web;
GRANT UPDATE (status, attempts, first_attempt_at, last_attempt_at, next_attempt_at, delivered_at,
      last_status_code, last_error_code, updated_at)
   ON patent.siem_deliveries TO patent_web;
GRANT INSERT (alert_id, tenant_id, delivery_id, subscription_id, event_id, target_type, attempts,
      code, created_at)
   ON patent.siem_dlq_alerts TO patent_web;
GRANT INSERT (replay_id, tenant_id, requested_by_user_id, from_time, to_time, event_count, created_at)
   ON patent.siem_replays TO patent_web;

GRANT INSERT (onboarding_id, tenant_id, cmk_arn, role_arn, external_id_hash, bucket, region,
      status, failure_code, created_by_user_id, created_at, activated_at)
   ON patent.byo_kms_onboarding TO patent_web;
GRANT UPDATE (status, failure_code, activated_at) ON patent.byo_kms_onboarding TO patent_web;
GRANT INSERT (config_id, tenant_id, status, key_state, cmk_arn, previous_cmk_arn, role_arn,
      external_id_hash, bucket, region, activated_at, updated_at)
   ON patent.byo_kms_config TO patent_web;
GRANT UPDATE (status, key_state, cmk_arn, previous_cmk_arn, revoked_at, revoked_reason_code,
      rotation_started_at, rotation_completed_at, updated_at)
   ON patent.byo_kms_config TO patent_web;
GRANT INSERT (tenant_id, record_id, cmk_arn, wrapped_dek, dek_context_hash, ciphertext, iv,
      auth_tag, created_at, updated_at)
   ON patent.byo_kms_share_ext TO patent_web;
GRANT UPDATE (cmk_arn, wrapped_dek, dek_context_hash, ciphertext, iv, auth_tag, updated_at)
   ON patent.byo_kms_share_ext TO patent_web;
GRANT INSERT (audit_id, tenant_id, event_type, actor_user_id, details, created_at)
   ON patent.byo_kms_audit TO patent_web;

GRANT INSERT (config_id, tenant_id, provider, region, neon_endpoint, kms_endpoint, s3_endpoint,
      siem_endpoint, required, status, created_by_user_id, created_at, updated_at)
   ON patent.private_link_configs TO patent_web;
GRANT UPDATE (provider, region, neon_endpoint, kms_endpoint, s3_endpoint, siem_endpoint, required,
      status, updated_at)
   ON patent.private_link_configs TO patent_web;
GRANT INSERT (request_id, tenant_id, requester_user_id, requested_direction, rejection_code,
      details, created_at)
   ON patent.private_link_inbound_requests TO patent_web;

COMMIT;
