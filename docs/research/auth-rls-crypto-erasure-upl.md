# Verify WorkOS AuthKit multi-tenant isolation, Neon RLS ethical walls, DEK crypto-erasure, and UPL disclaimers

## Executive Answer

1. **WorkOS AuthKit dual-mode tenancy, multi-IdP firms, & guest access:** AuthKit supports solo workspaces (`org_id`-less users or **$0** personal Organizations) alongside unlimited B2B Organizations with **1,000,000 free MAUs** (`$2,500/mo` per additional 1M MAUs) ([WorkOS Pricing](https://workos.com/pricing)). Because WorkOS models **one SSO connection per Organization** (`$125/mo` per SSO connection and `$125/mo` per Directory Sync connection, billed per connection rather than per seat), multi-IdP firms should be mapped to **multiple WorkOS Organizations** under **Shared Domains**—provided at most **1** Organization asserts a strict `domain policy` and `<= 50` Organizations verify that domain (above 50, shared-domain SSO discovery is skipped) ([Organization Policies](https://workos.com/docs/authkit/organization-policies), [Admin Portal](https://workos.com/docs/admin-portal)). External inventors avoid consuming firm IdP/SCIM licenses and avoid `profile_not_allowed_outside_organization` errors when kept as app-level/personal-org `matter_members` (or invited with non-SSO auth and isolated in RLS rather than granted broad org roles).
2. **Neon Postgres RLS ethical walls (37 CFR § 11.110 / ABA Rule 1.10):** Legal screening requires timely exclusion from participation, fee screening, **denial of electronic file access**, and prompt written client notice/certifications ([37 CFR § 11.110(a)(2)](https://www.ecfr.gov/current/title-37/section-11.110), [ABA Rule 1.10](https://dev.americanbar.org/groups/professional_responsibility/publications/model_rules_of_professional_conduct/rule_1_10_imputation_of_conflicts_of_interest_general_rule/), [Rule 1.0 Comment [9]](https://dev.americanbar.org/groups/professional_responsibility/publications/model_rules_of_professional_conduct/rule_1_0_terminology/comment_on_rule_1_0/)). Because Neon's `neondb_owner` and `neon_superuser` roles carry `BYPASSRLS`, application queries must connect via a dedicated **non-`BYPASSRLS` role** inside explicit transactions using `set_config(..., true)` (`SET LOCAL`) for PgBouncer transaction pooling, with `FORCE ROW LEVEL SECURITY` and an **`AS RESTRICTIVE`** policy over `ethical_wall_blocks` that denies even Org Admins absent a ticketed, time-bounded, audited `break_glass_sessions` row ([Neon Roles](https://neon.com/docs/manage/roles), [Neon RLS Execution](https://neon.com/docs/guides/rls-query-execution), [PostgreSQL CREATE POLICY](https://www.postgresql.org/docs/current/sql-createpolicy.html)).
3. **Per-matter AES-256-GCM DEK crypto-erasure vs. Neon PITR & Phase 3 S3 CMEK:** **Vercel KMS** (Beta) only performs asymmetric JWT/message signing—not symmetric envelope `Encrypt`/`Decrypt`/`GenerateDataKey` ([Vercel KMS](https://vercel.com/docs/kms))—and **Vercel Blob Private Storage** does not expose customer-managed KMS keys ([Vercel Blob Security](https://vercel.com/docs/vercel-blob/security)). Crucially, storing `wrapped_dek` solely inside Neon Postgres under one shared KMS KEK **fails instant crypto-erasure**, because Neon retains WAL history for PITR/branches up to **30 days** (Scale plan) and scheduled snapshots up to **35 days** (plus indefinite retention of the latest scheduled snapshot and manual snapshots) ([Neon History Window](https://neon.com/docs/postgres/backup-restore/history-window), [Neon Backups](https://neon.com/docs/postgres/backup-restore/backups), [NIST SP 800-88r2](https://csrc.nist.gov/pubs/sp/800/88/r2/final)). Instant cryptographic erasure requires either: (a) storing a mandatory key-wrapping share / `wrapped_dek` **outside Neon in a PITR-disabled store**, or (b) assigning a **per-matter (or per-tenant) AWS KMS CMK** (`$1/mo`, 100K/Region default quota) whose `DisableKey` + `ScheduleKeyDeletion` (7–30 day wait) or `DeleteImportedKeyMaterial` renders ciphertext **immediately unusable** ([AWS KMS Unusable Keys](https://docs.aws.amazon.com/kms/latest/developerguide/unusable-kms-keys.html)), providing a clean bridge to Phase 3 **AWS S3 `SSE-KMS` CMEK**.
4. **Litigation discoverability, ephemeral purge, & UPL gates:** Under *United States v. Heppner*, 820 F. Supp. 3d 292 (S.D.N.Y. Feb. 17, 2026), unrepresented or consumer-policy AI usage forfeits attorney-client privilege and work product, whereas *Warner v. Gilbarco, Inc.*, 820 F. Supp. 3d 629 (E.D. Mich. Feb. 10, 2026), *Morgan v. V2X, Inc.* (D. Colo. Mar. 30, 2026), and *Assini v. Hayward*, 2026 NY Slip Op 26086 (June 4, 2026) treat AI as a non-waiving tool under work-product doctrine—yet routine pre-litigation FTO/prosecution outputs still fall outside FRCP 26(b)(3) unless litigation is anticipated. Short-TTL ephemeral purge is lawful pre-litigation **only** if paired with (i) an immutable per-matter **Litigation Hold** override preventing FRCP 37(e) spoliation and (ii) prior extraction of known material prior art to satisfy **37 CFR § 1.56** candor. Click-through gates must enforce human-signature/reasonable-inquiry rules (**35 U.S.C. § 33**, **37 CFR §§ 1.4(d), 11.18(b)**, **89 FR 25609**), **ABA Formal Opinion 512** (ZDR + informed client consent + human verification), and **India Patents Act §§ 129 & 132** (banning corporate practice and non-technical validity/infringement legal advice).

---

## Verified Findings

### 1. WorkOS AuthKit Dual-Mode Tenancy, Multi-IdP Firms, Guest Access & Pricing

#### Dual-Mode Tenancy (Solo Self-Serve vs. B2B Law Firms)
- **Unlimited Organizations & Multi-Workspace Model:** WorkOS places no cap on the number of Organizations; users may belong to `0`, `1`, or many Organizations ("Multiple Workspaces" vs. "Single Workspace") ([Users and Organizations](https://workos.com/docs/authkit/users-organizations)).
- **Two verified solo/self-serve patterns:**
  - **Pattern A (Zero-Org Personal Scope):** A self-serve solo user authenticates without selecting an Organization; WorkOS omits `org_id` from the session access token ([Session Tokens Reference](https://workos.com/docs/reference/authkit/session-tokens)). Because roles and permissions attach to Organization Memberships, an `org_id`-less token carries no org-level RBAC claims, requiring your app to derive personal workspace ownership solely from `sub` (user ID).
  - **Pattern B (Auto-Provisioned Personal Organization — Recommended for uniform schema):** Auto-create a personal WorkOS Organization (`createOrganization` + `createOrganizationMembership`, then refresh the session with `organization_id`) upon solo signup ([Users and Organizations](https://workos.com/docs/authkit/users-organizations)). Creating Organizations incurs **$0** unless Enterprise SSO, Directory Sync, or Audit Log streaming is attached ([WorkOS Pricing](https://workos.com/pricing)), while letting your Postgres RLS model treat solo and firm workspaces uniformly via `org_id`. *(Verify exact `@workos-inc/node` method parameter names against your installed SDK version.)*

#### 1 SSO/Org vs. Multi-IdP Firms & Shared Domains
- **One SSO Connection per Organization:** WorkOS's Admin Portal and B2B AuthKit architecture enforce that **"Organizations may only have one connection"** (one customer, one IdP) ([Admin Portal](https://workos.com/docs/admin-portal), [Add SSO to B2B SaaS](https://workos.com/blog/add-sso-b2b-saas-authkit)). While the lower-level authorization API notes `ambiguous_connection_selector` if multiple SSO connections exist under one org (requiring an explicit `connection` selector) ([Get Authorization URL](https://workos.com/docs/reference/authkit/authentication/get-authorization-url.md)), WorkOS explicitly advises mapping **one paying multi-IdP customer (e.g., merged firm or regional practices) to multiple WorkOS Organizations** ([Modeling Your App](https://workos.com/docs/authkit/modeling-your-app)).
- **Shared Domains Routing & Constraints:** Multiple Organizations within an environment may verify the **same email domain**, provided **at most 1 Organization** puts that domain in a strict `domain policy` ([Organization Policies](https://workos.com/docs/authkit/organization-policies), [Domain Verification](https://workos.com/docs/authkit/domain-verification)). When no single strict domain policy claims the domain:
  1. If the authenticating user holds exactly **1 active membership**, AuthKit routes directly to that Organization's auth policy/IdP.
  2. Otherwise, AuthKit executes shared-domain SSO discovery (`Continue with SSO` for 1 eligible org, or an org picker before SSO).
  3. **Hard ceiling:** If **more than 50 Organizations** verify the same domain, WorkOS skips shared-domain SSO discovery altogether ([Organization Policies](https://workos.com/docs/authkit/organization-policies)).

#### Scoped External-Inventor Guest Review Links Without Consuming SSO/SCIM Seats
- **No Per-Seat WorkOS Billing:** WorkOS bills Enterprise SSO and Directory Sync (SCIM) **per active connection/month**, not per seat ([WorkOS Pricing](https://workos.com/pricing)). However, adding an external inventor to a firm's *IdP/SCIM group* consumes the firm's internal Okta/Entra ID seats and trips SAML domain enforcement: if an external domain user attempts a firm's SAML SSO connection without matching a verified org domain, WorkOS rejects login with `profile_not_allowed_outside_organization` unless an AuthKit Organization Invitation + email verification or domain-check exception is configured ([SSO Domains](https://workos.com/docs/sso/domains), [Invitations](https://workos.com/docs/authkit/invitations)).
- **Verified Guest Access Options:**
  1. **Preferred — App-Scoped Guest / External Personal Org + `matter_members`:** External inventors authenticate via AuthKit (Magic Auth 6-digit OTP, Google/social, or passkey) **outside** the law firm's WorkOS Organization (zero Org Membership in the firm org, or via a `0`-org/personal org) or via HMAC-signed capability tokens bound to `matter_id`, email verification/MFA, and expiry. Zero IdP/SCIM seats used; zero cross-matter org enumeration possible.
  2. **Alternative — AuthKit Organization Invitation (`guest` role):** Invite external inventor via WorkOS Invitations into the firm org with a minimal `external_guest` role, configuring `organization-policies` so the org does **not** force SSO-only for invited guests (consumer domains like `gmail.com` require exact email match upon invite acceptance; corporate domains match domain) ([Invitations](https://workos.com/docs/authkit/invitations), [Organization Policies](https://workos.com/docs/authkit/organization-policies)). Must be paired with strict `matter_members` RLS so `org_id` alone grants zero visibility.

#### Verified WorkOS Pricing Tiers ([WorkOS Pricing](https://workos.com/pricing), [WorkOS FGA](https://workos.com/fine-grained-authorization))

| Feature / Add-On | Free Tier | Paid Rate | Notes |
|---|---|---|---|
| **AuthKit Core (MAUs)** | **1,000,000 MAUs/mo** | **$2,500/mo** per additional 1M MAUs | Staging never billed; prod requires billing on file; includes RBAC, MFA, Passkeys, Magic Auth (Magic Links deprecated) |
| **Enterprise SSO (SAML/OIDC)** | — | **1–15:** $125/conn/mo; **16–30:** $100; **31–50:** $80; **51–100:** $65; **101+:** custom | Billed per connection, not per user seat |
| **Directory Sync (SCIM)** | — | Same tiered per-connection pricing as SSO ($125 → $65/conn/mo) | Billed separately from SSO ($250/mo for 1 SSO + 1 SCIM conn) |
| **WorkOS FGA** | **10,000,000 ops/mo** | *Unpublished (contact sales / verify in live dashboard)* | Optional ReBAC layer; Neon RLS remains primary data boundary |
| **Audit Logs** | — | **$125/mo** per SIEM stream; **$99/mo** per 1M retained events | — |
| **Custom Domain / Radar** | Radar: **1,000 checks/mo** | Custom domain: **$99/mo**; Radar: **$100/mo** per 50K checks | — |

---

### 2. Neon Postgres RLS Policy Design for Ethical Walls

#### Legal Screening Standard (USPTO 37 CFR § 11.110(a)(2) & ABA Rule 1.10)
Under **37 CFR § 11.110(a)(2)** ([eCFR § 11.110](https://www.ecfr.gov/current/title-37/section-11.110)), **37 CFR § 11.1** ("Screened", [eCFR § 11.1](https://www.ecfr.gov/current/title-37/section-11.1)), and **ABA Model Rule 1.10(a)(2)** ([ABA Rule 1.10](https://dev.americanbar.org/groups/professional_responsibility/publications/model_rules_of_professional_conduct/rule_1_10_imputation_of_conflicts_of_interest_general_rule/)), lateral disqualification is avoided only if the screened practitioner:
1. Is **timely screened** from any participation in the matter and apportioned no part of the fee ([37 CFR § 11.110(a)(2)(i)](https://www.ecfr.gov/current/title-37/section-11.110)).
2. Is **denied access to electronic files and other information** related to the matter—Comment [9] to ABA Rule 1.0 specifically mandates *"preventing access by the screened lawyer to the firm's electronic files and other information"* ([ABA Rule 1.0 Comment [9]](https://dev.americanbar.org/groups/professional_responsibility/publications/model_rules_of_professional_conduct/rule_1_0_terminology/comment_on_rule_1_0/)).
3. **Promptly receives/sends written notice** to any affected former client describing screening procedures, statements of compliance, agreement to respond promptly to written inquiries, and notice of tribunal review ([37 CFR § 11.110(a)(2)(ii)](https://www.ecfr.gov/current/title-37/section-11.110)); ABA Rule 1.10(a)(2)(iii) additionally requires **written certifications of compliance** at reasonable intervals upon request and upon termination of screening.

#### Critical Neon Postgres Mechanics (`BYPASSRLS` & PgBouncer Transaction Pooling)
1. **Separate Non-`BYPASSRLS` App Role:** Since Neon's August 15, 2023 update, `neondb_owner` and all roles created via the Neon Console/API/CLI inherit `neon_superuser`, which grants **`BYPASSRLS`** ([Neon Changelog 2023-08-15](https://neon.com/docs/changelog/2023-08-15), [Neon Roles](https://neon.com/docs/manage/roles)). Application queries **must not** run as `neondb_owner`. Create a dedicated `app_user` (`NOCREATEDB NOCREATEROLE NOBYPASSRLS`) for `DATABASE_AUTHENTICATED_URL`, reserving `neondb_owner` (`DATABASE_URL`) strictly for schema migrations ([RLS Query Execution](https://neon.com/docs/guides/rls-query-execution)).
2. **`FORCE ROW LEVEL SECURITY`:** Apply both `ENABLE ROW LEVEL SECURITY` and `FORCE ROW LEVEL SECURITY` on all tenant/matter tables so table ownership cannot accidentally bypass policies ([PostgreSQL DDL Row Security](https://www.postgresql.org/docs/current/ddl-rowsecurity.html)).
3. **PgBouncer Transaction-Mode GUC Hygiene (`SET LOCAL`):** Neon pooled `-pooler` endpoints run PgBouncer in `pool_mode=transaction` ([Neon Connection Pooling](https://neon.com/docs/connect/connection-pooling), [Neon Serverless Driver](https://neon.com/docs/serverless/serverless-driver-configuration)). Calling `SET app.org_id = ...` or `set_config(..., false)` leaks tenant GUCs onto subsequent transactions sharing the backend connection. Every request must wrap context injection and queries inside one transaction using **`set_config(..., true)`** (`is_local = true` / `SET LOCAL`), and policies must read GUCs via `NULLIF(current_setting('app.org_id', true), '')` so missing GUCs fail closed.

#### `PERMISSIVE` + `RESTRICTIVE` Ethical Wall Policy Pattern
In PostgreSQL, **all `PERMISSIVE` policies are `OR`-ed**, while **all `RESTRICTIVE` policies are `AND`-ed** with the combined permissive result ([PostgreSQL CREATE POLICY](https://www.postgresql.org/docs/current/sql-createpolicy.html)). Modeling `ethical_wall_blocks` as an **`AS RESTRICTIVE`** policy guarantees a hard deny even if a user holds an Org Admin role or permissive workspace access, unless an explicit audited `break_glass_sessions` row is active:

```sql
-- Synthetic schema & RLS pattern (apply ENABLE + FORCE ROW LEVEL SECURITY to all tables)
CREATE ROLE app_user LOGIN PASSWORD '...' NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS;

-- Helper functions reading transaction-scoped GUCs (fail closed when NULL)
CREATE FUNCTION app_org_id() RETURNS uuid LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.org_id', true), '')::uuid
$$;

CREATE FUNCTION app_user_id() RETURNS text LANGUAGE sql STABLE AS $$
  SELECT NULLIF(current_setting('app.user_id', true), '')
$$;

CREATE FUNCTION app_is_org_admin() RETURNS boolean LANGUAGE sql STABLE AS $$
  SELECT COALESCE(NULLIF(current_setting('app.is_org_admin', true), '')::boolean, false)
$$;

-- 1) PERMISSIVE policy: tenant isolation + explicit matter membership (or non-restricted admin)
CREATE POLICY matters_tenant_access ON matters
  AS PERMISSIVE FOR ALL TO app_user
  USING (
    org_id = app_org_id()
    AND (
      EXISTS (
        SELECT 1 FROM matter_members mm
        WHERE mm.matter_id = matters.id
          AND mm.org_id = matters.org_id
          AND mm.user_id = app_user_id()
          AND mm.revoked_at IS NULL
      )
      OR (app_is_org_admin() AND matters.admin_visible = true)
    )
  )
  WITH CHECK (org_id = app_org_id());

-- 2) RESTRICTIVE ethical wall policy: overrides ALL permissive grants (including Org Admins)
--    unless a time-bounded, dual-approved, audited break_glass_sessions row exists.
CREATE POLICY matters_ethical_wall_deny ON matters
  AS RESTRICTIVE FOR ALL TO app_user
  USING (
    NOT EXISTS (
      SELECT 1 FROM ethical_wall_blocks b
      WHERE b.matter_id = matters.id
        AND b.org_id = matters.org_id
        AND b.user_id = app_user_id()
        AND b.revoked_at IS NULL
    )
    OR EXISTS (
      SELECT 1 FROM break_glass_sessions bg
      WHERE bg.matter_id = matters.id
        AND bg.org_id = matters.org_id
        AND bg.actor_user_id = app_user_id()
        AND bg.approved_by_user_id IS NOT NULL
        AND bg.approved_by_user_id <> bg.actor_user_id
        AND bg.expires_at > now()
        AND bg.revoked_at IS NULL
    )
  );
```

*(Note: Protect `ethical_wall_blocks`, `matter_members`, and `break_glass_sessions` with strict RLS + append-only triggers/audit logs so neither blocked users nor single admins can self-authorize or mutate screens without compliance oversight.)*

---

### 3. Per-Matter AES-256-GCM DEK Envelope Encryption & Crypto-Erasure vs. Neon PITR

#### Vercel Blob Private Storage & Vercel KMS Reality Check
- **Vercel Blob Private Storage:** Enforces authenticated reads/writes (Vercel OIDC recommended; private URLs return errors without auth), encrypts objects at rest with **AES-256** ([Vercel Blob Security](https://vercel.com/docs/vercel-blob/security), [Private Storage](https://vercel.com/docs/vercel-blob/private-storage)), and supports `del()` (permanent delete; edge CDN eviction up to 60s) and `ttlDays` (1–730 days, purged around UTC midnight). However, Vercel Blob does **not** allow customer-managed encryption keys (CMEK) or custom AWS KMS key policies.
- **Vercel KMS is NOT for Envelope Encryption:** Official docs state Vercel KMS (Beta) is an **asymmetric signing** service supporting `RS256/384/512`, `PS*`, and `ES*` signatures for JWTs/messages (backed by FIPS 140-3 Level 1 AL2023 OpenSSL CMVP #5021) ([Vercel KMS](https://vercel.com/docs/kms)). It does **not** expose symmetric `GenerateDataKey`, `Encrypt`, or `Decrypt` APIs for wrapping AES-256-GCM DEKs.

#### Neon PITR & Snapshot Retention Defeats Naive DB-Only Key Deletion
- **Neon Retention Windows:**
  - **History Window (WAL for PITR / Time Travel / Branch-from-past):** Free = **6 hours** (1 GB cap); Launch = **1 day default / 7 days max**; Scale = **1 day default / 30 days max** (`$0.20/GB-mo`) ([Neon History Window](https://neon.com/docs/postgres/backup-restore/history-window), [Neon Plans](https://neon.com/docs/introduction/plans)).
  - **Snapshots:** Scheduled snapshots retain up to **35 days max**, and Neon preserves the **most recent scheduled snapshot indefinitely** while a schedule is active; **manual snapshots never expire** unless `--expires-at` is explicitly passed (up to 100 on paid plans) ([Neon Backups](https://neon.com/docs/postgres/backup-restore/backups)).
- **NIST SP 800-88 Rev. 2 Mandate:** **NIST SP 800-88r2** (Sept. 2025), §§ 3.2.2–3.2.3 explicitly cautions: *"Sanitization using CE [Cryptographic Erasure] should not be trusted on ISM that have been backed up or escrowed unless the organization has a high level of confidence regarding how and where the keys were stored and managed outside of the ISM,"* requiring sanitization of **all copies** of the target key or a higher-level KEK ([NIST SP 800-88r2](https://nvlpubs.nist.gov/nistpubs/specialpublications/nist.sp.800-88r2.pdf)).
- **Why Single-KEK + Neon-Only `wrapped_dek` Fails:** If one global AWS KMS CMK wraps every matter's DEK and `wrapped_dek` is stored only in Neon Postgres, `DELETE FROM matter_keys` **does not achieve instant crypto-erasure**. Restoring a Neon PITR branch (up to 30 days) or snapshot (up to 35+ days) recovers `wrapped_dek` and calls `kms:Decrypt` against the still-active shared CMK.

#### Architecture for Instant Crypto-Erasure Bypassing 30-Day PITR
To make ciphertext in Vercel Blob, Neon DB columns, and Neon PITR/snapshots instantaneously unrecoverable (with ciphertext authenticated via AES-256-GCM AAD `matter_id || column_or_blob_id` to prevent cross-matter ciphertext swapping):

1. **Option 1 — Per-Matter (or Per-Tenant) AWS KMS CMK (Cleanest for Phase 3 CMEK):**
   - Generate per-matter DEK via AWS KMS `GenerateDataKey` (`AES_256`) with `EncryptionContext: { matter_id, org_id }` ([GenerateDataKey API](https://docs.aws.amazon.com/kms/latest/APIReference/API_GenerateDataKey.html)).
   - **Pricing & Quotas:** **$1/month per CMK** + **$0.03 per 10,000** symmetric requests after 20K/mo free tier; default quota **100,000 CMKs/Region** (adjustable) ([AWS KMS Pricing](https://aws.amazon.com/kms/pricing/), [KMS Quotas](https://docs.aws.amazon.com/kms/latest/developerguide/resource-limits.html)).
   - **Instant Erasure:** Calling `DisableKey` + `ScheduleKeyDeletion` (mandatory **7–30 day waiting period**) makes the CMK **unusable immediately** (subject to brief eventual consistency) so `kms:Decrypt` immediately rejects PITR-restored `wrapped_dek` values ([Unusable KMS Keys](https://docs.aws.amazon.com/kms/latest/developerguide/unusable-kms-keys.html), [ScheduleKeyDeletion](https://docs.aws.amazon.com/kms/latest/APIReference/API_ScheduleKeyDeletion.html)). Using **imported key material** (`EXTERNAL` origin) additionally allows `DeleteImportedKeyMaterial` (`15 req/s` quota) for immediate key-material purge alongside the 7–30 day CMK deletion wait ([DeleteImportedKeyMaterial](https://docs.aws.amazon.com/kms/latest/APIReference/API_DeleteImportedKeyMaterial.html), [KMS Request Quotas](https://docs.aws.amazon.com/kms/latest/developerguide/requests-per-second.html)).
   - *Trade-off:* `$1/mo/matter` adds fixed cost if thousands of dormant solo matters each hold a dedicated AWS CMK; ideal for B2B matters/tenants, or paired with Option 2 for low-cost solo matters.
2. **Option 2 — Split-Key / External Non-PITR Key Store (Zero `$1/mo` per-matter KMS fee):**
   - Wrap per-matter DEKs with a shared AWS KMS CMK, **OR** split the KMS-wrapped DEK into `share_neon` (in Neon) and `share_ext` (in an external store with **PITR/backups strictly disabled**, e.g., dedicated AWS DynamoDB table with PITR off + synchronous delete, or KMS-wrapped key stored only in that non-PITR store).
   - Deleting the matter record in the non-PITR store immediately breaks reconstruction of `DEK` across all Neon PITR branches and snapshots.
3. **In-Memory Plaintext Cache Eviction:** Any in-process DEK caching (`DataKeyCaching`) must enforce short TTLs and immediate cross-instance revocation/zeroization on matter deletion or ethical-wall update ([AWS KMS Data Keys](https://docs.aws.amazon.com/kms/latest/developerguide/data-keys.html)).

#### Phase 3 Path to AWS S3 `SSE-KMS` CMEK
Migrating object storage from Vercel Blob Private Storage to **AWS S3 with `SSE-KMS`** (`https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingKMSEncryption.html`) is structurally seamless when the app already uses AWS KMS + Vercel OIDC (`awsCredentialsProvider`):
- Enterprise firms can supply a **cross-account AWS KMS CMK** (`CMEK` / BYOK) whose key policy grants `kms:GenerateDataKey` / `kms:Decrypt` strictly conditioned on `kms:EncryptionContext:aws:s3:arn` and can be **revoked unilaterally by the firm** in AWS IAM/KMS.
- Enable **S3 Bucket Keys** to cut KMS API request charges (`$0.03 / 10K` requests) while retaining CloudTrail auditability per bucket/object.
- *Dual-layer option:* Maintain client-side/app-layer AES-256-GCM envelope encryption even over `SSE-KMS` S3 objects if you must shield sensitive invention files from S3 bucket administrators who lack KMS permissions.

---

### 4. Litigation Discoverability, Ephemeral Purge, & UPL Disclaimers

#### Privilege & Work-Product Discoverability (2026 Federal & NY Case Law)
- **Attorney-Client Privilege Waiver Risk — *United States v. Heppner*, 820 F. Supp. 3d 292 (S.D.N.Y. Feb. 17, 2026):** The court held a defendant's prompts and outputs with a generative AI platform (Claude) were **not protected** by attorney-client privilege or work-product doctrine because: (1) AI is not an attorney; (2) the vendor's consumer privacy policy allowed retention, model training, and third-party disclosure—destroying reasonable expectation of confidentiality and waiving any privileged legal advice inputted; (3) the user acted on his own volition rather than at counsel's direction (*Kovel* agency inapplicable); and (4) the AI explicitly disclaimed giving legal advice. Forwarding outputs to counsel later did not retroactively create privilege ([CourtListener: Heppner](https://www.courtlistener.com/opinion/11085399/united-states-v-bradley-heppner/)).
- **Work-Product Protection Counter-Authority:**
  - *Warner v. Gilbarco, Inc.*, 820 F. Supp. 3d 629 (E.D. Mich. Feb. 10, 2026): Held generative AI is a **"tool, not a person,"** so using it for litigation preparation does not automatically waive **FRCP 26(b)(3)** work-product protection ([CourtListener: Warner](https://www.courtlistener.com/opinion/11096752/sohyon-warner-v-gilbarco-inc/)).
  - *Morgan v. V2X, Inc.* (D. Colo. Mar. 30, 2026): Denied broad AI prompt/output discovery under work product while permitting discovery into **which AI tool** was used ([CourtListener: Morgan](https://storage.courtlistener.com/recap/gov.uscourts.cod.245077/gov.uscourts.cod.245077.65.0_2.pdf)).
  - *Assini v. Hayward*, 2026 NY Slip Op 26086 (N.Y. Sup. Ct. June 4, 2026): Held counsel's AI-assisted prep remained protected under NY CPLR 3101(d) work product ([CourtListener: Assini](https://www.courtlistener.com/opinion/11002837/assini-v-hayward/)).
- **Critical Patent Boundary:** Under **FRCP 26(b)(3)(A)** ([28 U.S.C. App. FRCP 26](https://uscode.house.gov/us/usc/t28a/courtRules/Civil/tV/rule26/)), work product covers materials prepared **"in anticipation of litigation or for trial."** Routine pre-litigation patent prosecution examiner critiques and ordinary business FTO clearances typically fall **outside** FRCP 26(b)(3), leaving **attorney-client privilege** (requiring counsel participation + strict ZDR/no-training AI contracts + zero third-party disclosure) as the primary shield—and solo/unrepresented inventors have **no privilege** under *Heppner* and **FRE 502** ([28 U.S.C. App. FRE 502](https://uscode.house.gov/us/usc/t28a/courtRules/Evid/aV/rule502/)).

#### Ephemeral Purge vs. USPTO Candor & Spoliation Controls
- **USPTO Duty of Disclosure (`37 CFR § 1.56`):** Once any § 1.56(c) person (inventor, practitioner, or anyone substantively involved in preparation/prosecution) becomes aware of non-cumulative prior art material to patentability of a pending claim—including references surfaced by an adversarial examiner critique or FTO run—§ 1.56(a) mandates disclosure to the USPTO ([eCFR § 1.56](https://www.ecfr.gov/current/title-37/section-1.56)). Ephemeral deletion of the AI critique **does not erase legal knowledge** and risks inequitable conduct if known material art is omitted. *Required design:* extract surfaced prior-art identifiers into a persistent IDS/prior-art review queue **before** purging adversarial commentary prose.
- **Litigation Hold Override (`FRCP 37(e)`):** Routine short-TTL auto-purge (e.g., short `ttlDays` on Vercel Blob or scheduled DEK wipe for un-retained adversarial critiques) is defensible under routine good-faith data minimization **only before** a duty to preserve attaches ("in the anticipation or conduct of litigation") ([28 U.S.C. App. FRCP 37](https://uscode.house.gov/us/usc/t28a/courtRules/Civil/tV/rule37/)). Once litigation is reasonably anticipated, an immutable per-matter **`litigation_hold = true`** lock must immediately suspend all TTL deletes, DEK erasures, and retention purges to prevent Rule 37(e)(1) curative sanctions or Rule 37(e)(2) adverse inferences.

#### Legally Defensible UPL Disclaimers & Click-Through Gates

| Jurisdiction / Authority | Statutory / Ethics Rule | Required Product Gate & UI Controls |
|---|---|---|
| **US Criminal UPL** ([35 U.S.C. § 33](https://uscode.house.gov/us/usc/t35/s33/)) | Misdemeanor (`<= $1,000` fine/offense) for unauthorized person holding out as recognized to practice before USPTO or qualified to prepare/prosecute patent apps. | Explicit non-attorney/non-agent disclaimer; platform states it provides drafting/search software tools, not legal representation or patent-agent services. |
| **USPTO Signatures & Candor** ([37 CFR § 1.4(d)](https://www.ecfr.gov/current/title-37/section-1.4), [§ 11.18(b)](https://www.ecfr.gov/current/title-37/section-11.18), [89 FR 25609](https://www.federalregister.gov/documents/full_text/text/2024/04/11/2024-07629.txt)) | Natural person must personally enter signature (§ 1.4(d)); AI cannot hold `USPTO.gov` account. Presenting papers certifies reasonable inquiry (§ 11.18(b)(2)); USPTO explicitly warns *"Simply relying on the accuracy of an AI tool is not a reasonable inquiry."* | Mandatory click-through attestation before export/filing: (1) human practitioner/pro-se inventor reviewed & verified all facts, claims, citations, and inventorship; (2) no automated USPTO filing or AI signatures; (3) prior art reviewed under § 1.56. |
| **India Patents Act, 1970** ([§ 129](https://ipindia.gov.in/frontend/pdf/patents/1_113_1_The_Patents_Act__1970___incorporating_all_amendments_till_1-08-2024.pdf), [§ 132](https://ipindia.gov.in/acts/patent-act-1970/section-132)) | § 129(1) bars practicing/holding out unless registered patent agent; **§ 129(2) bars any company or body corporate** from practicing/holding out as patent agent. Covers preparing specifications/documents under Indian or **foreign** patent law and giving **non-scientific/non-technical advice as to validity or infringement**. § 132 saves only the **applicant** (§ 132(a)) or an **advocate** at Controller hearings (§ 132(b)). | Jurisdiction gate + Terms warning: SaaS is **not** a registered patent agent (and as a corporate entity cannot practice under § 129(2)); Indian users must operate either as/under a registered Indian Patent Agent or solely as the applicant pro se (§ 132(a)); FTO/critique outputs framed strictly as automated technical/prior-art search assistance, disclaiming non-technical legal validity or infringement advice. |
| **ABA Formal Opinion 512** ([ABA Release](https://dev.americanbar.org/news/abanews/aba-news-archives/2024/07/aba-issues-first-ethics-guidance-ai-tools/)) | Rules 1.1 (Competence/verification), 1.6 (Confidentiality: ZDR diligence + **informed consent via meaningful dialogue**, not boilerplate, if risking client info), 1.4 (Client communication), 1.5 (Billing actual time, not automated phantom hours), 3.1/3.3/8.4 (Candor), 5.1/5.3 (Supervision). | Expose LLM vendor Zero Data Retention / zero-training contract attestation; prompt firms to confirm Rule 1.6 informed client consent before uploading confidential disclosures; log human review checkpoints. |

---

## Risks, Gotchas & Verification Checks

1. **WorkOS `>50` Shared-Domain Discovery Cliff & Token Checks:**
   - *Gotcha:* If >50 orgs verify a common domain (or an external guest logs in via a firm SAML domain), WorkOS skips discovery or throws `profile_not_allowed_outside_organization`. Also, tokens without `org_id` omit org roles/permissions.
   - *Verification check:* Integration test authenticating (a) solo `0`-org / personal-org user, (b) 2-org Shared Domain firm user with 1 strict domain policy, and (c) external inventor guest link verifying zero firm-wide visibility and zero SAML/SCIM seat consumption.
2. **Neon `BYPASSRLS`, PgBouncer Session Leakage, `READ COMMITTED` Races, & Views:**
   - *Gotcha:* Running app traffic on `neondb_owner` silently disables all RLS; using session `SET` on Neon `-pooler` leaks tenant identity across pooled queries; PostgreSQL `READ COMMITTED` sub-`SELECT`s inside RLS policies can read stale `matter_members`/`ethical_wall_blocks` snapshots during concurrent updates; FK/PK duplicate errors leak hidden row existence; default views run with owner privileges.
   - *Verification check:* Assert `SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user` is `false` in app health checks; verify every `CREATE TABLE` has `relrowsecurity = true AND relforcerowsecurity = true`; use opaque UUIDs for PKs/FKs; create views `WITH (security_invoker = true)`; write an automated test where an **Org Admin** added to `ethical_wall_blocks` receives `0` rows unless a valid, dual-approved `break_glass_sessions` row exists.
3. **Crypto-Erasure Bypassed by Neon PITR & Vercel KMS Mismatch:**
   - *Gotcha:* Vercel KMS cannot wrap/unwrap DEKs; deleting `wrapped_dek` only inside Neon Postgres leaves the key recoverable via 30-day Scale PITR or 35-day/indefinite snapshots under `NIST SP 800-88r2`.
   - *Verification check:* After issuing matter deletion, attempt decryption using (a) a pre-delete Neon branch/PITR snapshot of `matters` + `matter_keys` and (b) cached in-memory DEK lookups—verify `kms:Decrypt` / reconstruction deterministically fails and plaintext caches are evicted.
4. **Privilege Waiver (*Heppner*), § 1.56 Omission, & Rule 37(e) Spoliation:**
   - *Gotcha:* Routing firm prompts through any non-ZDR / training-enabled LLM endpoint waives privilege under *Heppner*; solo inventors lack attorney-client privilege regardless of ZDR; purging an FTO run without preserving surfaced material prior art risks § 1.56 inequitable conduct; failing to halt TTL purge during threatened litigation risks FRCP 37(e) sanctions.
   - *Verification check:* Verify contractual ZDR + zero-training enforcement on all LLM provider calls; test `litigation_hold = true` prevents Blob `ttlDays`/`del()`, DB purge, and KMS key deletion; verify prior-art citations persist in IDS staging independent of critique-text purge; verify click-through gates differentiate pro-se/solo users (explicit non-privilege & UPL notice), US practitioners (§ 11.18(b)/§ 1.4(d)), and Indian entities (§ 129(2)).

---

## Primary Sources

1. https://workos.com/pricing
2. https://workos.com/authkit
3. https://workos.com/docs/authkit/users-organizations
4. https://workos.com/docs/authkit/organization-policies
5. https://workos.com/docs/authkit/invitations
6. https://workos.com/docs/authkit/sso
7. https://workos.com/docs/sso/domains
8. https://workos.com/docs/authkit/sessions
9. https://workos.com/docs/reference/authkit/session-tokens
10. https://workos.com/docs/authkit/roles-and-permissions
11. https://workos.com/docs/authkit/modeling-your-app
12. https://workos.com/docs/authkit/domain-verification
13. https://workos.com/docs/admin-portal
14. https://workos.com/docs/reference/authkit/authentication/get-authorization-url.md
15. https://workos.com/fine-grained-authorization
16. https://workos.com/blog/add-sso-b2b-saas-authkit
17. https://neon.com/docs/guides/row-level-security
18. https://neon.com/docs/guides/rls-query-execution
19. https://neon.com/docs/serverless/serverless-driver-configuration
20. https://neon.com/docs/connect/connection-pooling
21. https://neon.com/docs/manage/roles
22. https://neon.com/docs/manage/database-access
23. https://neon.com/docs/changelog/2023-08-15
24. https://neon.com/docs/postgres/backup-restore/history-window
25. https://neon.com/docs/introduction/plans
26. https://neon.com/docs/guides/backup-restore
27. https://neon.com/docs/postgres/backup-restore/backups
28. https://www.postgresql.org/docs/current/ddl-rowsecurity.html
29. https://www.postgresql.org/docs/current/sql-createpolicy.html
30. https://vercel.com/docs/vercel-blob
31. https://vercel.com/docs/vercel-blob/private-storage
32. https://vercel.com/docs/vercel-blob/security
33. https://vercel.com/docs/vercel-blob/vercel-signed-urls
34. https://vercel.com/docs/vercel-blob/using-blob-sdk
35. https://vercel.com/docs/vercel-blob/usage-and-pricing
36. https://vercel.com/docs/kms
37. https://docs.aws.amazon.com/AmazonS3/latest/userguide/UsingKMSEncryption.html
38. https://docs.aws.amazon.com/kms/latest/APIReference/API_GenerateDataKey.html
39. https://docs.aws.amazon.com/kms/latest/developerguide/data-keys.html
40. https://docs.aws.amazon.com/kms/latest/APIReference/API_ScheduleKeyDeletion.html
41. https://docs.aws.amazon.com/kms/latest/developerguide/unusable-kms-keys.html
42. https://docs.aws.amazon.com/kms/latest/APIReference/API_DeleteImportedKeyMaterial.html
43. https://docs.aws.amazon.com/kms/latest/developerguide/resource-limits.html
44. https://docs.aws.amazon.com/kms/latest/developerguide/requests-per-second.html
45. https://aws.amazon.com/kms/pricing/
46. https://csrc.nist.gov/pubs/sp/800/88/r2/final
47. https://nvlpubs.nist.gov/nistpubs/specialpublications/nist.sp.800-88r2.pdf
48. https://uscode.house.gov/us/usc/t35/s33/
49. https://www.ecfr.gov/current/title-37/section-1.4
50. https://www.ecfr.gov/current/title-37/section-1.56
51. https://www.ecfr.gov/current/title-37/section-11.1
52. https://www.ecfr.gov/current/title-37/section-11.18
53. https://www.ecfr.gov/current/title-37/section-11.106
54. https://www.ecfr.gov/current/title-37/section-11.109
55. https://www.ecfr.gov/current/title-37/section-11.110
56. https://www.federalregister.gov/documents/full_text/text/2024/04/11/2024-07629.txt
57. https://ipindia.gov.in/frontend/pdf/patents/1_113_1_The_Patents_Act__1970___incorporating_all_amendments_till_1-08-2024.pdf
58. https://ipindia.gov.in/acts/patent-act-1970/section-132
59. https://dev.americanbar.org/groups/professional_responsibility/publications/model_rules_of_professional_conduct/rule_1_10_imputation_of_conflicts_of_interest_general_rule/
60. https://dev.americanbar.org/groups/professional_responsibility/publications/model_rules_of_professional_conduct/rule_1_0_terminology/comment_on_rule_1_0/
61. https://dev.americanbar.org/news/abanews/aba-news-archives/2024/07/aba-issues-first-ethics-guidance-ai-tools/
62. https://uscode.house.gov/us/usc/t28a/courtRules/Civil/tV/rule26/
63. https://uscode.house.gov/us/usc/t28a/courtRules/Civil/tV/rule37/
64. https://uscode.house.gov/us/usc/t28a/courtRules/Evid/aV/rule502/
65. https://www.courtlistener.com/opinion/11085399/united-states-v-bradley-heppner/
66. https://www.courtlistener.com/opinion/11096752/sohyon-warner-v-gilbarco-inc/
67. https://storage.courtlistener.com/recap/gov.uscourts.cod.245077/gov.uscourts.cod.245077.65.0_2.pdf
68. https://www.courtlistener.com/opinion/11002837/assini-v-hayward/
