# Inference Modes & Audited ZDR Gate

Patent Studio supports three explicit, auditable drafting engine modes (controlled via `PATENT_LLM_PROVIDER` and transparently badged in the top runtime bar of every workspace screen):

1. **`vercel_gateway` (US Audited ZDR)** — Routes drafting (`anthropic/claude-sonnet-4.5` / `anthropic/claude-opus-4.5`) and cross-family two-judge verification (`openai/gpt-4.1-mini` / `openai/gpt-4.1`) through US-pinned Vercel AI Gateway Standard Audited ZDR (`https://us.ai-gateway.vercel.sh/v1/chat/completions`) with pre-call catalog `has_zdr=true` checks and spend reservations. Requires `VERCEL_AI_GATEWAY_API_KEY`.
2. **`openrouter` (Audited ZDR)** — Routes drafting and cross-family two-judge verification through OpenRouter (`https://openrouter.ai/api/v1/chat/completions`) with `zdr: true`, `data_collection: "deny"`, `allow_fallbacks: false`, and strict JSON Schema outputs. Requires `PATENT_OPENROUTER_API_KEY`.
3. **`synthetic` (Synthetic Demo Mode)** — Explicitly badged deterministic local engine making zero outbound network calls, strictly grounded in eligible Disclosure KG nodes and verbatim claims. Never silently substitutes when an explicit live provider is configured without its API key.

For the legacy single-project pilot workflow (`patent.jobs`), the worker defaults to scripted drafting. Never put an inference key on Vercel, in an env group shared with previews, in local files, or in Git. The legacy gate authorizes **synthetic input only**. A project label or user attestation is not proof that text is fictional.

## Before enabling (Legacy Pilot Gate)

1. Stop the old worker, apply all migrations through `031_unification_and_hardening.sql` via `node db/migrate.mjs --bootstrap --verify-roles`, then deploy compatible web and worker builds. The migrations do not grant live approval.
2. Recheck the [published model endpoint list](https://openrouter.ai/api/v1/models/anthropic/claude-haiku-4.5/endpoints) and [ZDR inventory](https://openrouter.ai/api/v1/endpoints/zdr). This binary pins model `anthropic/claude-haiku-4.5`, dated mapping `anthropic/claude-4.5-haiku-20251001`, and **`amazon-bedrock/global`** (not the broader provider slug). Verify strict native structured outputs and no Safety Retention or implicit caching for that exact endpoint. Bedrock Global is not a processing-location guarantee.
3. In the dedicated OpenRouter workspace, verify the current spending cap, model and provider guardrail and its assignment to the new scoped key. Confirm Anthropic ZDR enforcement, **ZDR only** wherever Safety Retention choices apply, data collection denied, no BYOK/private endpoint or routing preset, and optional [Input/Output Logging](https://openrouter.ai/docs/guides/features/input-output-logging), [Broadcast](https://openrouter.ai/docs/guides/features/broadcast) and data-use opt-ins off. No response or prompt caching. Keep account/key controls in place alongside the wire pin.
4. In private owner records, save the dated settings and endpoint evidence, explicit route approval, and separately recorded explicit synthetic sharing opt-in for the exact project. Associate these records with the route row UUID. Approval does not come from deploying, paying for credits, or creating a key.

## Activate or revoke

- As `patent_schema`, insert a route record in `patent.inference_route_approvals` with the three fixed identifiers above in `model`, `canonical_model` and `endpoint`, policy version `openrouter-bedrock-synthetic-v1`, the authorized Render service ID, and the scoped key's lowercase SHA-256 fingerprint in `key_sha256`. Compute it privately from the new high-entropy key before installing that key in Render. Keep the key itself in Render only; neither it nor its fingerprint belongs in shell history, support tickets or logs. Record the returned route UUID privately.
- **After** the separate project consent, insert `(project_id, route_id)` in `patent.inference_project_opt_ins` for that exact project and UUID. Neither web nor worker can write either approval table.
- Only on that Render background worker, set `PATENT_INFERENCE_MODE=live-synthetic` and the secret `PATENT_OPENROUTER_API_KEY`. Set the non-secret `PATENT_DRAFT_PROFILE=live-synthetic` on the matching Vercel environment so new revisions freeze that profile. Set both back to `scripted` for future offline runs, but a frozen live revision cannot resume as scripted (or vice versa). The worker checks Render's `RENDER=true` and `RENDER_SERVICE_ID` and the approved key fingerprint. Disable process-wide HTTP/SDK auto-instrumentation, request/response capture, debug hooks and raw exception traces. Do not set any log exporter that captures drafting content.
- To halt future sends, set `revoked_at=clock_timestamp()` on the relevant project opt-in or route under the schema role and commit. This does not cancel an already admitted request. **Before** changing route, retention, logging, workspace/guardrail, scoped key or authorized service, revoke the current route and the old key; do not mutate a prior approval in place. Recheck everything and use a new route UUID with a fresh separate project opt-in. Any endpoint or policy change not matching this binary requires review and a code change.
- The worker re-reads both current approvals for every HTTP attempt and reclaim or Resume. An unapproved, unavailable, redirected or mismatched route pauses without fallback. Accepted work is retained. Do not roll back a paid worker to an older binary that does not recognize paid checkpoints; stop it until a compatible worker is ready.

## Frozen revisions and size limits

- New submissions and approved inventor answers freeze `grounded-draft-v2`, `grounded-outline-slot-v1` and the selected adapter. Drawing-aware intake and rendering versions remain independent. Only approved evidence enters context; a scoped answer may support only its original element. Its prior slot is provenance, not an instruction to reuse an old slot.
- Legacy v1 retains the previous prompts, native schema and local output rules. Migration pins known legacy attempts to their historical adapter; a completely unstarted legacy job pins its first configured attempt. Resume reuses accepted outline/slots without rerouting or regenerating them. Saved successful exports replay their saved report. For a changed prompt, schema, local constraints or provider route, add a new version; retain prior implementations for pending revisions or stop them explicitly. Never rewrite frozen input, accepted checkpoints or provider approvals to migrate them.
- The 2 MiB raw intake cap still includes local drawings; drawing files never cross the wire. Live intake rejects an outline whose minimum serialized context already exceeds 48 KiB. The worker checks the exact body for every step, including model-produced continuity and summaries, before authorization or HTTP send. Oversized bodies are **blocked**, not paused: shorten selected evidence or submit a narrower intake as a new revision. No truncation or invented substitutions. Migration also blocks previous paused size-limit jobs.

## Verify

The worker sends only selected text and local link IDs; it uses native strict JSON Schema for Outline and Slot Output, plus local Pydantic constraints. [Bedrock's native subset](https://docs.aws.amazon.com/bedrock/latest/userguide/structured-output.html) omits local string/array length bounds from the wire and can take ~90 seconds to compile a new schema. Requests cap output at 4,096 tokens and the wire body at 48 KiB, with a 120-second read timeout, 125-second total model-call deadline and 140-second live lease. There is no SDK retry. The worker retries invalid output once and then blocks.

Run the offline boundary test against a disposable localhost Postgres server (schema and synthetic job fixtures are created in a unique test database):

```sh
cd worker
PATENT_TEST_ADMIN_DATABASE_URL='<isolated postgres admin DSN>' lockf -k /tmp/heavy.lock \
  uv run --locked python -m unittest discover -s tests -p test_inference.py
```

Before relying on the route, do a separately authorized Render smoke with only fictional canaries. Cover both exact schemas, provider outage/revocation, Resume without duplicate accepted work, and zero sends for a non-opted-in project. Check Render logs/traces and OpenRouter Activity for canaries and raw provider errors. Only operational data (such as counts, status, latency, model and billing usage) should appear. A reported provider name corroborates the request pin; it does not alone prove the full endpoint slug. Keep settings and smoke evidence private.

Real enablement requires separate dated approval of the actual host/data path, OpenRouter and upstream contract (no training, no routine storage, strict ZDR without Safety Retention, exceptions/buffering, processing locations, confidentiality and transfers), and a separate authorized project opt-in. This pilot does not implement it.
