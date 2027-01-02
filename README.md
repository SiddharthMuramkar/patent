# Patent Studio

Evidence-grounded patent drafting studio for **human review — never legal advice, never auto-signed, and never auto-filed**.

Patent Studio guides a patent matter end-to-end across six structured stages backed by tenant-isolated PostgreSQL Row-Level Security (Mode A personal workspaces and Mode B firm organizations), split-key AES-256-GCM encryption, and a durable unified Python worker:

1. **Stage 1 — Pre-Intake Compliance & FFL Gate** (`/matters/[matterId]/compliance`): Inventor residence/domicile, conception/RTP loci, India §39 & US 35 U.S.C. §184 foreign-filing license paths, and worst-case vs verified entity fee tiers.
2. **Stage 2 — Disclosure & Provenance Knowledge Graph** (`/matters/[matterId]/disclosure`): Upload/paste inventor notes, span-anchored KG extraction, quarantined `MODEL_HYPOTHESIS` Accept/Edit/Reject, and gap-driven inventor interview Q&A.
3. **Stage 3 — Fee-Aware Claim Tree & Freeze Gate** (`/matters/[matterId]/claims`): Fee-aware claim generation or verbatim supplied-claim import, interactive KG-node chip tagger, live IN (10) / US (3 indep / 20 total) fee meters, and immutable SHA-256 Claim Freeze.
4. **Stage 4 — Grounded Specification & 5-Axis Review Desk** (`/matters/[matterId]/draft`): Numbered specification assembly with clickable KG provenance chips, inline slot editing preserving the Claim Freeze, cross-family 5-axis Layer 2 rubrics (`detectability`, `divided_infringement`, `eligibility`, `enablement`, `anti_parroting`), canonical findings, and soft-tier waivers.
5. **Stage 5 — Formal Drawings** (`/matters/[matterId]/drawings`): Automated Track A pure-vector PDF/A-1b rendering (`US`, `PCT`, `INDIA` profiles) via worker RPC, monotonic `REF.####` numeral registry, and Track B SVG 1.1 illustrator handoffs.
6. **Stage 6 — Dual-DOCX Filing Packages & Human Sign-Off** (`/matters/[matterId]/packages`): US Utility/Provisional and India Complete/Provisional packages with redline/clean DOCX downloads, fee sheets, starter deadlines, and explicit human filing attestation.

Additional platform modules:
- **Guided 3-Step Setup** (`/onboarding`) & **Compliance Center** (`/compliance`)
- **Air-Gapped Search Sandbox** (`/search`) with deterministic claim/PII/codename scrubber
- **IDS & India Form 3 Ledger** (`/matters/[matterId]/ids`) with `37 CFR §1.97(h)` framing & `37 CFR §1.17(v)` size-fee tiers
- **International Profiles** (`/matters/[matterId]/profiles`): PCT RO/ISA, EPO Rule 43 / Art. 123(2), CN/JP/KR handoffs
- **Statutory Docketing & Content-Free `.ics` Export** (`/docket`, `/matters/[matterId]/docket`, `/api/docket/ics`)
- **Matter Governance & Enterprise Controls** (`/matters/[matterId]/governance`, `/settings/organization`)
- **Microsoft Word Add-in Hub & Hosted Taskpane** (`/matters/[matterId]/word`, `/word-addin/taskpane.html`)
- **Versioned Legal Documentation** (`/legal/privacy`, `/legal/terms`, `/legal/dpa`, `/legal/security`, `/legal/subprocessors`; `/privacy` permanently redirects `308` to `/legal/privacy`)

## AI Engine Modes

Patent Studio supports three explicit engine modes (configured via `PATENT_LLM_PROVIDER` and API keys):
- **`vercel_gateway`**: Vercel AI Gateway Standard US Audited Zero Data Retention (`VERCEL_AI_GATEWAY_API_KEY`).
- **`openrouter`**: OpenRouter US Audited Zero Data Retention (`PATENT_OPENROUTER_API_KEY`).
- **`synthetic`**: Explicitly badged **Synthetic Demo Mode** for deterministic local development and E2E testing (never silently substituted when a live provider is explicitly requested without credentials).

## Run Locally

Prerequisites: Node 24+, Python 3.12+ with `uv`, and a local PostgreSQL 17 cluster.

1. **Bootstrap and migrate a local PostgreSQL database** (idempotent, verifies all 6 least-privilege roles):
   ```sh
   createdb patent_local
   PATENT_MIGRATE_DATABASE_URL=postgresql://postgres@127.0.0.1:5432/patent_local \
     node db/migrate.mjs --bootstrap --verify-roles
   ```
   Assign local dev passwords to `patent_web`, `patent_worker`, and `search_worker` for local connections.

2. **Start the unified Python worker** (handles legacy jobs, all 8 durable matter workflows, docket sweeps, and HTTP RPC for drawings/Word Add-in):
   ```sh
   cd worker && uv sync --locked
   PATENT_ALLOW_LOCAL_DB=1 \
   PATENT_LLM_PROVIDER=synthetic \
   PATENT_WORKER_DATABASE_URL=postgresql://patent_worker:patent_worker_local@127.0.0.1:5432/patent_local \
   PATENT_WORKER_RPC_SECRET=local_dev_rpc_secret_at_least_32_chars \
     uv run --locked python -m patent_worker --mode all --rpc-port 8081
   ```

3. **Start the Next.js web application**:
   ```sh
   cd web && npm ci
   # Copy web/.env.example to web/.env.local and fill your local Postgres & WorkOS / E2E settings
   npm run dev
   ```

## Verification Gates

Run all five verification gates locally against a disposable local PostgreSQL cluster:

```sh
# 1. Idempotent DB migration & 6-role privilege verification (2x)
PATENT_MIGRATE_DATABASE_URL=postgresql://postgres@127.0.0.1:55437/patent_verify \
  node db/migrate.mjs --bootstrap --verify-roles

# 2. Python worker unit & integration tests (130+ tests)
PATENT_TEST_ADMIN_DATABASE_URL=postgresql://postgres@127.0.0.1:55437/postgres \
  uv run --locked --directory worker python -m unittest discover -s tests

# 3. TypeScript check & production Next.js build
npm --prefix web run check
npm --prefix web run build

# 4. Web unit, DB-integration & live HTTP-route tests (174+ tests)
PATENT_TEST_ADMIN_DATABASE_URL=postgresql://postgres@127.0.0.1:55437/postgres \
  npm --prefix web test

# 5. Full Playwright Chromium + Axe WCAG A/AA + real PDF/DOCX/ICS E2E suite
PATENT_TEST_ADMIN_DATABASE_URL=postgresql://postgres@127.0.0.1:55437/postgres \
  npm --prefix web run test:e2e
```

The release-check CLI defaults to the real local Playwright studio journey. Its `--target fixture` runs isolated protocol simulations for regression testing, and `--target studio --base-url <origin>` runs a public HTTP smoke test. Neither fixture simulations nor public smoke tests establish hosted authentication, inference approval, or worker recovery.

See [hosted pilot verification](docs/pilot-release.md) and [Studio domain cutover](docs/studio-release.md) for deployment procedures.
