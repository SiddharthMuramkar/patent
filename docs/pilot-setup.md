# Set up the synthetic pilot

Use a **separate WorkOS environment, Neon project and Render worker** for development and previews. Never put production credentials in preview scopes or copy pilot data to staging. Use a canonical staging origin registered on staging WorkOS; arbitrary preview URLs are not valid sign-in origins.

1. **WorkOS:** [Disable sign-up](https://workos.com/docs/authkit/invite-only-signup) and leave the waitlist and automatic onboarding off. Send one application invite to the designated owner from the WorkOS dashboard. Register the exact `/callback` URL and allow the canonical application origin for sign-out. Test anonymous sign-up independently before setting `PATENT_WORKOS_INVITE_ONLY=confirmed`. That setting attests to the dashboard configuration; it does not configure WorkOS.
2. **Neon:** In a dedicated database, run `db/bootstrap-roles.sql` through a direct, TLS-verified connection as a role administrator. Create the logins with SQL so they do not inherit `neon_superuser`. For each new login, [set a temporary password with SQL](https://neon.com/docs/manage/roles#set-a-first-password-on-a-role-created-with-sql) (`ALTER ROLE <role> WITH PASSWORD '<temporary-password>'`) using a direct TLS client, **not** the Neon SQL Editor or psql's `\password` command. Immediately reset each password via the Neon Console, CLI, or API. SQL statement history can retain the temporary value; only use the reset credential, and keep it out of SQL, shell history, and logs.

   Apply `db/migrations/*.sql` in filename order through a direct, TLS-verified connection as `patent_schema`. The administrator and schema DSNs stay outside both runtimes. Web and worker use separate `postgresql://<role>:<password>@<endpoint>-pooler.<region>...neon.tech/<db>?sslmode=verify-full` DSNs. Connect with each pooled DSN and confirm `current_user` matches the expected role, neither inherits `neon_superuser` or owns the schema, and each can perform only its granted operations.
3. **Vercel:** Set Root Directory to `web` and use Node 24. Target the environment-specific values from `web/.env.example`: canonical `PATENT_ORIGIN`, one `PATENT_PROJECT_ID` and verified owner email, WorkOS public client ID, fresh host-only cookie secret (32+ characters), callback URL and the `patent_web` pooled DSN. Do not set `WORKOS_API_KEY`. Build with `npm ci` and `npm run build`.
4. **Render:** Create a background worker, not a web service. Root Directory `worker`; install with `uv sync --locked` and start with `uv run --locked python -m patent_worker`. Set the `patent_worker` pooled DSN. There is no worker HTTP endpoint; keep scripted drafting by default. Only the dedicated authorized Render worker may enable [gated synthetic inference](synthetic-inference.md).
5. **Smoke:** Sign in as the owner. Load the fictional example, confirm the claim elements and approve the evidence separately, then submit and follow the revision. Refresh the tracking URL. Retry the same intake, then change and resubmit it. Verify sign-up is unavailable, signed-out/non-owner and wrong-project direct requests are denied, and neither runtime nor provider diagnostics capture request content, identities or auth-query values. Do not enable body, cookie, auth-header, or raw exception logging.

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
