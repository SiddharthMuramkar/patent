BEGIN;

-- Replace the shared-master HKDF v2 upload constraint with per-matter split-key DEK encryption.
ALTER TABLE patent.matter_upload_blobs
    DROP CONSTRAINT IF EXISTS matter_upload_blobs_encrypted_v2;

ALTER TABLE patent.matter_upload_blobs
    ADD COLUMN IF NOT EXISTS encryption_scheme text NOT NULL DEFAULT 'legacy_plaintext'
    CHECK (encryption_scheme IN ('legacy_plaintext', 'matter_dek_v1'));

ALTER TABLE patent.matter_upload_blobs
    DROP CONSTRAINT IF EXISTS matter_upload_blobs_encrypted_dek;

ALTER TABLE patent.matter_upload_blobs
    ADD CONSTRAINT matter_upload_blobs_encrypted_dek CHECK (
        encryption_scheme <> 'matter_dek_v1' OR (
            extracted_text IS NULL AND (
                extraction_status <> 'extracted' OR (
                    key_version >= 1
                    AND octet_length(ciphertext) > 0
                    AND octet_length(nonce) = 12
                    AND octet_length(auth_tag) = 16
                )
            )
        )
    );

-- Ensure runtime roles have least-privilege access to DEK shares and upload blobs.
GRANT SELECT ON patent.matter_dek_shares TO patent_worker, drafting_worker;
GRANT SELECT, INSERT, UPDATE ON patent.matter_upload_blobs TO patent_web;

-- Allow non-walled Mode B tenant_admin / Verified Practitioner compliance actors to place
-- and co-release litigation holds without requiring disclosure-read/write matter membership.
CREATE OR REPLACE FUNCTION patent.can_act_on_litigation_hold(p_tenant uuid, p_matter uuid)
RETURNS boolean LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
    SELECT p_tenant = patent.app_tenant_id()
      AND patent.matter_belongs_to_tenant(p_tenant, p_matter)
      AND NOT patent.ethical_wall_denied(p_tenant, p_matter, patent.app_user_id())
      AND EXISTS (
        SELECT 1 FROM patent.tenants t
        JOIN patent.tenant_members tm ON tm.tenant_id = t.tenant_id
        WHERE t.tenant_id = p_tenant AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
          AND (
            (t.tenant_kind = 'personal'
             AND t.personal_owner_user_id = tm.user_id
             AND patent.can_write_matter(p_tenant, p_matter))
            OR (t.tenant_kind = 'firm'
                AND (tm.org_role = 'tenant_admin'
                     OR patent.is_verified_practitioner(p_tenant, tm.user_id, 'US', patent.request_now())
                     OR patent.is_verified_practitioner(p_tenant, tm.user_id, 'IN', patent.request_now())))
          )
      );
$$;
REVOKE ALL ON FUNCTION patent.can_act_on_litigation_hold(uuid, uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION patent.can_act_on_litigation_hold(uuid, uuid) TO patent_web;

COMMIT;
