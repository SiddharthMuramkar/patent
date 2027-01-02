# Set up Patent Studio (Unified Platform & Legacy Synthetic Pilot)

Use a **separate WorkOS environment, Neon project and Render worker** for development and previews. Never put production credentials in preview scopes or copy pilot data to staging. Use a canonical staging origin registered on staging WorkOS; arbitrary preview URLs are not valid sign-in origins.

1. **WorkOS:** Configure AuthKit (invite-only when `PATENT_ACCESS_MODE=invite-only`, or self-serve Mode A/B when `PATENT_ACCESS_MODE=open`). In each environment's default application, register the canonical origin's exact `/callback` URL, allow that origin for sign-out, and set **Redirects → Initiate login URI** to that origin's `/sign-in`. Starting at `/sign-in` lets the app create its state and PKCE cookie before WorkOS calls back; never work around a missing state.
2. **Postgres / Neon (Unified Schema through `031_unification_and_hardening.sql`):** Run the idempotent migrator through a direct, TLS-verified connection as an administrator (`PATENT_MIGRATE_DATABASE_URL`):
   ```sh
   node db/migrate.mjs --bootstrap --verify-roles
   ```
   This creates and audits all **six least-privilege roles** (`patent_schema`, `patent_web`, `patent_worker`, `dbos_worker`, `search_worker`, `drafting_worker`) across all 19 migrations (`001_foundation.sql` through `031_unification_and_hardening.sql`) using [`db/verify-roles.sql`](../db/verify-roles.sql). Keep administrator and `patent_schema` DSNs outside both runtimes. Web and worker use separate pooled DSNs (`sslmode=verify-full` in production; `PATENT_ALLOW_LOCAL_DB=1` permits localhost only when `NODE_ENV`/`VERCEL_ENV` != `production` and `RENDER` != `true`).
3. **Vercel (`web/`):** Set Root Directory to `web` and use Node 24. Configure the environment variables documented in [`web/.env.example`](../web/.env.example): `PATENT_ORIGIN`, WorkOS credentials, `WORKOS_COOKIE_PASSWORD` (32+ chars), `PATENT_WEB_DATABASE_URL` (`patent_web`), `PATENT_SEARCH_DATABASE_URL` (`search_worker`), `PATENT_WORKER_RPC_URL`, and `PATENT_WORKER_RPC_SECRET`. Build with `npm ci` and `npm run build`.
4. **Render (`worker/`):** Run the unified multi-queue background worker from Root Directory `worker`; install with `uv sync --locked` and start with:
   ```sh
   uv run --locked python -m patent_worker --mode all --rpc-port 8787
   ```
   Set `PATENT_WORKER_DATABASE_URL` (`patent_worker`), `PATENT_WORKER_RPC_SECRET`, and `PATENT_CHECKPOINT_KEY_HEX` (64-hex AES-256 key, mandatory in production/Render). Select the drafting engine explicitly via `PATENT_LLM_PROVIDER`: `vercel_gateway` (US Audited ZDR with `VERCEL_AI_GATEWAY_API_KEY`), `openrouter` (Audited ZDR with `PATENT_OPENROUTER_API_KEY`), or `synthetic` (explicitly badged local Synthetic Demo Mode).
5. **Smoke:** Follow the [hosted release checklist](pilot-release.md) and run `python3 scripts/hosted_release_check.py --target studio --base-url <origin>` plus `npm --prefix web run test:e2e` locally. Deployment, owner sign-in, and local tests are not by themselves production acceptance.

## Intake and status

`POST /api/projects/:projectId/jobs` accepts uncompressed same-origin JSON. `GET /api/projects/:projectId/jobs/:jobId` is the private status surface; the browser never contacts the worker. See [the fictional fixture](../web/fixtures/synthetic-intake.json).

The 2 MiB cap is on raw UTF-8 JSON bytes, including its envelope. Exact span positions are zero-based UTF-16 offsets in the supplied claim text; start included, end excluded. Claim numbering and parent IDs are separate fields. No text is trimmed or repaired. Element/claim/source IDs are case-sensitive and unique across the intake. A valid submit freezes normalized JSON field order, original values, and the current contract/profile/prompt/renderer versions; a changed input or version creates a new revision.

The app only accepts an explicitly synthetic classification and owner attestation. It does not infer whether free text is actually fictional. Do not paste genuine claims, inventor evidence or other confidential material.

## Grounded draft review

The review operation is `GET /api/projects/:projectId/jobs/:jobId/review`, with the same owner and project checks as status. The worker drafts Background and ordered Detailed Description slots before deriving Summary and Abstract. By default this makes no provider calls. A blocked revision retains valid paragraphs, questions and findings; copy-only claim sources never qualify as technical evidence. Use the trace to read approved excerpts at their source locators and judge support yourself.

## Recovery and idle queue load

Upgrade with workers stopped, applying `015_recovery.sql` before deploying the new worker and web app. It converts only prior `scripted_adapter_failed` jobs to paused without requeuing them. Leases last 60 seconds and renew at each fenced drafting step; do not hold a transaction open across an adapter call. A replacement skips committed slots; only uncommitted work can repeat. A stale worker cannot publish a checkpoint or final state. Keep adapter calls below the lease duration; a live attempt renews a longer fenced lease before sending.

The owner can use **Resume revision** (same-origin `POST /api/projects/:projectId/jobs/:jobId/resume`) on the paused job. An adapter failure records a fixed code and pauses instead of retrying in a loop. Invalid output is retried at most once for the affected slot before it blocks; missing evidence or inventor answers also block. Resume never changes the intake or IDs; submit changed intake as a new revision.

Keep one worker for this pilot. Empty polls back off from 1 second up to `PATENT_WORKER_IDLE_MAX_SECONDS` (default 900 seconds; range 1–3600), resetting when work is found. The worker disconnects before sleeping. A job arriving after a long idle can wait up to 15 minutes at the default; for an attended smoke, restart the worker to poll immediately or temporarily use a 10-second cap. Do not leave fast polling on after the smoke. [Neon Free](https://neon.com/faqs) suspends after five idle minutes and includes 100 CU-hours per project per month. At 0.25 CU and only one probe every 15 minutes, steady idle probing uses roughly 60 CU-hours per 30 days, before app or other activity. Watch actual compute use on Neon; additional workers or app traffic affect it.

Render logs `worker.queue_poll` with the window's total queue probes, empty results, claimed jobs, failures, and next poll interval; no intake or provider data is recorded in those metrics. Compare the idle rate and Neon compute dashboard after the attended smoke.

## Private DOCX and offline replay

`GET /api/projects/:projectId/revisions/:revisionId/docx` rechecks owner and project access and returns only that revision's successful export. Files are editable, marked **Draft — for review, not for filing**, and limited to 4 MiB of final DOCX bytes. The job review labels prior successful files separately; a blocked revision never serves one as its own. Edits in Word do not update the accepted draft.

For a reproducibility check, use a trusted, isolated local database restore. With the locked worker environment and a `psycopg` connection using `dict_row`, call `patent_worker.docx_export.render_saved_docx(connection, project_id, revision_id)`. It reads the frozen inputs, accepted outline and blocks, and recorded versions, and returns raw DOCX bytes without inference or a write. Compare extracted headings, text, numbers and references, not ZIP metadata. Never rerender by substituting a newer profile or renderer for the stored version.

### Supplied synthetic drawings

Add a static PNG or JPEG per drawing, with a unique ID, unique label, a description, and explicit approval. The order entered is the order used in the Brief Description of Drawings and the appended image pages. Maximum 24 images; each at most 4,096 pixels per side and 8,388,608 pixels total. The 2 MiB total counts UTF-8 intake metadata plus original image bytes; the JSON wire body has a separate 3 MiB cap to accommodate base64. No original filenames are retained.

The frozen revision contains image bytes privately in Neon. The reviewer sees labels and descriptions, and can download only the exact revision's authorized, structurally valid DOCX. Drafting may use relevant approved descriptions, labels, and stable IDs, but never uploads image bytes. A raw or unknown figure reference blocks export; the Findings panel indicates the slot and paragraph.
