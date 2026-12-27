-- G3: immutable Tier-1 filing packages, Pydantic Evals registry/ledger,
-- compliance bootstrap records and fail-closed real-data unlock controls.
-- Apply directly as patent_schema after 022_dual_mode_tenancy.sql.
BEGIN;

-- ---------------------------------------------------------------------------
-- 1. Immutable filing packages (#57)
-- ---------------------------------------------------------------------------

CREATE TABLE patent.filing_packages (
    package_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    created_by_user_id text NOT NULL CHECK (char_length(btrim(created_by_user_id)) BETWEEN 1 AND 200),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('IN', 'US')),
    filing_kind text NOT NULL CHECK (filing_kind IN ('IN_PROVISIONAL', 'IN_COMPLETE', 'US_PROVISIONAL', 'US_UTILITY')),
    status text NOT NULL DEFAULT 'blocked' CHECK (status IN (
        'blocked', 'draft', 'ready_for_human_signature', 'ready_for_human_filing', 'filed', 'superseded'
    )),
    status_changed_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    ir_revision jsonb NOT NULL,
    ir_revision_hash text NOT NULL CHECK (ir_revision_hash ~ '^[0-9a-f]{64}$'),
    parent_ir_revision jsonb,
    parent_ir_revision_hash text CHECK (parent_ir_revision_hash IS NULL OR parent_ir_revision_hash ~ '^[0-9a-f]{64}$'),
    adapter_version text NOT NULL CHECK (char_length(btrim(adapter_version)) BETWEEN 1 AND 80),
    rule_version text NOT NULL CHECK (char_length(btrim(rule_version)) BETWEEN 1 AND 80),
    fee_schedule_version text NOT NULL CHECK (char_length(btrim(fee_schedule_version)) BETWEEN 1 AND 80),
    gate_snapshot jsonb NOT NULL CHECK (jsonb_typeof(gate_snapshot) = 'object'),
    entity_snapshot jsonb NOT NULL CHECK (jsonb_typeof(entity_snapshot) = 'object'),
    manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
    manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    deadline_schedule jsonb NOT NULL CHECK (jsonb_typeof(deadline_schedule) = 'object'),
    superseded_by uuid REFERENCES patent.filing_packages (package_id),
    invalidation_reason text,
    human_attested_by text,
    human_attested_at timestamptz,
    CHECK (status <> 'filed' OR (human_attested_by IS NOT NULL AND human_attested_at IS NOT NULL)),
    CHECK ((jurisdiction = 'IN') = (filing_kind IN ('IN_PROVISIONAL', 'IN_COMPLETE'))),
    CHECK ((jurisdiction = 'US') = (filing_kind IN ('US_PROVISIONAL', 'US_UTILITY')))
);
CREATE INDEX filing_packages_matter ON patent.filing_packages (tenant_id, matter_id, created_at DESC);
CREATE INDEX filing_packages_active ON patent.filing_packages (tenant_id, matter_id)
    WHERE status NOT IN ('superseded');

CREATE TABLE patent.package_artifacts (
    artifact_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    package_id uuid NOT NULL REFERENCES patent.filing_packages (package_id),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    name text NOT NULL CHECK (char_length(btrim(name)) BETWEEN 1 AND 200),
    artifact_kind text NOT NULL CHECK (char_length(btrim(artifact_kind)) BETWEEN 1 AND 80),
    mime_type text NOT NULL CHECK (char_length(btrim(mime_type)) BETWEEN 1 AND 120),
    content bytea NOT NULL,
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    byte_size integer NOT NULL CHECK (byte_size > 0),
    created_at timestamptz NOT NULL,
    UNIQUE (package_id, name)
);
CREATE INDEX package_artifacts_package ON patent.package_artifacts (package_id);

CREATE TABLE patent.package_lifecycle_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    package_id uuid NOT NULL REFERENCES patent.filing_packages (package_id),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id),
    from_status text NOT NULL,
    to_status text NOT NULL,
    actor_user_id text NOT NULL,
    reason text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL
);

CREATE FUNCTION patent.filing_packages_guard()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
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

CREATE TRIGGER filing_packages_guard
    BEFORE UPDATE ON patent.filing_packages
    FOR EACH ROW EXECUTE FUNCTION patent.filing_packages_guard();

ALTER TABLE patent.filing_packages ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.filing_packages FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.package_artifacts ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.package_artifacts FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.package_lifecycle_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.package_lifecycle_events FORCE ROW LEVEL SECURITY;

CREATE POLICY filing_packages_tenant ON patent.filing_packages
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND patent.matter_belongs_to_tenant(tenant_id, matter_id)
        AND (
            current_user = 'patent_schema'
            OR current_user = 'patent_worker'
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = filing_packages.matter_id
                   AND mm.tenant_id = filing_packages.tenant_id
                   AND mm.user_id = patent.app_user_id()
                   AND mm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND patent.matter_belongs_to_tenant(tenant_id, matter_id)
        AND (
            current_user = 'patent_schema'
            OR current_user = 'patent_worker'
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = filing_packages.matter_id
                   AND mm.tenant_id = filing_packages.tenant_id
                   AND mm.user_id = patent.app_user_id()
                   AND mm.revoked_at IS NULL
            )
        )
    );
CREATE POLICY filing_packages_ethical_wall_deny ON patent.filing_packages
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    )
    WITH CHECK (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    );

CREATE POLICY package_artifacts_tenant ON patent.package_artifacts
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND patent.matter_belongs_to_tenant(tenant_id, matter_id)
        AND (
            current_user IN ('patent_schema', 'patent_worker')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = package_artifacts.matter_id
                   AND mm.tenant_id = package_artifacts.tenant_id
                   AND mm.user_id = patent.app_user_id()
                   AND mm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND patent.matter_belongs_to_tenant(tenant_id, matter_id)
        AND (
            current_user IN ('patent_schema', 'patent_worker')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = package_artifacts.matter_id
                   AND mm.tenant_id = package_artifacts.tenant_id
                   AND mm.user_id = patent.app_user_id()
                   AND mm.revoked_at IS NULL
            )
        )
    );
CREATE POLICY package_artifacts_ethical_wall_deny ON patent.package_artifacts
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    )
    WITH CHECK (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    );

CREATE POLICY package_lifecycle_events_tenant ON patent.package_lifecycle_events
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND patent.matter_belongs_to_tenant(tenant_id, matter_id)
        AND (
            current_user IN ('patent_schema', 'patent_worker')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = package_lifecycle_events.matter_id
                   AND mm.tenant_id = package_lifecycle_events.tenant_id
                   AND mm.user_id = patent.app_user_id()
                   AND mm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND patent.matter_belongs_to_tenant(tenant_id, matter_id)
        AND (
            current_user IN ('patent_schema', 'patent_worker')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = package_lifecycle_events.matter_id
                   AND mm.tenant_id = package_lifecycle_events.tenant_id
                   AND mm.user_id = patent.app_user_id()
                   AND mm.revoked_at IS NULL
            )
        )
    );
CREATE POLICY package_lifecycle_events_ethical_wall_deny ON patent.package_lifecycle_events
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    )
    WITH CHECK (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    );

CREATE TRIGGER package_artifacts_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.package_artifacts
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER package_lifecycle_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.package_lifecycle_events
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

-- Staleness invalidation: supersede any live package whose gate facts, entity
-- proofs or adapter/rule/fee-schedule versions changed. Never deletes artifacts.
CREATE FUNCTION patent.invalidate_stale_filing_packages(
    p_matter_id uuid,
    p_versions jsonb,
    p_gate_snapshot jsonb,
    p_entity_snapshot jsonb,
    p_now timestamptz
)
RETURNS TABLE (package_id uuid, reason text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_actor text := COALESCE(patent.app_user_id(), 'system');
    v_pkg patent.filing_packages%ROWTYPE;
    v_reason text;
BEGIN
    IF v_tenant IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    FOR v_pkg IN
        SELECT * FROM patent.filing_packages fp
         WHERE fp.tenant_id = v_tenant AND fp.matter_id = p_matter_id
           AND fp.status NOT IN ('superseded')
         ORDER BY fp.created_at, fp.package_id
    LOOP
        v_reason := NULL;
        IF p_versions ? 'adapter_version' AND v_pkg.adapter_version <> (p_versions->>'adapter_version') THEN
            v_reason := 'adapter_version_changed';
        ELSIF p_versions ? 'rule_version' AND v_pkg.rule_version <> (p_versions->>'rule_version') THEN
            v_reason := 'rule_version_changed';
        ELSIF p_versions ? 'fee_schedule_version' AND v_pkg.fee_schedule_version <> (p_versions->>'fee_schedule_version') THEN
            v_reason := 'fee_schedule_version_changed';
        ELSIF p_gate_snapshot IS DISTINCT FROM v_pkg.gate_snapshot THEN
            v_reason := 'gate_facts_changed';
        ELSIF p_entity_snapshot IS DISTINCT FROM v_pkg.entity_snapshot THEN
            v_reason := 'entity_proofs_changed';
        END IF;
        IF v_reason IS NOT NULL THEN
            UPDATE patent.filing_packages
               SET status = 'superseded', status_changed_at = p_now, updated_at = p_now,
                   invalidation_reason = v_reason
             WHERE filing_packages.package_id = v_pkg.package_id;
            INSERT INTO patent.package_lifecycle_events
                (event_id, package_id, tenant_id, matter_id, from_status, to_status, actor_user_id, reason, details, created_at)
            VALUES (gen_random_uuid(), v_pkg.package_id, v_pkg.tenant_id, v_pkg.matter_id,
                    v_pkg.status, 'superseded', v_actor, v_reason,
                    jsonb_build_object('staleInvalidation', true), p_now);
            package_id := v_pkg.package_id;
            reason := v_reason;
            RETURN NEXT;
        END IF;
    END LOOP;
END;
$$;

-- ---------------------------------------------------------------------------
-- 2. Compliance bootstrap records/acceptances (#59)
-- ---------------------------------------------------------------------------

CREATE TABLE patent.compliance_bootstrap_records (
    record_key text NOT NULL CHECK (record_key IN (
        'terms', 'privacy', 'dpa', 'subprocessors', 'security', 'upl', 'security_contact'
    )),
    version text NOT NULL CHECK (char_length(btrim(version)) BETWEEN 1 AND 80),
    doc_type text NOT NULL CHECK (doc_type IN (
        'terms', 'privacy', 'dpa', 'subprocessors', 'security', 'upl', 'security_contact'
    )),
    title text NOT NULL,
    summary text NOT NULL,
    path text NOT NULL,
    content jsonb NOT NULL CHECK (jsonb_typeof(content) = 'object'),
    effective_at timestamptz NOT NULL,
    expires_at timestamptz,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (record_key, version),
    CHECK (expires_at IS NULL OR expires_at > effective_at)
);

INSERT INTO patent.compliance_bootstrap_records
    (record_key, version, doc_type, title, summary, path, content, effective_at, expires_at, active)
VALUES
    ('terms', '2026-01', 'terms', 'Terms of Service',
     'Public Phase 1 Terms of Service including UPL/no-privilege disclosures and no-autonomous-filing boundary.',
     '/legal/terms',
     jsonb_build_object(
       'versionLabel', '2026-01',
       'sections', jsonb_build_array(
         jsonb_build_object('heading', 'Software tools, not legal advice',
           'body', 'Patent Studio provides drafting software tools only. It is not a law firm and does not provide legal advice, legal representation, or patentability, validity, or non-infringement opinions.'),
         jsonb_build_object('heading', 'No privilege for unrepresented users',
           'body', 'Use by an unrepresented inventor does not create attorney-client privilege. US: 35 U.S.C. §33, 37 CFR §11.18(b), ABA Formal Opinion 512. India: Patents Act §§129/132.'),
         jsonb_build_object('heading', 'Human signature and filing boundary',
           'body', 'All signature fields remain blank. Patent Studio hard-blocks auto-generated /Name/ S-signatures, DSC/e-Sign insertion, and automated office submission. A human signs and files.'),
         jsonb_build_object('heading', 'Synthetic-only Phase 1',
           'body', 'Real invention material remains disabled until the fail-closed real-data unlock gate is satisfied by compliance, live US Audited ZDR, and Pydantic Evals release records.')
       )
     ), '2026-01-01T00:00:00Z', '2027-12-31T23:59:59Z', true),
    ('privacy', '2026-01', 'privacy', 'Privacy Policy',
     'Phase 1 Privacy Policy with US-only processing and ZDR-only model routing disclosures.',
     '/legal/privacy',
     jsonb_build_object(
       'versionLabel', '2026-01',
       'sections', jsonb_build_array(
         jsonb_build_object('heading', 'US-only processing',
           'body', 'Phase 1 processes and stores invention disclosures, uploads, and drafting content in the United States only. Non-US residents receive an explicit cross-border disclosure before upload.'),
         jsonb_build_object('heading', 'Zero Data Retention',
           'body', 'Model routing uses only US Audited Zero Data Retention endpoints with has_zdr=true, zeroDataRetention, disallowPromptTraining, and US inference regions.'),
         jsonb_build_object('heading', 'Retention and deletion',
           'body', 'Matter artifacts are retained until deletion. Retention windows, Litigation Hold, and Split-Key Crypto-Erasure apply as described in the DPA and security note.')
       )
     ), '2026-01-01T00:00:00Z', '2027-12-31T23:59:59Z', true),
    ('dpa', '2026-01', 'dpa', 'Data Processing Addendum',
     'Mode B processor DPA with ABA Formal Opinion 512 client-authority terms.',
     '/legal/dpa',
     jsonb_build_object(
       'versionLabel', '2026-01',
       'sections', jsonb_build_array(
         jsonb_build_object('heading', 'Processor role',
           'body', 'In Mode B, the firm acts as controller and warrants client authority; Patent Studio acts as a data processor.'),
         jsonb_build_object('heading', 'ABA Formal Opinion 512',
           'body', 'The firm confirms informed client consent covering AI assistance, human verification, zero data retention expectations, and supervision.'),
         jsonb_build_object('heading', 'Subprocessors',
           'body', 'A current subprocessor list is published and versioned; material changes receive 30-day notice before onboarding.')
       )
     ), '2026-01-01T00:00:00Z', '2027-12-31T23:59:59Z', true),
    ('subprocessors', '2026-01', 'subprocessors', 'Subprocessor List',
     'Versioned Phase 1 subprocessor inventory with US-only hosting and ZDR inference.',
     '/legal/subprocessors',
     jsonb_build_object(
       'versionLabel', '2026-01',
       'subprocessors', jsonb_build_array(
         jsonb_build_object('name', 'Vercel', 'purpose', 'Web hosting (US regions)', 'region', 'US'),
         jsonb_build_object('name', 'Neon', 'purpose', 'PostgreSQL data plane (US regions)', 'region', 'US'),
         jsonb_build_object('name', 'Render', 'purpose', 'Persistent worker runtime (US region)', 'region', 'US'),
         jsonb_build_object('name', 'WorkOS', 'purpose', 'Authentication and organization directory', 'region', 'US'),
         jsonb_build_object('name', 'Vercel AI Gateway', 'purpose', 'US Audited ZDR model routing (synthetic-only until unlock)', 'region', 'US')
       )
     ), '2026-01-01T00:00:00Z', '2027-12-31T23:59:59Z', true),
    ('security', '2026-01', 'security', 'US-only ZDR and Security Note',
     'Security note covering US-only hosting, Audited ZDR, has_zdr=false blocking, and content-free telemetry.',
     '/legal/security',
     jsonb_build_object(
       'versionLabel', '2026-01',
       'sections', jsonb_build_array(
         jsonb_build_object('heading', 'US-only residency',
           'body', 'Phase 1 runs in US regions only. Unsupported jurisdiction or non-US inference routes fail closed with zero fallback.'),
         jsonb_build_object('heading', 'US Audited ZDR catalog verification',
           'body', 'Live catalog checks verify Standard Audited ZDR headers and hard-block any model with has_zdr=false before any request is sent.'),
         jsonb_build_object('heading', 'Content-free telemetry',
           'body', 'Content-free telemetry: Logfire/OTel instrumentation sets include_content=False and include_binary_content=False; pgaudit uses log_parameter=off. Audit events carry codes, IDs, hashes and counts only.'),
         jsonb_build_object('heading', 'Security contact',
           'body', 'Report vulnerabilities or incidents to security@patent-studio.example (synthetic public contact; monitored operator inbox).')
       )
     ), '2026-01-01T00:00:00Z', '2027-12-31T23:59:59Z', true),
    ('upl', '2026-01', 'upl', 'UPL and No-Privilege Disclosures',
     'Version-pinned unauthorized-practice-of-law and no-privilege click-through disclosures.',
     '/legal/terms#upl',
     jsonb_build_object(
       'versionLabel', '2026-01',
       'jurisdictions', jsonb_build_array(
         jsonb_build_object('jurisdiction', 'US',
           'citations', jsonb_build_array('35 U.S.C. §33', '37 CFR §11.18(b)', 'ABA Formal Opinion 512'),
           'body', 'Patent Studio is software only, not a law firm. No attorney-client privilege is created for unrepresented users. Legal-risk waivers require a jurisdiction-matched Verified Practitioner.'),
         jsonb_build_object('jurisdiction', 'IN',
           'citations', jsonb_build_array('Patents Act §§129/132'),
           'body', 'Unregistered individuals and bodies corporate must not hold out as patent agents. The platform provides drafting tools only; a registered agent or the applicant signs and files.')
       )
     ), '2026-01-01T00:00:00Z', '2027-12-31T23:59:59Z', true),
    ('security_contact', '2026-01', 'security_contact', 'Security Contact',
     'Public security reporting contact and safe-harbor acknowledgement.',
     '/legal/security#contact',
     jsonb_build_object(
       'versionLabel', '2026-01',
       'contact', 'security@patent-studio.example',
       'body', 'Report suspected vulnerabilities or data incidents to security@patent-studio.example. Do not include customer invention content in reports.'
     ), '2026-01-01T00:00:00Z', '2027-12-31T23:59:59Z', true);

ALTER TABLE patent.compliance_bootstrap_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_bootstrap_records FORCE ROW LEVEL SECURITY;
CREATE POLICY compliance_bootstrap_records_read ON patent.compliance_bootstrap_records
    FOR SELECT TO PUBLIC USING (true);
CREATE POLICY compliance_bootstrap_records_owner_insert ON patent.compliance_bootstrap_records
    FOR INSERT TO PUBLIC WITH CHECK (current_user = 'patent_schema');
CREATE POLICY compliance_bootstrap_records_owner_update ON patent.compliance_bootstrap_records
    FOR UPDATE TO PUBLIC USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');

CREATE TABLE patent.compliance_bootstrap_acceptances (
    acceptance_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    user_id text NOT NULL CHECK (char_length(btrim(user_id)) BETWEEN 1 AND 200),
    record_key text NOT NULL,
    record_version text NOT NULL,
    attestation jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attestation) = 'object'),
    accepted_at timestamptz NOT NULL,
    FOREIGN KEY (record_key, record_version)
        REFERENCES patent.compliance_bootstrap_records (record_key, version)
);
CREATE INDEX compliance_bootstrap_acceptances_lookup
    ON patent.compliance_bootstrap_acceptances (tenant_id, user_id, record_key, record_version, accepted_at DESC);

ALTER TABLE patent.compliance_bootstrap_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_bootstrap_acceptances FORCE ROW LEVEL SECURITY;
CREATE POLICY compliance_bootstrap_acceptances_read ON patent.compliance_bootstrap_acceptances
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            user_id = patent.app_user_id()
            OR current_user = 'patent_schema'
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = compliance_bootstrap_acceptances.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
                   AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
            )
        )
    );
CREATE POLICY compliance_bootstrap_acceptances_owner_insert ON patent.compliance_bootstrap_acceptances
    FOR INSERT TO PUBLIC WITH CHECK (current_user = 'patent_schema');
CREATE TRIGGER compliance_bootstrap_acceptances_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.compliance_bootstrap_acceptances
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

CREATE FUNCTION patent.accept_compliance_bootstrap(
    p_record_key text,
    p_record_version text,
    p_attestation jsonb,
    p_now timestamptz
)
RETURNS TABLE (acceptance_id uuid, doc_type text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_doc patent.compliance_bootstrap_records%ROWTYPE;
    v_id uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT * INTO v_doc FROM patent.compliance_bootstrap_records r
     WHERE r.record_key = p_record_key AND r.version = p_record_version AND r.active;
    IF v_doc.record_key IS NULL THEN
        RAISE EXCEPTION 'invalid_compliance_version' USING ERRCODE = '22023';
    END IF;
    IF v_doc.expires_at IS NOT NULL AND v_doc.expires_at <= p_now THEN
        RAISE EXCEPTION 'compliance_record_expired' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.compliance_bootstrap_acceptances
        (acceptance_id, tenant_id, user_id, record_key, record_version, attestation, accepted_at)
    VALUES (v_id, v_tenant, v_user, p_record_key, p_record_version,
            COALESCE(p_attestation, '{}'::jsonb), p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, actor_user_id, event_type, subject_id, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, v_user, 'compliance_bootstrap_accepted', v_id::text,
            jsonb_build_object('recordKey', p_record_key, 'recordVersion', p_record_version), p_now);
    RETURN QUERY SELECT v_id, v_doc.doc_type;
END;
$$;

-- ---------------------------------------------------------------------------
-- 3. Live US Audited ZDR verification records (#59)
-- ---------------------------------------------------------------------------

CREATE TABLE patent.zdr_catalog_verifications (
    verification_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    catalog_version text NOT NULL CHECK (char_length(btrim(catalog_version)) BETWEEN 1 AND 120),
    endpoint text NOT NULL CHECK (char_length(btrim(endpoint)) BETWEEN 1 AND 200),
    status text NOT NULL CHECK (status IN ('passed', 'failed')),
    checked_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    evidence jsonb NOT NULL CHECK (jsonb_typeof(evidence) = 'object'),
    created_at timestamptz NOT NULL,
    CHECK (expires_at > checked_at),
    CHECK (expires_at <= checked_at + interval '30 days'),
    CHECK (status <> 'passed' OR (
        (evidence->>'hasZdr')::boolean = true
        AND (evidence->>'rejectedHasZdrFalse')::boolean = true
        AND (evidence->>'usOnly')::boolean = true
    ))
);

ALTER TABLE patent.zdr_catalog_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.zdr_catalog_verifications FORCE ROW LEVEL SECURITY;
CREATE POLICY zdr_catalog_verifications_read ON patent.zdr_catalog_verifications
    FOR SELECT TO PUBLIC USING (true);
CREATE POLICY zdr_catalog_verifications_owner_insert ON patent.zdr_catalog_verifications
    FOR INSERT TO PUBLIC WITH CHECK (current_user = 'patent_schema');
CREATE TRIGGER zdr_catalog_verifications_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.zdr_catalog_verifications
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

CREATE FUNCTION patent.record_zdr_catalog_verification(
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
    v_user text := patent.app_user_id();
    v_allowed boolean := false;
    v_id uuid := gen_random_uuid();
BEGIN
    IF v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.user_id = v_user AND tm.revoked_at IS NULL
           AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
    ) INTO v_allowed;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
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

-- ---------------------------------------------------------------------------
-- 4. Pydantic Evals release gate, fixtures, sign-offs and spend ledger (#58/#59)
-- ---------------------------------------------------------------------------

CREATE TABLE patent.eval_fixture_registry (
    fixture_id text PRIMARY KEY CHECK (fixture_id ~ '^EVAL-[A-Z0-9_]+-[0-9]{4}$'),
    suite_version text NOT NULL,
    fixture_type text NOT NULL CHECK (fixture_type IN (
        'E2E_MATTER', 'COMPONENT_CONTRACT', 'ARTIFACT_REGRESSION', 'ADVERSARIAL_JUDGE', 'NEGATIVE_CONTROL'
    )),
    tier text NOT NULL CHECK (tier IN ('T0', 'T1', 'T2')),
    lifecycle text NOT NULL DEFAULT 'draft' CHECK (lifecycle IN ('draft', 'calibrated', 'active', 'retired')),
    synthetic boolean NOT NULL DEFAULT true CHECK (synthetic),
    version integer NOT NULL DEFAULT 1 CHECK (version >= 1),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    retired_at timestamptz,
    CHECK ((lifecycle = 'retired') = (retired_at IS NOT NULL))
);

ALTER TABLE patent.eval_fixture_registry ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.eval_fixture_registry FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_fixture_registry_read ON patent.eval_fixture_registry
    FOR SELECT TO PUBLIC USING (true);
CREATE POLICY eval_fixture_registry_owner_insert ON patent.eval_fixture_registry
    FOR INSERT TO PUBLIC WITH CHECK (current_user = 'patent_schema');
CREATE POLICY eval_fixture_registry_owner_update ON patent.eval_fixture_registry
    FOR UPDATE TO PUBLIC USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY eval_fixture_registry_no_delete ON patent.eval_fixture_registry
    FOR DELETE TO PUBLIC USING (false);

CREATE FUNCTION patent.register_eval_fixture(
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

CREATE FUNCTION patent.transition_eval_fixture(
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

CREATE TABLE patent.eval_escaped_defects (
    defect_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    escaped_from_version text NOT NULL,
    description_code text NOT NULL,
    regression_fixture_id text REFERENCES patent.eval_fixture_registry (fixture_id),
    recorded_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL
);
ALTER TABLE patent.eval_escaped_defects ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.eval_escaped_defects FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_escaped_defects_read ON patent.eval_escaped_defects
    FOR SELECT TO PUBLIC USING (true);
CREATE POLICY eval_escaped_defects_owner_insert ON patent.eval_escaped_defects
    FOR INSERT TO PUBLIC WITH CHECK (current_user = 'patent_schema');
CREATE TRIGGER eval_escaped_defects_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.eval_escaped_defects
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

CREATE FUNCTION patent.record_escaped_defect(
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

CREATE TABLE patent.eval_tier_results (
    result_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    suite_version text NOT NULL,
    tier text NOT NULL CHECK (tier IN ('T0', 'T1', 'T2')),
    runner_version text NOT NULL,
    status text NOT NULL CHECK (status IN ('passed', 'failed')),
    repeats integer NOT NULL CHECK (repeats >= 1),
    summary jsonb NOT NULL CHECK (jsonb_typeof(summary) = 'object'),
    spend_cents integer NOT NULL CHECK (spend_cents >= 0),
    started_at timestamptz NOT NULL,
    finished_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    CHECK (finished_at >= started_at),
    CHECK (expires_at > finished_at),
    CHECK ((tier = 'T0' AND spend_cents = 0) OR (tier = 'T1' AND spend_cents <= 2500) OR (tier = 'T2' AND spend_cents <= 7500))
);

ALTER TABLE patent.eval_tier_results ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.eval_tier_results FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_tier_results_read ON patent.eval_tier_results
    FOR SELECT TO PUBLIC USING (true);
CREATE POLICY eval_tier_results_owner_insert ON patent.eval_tier_results
    FOR INSERT TO PUBLIC WITH CHECK (current_user = 'patent_schema');
CREATE TRIGGER eval_tier_results_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.eval_tier_results
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

CREATE FUNCTION patent.record_eval_tier_result(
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

CREATE TABLE patent.eval_calibration_signoffs (
    signoff_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    fixture_id text NOT NULL REFERENCES patent.eval_fixture_registry (fixture_id),
    suite_version text NOT NULL,
    benchmark_owner text NOT NULL CHECK (char_length(btrim(benchmark_owner)) BETWEEN 1 AND 200),
    reviewer_one text NOT NULL CHECK (char_length(btrim(reviewer_one)) BETWEEN 1 AND 200),
    reviewer_two text NOT NULL CHECK (char_length(btrim(reviewer_two)) BETWEEN 1 AND 200),
    practitioner_name text NOT NULL CHECK (char_length(btrim(practitioner_name)) BETWEEN 1 AND 200),
    practitioner_registration text NOT NULL CHECK (char_length(btrim(practitioner_registration)) BETWEEN 1 AND 120),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('US', 'IN')),
    rule_version text NOT NULL,
    signed_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
    created_at timestamptz NOT NULL,
    CHECK (reviewer_one <> reviewer_two),
    CHECK (benchmark_owner NOT IN (reviewer_one, reviewer_two)),
    CHECK (expires_at > signed_at AND expires_at <= signed_at + interval '12 months')
);

ALTER TABLE patent.eval_calibration_signoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.eval_calibration_signoffs FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_calibration_signoffs_read ON patent.eval_calibration_signoffs
    FOR SELECT TO PUBLIC USING (true);
CREATE POLICY eval_calibration_signoffs_owner_insert ON patent.eval_calibration_signoffs
    FOR INSERT TO PUBLIC WITH CHECK (current_user = 'patent_schema');
CREATE TRIGGER eval_calibration_signoffs_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.eval_calibration_signoffs
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

CREATE FUNCTION patent.record_eval_signoff(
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

CREATE TABLE patent.eval_spend_ledger (
    entry_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    suite_version text NOT NULL,
    tier text NOT NULL CHECK (tier IN ('T0', 'T1', 'T2')),
    window_key text NOT NULL CHECK (char_length(btrim(window_key)) BETWEEN 1 AND 120),
    run_id uuid NOT NULL,
    amount_cents integer NOT NULL CHECK (amount_cents >= 0),
    operator_rerun boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL
);

ALTER TABLE patent.eval_spend_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.eval_spend_ledger FORCE ROW LEVEL SECURITY;
CREATE POLICY eval_spend_ledger_read ON patent.eval_spend_ledger
    FOR SELECT TO PUBLIC USING (true);
CREATE POLICY eval_spend_ledger_owner_insert ON patent.eval_spend_ledger
    FOR INSERT TO PUBLIC WITH CHECK (current_user = 'patent_schema');
CREATE TRIGGER eval_spend_ledger_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.eval_spend_ledger
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

CREATE FUNCTION patent.reserve_eval_spend(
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

-- ---------------------------------------------------------------------------
-- 5. Fail-closed real-data unlock controls + hosted release records (#59)
-- ---------------------------------------------------------------------------

CREATE TABLE patent.release_gate_controls (
    control_id integer PRIMARY KEY DEFAULT 1 CHECK (control_id = 1),
    real_data_unlock_enabled boolean NOT NULL DEFAULT false,
    reason text,
    updated_by_user_id text,
    updated_at timestamptz NOT NULL DEFAULT '2026-01-01T00:00:00Z'
);
INSERT INTO patent.release_gate_controls (control_id, real_data_unlock_enabled) VALUES (1, false);

CREATE TABLE patent.real_data_unlock_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    enabled boolean NOT NULL,
    actor_user_id text NOT NULL,
    reason text NOT NULL,
    created_at timestamptz NOT NULL
);
ALTER TABLE patent.release_gate_controls ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.release_gate_controls FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.real_data_unlock_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.real_data_unlock_events FORCE ROW LEVEL SECURITY;
CREATE POLICY release_gate_controls_read ON patent.release_gate_controls
    FOR SELECT TO PUBLIC USING (true);
CREATE POLICY release_gate_controls_owner_update ON patent.release_gate_controls
    FOR UPDATE TO PUBLIC USING (current_user = 'patent_schema')
    WITH CHECK (current_user = 'patent_schema');
CREATE POLICY real_data_unlock_events_read ON patent.real_data_unlock_events
    FOR SELECT TO PUBLIC USING (true);
CREATE POLICY real_data_unlock_events_owner_insert ON patent.real_data_unlock_events
    FOR INSERT TO PUBLIC WITH CHECK (current_user = 'patent_schema');
CREATE TRIGGER real_data_unlock_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.real_data_unlock_events
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

CREATE FUNCTION patent.set_real_data_unlock(
    p_enabled boolean,
    p_reason text,
    p_now timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_user text := patent.app_user_id();
    v_allowed boolean := false;
BEGIN
    IF v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_reason IS NULL OR char_length(btrim(p_reason)) < 1 OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    SELECT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.user_id = v_user AND tm.revoked_at IS NULL
           AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
    ) INTO v_allowed;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    UPDATE patent.release_gate_controls
       SET real_data_unlock_enabled = p_enabled, reason = btrim(p_reason),
           updated_by_user_id = v_user, updated_at = p_now
     WHERE control_id = 1;
    INSERT INTO patent.real_data_unlock_events (event_id, enabled, actor_user_id, reason, created_at)
    VALUES (gen_random_uuid(), p_enabled, v_user, btrim(p_reason), p_now);
    RETURN p_enabled;
END;
$$;

CREATE TABLE patent.hosted_release_runs (
    run_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    target text NOT NULL CHECK (target IN ('local', 'staging', 'hosted')),
    suite_version text NOT NULL,
    status text NOT NULL CHECK (status IN ('passed', 'failed')),
    started_at timestamptz NOT NULL,
    finished_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    checks jsonb NOT NULL CHECK (jsonb_typeof(checks) = 'object'),
    report_sha256 text NOT NULL CHECK (report_sha256 ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL,
    CHECK (finished_at >= started_at),
    CHECK (expires_at > finished_at)
);
ALTER TABLE patent.hosted_release_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.hosted_release_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY hosted_release_runs_read ON patent.hosted_release_runs
    FOR SELECT TO PUBLIC USING (true);
CREATE POLICY hosted_release_runs_owner_insert ON patent.hosted_release_runs
    FOR INSERT TO PUBLIC WITH CHECK (current_user = 'patent_schema');
CREATE TRIGGER hosted_release_runs_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.hosted_release_runs
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

CREATE FUNCTION patent.record_hosted_release_run(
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

-- ---------------------------------------------------------------------------
-- 6. Revokes / grants (additive; keeps db/verify-roles.sql invariants)
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION patent.filing_packages_guard() FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.invalidate_stale_filing_packages(uuid, jsonb, jsonb, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.accept_compliance_bootstrap(text, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_zdr_catalog_verification(text, text, text, timestamptz, timestamptz, jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.register_eval_fixture(text, text, text, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.transition_eval_fixture(text, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_escaped_defect(text, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_eval_tier_result(text, text, text, text, integer, jsonb, integer, timestamptz, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_eval_signoff(text, text, text, text, text, text, text, text, text, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.reserve_eval_spend(text, text, text, uuid, integer, boolean, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.set_real_data_unlock(boolean, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_hosted_release_run(text, text, text, timestamptz, timestamptz, timestamptz, jsonb, text) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION patent.invalidate_stale_filing_packages(uuid, jsonb, jsonb, jsonb, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.accept_compliance_bootstrap(text, text, jsonb, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.record_zdr_catalog_verification(text, text, text, timestamptz, timestamptz, jsonb) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.register_eval_fixture(text, text, text, text, jsonb, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.transition_eval_fixture(text, text, jsonb, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.record_escaped_defect(text, text, text, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.record_eval_tier_result(text, text, text, text, integer, jsonb, integer, timestamptz, timestamptz, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.record_eval_signoff(text, text, text, text, text, text, text, text, text, timestamptz, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.reserve_eval_spend(text, text, text, uuid, integer, boolean, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.set_real_data_unlock(boolean, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.record_hosted_release_run(text, text, text, timestamptz, timestamptz, timestamptz, jsonb, text) TO patent_web, patent_worker;

GRANT SELECT ON patent.compliance_bootstrap_records, patent.compliance_bootstrap_acceptances,
      patent.zdr_catalog_verifications, patent.eval_fixture_registry, patent.eval_escaped_defects,
      patent.eval_tier_results, patent.eval_calibration_signoffs, patent.eval_spend_ledger,
      patent.release_gate_controls, patent.real_data_unlock_events, patent.hosted_release_runs,
      patent.filing_packages, patent.package_artifacts, patent.package_lifecycle_events
   TO patent_web, patent_worker;

GRANT INSERT (package_id, tenant_id, matter_id, created_by_user_id, jurisdiction, filing_kind,
              status, status_changed_at, created_at, updated_at, ir_revision, ir_revision_hash,
              parent_ir_revision, parent_ir_revision_hash, adapter_version, rule_version,
              fee_schedule_version, gate_snapshot, entity_snapshot, manifest, manifest_sha256,
              deadline_schedule)
   ON patent.filing_packages TO patent_web, patent_worker;
GRANT UPDATE (status, status_changed_at, updated_at, superseded_by, invalidation_reason,
              human_attested_by, human_attested_at)
   ON patent.filing_packages TO patent_web, patent_worker;
GRANT INSERT (artifact_id, package_id, tenant_id, matter_id, name, artifact_kind, mime_type,
              content, content_sha256, byte_size, created_at)
   ON patent.package_artifacts TO patent_web, patent_worker;
GRANT INSERT (event_id, package_id, tenant_id, matter_id, from_status, to_status,
              actor_user_id, reason, details, created_at)
   ON patent.package_lifecycle_events TO patent_web, patent_worker;

COMMIT;
