# Verify Vercel AI Gateway Audited ZDR routing, model caps, and cross-family rubric design

## Executive Answer

1. **Audited ZDR Split (Team-Wide Enforcement Required):** Vercel AI Gateway **Audited ZDR** is a **team-wide** setting in AI Gateway Settings (no per-request Audited ZDR parameter exists; per-request `zeroDataRetention: true` enforces regular ZDR only) billed at **$0.10 per 1,000 billed requests** (charged at most once even if both regular ZDR and Audited ZDR apply). Under live Gateway metadata and Vercel's Audited ZDR standard:
   - **Strict Audited ZDR** (`has_strict_audited_zdr: true` — published third-party independent audit) qualifies **only `baseten` (audited Dec 9, 2026) and `modal` (audited Nov 26, 2026)**. Among the queried models, **zero Anthropic (`claude-*`) or OpenAI (`gpt-*`) models qualify for Strict mode**; only `moonshotai/kimi-k3.1-pro` (`baseten`, `modal`) and `deepseek/deepseek-v4-pro` (`baseten`, which lacks `structured_outputs`) qualify—and neither supports native `file` (PDF) input.
   - **Standard Audited ZDR** (`has_audited_zdr: true` — audited hosts plus select hyperscalers/frontier labs under Vercel ZDR agreements) unlocks full US-headquartered frontier multimodal + PDF + structured-output coverage across **`anthropic/claude-sonnet-5.6`**, **`anthropic/claude-opus-4.6`**, **`anthropic/claude-haiku-5.5`** (`anthropic`, `bedrock`, `claudeaws`, `vertexAnthropic`), **`openai/gpt-6.1-sol`**, **`openai/gpt-6-astra`** (`openai`, `azure` — **must exclude `bedrock`**, which has `has_zdr: false`), and **`deepseek/deepseek-v4-pro`** (`azure` with `structured_outputs`, `baseten` without `structured_outputs`), while blocking **`anthropic/claude-opus-5.6`** and **`anthropic/claude-fable-5.2`** (`has_zdr: false` everywhere).
2. **Fail-Closed Client + Telemetry Config:** Configure team-wide **Audited ZDR** (Standard or Strict matching your risk bar) + **Disallow Prompt Training** + **Regions = United States (US)** (or per-request `inferenceRegion: {"scope": "zone", "geoRegion": "us"}` + regional endpoint `https://us.ai-gateway.vercel.sh/v1`), and pass `ModelSettings(extra_body={"providerOptions": {"gateway": {...}}})` on `OpenAIChatModel(..., provider=VercelProvider(...))` with **`zeroDataRetention: True`**, **`disallowPromptTraining: True`**, explicit **`only`** provider allowlists (excluding `bedrock` on OpenAI models and non-US/unaudited hosts on Kimi/DeepSeek), **`caching: "auto"`**, and **zero `models` fallback list** (and never attach gateway-hosted `web_search`/provider-run tools under Audited ZDR). Pair with `InstrumentationSettings(include_content=False, include_binary_content=False, include_model_request_parameters=False)`—adding guards against `BinaryContent` inside custom Pydantic models/dataclasses and leaving `instrument_httpx(capture_all=False)`.
3. **Cross-Family Rubric & Patent Economics:** Draft/refine in one model family (e.g., Anthropic US-pinned) and judge in another (OpenAI `gpt-6.1-sol`/`gpt-6-astra` US-pinned and/or Strict-audited `kimi-k3.1-pro` on `baseten`/`modal`) using **deterministic evaluators first**, **`StructuredJudge`** for grouped binary/scalar gates (knowing one failure drops the batch and no prose `reason` is returned), **`LLMJudge`** with `temperature=0.0` where per-dimension written rationale (`include_reason=True`) is needed, live **`TrajectoryJudge`** guards every `N` requests, and **`UsageLimits`** (`request_limit`, `tool_calls_limit`, `cost_limit`, `total_tokens_limit`). Using verified US-zone rates with `caching: "auto"`, end-to-end COGS per patent runs **~$0.90** (Lean: Haiku-5.5 + Sonnet-5.6 + GPT-6.1-sol + Kimi-K3.1-Pro, **49.6% cheaper** than uncached `~$1.80`; **~$0.95** with 5% regional hosting) to **~$4.82** (Heavy frontier: Opus-4.6 + GPT-6-astra).

---

## Verified Findings

### 1. Live Vercel AI Gateway Model Capabilities, ZDR Status & Pricing

All endpoint fields below were queried directly from the live Vercel AI Gateway model catalog via `get_ai_gateway_model` (per-token string prices multiplied by `1,000,000` for `$/1M tokens`). Every endpoint in the 9 queried models reports `max_prompt_tokens: null` and `discount: 0`. Where an endpoint omits `has_audited_zdr`, `has_strict_audited_zdr`, or `reasoning_efforts`, it is marked `—` / `None`.

#### 1.1 Model-Level Summary (`get_ai_gateway_model`)

| Model ID | Modalities (`in -> out`) | Context Window | Max Output | Reasoning Effort Levels | Implicit Caching | Explicit Caching Tag | Structured Output Tag |
| :--- | :--- | :--- | :--- | :--- | :--- | :--- | :--- |
| `anthropic/claude-sonnet-5.6` | `text+image+file -> text` | 1,000,000 | 128,000 | `low, medium, high, xhigh, max` | `false` | Yes | Yes |
| `anthropic/claude-opus-4.6` | `text+image+file -> text` | 1,000,000 | 128,000 | `none, low, medium, high, max` | `false` | Yes | Yes |
| `anthropic/claude-haiku-5.5` | `text+image+file -> text` | 1,000,000 | 128,000 *(64,000 on `bedrock`)* | `none, low, medium, high, xhigh, max` | `false` | Yes | Yes |
| `openai/gpt-6.1-sol` | `text+image+file -> text` | 1,050,000 | 128,000 | `low, medium, high, xhigh, max` | `true` | Yes | Yes |
| `openai/gpt-6-astra` | `text+image+file -> text` | 1,050,000 | 128,000 | `low, medium, high, xhigh, max` | `true` | Yes | Yes *(except `bedrock`)* |
| `moonshotai/kimi-k3.1-pro` | `text+image -> text` **(NO `file`/PDF)** | 1,000,000–1,048,576 | 132,000–1,048,576 | `low, high, max` | `true` | **No** | Yes *(except `particle`)* |
| `deepseek/deepseek-v4-pro` | `text -> text` **(NO `image`, NO `file`/PDF)** | 65,536–1,048,600 | 128,000–1,048,600 | `none, low, high, max` | `true` | **No** | Endpoint-dependent |
| `anthropic/claude-opus-5.6` *(BLOCKED)* | `text+image+file -> text` | 1,000,000 | 128,000 | `low, medium, high, xhigh, max` | `false` | Yes | Yes |
| `anthropic/claude-fable-5.2` *(BLOCKED)* | `text+image+file -> text` | 1,000,000 | 128,000 | `low, medium, high, xhigh, max` | `false` | Yes | Yes |

#### 1.2 Per-Endpoint ZDR Matrix, HQ Country, Structured Outputs & Pricing (`$/1M tokens`)

- **Anthropic ZDR-Eligible Models** (`supports_implicit_caching: false`; require `caching: 'auto'` or manual markers for cache reads; US/EU/AU/JP regional endpoints add **+10%** over global base rates):
  - **`anthropic/claude-sonnet-5.6`**: All 4 endpoints (`anthropic`, `bedrock`, `claudeaws`, `vertexAnthropic`) have `headquarters_country: "US"`, `has_zdr: true`, `has_audited_zdr: true`, `has_no_training: true`, `structured_outputs: true`, and omit `has_strict_audited_zdr`. Global pricing: **$2.00** prompt / **$10.00** completion / **$0.10** cache read / **$2.50** cache write. Regional US (`anthropic`, `bedrock`, `vertexAnthropic`; EU also on `bedrock`/`vertexAnthropic`; `claudeaws` exposes no `inference_regions`): **$2.20** prompt / **$11.00** completion / **$0.11** cache read / **$2.75** cache write.
  - **`anthropic/claude-opus-4.6`**: All 3 endpoints (`anthropic`, `bedrock`, `vertexAnthropic`) have `HQ: "US"`, `has_zdr: true`, `has_audited_zdr: true`, `has_no_training: true`, `structured_outputs: true`, no `has_strict_audited_zdr`. Global pricing: **$5.00** prompt / **$25.00** completion / **$0.50** cache read / **$6.25** cache write. Regional (`anthropic` `zone: us`; `bedrock` `zone: us`, `specific: eu/eu-central-1`; `vertexAnthropic` `specific: us/us-east5`, `eu/europe-west1`): **$5.50** prompt / **$27.50** completion / **$0.55** cache read / **$6.875** cache write.
  - **`anthropic/claude-haiku-5.5`**: All 4 endpoints (`anthropic`, `bedrock`, `claudeaws`, `vertexAnthropic`) have `HQ: "US"`, `has_zdr: true`, `has_audited_zdr: true`, `has_no_training: true`, `structured_outputs: true`, no `has_strict_audited_zdr`. Note `bedrock` caps `max_completion_tokens` at **64,000** vs 128,000 elsewhere. Tiered pricing (`<=100,001` / `>100,001` prompt tokens): Global **$0.10 -> $0.50** prompt / **$0.50 -> $2.50** completion / **$0.01 -> $0.05** cache read / **$0.125 -> $0.625** cache write. Regional US (`anthropic`, `bedrock` [also `eu/eu-central-1`, `au/ap-southeast-2`, `jp/ap-northeast-1`], `vertexAnthropic` [`us`, `eu`]; `claudeaws` has no `inference_regions`): **$0.11 -> $0.55** prompt / **$0.55 -> $2.75** completion / **$0.011 -> $0.055** cache read / **$0.1375 -> $0.6875** cache write.

- **OpenAI Models** (`supports_implicit_caching: true` and `explicit-caching` tag; Gateway `caching: 'auto'` inserts prompt-cache breakpoints on `openai`, `azure`, and `bedrock` for GPT-5.6+ per [Vercel Automatic Caching Docs](https://vercel.com/docs/ai-gateway/models-and-providers/automatic-caching)):
  - **`openai/gpt-6.1-sol`**:
    - `openai` (`HQ: "US"`): `has_zdr: true`, `has_audited_zdr: true`, `has_no_training: true`, `structured_outputs: true`, no `strict`. Global tiers (`<=272,001` / `>272,001`): **$2.00 -> $4.00** prompt / **$10.00 -> $15.00** completion / **$0.10 -> $0.20** cache read / **$2.50 -> $5.00** cache write. US/EU zone (+10%): **$2.20 -> $4.40** / **$11.00 -> $16.50** / **$0.11 -> $0.22** / **$2.75 -> $5.50** (also offers `service_tiers`: `flex` 0.5x, `priority` 2.0x, `ultrafast` 6.0x).
    - `azure` (`HQ: "US"`): `has_zdr: true`, `has_audited_zdr: true`, `has_no_training: true`, `structured_outputs: true`, same global pricing, **no `inference_regions` array**.
    - **`bedrock` (`HQ: "US"`)**: **`has_zdr: false`**, `has_audited_zdr` omitted, `has_no_training: true`. **Must be excluded** for ZDR/Audited ZDR.
  - **`openai/gpt-6-astra`**:
    - `openai` (`HQ: "US"`): `has_zdr: true`, `has_audited_zdr: true`, `has_no_training: true`, `structured_outputs: true`, no `strict`. Global tiers (`<=272,001` / `>272,001`): **$10.00 -> $20.00** prompt / **$50.00 -> $75.00** completion / **$1.00 -> $2.00** cache read / **$12.50 -> $25.00** cache write. US/EU zone (+10%): **$11.00 -> $22.00** / **$55.00 -> $82.50** / **$1.10 -> $2.20** / **$13.75 -> $27.50**.
    - `azure` (`HQ: "US"`): `has_zdr: true`, `has_audited_zdr: true`, `has_no_training: true`, `structured_outputs: true`, same global pricing, **no `inference_regions` array**.
    - **`bedrock` (`HQ: "US"`)**: **`has_zdr: false`**, `has_audited_zdr` omitted, **`structured_outputs: false`** (no `response_format`), no `file-input` tag. **Must be excluded.**

- **Cross-Family Open-Weight Models (Strict Audited ZDR Candidates, Text / Vision Only — NO Native PDF):**
  - **`moonshotai/kimi-k3.1-pro`** (18 endpoints in live catalog; `text+image -> text`, **no `file`/PDF**):
    - **Strict Audited ZDR (`has_zdr: true`, `has_audited_zdr: true`, `has_strict_audited_zdr: true`, `has_no_training: true`, `HQ: "US"`):**
      - `baseten`: 1,000,000 ctx / 262,144 max out, `structured_outputs: true`, **$2.00** prompt / **$10.00** completion / **$0.20** cache read, **no `inference_regions`**.
      - `modal`: 1,048,576 ctx / 1,048,576 max out, `structured_outputs: true`, **$2.00** prompt / **$10.00** completion / **$0.20** cache read, **no `inference_regions`**.
    - **Non-audited ZDR-only (`has_zdr: true`, NO `has_audited_zdr`):** `digitalocean` (`US`), `fireworks` (`US`, fp4), `moonshotai` (**`HQ: "CN"`**, explicit cache write `$2.00`), `morph` (`US`), `nebius` (`NL`, fp4), `parasail` (`US`), `particle` (`US`, `zone: us`, **NO `structured_outputs`**), `relace` (`US`), `runware` (`GB`), `togetherai` (`US`), `wafer` (`US`, `zone: us`).
    - **Non-ZDR (`has_zdr: false`):** `alibaba` (`CN`), `boundless` (`US`, `has_no_training: false`), `deepinfra` (`US`), `inference-net` (`US`, `has_no_training: false`), `pareto` (`US`).
  - **`deepseek/deepseek-v4-pro`** (6 endpoints; `text -> text` only — **no `image`, no `file`/PDF**):
    - `baseten` (`HQ: "US"`, `fp4`, 1,048,600 ctx/max out): **`has_zdr: true`**, **`has_audited_zdr: true`**, **`has_strict_audited_zdr: true`**, `has_no_training: true`, `inference_regions: [{scope: "zone", geo_region: "us"}]`, **$1.32** prompt / **$3.96** completion / **$0.132** cache read (identical in US zone) — **CAUTION: lacks `structured_outputs` and `response_format`!**
    - `azure` (`HQ: "US"`, 1,000,000 ctx / 128,000 max out): `has_zdr: true`, **`has_audited_zdr: true`** (no `strict`), `has_no_training: true`, **`structured_outputs: true`**, **$1.74** prompt / **$3.48** completion / **$0.145** cache read, no `inference_regions`.
    - `alibaba` (`HQ: "CN"`): `has_zdr: true` (NOT audited), `has_no_training: true`, `$0.66/$1.98/$0.066` + `peak_pricing` 2x (`0–840` UTC).
    - `deepinfra` (`US`, `fp8`, 65,536 ctx): `has_zdr: false`.
    - `deepseek` (`HQ: "CN"`): `has_zdr` omitted (no ZDR), `has_no_training` omitted, no `structured_outputs`, 2x peak multiplier.
    - `novita` (`HQ: "CN"`, `fp8`): **`has_no_training: false`**, `has_zdr` omitted.

- **Blocked `has_zdr=false` Models (`anthropic`, `bedrock`, `vertexAnthropic`):**
  - **`anthropic/claude-opus-5.6`**: `has_zdr: false`, `has_no_training: true`, global **$4.00 / $20.00 / $0.20 read / $5.00 write** (+10% regional).
  - **`anthropic/claude-fable-5.2`**: `has_zdr: false`, `has_no_training: true`, global **$8.00 / $40.00 / $0.20 read / $10.00 write** (+10% regional). Explicitly non-ZDR across all providers (Anthropic retains prompts and completions for **30 days** for cumulative misuse detection per [Vercel ZDR Docs](https://vercel.com/docs/ai-gateway/security-and-compliance/zdr) and [Audited ZDR Docs](https://vercel.com/docs/ai-gateway/security-and-compliance/audited-zdr)).

---

### 2. Fail-Closed Vercel AI Gateway & Logfire Privacy Configuration

#### 2.1 Audited ZDR vs. Per-Request ZDR Mechanics

Per [Vercel AI Gateway Audited ZDR Docs](https://vercel.com/docs/ai-gateway/security-and-compliance/audited-zdr), [ZDR Docs](https://vercel.com/docs/ai-gateway/security-and-compliance/zdr), [Disallow Prompt Training Docs](https://vercel.com/docs/ai-gateway/security-and-compliance/disallow-prompt-training), [Regional Inference Docs](https://vercel.com/docs/ai-gateway/security-and-compliance/regional-inference), [Regional Hosting Docs](https://vercel.com/docs/ai-gateway/security-and-compliance/regional-hosting), and [Provider Filtering Docs](https://vercel.com/docs/ai-gateway/models-and-providers/provider-filtering-and-ordering):

- **Team-Wide Restrictions Are Mandatory for Audited ZDR:** Audited ZDR (`Standard` or `Strict`) has **no per-request option** and must be enabled in **AI Gateway Settings -> Restrictions** (`pol_*` team access policy). Enabling Audited ZDR enforces regular ZDR plus rejects private models, non-ZDR/unaudited gateway tools (`web_search`, `web_fetch` -> HTTP `400 invalid_request_error`), asynchronous batches, async video jobs, stored files, and non-allowlisted provider-run tools (`Strict` blocks *all* provider-run tools on Vercel keys). Ordinary **caller-executed function tools** remain allowed in both modes.
- **Provider Carve-Outs Even Under Standard Audited ZDR:** Vercel's Audited ZDR provider table documents that `anthropic` / `claudeaws` ZDR excludes code execution, programmatic tool calling, MCP connector, Agent Skills, and dynamic web search/fetch filtering (container data up to 30 days), and `openai` scans image/file inputs for CSAM and retains flagged images for manual review while excluding image/transcription/realtime/embedding/speech models.
- **Per-Request Fail-Closed Guardrails (`providerOptions.gateway`):** Even with team-wide Audited ZDR on, requests should still pass:
  - `zeroDataRetention: True` (acts as OR with team-wide ZDR; guarantees zero-retention filtering if a dev/staging token lacks team-wide settings, and logs `enabledZeroDataRetention: true` + `routing.skippedProviderAttempts` with reasons `zdr_not_supported`, `zdr_not_attested`, or `zdr_ineligible_model`).
  - `disallowPromptTraining: True` (separate control from ZDR; filters Vercel keys to `has_no_training: true` providers, failing HTTP `400` if none exist; note BYOK keys follow your own provider contract).
  - `inferenceRegion: {"scope": "zone", "geoRegion": "us"}` (fails closed rather than routing outside US; note **providers without matching `inference_regions`**, such as `azure` on OpenAI/DeepSeek or `baseten`/`modal` on Kimi, will be dropped if strict US-zone pinning is active!).
  - `only: [...]` (hard allowlist — fails instead of falling back outside the list, unlike `order`).
  - **Zero non-ZDR fallback:** Do **not** set `providerOptions.gateway.models` to non-ZDR models (e.g., never fall back to `claude-opus-5.6` or `claude-fable-5.2`) and do not attach provider-run search/code-exec tools.
  - **BYOK Warning:** ZDR/Audited ZDR **skips unmarked BYOK keys** by default (`zdr_not_attested`). A BYOK key marked ZDR is honored under Audited ZDR *only* on endpoints qualifying for your mode (e.g., `baseten`/`modal` under Strict). Turn off **Fallback to Vercel Keys** if strict key isolation is required.
  - **Regional Hosting vs. Inference Pinning:** `inferenceRegion` controls only where the upstream provider runs inference/stores transient data; to force Vercel AI Gateway itself to receive and decrypt requests inside the US, set team-wide **Regions = United States (US)** (fails non-US endpoints with HTTP `403`, adds **5% of inference cost** regional hosting charge plus **$0.10/1k** team-wide pinning surcharge) and point the client at `https://us.ai-gateway.vercel.sh/v1`.

#### 2.2 Fail-Closed Pydantic AI `VercelProvider` + `Logfire` Pattern

Per [Pydantic AI Compatible APIs (`VercelProvider`)](https://pydantic.dev/docs/ai/models/compatible-apis/#vercel-ai-gateway), [`pydantic_ai.providers`](https://pydantic.dev/docs/ai/api/pydantic-ai/providers/), [`ModelSettings.extra_body`](https://pydantic.dev/docs/ai/api/pydantic-ai/settings/#pydantic_ai.settings.ModelSettings), [`InstrumentationSettings`](https://pydantic.dev/docs/ai/api/models/instrumented/#pydantic_ai.models.instrumented.InstrumentationSettings), and [Pydantic AI Logfire Integration](https://pydantic.dev/docs/ai/integrations/logfire/):

```python
import os
from openai import AsyncOpenAI
from pydantic_ai import Agent, InstrumentationSettings, ModelSettings
from pydantic_ai.capabilities import Instrumentation
from pydantic_ai.models.openai import OpenAIChatModel
from pydantic_ai.providers.vercel import VercelProvider

# Synthetic example only — never hardcode secrets or tenant PII
client = AsyncOpenAI(
    api_key=os.environ["VERCEL_AI_GATEWAY_API_KEY"],
    base_url="https://us.ai-gateway.vercel.sh/v1",  # US regional hosting endpoint
    default_headers={"x-session-affinity": "patent-run-opaque-id"},  # cache locality, no PII
)
provider = VercelProvider(openai_client=client)

# Standard Audited ZDR + US-zone pinned drafting model (Anthropic US endpoints)
draft_settings = ModelSettings(
    extra_body={
        "providerOptions": {
            "gateway": {
                "zeroDataRetention": True,
                "disallowPromptTraining": True,
                "inferenceRegion": {"scope": "zone", "geoRegion": "us"},
                "only": ["anthropic", "bedrock", "vertexAnthropic"],
                "order": ["anthropic", "vertexAnthropic", "bedrock"],
                "caching": "auto",
                "sessionAffinity": True,
                # Omit `models` so no fallback to claude-opus-5.6 / claude-fable-5.2 occurs
            }
        }
    }
)

# Cross-family US-pinned ZDR judge (excludes non-ZDR `bedrock` explicitly)
judge_settings = ModelSettings(
    temperature=0.0,
    extra_body={
        "providerOptions": {
            "gateway": {
                "zeroDataRetention": True,
                "disallowPromptTraining": True,
                "inferenceRegion": {"scope": "zone", "geoRegion": "us"},
                "only": ["openai"],  # azure has no inference_regions metadata; bedrock has has_zdr=False
                "caching": "auto",
            }
        }
    },
)

privacy_telemetry = InstrumentationSettings(
    include_content=False,
    include_binary_content=False,
    include_model_request_parameters=False,
)

agent = Agent(
    OpenAIChatModel("anthropic/claude-sonnet-5.6", provider=provider, settings=draft_settings),
    capabilities=[Instrumentation(settings=privacy_telemetry)],
)
```

**Verified Logfire / OTel Privacy Semantics & Residual Leakage Surfaces (`pydantic_ai.models.instrumented` + Logfire Docs):**
- `include_content=False`: Drops user prompts, model completions, tool call arguments/results, workspace `file.path` and `process.command_args`/`command_line`, and strips exception messages/stack traces down to `error.type` (including online evaluation explanations/failure messages and `TrajectoryJudge` transcripts). Keeps `pydantic_ai.provider.request_id` (from `x-request-id` / `request-id` headers) for provider incident triage.
- `include_binary_content=False`: Drops inline binary data from prompts, responses, tool returns, outputs, and deferral metadata while keeping media types. **Also suppresses internal content logging on capability sub-runs** (such as `TrajectoryJudge`), because their prompt can serialize text transcripts containing structure-embedded data. **CRITICAL GOTCHA:** Binary scanning covers `dict`, `list`, `ToolReturn`, and `ToolReturnPart`, **NOT custom user Pydantic `BaseModel` or `dataclass` fields**—a `BinaryContent` attribute on a custom return model is still recorded in full!
- `include_model_request_parameters=False`: Drops the large `model_request_parameters` span attribute (which would otherwise serialize output configuration, tool `metadata`, and schemas).
- **Still emitted even when all three flags are `False`:**
  1. `gen_ai.tool.definitions` (tool name, description, and JSON parameters) is **always** emitted regardless of `include_model_request_parameters=False` — keep invention details out of tool descriptions/enum literals.
  2. `pydantic_ai.instructions` (instruction function names / capability IDs — though not instruction text).
  3. `span_metadata_keys` and custom user spans are recorded regardless of `include_content=False` — only list non-sensitive opaque IDs (`matter_uuid`, never titles/inventors).
  4. `extra_headers`, `extra_body`, native-tool credentials, and URL-derived identifiers can reach traces if credentials/PII are placed there.
  5. `logfire.instrument_httpx(capture_all=True)` captures raw HTTP request/response bodies and **bypasses** `InstrumentationSettings` entirely.

---

### 3. Cross-Family `Pydantic Evals` + `UsageLimits` + Monetization Patent Rubric

#### 3.1 Judge Mechanics & Anti-Gaming Controls (`Pydantic Evals` + `pydantic_ai_harness`)

Per [Pydantic Evals Built-In Evaluators](https://pydantic.dev/docs/ai/evals/evaluators/built-in/), [LLMJudge Guide](https://pydantic.dev/docs/ai/evals/evaluators/llm-judge/), [TrajectoryJudge Docs](https://pydantic.dev/docs/ai/harness/trajectory-judge/), and [`UsageLimits` Reference](https://pydantic.dev/docs/ai/api/usage/):

| Mechanism | Verified Behavior | Role in Patent Evaluation & Anti-Gaming |
| :--- | :--- | :--- |
| **Deterministic Evaluators** (`IsInstance`, `Contains`, `MaxToolCalls`, `MaxModelRequests`, `TrajectoryMatch`) | Microsecond execution, zero token cost. `ToolCorrectness` / `ArgumentCorrectness` inspect `ToolCall` trajectories. | Fail fast on missing claim categories, forbidden disclosure leaks, empty prior-art citations, or missing tool-grounded checks before spending judge tokens. |
| **`StructuredJudge`** (`pydantic_evals.evaluators`) | Evaluates a single typed question, `dict[str, str]` rubric assertions, or a Pydantic `BaseModel`/`TypedDict`/dataclass in **one** model call (`bool` -> assertion, `int`/`float` -> score, `str`/`Literal`/str-`Enum` -> label). Supports cross-family `model` + `model_settings`. | Cheap parallel gate for categorical/numeric dimensions (e.g., `detectability_surface`, `divided_infringement_risk`, `literal_basis_violations: int`). **Caveats:** scoring multiple dimensions together can shift answers vs single-rubric judges; one `EvaluatorFailure` drops *all* measures in the model; produces **no written `reason`** (use decision-model confidence if needed). |
| **`LLMJudge`** (`pydantic_evals.evaluators`) | Single-rubric judge returning assertion and/or float `[0.0, 1.0]` score + prose `reason` when `include_reason=True`. Supports `model`, `model_settings=ModelSettings(temperature=0.0)`, `include_input`, `include_expected_output`. | Best for auditable monetization-gate dimensions needing `reason` evidence trails (e.g., §101/§3(k) technical-effect rationale, §112/§10(4) enablement gap explanation, Art. 123(2) added-matter audit). Mitigate length/style bias with multi-family judges (e.g., Anthropic drafter judged by `openai/gpt-6.1-sol` + `moonshotai/kimi-k3.1-pro`). |
| **`TrajectoryJudge`** (`pydantic_ai_harness.trajectory_judge`) | Registered `after_model_request` capability hook firing every `every` model requests over a sliding transcript `window` (~4 chars/token, default `20,000`). Uses a dedicated `model` and yields `AllGood` or `Steer(message=...)` injected into the user channel with authority `'none'`. | Real-time anti-drift/anti-gaming guard: redirects drafting loops that copy abstract claim jargon instead of concrete embodiment anchors, or invent unsupported embodiments. **Important limits:** claims `1` request from the agent's shared `UsageLimits` (skips tick if budget exhausted or prior judge call still in flight); `Steer` is advisory and ignored if request budget hits cap. |
| **`UsageLimits`** (`pydantic_ai.usage`) | Enforces `request_limit` (defaults to **`50`**), `tool_calls_limit`, `input_tokens_limit`, `output_tokens_limit`, `total_tokens_limit`, `per_request_input_tokens_limit`, `cost_limit` (`Decimal` USD via `genai-prices`), and `count_tokens_before_request`. Raises `UsageLimitExceeded`. | Hard stopping boundary against retry loops/context bloat: e.g., `UsageLimits(request_limit=16, tool_calls_limit=24, total_tokens_limit=450_000, per_request_input_tokens_limit=140_000, cost_limit=Decimal("2.50"))`. **Gotchas:** (1) `cost_limit` and token limits are checked **after** the API response returns (so one overrun request still completes and bills unless `per_request_input_tokens_limit` + `count_tokens_before_request=True` are set); (2) `count_tokens_before_request` supports native Anthropic, Google, Bedrock Converse, and OpenAI Responses—Gateway Chat Completions models need `per_request_input_tokens_limit` verification; (3) `genai-prices` rates may lag Gateway zone-pinning +10% surcharges and custom models (`gpt-6-*`), so treat `cost_limit` as a safety fuse alongside Vercel Gateway billing caps. |

#### 3.2 Monetization-Grade Patent Rubric Dimensions (Primary Legal Grounding)

Each rubric axis maps directly to binding statutory/examination tests and separates structural gating (`StructuredJudge` / deterministic checks) from reasoned adversarial audit (`LLMJudge` across a different model family with access to the *original technical disclosure*, never just the AI draft):

1. **Commercial Claim Detectability vs. Hidden Server Black-Box & Divided Infringement:**
   - **Legal Standard:** Direct patent infringement under **[35 U.S.C. § 271(a)](https://www.law.cornell.edu/uscode/text/35/271)** requires every step of a method claim to be performed by or attributable to a single entity within the United States. Under **[Akamai Technologies, Inc. v. Limelight Networks, Inc. (Fed. Cir. en banc, Appeal No. 2009-1372, Aug. 11, 2015 slip op.)](https://www.cafc.uscourts.gov/opinions-orders/9-1372.opinion.8-11-2015.1.pdf)**, third-party steps are attributed to an accused entity only when it **(a) directs or controls** another (agency/contract, or **conditions participation/receipt of a benefit** upon performing the step **and establishes the manner or timing** of performance) or **(b) forms a joint enterprise** (express/implied agreement, common purpose, community of pecuniary interest, equal right of voice/control).
   - **Rubric Design:**
     - `StructuredJudge` fields: `detectability_surface: Literal["wire_api_observable", "client_ui_binary", "mixed", "server_blackbox"]`, `single_actor_clean: bool`, `divided_actors_count: int`.
     - `LLMJudge` audit (`include_reason=True`): Flags any independent claim whose distinguishing limitations execute solely inside opaque server/datacenter logic without an observable external artifact (API payload/schema, timing/telemetry signature, wire protocol state, client artifact, cryptographic/packet property), and checks whether claims split client, intermediary, and server actors without single-entity unilateral framing (system/server perspective, client-device perspective, or contractual/UI conditioning proof per *Akamai*).

2. **Subject-Matter Eligibility Survival (`US § 101` & `India § 3(k)`):**
   - **Legal Standard (US):** **[35 U.S.C. § 101](https://www.law.cornell.edu/uscode/text/35/101)** + **[USPTO MPEP § 2106](https://www.uspto.gov/web/offices/pac/mpep/s2106.html)** (*Alice Corp. v. CLS Bank* / *Mayo* two-part framework): Step 1 (four statutory categories); Step 2A Prong One (whether the claim recites a judicial exception—abstract idea, mathematical concept, method of organizing human activity, mental process); Step 2A Prong Two (whether additional elements integrate any exception into a **practical application**, such as a concrete technological improvement); Step 2B (whether the claim as a whole adds **significantly more** / inventive concept beyond well-understood, routine, conventional computer execution).
   - **Legal Standard (India):** **[Section 3(k) of the Patents Act, 1970](https://ipindia.gov.in/acts/patent-act-1970)** excludes *"a mathematical or business method or a computer programme per se or algorithms."* Under **[Ferid Allani v. Union of India (Delhi HC, W.P.(C) 7/2014, Dec. 12, 2019, 2019:DHC:6944)](https://ipindia.gov.in/storage/uploads/media/2.%20Ferid%20Allani%20v.%20Union%20of%20India%2C%202019%2C%20M%20Pratibha.pdf)**, **[Microsoft Technology Licensing v. Controller of Patents (Delhi HC, 2023:DHC:3342, May 15, 2023)](https://ipindia.gov.in/storage/uploads/media/5.%20Microsoft%20Technology%20Licensing%20v.%20Controller-.A.(COMM.IPD-PAT)%2029_2022.pdf)**, and the **[IPO CRI Guidelines 2025](https://ipindia.gov.in/frontend/pdf/patents/guidelines/GUIDELINES%20FOR%20EXAMINATION%20OF%20COMPUTER%20RELATED%20INVENTIONS%20(CRIs)%20-%202025.pdf)** (§ 4.4.2, § 4.5), examiners judge **substance over form**: a computer-implemented invention is not excluded *per se* when it demonstrates a **technical effect** (e.g., higher speed, reduced disk access, more economical memory use, improved compression/security/radio reception) or **technical contribution / technical advancement** solving a technical problem beyond generic automation.
   - **Rubric Design:** Cross-family `LLMJudge` scores whether claims tie algorithmic operations to measurable technical system improvements (memory/latency/hardware/network state/control) backed by specification metrics rather than generic "processor + memory" wrappers or business/mental decision rules.

3. **Enablement & Sufficiency of Disclosure (`US § 112(a)` & `India § 10(4)`):**
   - **Legal Standard (US):** **[35 U.S.C. § 112(a)](https://www.law.cornell.edu/uscode/text/35/112)** + **[USPTO MPEP § 2164](https://www.uspto.gov/web/offices/pac/mpep/s2164.html)** require written description *and* enablement so a person of ordinary skill in the art can make and use the **full scope** of the claimed invention without **undue experimentation** (*In re Wands*; *Amgen Inc. v. Sanofi*, 598 U.S. 594 (2023) — functional genus claiming requires corresponding structural/mechanistic guidance rather than a trial-and-error roadmap).
   - **Legal Standard (India):** **Section 10(4)(a)-(b) of the Patents Act, 1970** (quoted in **[IPO CRI Guidelines 2025 § 4.4](https://ipindia.gov.in/frontend/pdf/patents/guidelines/GUIDELINES%20FOR%20EXAMINATION%20OF%20COMPUTER%20RELATED%20INVENTIONS%20(CRIs)%20-%202025.pdf)**) requires the complete specification to *(a)* *"fully and particularly describe the invention and its operation or use and the method by which it is to be performed"* ("What" — sequence of steps, flowcharts, component connectivity, intermediate steps/outputs) and *(b)* *"disclose the best method of performing the invention"* ("How" — concrete implementation rather than extrapolating a problem statement or prospective use case).
   - **Rubric Design:** Adversarial `LLMJudge` verifies every functional term in independent claims ("optimizing", "dynamically adjusting", "classifying") maps to concrete algorithms, data structures, thresholds, control flows, and at least one worked embodiment without black-box gaps or "undue experimentation."

4. **Anti-Parroting Calibrated Against EPO Art. 123(2) EPC ("Gold Standard"):**
   - **Legal Standard (EPO):** **[Article 123(2) EPC](https://www.epo.org/en/legal/epc/2020/a123.html)** prohibits extending subject-matter beyond the application as filed. Under **[Enlarged Board of Appeal G 2/10 (OJ EPO 2012, 376)](https://www.epo.org/en/legal/official-journal/2012/06/p376)** (affirming G 3/89 and G 11/91) and **[EPO Guidelines for Examination H-IV, 2.2 (2026)](https://www.epo.org/en/legal/guidelines-epc/2026/h_iv_2_2.html)**, the **"gold standard"** allows only what the skilled person can **derive directly and unambiguously, using common general knowledge**, from the application as filed—**avoiding obvious extrapolation ("rendered obvious" != implicitly disclosed)**, **artificial/semantic constructions** (T 99/13), or **intermediate generalizations** that single out isolated features outside their disclosed technical context. Literal identity is *not* required (T 667/08), so substantive technical equivalence passes whereas unsupported claim-language invention fails.
   - **Rubric Design (Dual-Anchor Anti-Parroting):**
     - *Anti-Added-Matter Check (EPO Gold Standard):* Judge receives **(input disclosure + generated specification/claims)** and lists every claim limitation or spec embodiment *not* directly and unambiguously derivable from the input disclosure (`ungrounded_limitations_count` hard-fails at `> 0` unless explicitly flagged as `[PROPOSED_EMBODIMENT_REQUIRING_INVENTOR_SIGN_OFF]`).
     - *Anti-Parroting Check:* Penalizes drafts that merely repeat claim phrasing verbatim in the specification ("wherein the module performs X by executing a step for X") without underlying technical mechanism, structural connectivity, or alternative parameters.

#### 3.3 Realistic COGS per Patent (Verified Live Rates)

Calculations use exact live per-token US-zone rates (including +10% regional pricing) or Strict-Audited global rates, plus team-wide Audited ZDR (`$0.10 / 1,000` requests) and team-wide regional pinning (`$0.10 / 1,000` requests). *(If team-wide Regional Hosting on `https://us.ai-gateway.vercel.sh/v1` is active, add **5% of inference cost**.)*

1. **Scenario A — Lean Standard Audited ZDR + US Pinning (Recommended Monetization Default): `$0.9042 / patent`** *(or `~$0.949` with 5% Regional Hosting)*
   - Stage 1 (PDF/Figure OCR & triage, `claude-haiku-5.5` US `<=100k`: 40k in @ `$0.11/M`, 4k out @ `$0.55/M`): **`$0.0066`**
   - Stage 2 (6-turn drafting loop, `claude-sonnet-5.6` US with `caching: "auto"`: 40k cache write @ `$2.75/M`, 35k uncached in @ `$2.20/M`, 300k cache read @ `$0.11/M`, 24k out @ `$11.00/M`): **`$0.4840`** *(vs. `$1.0890` uncached)*
   - Stage 3 (3 live `TrajectoryJudge` checks, `claude-haiku-5.5` US: 60k in, 1.5k out): **`$0.0074`**
   - Stage 4a (Cross-family `StructuredJudge` + `LLMJudge` suite, `openai/gpt-6.1-sol` US `<=272k` with `only: ["openai"]`: 50k cache write @ `$2.75/M`, 10k uncached in @ `$2.20/M`, 150k cache read @ `$0.11/M`, 8k out @ `$11.00/M`): **`$0.2640`** *(vs. `$0.5500` uncached)*
   - Stage 4b (3rd-family Art. 123(2) / anti-parroting audit on `moonshotai/kimi-k3.1-pro` Strict `baseten` global: 45k in @ `$2.00/M`, 45k cache read @ `$0.20/M`, 4k out @ `$10.00/M`): **`$0.1390`**
   - Team-wide ZDR + Region Pinning surcharges (~16 billed requests x `$0.0002`): **`$0.0032`**
   - **Cache Savings:** Without `caching: "auto"`, Scenario A rises to **`$1.7952`** (**49.6%** saved via prompt caching).

2. **Scenario B — Heavy Frontier High-Assurance (`Opus-4.6` + `GPT-6-Astra`): `$4.8230 / patent`** *(or `~$5.064` with 5% Regional Hosting)*
   - `claude-sonnet-5.6` US triage (60k in, 6k out): `$0.1980` + `claude-opus-4.6` US multi-turn drafting (60k cw, 45k uncached in, 400k cr, 40k out): `$1.9800` + `gpt-6.1-sol` US `TrajectoryJudge` (120k in, 3k out): `$0.2970` + `gpt-6-astra` US cross-family judge suite (60k cw, 40k in, 180k cr, 16k out): `$2.3430` + fees (~25 reqs): `$0.0050`.

3. **Scenario C — Strict Audited ZDR Only (`Baseten`/`Modal` Open-Weights Only): `$0.8867 / patent`**
   - Uses `moonshotai/kimi-k3.1-pro` (`baseten`/`modal`, `$2/$10/$0.20`) for text/vision + structured outputs and `deepseek/deepseek-v4-pro` (`baseten`, `$1.32/$3.96/$0.132`) for unstructured `TrajectoryJudge`/prose checks. **Requires pre-rasterizing PDFs locally into images/text** (no native `file` modality) and **loses US-zone pinning on `kimi-k3.1-pro`** (`baseten`/`modal` omit `inference_regions` metadata).

---

## Risks, Gotchas & Verification Checks

1. **Strict Audited ZDR Eliminates All Anthropic & OpenAI Models:** Turning on **Strict** Audited ZDR in team settings immediately returns HTTP `400 no_zdr_providers_available` for `claude-sonnet-5.6`, `claude-opus-4.6`, `claude-haiku-5.5`, `gpt-6.1-sol`, and `gpt-6-astra`. Confirm legal/CISO sign-off between **Standard Audited ZDR** (frontier US models allowed via Vercel ZDR contracts) vs. **Strict Audited ZDR** (`baseten`/`modal` only) before toggling Strict in production.
2. **US Pinning vs. Provider Coverage Collision:** `azure` (on `gpt-6.1-sol`, `gpt-6-astra`, `deepseek-v4-pro`), `claudeaws` (on Claude), and `baseten`/`modal` (on `kimi-k3.1-pro`) publish **no `inference_regions`** entries in `get_ai_gateway_model`. When `inferenceRegion: {"scope": "zone", "geoRegion": "us"}` (or team-wide US pinning) is active, AI Gateway drops providers that cannot serve `us`. Verify live `GET /v1/models?include_availability` with your actual team policy before deploying `only` lists.
3. **OpenAI `bedrock` Has `has_zdr: false` & `gpt-6-astra` `bedrock` Lacks `structured_outputs`:** Never route `gpt-6.1-sol` or `gpt-6-astra` without `zeroDataRetention: true` / `only: ["openai", "azure"]` (or `["openai"]` when US-pinned).
4. **DeepSeek-V4-Pro Baseten Has No `structured_outputs` & Kimi `particle` Has No `structured_outputs`:** Do not assign `StructuredJudge` to `deepseek/deepseek-v4-pro` on `baseten` (fails schema enforcement) or `kimi-k3.1-pro` on `particle`; route `deepseek-v4-pro` structured judges to `azure` (Standard mode only) or use `kimi-k3.1-pro` on `baseten`/`modal` / `gpt-6.1-sol` on `openai`.
5. **Claude Tier Thresholds (`100k`) & GPT-6 Tier Thresholds (`272k`) Spike 2x–5x:** `claude-haiku-5.5` jumps **5x** above `100,001` prompt tokens (`$0.11 -> $0.55` in, `$0.55 -> $2.75` out in US); `gpt-6.1-sol` and `gpt-6-astra` jump **1.5x–2x** above `272,001` prompt tokens. Enforce `UsageLimits(per_request_input_tokens_limit=...)` and compaction below those cliffs.
6. **Logfire Redaction Blind Spots:** Assert in automated tests that (a) `InstrumentationSettings(include_content=False, include_binary_content=False, include_model_request_parameters=False)` is applied globally via `Agent.instrument_all(...)` *and* on every sub-agent/eval runner, (b) no tool returns a `BinaryContent` inside a custom Pydantic `BaseModel`/`dataclass`, (c) `logfire.instrument_httpx` never sets `capture_all=True`, and (d) tool names/descriptions/schemas and `span_metadata_keys` contain zero confidential invention terms.
7. **Live Smoke-Test Checklist (Non-Confidential Synthetic Prompt):**
   - Query `GET https://ai-gateway.vercel.sh/v1/models?include_availability` with team key and verify `claude-opus-5.6` / `claude-fable-5.2` show unavailable while `claude-sonnet-5.6` / `gpt-6.1-sol` show available.
   - Assert a synthetic request to `anthropic/claude-fable-5.2` with `zeroDataRetention: True` returns HTTP `400` `no_zdr_providers_available` and never falls back.
   - Inspect response `providerMetadata.gateway` for `enabledZeroDataRetention: true`, `routing.finalProvider` in allowlist, US `routing` region, and `cache_read_tokens > 0` on turn 2 with `caching: "auto"`.
   - Inspect exported Logfire spans from the synthetic run to verify absence of prompt/completion text, binary blobs, and `model_request_parameters`.

---

## Primary Sources

- Live Vercel AI Gateway Catalog MCP (`get_ai_gateway_model`, queried for `anthropic/claude-sonnet-5.6`, `anthropic/claude-opus-4.6`, `anthropic/claude-haiku-5.5`, `openai/gpt-6.1-sol`, `openai/gpt-6-astra`, `moonshotai/kimi-k3.1-pro`, `deepseek/deepseek-v4-pro`, `anthropic/claude-opus-5.6`, and `anthropic/claude-fable-5.2`)
- https://vercel.com/docs/ai-gateway/security-and-compliance/audited-zdr — Vercel AI Gateway Audited Zero Data Retention (ZDR) (Standard vs. Strict modes, audited providers `Baseten`/`Modal`, tool restrictions, refusal envelopes, pricing)
- https://vercel.com/docs/ai-gateway/security-and-compliance/zdr — Vercel AI Gateway Zero Data Retention (ZDR) (`zeroDataRetention`, BYOK attestation, `routing.skippedProviderAttempts`, ZDR provider policy table)
- https://vercel.com/docs/ai-gateway/security-and-compliance/disallow-prompt-training — Vercel AI Gateway Disallow Prompt Training (`disallowPromptTraining`, BYOK caveats)
- https://vercel.com/docs/ai-gateway/security-and-compliance/regional-inference — Vercel AI Gateway Regional Inference (`inferenceRegion`, team-wide vs. per-request pinning, `+10%` regional pricing)
- https://vercel.com/docs/ai-gateway/security-and-compliance/regional-hosting — Vercel AI Gateway Regional Hosting (`https://us.ai-gateway.vercel.sh`, `403` enforcement, 5% surcharge)
- https://vercel.com/docs/ai-gateway/models-and-providers/provider-filtering-and-ordering — Vercel AI Gateway Provider Filtering, Ordering, and Sorting (`only`, `order`, `sessionAffinity`, `providerMetadata.gateway`)
- https://vercel.com/docs/ai-gateway/models-and-providers/automatic-caching — Vercel AI Gateway Caching (`caching: 'auto'`, `cache_ttl`, `x-session-affinity`, break-even)
- https://vercel.com/docs/ai-gateway/models-and-providers/model-fallbacks — Vercel AI Gateway Model Fallbacks (`providerOptions.gateway.models`)
- https://pydantic.dev/docs/ai/models/compatible-apis/#vercel-ai-gateway — Pydantic AI `VercelProvider` configuration
- https://pydantic.dev/docs/ai/api/pydantic-ai/providers/ — `pydantic_ai.providers.VercelProvider` API reference
- https://pydantic.dev/docs/ai/api/pydantic-ai/settings/ — `ModelSettings.extra_body` API reference
- https://pydantic.dev/docs/ai/api/models/instrumented/ — `InstrumentationSettings` API reference (`include_content`, `include_binary_content`, `include_model_request_parameters`, redaction boundaries)
- https://pydantic.dev/docs/ai/integrations/logfire/ — Pydantic Logfire debugging & privacy redaction guide
- https://pydantic.dev/docs/ai/evals/evaluators/built-in/ — Pydantic Evals built-in evaluators (`StructuredJudge`, `LLMJudge`, deterministic checks)
- https://pydantic.dev/docs/ai/evals/evaluators/llm-judge/ — Pydantic Evals `LLMJudge` limitations & calibration guide
- https://pydantic.dev/docs/ai/harness/trajectory-judge/ — `pydantic_ai_harness.trajectory_judge.TrajectoryJudge` reference
- https://pydantic.dev/docs/ai/api/usage/ — `pydantic_ai.usage.UsageLimits` API reference
- https://www.law.cornell.edu/uscode/text/35/101 — 35 U.S.C. § 101 (Patent subject-matter eligibility)
- https://www.law.cornell.edu/uscode/text/35/112 — 35 U.S.C. § 112 (Specification, written description, enablement, definiteness)
- https://www.law.cornell.edu/uscode/text/35/271 — 35 U.S.C. § 271 (Direct & divided infringement)
- https://www.cafc.uscourts.gov/opinions-orders/9-1372.opinion.8-11-2015.1.pdf — *Akamai Technologies, Inc. v. Limelight Networks, Inc.*, Appeal No. 2009-1372 (Fed. Cir. en banc, Aug. 11, 2015)
- https://www.uspto.gov/web/offices/pac/mpep/s2106.html — USPTO MPEP § 2106 (Patent Subject Matter Eligibility / *Alice-Mayo*)
- https://www.uspto.gov/web/offices/pac/mpep/s2164.html — USPTO MPEP § 2164 (The Enablement Requirement / *In re Wands* / *Amgen v. Sanofi*)
- https://ipindia.gov.in/acts/patent-act-1970 — The Patents Act, 1970 (India, Sections 3(k) & 10(4))
- https://ipindia.gov.in/frontend/pdf/patents/guidelines/GUIDELINES%20FOR%20EXAMINATION%20OF%20COMPUTER%20RELATED%20INVENTIONS%20(CRIs)%20-%202025.pdf — Office of CGPDTM (India) Guidelines for Examination of Computer Related Inventions (CRIs), 2025
- https://ipindia.gov.in/storage/uploads/media/2.%20Ferid%20Allani%20v.%20Union%20of%20India%2C%202019%2C%20M%20Pratibha.pdf — *Ferid Allani v. Union of India*, W.P.(C) 7/2014 (Delhi HC, Dec. 12, 2019, `2019:DHC:6944`)
- https://ipindia.gov.in/storage/uploads/media/5.%20Microsoft%20Technology%20Licensing%20v.%20Controller-.A.(COMM.IPD-PAT)%2029_2022.pdf — *Microsoft Technology Licensing v. Controller of Patents*, C.A.(COMM.IPD-PAT) 29/2022 (Delhi HC, May 15, 2023, `2023:DHC:3342`)
- https://www.epo.org/en/legal/epc/2020/a123.html — European Patent Convention (EPC) Article 123(2)
- https://www.epo.org/en/legal/official-journal/2012/06/p376 — EPO Enlarged Board of Appeal Decision G 2/10 (OJ EPO 2012, 376)
- https://www.epo.org/en/legal/guidelines-epc/2026/h_iv_2_2.html — EPO Guidelines for Examination H-IV, 2.2 (2026)
