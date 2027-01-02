BEGIN;

-- Disclosure authorization is scoped to the matter, tenant and configured provider.
-- A worker reads current consent before every external inference send.
CREATE TABLE patent.matter_inference_authorizations (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    provider text NOT NULL CHECK (provider IN ('vercel_gateway', 'openrouter')),
    verification_id uuid REFERENCES patent.zdr_catalog_verifications (verification_id),
    authorized_by_user_id text NOT NULL CHECK (length(btrim(authorized_by_user_id)) > 0),
    authorized_at timestamptz NOT NULL,
    revoked_at timestamptz CHECK (revoked_at IS NULL OR revoked_at >= authorized_at),
    PRIMARY KEY (tenant_id, matter_id, provider)
);
ALTER TABLE patent.matter_inference_authorizations ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_inference_authorizations FORCE ROW LEVEL SECURITY;
CREATE POLICY matter_inference_authorizations_owner_select ON patent.matter_inference_authorizations
    FOR SELECT TO patent_web USING (
        tenant_id = patent.app_tenant_id() AND patent.can_write_matter(tenant_id, matter_id) AND EXISTS (
            SELECT 1 FROM patent.matters m
             WHERE m.tenant_id = matter_inference_authorizations.tenant_id
               AND m.matter_id = matter_inference_authorizations.matter_id
               AND m.owner_user_id = patent.app_user_id()
        )
    );
CREATE POLICY matter_inference_authorizations_owner_insert ON patent.matter_inference_authorizations
    FOR INSERT TO patent_web WITH CHECK (
        tenant_id = patent.app_tenant_id() AND patent.can_write_matter(tenant_id, matter_id)
        AND authorized_by_user_id = patent.app_user_id()
        AND EXISTS (
            SELECT 1 FROM patent.matters m
             WHERE m.tenant_id = matter_inference_authorizations.tenant_id
               AND m.matter_id = matter_inference_authorizations.matter_id
               AND m.owner_user_id = patent.app_user_id()
        )
    );
CREATE POLICY matter_inference_authorizations_owner_update ON patent.matter_inference_authorizations
    FOR UPDATE TO patent_web USING (
        tenant_id = patent.app_tenant_id() AND patent.can_write_matter(tenant_id, matter_id) AND EXISTS (
            SELECT 1 FROM patent.matters m
             WHERE m.tenant_id = matter_inference_authorizations.tenant_id
               AND m.matter_id = matter_inference_authorizations.matter_id
               AND m.owner_user_id = patent.app_user_id()
        )
    ) WITH CHECK (
        tenant_id = patent.app_tenant_id() AND patent.can_write_matter(tenant_id, matter_id)
        AND authorized_by_user_id = patent.app_user_id()
        AND EXISTS (
            SELECT 1 FROM patent.matters m
             WHERE m.tenant_id = matter_inference_authorizations.tenant_id
               AND m.matter_id = matter_inference_authorizations.matter_id
               AND m.owner_user_id = patent.app_user_id()
        )
    );
CREATE POLICY matter_inference_authorizations_worker_read ON patent.matter_inference_authorizations
    FOR SELECT TO patent_worker, drafting_worker USING (tenant_id = patent.app_tenant_id());
CREATE POLICY matter_inference_authorizations_schema ON patent.matter_inference_authorizations
    FOR ALL TO patent_schema USING (true) WITH CHECK (true);
REVOKE ALL ON TABLE patent.matter_inference_authorizations FROM PUBLIC;
GRANT SELECT ON patent.matter_inference_authorizations TO patent_web, patent_worker, drafting_worker;
GRANT INSERT ON patent.matter_inference_authorizations TO patent_web;
GRANT UPDATE (verification_id, authorized_by_user_id, authorized_at, revoked_at) ON patent.matter_inference_authorizations TO patent_web;
GRANT SELECT ON patent.release_gate_controls, patent.zdr_catalog_verifications,
    patent.compliance_bootstrap_records, patent.eval_tier_results, patent.eval_fixture_registry,
    patent.eval_calibration_signoffs, patent.eval_escaped_defects TO patent_worker, drafting_worker;

-- Authenticated uploads store a v2 ciphertext and no plaintext sidecar.
ALTER TABLE patent.matter_upload_blobs ADD CONSTRAINT matter_upload_blobs_encrypted_v2
    CHECK (key_version <> 2 OR (
        extracted_text IS NULL AND (extraction_status <> 'extracted' OR (
            octet_length(ciphertext) > 0 AND octet_length(nonce) = 12 AND octet_length(auth_tag) = 16
        ))
    ));

-- Version the pricing model for the distinct Google reasoned verification judge.
INSERT INTO patent.gateway_pricing_configs (version, config, effective_at, active, created_at)
SELECT 'gateway-us-zdr-v3', jsonb_set(config, '{models,google/gemini-2.5-pro}',
       '{"inputPerMillion":1.25,"outputPerMillion":10,"cacheReadPerMillion":0.125,"cacheWritePerMillion":1.25,
         "highTierThreshold":200000,"highInputPerMillion":2.5,"highOutputPerMillion":15,
         "highCacheReadPerMillion":0.25,"highCacheWritePerMillion":2.5,"providerAllowlist":["vertex"]}'::jsonb),
       '2026-06-02T00:00:00Z', true, '2026-06-02T00:00:00Z'
  FROM patent.gateway_pricing_configs WHERE version = 'gateway-us-zdr-v2'
ON CONFLICT (version) DO NOTHING;

-- All matter-scoped hold operations now use the common two-person release lifecycle.
REVOKE EXECUTE ON FUNCTION patent.set_litigation_hold(uuid, text, timestamptz) FROM patent_web;
REVOKE EXECUTE ON FUNCTION patent.release_litigation_hold(uuid, text, timestamptz) FROM patent_web;

CREATE FUNCTION patent.can_act_on_litigation_hold(p_tenant uuid, p_matter uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT p_tenant = patent.app_tenant_id() AND patent.can_write_matter(p_tenant, p_matter)
      AND EXISTS (
        SELECT 1 FROM patent.tenants t
        JOIN patent.tenant_members tm ON tm.tenant_id = t.tenant_id
        WHERE t.tenant_id = p_tenant AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
          AND ((t.tenant_kind = 'personal' AND t.personal_owner_user_id = tm.user_id)
            OR (t.tenant_kind = 'firm' AND (tm.org_role = 'tenant_admin'
              OR patent.is_verified_practitioner(p_tenant, tm.user_id, 'US', patent.request_now())
              OR patent.is_verified_practitioner(p_tenant, tm.user_id, 'IN', patent.request_now()))))
      );
$$;
REVOKE ALL ON FUNCTION patent.can_act_on_litigation_hold(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.can_act_on_litigation_hold(uuid, uuid) TO patent_web;

DROP POLICY litigation_holds_insert ON patent.litigation_holds;
CREATE POLICY litigation_holds_insert ON patent.litigation_holds FOR INSERT TO patent_web
    WITH CHECK (patent.can_act_on_litigation_hold(tenant_id, matter_id) AND status = 'active'
       AND activated_by_user_id = patent.app_user_id());
DROP POLICY litigation_holds_update ON patent.litigation_holds;
CREATE POLICY litigation_holds_update ON patent.litigation_holds FOR UPDATE TO patent_web
    USING (patent.can_act_on_litigation_hold(tenant_id, matter_id))
    WITH CHECK (patent.can_act_on_litigation_hold(tenant_id, matter_id));
DROP POLICY litigation_hold_events_insert ON patent.litigation_hold_events;
CREATE POLICY litigation_hold_events_insert ON patent.litigation_hold_events FOR INSERT TO patent_web
    WITH CHECK (patent.can_act_on_litigation_hold(tenant_id, matter_id) AND actor_user_id = patent.app_user_id()
      AND EXISTS (SELECT 1 FROM patent.litigation_holds h WHERE h.hold_id = litigation_hold_events.hold_id
        AND h.tenant_id = litigation_hold_events.tenant_id AND h.matter_id = litigation_hold_events.matter_id));

CREATE FUNCTION patent.enforce_common_hold_release() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
BEGIN
    IF current_user <> 'patent_web' THEN RETURN NEW; END IF;
    IF NEW.hold_id IS DISTINCT FROM OLD.hold_id OR NEW.tenant_id IS DISTINCT FROM OLD.tenant_id
       OR NEW.matter_id IS DISTINCT FROM OLD.matter_id OR NEW.reason IS DISTINCT FROM OLD.reason
       OR NEW.activated_by_user_id IS DISTINCT FROM OLD.activated_by_user_id
       OR NEW.activated_at IS DISTINCT FROM OLD.activated_at
       OR OLD.status <> 'active' OR NEW.status <> 'released' THEN
        RAISE EXCEPTION 'litigation_hold_immutable' USING ERRCODE = '42501';
    END IF;
    IF NOT EXISTS (SELECT 1 FROM patent.litigation_hold_events e WHERE e.hold_id = OLD.hold_id
       AND e.event_type = 'released' AND e.actor_user_id = patent.app_user_id()) THEN
        RAISE EXCEPTION 'release_event_required' USING ERRCODE = '42501';
    END IF;
    IF EXISTS (SELECT 1 FROM patent.tenants t WHERE t.tenant_id = OLD.tenant_id AND t.tenant_kind = 'firm')
       AND NOT EXISTS (SELECT 1 FROM patent.litigation_hold_events e WHERE e.hold_id = OLD.hold_id
         AND e.event_type = 'release_requested' AND e.actor_user_id <> patent.app_user_id()) THEN
        RAISE EXCEPTION 'second_approver_required' USING ERRCODE = '42501';
    END IF;
    RETURN NEW;
END;
$$;
REVOKE ALL ON FUNCTION patent.enforce_common_hold_release() FROM PUBLIC;
CREATE TRIGGER common_hold_release_guard BEFORE UPDATE ON patent.litigation_holds
    FOR EACH ROW EXECUTE FUNCTION patent.enforce_common_hold_release();

-- Content-free bridge checks a search token's current matter membership without granting
-- any access to drafting tables or returning matter content across the boundary.
CREATE FUNCTION search.is_scope_authorized(p_tenant uuid, p_user text, p_matter uuid)
RETURNS boolean LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    old_tenant text := current_setting('app.tenant_id', true);
    old_user text := current_setting('app.user_id', true);
    authorized boolean := false;
BEGIN
    IF p_tenant IS NULL OR p_user IS NULL OR btrim(p_user) = '' THEN RETURN false; END IF;
    PERFORM set_config('app.tenant_id', p_tenant::text, true);
    PERFORM set_config('app.user_id', p_user, true);
    SELECT EXISTS (SELECT 1 FROM patent.tenant_members tm
                    WHERE tm.tenant_id = p_tenant AND tm.user_id = p_user AND tm.revoked_at IS NULL)
      AND (p_matter IS NULL OR patent.has_matter_access(p_tenant, p_matter)) INTO authorized;
    PERFORM set_config('app.tenant_id', COALESCE(old_tenant, ''), true);
    PERFORM set_config('app.user_id', COALESCE(old_user, ''), true);
    RETURN COALESCE(authorized, false);
END;
$$;
REVOKE ALL ON FUNCTION search.is_scope_authorized(uuid, text, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION search.is_scope_authorized(uuid, text, uuid) TO search_worker;

-- Durable, single-claim human-approved search dispatch. A lost lease is terminal;
-- a user can create a new approved query if the first outbound attempt is uncertain.
ALTER TABLE search.search_queries ADD COLUMN dispatch_started_at timestamptz;
CREATE FUNCTION search.claim_dispatch_approval(p_now timestamptz)
RETURNS TABLE(approval_id uuid, tenant_id uuid)
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
    candidate record;
BEGIN
    IF p_now IS NULL THEN RAISE EXCEPTION 'now_required' USING ERRCODE = '22023'; END IF;
    UPDATE search.search_queries q SET status = 'rejected'
       WHERE q.status = 'dispatched' AND q.dispatch_started_at <= p_now - interval '10 minutes';
    UPDATE search.search_queries q SET status = 'rejected'
       WHERE q.status = 'approved' AND q.expires_at <= p_now;
    SELECT a.approval_id, a.tenant_id, a.matter_id, a.approved_by_user_id, a.residency, a.query_id
      INTO candidate FROM search.search_dispatch_approvals a
      JOIN search.search_queries q ON q.query_id = a.query_id AND q.tenant_id = a.tenant_id
         AND q.matter_id IS NOT DISTINCT FROM a.matter_id AND q.payload_sha256 = a.payload_sha256
     WHERE q.status = 'approved' AND q.expires_at > p_now AND a.expires_at > p_now
       AND a.payload_approved AND a.endpoint_approved AND a.residency_approved
       AND NOT EXISTS (SELECT 1 FROM search.search_runs r WHERE r.approval_id = a.approval_id)
     ORDER BY a.approved_at, a.approval_id LIMIT 1 FOR UPDATE OF q SKIP LOCKED;
    IF NOT FOUND THEN RETURN; END IF;
    IF NOT search.is_scope_authorized(candidate.tenant_id, candidate.approved_by_user_id, candidate.matter_id)
       OR (candidate.residency = 'EU' AND NOT EXISTS (
          SELECT 1 FROM search.export_clearance(candidate.tenant_id, candidate.matter_id, p_now) x WHERE x.allowed
       )) THEN
        UPDATE search.search_queries q SET status = 'rejected' WHERE q.query_id = candidate.query_id;
        RETURN;
    END IF;
    UPDATE search.search_queries q SET status = 'dispatched', dispatch_started_at = p_now WHERE q.query_id = candidate.query_id;
    RETURN QUERY SELECT candidate.approval_id, candidate.tenant_id;
END;
$$;
REVOKE ALL ON FUNCTION search.claim_dispatch_approval(timestamptz) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION search.claim_dispatch_approval(timestamptz) TO search_worker;

COMMIT;
