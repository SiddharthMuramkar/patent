-- Dual-mode tenancy: separate Tenant (legal/billing/RLS boundary) from WorkOS
-- Organization mapping; FORCE RLS on every tenant table for NOBYPASSRLS roles.
-- Apply directly as patent_schema after 021_frozen_drafting.sql.
BEGIN;

CREATE FUNCTION patent.app_tenant_id() RETURNS uuid
LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.tenant_id', true), '')::uuid $$;

CREATE FUNCTION patent.app_user_id() RETURNS text
LANGUAGE sql STABLE
AS $$ SELECT NULLIF(current_setting('app.user_id', true), '') $$;

CREATE FUNCTION patent.request_now() RETURNS timestamptz
LANGUAGE sql STABLE
AS $$ SELECT COALESCE(NULLIF(current_setting('app.now', true), '')::timestamptz, clock_timestamp()) $$;

CREATE FUNCTION patent.deny_mutation() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
    -- Internal schema-owned purge/handoff functions may cascade deletes through
    -- append-only child tables; runtime roles cannot set this bypass because
    -- current_user is the function owner (patent_schema) only in SECURITY DEFINER.
    IF current_user = 'patent_schema'
       AND (current_setting('app.system_matter_purge', true) = 'on'
            OR current_setting('app.system_matter_handoff', true) = 'on') THEN
        IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
        IF TG_OP = 'UPDATE' THEN RETURN NEW; END IF;
        RETURN NULL;
    END IF;
    RAISE EXCEPTION 'append_only_table' USING ERRCODE = '55000';
END;
$$;

CREATE TABLE patent.tenants (
    tenant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_kind text NOT NULL CHECK (tenant_kind IN ('personal', 'firm')),
    display_name text NOT NULL CHECK (char_length(btrim(display_name)) BETWEEN 1 AND 200),
    personal_owner_user_id text CHECK (personal_owner_user_id IS NULL OR char_length(btrim(personal_owner_user_id)) BETWEEN 1 AND 200),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((tenant_kind = 'personal') = (personal_owner_user_id IS NOT NULL))
);
CREATE UNIQUE INDEX tenants_personal_owner_unique
    ON patent.tenants (personal_owner_user_id) WHERE personal_owner_user_id IS NOT NULL;

CREATE TABLE patent.workos_organizations (
    workos_org_id text PRIMARY KEY CHECK (char_length(btrim(workos_org_id)) BETWEEN 1 AND 200),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    organization_name text NOT NULL CHECK (char_length(btrim(organization_name)) BETWEEN 1 AND 200),
    created_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX workos_organizations_tenant ON patent.workos_organizations (tenant_id);

CREATE TABLE patent.tenant_members (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    user_id text NOT NULL,
    org_role text NOT NULL CHECK (org_role IN ('tenant_owner', 'tenant_admin', 'practitioner', 'searcher', 'member')),
    is_compliance_actor boolean NOT NULL DEFAULT false,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE patent.user_profiles (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    user_id text NOT NULL,
    residence_jurisdiction text NOT NULL CHECK (residence_jurisdiction IN ('US', 'IN', 'EU')),
    declared_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, user_id)
);

CREATE TABLE patent.matters (
    matter_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    title text NOT NULL CHECK (char_length(btrim(title)) BETWEEN 1 AND 200),
    owner_user_id text NOT NULL,
    created_by_user_id text NOT NULL,
    derived_from_matter_id uuid REFERENCES patent.matters (matter_id),
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX matters_tenant ON patent.matters (tenant_id);

CREATE TABLE patent.matter_members (
    member_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    user_id text NOT NULL,
    role text NOT NULL CHECK (role IN ('matter_lead', 'practitioner_reviewer', 'inventor_attester', 'applicant_attester', 'guest_reader')),
    is_external_guest boolean NOT NULL DEFAULT false,
    external_tenant_id uuid REFERENCES patent.tenants (tenant_id),
    granted_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz,
    revoked_by_user_id text,
    revoke_reason text,
    CHECK (is_external_guest = (external_tenant_id IS NOT NULL))
);
CREATE UNIQUE INDEX matter_members_active_internal
    ON patent.matter_members (matter_id, user_id, role)
    WHERE revoked_at IS NULL AND NOT is_external_guest;
CREATE UNIQUE INDEX matter_members_active_external
    ON patent.matter_members (matter_id, user_id, role, external_tenant_id)
    WHERE revoked_at IS NULL AND is_external_guest;

CREATE TABLE patent.matter_uploads (
    upload_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    uploaded_by_user_id text NOT NULL,
    filename text NOT NULL CHECK (char_length(btrim(filename)) BETWEEN 1 AND 255),
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    byte_size integer NOT NULL CHECK (byte_size > 0),
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.audit_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid,
    actor_user_id text NOT NULL,
    event_type text NOT NULL CHECK (char_length(btrim(event_type)) BETWEEN 1 AND 80),
    subject_id text,
    reason text,
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL
);
CREATE INDEX audit_events_tenant_created ON patent.audit_events (tenant_id, created_at);

CREATE TABLE patent.ethical_wall_blocks (
    block_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    blocked_user_id text NOT NULL CHECK (char_length(btrim(blocked_user_id)) BETWEEN 1 AND 200),
    created_by_user_id text NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    created_at timestamptz NOT NULL
);
CREATE UNIQUE INDEX ethical_wall_blocks_active
    ON patent.ethical_wall_blocks (tenant_id, matter_id, blocked_user_id);

CREATE TABLE patent.break_glass_sessions (
    session_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    subject_user_id text NOT NULL,
    requested_by_user_id text NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CHECK (expires_at > created_at AND expires_at <= created_at + interval '4 hours')
);

CREATE TABLE patent.break_glass_approvals (
    approval_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    session_id uuid NOT NULL REFERENCES patent.break_glass_sessions (session_id) ON DELETE CASCADE,
    approver_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (session_id, approver_user_id)
);

CREATE TABLE patent.matter_handoffs (
    handoff_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    target_tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    target_user_id text NOT NULL,
    requested_by_user_id text NOT NULL,
    reason text,
    status text NOT NULL CHECK (status IN ('guest_granted', 'transferred', 'copied')),
    guest_member_id uuid,
    result_matter_id uuid,
    decision_mode text CHECK (decision_mode IS NULL OR decision_mode IN ('transfer', 'copy')),
    decision_reason text,
    decided_by_user_id text,
    decided_at timestamptz,
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.practitioner_verifications (
    verification_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    user_id text NOT NULL,
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('US', 'IN')),
    registration_number text NOT NULL CHECK (char_length(btrim(registration_number)) BETWEEN 1 AND 120),
    register_name text NOT NULL CHECK (char_length(btrim(register_name)) BETWEEN 1 AND 200),
    evidence jsonb NOT NULL CHECK (
        jsonb_typeof(evidence) = 'object'
        AND evidence ? 'sourceUrl'
        AND evidence ? 'checkedAt'
        AND evidence ? 'snapshotSha256'
    ),
    verified_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    created_at timestamptz NOT NULL,
    CHECK (expires_at > verified_at AND expires_at <= verified_at + interval '12 months')
);
CREATE INDEX practitioner_verifications_lookup
    ON patent.practitioner_verifications (tenant_id, user_id, jurisdiction, expires_at DESC);

CREATE TABLE patent.practitioner_authority_actions (
    action_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    actor_user_id text NOT NULL,
    action_type text NOT NULL CHECK (action_type IN (
        'legal_risk_soft_tier_waiver', 'final_materiality_approval', 'legal_fact_override'
    )),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('US', 'IN')),
    verification_id uuid NOT NULL REFERENCES patent.practitioner_verifications (verification_id),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    details jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.compliance_policies (
    policy_key text NOT NULL CHECK (char_length(btrim(policy_key)) BETWEEN 1 AND 80),
    version text NOT NULL CHECK (char_length(btrim(version)) BETWEEN 1 AND 80),
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('US', 'IN', 'EU', 'GLOBAL')),
    title text NOT NULL,
    summary text NOT NULL,
    citations jsonb NOT NULL CHECK (jsonb_typeof(citations) = 'array' AND jsonb_array_length(citations) > 0),
    required_for text NOT NULL,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (policy_key, version, jurisdiction)
);

CREATE TABLE patent.policy_acceptances (
    acceptance_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    user_id text NOT NULL,
    policy_key text NOT NULL,
    policy_version text NOT NULL,
    jurisdiction text NOT NULL,
    citations jsonb NOT NULL,
    attestation jsonb NOT NULL DEFAULT '{}'::jsonb,
    accepted_at timestamptz NOT NULL,
    FOREIGN KEY (policy_key, policy_version, jurisdiction)
        REFERENCES patent.compliance_policies (policy_key, version, jurisdiction)
);
CREATE INDEX policy_acceptances_lookup
    ON patent.policy_acceptances (tenant_id, user_id, policy_key, jurisdiction, accepted_at DESC);

CREATE TABLE patent.client_authority_attestations (
    attestation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid,
    user_id text NOT NULL,
    policy_key text NOT NULL,
    policy_version text NOT NULL,
    jurisdiction text NOT NULL,
    client_authority_warranted boolean NOT NULL CHECK (client_authority_warranted),
    zdr_informed_consent boolean NOT NULL CHECK (zdr_informed_consent),
    citations jsonb NOT NULL,
    attestation jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_at timestamptz NOT NULL,
    FOREIGN KEY (policy_key, policy_version, jurisdiction)
        REFERENCES patent.compliance_policies (policy_key, version, jurisdiction)
);

CREATE TABLE patent.cross_border_disclosures (
    disclosure_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    user_id text NOT NULL,
    residence_jurisdiction text NOT NULL CHECK (residence_jurisdiction IN ('IN', 'EU')),
    policy_key text NOT NULL,
    policy_version text NOT NULL,
    jurisdiction text NOT NULL,
    us_only_acknowledged boolean NOT NULL CHECK (us_only_acknowledged),
    citations jsonb NOT NULL,
    accepted_at timestamptz NOT NULL,
    FOREIGN KEY (policy_key, policy_version, jurisdiction)
        REFERENCES patent.compliance_policies (policy_key, version, jurisdiction)
);

-- RLS: every tenant table is ENABLE + FORCE row level security so even the
-- table owner is constrained. Tenant GUCs are always set with is_local=true.
ALTER TABLE patent.tenants ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.tenants FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.workos_organizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.workos_organizations FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.tenant_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.tenant_members FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.user_profiles ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.user_profiles FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.matters ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.matters FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_members ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_members FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_uploads ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_uploads FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.audit_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.audit_events FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.ethical_wall_blocks ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.ethical_wall_blocks FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.break_glass_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.break_glass_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.break_glass_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.break_glass_approvals FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_handoffs FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.practitioner_verifications ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.practitioner_verifications FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.practitioner_authority_actions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.practitioner_authority_actions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.policy_acceptances ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.policy_acceptances FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.client_authority_attestations ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.client_authority_attestations FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.cross_border_disclosures ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.cross_border_disclosures FORCE ROW LEVEL SECURITY;

CREATE FUNCTION patent.matter_belongs_to_tenant(p_tenant uuid, p_matter uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_old_matter text := current_setting('app.lookup_matter_id', true);
    v_exists boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL THEN
        RETURN false;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = p_tenant
    ) INTO v_exists;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_matter, ''), true);
    RETURN COALESCE(v_exists, false);
END;
$$;

CREATE FUNCTION patent.can_manage_matter_members(p_tenant uuid, p_matter uuid)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_caller text := patent.app_user_id();
    v_ok boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL OR v_caller IS NULL OR btrim(v_caller) = '' THEN
        RETURN false;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = p_tenant AND tm.user_id = v_caller AND tm.revoked_at IS NULL
           AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
    ) OR EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.tenant_id = p_tenant AND mm.matter_id = p_matter AND mm.user_id = v_caller
           AND mm.revoked_at IS NULL AND NOT mm.is_external_guest AND mm.role = 'matter_lead'
    ) INTO v_ok;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    RETURN COALESCE(v_ok, false);
END;
$$;

CREATE FUNCTION patent.matter_member_insert_allowed(
    p_tenant uuid,
    p_matter uuid,
    p_user_id text,
    p_granted_by text,
    p_is_external boolean
)
RETURNS boolean
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_old_matter text := current_setting('app.lookup_matter_id', true);
    v_caller text := patent.app_user_id();
    v_created_by text;
    v_has_members boolean;
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL OR v_caller IS NULL OR btrim(v_caller) = '' THEN
        RETURN false;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    SELECT m.created_by_user_id INTO v_created_by
      FROM patent.matters m
     WHERE m.matter_id = p_matter AND m.tenant_id = p_tenant;
    IF v_created_by IS NULL THEN
        PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
        PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_matter, ''), true);
        RETURN false;
    END IF;
    IF patent.can_manage_matter_members(p_tenant, p_matter) THEN
        PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
        PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_matter, ''), true);
        RETURN true;
    END IF;
    IF p_user_id = v_caller AND p_granted_by = v_caller AND p_is_external = false
       AND v_created_by = v_caller THEN
        SELECT EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.tenant_id = p_tenant AND mm.matter_id = p_matter AND mm.revoked_at IS NULL
        ) INTO v_has_members;
        IF NOT COALESCE(v_has_members, true) THEN
            PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
            PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_matter, ''), true);
            RETURN true;
        END IF;
    END IF;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_matter, ''), true);
    RETURN false;
END;
$$;

CREATE POLICY tenants_isolation ON patent.tenants
    FOR ALL TO PUBLIC
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());
CREATE POLICY tenants_owner_lookup ON patent.tenants
    FOR SELECT TO PUBLIC
    USING (current_user = 'patent_schema'
        AND personal_owner_user_id = NULLIF(current_setting('app.lookup_personal_user_id', true), ''));

CREATE POLICY workos_orgs_select ON patent.workos_organizations
    FOR SELECT TO PUBLIC
    USING (tenant_id = patent.app_tenant_id()
        OR (current_user = 'patent_schema'
            AND workos_org_id = NULLIF(current_setting('app.lookup_org_id', true), '')));
CREATE POLICY workos_orgs_insert ON patent.workos_organizations
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY tenant_members_isolation ON patent.tenant_members
    FOR ALL TO PUBLIC
    USING (tenant_id = patent.app_tenant_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY user_profiles_select ON patent.user_profiles
    FOR SELECT TO PUBLIC
    USING (tenant_id = patent.app_tenant_id());
CREATE POLICY user_profiles_insert ON patent.user_profiles
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id() AND user_id = patent.app_user_id());
CREATE POLICY user_profiles_update ON patent.user_profiles
    FOR UPDATE TO PUBLIC
    USING (tenant_id = patent.app_tenant_id() AND user_id = patent.app_user_id())
    WITH CHECK (tenant_id = patent.app_tenant_id() AND user_id = patent.app_user_id());

CREATE POLICY matters_access ON patent.matters
    FOR ALL TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matters.matter_id AND mm.tenant_id = matters.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            ))
        OR EXISTS (
            SELECT 1 FROM patent.matter_members gm
             WHERE gm.matter_id = matters.matter_id
               AND gm.user_id = patent.app_user_id()
               AND gm.revoked_at IS NULL
               AND gm.is_external_guest
               AND gm.external_tenant_id = patent.app_tenant_id()
        )
    )
    WITH CHECK (
        (tenant_id = patent.app_tenant_id()
            AND EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matters.matter_id AND mm.tenant_id = matters.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            ))
        OR (tenant_id = patent.app_tenant_id()
            AND NOT EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matters.matter_id AND mm.revoked_at IS NULL
            ))
    );
CREATE POLICY matters_owner_lookup ON patent.matters
    FOR SELECT TO PUBLIC
    USING (current_user = 'patent_schema'
        AND matter_id = NULLIF(current_setting('app.lookup_matter_id', true), '')::uuid);

CREATE POLICY matter_members_select ON patent.matter_members
    FOR SELECT TO PUBLIC
    USING (
        (tenant_id = patent.app_tenant_id() AND user_id = patent.app_user_id())
        OR (is_external_guest AND external_tenant_id = patent.app_tenant_id() AND user_id = patent.app_user_id())
    );
CREATE POLICY matter_members_owner_tenant ON patent.matter_members
    FOR SELECT TO PUBLIC
    USING (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id());
CREATE POLICY matter_members_insert ON patent.matter_members
    FOR INSERT TO PUBLIC
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND patent.matter_belongs_to_tenant(tenant_id, matter_id)
        AND (
            (current_user = 'patent_schema'
                AND COALESCE(current_setting('app.system_matter_member_write', true), '') = 'on')
            OR patent.matter_member_insert_allowed(
                tenant_id, matter_id, user_id, granted_by_user_id, is_external_guest
            )
        )
    );
CREATE POLICY matter_members_update ON patent.matter_members
    FOR UPDATE TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND patent.matter_belongs_to_tenant(tenant_id, matter_id)
        AND patent.can_manage_matter_members(tenant_id, matter_id)
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND patent.matter_belongs_to_tenant(tenant_id, matter_id)
    );
CREATE POLICY matter_members_delete ON patent.matter_members
    FOR DELETE TO PUBLIC
    USING (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id());

CREATE POLICY matter_uploads_select ON patent.matter_uploads
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = matter_uploads.matter_id AND mm.tenant_id = matter_uploads.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );
CREATE POLICY matter_uploads_insert ON patent.matter_uploads
    FOR INSERT TO PUBLIC
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = matter_uploads.matter_id AND mm.tenant_id = matter_uploads.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );
CREATE POLICY matter_uploads_delete ON patent.matter_uploads
    FOR DELETE TO PUBLIC
    USING (tenant_id = patent.app_tenant_id());

CREATE POLICY audit_events_select ON patent.audit_events
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            (matter_id IS NULL AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = audit_events.tenant_id AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
            ))
            OR (matter_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = audit_events.matter_id AND mm.tenant_id = audit_events.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            ))
        )
    );
CREATE POLICY audit_events_insert ON patent.audit_events
    FOR INSERT TO PUBLIC
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND actor_user_id = patent.app_user_id()
        AND (
            current_user = 'patent_schema'
            OR (matter_id IS NULL AND EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = audit_events.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            ))
            OR (matter_id IS NOT NULL AND EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = audit_events.matter_id
                   AND mm.tenant_id = audit_events.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            ))
        )
    );

CREATE POLICY ethical_wall_blocks_select ON patent.ethical_wall_blocks
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user = 'patent_schema'
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = ethical_wall_blocks.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
            )
        )
    );
CREATE POLICY ethical_wall_blocks_insert ON patent.ethical_wall_blocks
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY break_glass_sessions_select ON patent.break_glass_sessions
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user = 'patent_schema'
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = break_glass_sessions.matter_id
                   AND mm.tenant_id = break_glass_sessions.tenant_id
                   AND mm.user_id = patent.app_user_id()
                   AND mm.revoked_at IS NULL
            )
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = break_glass_sessions.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
            )
        )
    );
CREATE POLICY break_glass_sessions_insert ON patent.break_glass_sessions
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY break_glass_approvals_select ON patent.break_glass_approvals
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user = 'patent_schema'
            OR EXISTS (
                SELECT 1 FROM patent.break_glass_sessions s
                 WHERE s.session_id = break_glass_approvals.session_id
                   AND s.tenant_id = break_glass_approvals.tenant_id
                   AND (
                       EXISTS (
                           SELECT 1 FROM patent.matter_members mm
                            WHERE mm.matter_id = s.matter_id
                              AND mm.tenant_id = s.tenant_id
                              AND mm.user_id = patent.app_user_id()
                              AND mm.revoked_at IS NULL
                       )
                       OR EXISTS (
                           SELECT 1 FROM patent.tenant_members tm
                            WHERE tm.tenant_id = break_glass_approvals.tenant_id
                              AND tm.user_id = patent.app_user_id()
                              AND tm.revoked_at IS NULL
                              AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
                       )
                   )
            )
        )
    );
CREATE POLICY break_glass_approvals_insert ON patent.break_glass_approvals
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY matter_handoffs_select ON patent.matter_handoffs
    FOR SELECT TO PUBLIC
    USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR (tenant_id = patent.app_tenant_id() AND requested_by_user_id = patent.app_user_id())
        OR (tenant_id = patent.app_tenant_id() AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = matter_handoffs.matter_id
               AND mm.tenant_id = matter_handoffs.tenant_id
               AND mm.user_id = patent.app_user_id()
               AND mm.revoked_at IS NULL
        ))
        OR (target_tenant_id = patent.app_tenant_id() AND target_user_id = patent.app_user_id())
    );
CREATE POLICY matter_handoffs_insert ON patent.matter_handoffs
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id() AND requested_by_user_id = patent.app_user_id());
CREATE POLICY matter_handoffs_update ON patent.matter_handoffs
    FOR UPDATE TO PUBLIC
    USING (tenant_id = patent.app_tenant_id() AND requested_by_user_id = patent.app_user_id())
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY practitioner_verifications_select ON patent.practitioner_verifications
    FOR SELECT TO PUBLIC
    USING (tenant_id = patent.app_tenant_id());
CREATE POLICY practitioner_verifications_insert ON patent.practitioner_verifications
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY practitioner_authority_actions_select ON patent.practitioner_authority_actions
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = practitioner_authority_actions.matter_id
                   AND mm.tenant_id = practitioner_authority_actions.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = patent.app_tenant_id() AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
            )
        )
    );
CREATE POLICY practitioner_authority_actions_insert ON patent.practitioner_authority_actions
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id());

CREATE POLICY policy_acceptances_select ON patent.policy_acceptances
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            user_id = patent.app_user_id()
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = patent.app_tenant_id() AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
            )
        )
    );
CREATE POLICY policy_acceptances_insert ON patent.policy_acceptances
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id() AND user_id = patent.app_user_id());

CREATE POLICY client_authority_attestations_select ON patent.client_authority_attestations
    FOR SELECT TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user = 'patent_schema'
            OR user_id = patent.app_user_id()
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = client_authority_attestations.matter_id
                   AND mm.tenant_id = client_authority_attestations.tenant_id
                   AND mm.user_id = patent.app_user_id()
                   AND mm.revoked_at IS NULL
            )
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = client_authority_attestations.tenant_id
                   AND tm.user_id = patent.app_user_id()
                   AND tm.revoked_at IS NULL
                   AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
            )
        )
    );
CREATE POLICY client_authority_attestations_insert ON patent.client_authority_attestations
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id() AND user_id = patent.app_user_id());

CREATE POLICY cross_border_disclosures_select ON patent.cross_border_disclosures
    FOR SELECT TO PUBLIC
    USING (tenant_id = patent.app_tenant_id() AND user_id = patent.app_user_id());
CREATE POLICY cross_border_disclosures_insert ON patent.cross_border_disclosures
    FOR INSERT TO PUBLIC
    WITH CHECK (tenant_id = patent.app_tenant_id() AND user_id = patent.app_user_id());

CREATE TRIGGER audit_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.audit_events
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER ethical_wall_blocks_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.ethical_wall_blocks
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER break_glass_sessions_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.break_glass_sessions
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER break_glass_approvals_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.break_glass_approvals
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER practitioner_verifications_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.practitioner_verifications
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER practitioner_authority_actions_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.practitioner_authority_actions
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER policy_acceptances_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.policy_acceptances
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER client_authority_attestations_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.client_authority_attestations
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER cross_border_disclosures_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.cross_border_disclosures
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

-- Ethical-wall evaluator owned by the NOLOGIN BYPASSRLS patent_wall_eval role:
-- it reads wall/break-glass tables without RLS recursion and without any
-- caller-settable GUC flag. A blocked user (including Org Admins) is denied
-- unless a reasoned, time-bounded, dual-approved break-glass session by two
-- distinct non-blocked admins/compliance actors is active at patent.request_now().
CREATE FUNCTION patent.ethical_wall_denied(p_tenant uuid, p_matter uuid, p_user text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_blocked boolean;
    v_valid boolean;
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL OR p_user IS NULL OR btrim(p_user) = '' THEN
        RETURN false;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.ethical_wall_blocks b
         WHERE b.tenant_id = p_tenant AND b.matter_id = p_matter AND b.blocked_user_id = p_user
    ) INTO v_blocked;
    IF NOT v_blocked THEN
        PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
        RETURN false;
    END IF;
    SELECT EXISTS (
        SELECT 1 FROM patent.break_glass_sessions s
         WHERE s.tenant_id = p_tenant AND s.matter_id = p_matter AND s.subject_user_id = p_user
           AND s.created_at <= patent.request_now()
           AND s.expires_at > patent.request_now()
           AND s.expires_at <= s.created_at + interval '4 hours'
           AND char_length(btrim(s.reason)) > 0
           AND (
               SELECT count(DISTINCT a.approver_user_id)
                 FROM patent.break_glass_approvals a
                 JOIN patent.tenant_members tm
                   ON tm.tenant_id = a.tenant_id AND tm.user_id = a.approver_user_id AND tm.revoked_at IS NULL
                WHERE a.session_id = s.session_id AND a.tenant_id = p_tenant
                  AND a.approver_user_id <> s.subject_user_id
                  AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
                  AND NOT EXISTS (
                      SELECT 1 FROM patent.ethical_wall_blocks ab
                       WHERE ab.tenant_id = p_tenant AND ab.matter_id = p_matter
                         AND ab.blocked_user_id = a.approver_user_id
                  )
           ) >= 2
    ) INTO v_valid;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    RETURN NOT v_valid;
END;
$$;

CREATE POLICY matters_ethical_wall_deny ON patent.matters
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY matter_members_ethical_wall_deny ON patent.matter_members
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY matter_uploads_ethical_wall_deny ON patent.matter_uploads
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY audit_events_ethical_wall_deny ON patent.audit_events
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (matter_id IS NULL OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (matter_id IS NULL OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY ethical_wall_blocks_ethical_wall_deny ON patent.ethical_wall_blocks
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY practitioner_authority_actions_ethical_wall_deny ON patent.practitioner_authority_actions
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY matter_handoffs_ethical_wall_deny ON patent.matter_handoffs
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
        AND NOT patent.ethical_wall_denied(target_tenant_id, matter_id, patent.app_user_id())
    )
    WITH CHECK (
        NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
        AND NOT patent.ethical_wall_denied(target_tenant_id, matter_id, patent.app_user_id())
    );
CREATE POLICY client_authority_attestations_ethical_wall_deny ON patent.client_authority_attestations
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (matter_id IS NULL OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (matter_id IS NULL OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY break_glass_sessions_ethical_wall_deny ON patent.break_glass_sessions
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    )
    WITH CHECK (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    );
CREATE POLICY break_glass_approvals_ethical_wall_deny ON patent.break_glass_approvals
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        EXISTS (
            SELECT 1 FROM patent.break_glass_sessions s
             WHERE s.session_id = break_glass_approvals.session_id
               AND s.tenant_id = break_glass_approvals.tenant_id
        )
    )
    WITH CHECK (
        EXISTS (
            SELECT 1 FROM patent.break_glass_sessions s
             WHERE s.session_id = break_glass_approvals.session_id
               AND s.tenant_id = break_glass_approvals.tenant_id
        )
    );

-- SECURITY DEFINER provisioning: resolves or creates the 1:1 personal/firm
-- Tenant + WorkOS Organization mapping atomically and idempotently. Sets the
-- transaction-local tenant/user GUCs only for its own writes and restores them.
CREATE FUNCTION patent.provision_identity(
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
    v_requested_role text;
    v_display text;
    v_is_personal boolean;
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
        SELECT tm.org_role INTO v_role
          FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = p_user_id AND tm.revoked_at IS NULL;
        IF v_role IS NULL THEN
            IF v_kind = 'personal' THEN
                RAISE EXCEPTION 'personal_org_forbidden' USING ERRCODE = '42501';
            END IF;
            v_requested_role := CASE WHEN p_org_role IN ('tenant_owner', 'tenant_admin', 'practitioner', 'searcher', 'member')
                                     THEN p_org_role ELSE 'member' END;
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
            v_role := CASE WHEN p_org_role IN ('tenant_owner', 'tenant_admin', 'practitioner', 'searcher', 'member')
                           THEN p_org_role ELSE 'tenant_owner' END;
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
    END IF;

    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    PERFORM set_config('app.user_id', COALESCE(v_old_user, ''), true);
    PERFORM set_config('app.lookup_org_id', COALESCE(v_old_lookup, ''), true);

    RETURN QUERY SELECT v_tenant, v_kind, v_org_key, v_role, v_owner;
END;
$$;

CREATE FUNCTION patent.tenant_info(p_tenant uuid)
RETURNS TABLE (tenant_kind text, personal_owner_user_id text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_caller text := patent.app_user_id();
    v_kind text;
    v_owner text;
    v_allowed boolean := false;
BEGIN
    IF p_tenant IS NULL OR v_caller IS NULL OR btrim(v_caller) = ''
       OR p_tenant IS DISTINCT FROM patent.app_tenant_id() THEN
        RETURN;
    END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    SELECT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = p_tenant AND tm.user_id = v_caller AND tm.revoked_at IS NULL
    ) INTO v_allowed;
    IF v_allowed THEN
        SELECT t.tenant_kind, t.personal_owner_user_id INTO v_kind, v_owner
          FROM patent.tenants t WHERE t.tenant_id = p_tenant;
    END IF;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    IF v_kind IS NOT NULL THEN
        RETURN QUERY SELECT v_kind, v_owner;
    END IF;
END;
$$;

CREATE FUNCTION patent.block_ethical_wall(
    p_matter uuid,
    p_blocked_user text,
    p_reason text,
    p_now timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_allowed boolean := false;
    v_block_id uuid := gen_random_uuid();
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_blocked_user IS NULL OR btrim(p_blocked_user) = '' OR char_length(btrim(p_blocked_user)) > 200 THEN
        RAISE EXCEPTION 'blocked_user_required' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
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
    IF NOT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = v_tenant
    ) THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
    INSERT INTO patent.ethical_wall_blocks
        (block_id, tenant_id, matter_id, blocked_user_id, created_by_user_id, reason, created_at)
    VALUES (v_block_id, v_tenant, p_matter, btrim(p_blocked_user), v_user, btrim(p_reason), p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'ethical_wall_blocked', v_block_id::text,
            btrim(p_reason), jsonb_build_object('blockedUserId', btrim(p_blocked_user)), p_now);
    RETURN v_block_id;
END;
$$;

CREATE FUNCTION patent.request_break_glass(
    p_matter uuid,
    p_subject_user text,
    p_reason text,
    p_now timestamptz,
    p_hours integer DEFAULT 4
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_session_id uuid := gen_random_uuid();
    v_expires timestamptz;
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_subject_user IS NULL OR btrim(p_subject_user) = '' THEN
        RAISE EXCEPTION 'subject_required' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    IF p_hours IS NULL OR p_hours < 1 OR p_hours > 4 THEN
        RAISE EXCEPTION 'break_glass_duration_invalid' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = v_user AND tm.revoked_at IS NULL
    ) THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = btrim(p_subject_user) AND tm.revoked_at IS NULL
    ) THEN
        RAISE EXCEPTION 'subject_not_member' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    IF NOT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = v_tenant
    ) THEN
        PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
    IF patent.ethical_wall_denied(v_tenant, p_matter, v_user) THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    v_expires := p_now + make_interval(hours => p_hours);
    INSERT INTO patent.break_glass_sessions
        (session_id, tenant_id, matter_id, subject_user_id, requested_by_user_id, reason, created_at, expires_at)
    VALUES (v_session_id, v_tenant, p_matter, btrim(p_subject_user), v_user, btrim(p_reason), p_now, v_expires);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'break_glass_requested', v_session_id::text,
            btrim(p_reason), jsonb_build_object('subjectUserId', btrim(p_subject_user), 'hours', p_hours), p_now);
    RETURN v_session_id;
END;
$$;

CREATE FUNCTION patent.approve_break_glass(p_session uuid, p_now timestamptz)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_session patent.break_glass_sessions%ROWTYPE;
    v_allowed boolean := false;
    v_approval_id uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT * INTO v_session FROM patent.break_glass_sessions s
     WHERE s.session_id = p_session AND s.tenant_id = v_tenant;
    IF v_session.session_id IS NULL THEN
        RAISE EXCEPTION 'break_glass_not_found' USING ERRCODE = 'P0002';
    END IF;
    SELECT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = v_user AND tm.revoked_at IS NULL
           AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
    ) INTO v_allowed;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF v_user = v_session.subject_user_id THEN
        RAISE EXCEPTION 'self_approval_forbidden' USING ERRCODE = '42501';
    END IF;
    IF p_now < v_session.created_at OR p_now >= v_session.expires_at THEN
        RAISE EXCEPTION 'break_glass_expired' USING ERRCODE = '22023';
    END IF;
    IF patent.ethical_wall_denied(v_tenant, v_session.matter_id, v_user) THEN
        RAISE EXCEPTION 'approver_blocked' USING ERRCODE = '42501';
    END IF;
    INSERT INTO patent.break_glass_approvals
        (approval_id, tenant_id, session_id, approver_user_id, created_at)
    VALUES (v_approval_id, v_tenant, p_session, v_user, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, v_session.matter_id, v_user, 'break_glass_approved', p_session::text,
            v_session.reason, jsonb_build_object('approvalId', v_approval_id), p_now);
    RETURN v_approval_id;
END;
$$;

CREATE FUNCTION patent.list_matter_members(p_matter uuid)
RETURNS TABLE (
    member_id uuid, tenant_id uuid, matter_id uuid, user_id text, role text,
    is_external_guest boolean, external_tenant_id uuid, granted_by_user_id text,
    created_at timestamptz, revoked_at timestamptz, revoke_reason text
)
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
             WHERE mm.tenant_id = v_tenant AND mm.matter_id = p_matter AND mm.user_id = v_user
               AND mm.revoked_at IS NULL
        ) INTO v_allowed;
    END IF;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    RETURN QUERY
        SELECT m.member_id, m.tenant_id, m.matter_id, m.user_id, m.role,
               m.is_external_guest, m.external_tenant_id, m.granted_by_user_id,
               m.created_at, m.revoked_at, m.revoke_reason
          FROM patent.matter_members m
         WHERE m.tenant_id = v_tenant AND m.matter_id = p_matter
         ORDER BY m.created_at, m.member_id;
END;
$$;

CREATE FUNCTION patent.revoke_matter_member(
    p_member uuid,
    p_matter uuid,
    p_now timestamptz,
    p_reason text
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_user text := patent.app_user_id();
    v_tenant uuid := patent.app_tenant_id();
    v_allowed boolean := false;
    v_count integer;
BEGIN
    IF v_user IS NULL OR v_tenant IS NULL THEN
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
             WHERE mm.tenant_id = v_tenant AND mm.matter_id = p_matter AND mm.user_id = v_user
               AND mm.role = 'matter_lead' AND mm.revoked_at IS NULL AND NOT mm.is_external_guest
        ) INTO v_allowed;
    END IF;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    UPDATE patent.matter_members
       SET revoked_at = p_now, revoked_by_user_id = v_user, revoke_reason = btrim(p_reason)
     WHERE member_id = p_member AND matter_id = p_matter AND tenant_id = v_tenant AND revoked_at IS NULL;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count > 0 THEN
        INSERT INTO patent.audit_events
            (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
        VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'matter_member_revoked', p_member::text,
                btrim(p_reason), jsonb_build_object('revokedCount', v_count), p_now);
    END IF;
    RETURN v_count;
END;
$$;

CREATE FUNCTION patent.invite_external_guest(
    p_matter uuid,
    p_guest_user text,
    p_role text,
    p_now timestamptz
)
RETURNS TABLE (member_id uuid, external_tenant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_allowed boolean := false;
    v_guest_tenant uuid;
    v_guest_kind text;
    v_member uuid := gen_random_uuid();
    v_old_lookup_matter text := current_setting('app.lookup_matter_id', true);
    v_old_lookup_person text := current_setting('app.lookup_personal_user_id', true);
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_guest_user IS NULL OR btrim(p_guest_user) = '' OR char_length(btrim(p_guest_user)) > 200 THEN
        RAISE EXCEPTION 'guest_user_required' USING ERRCODE = '22023';
    END IF;
    IF p_role NOT IN ('matter_lead', 'practitioner_reviewer', 'inventor_attester', 'applicant_attester', 'guest_reader') THEN
        RAISE EXCEPTION 'invalid_matter_role' USING ERRCODE = '22023';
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
             WHERE mm.tenant_id = v_tenant AND mm.matter_id = p_matter AND mm.user_id = v_user
               AND mm.role = 'matter_lead' AND mm.revoked_at IS NULL AND NOT mm.is_external_guest
        ) INTO v_allowed;
    END IF;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    IF NOT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = v_tenant
    ) THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup_matter, ''), true);
    PERFORM set_config('app.lookup_personal_user_id', btrim(p_guest_user), true);
    SELECT t.tenant_id, t.tenant_kind INTO v_guest_tenant, v_guest_kind
      FROM patent.tenants t WHERE t.personal_owner_user_id = btrim(p_guest_user);
    PERFORM set_config('app.lookup_personal_user_id', COALESCE(v_old_lookup_person, ''), true);
    IF v_guest_tenant IS NULL THEN
        RAISE EXCEPTION 'guest_personal_tenant_missing' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO patent.matter_members
        (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id,
         granted_by_user_id, created_at)
    VALUES (v_member, v_tenant, p_matter, btrim(p_guest_user), p_role, true, v_guest_tenant, v_user, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'external_guest_invited', v_member::text,
            NULL, jsonb_build_object('guestUserId', btrim(p_guest_user), 'role', p_role,
                                     'externalTenantId', v_guest_tenant), p_now);
    RETURN QUERY SELECT v_member, v_guest_tenant;
END;
$$;

CREATE FUNCTION patent.request_handoff(
    p_matter uuid,
    p_target_org text,
    p_target_user text,
    p_reason text,
    p_now timestamptz
)
RETURNS TABLE (handoff_id uuid, guest_member_id uuid, target_tenant_id uuid, status text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_source uuid := patent.app_tenant_id();
    v_caller text := patent.app_user_id();
    v_kind text;
    v_personal_owner text;
    v_target uuid;
    v_target_kind text;
    v_handoff uuid := gen_random_uuid();
    v_member uuid := gen_random_uuid();
    v_old_lookup_org text := current_setting('app.lookup_org_id', true);
    v_old_lookup_matter text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF v_source IS NULL OR v_caller IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT t.tenant_kind, t.personal_owner_user_id INTO v_kind, v_personal_owner
      FROM patent.tenants t WHERE t.tenant_id = v_source;
    IF v_kind IS DISTINCT FROM 'personal' OR v_personal_owner IS DISTINCT FROM v_caller THEN
        RAISE EXCEPTION 'mode_a_owner_required' USING ERRCODE = '42501';
    END IF;
    IF p_reason IS NOT NULL AND char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_target_org IS NULL OR btrim(p_target_org) = '' OR p_target_user IS NULL OR btrim(p_target_user) = '' THEN
        RAISE EXCEPTION 'handoff_target_required' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    IF NOT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = v_source
    ) THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup_matter, ''), true);
    PERFORM set_config('app.lookup_org_id', btrim(p_target_org), true);
    SELECT w.tenant_id INTO v_target FROM patent.workos_organizations w
     WHERE w.workos_org_id = btrim(p_target_org);
    PERFORM set_config('app.lookup_org_id', COALESCE(v_old_lookup_org, ''), true);
    IF v_target IS NULL THEN
        RAISE EXCEPTION 'target_org_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF v_target = v_source THEN
        RAISE EXCEPTION 'target_org_not_found' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('app.tenant_id', v_target::text, true);
    SELECT t.tenant_kind INTO v_target_kind FROM patent.tenants t WHERE t.tenant_id = v_target;
    IF v_target_kind IS DISTINCT FROM 'firm' THEN
        PERFORM set_config('app.tenant_id', v_source::text, true);
        RAISE EXCEPTION 'target_org_not_found' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_target AND tm.user_id = btrim(p_target_user) AND tm.revoked_at IS NULL
    ) THEN
        PERFORM set_config('app.tenant_id', v_source::text, true);
        RAISE EXCEPTION 'target_user_not_member' USING ERRCODE = '22023';
    END IF;
    PERFORM set_config('app.tenant_id', v_source::text, true);
    IF EXISTS (
        SELECT 1 FROM patent.matter_handoffs h
         WHERE h.tenant_id = v_source AND h.matter_id = p_matter AND h.status = 'guest_granted'
    ) THEN
        RAISE EXCEPTION 'handoff_already_pending' USING ERRCODE = '23505';
    END IF;
    INSERT INTO patent.matter_members
        (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id,
         granted_by_user_id, created_at)
    VALUES (v_member, v_source, p_matter, btrim(p_target_user), 'practitioner_reviewer', true, v_target,
            v_caller, p_now);
    INSERT INTO patent.matter_handoffs
        (handoff_id, tenant_id, matter_id, target_tenant_id, target_user_id, requested_by_user_id,
         reason, status, guest_member_id, created_at)
    VALUES (v_handoff, v_source, p_matter, v_target, btrim(p_target_user), v_caller,
            NULLIF(btrim(COALESCE(p_reason, '')), ''), 'guest_granted', v_member, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_source, p_matter, v_caller, 'handoff_guest_granted', v_handoff::text,
            NULLIF(btrim(COALESCE(p_reason, '')), ''),
            jsonb_build_object('targetTenantId', v_target, 'targetUserId', btrim(p_target_user),
                               'guestMemberId', v_member), p_now);
    RETURN QUERY SELECT v_handoff, v_member, v_target, 'guest_granted'::text;
END;
$$;

CREATE FUNCTION patent.decide_handoff(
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
    IF p_decision = 'transfer' THEN
        v_new_matter := v_handoff.matter_id;
        v_new_status := 'transferred';
        PERFORM set_config('app.system_matter_handoff', 'on', true);
        DELETE FROM patent.matters m
         WHERE m.tenant_id = v_source AND m.matter_id = v_handoff.matter_id;
        PERFORM set_config('app.system_matter_handoff', 'off', true);
    ELSE
        v_new_matter := gen_random_uuid();
        v_new_status := 'copied';
    END IF;
    PERFORM set_config('app.tenant_id', v_handoff.target_tenant_id::text, true);
    PERFORM set_config('app.user_id', v_handoff.target_user_id, true);
    INSERT INTO patent.matters
        (matter_id, tenant_id, title, owner_user_id, created_by_user_id, derived_from_matter_id, created_at, updated_at)
    VALUES (v_new_matter, v_handoff.target_tenant_id, v_title, v_handoff.target_user_id, v_created_by,
            CASE WHEN p_decision = 'transfer' THEN v_derived ELSE v_handoff.matter_id END,
            v_created_at, p_now);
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

CREATE FUNCTION patent.register_practitioner_verification(
    p_user text,
    p_jurisdiction text,
    p_registration_number text,
    p_register_name text,
    p_evidence jsonb,
    p_verified_at timestamptz,
    p_expires_at timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_caller text := patent.app_user_id();
    v_allowed boolean := false;
    v_id uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_caller IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = v_caller AND tm.revoked_at IS NULL
           AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
    ) INTO v_allowed;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF p_user IS NULL OR btrim(p_user) = '' THEN
        RAISE EXCEPTION 'target_user_required' USING ERRCODE = '22023';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = btrim(p_user) AND tm.revoked_at IS NULL
    ) THEN
        RAISE EXCEPTION 'target_not_member' USING ERRCODE = '22023';
    END IF;
    IF p_jurisdiction IS NULL OR p_jurisdiction NOT IN ('US', 'IN') THEN
        RAISE EXCEPTION 'jurisdiction_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_registration_number IS NULL OR btrim(p_registration_number) = '' OR char_length(btrim(p_registration_number)) > 120 THEN
        RAISE EXCEPTION 'registration_number_required' USING ERRCODE = '22023';
    END IF;
    IF p_register_name IS NULL OR btrim(p_register_name) = '' OR char_length(btrim(p_register_name)) > 200 THEN
        RAISE EXCEPTION 'register_name_required' USING ERRCODE = '22023';
    END IF;
    IF p_evidence IS NULL OR jsonb_typeof(p_evidence) <> 'object'
       OR NULLIF(btrim(COALESCE(p_evidence->>'sourceUrl', '')), '') IS NULL
       OR NULLIF(btrim(COALESCE(p_evidence->>'checkedAt', '')), '') IS NULL
       OR NULLIF(btrim(COALESCE(p_evidence->>'snapshotSha256', '')), '') IS NULL
       OR (p_evidence->>'snapshotSha256') !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'public_register_evidence_required' USING ERRCODE = '22023';
    END IF;
    IF p_verified_at IS NULL OR p_expires_at IS NULL
       OR p_expires_at <= p_verified_at OR p_expires_at > p_verified_at + interval '12 months' THEN
        RAISE EXCEPTION 'verification_expiry_invalid' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.practitioner_verifications
        (verification_id, tenant_id, user_id, jurisdiction, registration_number, register_name,
         evidence, verified_at, expires_at, created_at)
    VALUES (v_id, v_tenant, btrim(p_user), p_jurisdiction, btrim(p_registration_number), btrim(p_register_name),
            p_evidence, p_verified_at, p_expires_at, p_verified_at);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, actor_user_id, event_type, subject_id, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, v_caller, 'practitioner_verified', btrim(p_user),
            jsonb_build_object('verificationId', v_id, 'jurisdiction', p_jurisdiction,
                               'registerName', btrim(p_register_name)), p_verified_at);
    RETURN v_id;
END;
$$;

CREATE FUNCTION patent.is_verified_practitioner(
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
        SELECT tm.org_role INTO v_role FROM patent.tenant_members tm
         WHERE tm.tenant_id = p_tenant AND tm.user_id = p_user AND tm.revoked_at IS NULL;
        IF v_role IS NOT NULL AND v_role <> 'tenant_owner' THEN
            SELECT EXISTS (
                SELECT 1 FROM patent.practitioner_verifications v
                 WHERE v.tenant_id = p_tenant AND v.user_id = p_user
                   AND v.jurisdiction = p_jurisdiction
                   AND v.verified_at <= p_now AND v.expires_at > p_now
            ) INTO v_valid;
        END IF;
    END IF;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    RETURN COALESCE(v_valid, false);
END;
$$;

CREATE FUNCTION patent.exercise_practitioner_authority(
    p_matter uuid,
    p_action text,
    p_jurisdiction text,
    p_reason text,
    p_details jsonb,
    p_now timestamptz
)
RETURNS uuid
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_caller text := patent.app_user_id();
    v_kind text;
    v_role text;
    v_verification uuid;
    v_action uuid := gen_random_uuid();
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF v_tenant IS NULL OR v_caller IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_action IS NULL OR p_action NOT IN (
        'legal_risk_soft_tier_waiver', 'final_materiality_approval', 'legal_fact_override'
    ) THEN
        RAISE EXCEPTION 'invalid_authority_action' USING ERRCODE = '22023';
    END IF;
    IF p_jurisdiction IS NULL OR p_jurisdiction NOT IN ('US', 'IN') THEN
        RAISE EXCEPTION 'jurisdiction_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    SELECT t.tenant_kind INTO v_kind FROM patent.tenants t WHERE t.tenant_id = v_tenant;
    IF v_kind = 'personal' THEN
        RAISE EXCEPTION 'mode_a_forbidden' USING ERRCODE = '42501';
    END IF;
    SELECT tm.org_role INTO v_role FROM patent.tenant_members tm
     WHERE tm.tenant_id = v_tenant AND tm.user_id = v_caller AND tm.revoked_at IS NULL;
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF v_role = 'tenant_owner' THEN
        RAISE EXCEPTION 'tenant_owner_forbidden' USING ERRCODE = '42501';
    END IF;
    IF NOT patent.is_verified_practitioner(v_tenant, v_caller, p_jurisdiction, p_now) THEN
        RAISE EXCEPTION 'verified_practitioner_required' USING ERRCODE = '42501';
    END IF;
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    IF NOT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = v_tenant
    ) THEN
        PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.matter_id = p_matter AND mm.tenant_id = v_tenant
           AND mm.user_id = v_caller AND mm.revoked_at IS NULL
    ) THEN
        PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
    SELECT v.verification_id INTO v_verification
      FROM patent.practitioner_verifications v
     WHERE v.tenant_id = v_tenant AND v.user_id = v_caller AND v.jurisdiction = p_jurisdiction
       AND v.verified_at <= p_now AND v.expires_at > p_now
     ORDER BY v.verified_at DESC LIMIT 1;
    IF v_verification IS NULL THEN
        RAISE EXCEPTION 'verified_practitioner_required' USING ERRCODE = '42501';
    END IF;
    INSERT INTO patent.practitioner_authority_actions
        (action_id, tenant_id, matter_id, actor_user_id, action_type, jurisdiction, verification_id,
         reason, details, created_at)
    VALUES (v_action, v_tenant, p_matter, v_caller, p_action, p_jurisdiction, v_verification,
            btrim(p_reason), COALESCE(p_details, '{}'::jsonb), p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_caller, 'practitioner_authority', v_action::text,
            btrim(p_reason), jsonb_build_object('actionType', p_action, 'jurisdiction', p_jurisdiction,
                                                'verificationId', v_verification), p_now);
    RETURN v_action;
END;
$$;

CREATE FUNCTION patent.accept_policy(
    p_policy_key text,
    p_version text,
    p_jurisdiction text,
    p_attestation jsonb,
    p_now timestamptz
)
RETURNS TABLE (acceptance_id uuid, citations jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_citations jsonb;
    v_id uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT p.citations INTO v_citations FROM patent.compliance_policies p
     WHERE p.policy_key = p_policy_key AND p.version = p_version
       AND p.jurisdiction = p_jurisdiction AND p.active;
    IF v_citations IS NULL THEN
        RAISE EXCEPTION 'invalid_policy_version' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.policy_acceptances
        (acceptance_id, tenant_id, user_id, policy_key, policy_version, jurisdiction, citations,
         attestation, accepted_at)
    VALUES (v_id, v_tenant, v_user, p_policy_key, p_version, p_jurisdiction, v_citations,
            COALESCE(p_attestation, '{}'::jsonb), p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, actor_user_id, event_type, subject_id, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, v_user, 'policy_accepted', v_id::text,
            jsonb_build_object('policyKey', p_policy_key, 'version', p_version,
                               'jurisdiction', p_jurisdiction), p_now);
    RETURN QUERY SELECT v_id, v_citations;
END;
$$;

CREATE FUNCTION patent.attest_client_authority(
    p_matter uuid,
    p_version text,
    p_client_authority boolean,
    p_zdr_informed boolean,
    p_attestation jsonb,
    p_now timestamptz
)
RETURNS TABLE (attestation_id uuid, citations jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_kind text;
    v_citations jsonb;
    v_id uuid := gen_random_uuid();
    v_old_lookup text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    SELECT t.tenant_kind INTO v_kind FROM patent.tenants t WHERE t.tenant_id = v_tenant;
    IF v_kind IS DISTINCT FROM 'firm' THEN
        RAISE EXCEPTION 'mode_b_required' USING ERRCODE = '42501';
    END IF;
    IF p_client_authority IS DISTINCT FROM true OR p_zdr_informed IS DISTINCT FROM true THEN
        RAISE EXCEPTION 'attestation_required' USING ERRCODE = '22023';
    END IF;
    SELECT p.citations INTO v_citations FROM patent.compliance_policies p
     WHERE p.policy_key = 'mode_b_client_authority' AND p.version = p_version
       AND p.jurisdiction = 'GLOBAL' AND p.active;
    IF v_citations IS NULL THEN
        RAISE EXCEPTION 'invalid_policy_version' USING ERRCODE = '22023';
    END IF;
    IF p_matter IS NOT NULL THEN
        PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
        IF NOT EXISTS (SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = v_tenant) THEN
            PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
            RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
        END IF;
        PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup, ''), true);
    END IF;
    INSERT INTO patent.client_authority_attestations
        (attestation_id, tenant_id, matter_id, user_id, policy_key, policy_version, jurisdiction,
         client_authority_warranted, zdr_informed_consent, citations, attestation, created_at)
    VALUES (v_id, v_tenant, p_matter, v_user, 'mode_b_client_authority', p_version, 'GLOBAL',
            true, true, v_citations, COALESCE(p_attestation, '{}'::jsonb), p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'client_authority_attested', v_id::text,
            jsonb_build_object('policyVersion', p_version), p_now);
    RETURN QUERY SELECT v_id, v_citations;
END;
$$;

CREATE FUNCTION patent.accept_cross_border_disclosure(
    p_residence text,
    p_version text,
    p_now timestamptz
)
RETURNS TABLE (disclosure_id uuid, citations jsonb)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_residence text;
    v_citations jsonb;
    v_id uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_residence IS NULL OR p_residence NOT IN ('IN', 'EU') THEN
        RAISE EXCEPTION 'cross_border_not_required' USING ERRCODE = '22023';
    END IF;
    SELECT up.residence_jurisdiction INTO v_residence FROM patent.user_profiles up
     WHERE up.tenant_id = v_tenant AND up.user_id = v_user;
    IF v_residence IS DISTINCT FROM p_residence THEN
        RAISE EXCEPTION 'residence_jurisdiction_mismatch' USING ERRCODE = '22023';
    END IF;
    SELECT p.citations INTO v_citations FROM patent.compliance_policies p
     WHERE p.policy_key = 'cross_border_us_only' AND p.version = p_version
       AND p.jurisdiction = p_residence AND p.active;
    IF v_citations IS NULL THEN
        RAISE EXCEPTION 'invalid_policy_version' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.cross_border_disclosures
        (disclosure_id, tenant_id, user_id, residence_jurisdiction, policy_key, policy_version,
         jurisdiction, us_only_acknowledged, citations, accepted_at)
    VALUES (v_id, v_tenant, v_user, p_residence, 'cross_border_us_only', p_version,
            p_residence, true, v_citations, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, actor_user_id, event_type, subject_id, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, v_user, 'cross_border_disclosure_accepted', v_id::text,
            jsonb_build_object('residenceJurisdiction', p_residence, 'version', p_version), p_now);
    RETURN QUERY SELECT v_id, v_citations;
END;
$$;

INSERT INTO patent.compliance_policies
    (policy_key, version, jurisdiction, title, summary, citations, required_for, active, created_at)
VALUES
    ('upl_clickthrough', 'us-2026-01', 'US',
     'UPL and no-privilege click-through (United States)',
     'Patent Studio provides drafting software tools only, not legal representation or patent-agent services. You are responsible for personally reviewing and verifying every fact, claim, citation, and inventorship entry, for reasonable inquiry under 37 CFR 11.18(b), and for prior-art candor under 37 CFR 1.56. No automated filing or AI signatures.',
     '["35 U.S.C. §33","37 CFR §11.18(b)","ABA Formal Opinion 512"]'::jsonb,
     'all_users', true, '2026-01-01T00:00:00Z'),
    ('upl_clickthrough', 'in-2026-01', 'IN',
     'UPL and no-privilege click-through (India)',
     'Patent Studio is software and is not a registered patent agent and cannot practice before the Controller. Indian users must operate as/under a registered Indian patent agent or solely as the applicant pro se under the Patents Act, 1970. Outputs are automated technical search/drafting assistance and do not constitute non-technical legal advice on validity or infringement.',
     '["Patents Act §§129/132","Section 129 registered-agent bar","Section 132 applicant/advocate savings"]'::jsonb,
     'all_users', true, '2026-01-01T00:00:00Z'),
    ('mode_b_client_authority', 'dpa-aba512-2026-01', 'GLOBAL',
     'Mode B DPA and ABA Formal Opinion 512 client-authority attestation',
     'The firm warrants it has authority from its client to use Patent Studio as a processor, has obtained informed client consent consistent with ABA Formal Opinion 512 (including human verification and zero data retention expectations), and remains responsible for supervision and candor.',
     '["ABA Formal Opinion 512","DPA processor terms","37 CFR §11.18(b)"]'::jsonb,
     'mode_b_firm', true, '2026-01-01T00:00:00Z'),
    ('cross_border_us_only', 'us-only-2026-01', 'IN',
     'US-only cross-border processing disclosure (India)',
     'Your invention disclosure, uploaded files, and drafting content are processed and stored in the United States only. By uploading, you acknowledge this cross-border transfer and US-only processing.',
     '["US-only cross-border processing disclosure","ABA Formal Opinion 512 confidentiality"]'::jsonb,
     'residence_IN', true, '2026-01-01T00:00:00Z'),
    ('cross_border_us_only', 'us-only-2026-01', 'EU',
     'US-only cross-border processing disclosure (EU)',
     'Your invention disclosure, uploaded files, and drafting content are processed and stored in the United States only. By uploading, you acknowledge this cross-border transfer and US-only processing.',
     '["US-only cross-border processing disclosure","ABA Formal Opinion 512 confidentiality"]'::jsonb,
     'residence_EU', true, '2026-01-01T00:00:00Z')
ON CONFLICT (policy_key, version, jurisdiction) DO NOTHING;

REVOKE ALL ON FUNCTION patent.provision_identity(text, text, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.tenant_info(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.matter_belongs_to_tenant(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.can_manage_matter_members(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.matter_member_insert_allowed(uuid, uuid, text, text, boolean) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.ethical_wall_denied(uuid, uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.block_ethical_wall(uuid, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.request_break_glass(uuid, text, text, timestamptz, integer) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.approve_break_glass(uuid, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.list_matter_members(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.revoke_matter_member(uuid, uuid, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.invite_external_guest(uuid, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.request_handoff(uuid, text, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.decide_handoff(uuid, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.register_practitioner_verification(text, text, text, text, jsonb, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.is_verified_practitioner(uuid, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.exercise_practitioner_authority(uuid, text, text, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.accept_policy(text, text, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.attest_client_authority(uuid, text, boolean, boolean, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.accept_cross_border_disclosure(text, text, timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION patent.provision_identity(text, text, text, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.tenant_info(uuid) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.matter_belongs_to_tenant(uuid, uuid) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.can_manage_matter_members(uuid, uuid) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.matter_member_insert_allowed(uuid, uuid, text, text, boolean) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.ethical_wall_denied(uuid, uuid, text) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.block_ethical_wall(uuid, text, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.request_break_glass(uuid, text, text, timestamptz, integer) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.approve_break_glass(uuid, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.list_matter_members(uuid) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.revoke_matter_member(uuid, uuid, timestamptz, text) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.invite_external_guest(uuid, text, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.request_handoff(uuid, text, text, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.decide_handoff(uuid, text, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.register_practitioner_verification(text, text, text, text, jsonb, timestamptz, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.is_verified_practitioner(uuid, text, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.exercise_practitioner_authority(uuid, text, text, text, jsonb, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.accept_policy(text, text, text, jsonb, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.attest_client_authority(uuid, text, boolean, boolean, jsonb, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.accept_cross_border_disclosure(text, text, timestamptz) TO patent_web;

-- Runtime privileges: column-level least privilege, no DELETE/TRUNCATE/TRIGGER.
GRANT SELECT ON patent.tenants, patent.workos_organizations, patent.tenant_members,
      patent.user_profiles, patent.matters, patent.matter_members, patent.matter_uploads,
      patent.audit_events, patent.ethical_wall_blocks, patent.break_glass_sessions,
      patent.break_glass_approvals, patent.matter_handoffs, patent.practitioner_verifications,
      patent.practitioner_authority_actions, patent.compliance_policies,
      patent.policy_acceptances, patent.client_authority_attestations,
      patent.cross_border_disclosures
   TO patent_web, patent_worker;

GRANT INSERT (tenant_id, user_id, residence_jurisdiction, declared_at, updated_at)
   ON patent.user_profiles TO patent_web;
GRANT UPDATE (residence_jurisdiction, declared_at, updated_at)
   ON patent.user_profiles TO patent_web;

GRANT INSERT (matter_id, tenant_id, title, owner_user_id, created_by_user_id, derived_from_matter_id, created_at, updated_at)
   ON patent.matters TO patent_web;
GRANT UPDATE (tenant_id, owner_user_id, title, updated_at)
   ON patent.matters TO patent_web;

GRANT INSERT (member_id, tenant_id, matter_id, user_id, role, is_external_guest, external_tenant_id, granted_by_user_id, created_at)
   ON patent.matter_members TO patent_web;

GRANT INSERT (upload_id, tenant_id, matter_id, uploaded_by_user_id, filename, content_sha256, byte_size, created_at)
   ON patent.matter_uploads TO patent_web;

GRANT INSERT (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
   ON patent.audit_events TO patent_web;

-- The ethical-wall evaluator is owned by the internal NOLOGIN BYPASSRLS role and
-- reads only the wall/break-glass/approval/membership tables needed to decide it.
-- CREATE on the schema is only needed for OWNER transfer and revoked immediately.
GRANT USAGE, CREATE ON SCHEMA patent TO patent_wall_eval;
GRANT SELECT ON patent.ethical_wall_blocks, patent.break_glass_sessions,
      patent.break_glass_approvals, patent.tenant_members TO patent_wall_eval;
ALTER FUNCTION patent.ethical_wall_denied(uuid, uuid, text) OWNER TO patent_wall_eval;
REVOKE CREATE ON SCHEMA patent FROM patent_wall_eval;

COMMIT;
