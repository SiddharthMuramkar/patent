-- Phase 3 international profiles: declarative versioned Profile catalog (strict
-- allowlist, disabled by default), Profile Verification Records with
-- independently verified FFL/locus rows, versioned local-currency fee
-- schedules, immutable Claim Variants/revisions, matter route gates, sealed
-- profile packages, international practitioner credentials (EP/CN/JP/KR) and
-- the CN/JP/KR local-agent External Guest handoff workflow.
-- Apply directly as patent_schema after 022_dual_mode_tenancy.sql.
BEGIN;

-- ---------------------------------------------------------------------------
-- Global catalogs (platform-owned, read-only for runtime roles)
-- ---------------------------------------------------------------------------

CREATE TABLE patent.international_profiles (
    profile_key text NOT NULL CHECK (profile_key IN (
        'pct-chapter-i-en', 'epo', 'cn-national-phase', 'jp-national-phase', 'kr-national-phase'
    )),
    profile_version text NOT NULL CHECK (char_length(btrim(profile_version)) BETWEEN 1 AND 40),
    jurisdiction text NOT NULL CHECK (char_length(btrim(jurisdiction)) BETWEEN 1 AND 16),
    profile_kind text NOT NULL CHECK (profile_kind IN ('pct', 'epo', 'national_phase')),
    definition jsonb NOT NULL CHECK (jsonb_typeof(definition) = 'object'),
    enabled boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (profile_key, profile_version)
);

CREATE TABLE patent.profile_fee_schedules (
    schedule_id text PRIMARY KEY CHECK (char_length(btrim(schedule_id)) BETWEEN 1 AND 120),
    profile_key text NOT NULL,
    profile_version text NOT NULL,
    version text NOT NULL CHECK (char_length(btrim(version)) BETWEEN 1 AND 40),
    currency text NOT NULL CHECK (currency IN ('CHF', 'EUR', 'CNY', 'JPY', 'KRW')),
    effective_from date NOT NULL,
    schedule jsonb NOT NULL CHECK (jsonb_typeof(schedule) = 'object'),
    created_at timestamptz NOT NULL DEFAULT now(),
    FOREIGN KEY (profile_key, profile_version)
        REFERENCES patent.international_profiles (profile_key, profile_version),
    UNIQUE (profile_key, profile_version, version)
);

CREATE TABLE patent.profile_verification_records (
    verification_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    profile_key text NOT NULL,
    profile_version text NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'suspended', 'revoked')),
    primary_sources jsonb NOT NULL CHECK (
        jsonb_typeof(primary_sources) = 'array' AND jsonb_array_length(primary_sources) > 0
    ),
    research_notes text NOT NULL CHECK (char_length(btrim(research_notes)) BETWEEN 1 AND 4000),
    ci_golden_suite_version text NOT NULL CHECK (char_length(btrim(ci_golden_suite_version)) BETWEEN 1 AND 120),
    ci_golden_fixture_sha256 text NOT NULL CHECK (ci_golden_fixture_sha256 ~ '^[0-9a-f]{64}$'),
    ci_golden_passed_at timestamptz NOT NULL,
    rules_verified_at timestamptz NOT NULL,
    rules_expires_at timestamptz NOT NULL,
    fee_schedule_id text NOT NULL REFERENCES patent.profile_fee_schedules (schedule_id),
    fee_verified_at timestamptz NOT NULL,
    fee_expires_at timestamptz NOT NULL,
    credentials_verified_at timestamptz NOT NULL,
    credentials_expires_at timestamptz NOT NULL,
    audited_enablement_by text NOT NULL CHECK (char_length(btrim(audited_enablement_by)) BETWEEN 1 AND 200),
    audited_enablement_at timestamptz NOT NULL,
    audited_enablement_reason text NOT NULL CHECK (char_length(btrim(audited_enablement_reason)) BETWEEN 1 AND 1000),
    created_at timestamptz NOT NULL,
    FOREIGN KEY (profile_key, profile_version)
        REFERENCES patent.international_profiles (profile_key, profile_version),
    CHECK (rules_expires_at > rules_verified_at
        AND rules_expires_at <= rules_verified_at + interval '12 months'),
    CHECK (fee_expires_at > fee_verified_at
        AND fee_expires_at <= fee_verified_at + interval '90 days'),
    CHECK (credentials_expires_at > credentials_verified_at
        AND credentials_expires_at <= credentials_verified_at + interval '12 months')
);
CREATE INDEX profile_verification_records_lookup
    ON patent.profile_verification_records (profile_key, profile_version, created_at DESC);

CREATE TABLE patent.profile_ffl_locus_rows (
    row_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    verification_id uuid NOT NULL REFERENCES patent.profile_verification_records (verification_id),
    profile_key text NOT NULL,
    profile_version text NOT NULL,
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('PCT', 'EP', 'CN', 'JP', 'KR')),
    locus text NOT NULL CHECK (char_length(btrim(locus)) BETWEEN 1 AND 120),
    category text NOT NULL CHECK (category IN ('ffl', 'locus', 'secrecy', 'member_state', 'local_agent', 'residency')),
    authority text NOT NULL CHECK (char_length(btrim(authority)) BETWEEN 1 AND 240),
    finding text NOT NULL CHECK (char_length(btrim(finding)) BETWEEN 1 AND 2000),
    requirement text NOT NULL CHECK (char_length(btrim(requirement)) BETWEEN 1 AND 2000),
    verified boolean NOT NULL DEFAULT true CHECK (verified),
    verified_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    source_url text NOT NULL CHECK (source_url ~ '^https?://'),
    source_sha256 text NOT NULL CHECK (source_sha256 ~ '^[0-9a-f]{64}$'),
    independent_reviewer text NOT NULL CHECK (char_length(btrim(independent_reviewer)) BETWEEN 1 AND 200),
    created_at timestamptz NOT NULL,
    CHECK (expires_at > verified_at AND expires_at <= verified_at + interval '12 months')
);
CREATE INDEX profile_ffl_locus_rows_verification
    ON patent.profile_ffl_locus_rows (verification_id, jurisdiction, category);

CREATE TRIGGER profile_verification_records_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_verification_records
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_ffl_locus_rows_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_ffl_locus_rows
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

-- Seed the strict versioned allowlist disabled by default.
INSERT INTO patent.international_profiles
    (profile_key, profile_version, jurisdiction, profile_kind, definition, enabled)
VALUES
    ('pct-chapter-i-en', '2026.1', 'PCT', 'pct',
     '{"profileKey":"pct-chapter-i-en","version":"2026.1","jurisdiction":"PCT","kind":"pct","routes":["pct_chapter_i"],"sourceLanguages":["en"],"languages":["en"],"currency":"CHF","feeScheduleId":"pct-fees-2026.1","chapter":"I","epctCredentialsAllowed":false,"epctAutoSubmission":false,"residencyDisclosure":"US-only processing with cross-border disclosure for IN/EU residents","requiredFflRows":[{"jurisdiction":"PCT","category":"ffl","authority":"PCT Art. 27 / Rule 19"}],"roOptions":["RO/IB","RO/IN","RO/US","RO/EP"],"isaOptions":["ISA/EP","ISA/US","ISA/IN"],"artifacts":["pct-ro-101-draft","pct-rule-6-claims-docx","pct-rule-8-abstract-docx","pct-rule-11-physical-docx","drawing-ir-pdfa1b","st26-sequence-listing","fee-estimate","pct-deadlines","epct-checklist"]}'::jsonb, false),
    ('epo', '2026.1', 'EP', 'epo',
     '{"profileKey":"epo","version":"2026.1","jurisdiction":"EP","kind":"epo","routes":["euro_direct","euro_pct"],"sourceLanguages":["en","fr","de"],"languages":["EN","FR","DE"],"currency":"EUR","feeScheduleId":"epo-fees-2026.1","autoTranslation":false,"epcMemberStateRulesRequired":true,"art133_2_134Gate":true,"rule43Linters":["Rule 43(1) two-part","Rule 43(7) reference signs"],"art123_2ZeroWaiver":true,"myepoReadOnlyOnly":true,"requiredFflRows":[{"jurisdiction":"EP","category":"member_state","authority":"EPC member-state rules"},{"jurisdiction":"EP","category":"locus","authority":"EPC Art. 133(2)"},{"jurisdiction":"EP","category":"locus","authority":"EPC Art. 134"}],"artifacts":["epo-form-1001-draft","epo-form-1200-draft","epo-application-docx","drawing-ir-pdfa1b","translation-pass-through","poa-draft","fee-estimate"]}'::jsonb, false),
    ('cn-national-phase', '2026.1', 'CN', 'national_phase',
     '{"profileKey":"cn-national-phase","version":"2026.1","jurisdiction":"CN","kind":"national_phase","routes":["pct_national_phase"],"sourceLanguages":["en"],"targetLanguages":["zh-CN"],"currency":"CNY","feeScheduleId":"cn-fees-2026.1","localAgentAuthority":"CN Art. 18","localAgentProvision":"CN Art. 18","englishCanonicalIrOnly":true,"parisRouteAllowed":false,"cnArt19SecrecyGate":true,"requiredFflRows":[{"jurisdiction":"CN","category":"secrecy","authority":"CN Patent Law Art. 19"},{"jurisdiction":"CN","category":"local_agent","authority":"CN Patent Law Art. 18"}],"artifacts":["translation-kit","translation-attestation","local-agent-bundle","reference-draft-outside-bundle"]}'::jsonb, false),
    ('jp-national-phase', '2026.1', 'JP', 'national_phase',
     '{"profileKey":"jp-national-phase","version":"2026.1","jurisdiction":"JP","kind":"national_phase","routes":["pct_national_phase"],"sourceLanguages":["en"],"targetLanguages":["ja"],"currency":"JPY","feeScheduleId":"jp-fees-2026.1","localAgentAuthority":"JP Patent Act Art. 8","localAgentProvision":"JP Patent Act Art. 8","englishCanonicalIrOnly":true,"parisRouteAllowed":false,"requiredFflRows":[{"jurisdiction":"JP","category":"local_agent","authority":"JP Patent Act Art. 8"}],"artifacts":["translation-kit","translation-attestation","local-agent-bundle","reference-draft-outside-bundle"]}'::jsonb, false),
    ('kr-national-phase', '2026.1', 'KR', 'national_phase',
     '{"profileKey":"kr-national-phase","version":"2026.1","jurisdiction":"KR","kind":"national_phase","routes":["pct_national_phase"],"sourceLanguages":["en"],"targetLanguages":["ko"],"currency":"KRW","feeScheduleId":"kr-fees-2026.1","localAgentAuthority":"KR Patent Act Art. 5","localAgentProvision":"KR Patent Act Art. 5","englishCanonicalIrOnly":true,"parisRouteAllowed":false,"requiredFflRows":[{"jurisdiction":"KR","category":"local_agent","authority":"KR Patent Act Art. 5"}],"artifacts":["translation-kit","translation-attestation","local-agent-bundle","reference-draft-outside-bundle"]}'::jsonb, false)
ON CONFLICT (profile_key, profile_version) DO NOTHING;

INSERT INTO patent.profile_fee_schedules
    (schedule_id, profile_key, profile_version, version, currency, effective_from, schedule)
VALUES
    ('pct-fees-2026.1', 'pct-chapter-i-en', '2026.1', '2026.1', 'CHF', '2026-01-01',
     '{"scheduleId":"pct-fees-2026.1","version":"2026.1","currency":"CHF","decimals":2,"effectiveFrom":"2026-01-01","items":[{"code":"transmittal_fee","label":"Transmittal fee","basis":"flat","amount":150,"verifiedAmount":150},{"code":"international_filing_fee","label":"International filing fee","basis":"flat","amount":1330,"verifiedAmount":133},{"code":"search_fee_isa_ep","label":"International search fee (ISA/EP)","basis":"flat","amount":1845,"verifiedAmount":1845,"appliesWhen":{"isa":"ISA/EP"}},{"code":"search_fee_isa_us","label":"International search fee (ISA/US)","basis":"flat","amount":1940,"verifiedAmount":1940,"appliesWhen":{"isa":"ISA/US"}},{"code":"search_fee_isa_in","label":"International search fee (ISA/IN)","basis":"flat","amount":620,"verifiedAmount":620,"appliesWhen":{"isa":"ISA/IN"}},{"code":"page_fee_over_30","label":"Page fee over 30 sheets","basis":"per_page_over","threshold":30,"amount":15,"verifiedAmount":2},{"code":"electronic_filing_reduction","label":"Electronic filing reduction","basis":"flat","amount":-100,"verifiedAmount":-100}]}'::jsonb),
    ('epo-fees-2026.1', 'epo', '2026.1', '2026.1', 'EUR', '2026-01-01',
     '{"scheduleId":"epo-fees-2026.1","version":"2026.1","currency":"EUR","decimals":2,"effectiveFrom":"2026-01-01","items":[{"code":"filing_fee","label":"Filing fee (online)","basis":"flat","amount":135,"verifiedAmount":135},{"code":"search_fee","label":"European search fee","basis":"flat","amount":1520,"verifiedAmount":1520},{"code":"designation_fee","label":"Designation fee","basis":"flat","amount":685,"verifiedAmount":685},{"code":"examination_fee","label":"Examination fee","basis":"flat","amount":1915,"verifiedAmount":1915},{"code":"claims_fee_over_15","label":"Claims fee over 15 claims","basis":"per_claim_over","threshold":15,"amount":275,"verifiedAmount":275},{"code":"page_fee_over_35","label":"Page fee over 35 pages","basis":"per_page_over","threshold":35,"amount":17,"verifiedAmount":17}]}'::jsonb),
    ('cn-fees-2026.1', 'cn-national-phase', '2026.1', '2026.1', 'CNY', '2026-01-01',
     '{"scheduleId":"cn-fees-2026.1","version":"2026.1","currency":"CNY","decimals":2,"effectiveFrom":"2026-01-01","items":[{"code":"filing_fee","label":"Filing fee","basis":"flat","amount":900,"verifiedAmount":135},{"code":"substantive_examination_fee","label":"Substantive examination fee","basis":"flat","amount":2500,"verifiedAmount":375},{"code":"claim_fee_over_10","label":"Claims fee over 10 claims","basis":"per_claim_over","threshold":10,"amount":150,"verifiedAmount":23},{"code":"page_fee_over_30","label":"Page fee over 30 pages","basis":"per_page_over","threshold":30,"amount":50,"verifiedAmount":8},{"code":"publication_fee","label":"Publication printing fee","basis":"flat","amount":50,"verifiedAmount":50}]}'::jsonb),
    ('jp-fees-2026.1', 'jp-national-phase', '2026.1', '2026.1', 'JPY', '2026-01-01',
     '{"scheduleId":"jp-fees-2026.1","version":"2026.1","currency":"JPY","decimals":0,"effectiveFrom":"2026-01-01","items":[{"code":"filing_fee","label":"Filing fee","basis":"flat","amount":14000,"verifiedAmount":7000},{"code":"request_examination_fee","label":"Request for examination fee","basis":"flat","amount":138000,"verifiedAmount":69000},{"code":"examination_claim_fee","label":"Examination claim fee","basis":"per_claim","amount":4000,"verifiedAmount":2000},{"code":"page_fee_over_30","label":"Page fee over 30 pages","basis":"per_page_over","threshold":30,"amount":1200,"verifiedAmount":600}]}'::jsonb),
    ('kr-fees-2026.1', 'kr-national-phase', '2026.1', '2026.1', 'KRW', '2026-01-01',
     '{"scheduleId":"kr-fees-2026.1","version":"2026.1","currency":"KRW","decimals":0,"effectiveFrom":"2026-01-01","items":[{"code":"filing_fee","label":"Filing fee","basis":"flat","amount":46000,"verifiedAmount":23000},{"code":"examination_request_fee","label":"Examination request fee","basis":"flat","amount":166000,"verifiedAmount":83000},{"code":"claim_fee_over_1","label":"Claim fee over 1 claim","basis":"per_claim_over","threshold":1,"amount":51000,"verifiedAmount":25500},{"code":"registration_fee","label":"Registration fee (first year)","basis":"flat","amount":20000,"verifiedAmount":10000}]}'::jsonb)
ON CONFLICT (schedule_id) DO NOTHING;

-- ---------------------------------------------------------------------------
-- Tenant-scoped tables: ENABLE + FORCE RLS for every table with tenant_id.
-- ---------------------------------------------------------------------------

CREATE TABLE patent.international_practitioner_credentials (
    credential_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    user_id text NOT NULL CHECK (char_length(btrim(user_id)) BETWEEN 1 AND 200),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('EP', 'CN', 'JP', 'KR')),
    registration_number text NOT NULL CHECK (char_length(btrim(registration_number)) BETWEEN 1 AND 120),
    register_name text NOT NULL CHECK (char_length(btrim(register_name)) BETWEEN 1 AND 200),
    register_type text NOT NULL CHECK (register_type IN (
        'EPO_EUROPEAN_PATENT_ATTORNEY', 'CNIPA_PATENT_AGENT', 'JPO_PATENT_ATTORNEY', 'KIPO_PATENT_ATTORNEY'
    )),
    evidence jsonb NOT NULL CHECK (
        jsonb_typeof(evidence) = 'object'
        AND evidence ? 'sourceUrl' AND evidence ? 'checkedAt' AND evidence ? 'snapshotSha256'
        AND (evidence->>'snapshotSha256') ~ '^[0-9a-f]{64}$'
    ),
    verified_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    CHECK (expires_at > verified_at AND expires_at <= verified_at + interval '12 months')
);
CREATE INDEX international_practitioner_credentials_lookup
    ON patent.international_practitioner_credentials (user_id, jurisdiction, expires_at DESC);
CREATE INDEX international_practitioner_credentials_tenant
    ON patent.international_practitioner_credentials (tenant_id, user_id);

CREATE TABLE patent.profile_ir_snapshots (
    snapshot_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    ir_revision_id text NOT NULL CHECK (char_length(btrim(ir_revision_id)) BETWEEN 1 AND 160),
    ir_sha256 text NOT NULL CHECK (ir_sha256 ~ '^[0-9a-f]{64}$'),
    source_language text NOT NULL CHECK (source_language IN ('en', 'fr', 'de', 'zh', 'zh-CN', 'ja', 'ko')),
    filing_route text,
    canonical_ir jsonb NOT NULL CHECK (jsonb_typeof(canonical_ir) = 'object'),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, ir_sha256)
);

CREATE TABLE patent.profile_route_selections (
    selection_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    profile_key text NOT NULL,
    profile_version text NOT NULL,
    route_kind text NOT NULL,
    ro text,
    isa text,
    language text,
    target_jurisdiction text,
    ir_sha256 text,
    selected_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    FOREIGN KEY (profile_key, profile_version)
        REFERENCES patent.international_profiles (profile_key, profile_version)
);

CREATE TABLE patent.profile_claim_revisions (
    claim_revision_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    parent_revision_id text,
    revision_sha256 text NOT NULL CHECK (revision_sha256 ~ '^[0-9a-f]{64}$'),
    canonical_claims jsonb NOT NULL CHECK (jsonb_typeof(canonical_claims) = 'array' AND jsonb_array_length(canonical_claims) > 0),
    human_refrozen_by text NOT NULL,
    human_refrozen_at timestamptz NOT NULL,
    reverification_status text NOT NULL CHECK (reverification_status = 'passed'),
    reverification_ref text NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.profile_claim_variants (
    variant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    profile_key text NOT NULL,
    profile_version text NOT NULL,
    source_ir_sha256 text NOT NULL CHECK (source_ir_sha256 ~ '^[0-9a-f]{64}$'),
    source_claim_revision_id text NOT NULL,
    source_claims_sha256 text NOT NULL CHECK (source_claims_sha256 ~ '^[0-9a-f]{64}$'),
    variant_kind text NOT NULL CHECK (variant_kind IN ('presentational', 'scope_changing')),
    variant_claims jsonb NOT NULL CHECK (jsonb_typeof(variant_claims) = 'array' AND jsonb_array_length(variant_claims) > 0),
    variant_sha256 text NOT NULL CHECK (variant_sha256 ~ '^[0-9a-f]{64}$'),
    scope_change_reason text,
    new_claim_revision_id uuid REFERENCES patent.profile_claim_revisions (claim_revision_id),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    CHECK ((variant_kind = 'scope_changing') = (new_claim_revision_id IS NOT NULL)),
    FOREIGN KEY (profile_key, profile_version)
        REFERENCES patent.international_profiles (profile_key, profile_version)
);

CREATE TABLE patent.profile_claim_variant_approvals (
    approval_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    variant_id uuid NOT NULL REFERENCES patent.profile_claim_variants (variant_id),
    approver_user_id text NOT NULL,
    approver_role text NOT NULL CHECK (approver_role IN ('profile_practitioner', 'local_agent')),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('US', 'IN', 'EP', 'CN', 'JP', 'KR')),
    verification_kind text NOT NULL CHECK (verification_kind IN ('practitioner_verification', 'international_credential')),
    verification_id uuid NOT NULL,
    approval_note text,
    approved_at timestamptz NOT NULL,
    approval_sha256 text NOT NULL CHECK (approval_sha256 ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL,
    UNIQUE (variant_id, approver_user_id)
);

CREATE TABLE patent.profile_packages (
    package_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    profile_key text NOT NULL,
    profile_version text NOT NULL,
    route_kind text NOT NULL,
    language text,
    status text NOT NULL CHECK (status IN ('draft', 'sealed', 'blocked', 'handoff_only')),
    handoff_id uuid,
    handoff_mode text CHECK (handoff_mode IS NULL OR handoff_mode IN ('local_agent_bundle', 'handoff_only')),
    verification_id uuid NOT NULL REFERENCES patent.profile_verification_records (verification_id),
    ir_sha256 text NOT NULL CHECK (ir_sha256 ~ '^[0-9a-f]{64}$'),
    manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
    manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    sealed_by_user_id text,
    sealed_at timestamptz,
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    FOREIGN KEY (profile_key, profile_version)
        REFERENCES patent.international_profiles (profile_key, profile_version)
);

CREATE TABLE patent.profile_package_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    package_id uuid NOT NULL REFERENCES patent.profile_packages (package_id),
    event_type text NOT NULL CHECK (event_type IN ('created', 'sealed', 'invalidated')),
    actor_user_id text NOT NULL,
    reason text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.profile_local_agent_grants (
    grant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('CN', 'JP', 'KR')),
    local_agent_user_id text NOT NULL CHECK (char_length(btrim(local_agent_user_id)) BETWEEN 1 AND 200),
    external_tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    credential_id uuid NOT NULL REFERENCES patent.international_practitioner_credentials (credential_id),
    authority text NOT NULL CHECK (authority IN ('CN_ART_18', 'JP_ART_8', 'KR_ART_5')),
    granted_by_user_id text NOT NULL,
    granted_at timestamptz NOT NULL,
    revoked_at timestamptz,
    revoked_by_user_id text,
    revoke_reason text,
    created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX profile_local_agent_grants_active_unique
    ON patent.profile_local_agent_grants (tenant_id, matter_id, jurisdiction)
    WHERE revoked_at IS NULL;

CREATE TABLE patent.profile_translation_handoffs (
    handoff_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('CN', 'JP', 'KR')),
    profile_key text NOT NULL,
    profile_version text NOT NULL,
    local_agent_grant_id uuid NOT NULL REFERENCES patent.profile_local_agent_grants (grant_id),
    source_ir_revision_id text NOT NULL,
    source_ir_sha256 text NOT NULL CHECK (source_ir_sha256 ~ '^[0-9a-f]{64}$'),
    source_language text NOT NULL CHECK (source_language = 'en'),
    target_language text NOT NULL CHECK (target_language IN ('zh-CN', 'ja', 'ko')),
    route_kind text NOT NULL CHECK (route_kind = 'pct_national_phase'),
    status text NOT NULL CHECK (status IN (
        'ready_for_local_agent_handoff', 'translation_received', 'sealed', 'handoff_only_attested', 'invalidated'
    )),
    translation_kit jsonb NOT NULL CHECK (jsonb_typeof(translation_kit) = 'object'),
    translation_kit_sha256 text NOT NULL CHECK (translation_kit_sha256 ~ '^[0-9a-f]{64}$'),
    reference_draft jsonb,
    reference_draft_sha256 text,
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    FOREIGN KEY (profile_key, profile_version)
        REFERENCES patent.international_profiles (profile_key, profile_version)
);

CREATE TABLE patent.profile_handoff_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    handoff_id uuid NOT NULL REFERENCES patent.profile_translation_handoffs (handoff_id),
    event_type text NOT NULL CHECK (event_type IN (
        'handoff_ready', 'translation_received', 'bundle_sealed', 'handoff_only_attested', 'invalidated'
    )),
    actor_user_id text NOT NULL,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.profile_translation_uploads (
    upload_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    handoff_id uuid NOT NULL REFERENCES patent.profile_translation_handoffs (handoff_id),
    target_language text NOT NULL,
    segments jsonb NOT NULL CHECK (jsonb_typeof(segments) = 'object' AND segments <> '{}'::jsonb),
    segment_count integer NOT NULL CHECK (segment_count > 0),
    translation_sha256 text NOT NULL CHECK (translation_sha256 ~ '^[0-9a-f]{64}$'),
    uploaded_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.profile_translation_attestations (
    attestation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    handoff_id uuid NOT NULL REFERENCES patent.profile_translation_handoffs (handoff_id),
    upload_id uuid NOT NULL REFERENCES patent.profile_translation_uploads (upload_id),
    target_language text NOT NULL,
    translation_sha256 text NOT NULL CHECK (translation_sha256 ~ '^[0-9a-f]{64}$'),
    source_ir_sha256 text NOT NULL CHECK (source_ir_sha256 ~ '^[0-9a-f]{64}$'),
    attested_by_user_id text NOT NULL,
    attestor_role text NOT NULL CHECK (attestor_role = 'local_agent'),
    statement text NOT NULL CHECK (char_length(btrim(statement)) BETWEEN 1 AND 2000),
    attestation_sha256 text NOT NULL CHECK (attestation_sha256 ~ '^[0-9a-f]{64}$'),
    attested_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (upload_id, attested_by_user_id)
);

CREATE TABLE patent.profile_ep_attestations (
    attestation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    profile_key text NOT NULL,
    profile_version text NOT NULL,
    route_kind text NOT NULL,
    language text NOT NULL,
    ep_practitioner_user_id text NOT NULL,
    credential_id uuid NOT NULL,
    ir_sha256 text NOT NULL CHECK (ir_sha256 ~ '^[0-9a-f]{64}$'),
    claims_sha256 text NOT NULL CHECK (claims_sha256 ~ '^[0-9a-f]{64}$'),
    audit_sha256 text NOT NULL CHECK (audit_sha256 ~ '^[0-9a-f]{64}$'),
    added_matter_findings_count integer NOT NULL CHECK (added_matter_findings_count = 0),
    statement text NOT NULL CHECK (char_length(btrim(statement)) BETWEEN 1 AND 2000),
    attestation_sha256 text NOT NULL CHECK (attestation_sha256 ~ '^[0-9a-f]{64}$'),
    attested_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.profile_handoff_only_attestations (
    attestation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    handoff_id uuid NOT NULL REFERENCES patent.profile_translation_handoffs (handoff_id),
    local_agent_grant_id uuid NOT NULL REFERENCES patent.profile_local_agent_grants (grant_id),
    source_ir_sha256 text NOT NULL CHECK (source_ir_sha256 ~ '^[0-9a-f]{64}$'),
    attested_by_user_id text NOT NULL,
    statement text NOT NULL CHECK (char_length(btrim(statement)) BETWEEN 1 AND 2000),
    attestation_sha256 text NOT NULL CHECK (attestation_sha256 ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL
);

-- ---------------------------------------------------------------------------
-- RLS: every tenant-scoped table gets ENABLE + FORCE row level security.
-- ---------------------------------------------------------------------------

ALTER TABLE patent.international_practitioner_credentials ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.international_practitioner_credentials FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_ir_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_ir_snapshots FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_route_selections ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_route_selections FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_claim_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_claim_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_claim_variants ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_claim_variants FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_claim_variant_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_claim_variant_approvals FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_packages ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_packages FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_package_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_package_events FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_local_agent_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_local_agent_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_translation_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_translation_handoffs FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_handoff_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_handoff_events FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_translation_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_translation_uploads FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_translation_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_translation_attestations FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_ep_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_ep_attestations FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_handoff_only_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.profile_handoff_only_attestations FORCE ROW LEVEL SECURITY;

-- International credential table: tenant-scoped direct reads; writes only via
-- SECURITY DEFINER registration (current_user = patent_schema).
CREATE POLICY international_credentials_select ON patent.international_practitioner_credentials
    FOR SELECT TO PUBLIC
    USING (tenant_id = patent.app_tenant_id());
CREATE POLICY international_credentials_insert ON patent.international_practitioner_credentials
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id() OR current_user = 'patent_schema');

CREATE TRIGGER international_practitioner_credentials_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.international_practitioner_credentials
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

-- Local agent grants: owner tenant members and the active external guest agent
-- only. Writes happen through the audited SECURITY DEFINER attach/revoke API.
CREATE POLICY local_agent_grants_select ON patent.profile_local_agent_grants
    FOR SELECT TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_local_agent_grants.tenant_id
               AND mm.matter_id = profile_local_agent_grants.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR (external_tenant_id = patent.app_tenant_id()
            AND local_agent_user_id = patent.app_user_id()
            AND revoked_at IS NULL)
    );
CREATE POLICY local_agent_grants_insert ON patent.profile_local_agent_grants
    FOR INSERT TO PUBLIC
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY local_agent_grants_update ON patent.profile_local_agent_grants
    FOR UPDATE TO PUBLIC
    USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY local_agent_grants_ethical_wall_deny ON patent.profile_local_agent_grants
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));

-- Matter-scoped profile tables share the same member/external-local-agent gate.
CREATE POLICY profile_ir_snapshots_access ON patent.profile_ir_snapshots
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_ir_snapshots.tenant_id
               AND mm.matter_id = profile_ir_snapshots.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_ir_snapshots.tenant_id
               AND g.matter_id = profile_ir_snapshots.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_ir_snapshots.tenant_id
               AND mm.matter_id = profile_ir_snapshots.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_ir_snapshots.tenant_id
               AND g.matter_id = profile_ir_snapshots.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_route_selections_access ON patent.profile_route_selections
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_route_selections.tenant_id
               AND mm.matter_id = profile_route_selections.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_route_selections.tenant_id
               AND g.matter_id = profile_route_selections.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_route_selections.tenant_id
               AND mm.matter_id = profile_route_selections.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_route_selections.tenant_id
               AND g.matter_id = profile_route_selections.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_claim_revisions_access ON patent.profile_claim_revisions
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_claim_revisions.tenant_id
               AND mm.matter_id = profile_claim_revisions.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_claim_revisions.tenant_id
               AND g.matter_id = profile_claim_revisions.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_claim_revisions.tenant_id
               AND mm.matter_id = profile_claim_revisions.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_claim_revisions.tenant_id
               AND g.matter_id = profile_claim_revisions.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_claim_variants_access ON patent.profile_claim_variants
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_claim_variants.tenant_id
               AND mm.matter_id = profile_claim_variants.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_claim_variants.tenant_id
               AND g.matter_id = profile_claim_variants.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_claim_variants.tenant_id
               AND mm.matter_id = profile_claim_variants.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_claim_variants.tenant_id
               AND g.matter_id = profile_claim_variants.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_claim_variant_approvals_access ON patent.profile_claim_variant_approvals
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_claim_variant_approvals.tenant_id
               AND mm.matter_id = profile_claim_variant_approvals.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_claim_variant_approvals.tenant_id
               AND g.matter_id = profile_claim_variant_approvals.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_claim_variant_approvals.tenant_id
               AND mm.matter_id = profile_claim_variant_approvals.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_claim_variant_approvals.tenant_id
               AND g.matter_id = profile_claim_variant_approvals.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_packages_access ON patent.profile_packages
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_packages.tenant_id
               AND mm.matter_id = profile_packages.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_packages.tenant_id
               AND g.matter_id = profile_packages.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_packages.tenant_id
               AND mm.matter_id = profile_packages.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_packages.tenant_id
               AND g.matter_id = profile_packages.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_package_events_access ON patent.profile_package_events
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_package_events.tenant_id
               AND mm.matter_id = profile_package_events.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_package_events.tenant_id
               AND g.matter_id = profile_package_events.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_package_events.tenant_id
               AND mm.matter_id = profile_package_events.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_package_events.tenant_id
               AND g.matter_id = profile_package_events.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_translation_handoffs_access ON patent.profile_translation_handoffs
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_translation_handoffs.tenant_id
               AND mm.matter_id = profile_translation_handoffs.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.grant_id = profile_translation_handoffs.local_agent_grant_id
               AND g.tenant_id = profile_translation_handoffs.tenant_id
               AND g.matter_id = profile_translation_handoffs.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_translation_handoffs.tenant_id
               AND mm.matter_id = profile_translation_handoffs.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.grant_id = profile_translation_handoffs.local_agent_grant_id
               AND g.tenant_id = profile_translation_handoffs.tenant_id
               AND g.matter_id = profile_translation_handoffs.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_handoff_events_access ON patent.profile_handoff_events
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_handoff_events.tenant_id
               AND mm.matter_id = profile_handoff_events.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_handoff_events.tenant_id
               AND g.matter_id = profile_handoff_events.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_handoff_events.tenant_id
               AND mm.matter_id = profile_handoff_events.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_handoff_events.tenant_id
               AND g.matter_id = profile_handoff_events.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_translation_uploads_access ON patent.profile_translation_uploads
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_translation_uploads.tenant_id
               AND mm.matter_id = profile_translation_uploads.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_translation_uploads.tenant_id
               AND g.matter_id = profile_translation_uploads.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_translation_uploads.tenant_id
               AND mm.matter_id = profile_translation_uploads.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_translation_uploads.tenant_id
               AND g.matter_id = profile_translation_uploads.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_translation_attestations_access ON patent.profile_translation_attestations
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_translation_attestations.tenant_id
               AND mm.matter_id = profile_translation_attestations.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_translation_attestations.tenant_id
               AND g.matter_id = profile_translation_attestations.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_translation_attestations.tenant_id
               AND mm.matter_id = profile_translation_attestations.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_translation_attestations.tenant_id
               AND g.matter_id = profile_translation_attestations.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_ep_attestations_access ON patent.profile_ep_attestations
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_ep_attestations.tenant_id
               AND mm.matter_id = profile_ep_attestations.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_ep_attestations.tenant_id
               AND g.matter_id = profile_ep_attestations.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_ep_attestations.tenant_id
               AND mm.matter_id = profile_ep_attestations.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_ep_attestations.tenant_id
               AND g.matter_id = profile_ep_attestations.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

CREATE POLICY profile_handoff_only_attestations_access ON patent.profile_handoff_only_attestations
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_handoff_only_attestations.tenant_id
               AND mm.matter_id = profile_handoff_only_attestations.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = profile_handoff_only_attestations.tenant_id
               AND g.matter_id = profile_handoff_only_attestations.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = profile_handoff_only_attestations.tenant_id
               AND mm.matter_id = profile_handoff_only_attestations.matter_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        ))
        OR EXISTS (
            SELECT 1 FROM patent.profile_local_agent_grants g
             WHERE g.tenant_id = patent.profile_handoff_only_attestations.tenant_id
               AND g.matter_id = patent.profile_handoff_only_attestations.matter_id
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.local_agent_user_id = patent.app_user_id()
               AND g.revoked_at IS NULL
        )
    );

-- Append-only evidence tables.
CREATE TRIGGER profile_ir_snapshots_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_ir_snapshots
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_route_selections_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_route_selections
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_claim_revisions_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_claim_revisions
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_claim_variants_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_claim_variants
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_claim_variant_approvals_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_claim_variant_approvals
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_packages_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_packages
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_package_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_package_events
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_handoff_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_handoff_events
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_translation_uploads_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_translation_uploads
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_translation_attestations_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_translation_attestations
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_ep_attestations_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_ep_attestations
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER profile_handoff_only_attestations_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.profile_handoff_only_attestations
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

-- Handoff content is immutable; only status may transition.
CREATE FUNCTION patent.prevent_profile_handoff_content_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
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
CREATE TRIGGER profile_translation_handoffs_content_immutable
    BEFORE UPDATE ON patent.profile_translation_handoffs
    FOR EACH ROW EXECUTE FUNCTION patent.prevent_profile_handoff_content_mutation();
CREATE TRIGGER profile_translation_handoffs_no_delete
    BEFORE DELETE OR TRUNCATE ON patent.profile_translation_handoffs
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

-- Restrictive ethical walls for matter-scoped profile tables.
CREATE POLICY profile_ir_snapshots_ethical_wall_deny ON patent.profile_ir_snapshots
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_route_selections_ethical_wall_deny ON patent.profile_route_selections
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_claim_revisions_ethical_wall_deny ON patent.profile_claim_revisions
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_claim_variants_ethical_wall_deny ON patent.profile_claim_variants
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_claim_variant_approvals_ethical_wall_deny ON patent.profile_claim_variant_approvals
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_packages_ethical_wall_deny ON patent.profile_packages
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_package_events_ethical_wall_deny ON patent.profile_package_events
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_translation_handoffs_ethical_wall_deny ON patent.profile_translation_handoffs
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_handoff_events_ethical_wall_deny ON patent.profile_handoff_events
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_translation_uploads_ethical_wall_deny ON patent.profile_translation_uploads
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_translation_attestations_ethical_wall_deny ON patent.profile_translation_attestations
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_ep_attestations_ethical_wall_deny ON patent.profile_ep_attestations
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY profile_handoff_only_attestations_ethical_wall_deny ON patent.profile_handoff_only_attestations
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));

-- ---------------------------------------------------------------------------
-- SECURITY DEFINER functions
-- ---------------------------------------------------------------------------

-- Cross-tenant active credential lookup, owned by the internal BYPASSRLS role.
CREATE FUNCTION patent.active_international_credential(
    p_user text,
    p_jurisdiction text,
    p_now timestamptz
)
RETURNS uuid
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT c.credential_id
      FROM patent.international_practitioner_credentials c
     WHERE c.user_id = p_user
       AND c.jurisdiction = p_jurisdiction
       AND c.verified_at <= p_now
       AND c.expires_at > p_now
     ORDER BY c.verified_at DESC, c.created_at DESC
     LIMIT 1
$$;

CREATE FUNCTION patent.is_international_practitioner_active(
    p_user text,
    p_jurisdiction text,
    p_now timestamptz
)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1
          FROM patent.international_practitioner_credentials c
         WHERE c.user_id = p_user
           AND c.jurisdiction = p_jurisdiction
           AND c.verified_at <= p_now
           AND c.expires_at > p_now
    )
$$;

GRANT SELECT ON patent.international_practitioner_credentials TO patent_wall_eval;
GRANT USAGE, CREATE ON SCHEMA patent TO patent_wall_eval;
ALTER FUNCTION patent.active_international_credential(text, text, timestamptz) OWNER TO patent_wall_eval;
ALTER FUNCTION patent.is_international_practitioner_active(text, text, timestamptz) OWNER TO patent_wall_eval;
REVOKE CREATE ON SCHEMA patent FROM patent_wall_eval;
REVOKE ALL ON FUNCTION patent.active_international_credential(text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.is_international_practitioner_active(text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.active_international_credential(text, text, timestamptz) TO patent_web, patent_worker, patent_schema;
GRANT EXECUTE ON FUNCTION patent.is_international_practitioner_active(text, text, timestamptz) TO patent_web, patent_worker, patent_schema;

CREATE FUNCTION patent.is_verified_international_practitioner(
    p_tenant uuid,
    p_user text,
    p_jurisdiction text,
    p_now timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_kind text;
    v_role text;
    v_valid boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_user IS NULL OR p_jurisdiction IS NULL OR p_now IS NULL THEN
        RETURN false;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    SELECT t.tenant_kind INTO v_kind FROM patent.tenants t WHERE t.tenant_id = p_tenant;
    IF v_kind = 'firm' THEN
        SELECT tm.org_role INTO v_role
          FROM patent.tenant_members tm
         WHERE tm.tenant_id = p_tenant AND tm.user_id = p_user AND tm.revoked_at IS NULL;
        IF v_role IS NOT NULL AND v_role <> 'tenant_owner' THEN
            SELECT patent.is_international_practitioner_active(p_user, p_jurisdiction, p_now) INTO v_valid;
        END IF;
    END IF;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    RETURN COALESCE(v_valid, false);
END;
$$;
REVOKE ALL ON FUNCTION patent.is_verified_international_practitioner(uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.is_verified_international_practitioner(uuid, text, text, timestamptz) TO patent_web, patent_worker;

CREATE FUNCTION patent.register_international_practitioner_credential(
    p_payload jsonb,
    p_now timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_kind text;
    v_role text;
    v_compliance boolean := false;
    v_personal_owner text;
    v_target text := btrim(COALESCE(p_payload->>'userId', ''));
    v_jurisdiction text := btrim(COALESCE(p_payload->>'jurisdiction', ''));
    v_registration_number text := btrim(COALESCE(p_payload->>'registrationNumber', ''));
    v_register_name text := btrim(COALESCE(p_payload->>'registerName', ''));
    v_register_type text := btrim(COALESCE(p_payload->>'registerType', ''));
    v_evidence jsonb := p_payload->'evidence';
    v_verified_at timestamptz;
    v_expires_at timestamptz;
    v_old_lookup text := current_setting('app.lookup_personal_user_id', true);
    v_target_tenant uuid;
    v_id uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT t.tenant_kind, t.personal_owner_user_id INTO v_kind, v_personal_owner
      FROM patent.tenants t WHERE t.tenant_id = v_tenant;
    SELECT tm.org_role, tm.is_compliance_actor INTO v_role, v_compliance
      FROM patent.tenant_members tm
     WHERE tm.tenant_id = v_tenant AND tm.user_id = v_user AND tm.revoked_at IS NULL;
    IF v_kind = 'firm' THEN
        IF NOT (v_role IN ('tenant_owner', 'tenant_admin') OR COALESCE(v_compliance, false)) THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
    ELSIF v_kind = 'personal' THEN
        IF v_personal_owner IS DISTINCT FROM v_user THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
        IF v_target = v_user THEN
            RAISE EXCEPTION 'self_verification_forbidden' USING ERRCODE = '42501';
        END IF;
    ELSE
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF v_target = '' OR char_length(v_target) > 200 THEN
        RAISE EXCEPTION 'target_user_required' USING ERRCODE = '22023';
    END IF;
    IF v_jurisdiction NOT IN ('EP', 'CN', 'JP', 'KR') THEN
        RAISE EXCEPTION 'jurisdiction_invalid' USING ERRCODE = '22023';
    END IF;
    IF v_registration_number = '' OR char_length(v_registration_number) > 120 THEN
        RAISE EXCEPTION 'registration_number_required' USING ERRCODE = '22023';
    END IF;
    IF v_register_name = '' OR char_length(v_register_name) > 200 THEN
        RAISE EXCEPTION 'register_name_required' USING ERRCODE = '22023';
    END IF;
    IF (v_jurisdiction = 'EP' AND v_register_type <> 'EPO_EUROPEAN_PATENT_ATTORNEY')
       OR (v_jurisdiction = 'CN' AND v_register_type <> 'CNIPA_PATENT_AGENT')
       OR (v_jurisdiction = 'JP' AND v_register_type <> 'JPO_PATENT_ATTORNEY')
       OR (v_jurisdiction = 'KR' AND v_register_type <> 'KIPO_PATENT_ATTORNEY') THEN
        RAISE EXCEPTION 'register_type_invalid' USING ERRCODE = '22023';
    END IF;
    IF v_evidence IS NULL OR jsonb_typeof(v_evidence) <> 'object'
       OR NULLIF(btrim(COALESCE(v_evidence->>'sourceUrl', '')), '') IS NULL
       OR NULLIF(btrim(COALESCE(v_evidence->>'checkedAt', '')), '') IS NULL
       OR (v_evidence->>'snapshotSha256') !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'public_register_evidence_required' USING ERRCODE = '22023';
    END IF;
    -- Target must be an active member of this tenant or have a personal Tenant.
    IF NOT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = v_target AND tm.revoked_at IS NULL
    ) THEN
        PERFORM set_config('app.lookup_personal_user_id', v_target, true);
        SELECT t.tenant_id INTO v_target_tenant
          FROM patent.tenants t WHERE t.personal_owner_user_id = v_target;
        PERFORM set_config('app.lookup_personal_user_id', COALESCE(v_old_lookup, ''), true);
        IF v_target_tenant IS NULL THEN
            RAISE EXCEPTION 'target_not_member' USING ERRCODE = '22023';
        END IF;
    END IF;
    v_verified_at := COALESCE(NULLIF(btrim(COALESCE(p_payload->>'verifiedAt', '')), '')::timestamptz, p_now);
    v_expires_at := COALESCE(NULLIF(btrim(COALESCE(p_payload->>'expiresAt', '')), '')::timestamptz,
                             v_verified_at + interval '364 days');
    IF v_expires_at <= v_verified_at OR v_expires_at > v_verified_at + interval '12 months'
       OR v_expires_at <= p_now THEN
        RAISE EXCEPTION 'verification_expiry_invalid' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.international_practitioner_credentials
        (credential_id, tenant_id, user_id, jurisdiction, registration_number, register_name,
         register_type, evidence, verified_at, expires_at, created_at)
    VALUES (v_id, v_tenant, v_target, v_jurisdiction, v_registration_number, v_register_name,
            v_register_type, v_evidence, v_verified_at, v_expires_at, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, actor_user_id, event_type, subject_id, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, v_user, 'international_practitioner_verified', v_target,
            jsonb_build_object('credentialId', v_id, 'jurisdiction', v_jurisdiction,
                               'registerName', v_register_name), p_now);
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION patent.register_international_practitioner_credential(jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.register_international_practitioner_credential(jsonb, timestamptz) TO patent_web;

CREATE FUNCTION patent.register_profile_verification(p_payload jsonb, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_kind text;
    v_role text;
    v_compliance boolean := false;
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
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT t.tenant_kind INTO v_kind FROM patent.tenants t WHERE t.tenant_id = v_tenant;
    SELECT tm.org_role, tm.is_compliance_actor INTO v_role, v_compliance
      FROM patent.tenant_members tm
     WHERE tm.tenant_id = v_tenant AND tm.user_id = v_user AND tm.revoked_at IS NULL;
    IF v_kind <> 'firm' OR NOT (v_role IN ('tenant_owner', 'tenant_admin') OR COALESCE(v_compliance, false)) THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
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
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, NULL, v_user, 'profile_verification_registered',
            v_id::text, v_audit_reason,
            jsonb_build_object('profileKey', v_profile_key, 'profileVersion', v_profile_version,
                               'ciGoldenSuiteVersion', v_ci_suite, 'feeScheduleId', v_fee_schedule_id),
            p_now);
    RETURN v_id;
END;
$$;
REVOKE ALL ON FUNCTION patent.register_profile_verification(jsonb, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.register_profile_verification(jsonb, timestamptz) TO patent_web;

CREATE FUNCTION patent.enable_profile_route(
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
    v_user text := patent.app_user_id();
    v_kind text;
    v_role text;
    v_compliance boolean := false;
    v_record patent.profile_verification_records%ROWTYPE;
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT t.tenant_kind INTO v_kind FROM patent.tenants t WHERE t.tenant_id = v_tenant;
    SELECT tm.org_role, tm.is_compliance_actor INTO v_role, v_compliance
      FROM patent.tenant_members tm
     WHERE tm.tenant_id = v_tenant AND tm.user_id = v_user AND tm.revoked_at IS NULL;
    IF v_kind <> 'firm' OR NOT (v_role IN ('tenant_owner', 'tenant_admin') OR COALESCE(v_compliance, false)) THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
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
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, NULL, v_user, 'profile_enabled',
            p_profile_key || '@' || p_profile_version, btrim(p_reason),
            jsonb_build_object('profileKey', p_profile_key, 'profileVersion', p_profile_version,
                               'verificationId', p_verification_id), p_now);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION patent.enable_profile_route(text, text, uuid, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.enable_profile_route(text, text, uuid, text, timestamptz) TO patent_web;

CREATE FUNCTION patent.attach_profile_local_agent(
    p_matter uuid,
    p_jurisdiction text,
    p_agent_user text,
    p_now timestamptz
)
RETURNS TABLE (grant_id uuid, external_tenant_id uuid, credential_id uuid, authority text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_kind text;
    v_role text;
    v_compliance boolean := false;
    v_matter_tenant uuid;
    v_allowed boolean := false;
    v_agent text := btrim(COALESCE(p_agent_user, ''));
    v_ext_tenant uuid;
    v_credential uuid;
    v_authority text;
    v_grant uuid := gen_random_uuid();
    v_existing record;
    v_old_lookup text := current_setting('app.lookup_personal_user_id', true);
    v_old_system text := current_setting('app.system_matter_member_write', true);
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF v_agent = '' OR char_length(v_agent) > 200 THEN
        RAISE EXCEPTION 'guest_user_required' USING ERRCODE = '22023';
    END IF;
    IF p_jurisdiction NOT IN ('CN', 'JP', 'KR') THEN
        RAISE EXCEPTION 'jurisdiction_invalid' USING ERRCODE = '22023';
    END IF;
    SELECT t.tenant_kind INTO v_kind FROM patent.tenants t WHERE t.tenant_id = v_tenant;
    SELECT tm.org_role, tm.is_compliance_actor INTO v_role, v_compliance
      FROM patent.tenant_members tm
     WHERE tm.tenant_id = v_tenant AND tm.user_id = v_user AND tm.revoked_at IS NULL;
    SELECT m.tenant_id INTO v_matter_tenant FROM patent.matters m
     WHERE m.matter_id = p_matter AND m.tenant_id = v_tenant;
    IF v_matter_tenant IS NULL THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF (v_role IN ('tenant_owner', 'tenant_admin') OR COALESCE(v_compliance, false)) THEN
        v_allowed := true;
    END IF;
    IF NOT v_allowed THEN
        SELECT EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = v_tenant AND mm.matter_id = p_matter
               AND mm.user_id = v_user AND mm.revoked_at IS NULL AND NOT mm.is_external_guest
               AND mm.role IN ('matter_lead', 'applicant_attester', 'inventor_attester', 'practitioner_reviewer')
        ) INTO v_allowed;
    END IF;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    PERFORM set_config('app.lookup_personal_user_id', v_agent, true);
    SELECT t.tenant_id INTO v_ext_tenant FROM patent.tenants t
     WHERE t.personal_owner_user_id = v_agent;
    PERFORM set_config('app.lookup_personal_user_id', COALESCE(v_old_lookup, ''), true);
    IF v_ext_tenant IS NULL THEN
        RAISE EXCEPTION 'guest_personal_tenant_missing' USING ERRCODE = 'P0002';
    END IF;
    IF v_ext_tenant = v_tenant THEN
        RAISE EXCEPTION 'local_agent_must_be_external' USING ERRCODE = '22023';
    END IF;
    v_credential := patent.active_international_credential(v_agent, p_jurisdiction, p_now);
    IF v_credential IS NULL THEN
        RAISE EXCEPTION 'verified_local_agent_credential_required' USING ERRCODE = '42501';
    END IF;
    v_authority := CASE p_jurisdiction WHEN 'CN' THEN 'CN_ART_18' WHEN 'JP' THEN 'JP_ART_8' ELSE 'KR_ART_5' END;
    SELECT g.grant_id, g.external_tenant_id, g.credential_id, g.authority, g.local_agent_user_id
      INTO v_existing
      FROM patent.profile_local_agent_grants g
     WHERE g.tenant_id = v_tenant AND g.matter_id = p_matter
       AND g.jurisdiction = p_jurisdiction AND g.revoked_at IS NULL;
    IF FOUND THEN
        IF v_existing.local_agent_user_id IS DISTINCT FROM v_agent THEN
            RAISE EXCEPTION 'local_agent_already_attached' USING ERRCODE = '23505';
        END IF;
        RETURN QUERY SELECT v_existing.grant_id, v_existing.external_tenant_id,
                            v_existing.credential_id, v_existing.authority;
        RETURN;
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.tenant_id = v_tenant AND mm.matter_id = p_matter
           AND mm.user_id = v_agent AND mm.revoked_at IS NULL
           AND mm.is_external_guest AND mm.external_tenant_id = v_ext_tenant
    ) THEN
        PERFORM set_config('app.system_matter_member_write', 'on', true);
        INSERT INTO patent.matter_members
            (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id,
             granted_by_user_id, created_at)
        VALUES (gen_random_uuid(), v_tenant, p_matter, v_agent, 'guest_reader', true,
                v_ext_tenant, v_user, p_now);
        PERFORM set_config('app.system_matter_member_write', COALESCE(v_old_system, ''), true);
    END IF;
    INSERT INTO patent.profile_local_agent_grants
        (grant_id, tenant_id, matter_id, jurisdiction, local_agent_user_id, external_tenant_id,
         credential_id, authority, granted_by_user_id, granted_at, created_at)
    VALUES (v_grant, v_tenant, p_matter, p_jurisdiction, v_agent, v_ext_tenant,
            v_credential, v_authority, v_user, p_now, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'local_agent_attached', v_agent,
            jsonb_build_object('grantId', v_grant, 'jurisdiction', p_jurisdiction,
                               'authority', v_authority, 'externalTenantId', v_ext_tenant,
                               'credentialId', v_credential), p_now);
    RETURN QUERY SELECT v_grant, v_ext_tenant, v_credential, v_authority;
END;
$$;
REVOKE ALL ON FUNCTION patent.attach_profile_local_agent(uuid, text, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.attach_profile_local_agent(uuid, text, text, timestamptz) TO patent_web;

CREATE FUNCTION patent.revoke_profile_local_agent(
    p_grant uuid,
    p_matter uuid,
    p_reason text,
    p_now timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_allowed boolean := false;
    v_grant patent.profile_local_agent_grants%ROWTYPE;
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    IF EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = v_user AND tm.revoked_at IS NULL
           AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
    ) THEN
        v_allowed := true;
    END IF;
    IF NOT v_allowed THEN
        SELECT EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = v_tenant AND mm.matter_id = p_matter
               AND mm.user_id = v_user AND mm.revoked_at IS NULL
               AND NOT mm.is_external_guest AND mm.role = 'matter_lead'
        ) INTO v_allowed;
    END IF;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_grant FROM patent.profile_local_agent_grants g
     WHERE g.grant_id = p_grant AND g.tenant_id = v_tenant AND g.matter_id = p_matter
     FOR UPDATE;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'local_agent_grant_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_grant.revoked_at IS NOT NULL THEN
        RETURN false;
    END IF;
    UPDATE patent.profile_local_agent_grants
       SET revoked_at = p_now, revoked_by_user_id = v_user, revoke_reason = btrim(p_reason)
     WHERE grant_id = p_grant;
    UPDATE patent.matter_members
       SET revoked_at = p_now, revoked_by_user_id = v_user, revoke_reason = btrim(p_reason)
     WHERE tenant_id = v_tenant AND matter_id = p_matter
       AND user_id = v_grant.local_agent_user_id AND is_external_guest
       AND external_tenant_id = v_grant.external_tenant_id AND revoked_at IS NULL;
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'local_agent_revoked', p_grant::text,
            btrim(p_reason), jsonb_build_object('jurisdiction', v_grant.jurisdiction,
                                                'agentUserId', v_grant.local_agent_user_id), p_now);
    RETURN true;
END;
$$;
REVOKE ALL ON FUNCTION patent.revoke_profile_local_agent(uuid, uuid, text, timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.revoke_profile_local_agent(uuid, uuid, text, timestamptz) TO patent_web;

-- ---------------------------------------------------------------------------
-- Runtime privileges: least-privilege column grants, no DELETE/TRUNCATE/TRIGGER.
-- ---------------------------------------------------------------------------
GRANT SELECT ON patent.international_profiles, patent.profile_fee_schedules,
      patent.profile_verification_records, patent.profile_ffl_locus_rows
   TO patent_web, patent_worker;

GRANT SELECT ON patent.international_practitioner_credentials,
      patent.profile_ir_snapshots, patent.profile_route_selections,
      patent.profile_claim_revisions, patent.profile_claim_variants,
      patent.profile_claim_variant_approvals, patent.profile_packages,
      patent.profile_package_events, patent.profile_local_agent_grants,
      patent.profile_translation_handoffs, patent.profile_handoff_events,
      patent.profile_translation_uploads, patent.profile_translation_attestations,
      patent.profile_ep_attestations, patent.profile_handoff_only_attestations
   TO patent_web, patent_worker;

GRANT INSERT (snapshot_id, tenant_id, matter_id, ir_revision_id, ir_sha256, source_language,
              filing_route, canonical_ir, created_by_user_id, created_at)
   ON patent.profile_ir_snapshots TO patent_web;

GRANT INSERT (selection_id, tenant_id, matter_id, profile_key, profile_version, route_kind,
              ro, isa, language, target_jurisdiction, ir_sha256, selected_by_user_id, created_at)
   ON patent.profile_route_selections TO patent_web;

GRANT INSERT (claim_revision_id, tenant_id, matter_id, parent_revision_id, revision_sha256,
              canonical_claims, human_refrozen_by, human_refrozen_at, reverification_status,
              reverification_ref, created_at)
   ON patent.profile_claim_revisions TO patent_web;

GRANT INSERT (variant_id, tenant_id, matter_id, profile_key, profile_version, source_ir_sha256,
              source_claim_revision_id, source_claims_sha256, variant_kind, variant_claims,
              variant_sha256, scope_change_reason, new_claim_revision_id, created_by_user_id, created_at)
   ON patent.profile_claim_variants TO patent_web;

GRANT INSERT (approval_id, tenant_id, matter_id, variant_id, approver_user_id, approver_role,
              jurisdiction, verification_kind, verification_id, approval_note, approved_at,
              approval_sha256, created_at)
   ON patent.profile_claim_variant_approvals TO patent_web;

GRANT INSERT (package_id, tenant_id, matter_id, profile_key, profile_version, route_kind,
              language, status, handoff_id, handoff_mode, verification_id, ir_sha256, manifest,
              manifest_sha256, sealed_by_user_id, sealed_at, created_by_user_id, created_at)
   ON patent.profile_packages TO patent_web;

GRANT INSERT (event_id, tenant_id, matter_id, package_id, event_type, actor_user_id, reason,
              details, created_at)
   ON patent.profile_package_events TO patent_web;

GRANT INSERT (handoff_id, tenant_id, matter_id, jurisdiction, profile_key, profile_version,
              local_agent_grant_id, source_ir_revision_id, source_ir_sha256, source_language,
              target_language, route_kind, status, translation_kit, translation_kit_sha256,
              reference_draft, reference_draft_sha256, created_by_user_id, created_at)
   ON patent.profile_translation_handoffs TO patent_web;
GRANT UPDATE (status) ON patent.profile_translation_handoffs TO patent_web;

GRANT INSERT (event_id, tenant_id, matter_id, handoff_id, event_type, actor_user_id, details, created_at)
   ON patent.profile_handoff_events TO patent_web;

GRANT INSERT (upload_id, tenant_id, matter_id, handoff_id, target_language, segments,
              segment_count, translation_sha256, uploaded_by_user_id, created_at)
   ON patent.profile_translation_uploads TO patent_web;

GRANT INSERT (attestation_id, tenant_id, matter_id, handoff_id, upload_id, target_language,
              translation_sha256, source_ir_sha256, attested_by_user_id, attestor_role, statement,
              attestation_sha256, attested_at, created_at)
   ON patent.profile_translation_attestations TO patent_web;

GRANT INSERT (attestation_id, tenant_id, matter_id, profile_key, profile_version, route_kind,
              language, ep_practitioner_user_id, credential_id, ir_sha256, claims_sha256,
              audit_sha256, added_matter_findings_count, statement, attestation_sha256,
              attested_at, created_at)
   ON patent.profile_ep_attestations TO patent_web;

GRANT INSERT (attestation_id, tenant_id, matter_id, handoff_id, local_agent_grant_id,
              source_ir_sha256, attested_by_user_id, statement, attestation_sha256, created_at)
   ON patent.profile_handoff_only_attestations TO patent_web;

COMMIT;
