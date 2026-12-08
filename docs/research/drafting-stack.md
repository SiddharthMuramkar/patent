# Drafting stack: local CLI + one OpenRouter endpoint

Public documentation verified 2026-12-08. This is an implementation recommendation, not approval of a model, endpoint, account, or data transfer. No live inference or credentials used.

## Minimal stack

- **Python 3.11+, Pydantic v2, `pydantic-ai-slim[openrouter]`, `python-docx`.** Use stdlib CLI/files and a lockfile. The exact extra is `openrouter`; it supplies the `openai` SDK, not a separate OpenRouter SDK. Declare Pydantic directly because the app imports it. No web framework, database, graph, model tools, or telemetry required for the CLI. [Pydantic AI installation](https://pydantic.dev/docs/ai/install/#slim-install), [OpenRouter adapter](https://pydantic.dev/docs/ai/models/openrouter/#install), [python-docx API](https://python-docx.readthedocs.io/en/latest/api/document.html).
- **Code calls the model once per plan or slot, plus at most one validation retry.** Use `NativeOutput(Outline, strict=True)` and `NativeOutput(DraftBlock, strict=True)` with small Pydantic object schemas, forbidden extra fields and no free-text result. An outline proposes topics and IDs, not slot order outside Detailed Description. A block echoes the expected slot and carries sourced paragraphs with typed references or inventor questions. Use `@agent.output_validator` with local run context to reject wrong slot/unknown IDs or an invalid paragraph/question combination via `ModelRetry`; an actual inventor question is valid output, not a retry. Set `Agent(retries={"output": 1})` and `UsageLimits(request_limit=2)` per run. Set SDK `max_retries=0` in model settings; the usage limit alone does not count transport retries. On exhaustion or a provider failure, record the affected slot in `review.json` and preserve accepted blocks for resume. Never log raw validation input or HTTP bodies. [Native output](https://pydantic.dev/docs/ai/core-concepts/output/#native-output), [output validators](https://pydantic.dev/docs/ai/core-concepts/output/#output-validator-functions), [retry layers](https://pydantic.dev/docs/ai/core-concepts/retries/).
- **Render locally from accepted data.** Code inserts the fixed headings, paragraph numbers and resolved labels; copies claims verbatim from intake; embeds supplied figures in registry order; and writes DOCX only after checks pass. Re-export needs no model. Typed output checks shape and references; they do not prove factual support. [python-docx quickstart](https://python-docx.readthedocs.io/en/latest/user/quickstart.html), [SPEC](https://github.com/SiddharthMuramkar/patent/blob/main/SPEC.md).

## Configuration and routing

| Name | Owner / meaning |
| --- | --- |
| `OPENROUTER_API_KEY` | Required SDK secret for live calls. Inject from the shell or a secret store; never put it in project files or logs. A key is not project consent. |
| `OPENROUTER_MODEL` | Proposed app-owned nonsecret setting: one concrete, versioned OpenRouter model ID (`author/model`), not a latest alias or router. |
| `OPENROUTER_PROVIDER_ENDPOINT` | Proposed app-owned nonsecret setting: the model's full provider endpoint slug, including variant/region/tier segments when applicable. Not an HTTP URL or the model's author. |
| `OPENROUTER_APP_URL`, `OPENROUTER_APP_TITLE` | Optional Pydantic adapter variables for app attribution; leave unset. No OpenAI or Pydantic Gateway key needed. |

Instantiate `OpenRouterModel(model_slug, provider=OpenRouterProvider())` only after the gate; the default base URL is `https://openrouter.ai/api/v1` and the adapter uses Chat Completions. Keep the base URL fixed to the approved host. Set the following **on every request**, including the retry, using `OpenRouterModelSettings`:

```python
openrouter_provider = {
    "only": [endpoint_slug],
    "allow_fallbacks": False,
    "require_parameters": True,
    "data_collection": "deny",
    "zdr": True,
}
```

This becomes the wire `provider` object. Do not send `openrouter_models` / `models`, presets, or use an app fallback. `order` is preference, and `order` plus disabled fallbacks can still admit private endpoints. Base or partial slugs can match multiple endpoints: confirm the full slug matches exactly one endpoint for the selected model **under the actual account**, with no conflicting private routes, BYOK or workspace defaults. If the route is absent, ambiguous or incompatible, stop; never broaden routing. [Adapter settings](https://pydantic.dev/docs/ai/api/models/openrouter/#pydantic_ai.models.openrouter.OpenRouterModelSettings), [provider routing](https://openrouter.ai/docs/guides/routing/provider-selection#targeting-specific-provider-endpoints), [private endpoints](https://openrouter.ai/docs/guides/routing/private-endpoints#private-endpoints-and-disabled-fallbacks), [model fallbacks](https://openrouter.ai/docs/guides/routing/model-fallbacks).

Check `structured_outputs` on the **exact endpoint**, not merely the model. On the locked adapter version, verify that both schemas actually send Chat Completions `response_format.type=json_schema` with `strict=true` and exercise them on synthetic inputs. Strict enforcement and supported schema keywords vary; always validate locally. If the route cannot handle both schemas, stop, simplify the schema, or have a different route approved. Do not silently switch to plain JSON or another endpoint. [OpenRouter structured outputs](https://openrouter.ai/docs/guides/features/structured-outputs#model-support).

## Confidentiality gate

Default offline. Before a real project may send anything, record approval of the exact gateway, model, upstream endpoint and applicable no-training/retention terms, account settings and region if required; separately record that project's explicit opt-in. Changes to the approved route or terms invalidate that approval. OpenRouter says it does not train on API inputs/outputs, but the downstream endpoint has separate terms. `data_collection: "deny"` is a routing filter; `zdr: true` can still admit endpoints with Safety Retention. For strict ZDR, verify the applicable account/key guardrail is **ZDR only**, without Safety Retention. ZDR is not a promise that data stays local, that metadata is not kept, or that no exception applies: OpenRouter documents a flagged-content review/reporting exception even for ZDR and an applicable DPA may specify other exceptions. Verify both parties' current terms, not just catalog labels. [Provider logging](https://openrouter.ai/docs/guides/privacy/provider-logging), [ZDR and Safety Retention](https://openrouter.ai/docs/guides/features/zdr#allowing-or-excluding-safety-retention), [OpenRouter privacy policy](https://openrouter.ai/privacy), [DPA §2.4](https://openrouter.ai/assets/data-processing-agreement.pdf#page=3).

Keep private Input & Output Logging, OpenRouter's separate use-of-inputs/outputs opt-in, and Broadcast off for this key. No Logfire, body logging, tools/plugins, uploads, or app-enabled caching in v1. Check any upstream caching under the applicable terms. Send only relevant approved excerpts and typed labels/IDs; keep drawing files local for rendering. [OpenRouter data collection](https://openrouter.ai/docs/guides/privacy/data-collection), [logging and Broadcast](https://openrouter.ai/docs/guides/features/input-output-logging).

## Alternative and how to test

**Direct SDK** is a build-time alternative, not a runtime fallback. Replace Pydantic AI with `openai` + Pydantic v2; keep `python-docx`. Use the OpenRouter base URL and explicit key, `max_retries=0`, `chat.completions.create` with strict `response_format` and `extra_body={"provider": ...}`. Own schema compatibility, parsing with `model_validate_json`, refusal/incomplete-response handling, contextual checks, and the one validated retry yourself. This reduces dependencies but adds app-owned protocol work; it does not change data exposure through OpenRouter. A direct call to an upstream provider would require separate approval. [OpenRouter OpenAI SDK integration](https://openrouter.ai/docs/guides/community/openai-sdk), [OpenAI SDK retry controls](https://github.com/openai/openai-python#retries).

1. **Offline, no key:** use a fixture adapter or Pydantic AI `FunctionModel` via `agent.override`, with `pydantic_ai.models.ALLOW_MODEL_REQUESTS = False`. Test malformed → valid (two attempts), invalid → invalid (block, no new DOCX), and resume without regenerating accepted slots. Check the approval gate with a spy transport: unapproved → zero sends. [Pydantic AI testing](https://pydantic.dev/docs/ai/testing/).
2. **Offline, mock HTTP:** inspect both request bodies for the exact model, strict response format, identical pinned provider policy, and no fallback fields; simulate a route failure and assert no second route or transport retry. Verify drawing/no-drawing cases, complete trace map, verbatim claims, bad references/coverage blockers and equal extracted text, numbering and headings on two renders—not byte-identical ZIP files.
3. **Later, synthetic-only live smoke:** with separate authorization, prove both schemas work on the exact endpoint, verify the served model/provider in generation metadata or Activity, and confirm an unavailable or disallowed route errors rather than falling back. A provider display name may not identify its endpoint; match against full route evidence, or leave confidential inference disabled. [Model endpoints](https://openrouter.ai/docs/api/api-reference/endpoints/list-endpoints), [generation metadata](https://openrouter.ai/docs/api/api-reference/generations/get-generation).
