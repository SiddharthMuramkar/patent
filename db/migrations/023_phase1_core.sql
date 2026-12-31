-- Phase 1 core: split-key DEK crypto-erasure, retention, litigation hold,
-- plan entitlements, DBOS durability outbox/checkpoints, US Audited ZDR
-- reservation ledger, and Pre-Intake Compliance Gate state.
-- Apply as patent_schema after 022_dual_mode_tenancy.sql.
BEGIN;

-- ---------------------------------------------------------------------------
-- Global configuration (not tenant-scoped, read-only to runtime roles).
-- ---------------------------------------------------------------------------

CREATE TABLE patent.billing_configs (
    plan text NOT NULL CHECK (plan IN ('solo_trial', 'solo_payg', 'firm_pilot', 'firm_enterprise')),
    version text NOT NULL CHECK (char_length(btrim(version)) BETWEEN 1 AND 80),
    config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
    effective_at timestamptz NOT NULL,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (plan, version)
);

CREATE TABLE patent.gateway_pricing_configs (
    version text PRIMARY KEY CHECK (char_length(btrim(version)) BETWEEN 1 AND 80),
    config jsonb NOT NULL CHECK (jsonb_typeof(config) = 'object'),
    effective_at timestamptz NOT NULL,
    active boolean NOT NULL DEFAULT true,
    created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE patent.application_versions (
    application_version text PRIMARY KEY CHECK (char_length(btrim(application_version)) BETWEEN 1 AND 120),
    git_sha text NOT NULL CHECK (char_length(btrim(git_sha)) BETWEEN 1 AND 120),
    created_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL
);

-- ---------------------------------------------------------------------------
-- Tenant-scoped tables.
-- ---------------------------------------------------------------------------

CREATE TABLE patent.tenant_entitlements (
    entitlement_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    plan text NOT NULL CHECK (plan IN ('solo_trial', 'solo_payg', 'firm_pilot', 'firm_enterprise')),
    config_version text NOT NULL,
    status text NOT NULL CHECK (status IN ('active', 'cancelled')),
    started_at timestamptz NOT NULL,
    ended_at timestamptz,
    overrides jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(overrides) = 'object'),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    FOREIGN KEY (plan, config_version) REFERENCES patent.billing_configs (plan, version)
);
CREATE UNIQUE INDEX tenant_entitlements_active_unique
    ON patent.tenant_entitlements (tenant_id) WHERE status = 'active';

CREATE TABLE patent.usage_ledger (
    entry_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid,
    user_id text,
    kind text NOT NULL CHECK (kind IN (
        'matter_credit', 'search_credit', 'heavy_enabled', 'sso_enabled', 'guest_seat',
        'top_up', 'llm_request', 'adjustment'
    )),
    plan text,
    config_version text,
    quantity numeric(18, 6) NOT NULL DEFAULT 1 CHECK (quantity >= 0),
    unit text NOT NULL DEFAULT 'count' CHECK (char_length(btrim(unit)) BETWEEN 1 AND 40),
    cost_usd numeric(14, 6) NOT NULL DEFAULT 0 CHECK (cost_usd >= 0),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
    occurred_at timestamptz NOT NULL,
    idempotency_key text
);
CREATE UNIQUE INDEX usage_ledger_idempotency_unique
    ON patent.usage_ledger (tenant_id, idempotency_key)
    WHERE idempotency_key IS NOT NULL;
CREATE INDEX usage_ledger_tenant_matter ON patent.usage_ledger (tenant_id, matter_id, kind, occurred_at);

CREATE TABLE patent.org_monthly_ceilings (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    month_start date NOT NULL,
    ceiling_usd numeric(14, 6) NOT NULL CHECK (ceiling_usd >= 0),
    set_by_user_id text NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, month_start)
);

CREATE TABLE patent.matter_dek_shares (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    key_version integer NOT NULL CHECK (key_version >= 1),
    share_neon bytea NOT NULL,
    status text NOT NULL CHECK (status IN ('active', 'rotated', 'erased')),
    created_at timestamptz NOT NULL,
    rotated_at timestamptz,
    erased_at timestamptz,
    PRIMARY KEY (tenant_id, matter_id, key_version)
);

CREATE TABLE patent.matter_encrypted_records (
    record_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    record_kind text NOT NULL CHECK (char_length(btrim(record_kind)) BETWEEN 1 AND 60),
    column_id text,
    key_version integer NOT NULL CHECK (key_version >= 1),
    nonce bytea NOT NULL,
    ciphertext bytea NOT NULL,
    auth_tag bytea NOT NULL,
    aad text NOT NULL,
    byte_size integer NOT NULL CHECK (byte_size >= 0),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
    created_at timestamptz NOT NULL,
    expires_at timestamptz,
    purged_at timestamptz
);
CREATE INDEX matter_encrypted_records_retention
    ON patent.matter_encrypted_records (tenant_id, matter_id, record_kind, purged_at, expires_at);
CREATE UNIQUE INDEX matter_encrypted_records_column_unique
    ON patent.matter_encrypted_records (tenant_id, matter_id, record_kind, column_id)
    WHERE column_id IS NOT NULL;

CREATE TABLE patent.matter_blobs (
    blob_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    blob_key text NOT NULL CHECK (char_length(btrim(blob_key)) BETWEEN 1 AND 400),
    byte_size integer NOT NULL CHECK (byte_size >= 0),
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    key_version integer NOT NULL CHECK (key_version >= 1),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
    created_at timestamptz NOT NULL,
    expires_at timestamptz,
    deleted_at timestamptz,
    UNIQUE (tenant_id, blob_key)
);
CREATE INDEX matter_blobs_matter ON patent.matter_blobs (tenant_id, matter_id, deleted_at);

CREATE TABLE patent.matter_lifecycle (
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    status text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'pending_deletion', 'erased')),
    deletion_requested_at timestamptz,
    deletion_grace_until timestamptz,
    crypto_erased_at timestamptz,
    blobs_deleted_at timestamptz,
    workos_purged_at timestamptz,
    last_retention_at timestamptz,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (tenant_id, matter_id)
);

CREATE TABLE patent.litigation_holds (
    hold_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('active', 'released')),
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    activated_by_user_id text NOT NULL,
    activated_at timestamptz NOT NULL,
    released_at timestamptz
);
CREATE UNIQUE INDEX litigation_holds_active_unique
    ON patent.litigation_holds (tenant_id, matter_id) WHERE status = 'active';

CREATE TABLE patent.litigation_hold_events (
    event_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    hold_id uuid NOT NULL REFERENCES patent.litigation_holds (hold_id),
    event_type text NOT NULL CHECK (event_type IN ('activated', 'release_requested', 'released')),
    actor_user_id text NOT NULL,
    reason text NOT NULL CHECK (char_length(btrim(reason)) BETWEEN 1 AND 1000),
    details jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(details) = 'object'),
    created_at timestamptz NOT NULL
);
CREATE INDEX litigation_hold_events_hold ON patent.litigation_hold_events (hold_id, created_at);

CREATE TABLE patent.prior_art_review_queue (
    queue_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    reference_id text NOT NULL CHECK (char_length(btrim(reference_id)) BETWEEN 1 AND 200),
    source_kind text NOT NULL CHECK (char_length(btrim(source_kind)) BETWEEN 1 AND 60),
    metadata jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(metadata) = 'object'),
    created_at timestamptz NOT NULL,
    UNIQUE (tenant_id, matter_id, reference_id, source_kind)
);

-- ---------------------------------------------------------------------------
-- DBOS durability: transactional outbox, encrypted checkpoints, durable steps.
-- ---------------------------------------------------------------------------

CREATE TABLE patent.workflow_commands (
    command_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    revision_id uuid NOT NULL,
    phase text NOT NULL CHECK (phase ~ '^[a-z][a-z0-9_]{0,40}$'),
    turn_seq integer NOT NULL CHECK (turn_seq >= 1 AND turn_seq <= 1000000000),
    workflow_id text NOT NULL CHECK (
        workflow_id ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}:[a-z][a-z0-9_]{0,40}:[1-9][0-9]{0,9}$'
    ),
    status text NOT NULL DEFAULT 'queued' CHECK (status IN (
        'queued', 'claimed', 'running', 'paused', 'completed', 'failed', 'cancelled'
    )),
    application_version text NOT NULL REFERENCES patent.application_versions (application_version),
    payload jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(payload) = 'object'),
    payload_bytes integer NOT NULL CHECK (payload_bytes >= 0 AND payload_bytes < 2097152),
    claimed_by text,
    claim_token uuid,
    claimed_at timestamptz,
    lease_until timestamptz,
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    not_before timestamptz,
    result jsonb,
    last_error text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (matter_id, revision_id, phase, turn_seq),
    UNIQUE (workflow_id),
    CHECK (octet_length(payload::text) < 2097152),
    CHECK (result IS NULL OR octet_length(result::text) < 2097152)
);
CREATE UNIQUE INDEX workflow_commands_one_active_per_matter
    ON patent.workflow_commands (matter_id)
    WHERE status IN ('queued', 'claimed', 'running');
CREATE INDEX workflow_commands_dispatch
    ON patent.workflow_commands (application_version, status, not_before, created_at);
CREATE INDEX workflow_commands_matter
    ON patent.workflow_commands (tenant_id, matter_id, created_at);

CREATE TABLE patent.workflow_checkpoints (
    checkpoint_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    revision_id uuid NOT NULL,
    phase text NOT NULL CHECK (phase ~ '^[a-z][a-z0-9_]{0,40}$'),
    turn_seq integer NOT NULL CHECK (turn_seq >= 1),
    key_version integer NOT NULL DEFAULT 1 CHECK (key_version >= 1),
    nonce bytea NOT NULL,
    ciphertext bytea NOT NULL,
    auth_tag bytea NOT NULL,
    aad text NOT NULL,
    content_sha256 text NOT NULL CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (matter_id, revision_id, phase, turn_seq)
);

CREATE TABLE patent.workflow_steps (
    workflow_id text NOT NULL,
    step_name text NOT NULL CHECK (char_length(btrim(step_name)) BETWEEN 1 AND 120),
    step_seq integer NOT NULL CHECK (step_seq >= 1),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    status text NOT NULL CHECK (status IN ('completed', 'failed')),
    output jsonb,
    error_code text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    PRIMARY KEY (workflow_id, step_name)
);

-- ---------------------------------------------------------------------------
-- Gateway reservation ledger / retry pauses.
-- ---------------------------------------------------------------------------

CREATE TABLE patent.gateway_reservations (
    reservation_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    revision_id uuid,
    phase text,
    stage text NOT NULL CHECK (stage IN (
        'extract', 'interview_draft', 'trajectory_guard', 'structured_verify', 'reasoned_verify'
    )),
    budget_group text NOT NULL CHECK (budget_group IN (
        'extract', 'interview_draft', 'trajectory_guard', 'verification'
    )),
    tier text NOT NULL CHECK (tier IN ('lean', 'heavy')),
    model text NOT NULL,
    request_id text,
    status text NOT NULL CHECK (status IN ('reserved', 'settled', 'released', 'denied')),
    reserved_cost_usd numeric(14, 6) NOT NULL CHECK (reserved_cost_usd >= 0),
    actual_cost_usd numeric(14, 6) CHECK (actual_cost_usd IS NULL OR actual_cost_usd >= 0),
    reserved_tokens integer NOT NULL CHECK (reserved_tokens >= 0),
    actual_tokens integer CHECK (actual_tokens IS NULL OR actual_tokens >= 0),
    reserved_requests integer NOT NULL DEFAULT 1 CHECK (reserved_requests >= 1),
    actual_requests integer CHECK (actual_requests IS NULL OR actual_requests >= 0),
    input_tokens_estimate integer NOT NULL CHECK (input_tokens_estimate >= 0),
    max_output_tokens integer NOT NULL CHECK (max_output_tokens >= 0),
    pricing_version text NOT NULL REFERENCES patent.gateway_pricing_configs (version),
    breakdown jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(breakdown) = 'object'),
    created_at timestamptz NOT NULL,
    settled_at timestamptz
);
CREATE UNIQUE INDEX gateway_reservations_request_unique
    ON patent.gateway_reservations (tenant_id, request_id)
    WHERE request_id IS NOT NULL;
CREATE INDEX gateway_reservations_matter_usage
    ON patent.gateway_reservations (tenant_id, matter_id, tier, budget_group, status);

CREATE TABLE patent.gateway_call_pauses (
    call_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    stage text NOT NULL,
    tier text NOT NULL CHECK (tier IN ('lean', 'heavy')),
    request_key text NOT NULL CHECK (char_length(btrim(request_key)) BETWEEN 1 AND 200),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    transient_cycles integer NOT NULL DEFAULT 0 CHECK (transient_cycles >= 0),
    pause_step integer NOT NULL DEFAULT 0 CHECK (pause_step BETWEEN 0 AND 4),
    status text NOT NULL CHECK (status IN ('waiting', 'paused_auto_retry', 'manual_resume', 'resumed')),
    next_retry_at timestamptz,
    last_error_class text,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL,
    UNIQUE (matter_id, request_key)
);

-- ---------------------------------------------------------------------------
-- Pre-Intake Compliance Gate state.
-- ---------------------------------------------------------------------------

CREATE TABLE patent.compliance_gates (
    matter_id uuid PRIMARY KEY,
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    facts jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(facts) = 'object'),
    ffl_sequence_pinned text,
    status text NOT NULL DEFAULT 'incomplete' CHECK (status IN (
        'incomplete', 'blocked', 'awaiting_ffl', 'cleared'
    )),
    last_evaluation jsonb,
    last_evaluated_at timestamptz,
    updated_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL,
    updated_at timestamptz NOT NULL
);

CREATE TABLE patent.compliance_ffl_evidence (
    evidence_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    gate_key text NOT NULL CHECK (char_length(btrim(gate_key)) BETWEEN 1 AND 120),
    regime text NOT NULL CHECK (regime IN ('IN', 'US')),
    path text NOT NULL CHECK (char_length(btrim(path)) BETWEEN 1 AND 80),
    evidence_type text NOT NULL CHECK (char_length(btrim(evidence_type)) BETWEEN 1 AND 80),
    evidence_reference text NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
    filed_at timestamptz NOT NULL,
    earliest_clear_at timestamptz NOT NULL,
    attested_at timestamptz NOT NULL,
    attestation jsonb NOT NULL DEFAULT '{}'::jsonb CHECK (jsonb_typeof(attestation) = 'object'),
    attached_by_user_id text NOT NULL,
    created_at timestamptz NOT NULL
);
CREATE INDEX compliance_ffl_evidence_matter ON patent.compliance_ffl_evidence (tenant_id, matter_id, gate_key, attested_at DESC);

CREATE TABLE patent.compliance_entity_proofs (
    proof_id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
    tenant_id uuid NOT NULL REFERENCES patent.tenants (tenant_id),
    matter_id uuid NOT NULL,
    jurisdiction text NOT NULL CHECK (jurisdiction IN ('IN', 'US')),
    claimed_status text NOT NULL CHECK (char_length(btrim(claimed_status)) BETWEEN 1 AND 80),
    evidence_type text NOT NULL CHECK (char_length(btrim(evidence_type)) BETWEEN 1 AND 80),
    evidence_reference text NOT NULL CHECK (char_length(btrim(evidence_reference)) BETWEEN 1 AND 500),
    form28_reference text,
    supporting_proof_reference text,
    applicant_snapshot jsonb NOT NULL DEFAULT '[]'::jsonb CHECK (jsonb_typeof(applicant_snapshot) = 'array'),
    verified_at timestamptz NOT NULL,
    expires_at timestamptz,
    created_at timestamptz NOT NULL,
    CHECK (expires_at IS NULL OR expires_at > verified_at)
);
CREATE INDEX compliance_entity_proofs_matter ON patent.compliance_entity_proofs (tenant_id, matter_id, jurisdiction, verified_at DESC);

-- ---------------------------------------------------------------------------
-- Seed versioned billing configuration (immutable rows).
-- ---------------------------------------------------------------------------

INSERT INTO patent.billing_configs (plan, version, config, effective_at, active, created_at) VALUES
    ('solo_trial', 'v1',
     '{"plan":"solo_trial","displayName":"Solo trial","matterCredits":1,"heavyEnabled":false,"searchCredits":5,"ssoEnabled":false,"guestSeatFeeUsd":0,"pricePerMatterUsd":0}'::jsonb,
     '2026-01-01T00:00:00Z', true, '2026-01-01T00:00:00Z'),
    ('solo_payg', 'v1',
     '{"plan":"solo_payg","displayName":"Solo pay-as-you-go","matterCredits":10,"heavyEnabled":false,"searchCredits":25,"ssoEnabled":false,"guestSeatFeeUsd":0,"pricePerMatterUsd":299}'::jsonb,
     '2026-01-01T00:00:00Z', true, '2026-01-01T00:00:00Z'),
    ('firm_pilot', 'v1',
     '{"plan":"firm_pilot","displayName":"Firm pilot","matterCredits":15,"heavyEnabled":false,"searchCredits":100,"ssoEnabled":false,"guestSeatFeeUsd":0,"pricePerMatterUsd":349}'::jsonb,
     '2026-01-01T00:00:00Z', true, '2026-01-01T00:00:00Z'),
    ('firm_enterprise', 'v1',
     '{"plan":"firm_enterprise","displayName":"Firm enterprise","matterCredits":100,"heavyEnabled":true,"searchCredits":1000,"ssoEnabled":true,"guestSeatFeeUsd":0,"pricePerMatterUsd":499}'::jsonb,
     '2026-01-01T00:00:00Z', true, '2026-01-01T00:00:00Z'),
    ('solo_trial', 'v2',
     '{"plan":"solo_trial","displayName":"Solo trial","matterCredits":2,"heavyEnabled":false,"searchCredits":8,"ssoEnabled":false,"guestSeatFeeUsd":0,"pricePerMatterUsd":0}'::jsonb,
     '2026-07-01T00:00:00Z', true, '2026-07-01T00:00:00Z'),
    ('solo_payg', 'v2',
     '{"plan":"solo_payg","displayName":"Solo pay-as-you-go","matterCredits":12,"heavyEnabled":false,"searchCredits":30,"ssoEnabled":false,"guestSeatFeeUsd":0,"pricePerMatterUsd":329}'::jsonb,
     '2026-07-01T00:00:00Z', true, '2026-07-01T00:00:00Z'),
    ('firm_pilot', 'v2',
     '{"plan":"firm_pilot","displayName":"Firm pilot","matterCredits":20,"heavyEnabled":false,"searchCredits":120,"ssoEnabled":false,"guestSeatFeeUsd":0,"pricePerMatterUsd":379}'::jsonb,
     '2026-07-01T00:00:00Z', true, '2026-07-01T00:00:00Z'),
    ('firm_enterprise', 'v2',
     '{"plan":"firm_enterprise","displayName":"Firm enterprise","matterCredits":120,"heavyEnabled":true,"searchCredits":1200,"ssoEnabled":true,"guestSeatFeeUsd":0,"pricePerMatterUsd":529}'::jsonb,
     '2026-07-01T00:00:00Z', true, '2026-07-01T00:00:00Z');

-- Versioned US-pinned Standard Audited ZDR fee table (US-zone rates include
-- the +10% regional uplift; hosting surcharge and per-request ZDR/pinning
-- fees are applied separately at reservation and settlement time).
INSERT INTO patent.gateway_pricing_configs (version, config, effective_at, active, created_at) VALUES (
    'gateway-us-zdr-v1',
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
        "anthropic/claude-haiku-5.5":{
          "inputPerMillion":0.11,"outputPerMillion":0.55,"cacheReadPerMillion":0.011,"cacheWritePerMillion":0.1375,
          "highTierThreshold":100000,
          "highInputPerMillion":0.55,"highOutputPerMillion":2.75,"highCacheReadPerMillion":0.055,"highCacheWritePerMillion":0.6875,
          "providerAllowlist":["anthropic","vertexAnthropic","bedrock"]
        },
        "anthropic/claude-sonnet-5.6":{
          "inputPerMillion":2.20,"outputPerMillion":11.00,"cacheReadPerMillion":0.11,"cacheWritePerMillion":2.75,
          "providerAllowlist":["anthropic","vertexAnthropic","bedrock"]
        },
        "anthropic/claude-opus-4.6":{
          "inputPerMillion":5.50,"outputPerMillion":27.50,"cacheReadPerMillion":0.55,"cacheWritePerMillion":6.875,
          "providerAllowlist":["anthropic","vertexAnthropic","bedrock"]
        },
        "openai/gpt-6.1-sol":{
          "inputPerMillion":2.20,"outputPerMillion":11.00,"cacheReadPerMillion":0.11,"cacheWritePerMillion":2.75,
          "highTierThreshold":272000,
          "highInputPerMillion":4.40,"highOutputPerMillion":16.50,"highCacheReadPerMillion":0.22,"highCacheWritePerMillion":5.50,
          "providerAllowlist":["openai"]
        },
        "openai/gpt-6-astra":{
          "inputPerMillion":11.00,"outputPerMillion":55.00,"cacheReadPerMillion":1.10,"cacheWritePerMillion":13.75,
          "highTierThreshold":272000,
          "highInputPerMillion":22.00,"highOutputPerMillion":82.50,"highCacheReadPerMillion":2.20,"highCacheWritePerMillion":27.50,
          "providerAllowlist":["openai"]
        }
      }
    }'::jsonb,
    '2026-01-01T00:00:00Z', true, '2026-01-01T00:00:00Z'
);

-- ---------------------------------------------------------------------------
-- DBOS system schema (separate from the application schema). The dbos_worker
-- role gets DML only on dbos schema and zero privileges on patent tables.
-- ---------------------------------------------------------------------------

CREATE SCHEMA dbos;
CREATE TABLE dbos.dbos_migrations (
    version bigint PRIMARY KEY,
    applied_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE dbos.workflow_status (
    workflow_uuid text PRIMARY KEY,
    workflow_name text NOT NULL,
    status text NOT NULL,
    application_version text,
    input jsonb,
    output jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE TABLE dbos.operation_outputs (
    workflow_uuid text NOT NULL,
    function_id integer NOT NULL,
    function_name text NOT NULL,
    output jsonb,
    created_at timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (workflow_uuid, function_id)
);
INSERT INTO dbos.dbos_migrations (version) VALUES (1);
REVOKE ALL ON SCHEMA dbos FROM PUBLIC;
GRANT USAGE ON SCHEMA dbos TO dbos_worker;
GRANT SELECT, INSERT, UPDATE ON dbos.dbos_migrations, dbos.workflow_status, dbos.operation_outputs TO dbos_worker;

-- ---------------------------------------------------------------------------
-- Row level security on every tenant-scoped table (ENABLE + FORCE).
-- ---------------------------------------------------------------------------

ALTER TABLE patent.tenant_entitlements ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.tenant_entitlements FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.usage_ledger ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.usage_ledger FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.org_monthly_ceilings ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.org_monthly_ceilings FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_dek_shares ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_dek_shares FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_encrypted_records ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_encrypted_records FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_blobs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_blobs FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_lifecycle ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.matter_lifecycle FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.litigation_holds ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.litigation_holds FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.litigation_hold_events ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.litigation_hold_events FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.prior_art_review_queue ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.prior_art_review_queue FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.workflow_commands ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.workflow_commands FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.workflow_checkpoints ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.workflow_checkpoints FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.workflow_steps ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.workflow_steps FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.gateway_reservations ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.gateway_reservations FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.gateway_call_pauses ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.gateway_call_pauses FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_gates ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_gates FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_ffl_evidence ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_ffl_evidence FORCE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_entity_proofs ENABLE ROW LEVEL SECURITY;
ALTER TABLE patent.compliance_entity_proofs FORCE ROW LEVEL SECURITY;

-- Tenant-level policies.
CREATE POLICY tenant_entitlements_access ON patent.tenant_entitlements
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = tenant_entitlements.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.tenant_members tm
             WHERE tm.tenant_id = tenant_entitlements.tenant_id
               AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
        )
    );

CREATE POLICY usage_ledger_access ON patent.usage_ledger
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = usage_ledger.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = usage_ledger.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            )
        )
    );

CREATE POLICY org_monthly_ceilings_access ON patent.org_monthly_ceilings
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = org_monthly_ceilings.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.tenant_members tm
             WHERE tm.tenant_id = org_monthly_ceilings.tenant_id
               AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
               AND (tm.org_role IN ('tenant_owner', 'tenant_admin') OR tm.is_compliance_actor)
        )
    );

-- Matter-scoped permissive policies (runtime members or trusted worker role).
CREATE POLICY matter_dek_shares_access ON patent.matter_dek_shares
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matter_dek_shares.matter_id AND mm.tenant_id = matter_dek_shares.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matter_dek_shares.matter_id AND mm.tenant_id = matter_dek_shares.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    );

CREATE POLICY matter_encrypted_records_access ON patent.matter_encrypted_records
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matter_encrypted_records.matter_id AND mm.tenant_id = matter_encrypted_records.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matter_encrypted_records.matter_id AND mm.tenant_id = matter_encrypted_records.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    );

CREATE POLICY matter_blobs_access ON patent.matter_blobs
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matter_blobs.matter_id AND mm.tenant_id = matter_blobs.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matter_blobs.matter_id AND mm.tenant_id = matter_blobs.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    );

CREATE POLICY matter_lifecycle_access ON patent.matter_lifecycle
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matter_lifecycle.matter_id AND mm.tenant_id = matter_lifecycle.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = matter_lifecycle.matter_id AND mm.tenant_id = matter_lifecycle.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    );

CREATE POLICY litigation_holds_access ON patent.litigation_holds
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = litigation_holds.matter_id AND mm.tenant_id = litigation_holds.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_holds.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = litigation_holds.matter_id AND mm.tenant_id = litigation_holds.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_holds.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            )
        )
    );

CREATE POLICY litigation_hold_events_access ON patent.litigation_hold_events
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = litigation_hold_events.matter_id AND mm.tenant_id = litigation_hold_events.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_hold_events.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = litigation_hold_events.matter_id AND mm.tenant_id = litigation_hold_events.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
            OR EXISTS (
                SELECT 1 FROM patent.tenant_members tm
                 WHERE tm.tenant_id = litigation_hold_events.tenant_id
                   AND tm.user_id = patent.app_user_id() AND tm.revoked_at IS NULL
            )
        )
    );

CREATE POLICY prior_art_review_queue_access ON patent.prior_art_review_queue
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = prior_art_review_queue.matter_id AND mm.tenant_id = prior_art_review_queue.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = prior_art_review_queue.matter_id AND mm.tenant_id = prior_art_review_queue.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    );

CREATE POLICY workflow_commands_access ON patent.workflow_commands
    FOR ALL TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR (
            tenant_id = patent.app_tenant_id()
            AND (
                current_user = 'patent_worker'
                OR EXISTS (
                    SELECT 1 FROM patent.matter_members mm
                     WHERE mm.matter_id = workflow_commands.matter_id AND mm.tenant_id = workflow_commands.tenant_id
                       AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
                )
            )
        )
    )
    WITH CHECK (
        current_user = 'patent_schema'
        OR (
            tenant_id = patent.app_tenant_id()
            AND (
                current_user = 'patent_worker'
                OR EXISTS (
                    SELECT 1 FROM patent.matter_members mm
                     WHERE mm.matter_id = workflow_commands.matter_id AND mm.tenant_id = workflow_commands.tenant_id
                       AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
                )
            )
        )
    );

CREATE POLICY workflow_checkpoints_access ON patent.workflow_checkpoints
    FOR ALL TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR (
            tenant_id = patent.app_tenant_id()
            AND (
                current_user = 'patent_worker'
                OR EXISTS (
                    SELECT 1 FROM patent.matter_members mm
                     WHERE mm.matter_id = workflow_checkpoints.matter_id AND mm.tenant_id = workflow_checkpoints.tenant_id
                       AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
                )
            )
        )
    )
    WITH CHECK (
        current_user = 'patent_schema'
        OR (
            tenant_id = patent.app_tenant_id()
            AND (
                current_user = 'patent_worker'
                OR EXISTS (
                    SELECT 1 FROM patent.matter_members mm
                     WHERE mm.matter_id = workflow_checkpoints.matter_id AND mm.tenant_id = workflow_checkpoints.tenant_id
                       AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
                )
            )
        )
    );

CREATE POLICY workflow_steps_access ON patent.workflow_steps
    FOR ALL TO PUBLIC
    USING (
        current_user = 'patent_schema'
        OR (
            tenant_id = patent.app_tenant_id()
            AND (current_user = 'patent_worker' OR patent.app_user_id() IS NOT NULL)
        )
    )
    WITH CHECK (
        current_user = 'patent_schema'
        OR (tenant_id = patent.app_tenant_id() AND current_user = 'patent_worker')
    );

CREATE POLICY gateway_reservations_access ON patent.gateway_reservations
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = gateway_reservations.matter_id AND mm.tenant_id = gateway_reservations.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND (
            current_user IN ('patent_worker', 'patent_schema')
            OR EXISTS (
                SELECT 1 FROM patent.matter_members mm
                 WHERE mm.matter_id = gateway_reservations.matter_id AND mm.tenant_id = gateway_reservations.tenant_id
                   AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
            )
        )
    );

CREATE POLICY gateway_call_pauses_access ON patent.gateway_call_pauses
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND current_user IN ('patent_worker', 'patent_schema')
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND current_user IN ('patent_worker', 'patent_schema')
    );

CREATE POLICY compliance_gates_access ON patent.compliance_gates
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = compliance_gates.matter_id AND mm.tenant_id = compliance_gates.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = compliance_gates.matter_id AND mm.tenant_id = compliance_gates.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE POLICY compliance_ffl_evidence_access ON patent.compliance_ffl_evidence
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = compliance_ffl_evidence.matter_id AND mm.tenant_id = compliance_ffl_evidence.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = compliance_ffl_evidence.matter_id AND mm.tenant_id = compliance_ffl_evidence.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

CREATE POLICY compliance_entity_proofs_access ON patent.compliance_entity_proofs
    FOR ALL TO PUBLIC
    USING (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = compliance_entity_proofs.matter_id AND mm.tenant_id = compliance_entity_proofs.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    )
    WITH CHECK (
        tenant_id = patent.app_tenant_id()
        AND EXISTS (
            SELECT 1 FROM patent.matter_members mm
             WHERE mm.matter_id = compliance_entity_proofs.matter_id AND mm.tenant_id = compliance_entity_proofs.tenant_id
               AND mm.user_id = patent.app_user_id() AND mm.revoked_at IS NULL
        )
    );

-- Restrictive ethical-wall policies on every new matter-scoped table.
CREATE POLICY matter_dek_shares_wall_deny ON patent.matter_dek_shares
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY matter_encrypted_records_wall_deny ON patent.matter_encrypted_records
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY matter_blobs_wall_deny ON patent.matter_blobs
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY matter_lifecycle_wall_deny ON patent.matter_lifecycle
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY litigation_holds_wall_deny ON patent.litigation_holds
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY litigation_hold_events_wall_deny ON patent.litigation_hold_events
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY prior_art_review_queue_wall_deny ON patent.prior_art_review_queue
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY gateway_reservations_wall_deny ON patent.gateway_reservations
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY compliance_gates_wall_deny ON patent.compliance_gates
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY compliance_ffl_evidence_wall_deny ON patent.compliance_ffl_evidence
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY compliance_entity_proofs_wall_deny ON patent.compliance_entity_proofs
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY workflow_commands_wall_deny ON patent.workflow_commands
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema' OR current_user = 'patent_worker'
           OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (current_user = 'patent_schema' OR current_user = 'patent_worker'
                OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY workflow_checkpoints_wall_deny ON patent.workflow_checkpoints
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema' OR current_user = 'patent_worker'
           OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (current_user = 'patent_schema' OR current_user = 'patent_worker'
                OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY workflow_steps_wall_deny ON patent.workflow_steps
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema' OR current_user = 'patent_worker'
           OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()))
    WITH CHECK (current_user = 'patent_schema' OR current_user = 'patent_worker'
                OR NOT patent.ethical_wall_denied(tenant_id, matter_id, patent.app_user_id()));
CREATE POLICY gateway_call_pauses_wall_deny ON patent.gateway_call_pauses
    AS RESTRICTIVE FOR ALL TO PUBLIC
    USING (current_user = 'patent_schema' OR current_user = 'patent_worker')
    WITH CHECK (current_user = 'patent_schema' OR current_user = 'patent_worker');

-- Append-only triggers.
CREATE TRIGGER billing_configs_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.billing_configs
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER gateway_pricing_configs_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.gateway_pricing_configs
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER application_versions_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.application_versions
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER usage_ledger_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.usage_ledger
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER litigation_hold_events_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.litigation_hold_events
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER compliance_ffl_evidence_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.compliance_ffl_evidence
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();
CREATE TRIGGER compliance_entity_proofs_append_only
    BEFORE UPDATE OR DELETE OR TRUNCATE ON patent.compliance_entity_proofs
    FOR EACH STATEMENT EXECUTE FUNCTION patent.deny_mutation();

-- ---------------------------------------------------------------------------
-- Security definer functions for the outbox and operator actions.
-- ---------------------------------------------------------------------------

CREATE FUNCTION patent.record_matter_audit(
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
BEGIN
    IF p_tenant IS NULL OR p_actor IS NULL OR btrim(p_actor) = '' THEN
        RAISE EXCEPTION 'audit_identity_required' USING ERRCODE = '22023';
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

CREATE FUNCTION patent.get_workflow_command(p_command_id uuid)
RETURNS SETOF patent.workflow_commands
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT * FROM patent.workflow_commands wc WHERE wc.command_id = p_command_id;
$$;

CREATE FUNCTION patent.get_workflow_checkpoint(p_checkpoint_id uuid)
RETURNS SETOF patent.workflow_checkpoints
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT * FROM patent.workflow_checkpoints c WHERE c.checkpoint_id = p_checkpoint_id;
$$;

CREATE FUNCTION patent.workflow_drain_status(p_application_version text)
RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
    SELECT jsonb_build_object(
        'applicationVersion', btrim(p_application_version),
        'queued', count(*) FILTER (WHERE status = 'queued'),
        'claimed', count(*) FILTER (WHERE status = 'claimed'),
        'running', count(*) FILTER (WHERE status = 'running'),
        'paused', count(*) FILTER (WHERE status = 'paused'),
        'completed', count(*) FILTER (WHERE status = 'completed'),
        'failed', count(*) FILTER (WHERE status = 'failed'),
        'cancelled', count(*) FILTER (WHERE status = 'cancelled'),
        'active', count(*) FILTER (WHERE status IN ('queued', 'claimed', 'running'))
    )
    FROM patent.workflow_commands wc
    WHERE wc.application_version = btrim(p_application_version);
$$;

CREATE FUNCTION patent.set_org_monthly_ceiling(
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

CREATE FUNCTION patent.pin_application_version(
    p_application_version text,
    p_git_sha text,
    p_created_by text,
    p_now timestamptz
)
RETURNS text
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
BEGIN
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

CREATE FUNCTION patent.enqueue_workflow_command(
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
    v_size integer;
    v_old_tenant text := current_setting('app.tenant_id', true);
    v_old_matter text := current_setting('app.lookup_matter_id', true);
BEGIN
    IF p_tenant IS NULL OR p_matter IS NULL OR p_revision IS NULL THEN
        RAISE EXCEPTION 'workflow_command_identity_required' USING ERRCODE = '22023';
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

CREATE FUNCTION patent.claim_workflow_command(
    p_worker_id text,
    p_application_version text,
    p_lease_seconds integer,
    p_now timestamptz
)
RETURNS SETOF patent.workflow_commands
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_command_id uuid;
    v_token uuid := gen_random_uuid();
BEGIN
    IF p_worker_id IS NULL OR btrim(p_worker_id) = '' THEN
        RAISE EXCEPTION 'worker_id_required' USING ERRCODE = '22023';
    END IF;
    IF p_application_version IS NULL OR btrim(p_application_version) = '' THEN
        RAISE EXCEPTION 'application_version_required' USING ERRCODE = '22023';
    END IF;
    IF p_lease_seconds IS NULL OR p_lease_seconds < 1 OR p_lease_seconds > 3600 THEN
        RAISE EXCEPTION 'lease_seconds_invalid' USING ERRCODE = '22023';
    END IF;
    SELECT wc.command_id INTO v_command_id
      FROM patent.workflow_commands wc
     WHERE wc.application_version = btrim(p_application_version)
       AND wc.status IN ('queued', 'claimed', 'running')
       AND (
           wc.status = 'queued'
           OR (wc.lease_until IS NOT NULL AND wc.lease_until <= p_now)
       )
       AND (wc.not_before IS NULL OR wc.not_before <= p_now)
     ORDER BY wc.created_at, wc.command_id
     FOR UPDATE SKIP LOCKED
     LIMIT 1;
    IF v_command_id IS NULL THEN
        RETURN;
    END IF;
    RETURN QUERY
        UPDATE patent.workflow_commands wc
           SET status = 'claimed',
               claimed_by = btrim(p_worker_id),
               claim_token = v_token,
               claimed_at = p_now,
               lease_until = p_now + make_interval(secs => p_lease_seconds),
               attempts = wc.attempts + 1,
               updated_at = p_now
         WHERE wc.command_id = v_command_id
        RETURNING wc.*;
END;
$$;

CREATE FUNCTION patent.transition_workflow_command(
    p_command_id uuid,
    p_claim_token uuid,
    p_status text,
    p_result jsonb,
    p_not_before timestamptz,
    p_last_error text,
    p_now timestamptz
)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp
AS $$
DECLARE
    v_count integer;
BEGIN
    IF p_status NOT IN ('running', 'paused', 'completed', 'failed', 'cancelled', 'queued') THEN
        RAISE EXCEPTION 'workflow_status_invalid' USING ERRCODE = '22023';
    END IF;
    IF p_result IS NOT NULL AND octet_length(p_result::text) >= 2097152 THEN
        RAISE EXCEPTION 'workflow_result_too_large' USING ERRCODE = '22023';
    END IF;
    UPDATE patent.workflow_commands wc
       SET status = p_status,
           result = COALESCE(p_result, wc.result),
           not_before = COALESCE(p_not_before, wc.not_before),
           last_error = COALESCE(NULLIF(btrim(COALESCE(p_last_error, '')), ''), wc.last_error),
           claim_token = CASE WHEN p_status IN ('paused', 'completed', 'failed', 'cancelled') THEN NULL ELSE wc.claim_token END,
           lease_until = CASE WHEN p_status IN ('paused', 'completed', 'failed', 'cancelled') THEN NULL ELSE wc.lease_until END,
           updated_at = p_now
     WHERE wc.command_id = p_command_id
       AND (p_claim_token IS NULL OR wc.claim_token = p_claim_token)
       AND wc.status NOT IN ('completed', 'cancelled');
    GET DIAGNOSTICS v_count = ROW_COUNT;
    RETURN v_count = 1;
END;
$$;

CREATE FUNCTION patent.cancel_workflow_command(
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

CREATE FUNCTION patent.delay_workflow_command(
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

CREATE FUNCTION patent.requeue_workflow_command(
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

-- ---------------------------------------------------------------------------
-- Function ownership and grants.
-- ---------------------------------------------------------------------------

REVOKE ALL ON FUNCTION patent.set_org_monthly_ceiling(uuid, date, numeric, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.get_workflow_command(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.get_workflow_checkpoint(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.workflow_drain_status(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.record_matter_audit(uuid, uuid, text, text, text, text, jsonb, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.pin_application_version(text, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.enqueue_workflow_command(uuid, uuid, uuid, text, integer, text, jsonb, integer, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.claim_workflow_command(text, text, integer, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.transition_workflow_command(uuid, uuid, text, jsonb, timestamptz, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.delay_workflow_command(uuid, timestamptz, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.cancel_workflow_command(uuid, text, text, timestamptz) FROM PUBLIC;
REVOKE ALL ON FUNCTION patent.requeue_workflow_command(uuid, text, text, timestamptz) FROM PUBLIC;

GRANT EXECUTE ON FUNCTION patent.set_org_monthly_ceiling(uuid, date, numeric, text, text, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.get_workflow_command(uuid) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.get_workflow_checkpoint(uuid) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.workflow_drain_status(text) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.record_matter_audit(uuid, uuid, text, text, text, text, jsonb, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.pin_application_version(text, text, text, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.enqueue_workflow_command(uuid, uuid, uuid, text, integer, text, jsonb, integer, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.claim_workflow_command(text, text, integer, timestamptz) TO patent_worker;
GRANT EXECUTE ON FUNCTION patent.transition_workflow_command(uuid, uuid, text, jsonb, timestamptz, text, timestamptz) TO patent_worker;
GRANT EXECUTE ON FUNCTION patent.delay_workflow_command(uuid, timestamptz, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.cancel_workflow_command(uuid, text, text, timestamptz) TO patent_web, patent_worker;
GRANT EXECUTE ON FUNCTION patent.requeue_workflow_command(uuid, text, text, timestamptz) TO patent_web, patent_worker;

-- ---------------------------------------------------------------------------
-- Runtime column/table privileges (no DELETE/TRUNCATE/TRIGGER anywhere).
-- ---------------------------------------------------------------------------

GRANT SELECT ON patent.billing_configs, patent.gateway_pricing_configs,
      patent.application_versions TO patent_web, patent_worker;
GRANT INSERT ON patent.application_versions TO patent_web, patent_worker;

GRANT SELECT ON patent.tenant_entitlements, patent.usage_ledger,
      patent.org_monthly_ceilings, patent.matter_dek_shares,
      patent.matter_encrypted_records, patent.matter_blobs,
      patent.matter_lifecycle, patent.litigation_holds,
      patent.litigation_hold_events, patent.prior_art_review_queue,
      patent.workflow_commands, patent.workflow_checkpoints,
      patent.workflow_steps, patent.gateway_reservations,
      patent.gateway_call_pauses, patent.compliance_gates,
      patent.compliance_ffl_evidence, patent.compliance_entity_proofs
   TO patent_web, patent_worker;

GRANT INSERT, UPDATE ON patent.tenant_entitlements TO patent_web;
GRANT SELECT, INSERT ON patent.usage_ledger TO patent_web, patent_worker;
GRANT INSERT, UPDATE ON patent.org_monthly_ceilings TO patent_web;
GRANT INSERT, UPDATE ON patent.matter_dek_shares, patent.matter_encrypted_records,
      patent.matter_blobs, patent.matter_lifecycle TO patent_web, patent_worker;
GRANT INSERT, UPDATE ON patent.litigation_holds TO patent_web;
GRANT INSERT ON patent.litigation_hold_events TO patent_web;
GRANT INSERT ON patent.prior_art_review_queue TO patent_web, patent_worker;
GRANT INSERT, UPDATE ON patent.workflow_commands TO patent_web, patent_worker;
GRANT INSERT, UPDATE ON patent.workflow_checkpoints, patent.workflow_steps TO patent_web, patent_worker;
GRANT INSERT, UPDATE ON patent.gateway_reservations TO patent_worker;
GRANT SELECT ON patent.gateway_reservations TO patent_web;
GRANT INSERT, UPDATE ON patent.gateway_call_pauses TO patent_worker;
GRANT INSERT, UPDATE ON patent.compliance_gates TO patent_web;
GRANT INSERT ON patent.compliance_ffl_evidence, patent.compliance_entity_proofs TO patent_web;

-- Keep runtime roles out of the DBOS schema entirely.
REVOKE ALL ON ALL TABLES IN SCHEMA dbos FROM PUBLIC;
REVOKE ALL ON SCHEMA dbos FROM patent_web, patent_worker;

COMMIT;
