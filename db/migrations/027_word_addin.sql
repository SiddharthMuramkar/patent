-- Phase 2/3 Office.js MS Word Add-in: server-issued Word Working Copies, tracked
-- change sync revisions, tombstones, encrypted snapshots, findings/provenance,
-- claim revisions with mandatory human re-freeze, collaboration presence/locks,
-- and bidirectional comment annotations. FORCE RLS + restrictive ethical walls.
-- Apply directly as patent_schema after 022_dual_mode_tenancy.sql.
BEGIN;

CREATE TABLE patent.word_addin_revisions (
    revision_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    parent_revision_id uuid REFERENCES patent.word_addin_revisions (revision_id),
    rebased_from_revision_id uuid REFERENCES patent.word_addin_revisions (revision_id),
    revision_number integer NOT NULL CHECK (revision_number > 0),
    revision_kind text NOT NULL CHECK (revision_kind IN ('BASELINE', 'WORD_ADDIN_SYNC')),
    edit_mode text NOT NULL CHECK (edit_mode IN ('phase2', 'phase3')),
    spec jsonb NOT NULL CHECK (jsonb_typeof(spec) = 'object'),
    ir_hash text NOT NULL CHECK (ir_hash ~ '^[0-9a-f]{64}$'),
    draft boolean NOT NULL DEFAULT true,
    verification_status text NOT NULL CHECK (
        verification_status IN ('not_required', 'queued', 'passed', 'blocked')
    ),
    created_by_member_id uuid REFERENCES patent.matter_members (member_id),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, revision_number)
);
CREATE INDEX word_addin_revisions_matter ON patent.word_addin_revisions (tenant_id, matter_id, created_at);

CREATE TABLE patent.word_addin_revision_heads (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    head_revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, matter_id)
);

CREATE TABLE patent.word_addin_working_copies (
    working_copy_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    base_revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    base_ir_hash text NOT NULL CHECK (base_ir_hash ~ '^[0-9a-f]{64}$'),
    edit_mode text NOT NULL CHECK (edit_mode IN ('phase2', 'phase3')),
    document bytea NOT NULL,
    document_sha256 text NOT NULL CHECK (document_sha256 ~ '^[0-9a-f]{64}$'),
    opaque_ids jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(opaque_ids) = 'object'),
    created_at timestamptz NOT NULL
);
CREATE INDEX word_addin_working_copies_matter ON patent.word_addin_working_copies (tenant_id, matter_id);

CREATE TABLE patent.word_addin_sessions (
    session_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    member_id uuid NOT NULL REFERENCES patent.matter_members (member_id),
    user_id text NOT NULL,
    working_copy_id uuid NOT NULL REFERENCES patent.word_addin_working_copies (working_copy_id) ON DELETE CASCADE,
    base_revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    base_ir_hash text NOT NULL CHECK (base_ir_hash ~ '^[0-9a-f]{64}$'),
    edit_mode text NOT NULL CHECK (edit_mode IN ('phase2', 'phase3')),
    commit_nonce text NOT NULL UNIQUE CHECK (char_length(commit_nonce) BETWEEN 32 AND 200),
    created_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    revoked_at timestamptz,
    nonce_consumed_at timestamptz,
    nonce_payload_hash text CHECK (nonce_payload_hash IS NULL OR nonce_payload_hash ~ '^[0-9a-f]{64}$'),
    nonce_result_revision_id uuid REFERENCES patent.word_addin_revisions (revision_id),
    nonce_result_body jsonb,
    nonce_consumed_kind text CHECK (
        nonce_consumed_kind IS NULL OR nonce_consumed_kind IN ('SYNCED', 'NO_CONTENT_CHANGE', 'REBASE')
    ),
    CHECK (expires_at > created_at)
);
CREATE INDEX word_addin_sessions_matter ON patent.word_addin_sessions (tenant_id, matter_id);

CREATE TABLE patent.word_addin_anchors (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    anchor_tag text NOT NULL CHECK (
        anchor_tag ~ '^(H|P|I|FN|FD|EQ|T|D)\.[0-9]{4}$'
        OR anchor_tag ~ '^CL\.[0-9]+$'
        OR anchor_tag ~ '^C[0-9]+\.E[0-9]+$'
    ),
    kind text NOT NULL,
    status text NOT NULL CHECK (status IN ('active', 'deleted', 'merged')),
    first_revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    last_revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    split_from text,
    merged_into text,
    deleted_in_revision uuid REFERENCES patent.word_addin_revisions (revision_id),
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (matter_id, anchor_tag),
    UNIQUE (tenant_id, matter_id, anchor_tag)
);

CREATE TABLE patent.word_addin_snapshots (
    snapshot_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id) ON DELETE CASCADE,
    working_copy_id uuid NOT NULL REFERENCES patent.word_addin_working_copies (working_copy_id),
    session_id uuid NOT NULL REFERENCES patent.word_addin_sessions (session_id),
    member_id uuid NOT NULL REFERENCES patent.matter_members (member_id),
    user_id text NOT NULL,
    raw_sha256 text NOT NULL CHECK (raw_sha256 ~ '^[0-9a-f]{64}$'),
    byte_size integer NOT NULL CHECK (byte_size > 0 AND byte_size <= 10485760),
    iv bytea NOT NULL CHECK (octet_length(iv) = 12),
    tag bytea NOT NULL CHECK (octet_length(tag) = 16),
    ciphertext bytea NOT NULL,
    algorithm text NOT NULL DEFAULT 'aes-256-gcm' CHECK (algorithm = 'aes-256-gcm'),
    snapshot_kind text NOT NULL CHECK (snapshot_kind IN ('accepted', 'rebased')),
    created_at timestamptz NOT NULL
);
CREATE INDEX word_addin_snapshots_revision ON patent.word_addin_snapshots (tenant_id, matter_id, revision_id);

CREATE TABLE patent.word_addin_findings (
    finding_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    anchor_tag text NOT NULL,
    rule_id text NOT NULL CHECK (char_length(btrim(rule_id)) BETWEEN 1 AND 80),
    severity text NOT NULL CHECK (severity IN ('info', 'warning', 'blocking')),
    message text NOT NULL CHECK (char_length(btrim(message)) BETWEEN 1 AND 2000),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'waived')),
    waiver_action_id uuid REFERENCES patent.practitioner_authority_actions (action_id),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CHECK ((status = 'waived') = (waiver_action_id IS NOT NULL))
);
CREATE INDEX word_addin_findings_revision ON patent.word_addin_findings (tenant_id, matter_id, revision_id);

CREATE TABLE patent.word_addin_provenance (
    provenance_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    anchor_tag text NOT NULL,
    source_ref text NOT NULL CHECK (char_length(btrim(source_ref)) BETWEEN 1 AND 500),
    kg_node_id text NOT NULL CHECK (char_length(btrim(kg_node_id)) BETWEEN 1 AND 120),
    quote text NOT NULL CHECK (char_length(btrim(quote)) BETWEEN 1 AND 4000),
    eligible boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL
);
CREATE INDEX word_addin_provenance_revision ON patent.word_addin_provenance (tenant_id, matter_id, revision_id);

CREATE TABLE patent.word_addin_comments (
    comment_row_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    working_copy_id uuid NOT NULL REFERENCES patent.word_addin_working_copies (working_copy_id),
    word_comment_id text NOT NULL CHECK (char_length(btrim(word_comment_id)) BETWEEN 1 AND 80),
    anchor_tag text,
    author_user_id text NOT NULL,
    body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 4000),
    non_canonical boolean NOT NULL DEFAULT true CHECK (non_canonical),
    created_at timestamptz NOT NULL,
    UNIQUE (working_copy_id, word_comment_id)
);

CREATE TABLE patent.word_addin_annotations (
    annotation_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    anchor_tag text NOT NULL,
    finding_id uuid REFERENCES patent.word_addin_findings (finding_id),
    body text NOT NULL CHECK (char_length(btrim(body)) BETWEEN 1 AND 4000),
    status text NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'resolved', 'waived')),
    source text NOT NULL CHECK (source IN ('canonical', 'word')),
    word_comment_id text,
    created_by_user_id text NOT NULL,
    waiver_action_id uuid REFERENCES patent.practitioner_authority_actions (action_id),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    CHECK ((status = 'waived') = (waiver_action_id IS NOT NULL))
);
CREATE INDEX word_addin_annotations_revision ON patent.word_addin_annotations (tenant_id, matter_id, revision_id);
CREATE INDEX word_addin_annotations_word_comment ON patent.word_addin_annotations (matter_id, word_comment_id)
    WHERE word_comment_id IS NOT NULL;

CREATE TABLE patent.word_addin_verification_queue (
    job_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id) ON DELETE CASCADE,
    working_copy_id uuid NOT NULL REFERENCES patent.word_addin_working_copies (working_copy_id),
    trigger_kind text NOT NULL CHECK (trigger_kind IN ('WORD_ADDIN_SYNC', 'WORD_ADDIN_REBASE')),
    stages jsonb NOT NULL CHECK (jsonb_typeof(stages) = 'array' AND stages @> '["L1","L2"]'::jsonb),
    impacted_slots jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(impacted_slots) = 'array'),
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'claimed', 'completed')),
    created_at timestamptz NOT NULL
);
CREATE INDEX word_addin_verification_revision ON patent.word_addin_verification_queue (tenant_id, matter_id, revision_id);

CREATE TABLE patent.word_addin_claim_revisions (
    claim_revision_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    parent_claim_revision_id uuid REFERENCES patent.word_addin_claim_revisions (claim_revision_id),
    claim_revision_number integer NOT NULL CHECK (claim_revision_number > 0),
    claims jsonb NOT NULL CHECK (jsonb_typeof(claims) = 'array'),
    freeze_status text NOT NULL CHECK (freeze_status IN ('requires_refreeze', 'refrozen')),
    impacted_slots jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(impacted_slots) = 'array'),
    retained_slots jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(retained_slots) = 'array'),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    refrozen_at timestamptz,
    refrozen_by_user_id text,
    CHECK (
        (freeze_status = 'refrozen') = (refrozen_at IS NOT NULL AND refrozen_by_user_id IS NOT NULL)
    ),
    UNIQUE (tenant_id, matter_id, claim_revision_number)
);

CREATE TABLE patent.word_addin_revision_slots (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id) ON DELETE CASCADE,
    slot_key text NOT NULL CHECK (char_length(btrim(slot_key)) BETWEEN 1 AND 120),
    anchor_tag text NOT NULL,
    status text NOT NULL CHECK (status IN ('impacted', 'retained')),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 200),
    claim_refs jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(claim_refs) = 'array'),
    PRIMARY KEY (revision_id, slot_key)
);

CREATE TABLE patent.word_addin_presence (
    presence_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    working_copy_id uuid NOT NULL REFERENCES patent.word_addin_working_copies (working_copy_id) ON DELETE CASCADE,
    session_id uuid NOT NULL UNIQUE REFERENCES patent.word_addin_sessions (session_id) ON DELETE CASCADE,
    member_id uuid NOT NULL REFERENCES patent.matter_members (member_id),
    user_id text NOT NULL,
    anchor_tag text,
    status text NOT NULL CHECK (status IN ('active', 'idle')),
    updated_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    CHECK (expires_at > updated_at)
);
CREATE INDEX word_addin_presence_matter ON patent.word_addin_presence (tenant_id, matter_id, expires_at);

CREATE TABLE patent.word_addin_block_locks (
    lock_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    working_copy_id uuid NOT NULL REFERENCES patent.word_addin_working_copies (working_copy_id) ON DELETE CASCADE,
    anchor_tag text NOT NULL,
    holder_member_id uuid NOT NULL REFERENCES patent.matter_members (member_id),
    holder_user_id text NOT NULL,
    holder_session_id uuid NOT NULL REFERENCES patent.word_addin_sessions (session_id),
    acquired_at timestamptz NOT NULL,
    expires_at timestamptz NOT NULL,
    released_at timestamptz,
    CHECK (expires_at > acquired_at)
);
CREATE UNIQUE INDEX word_addin_block_locks_active_unique
    ON patent.word_addin_block_locks (working_copy_id, anchor_tag)
    WHERE released_at IS NULL;

CREATE TABLE patent.word_addin_rebase_events (
    rebase_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL REFERENCES patent.matters (matter_id) ON DELETE CASCADE,
    session_id uuid NOT NULL REFERENCES patent.word_addin_sessions (session_id),
    member_id uuid NOT NULL REFERENCES patent.matter_members (member_id),
    user_id text NOT NULL,
    stale_base_revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    head_revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    result_revision_id uuid NOT NULL REFERENCES patent.word_addin_revisions (revision_id),
    resolution_map jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(resolution_map) = 'object'),
    created_at timestamptz NOT NULL
);

-- Tombstoned IDs are never reusable and anchor identity columns are immutable.
CREATE FUNCTION patent.word_addin_anchor_guard() RETURNS trigger
LANGUAGE plpgsql
AS $$
BEGIN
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
CREATE TRIGGER word_addin_anchors_guard
    BEFORE UPDATE ON patent.word_addin_anchors
    FOR EACH ROW EXECUTE FUNCTION patent.word_addin_anchor_guard();

-- ENABLE + FORCE RLS on every new tenant table.
ALTER TABLE patent.word_addin_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_revision_heads ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_revision_heads FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_working_copies ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_working_copies FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_sessions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_sessions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_anchors ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_anchors FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_snapshots ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_snapshots FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_findings ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_findings FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_provenance ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_provenance FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_comments ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_comments FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_annotations ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_annotations FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_verification_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_verification_queue FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_claim_revisions ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_claim_revisions FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_revision_slots ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_revision_slots FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_presence ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_presence FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_block_locks ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_block_locks FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_rebase_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.word_addin_rebase_events FORCE ROW LEVEL SECURITY;

-- Permissive matter membership + restrictive ethical-wall policies.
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
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I FOR ALL TO PUBLIC
             USING (
                tenant_id = patent.app_tenant_id()
                AND EXISTS (
                    SELECT 1 FROM patent.matter_members mm
                     WHERE mm.matter_id = %I.matter_id
                       AND mm.tenant_id = %I.tenant_id
                       AND mm.user_id = patent.app_user_id()
                       AND mm.revoked_at IS NULL
                )
             )
             WITH CHECK (
                tenant_id = patent.app_tenant_id()
                AND EXISTS (
                    SELECT 1 FROM patent.matter_members mm
                     WHERE mm.matter_id = %I.matter_id
                       AND mm.tenant_id = %I.tenant_id
                       AND mm.user_id = patent.app_user_id()
                       AND mm.revoked_at IS NULL
                )
             )',
            v_table || '_access', v_table, v_table, v_table, v_table, v_table
        );
        EXECUTE format(
            'CREATE POLICY %I ON patent.%I AS RESTRICTIVE FOR ALL TO PUBLIC
             USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
             WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))',
            v_table || '_ethical_wall_deny', v_table
        );
    END LOOP;
END;
$$;

-- Least-privilege runtime grants (no DELETE/TRUNCATE/TRIGGER for runtime roles).
GRANT SELECT ON
    patent.word_addin_revisions, patent.word_addin_revision_heads,
    patent.word_addin_working_copies, patent.word_addin_sessions,
    patent.word_addin_anchors, patent.word_addin_snapshots,
    patent.word_addin_findings, patent.word_addin_provenance,
    patent.word_addin_comments, patent.word_addin_annotations,
    patent.word_addin_verification_queue, patent.word_addin_claim_revisions,
    patent.word_addin_revision_slots, patent.word_addin_presence,
    patent.word_addin_block_locks, patent.word_addin_rebase_events
TO patent_web;

GRANT INSERT (revision_id, tenant_id, matter_id, parent_revision_id, rebased_from_revision_id,
              revision_number, revision_kind, edit_mode, spec, ir_hash, draft,
              verification_status, created_by_member_id, created_by_user_id, created_at)
    ON patent.word_addin_revisions TO patent_web;
GRANT UPDATE (verification_status) ON patent.word_addin_revisions TO patent_web;

GRANT INSERT (tenant_id, matter_id, head_revision_id, updated_at)
    ON patent.word_addin_revision_heads TO patent_web;
GRANT UPDATE (head_revision_id, updated_at) ON patent.word_addin_revision_heads TO patent_web;

GRANT INSERT (working_copy_id, tenant_id, matter_id, base_revision_id, base_ir_hash,
              edit_mode, document, document_sha256, opaque_ids, created_at)
    ON patent.word_addin_working_copies TO patent_web;

GRANT INSERT (session_id, tenant_id, matter_id, member_id, user_id, working_copy_id,
              base_revision_id, base_ir_hash, edit_mode, commit_nonce, created_at, expires_at)
    ON patent.word_addin_sessions TO patent_web;
GRANT UPDATE (expires_at, revoked_at, nonce_consumed_at, nonce_payload_hash,
              nonce_result_revision_id, nonce_result_body, nonce_consumed_kind)
    ON patent.word_addin_sessions TO patent_web;

GRANT INSERT (tenant_id, matter_id, anchor_tag, kind, status, first_revision_id,
              last_revision_id, split_from, merged_into, deleted_in_revision, updated_at)
    ON patent.word_addin_anchors TO patent_web;
GRANT UPDATE (status, last_revision_id, merged_into, deleted_in_revision, updated_at)
    ON patent.word_addin_anchors TO patent_web;

GRANT INSERT (snapshot_id, tenant_id, matter_id, revision_id, working_copy_id, session_id,
              member_id, user_id, raw_sha256, byte_size, iv, tag, ciphertext, algorithm,
              snapshot_kind, created_at)
    ON patent.word_addin_snapshots TO patent_web;

GRANT INSERT (finding_id, tenant_id, matter_id, revision_id, anchor_tag, rule_id, severity,
              message, status, waiver_action_id, created_at, updated_at)
    ON patent.word_addin_findings TO patent_web;
GRANT UPDATE (status, waiver_action_id, updated_at) ON patent.word_addin_findings TO patent_web;

GRANT INSERT (provenance_id, tenant_id, matter_id, revision_id, anchor_tag, source_ref,
              kg_node_id, quote, eligible, created_at)
    ON patent.word_addin_provenance TO patent_web;

GRANT INSERT (comment_row_id, tenant_id, matter_id, revision_id, working_copy_id,
              word_comment_id, anchor_tag, author_user_id, body, non_canonical, created_at)
    ON patent.word_addin_comments TO patent_web;
GRANT UPDATE (anchor_tag, author_user_id, body) ON patent.word_addin_comments TO patent_web;

GRANT INSERT (annotation_id, tenant_id, matter_id, revision_id, anchor_tag, finding_id,
              body, status, source, word_comment_id, created_by_user_id, waiver_action_id,
              created_at, updated_at)
    ON patent.word_addin_annotations TO patent_web;
GRANT UPDATE (anchor_tag, finding_id, body, status, word_comment_id, waiver_action_id, updated_at)
    ON patent.word_addin_annotations TO patent_web;

GRANT INSERT (job_id, tenant_id, matter_id, revision_id, working_copy_id, trigger_kind,
              stages, impacted_slots, status, created_at)
    ON patent.word_addin_verification_queue TO patent_web;
GRANT UPDATE (status) ON patent.word_addin_verification_queue TO patent_web;

GRANT INSERT (claim_revision_id, tenant_id, matter_id, revision_id, parent_claim_revision_id,
              claim_revision_number, claims, freeze_status, impacted_slots, retained_slots,
              created_by_user_id, created_at)
    ON patent.word_addin_claim_revisions TO patent_web;
GRANT UPDATE (freeze_status, refrozen_at, refrozen_by_user_id)
    ON patent.word_addin_claim_revisions TO patent_web;

GRANT INSERT (tenant_id, matter_id, revision_id, slot_key, anchor_tag, status, reason, claim_refs)
    ON patent.word_addin_revision_slots TO patent_web;

GRANT INSERT (presence_id, tenant_id, matter_id, working_copy_id, session_id, member_id,
              user_id, anchor_tag, status, updated_at, expires_at)
    ON patent.word_addin_presence TO patent_web;
GRANT UPDATE (anchor_tag, status, updated_at, expires_at) ON patent.word_addin_presence TO patent_web;

GRANT INSERT (lock_id, tenant_id, matter_id, working_copy_id, anchor_tag, holder_member_id,
              holder_user_id, holder_session_id, acquired_at, expires_at, released_at)
    ON patent.word_addin_block_locks TO patent_web;
GRANT UPDATE (holder_member_id, holder_user_id, holder_session_id, acquired_at,
              expires_at, released_at)
    ON patent.word_addin_block_locks TO patent_web;

GRANT INSERT (rebase_id, tenant_id, matter_id, session_id, member_id, user_id,
              stale_base_revision_id, head_revision_id, result_revision_id, resolution_map,
              created_at)
    ON patent.word_addin_rebase_events TO patent_web;

COMMIT;
