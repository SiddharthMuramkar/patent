-- Phase 3 drawings: immutable Drawing Revisions, revision-bound monotonic
-- Reference Numeral Registry, Track B handoff templates/grants, illustrator
-- sign-off, approvals, provenance manifests and seals. All tenant tables use
-- ENABLE + FORCE RLS and least-privilege runtime grants.
BEGIN;

-- ---------------------------------------------------------------------------
-- Helpers
-- ---------------------------------------------------------------------------

CREATE FUNCTION patent.drawing_internal_member(p_tenant uuid, p_matter uuid)
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.tenant_id = p_tenant AND mm.matter_id = p_matter
           AND mm.user_id = patent.app_user_id()
           AND mm.revoked_at IS NULL AND NOT mm.is_external_guest
    );
$$;

CREATE FUNCTION patent.canonical_json(p_value jsonb)
RETURNS text
LANGUAGE plpgsql IMMUTABLE STRICT SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_key text;
    v_val jsonb;
    v_result text := '';
BEGIN
    CASE jsonb_typeof(p_value)
        WHEN 'object' THEN
            FOR v_key, v_val IN SELECT key, value FROM jsonb_each(p_value) ORDER BY key
            LOOP
                IF v_result <> '' THEN
                    v_result := v_result || ',';
                END IF;
                v_result := v_result || to_json(v_key)::text || ':' || patent.canonical_json(v_val);
            END LOOP;
            RETURN '{' || v_result || '}';
        WHEN 'array' THEN
            SELECT COALESCE(string_agg(patent.canonical_json(elem), ',' ORDER BY ord), '')
              INTO v_result
              FROM jsonb_array_elements(p_value) WITH ORDINALITY AS t(elem, ord);
            RETURN '[' || v_result || ']';
        WHEN 'string' THEN
            RETURN to_json(p_value #>> '{}')::text;
        ELSE
            RETURN p_value::text;
    END CASE;
END;
$$;

-- ---------------------------------------------------------------------------
-- Tables
-- ---------------------------------------------------------------------------

CREATE TABLE patent.drawing_revisions (
    revision_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_number integer NOT NULL CHECK (revision_number > 0),
    track text NOT NULL CHECK (track IN ('A', 'B')),
    source_handoff_id uuid,
    derived_from_revision_id uuid REFERENCES patent.drawing_revisions (revision_id),
    sheet_number integer NOT NULL DEFAULT 1 CHECK (sheet_number > 0),
    sheet_count integer NOT NULL DEFAULT 1 CHECK (sheet_count >= 1),
    template text,
    profile text NOT NULL CHECK (profile IN ('US', 'PCT', 'INDIA')),
    drawing_ir jsonb NOT NULL CHECK (jsonb_typeof(drawing_ir) = 'object'),
    ir_canonical text NOT NULL,
    ir_sha256 text NOT NULL CHECK (ir_sha256 ~ '^[0-9a-f]{64}$'),
    svg text NOT NULL,
    svg_sha256 text NOT NULL CHECK (svg_sha256 ~ '^[0-9a-f]{64}$'),
    pdfa bytea NOT NULL CHECK (octet_length(pdfa) BETWEEN 1 AND 26214400),
    pdf_sha256 text NOT NULL CHECK (pdf_sha256 ~ '^[0-9a-f]{64}$'),
    preflight jsonb NOT NULL DEFAULT '{}'::jsonb,
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, revision_number),
    CHECK (track = 'A' OR source_handoff_id IS NOT NULL)
);
CREATE INDEX drawing_revisions_matter ON patent.drawing_revisions (tenant_id, matter_id, revision_number);

CREATE TABLE patent.reference_numerals (
    numeral_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    numeral integer NOT NULL CHECK (numeral BETWEEN 1 AND 9999),
    ref_id text NOT NULL CHECK (ref_id = 'REF.' || lpad(numeral::text, 4, '0')),
    bound_revision_id uuid REFERENCES patent.drawing_revisions (revision_id),
    kg_node_ids text[] NOT NULL DEFAULT '{}',
    claim_element_ids text[] NOT NULL DEFAULT '{}',
    paragraph_anchors text[] NOT NULL DEFAULT '{}',
    figure_ids text[] NOT NULL DEFAULT '{}',
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, numeral),
    UNIQUE (tenant_id, matter_id, ref_id)
);
CREATE INDEX reference_numerals_matter ON patent.reference_numerals (tenant_id, matter_id, numeral);

CREATE TABLE patent.drawing_handoffs (
    handoff_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    source_revision_id uuid NOT NULL REFERENCES patent.drawing_revisions (revision_id),
    sheet_number integer NOT NULL CHECK (sheet_number > 0),
    sheet_count integer NOT NULL CHECK (sheet_count >= sheet_number),
    figure_label text NOT NULL CHECK (char_length(btrim(figure_label)) BETWEEN 1 AND 40),
    template_svg text NOT NULL,
    manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
    svg_sha256 text NOT NULL CHECK (svg_sha256 ~ '^[0-9a-f]{64}$'),
    manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (source_revision_id, sheet_number)
);
CREATE INDEX drawing_handoffs_matter ON patent.drawing_handoffs (tenant_id, matter_id);
ALTER TABLE patent.drawing_revisions
    ADD CONSTRAINT drawing_revisions_source_handoff_fk
    FOREIGN KEY (source_handoff_id) REFERENCES patent.drawing_handoffs (handoff_id);

CREATE TABLE patent.drawing_illustrator_grants (
    grant_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    external_tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    illustrator_user_id text NOT NULL CHECK (char_length(btrim(illustrator_user_id)) BETWEEN 1 AND 200),
    role text NOT NULL DEFAULT 'drawing_illustrator' CHECK (role = 'drawing_illustrator'),
    handoff_id uuid NOT NULL REFERENCES patent.drawing_handoffs (handoff_id) ON DELETE CASCADE,
    sheet_number integer NOT NULL CHECK (sheet_number > 0),
    granted_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    revoked_at timestamptz,
    revoked_by_user_id text,
    revoke_reason text
);
CREATE UNIQUE INDEX drawing_illustrator_grants_active
    ON patent.drawing_illustrator_grants (handoff_id, illustrator_user_id, external_tenant_id)
    WHERE revoked_at IS NULL;
CREATE INDEX drawing_illustrator_grants_lookup
    ON patent.drawing_illustrator_grants (external_tenant_id, illustrator_user_id) WHERE revoked_at IS NULL;

CREATE TABLE patent.illustrator_signoffs (
    signoff_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.drawing_revisions (revision_id),
    handoff_id uuid NOT NULL REFERENCES patent.drawing_handoffs (handoff_id),
    illustrator_user_id text NOT NULL,
    external_tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    svg_sha256 text NOT NULL CHECK (svg_sha256 ~ '^[0-9a-f]{64}$'),
    pdf_sha256 text NOT NULL CHECK (pdf_sha256 ~ '^[0-9a-f]{64}$'),
    ir_sha256 text NOT NULL CHECK (ir_sha256 ~ '^[0-9a-f]{64}$'),
    signature_sha256 text NOT NULL CHECK (signature_sha256 ~ '^[0-9a-f]{64}$'),
    signed_at timestamptz NOT NULL,
    attestation text NOT NULL CHECK (char_length(btrim(attestation)) BETWEEN 1 AND 1000),
    created_at timestamptz NOT NULL,
    UNIQUE (revision_id, illustrator_user_id, signature_sha256)
);
CREATE INDEX illustrator_signoffs_revision ON patent.illustrator_signoffs (tenant_id, revision_id);

CREATE TABLE patent.drawing_approvals (
    approval_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.drawing_revisions (revision_id),
    approver_user_id text NOT NULL,
    capacity text NOT NULL CHECK (capacity IN ('applicant', 'practitioner')),
    decision text NOT NULL CHECK (decision IN ('approved', 'rejected')),
    reason text,
    svg_sha256 text NOT NULL CHECK (svg_sha256 ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL
);
CREATE INDEX drawing_approvals_revision ON patent.drawing_approvals (tenant_id, revision_id);

CREATE TABLE patent.drawing_provenance_manifests (
    manifest_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL UNIQUE REFERENCES patent.drawing_revisions (revision_id),
    manifest jsonb NOT NULL CHECK (jsonb_typeof(manifest) = 'object'),
    manifest_sha256 text NOT NULL CHECK (manifest_sha256 ~ '^[0-9a-f]{64}$'),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL
);

CREATE TABLE patent.drawing_revision_seals (
    seal_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL UNIQUE REFERENCES patent.drawing_revisions (revision_id),
    signoff_id uuid NOT NULL REFERENCES patent.illustrator_signoffs (signoff_id),
    approval_id uuid NOT NULL REFERENCES patent.drawing_approvals (approval_id),
    provenance_manifest_id uuid NOT NULL REFERENCES patent.drawing_provenance_manifests (manifest_id),
    svg_sha256 text NOT NULL CHECK (svg_sha256 ~ '^[0-9a-f]{64}$'),
    pdf_sha256 text NOT NULL CHECK (pdf_sha256 ~ '^[0-9a-f]{64}$'),
    ir_sha256 text NOT NULL CHECK (ir_sha256 ~ '^[0-9a-f]{64}$'),
    sealed_at timestamptz NOT NULL,
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL
);

-- Monotonic, never-reused reference numerals: new numeral must exceed the max
-- ever committed for the matter.
CREATE FUNCTION patent.check_reference_numeral_order()
RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_max integer := 0;
BEGIN
    PERFORM set_config('app.tenant_id', NEW.tenant_id::text, true);
    SELECT COALESCE(MAX(numeral), 0) INTO v_max
      FROM patent.reference_numerals
     WHERE tenant_id = NEW.tenant_id AND matter_id = NEW.matter_id;
    PERFORM set_config('app.tenant_id', COALESCE(v_old_tenant, ''), true);
    IF NEW.numeral <= v_max THEN
        RAISE EXCEPTION 'reference_numeral_non_monotonic' USING ERRCODE = '23505';
    END IF;
    RETURN NEW;
END;
$$;
CREATE TRIGGER reference_numerals_monotonic
    BEFORE INSERT ON patent.reference_numerals
    FOR EACH ROW EXECUTE FUNCTION patent.check_reference_numeral_order();

-- ---------------------------------------------------------------------------
-- RLS
-- ---------------------------------------------------------------------------

ALTER TABLE patent.drawing_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.reference_numerals ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.reference_numerals FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_handoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_handoffs FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_illustrator_grants ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_illustrator_grants FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.illustrator_signoffs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.illustrator_signoffs FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_approvals ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_approvals FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_provenance_manifests ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_provenance_manifests FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_revision_seals ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.drawing_revision_seals FORCE ROW LEVEL SECURITY;

CREATE POLICY drawing_revisions_select ON patent.drawing_revisions
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR EXISTS (
            SELECT 1 FROM patent.drawing_illustrator_grants g
             WHERE g.tenant_id = drawing_revisions.tenant_id
               AND g.handoff_id = drawing_revisions.source_handoff_id
               AND g.illustrator_user_id = patent.app_user_id()
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.revoked_at IS NULL
        )
    );
CREATE POLICY drawing_revisions_insert ON patent.drawing_revisions
    FOR INSERT TO PUBLIC WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (current_user = 'patent_schema' OR patent.drawing_internal_member(tenant_id, matter_id))
    );
CREATE POLICY drawing_revisions_ethical_wall_deny ON patent.drawing_revisions
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));

CREATE POLICY reference_numerals_select ON patent.reference_numerals
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR EXISTS (
            SELECT 1 FROM patent.drawing_illustrator_grants g
             WHERE g.tenant_id = reference_numerals.tenant_id
               AND g.matter_id = reference_numerals.matter_id
               AND g.illustrator_user_id = patent.app_user_id()
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.revoked_at IS NULL
        )
    );
CREATE POLICY reference_numerals_insert ON patent.reference_numerals
    FOR INSERT TO PUBLIC WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (current_user = 'patent_schema' OR patent.drawing_internal_member(tenant_id, matter_id))
    );
CREATE POLICY reference_numerals_ethical_wall_deny ON patent.reference_numerals
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));

CREATE POLICY drawing_handoffs_select ON patent.drawing_handoffs
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR EXISTS (
            SELECT 1 FROM patent.drawing_illustrator_grants g
             WHERE g.handoff_id = drawing_handoffs.handoff_id
               AND g.illustrator_user_id = patent.app_user_id()
               AND g.external_tenant_id = patent.app_tenant_id()
               AND g.revoked_at IS NULL
        )
    );
CREATE POLICY drawing_handoffs_insert ON patent.drawing_handoffs
    FOR INSERT TO PUBLIC WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (current_user = 'patent_schema' OR patent.drawing_internal_member(tenant_id, matter_id))
    );
CREATE POLICY drawing_handoffs_ethical_wall_deny ON patent.drawing_handoffs
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));

CREATE POLICY drawing_illustrator_grants_select ON patent.drawing_illustrator_grants
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR (tenant_id = patent.app_tenant_id() AND patent.drawing_internal_member(tenant_id, matter_id))
        OR (external_tenant_id = patent.app_tenant_id() AND illustrator_user_id = patent.app_user_id())
    );
CREATE POLICY drawing_illustrator_grants_insert ON patent.drawing_illustrator_grants
    FOR INSERT TO PUBLIC WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (current_user = 'patent_schema' OR patent.drawing_internal_member(tenant_id, matter_id))
    );
CREATE POLICY drawing_illustrator_grants_update ON patent.drawing_illustrator_grants
    FOR UPDATE TO PUBLIC
    USING (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
    WITH CHECK (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id());
CREATE POLICY drawing_illustrator_grants_ethical_wall_deny ON patent.drawing_illustrator_grants
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    )
    WITH CHECK (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    );

CREATE POLICY illustrator_signoffs_select ON patent.illustrator_signoffs
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
        OR (external_tenant_id = patent.app_tenant_id() AND illustrator_user_id = patent.app_user_id())
    );
CREATE POLICY illustrator_signoffs_insert ON patent.illustrator_signoffs
    FOR INSERT TO PUBLIC WITH CHECK (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR (tenant_id = patent.app_tenant_id() AND patent.drawing_internal_member(tenant_id, matter_id))
        OR (
            external_tenant_id = patent.app_tenant_id()
            AND illustrator_user_id = patent.app_user_id()
            AND EXISTS (
                SELECT 1 FROM patent.drawing_illustrator_grants g
                 WHERE g.tenant_id = illustrator_signoffs.tenant_id
                   AND g.matter_id = illustrator_signoffs.matter_id
                   AND g.handoff_id = illustrator_signoffs.handoff_id
                   AND g.illustrator_user_id = patent.app_user_id()
                   AND g.external_tenant_id = patent.app_tenant_id()
                   AND g.revoked_at IS NULL
            )
        )
    );
CREATE POLICY illustrator_signoffs_ethical_wall_deny ON patent.illustrator_signoffs
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));

CREATE POLICY drawing_approvals_select ON patent.drawing_approvals
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
    );
CREATE POLICY drawing_approvals_insert ON patent.drawing_approvals
    FOR INSERT TO PUBLIC WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (current_user = 'patent_schema' OR patent.drawing_internal_member(tenant_id, matter_id))
    );
CREATE POLICY drawing_approvals_ethical_wall_deny ON patent.drawing_approvals
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));

CREATE POLICY drawing_provenance_manifests_select ON patent.drawing_provenance_manifests
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
    );
CREATE POLICY drawing_provenance_manifests_insert ON patent.drawing_provenance_manifests
    FOR INSERT TO PUBLIC WITH CHECK (
        current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id()
    );
CREATE POLICY drawing_provenance_manifests_ethical_wall_deny ON patent.drawing_provenance_manifests
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    )
    WITH CHECK (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    );

CREATE POLICY drawing_revision_seals_select ON patent.drawing_revision_seals
    FOR SELECT TO PUBLIC USING (
        (current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id())
        OR patent.drawing_internal_member(tenant_id, matter_id)
    );
CREATE POLICY drawing_revision_seals_insert ON patent.drawing_revision_seals
    FOR INSERT TO PUBLIC WITH CHECK (
        current_user = 'patent_schema' AND tenant_id = patent.app_tenant_id()
    );
CREATE POLICY drawing_revision_seals_ethical_wall_deny ON patent.drawing_revision_seals
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    )
    WITH CHECK (
        current_user = 'patent_schema'
        OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id())
    );

-- ---------------------------------------------------------------------------
-- Append-only triggers
-- ---------------------------------------------------------------------------

CREATE TRIGGER drawing_revisions_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.drawing_revisions
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER reference_numerals_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.reference_numerals
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER drawing_handoffs_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.drawing_handoffs
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER illustrator_signoffs_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.illustrator_signoffs
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER drawing_approvals_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.drawing_approvals
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER drawing_provenance_manifests_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.drawing_provenance_manifests
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER drawing_revision_seals_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.drawing_revision_seals
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

-- ---------------------------------------------------------------------------
-- Workflow functions
-- ---------------------------------------------------------------------------

CREATE FUNCTION patent.allocate_reference_numeral(
    p_matter uuid,
    p_bound_revision uuid,
    p_kg_nodes text[],
    p_claim_elements text[],
    p_paragraph_anchors text[],
    p_figure_ids text[],
    p_now timestamptz
)
RETURNS TABLE (numeral_id uuid, ref_id text, numeral integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_numeral integer;
    v_ref text;
    v_id uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL OR btrim(v_user) = '' THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_now IS NULL THEN
        RAISE EXCEPTION 'now_required' USING ERRCODE = '22023';
    END IF;
    IF NOT patent.drawing_internal_member(v_tenant, p_matter) THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = v_tenant
    ) THEN
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    IF p_bound_revision IS NOT NULL AND NOT EXISTS (
        SELECT 1 FROM patent.drawing_revisions r
         WHERE r.revision_id = p_bound_revision AND r.tenant_id = v_tenant AND r.matter_id = p_matter
    ) THEN
        RAISE EXCEPTION 'drawing_revision_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('patent.drawing_refs'), hashtext(v_tenant::text || ':' || p_matter::text));
    SELECT COALESCE(MAX(rn.numeral), 0) + 1 INTO v_numeral
      FROM patent.reference_numerals rn
     WHERE rn.tenant_id = v_tenant AND rn.matter_id = p_matter;
    IF v_numeral > 9999 THEN
        RAISE EXCEPTION 'reference_numeral_exhausted' USING ERRCODE = '54000';
    END IF;
    v_ref := 'REF.' || lpad(v_numeral::text, 4, '0');
    INSERT INTO patent.reference_numerals
        (numeral_id, tenant_id, matter_id, numeral, ref_id, bound_revision_id,
         kg_node_ids, claim_element_ids, paragraph_anchors, figure_ids,
         created_by_user_id, created_at)
    VALUES (v_id, v_tenant, p_matter, v_numeral, v_ref, p_bound_revision,
            COALESCE(p_kg_nodes, '{}'), COALESCE(p_claim_elements, '{}'),
            COALESCE(p_paragraph_anchors, '{}'), COALESCE(p_figure_ids, '{}'),
            v_user, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'drawing_reference_allocated',
            v_ref, NULL, jsonb_build_object('numeral', v_numeral, 'boundRevisionId', p_bound_revision), p_now);
    RETURN QUERY SELECT v_id, v_ref, v_numeral;
END;
$$;

CREATE FUNCTION patent.grant_drawing_illustrator(
    p_matter uuid,
    p_handoff uuid,
    p_illustrator text,
    p_now timestamptz
)
RETURNS TABLE (grant_id uuid, external_tenant_id uuid, sheet_number integer)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_allowed boolean := false;
    v_guest_tenant uuid;
    v_old_lookup_matter text := current_setting('app.lookup_matter_id', true);
    v_old_lookup_person text := current_setting('app.lookup_personal_user_id', true);
    v_handoff patent.drawing_handoffs%ROWTYPE;
    v_grant uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL OR btrim(v_user) = '' THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_illustrator IS NULL OR btrim(p_illustrator) = '' OR char_length(btrim(p_illustrator)) > 200 THEN
        RAISE EXCEPTION 'illustrator_user_required' USING ERRCODE = '22023';
    END IF;
    SELECT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = v_user AND tm.revoked_at IS NULL
           AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
    ) OR EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.tenant_id = v_tenant AND mm.matter_id = p_matter AND mm.user_id = v_user
           AND mm.revoked_at IS NULL AND NOT mm.is_external_guest
           AND mm.role IN ('matter_lead', 'practitioner_reviewer')
    ) INTO v_allowed;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    PERFORM set_config('app.lookup_matter_id', p_matter::text, true);
    IF NOT EXISTS (
        SELECT 1 FROM patent.matters m WHERE m.matter_id = p_matter AND m.tenant_id = v_tenant
    ) THEN
        PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup_matter, ''), true);
        RAISE EXCEPTION 'matter_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM set_config('app.lookup_matter_id', COALESCE(v_old_lookup_matter, ''), true);
    SELECT * INTO v_handoff FROM patent.drawing_handoffs h
     WHERE h.handoff_id = p_handoff AND h.tenant_id = v_tenant AND h.matter_id = p_matter;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'handoff_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM set_config('app.lookup_personal_user_id', btrim(p_illustrator), true);
    SELECT t.tenant_id INTO v_guest_tenant FROM patent.tenants t
     WHERE t.personal_owner_user_id = btrim(p_illustrator);
    PERFORM set_config('app.lookup_personal_user_id', COALESCE(v_old_lookup_person, ''), true);
    IF v_guest_tenant IS NULL THEN
        RAISE EXCEPTION 'guest_personal_tenant_missing' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO patent.drawing_illustrator_grants
        (grant_id, tenant_id, matter_id, external_tenant_id, illustrator_user_id, role,
         handoff_id, sheet_number, granted_by_user_id, created_at)
    VALUES (v_grant, v_tenant, p_matter, v_guest_tenant, btrim(p_illustrator), 'drawing_illustrator',
            p_handoff, v_handoff.sheet_number, v_user, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'drawing_illustrator_granted',
            v_grant::text, NULL,
            jsonb_build_object('illustratorUserId', btrim(p_illustrator), 'handoffId', p_handoff,
                               'sheetNumber', v_handoff.sheet_number, 'role', 'drawing_illustrator'), p_now);
    RETURN QUERY SELECT v_grant, v_guest_tenant, v_handoff.sheet_number;
END;
$$;

CREATE FUNCTION patent.revoke_drawing_illustrator_grant(
    p_grant uuid,
    p_now timestamptz,
    p_reason text
)
RETURNS integer
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_count integer := 0;
    v_matter uuid;
    v_allowed boolean := false;
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL OR btrim(v_user) = '' THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_reason IS NULL OR btrim(p_reason) = '' OR char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_required' USING ERRCODE = '22023';
    END IF;
    SELECT g.matter_id INTO v_matter FROM patent.drawing_illustrator_grants g
     WHERE g.grant_id = p_grant AND g.tenant_id = v_tenant;
    IF v_matter IS NULL THEN
        RAISE EXCEPTION 'grant_not_found' USING ERRCODE = 'P0002';
    END IF;
    SELECT EXISTS (
        SELECT 1 FROM patent.tenant_members tm
         WHERE tm.tenant_id = v_tenant AND tm.user_id = v_user AND tm.revoked_at IS NULL
           AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
    ) OR EXISTS (
        SELECT 1 FROM patent.matter_members mm
         WHERE mm.tenant_id = v_tenant AND mm.matter_id = v_matter AND mm.user_id = v_user
           AND mm.revoked_at IS NULL AND NOT mm.is_external_guest
           AND mm.role IN ('matter_lead', 'practitioner_reviewer')
    ) INTO v_allowed;
    IF NOT v_allowed THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    UPDATE patent.drawing_illustrator_grants g
       SET revoked_at = p_now, revoked_by_user_id = v_user, revoke_reason = btrim(p_reason)
     WHERE g.grant_id = p_grant AND g.tenant_id = v_tenant AND g.revoked_at IS NULL;
    GET DIAGNOSTICS v_count = ROW_COUNT;
    IF v_count > 0 THEN
        INSERT INTO patent.audit_events
            (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
        VALUES (gen_random_uuid(), v_tenant, v_matter, v_user, 'drawing_illustrator_grant_revoked',
                p_grant::text, btrim(p_reason), jsonb_build_object('revokedCount', v_count), p_now);
    END IF;
    RETURN v_count;
END;
$$;

CREATE FUNCTION patent.create_track_b_drawing_revision(
    p_matter uuid,
    p_handoff uuid,
    p_profile text,
    p_template text,
    p_drawing_ir jsonb,
    p_ir_canonical text,
    p_ir_sha256 text,
    p_svg text,
    p_svg_sha256 text,
    p_pdfa bytea,
    p_pdf_sha256 text,
    p_preflight jsonb,
    p_now timestamptz
)
RETURNS TABLE (revision_id uuid, revision_number integer, tenant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_app_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_tenant uuid;
    v_handoff patent.drawing_handoffs%ROWTYPE;
    v_rev uuid := gen_random_uuid();
    v_num integer;
BEGIN
    IF v_app_tenant IS NULL OR v_user IS NULL OR btrim(v_user) = '' THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_now IS NULL OR p_ir_canonical IS NULL OR p_drawing_ir IS NULL THEN
        RAISE EXCEPTION 'invalid_drawing_payload' USING ERRCODE = '22023';
    END IF;
    IF p_ir_sha256 !~ '^[0-9a-f]{64}$' OR p_svg_sha256 !~ '^[0-9a-f]{64}$'
       OR p_pdf_sha256 !~ '^[0-9a-f]{64}$' THEN
        RAISE EXCEPTION 'invalid_drawing_hash' USING ERRCODE = '22023';
    END IF;
    IF p_profile NOT IN ('US', 'PCT', 'INDIA') THEN
        RAISE EXCEPTION 'invalid_profile' USING ERRCODE = '22023';
    END IF;
    IF patent.drawing_internal_member(v_app_tenant, p_matter) THEN
        v_tenant := v_app_tenant;
    ELSE
        SELECT g.tenant_id INTO v_tenant
          FROM patent.drawing_illustrator_grants g
         WHERE g.handoff_id = p_handoff AND g.matter_id = p_matter
           AND g.illustrator_user_id = v_user
           AND g.external_tenant_id = v_app_tenant
           AND g.revoked_at IS NULL;
        IF v_tenant IS NULL THEN
            RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
        END IF;
    END IF;
    PERFORM set_config('app.tenant_id', v_tenant::text, true);
    SELECT * INTO v_handoff FROM patent.drawing_handoffs h
     WHERE h.handoff_id = p_handoff AND h.tenant_id = v_tenant AND h.matter_id = p_matter;
    IF NOT FOUND THEN
        PERFORM set_config('app.tenant_id', v_app_tenant::text, true);
        RAISE EXCEPTION 'handoff_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('patent.drawing_revisions'), hashtext(v_tenant::text || ':' || p_matter::text));
    SELECT COALESCE(MAX(r.revision_number), 0) + 1 INTO v_num
      FROM patent.drawing_revisions r
     WHERE r.tenant_id = v_tenant AND r.matter_id = p_matter;
    INSERT INTO patent.drawing_revisions
        (revision_id, tenant_id, matter_id, revision_number, track, source_handoff_id,
         derived_from_revision_id, sheet_number, sheet_count, template, profile,
         drawing_ir, ir_canonical, ir_sha256, svg, svg_sha256, pdfa, pdf_sha256,
         preflight, created_by_user_id, created_at)
    VALUES (v_rev, v_tenant, p_matter, v_num, 'B', p_handoff,
            v_handoff.source_revision_id, v_handoff.sheet_number, v_handoff.sheet_count,
            p_template, p_profile, p_drawing_ir, p_ir_canonical, p_ir_sha256,
            p_svg, p_svg_sha256, p_pdfa, p_pdf_sha256,
            COALESCE(p_preflight, '{}'::jsonb), v_user, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'drawing_track_b_revision_created',
            v_rev::text, NULL,
            jsonb_build_object('handoffId', p_handoff, 'revisionNumber', v_num,
                               'svgSha256', p_svg_sha256, 'pdfSha256', p_pdf_sha256), p_now);
    PERFORM set_config('app.tenant_id', v_app_tenant::text, true);
    RETURN QUERY SELECT v_rev, v_num, v_tenant;
END;
$$;

CREATE FUNCTION patent.record_drawing_illustrator_signoff(
    p_revision uuid,
    p_signature_sha256 text,
    p_signed_at timestamptz,
    p_attestation text,
    p_now timestamptz
)
RETURNS TABLE (signoff_id uuid, signature_sha256 text, svg_sha256 text, pdf_sha256 text, ir_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_app_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_grant patent.drawing_illustrator_grants%ROWTYPE;
    v_rev patent.drawing_revisions%ROWTYPE;
    v_found boolean := false;
    v_signature text;
    v_signed_iso text;
    v_id uuid := gen_random_uuid();
BEGIN
    IF v_app_tenant IS NULL OR v_user IS NULL OR btrim(v_user) = '' THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_signed_at IS NULL OR p_now IS NULL THEN
        RAISE EXCEPTION 'signed_at_required' USING ERRCODE = '22023';
    END IF;
    IF p_attestation IS NULL OR char_length(btrim(p_attestation)) NOT BETWEEN 1 AND 1000 THEN
        RAISE EXCEPTION 'attestation_required' USING ERRCODE = '22023';
    END IF;
    FOR v_grant IN
        SELECT * FROM patent.drawing_illustrator_grants g
         WHERE g.illustrator_user_id = v_user
           AND g.external_tenant_id = v_app_tenant
           AND g.revoked_at IS NULL
    LOOP
        PERFORM set_config('app.tenant_id', v_grant.tenant_id::text, true);
        SELECT * INTO v_rev FROM patent.drawing_revisions r
         WHERE r.revision_id = p_revision AND r.tenant_id = v_grant.tenant_id
           AND r.matter_id = v_grant.matter_id AND r.track = 'B'
           AND r.source_handoff_id = v_grant.handoff_id;
        IF FOUND THEN
            v_found := true;
            EXIT;
        END IF;
    END LOOP;
    IF NOT v_found THEN
        PERFORM set_config('app.tenant_id', v_app_tenant::text, true);
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    v_signed_iso := to_char(p_signed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    v_signature := encode(sha256(convert_to(
        'illustrator-signoff.v1|' || v_rev.svg_sha256 || '|' || v_rev.pdf_sha256 || '|' ||
        v_rev.ir_sha256 || '|' || v_user || '|' || v_signed_iso || '|' || btrim(p_attestation),
        'UTF8')), 'hex');
    IF p_signature_sha256 IS NOT NULL AND btrim(p_signature_sha256) <> ''
       AND btrim(p_signature_sha256) <> v_signature THEN
        PERFORM set_config('app.tenant_id', v_app_tenant::text, true);
        RAISE EXCEPTION 'signoff_hash_mismatch' USING ERRCODE = '22023';
    END IF;
    INSERT INTO patent.illustrator_signoffs
        (signoff_id, tenant_id, matter_id, revision_id, handoff_id, illustrator_user_id,
         external_tenant_id, svg_sha256, pdf_sha256, ir_sha256, signature_sha256,
         signed_at, attestation, created_at)
    VALUES (v_id, v_rev.tenant_id, v_rev.matter_id, v_rev.revision_id, v_grant.handoff_id,
            v_user, v_app_tenant, v_rev.svg_sha256, v_rev.pdf_sha256, v_rev.ir_sha256,
            v_signature, p_signed_at, btrim(p_attestation), p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_rev.tenant_id, v_rev.matter_id, v_user,
            'drawing_illustrator_signed', v_id::text, NULL,
            jsonb_build_object('revisionId', v_rev.revision_id, 'signatureSha256', v_signature,
                               'svgSha256', v_rev.svg_sha256), p_now);
    PERFORM set_config('app.tenant_id', v_app_tenant::text, true);
    RETURN QUERY SELECT v_id, v_signature, v_rev.svg_sha256, v_rev.pdf_sha256, v_rev.ir_sha256;
END;
$$;

CREATE FUNCTION patent.record_drawing_approval(
    p_matter uuid,
    p_revision uuid,
    p_decision text,
    p_capacity text,
    p_reason text,
    p_now timestamptz
)
RETURNS TABLE (approval_id uuid, capacity text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_role text;
    v_derived text;
    v_rev patent.drawing_revisions%ROWTYPE;
    v_id uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL OR btrim(v_user) = '' THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_now IS NULL THEN
        RAISE EXCEPTION 'now_required' USING ERRCODE = '22023';
    END IF;
    IF p_decision IS NULL OR p_decision NOT IN ('approved', 'rejected') THEN
        RAISE EXCEPTION 'invalid_approval_decision' USING ERRCODE = '22023';
    END IF;
    IF p_reason IS NOT NULL AND char_length(btrim(p_reason)) > 1000 THEN
        RAISE EXCEPTION 'reason_invalid' USING ERRCODE = '22023';
    END IF;
    SELECT mm.role INTO v_role FROM patent.matter_members mm
     WHERE mm.tenant_id = v_tenant AND mm.matter_id = p_matter AND mm.user_id = v_user
       AND mm.revoked_at IS NULL AND NOT mm.is_external_guest;
    IF v_role IS NULL THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF v_role IN ('applicant_attester', 'matter_lead', 'inventor_attester') THEN
        v_derived := 'applicant';
    ELSIF v_role = 'practitioner_reviewer' THEN
        v_derived := 'practitioner';
    ELSE
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    IF p_capacity IS NOT NULL AND p_capacity <> v_derived THEN
        RAISE EXCEPTION 'invalid_approval_capacity' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_rev FROM patent.drawing_revisions r
     WHERE r.revision_id = p_revision AND r.tenant_id = v_tenant AND r.matter_id = p_matter
       AND r.track = 'B';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'drawing_revision_not_found' USING ERRCODE = 'P0002';
    END IF;
    INSERT INTO patent.drawing_approvals
        (approval_id, tenant_id, matter_id, revision_id, approver_user_id, capacity,
         decision, reason, svg_sha256, created_at)
    VALUES (v_id, v_tenant, p_matter, p_revision, v_user, v_derived, p_decision,
            NULLIF(btrim(COALESCE(p_reason, '')), ''), v_rev.svg_sha256, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES (gen_random_uuid(), v_tenant, p_matter, v_user, 'drawing_approval_recorded',
            v_id::text, NULLIF(btrim(COALESCE(p_reason, '')), ''),
            jsonb_build_object('revisionId', p_revision, 'decision', p_decision,
                               'capacity', v_derived), p_now);
    RETURN QUERY SELECT v_id, v_derived;
END;
$$;

CREATE FUNCTION patent.seal_track_b_revision(
    p_matter uuid,
    p_revision uuid,
    p_now timestamptz
)
RETURNS TABLE (seal_id uuid, manifest_id uuid, manifest_sha256 text)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_tenant uuid := patent.app_tenant_id();
    v_user text := patent.app_user_id();
    v_rev patent.drawing_revisions%ROWTYPE;
    v_signoff patent.illustrator_signoffs%ROWTYPE;
    v_approval patent.drawing_approvals%ROWTYPE;
    v_expected_signature text;
    v_signed_iso text;
    v_approval_iso text;
    v_sealed_iso text;
    v_manifest jsonb;
    v_manifest_hash text;
    v_manifest_id uuid := gen_random_uuid();
    v_seal_id uuid := gen_random_uuid();
BEGIN
    IF v_tenant IS NULL OR v_user IS NULL OR btrim(v_user) = '' THEN
        RAISE EXCEPTION 'tenant_context_required' USING ERRCODE = '28000';
    END IF;
    IF p_now IS NULL THEN
        RAISE EXCEPTION 'now_required' USING ERRCODE = '22023';
    END IF;
    IF NOT patent.drawing_internal_member(v_tenant, p_matter) THEN
        RAISE EXCEPTION 'forbidden' USING ERRCODE = '42501';
    END IF;
    SELECT * INTO v_rev FROM patent.drawing_revisions r
     WHERE r.revision_id = p_revision AND r.tenant_id = v_tenant AND r.matter_id = p_matter
       AND r.track = 'B';
    IF NOT FOUND THEN
        RAISE EXCEPTION 'drawing_revision_not_found' USING ERRCODE = 'P0002';
    END IF;
    PERFORM pg_advisory_xact_lock(hashtext('patent.drawing_seal'), hashtext(p_revision::text));
    IF EXISTS (
        SELECT 1 FROM patent.drawing_revision_seals s
         WHERE s.tenant_id = v_tenant AND s.revision_id = p_revision
    ) THEN
        RAISE EXCEPTION 'drawing_revision_already_sealed' USING ERRCODE = '23505';
    END IF;
    SELECT s.* INTO v_signoff FROM patent.illustrator_signoffs s
     WHERE s.tenant_id = v_tenant AND s.matter_id = p_matter AND s.revision_id = p_revision
       AND s.svg_sha256 = v_rev.svg_sha256 AND s.pdf_sha256 = v_rev.pdf_sha256
       AND s.ir_sha256 = v_rev.ir_sha256
       AND EXISTS (
           SELECT 1 FROM patent.drawing_illustrator_grants g
            WHERE g.tenant_id = s.tenant_id AND g.matter_id = s.matter_id
              AND g.handoff_id = s.handoff_id
              AND g.illustrator_user_id = s.illustrator_user_id
              AND g.external_tenant_id = s.external_tenant_id
       )
     ORDER BY s.created_at DESC, s.signoff_id DESC LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'illustrator_signoff_required' USING ERRCODE = '55000';
    END IF;
    v_signed_iso := to_char(v_signoff.signed_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    v_expected_signature := encode(sha256(convert_to(
        'illustrator-signoff.v1|' || v_signoff.svg_sha256 || '|' || v_signoff.pdf_sha256 || '|' ||
        v_signoff.ir_sha256 || '|' || v_signoff.illustrator_user_id || '|' ||
        v_signed_iso || '|' || v_signoff.attestation, 'UTF8')), 'hex');
    IF v_expected_signature <> v_signoff.signature_sha256 THEN
        RAISE EXCEPTION 'illustrator_signoff_invalid' USING ERRCODE = '22023';
    END IF;
    SELECT a.* INTO v_approval FROM patent.drawing_approvals a
     WHERE a.tenant_id = v_tenant AND a.matter_id = p_matter AND a.revision_id = p_revision
       AND a.decision = 'approved' AND a.svg_sha256 = v_rev.svg_sha256
       AND a.approver_user_id <> v_signoff.illustrator_user_id
     ORDER BY a.created_at DESC, a.approval_id DESC LIMIT 1;
    IF NOT FOUND THEN
        RAISE EXCEPTION 'drawing_approval_required' USING ERRCODE = '55000';
    END IF;
    v_approval_iso := to_char(v_approval.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    v_sealed_iso := to_char(p_now AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"');
    v_manifest := jsonb_build_object(
        'version', 'drawing-provenance.v1',
        'tenantId', v_tenant,
        'matterId', p_matter,
        'revisionId', p_revision,
        'revisionNumber', v_rev.revision_number,
        'sourceRevisionId', v_rev.derived_from_revision_id,
        'sourceHandoffId', v_rev.source_handoff_id,
        'sheetNumber', v_rev.sheet_number,
        'sheetCount', v_rev.sheet_count,
        'profile', v_rev.profile,
        'template', v_rev.template,
        'irSha256', v_rev.ir_sha256,
        'svgSha256', v_rev.svg_sha256,
        'pdfSha256', v_rev.pdf_sha256,
        'renderer', COALESCE(v_rev.preflight->>'renderer', 'patent-drawing-renderer-v1'),
        'popplerVersion', v_rev.preflight->>'popplerVersion',
        'preflight', v_rev.preflight,
        'referenceNumerals', COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
                'refId', rn.ref_id, 'numeral', rn.numeral,
                'kgNodeIds', to_jsonb(rn.kg_node_ids),
                'claimElementIds', to_jsonb(rn.claim_element_ids),
                'paragraphAnchors', to_jsonb(rn.paragraph_anchors),
                'figureIds', to_jsonb(rn.figure_ids),
                'boundRevisionId', rn.bound_revision_id
            ) ORDER BY rn.numeral)
            FROM patent.reference_numerals rn
            WHERE rn.tenant_id = v_tenant AND rn.matter_id = p_matter
        ), '[]'::jsonb),
        'illustratorSignoff', jsonb_build_object(
            'signoffId', v_signoff.signoff_id,
            'illustratorUserId', v_signoff.illustrator_user_id,
            'externalTenantId', v_signoff.external_tenant_id,
            'handoffId', v_signoff.handoff_id,
            'signatureSha256', v_signoff.signature_sha256,
            'svgSha256', v_signoff.svg_sha256,
            'pdfSha256', v_signoff.pdf_sha256,
            'irSha256', v_signoff.ir_sha256,
            'signedAt', v_signed_iso,
            'attestation', v_signoff.attestation
        ),
        'approval', jsonb_build_object(
            'approvalId', v_approval.approval_id,
            'approverUserId', v_approval.approver_user_id,
            'capacity', v_approval.capacity,
            'decision', v_approval.decision,
            'reason', v_approval.reason,
            'svgSha256', v_approval.svg_sha256,
            'createdAt', v_approval_iso
        ),
        'sealedByUserId', v_user,
        'sealedAt', v_sealed_iso
    );
    v_manifest_hash := encode(sha256(convert_to(patent.canonical_json(v_manifest), 'UTF8')), 'hex');
    INSERT INTO patent.drawing_provenance_manifests
        (manifest_id, tenant_id, matter_id, revision_id, manifest, manifest_sha256,
         created_by_user_id, created_at)
    VALUES (v_manifest_id, v_tenant, p_matter, p_revision, v_manifest, v_manifest_hash,
            v_user, p_now);
    INSERT INTO patent.drawing_revision_seals
        (seal_id, tenant_id, matter_id, revision_id, signoff_id, approval_id,
         provenance_manifest_id, svg_sha256, pdf_sha256, ir_sha256,
         sealed_at, created_by_user_id, created_at)
    VALUES (v_seal_id, v_tenant, p_matter, p_revision, v_signoff.signoff_id,
            v_approval.approval_id, v_manifest_id, v_rev.svg_sha256, v_rev.pdf_sha256,
            v_rev.ir_sha256, p_now, v_user, p_now);
    INSERT INTO patent.audit_events
        (event_id, tenant_id, matter_id, actor_user_id, event_type, subject_id, reason, details, created_at)
    VALUES
        (gen_random_uuid(), v_tenant, p_matter, v_user, 'drawing_provenance_manifest_created',
         v_manifest_id::text, NULL,
         jsonb_build_object('revisionId', p_revision, 'manifestSha256', v_manifest_hash), p_now),
        (gen_random_uuid(), v_tenant, p_matter, v_user, 'drawing_revision_sealed',
         v_seal_id::text, NULL,
         jsonb_build_object('revisionId', p_revision, 'signoffId', v_signoff.signoff_id,
                            'approvalId', v_approval.approval_id,
                            'manifestSha256', v_manifest_hash), p_now);
    RETURN QUERY SELECT v_seal_id, v_manifest_id, v_manifest_hash;
END;
$$;

-- ---------------------------------------------------------------------------
-- Security and privileges
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION patent.drawing_internal_member(uuid, uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.canonical_json(jsonb) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.check_reference_numeral_order() FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.allocate_reference_numeral(uuid, uuid, text[], text[], text[], text[], timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.grant_drawing_illustrator(uuid, uuid, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.revoke_drawing_illustrator_grant(uuid, timestamptz, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.create_track_b_drawing_revision(uuid, uuid, text, text, jsonb, text, text, text, text, bytea, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_drawing_illustrator_signoff(uuid, text, timestamptz, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_drawing_approval(uuid, uuid, text, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.seal_track_b_revision(uuid, uuid, timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION patent.drawing_internal_member(uuid, uuid) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.canonical_json(jsonb) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.allocate_reference_numeral(uuid, uuid, text[], text[], text[], text[], timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.grant_drawing_illustrator(uuid, uuid, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.revoke_drawing_illustrator_grant(uuid, timestamptz, text) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.create_track_b_drawing_revision(uuid, uuid, text, text, jsonb, text, text, text, text, bytea, text, jsonb, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.record_drawing_illustrator_signoff(uuid, text, timestamptz, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.record_drawing_approval(uuid, uuid, text, text, text, timestamptz) TO patent_web;
GRANT EXECUTE ON FUNCTION patent.seal_track_b_revision(uuid, uuid, timestamptz) TO patent_web;

GRANT SELECT ON
    patent.drawing_revisions,
    patent.reference_numerals,
    patent.drawing_handoffs,
    patent.drawing_illustrator_grants,
    patent.illustrator_signoffs,
    patent.drawing_approvals,
    patent.drawing_provenance_manifests,
    patent.drawing_revision_seals
TO patent_web, patent_worker;

GRANT INSERT (revision_id, tenant_id, matter_id, revision_number, track, source_handoff_id,
              derived_from_revision_id, sheet_number, sheet_count, template, profile,
              drawing_ir, ir_canonical, ir_sha256, svg, svg_sha256, pdfa, pdf_sha256,
              preflight, created_by_user_id, created_at)
   ON patent.drawing_revisions TO patent_web;
GRANT INSERT (numeral_id, tenant_id, matter_id, numeral, ref_id, bound_revision_id,
              kg_node_ids, claim_element_ids, paragraph_anchors, figure_ids,
              created_by_user_id, created_at)
   ON patent.reference_numerals TO patent_web;
GRANT INSERT (handoff_id, tenant_id, matter_id, source_revision_id, sheet_number, sheet_count,
              figure_label, template_svg, manifest, svg_sha256, manifest_sha256,
              created_by_user_id, created_at)
   ON patent.drawing_handoffs TO patent_web;
GRANT INSERT (signoff_id, tenant_id, matter_id, revision_id, handoff_id, illustrator_user_id,
              external_tenant_id, svg_sha256, pdf_sha256, ir_sha256, signature_sha256,
              signed_at, attestation, created_at)
   ON patent.illustrator_signoffs TO patent_web;
GRANT INSERT (approval_id, tenant_id, matter_id, revision_id, approver_user_id, capacity,
              decision, reason, svg_sha256, created_at)
   ON patent.drawing_approvals TO patent_web;

COMMIT;
