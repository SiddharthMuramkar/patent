"""US-pinned Vercel AI Gateway Standard Audited ZDR routing & cost ledger.

Only the outer HTTP transport and clock are injectable; request building,
catalog validation, pricing, reservation/settlement, retry/pause scheduling,
and circuit breaking are real implementations exercised against Postgres.
"""

from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field
from datetime import date, datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
import hashlib
import json
import logging
import os
import re
import time
from typing import Any
from urllib.parse import urlsplit

import httpx
from psycopg.types.json import Jsonb

from .dbos_durability import (
    ContentFreeTelemetry,
    DurabilityError,
    _resolve_now,
    _tenant_transaction,
)

try:
    from pydantic_ai.usage import UsageLimits
except ImportError:  # pragma: no cover
    UsageLimits = None  # type: ignore[assignment]


log = logging.getLogger("patent_worker")

GATEWAY_BASE_URL = "https://us.ai-gateway.vercel.sh/v1"
GATEWAY_URL = f"{GATEWAY_BASE_URL}/chat/completions"
ANTHROPIC_PROVIDERS = ["anthropic", "vertexAnthropic", "bedrock"]
OPENAI_PROVIDERS = ["openai"]
GOOGLE_PROVIDERS = ["vertex"]
BLOCKED_MODELS = frozenset({
    "anthropic/claude-opus-5.6",
    "anthropic/claude-fable-5.2",
})
BLOCKED_PROVIDERS = frozenset({
    "azure", "claudeaws", "baseten", "modal", "alibaba", "deepseek", "moonshotai", "novita",
})
FORBIDDEN_GATEWAY_KEYS = frozenset({
    "models", "fallbacks", "fallbackModels", "byok", "byokKeys",
})
FORBIDDEN_BODY_KEYS = frozenset({
    "models", "fallbacks", "tools", "tool_choice", "functions", "function_call",
    "plugins", "files", "preset", "transforms", "web_search", "web_fetch", "byok",
})
FORBIDDEN_HEADER_MARKERS = ("byok", "api-key", "x-api-key", "anthropic-key", "openai-key")
REQUIRED_HEADERS = frozenset({"authorization", "content-type", "x-session-affinity"})
ALLOWED_WIRE_HEADERS = frozenset({"authorization", "content-type", "x-session-affinity", "host", "content-length"})
SESSION_AFFINITY_PATTERN = re.compile(r"^[A-Za-z0-9._~-]{8,128}$")
STAGE_ORDER = (
    "extract", "interview_draft", "trajectory_guard", "structured_verify", "reasoned_verify",
)

INPUT_CEILINGS = {
    "extract": 90_000,
    "interview_draft": 200_000,
    "trajectory_guard": 90_000,
    "structured_verify": 250_000,
    "reasoned_verify": 250_000,
}

MATTER_CAPS = {
    "lean": {"costUsd": Decimal("1.50"), "tokens": 1_200_000, "requests": 24},
    "heavy": {"costUsd": Decimal("7.50"), "tokens": 2_000_000, "requests": 40},
}

STAGE_BUDGETS = {
    "lean": {
        "extract": {"costUsd": Decimal("0.08"), "tokens": 100_000, "requests": 3},
        "interview_draft": {"costUsd": Decimal("0.90"), "tokens": 600_000, "requests": 10},
        "trajectory_guard": {"costUsd": Decimal("0.04"), "tokens": 120_000, "requests": 4},
        "verification": {"costUsd": Decimal("0.48"), "tokens": 380_000, "requests": 7},
    },
    "heavy": {
        "extract": {"costUsd": Decimal("0.40"), "tokens": 150_000, "requests": 3},
        "interview_draft": {"costUsd": Decimal("3.20"), "tokens": 900_000, "requests": 12},
        "trajectory_guard": {"costUsd": Decimal("0.50"), "tokens": 250_000, "requests": 6},
        "verification": {"costUsd": Decimal("3.40"), "tokens": 700_000, "requests": 19},
    },
}

RETRY_PAUSE_SECONDS = (300, 1800, 7200)
MAX_RETRIES = 3
MAX_BACKOFF_SECONDS = 60.0
MAX_RETRY_AFTER_SECONDS = 300
CIRCUIT_COOLDOWN_SECONDS = 120
CIRCUIT_CONSECUTIVE_FAILURES = 10
CIRCUIT_RATE_LIMIT_COUNT = 5
CIRCUIT_RATE_LIMIT_WINDOW_SECONDS = 60
DEFAULT_PRICING_VERSION = "gateway-us-zdr-v2"


class GatewayError(Exception):
    def __init__(self, code: str, status_code: int = 400, details: dict[str, Any] | None = None):
        super().__init__(code)
        self.code = code
        self.status_code = status_code
        self.details = details or {}


class GatewayPolicyError(GatewayError):
    pass


class GatewayAuthError(GatewayError):
    pass


class GatewayCapError(GatewayError):
    def __init__(self, code: str, status_code: int = 402, details: dict[str, Any] | None = None):
        super().__init__(code, status_code, details)


class GatewayRefusalError(GatewayError):
    pass


class CircuitOpenError(GatewayError):
    def __init__(self, retry_at: datetime, model: str):
        super().__init__("circuit_open", 503, {"model": model, "retryAt": retry_at.isoformat()})
        self.retry_at = retry_at


@dataclass(frozen=True)
class StageConfig:
    stage: str
    tier: str
    model: str
    effort: str
    max_output_tokens: int
    temperature: float
    input_ceiling: int
    provider_allowlist: tuple[str, ...]
    budget_group: str


def _stage(
    stage: str,
    tier: str,
    model: str,
    effort: str,
    max_output_tokens: int,
    temperature: float,
    budget_group: str | None = None,
) -> StageConfig:
    allowlist = (ANTHROPIC_PROVIDERS if model.startswith("anthropic/") else
                 GOOGLE_PROVIDERS if model.startswith("google/") else OPENAI_PROVIDERS)
    group = budget_group or ("verification" if stage in ("structured_verify", "reasoned_verify") else stage)
    return StageConfig(
        stage=stage,
        tier=tier,
        model=model,
        effort=effort,
        max_output_tokens=max_output_tokens,
        temperature=temperature,
        input_ceiling=INPUT_CEILINGS[stage],
        provider_allowlist=tuple(allowlist),
        budget_group=group,
    )


STAGE_MATRIX: dict[str, dict[str, StageConfig]] = {
    "lean": {
        "extract": _stage("extract", "lean", "anthropic/claude-haiku-4.5", "low", 8000, 0.0),
        "interview_draft": _stage("interview_draft", "lean", "anthropic/claude-sonnet-4.5", "high", 16000, 0.0),
        "trajectory_guard": _stage("trajectory_guard", "lean", "anthropic/claude-haiku-4.5", "low", 4000, 0.0),
        "structured_verify": _stage("structured_verify", "lean", "openai/gpt-4.1-mini", "medium", 6000, 0.0),
        "reasoned_verify": _stage("reasoned_verify", "lean", "google/gemini-2.5-pro", "high", 12000, 0.0),
    },
    "heavy": {
        "extract": _stage("extract", "heavy", "anthropic/claude-sonnet-4.5", "low", 8000, 0.0),
        "interview_draft": _stage("interview_draft", "heavy", "anthropic/claude-opus-4.5", "high", 16000, 0.0),
        "trajectory_guard": _stage("trajectory_guard", "heavy", "openai/gpt-4.1-mini", "medium", 4000, 0.0),
        "structured_verify": _stage("structured_verify", "heavy", "openai/gpt-4.1", "medium", 6000, 0.0),
        "reasoned_verify": _stage("reasoned_verify", "heavy", "google/gemini-2.5-pro", "high", 12000, 0.0),
    },
}


def stage_config(stage: str, tier: str) -> StageConfig:
    if tier not in STAGE_MATRIX:
        raise GatewayPolicyError("gateway_tier_invalid", 422)
    if stage not in STAGE_MATRIX[tier]:
        raise GatewayPolicyError("gateway_stage_invalid", 422)
    return STAGE_MATRIX[tier][stage]


def select_tier(*, heavy_enabled: bool = False) -> str:
    """Lean-first default; Heavy is opt-in only when the entitlement enables it."""
    return "heavy" if heavy_enabled is True else "lean"


def assert_model_allowed(model: str) -> None:
    if not isinstance(model, str) or not model:
        raise GatewayPolicyError("gateway_model_invalid", 422)
    if model in BLOCKED_MODELS:
        raise GatewayPolicyError("model_not_zdr", 400, {"model": model})
    if model not in {cfg.model for tier in STAGE_MATRIX.values() for cfg in tier.values()}:
        raise GatewayPolicyError("model_not_in_verified_catalog", 400, {"model": model})


def assert_provider_allowed(model: str, provider: str) -> None:
    assert_model_allowed(model)
    if provider in BLOCKED_PROVIDERS:
        raise GatewayPolicyError("provider_not_us_zdr", 400, {"model": model, "provider": provider})
    if model.startswith("openai/") and provider == "bedrock":
        raise GatewayPolicyError("openai_bedrock_blocked", 400, {"model": model, "provider": provider})
    allowlist = (ANTHROPIC_PROVIDERS if model.startswith("anthropic/") else
                 GOOGLE_PROVIDERS if model.startswith("google/") else OPENAI_PROVIDERS)
    if provider not in allowlist:
        raise GatewayPolicyError("provider_not_allowlisted", 400, {"model": model, "provider": provider})


def _provider_meta(*, hq: str = "US", has_zdr: bool = True, audited: bool = True,
                   no_training: bool = True, us_regions: bool = True,
                   structured_outputs: bool = True) -> dict[str, Any]:
    return {
        "headquarters_country": hq,
        "has_zdr": has_zdr,
        "has_audited_zdr": audited,
        "has_no_training": no_training,
        "inference_regions": ([{"scope": "zone", "geoRegion": "us"}] if us_regions else []),
        "structured_outputs": structured_outputs,
    }


def default_gateway_catalog() -> dict[str, Any]:
    """Verified US Audited ZDR catalog for real Anthropic & OpenAI models."""
    models: dict[str, Any] = {}
    for model, providers in {
        "anthropic/claude-haiku-4.5": ANTHROPIC_PROVIDERS,
        "anthropic/claude-sonnet-4.5": ANTHROPIC_PROVIDERS,
        "anthropic/claude-opus-4.5": ANTHROPIC_PROVIDERS,
    }.items():
        models[model] = {
            "has_zdr": True, "has_audited_zdr": True, "has_no_training": True,
            "providers": {provider: _provider_meta() for provider in providers},
        }
    models["openai/gpt-4.1-mini"] = {
        "has_zdr": True, "has_audited_zdr": True, "has_no_training": True,
        "providers": {
            "openai": _provider_meta(),
            "azure": _provider_meta(us_regions=False),
            "bedrock": _provider_meta(has_zdr=False, audited=False, us_regions=False, structured_outputs=True),
        },
    }
    models["openai/gpt-4.1"] = {
        "has_zdr": True, "has_audited_zdr": True, "has_no_training": True,
        "providers": {
            "openai": _provider_meta(),
            "azure": _provider_meta(us_regions=False),
            "bedrock": _provider_meta(has_zdr=False, audited=False, us_regions=False, structured_outputs=False),
        },
    }
    models["google/gemini-2.5-pro"] = {
        "has_zdr": True, "has_audited_zdr": True, "has_no_training": True,
        "providers": {provider: _provider_meta() for provider in GOOGLE_PROVIDERS},
    }
    for blocked in BLOCKED_MODELS:
        models[blocked] = {
            "has_zdr": False, "has_audited_zdr": False, "has_no_training": True,
            "providers": {
                provider: _provider_meta(has_zdr=False, audited=False)
                for provider in ANTHROPIC_PROVIDERS
            },
        }
    for model, provider, meta in [
        ("moonshotai/kimi-k3.1-pro", "moonshotai", _provider_meta(hq="CN", audited=False, us_regions=False)),
        ("moonshotai/kimi-k3.1-pro", "baseten", _provider_meta(us_regions=False)),
        ("moonshotai/kimi-k3.1-pro", "modal", _provider_meta(us_regions=False)),
    ]:
        models.setdefault(model, {"has_zdr": True, "has_audited_zdr": True, "has_no_training": True, "providers": {}})
        models[model]["providers"][provider] = meta
    return {"models": models}


def _catalog_model(catalog: Mapping[str, Any], model: str) -> Mapping[str, Any] | None:
    if not isinstance(catalog, Mapping):
        return None
    models = catalog.get("models")
    if not isinstance(models, Mapping):
        return None
    entry = models.get(model)
    return entry if isinstance(entry, Mapping) else None


def validate_gateway_catalog(catalog: Mapping[str, Any]) -> dict[str, Any]:
    """Startup/CI and pre-call catalog validator; fail closed on any non-ZDR route."""
    if not isinstance(catalog, Mapping):
        raise GatewayPolicyError("catalog_invalid")
    for tier in ("lean", "heavy"):
        for stage in STAGE_ORDER:
            config = stage_config(stage, tier)
            assert_model_allowed(config.model)
            model_entry = _catalog_model(catalog, config.model)
            if model_entry is None:
                raise GatewayPolicyError("catalog_model_missing", 400, {"model": config.model})
            for flag in ("has_zdr", "has_audited_zdr", "has_no_training"):
                if model_entry.get(flag) is not True:
                    raise GatewayPolicyError(f"catalog_{flag}_required", 400, {"model": config.model})
            providers = model_entry.get("providers")
            if not isinstance(providers, Mapping):
                raise GatewayPolicyError("catalog_providers_missing", 400, {"model": config.model})
            for provider in config.provider_allowlist:
                assert_provider_allowed(config.model, provider)
                provider_entry = providers.get(provider)
                if not isinstance(provider_entry, Mapping):
                    raise GatewayPolicyError("catalog_provider_missing", 400, {"model": config.model, "provider": provider})
                if provider_entry.get("headquarters_country") != "US":
                    raise GatewayPolicyError("provider_not_us_headquartered", 400, {"model": config.model, "provider": provider})
                for flag in ("has_zdr", "has_audited_zdr", "has_no_training"):
                    if provider_entry.get(flag) is not True:
                        raise GatewayPolicyError(f"provider_{flag}_required", 400, {"model": config.model, "provider": provider})
                regions = provider_entry.get("inference_regions")
                has_us_region = isinstance(regions, list) and any(
                    isinstance(region, Mapping)
                    and (str(region.get("geoRegion", region.get("geo_region", ""))).lower() == "us")
                    and str(region.get("scope", "zone")).lower() in {"zone", "region", "specific"}
                    for region in regions
                )
                if not has_us_region:
                    raise GatewayPolicyError("provider_us_region_missing", 400, {"model": config.model, "provider": provider})
                if provider_entry.get("structured_outputs") is not True:
                    raise GatewayPolicyError("provider_structured_outputs_missing", 400, {"model": config.model, "provider": provider})
    return {"validated": True, "stages": len(STAGE_ORDER) * 2}


def validate_gateway_catalog_against_live_shape(catalog: Mapping[str, Any]) -> dict[str, Any]:
    """Alias used by startup/CI hooks to check live catalog shape."""
    return validate_gateway_catalog(catalog)


@dataclass(frozen=True)
class GatewayRequest:
    method: str
    url: str
    headers: dict[str, str]
    body: dict[str, Any]
    stage: str
    tier: str
    model: str
    provider_allowlist: tuple[str, ...]


@dataclass
class GatewayPolicy:
    catalog: dict[str, Any] = field(default_factory=default_gateway_catalog)
    preflight_count: int = 0

    def preflight(self) -> dict[str, Any]:
        result = validate_gateway_catalog(self.catalog)
        self.preflight_count += 1
        return result

    def assert_stage_allowed(self, stage: str, tier: str, *, resume: bool = False) -> StageConfig:
        config = stage_config(stage, tier)
        assert_model_allowed(config.model)
        # Revalidate the live catalog before every call, including HITL resume.
        validate_gateway_catalog(self.catalog)
        self.preflight_count += 1
        return config

    def assert_model_allowed(self, model: str) -> None:
        assert_model_allowed(model)
        if model in BLOCKED_MODELS:
            raise GatewayPolicyError("model_not_zdr", 400, {"model": model})

    def validate_request(self, request: GatewayRequest, *, resume: bool = False) -> None:
        validate_gateway_request(request, catalog=self.catalog, resume=resume)
        self.preflight_count += 1


def _gateway_provider_options(config: StageConfig) -> dict[str, Any]:
    return {
        "zeroDataRetention": True,
        "disallowPromptTraining": True,
        "inferenceRegion": {"scope": "zone", "geoRegion": "us"},
        "only": list(config.provider_allowlist),
        "caching": "auto",
        "sessionAffinity": True,
    }


def _validate_messages(messages: Any) -> list[dict[str, str]]:
    if not isinstance(messages, list) or not messages:
        raise GatewayPolicyError("messages_invalid", 422)
    clean: list[dict[str, str]] = []
    for message in messages:
        if not isinstance(message, Mapping) or set(message.keys()) != {"role", "content"}:
            raise GatewayPolicyError("messages_invalid", 422)
        role = message.get("role")
        content = message.get("content")
        if role not in {"system", "user", "assistant"} or not isinstance(content, str):
            raise GatewayPolicyError("messages_invalid", 422)
        clean.append({"role": role, "content": content})
    return clean


def build_gateway_request(
    stage: str,
    tier: str,
    *,
    messages: list[dict[str, str]],
    session_affinity: str,
    api_key: str | None = None,
    output_schema: dict[str, Any] | None = None,
    max_output_tokens: int | None = None,
    policy: GatewayPolicy | None = None,
    resume: bool = False,
) -> GatewayRequest:
    if policy is not None:
        config = policy.assert_stage_allowed(stage, tier, resume=resume)
    else:
        config = stage_config(stage, tier)
        assert_model_allowed(config.model)
    if not isinstance(session_affinity, str) or not SESSION_AFFINITY_PATTERN.fullmatch(session_affinity):
        raise GatewayPolicyError("session_affinity_invalid", 422)
    key = api_key if api_key is not None else os.environ.get("VERCEL_AI_GATEWAY_API_KEY", "")
    if not isinstance(key, str) or not key.strip():
        raise GatewayAuthError("gateway_api_key_missing", 401)
    clean_messages = _validate_messages(messages)
    output_tokens = config.max_output_tokens if max_output_tokens is None else max_output_tokens
    if not isinstance(output_tokens, int) or output_tokens <= 0 or output_tokens > config.max_output_tokens:
        raise GatewayPolicyError("max_output_tokens_invalid", 422)
    body: dict[str, Any] = {
        "model": config.model,
        "messages": clean_messages,
        "max_tokens": output_tokens,
        "temperature": config.temperature,
        "reasoning_effort": config.effort,
        "stream": False,
        "providerOptions": {"gateway": _gateway_provider_options(config)},
    }
    if output_schema is not None:
        if not isinstance(output_schema, Mapping):
            raise GatewayPolicyError("output_schema_invalid", 422)
        body["response_format"] = {
            "type": "json_schema",
            "json_schema": {"name": "GatewayOutput", "strict": True, "schema": dict(output_schema)},
        }
    headers = {
        "authorization": f"Bearer {key}",
        "content-type": "application/json",
        "x-session-affinity": session_affinity,
    }
    request = GatewayRequest(
        method="POST",
        url=GATEWAY_URL,
        headers=headers,
        body=body,
        stage=stage,
        tier=tier,
        model=config.model,
        provider_allowlist=config.provider_allowlist,
    )
    if policy is not None:
        policy.validate_request(request, resume=resume)
    else:
        validate_gateway_request(request)
    return request


def validate_gateway_request(
    request: GatewayRequest,
    *,
    catalog: Mapping[str, Any] | None = None,
    resume: bool = False,
) -> None:
    if not isinstance(request, GatewayRequest):
        raise GatewayPolicyError("gateway_request_invalid", 422)
    config = stage_config(request.stage, request.tier)
    if request.method != "POST" or request.url != GATEWAY_URL:
        raise GatewayPolicyError("gateway_endpoint_invalid", 400)
    headers = {str(key).lower(): str(value) for key, value in request.headers.items()}
    extra_headers = set(headers) - ALLOWED_WIRE_HEADERS
    if extra_headers:
        raise GatewayPolicyError("gateway_headers_not_allowed", 400, {"headers": sorted(extra_headers)})
    if not REQUIRED_HEADERS.issubset(headers):
        raise GatewayPolicyError("gateway_headers_missing", 400)
    for header in headers:
        if any(marker in header for marker in FORBIDDEN_HEADER_MARKERS):
            raise GatewayPolicyError("gateway_byok_blocked", 400, {"header": header})
    if not headers["authorization"].startswith("Bearer ") or len(headers["authorization"].strip()) <= len("Bearer "):
        raise GatewayPolicyError("gateway_authorization_invalid", 401)
    if headers["content-type"].lower() != "application/json":
        raise GatewayPolicyError("gateway_content_type_invalid", 400)
    if not SESSION_AFFINITY_PATTERN.fullmatch(headers.get("x-session-affinity", "")):
        raise GatewayPolicyError("session_affinity_invalid", 422)
    body = request.body
    if not isinstance(body, Mapping):
        raise GatewayPolicyError("gateway_body_invalid", 400)
    if set(body) & FORBIDDEN_BODY_KEYS:
        raise GatewayPolicyError("gateway_forbidden_body_field", 400, {"fields": sorted(set(body) & FORBIDDEN_BODY_KEYS)})
    required_body = {"model", "messages", "max_tokens", "temperature", "reasoning_effort", "stream", "providerOptions"}
    if not required_body.issubset(body):
        raise GatewayPolicyError("gateway_body_missing_fields", 400)
    if body["model"] != config.model or request.model != config.model:
        raise GatewayPolicyError("gateway_model_mismatch", 400)
    assert_model_allowed(body["model"])
    if body["max_tokens"] != config.max_output_tokens and not (isinstance(body["max_tokens"], int) and 0 < body["max_tokens"] <= config.max_output_tokens):
        raise GatewayPolicyError("max_output_tokens_invalid", 422)
    if body["reasoning_effort"] != config.effort:
        raise GatewayPolicyError("gateway_effort_mismatch", 422)
    if body["temperature"] != config.temperature:
        raise GatewayPolicyError("gateway_temperature_mismatch", 422)
    if body["stream"] is not False:
        raise GatewayPolicyError("gateway_stream_forbidden", 400)
    _validate_messages(body["messages"])
    provider_options = body.get("providerOptions")
    if not isinstance(provider_options, Mapping) or set(provider_options.keys()) != {"gateway"}:
        raise GatewayPolicyError("gateway_provider_options_invalid", 400)
    gateway_options = provider_options.get("gateway")
    if not isinstance(gateway_options, Mapping):
        raise GatewayPolicyError("gateway_provider_options_invalid", 400)
    if set(gateway_options) & FORBIDDEN_GATEWAY_KEYS:
        raise GatewayPolicyError("gateway_fallback_or_byok_blocked", 400)
    expected = _gateway_provider_options(config)
    for field_name, expected_value in expected.items():
        if gateway_options.get(field_name) != expected_value:
            raise GatewayPolicyError("gateway_provider_options_mismatch", 400, {"field": field_name})
    if set(gateway_options) != set(expected):
        raise GatewayPolicyError("gateway_provider_options_extra", 400)
    only = gateway_options.get("only")
    if not isinstance(only, list) or tuple(only) != config.provider_allowlist:
        raise GatewayPolicyError("gateway_provider_allowlist_invalid", 400)
    for provider in only:
        assert_provider_allowed(config.model, provider)
    if "response_format" in body:
        response_format = body["response_format"]
        if not isinstance(response_format, Mapping) or response_format.get("type") != "json_schema":
            raise GatewayPolicyError("gateway_response_format_invalid", 422)
    if catalog is not None:
        validate_gateway_catalog(catalog)
    # Resume must revalidate live ZDR eligibility using the same policy path.
    _ = resume


# ---------------------------------------------------------------------------
# Pricing and reservation ledger.
# ---------------------------------------------------------------------------


def _rows(conn: Any, query: str, params: tuple[Any, ...] = ()) -> list[dict[str, Any]]:
    cursor = conn.execute(query, params)
    if cursor.description is None:
        return []
    rows = cursor.fetchall()
    if not rows:
        return []
    if isinstance(rows[0], dict):
        return list(rows)
    columns = [desc.name for desc in cursor.description]
    return [dict(zip(columns, row)) for row in rows]


def _money(value: Decimal) -> Decimal:
    return value.quantize(Decimal("0.000001"), rounding=ROUND_HALF_UP)


def _dec(value: Any) -> Decimal:
    if isinstance(value, Decimal):
        return value
    return Decimal(str(value))


def load_pricing_config(conn: Any, version: str | None = None) -> tuple[str, dict[str, Any]]:
    if version is not None:
        rows = _rows(
            conn,
            "SELECT version, config FROM patent.gateway_pricing_configs WHERE version = %s AND active",
            (version,),
        )
    else:
        rows = _rows(
            conn,
            "SELECT version, config FROM patent.gateway_pricing_configs WHERE active ORDER BY effective_at DESC, created_at DESC, version DESC LIMIT 1",
        )
    if not rows:
        raise GatewayPolicyError("gateway_pricing_config_missing", 500)
    row = rows[0]
    config = row["config"] if isinstance(row["config"], dict) else json.loads(row["config"])
    return str(row["version"]), config


def _rates_for(config: Mapping[str, Any], model: str, prompt_tokens: int) -> dict[str, Decimal]:
    models = config.get("models")
    if not isinstance(models, Mapping) or model not in models:
        raise GatewayPolicyError("gateway_model_pricing_missing", 500, {"model": model})
    entry = models[model]
    threshold = entry.get("highTierThreshold")
    use_high = isinstance(threshold, int) and prompt_tokens > threshold
    def pick(base_key: str, high_key: str) -> Decimal:
        value = entry.get(high_key if use_high else base_key, entry.get(base_key, 0))
        return _dec(value)
    return {
        "input": pick("inputPerMillion", "highInputPerMillion"),
        "output": pick("outputPerMillion", "highOutputPerMillion"),
        "cacheRead": pick("cacheReadPerMillion", "highCacheReadPerMillion"),
        "cacheWrite": pick("cacheWritePerMillion", "highCacheWritePerMillion"),
    }


def _per_request_fees(config: Mapping[str, Any], requests: int) -> Decimal:
    fees = config.get("perRequestFeesUsd", {})
    zdr = _dec(fees.get("zdr", 0))
    region = _dec(fees.get("regionPinning", 0))
    return (zdr + region) * requests


def _hosting_surcharge(config: Mapping[str, Any], inference_cost: Decimal) -> Decimal:
    return inference_cost * _dec(config.get("regionalHostingSurchargeRatio", 0))


def compute_worst_case_reservation(
    config: Mapping[str, Any],
    stage_cfg: StageConfig,
    input_tokens: int,
    *,
    max_output_tokens: int | None = None,
    requests: int = 1,
) -> dict[str, Any]:
    if isinstance(input_tokens, bool) or not isinstance(input_tokens, int) or input_tokens < 0:
        raise GatewayPolicyError("input_tokens_invalid", 422)
    if input_tokens > stage_cfg.input_ceiling:
        raise GatewayPolicyError("input_ceiling_exceeded", 422, {
            "stage": stage_cfg.stage, "inputTokens": input_tokens, "ceiling": stage_cfg.input_ceiling,
        })
    output_tokens = stage_cfg.max_output_tokens if max_output_tokens is None else max_output_tokens
    if isinstance(output_tokens, bool) or not isinstance(output_tokens, int) or not 0 < output_tokens <= stage_cfg.max_output_tokens:
        raise GatewayPolicyError("max_output_tokens_invalid", 422)
    rates = _rates_for(config, stage_cfg.model, input_tokens)
    inference_cost = ((Decimal(input_tokens) * rates["input"]) + (Decimal(output_tokens) * rates["output"])) / Decimal(1_000_000)
    hosting = _hosting_surcharge(config, inference_cost)
    fees = _per_request_fees(config, requests)
    total = _money(inference_cost + hosting + fees)
    reserved_tokens = input_tokens + output_tokens
    return {
        "model": stage_cfg.model,
        "inputTokens": input_tokens,
        "maxOutputTokens": output_tokens,
        "requests": requests,
        "inferenceCostUsd": _money(inference_cost),
        "hostingSurchargeUsd": _money(hosting),
        "requestFeesUsd": _money(fees),
        "costUsd": total,
        "tokens": reserved_tokens,
    }


def parse_gateway_usage(body: Mapping[str, Any] | None) -> dict[str, Any]:
    body = body if isinstance(body, Mapping) else {}
    usage = body.get("usage")
    usage = usage if isinstance(usage, Mapping) else {}
    details = usage.get("prompt_tokens_details")
    details = details if isinstance(details, Mapping) else {}
    def pick(*keys: str, default: int = 0) -> int:
        for key in keys:
            value = usage.get(key)
            if isinstance(value, (int, float)) and not isinstance(value, bool) and value >= 0:
                return int(value)
        return default
    input_tokens = pick("inputTokens", "input_tokens", "prompt_tokens")
    output_tokens = pick("outputTokens", "output_tokens", "completion_tokens")
    cache_read = pick("cacheReadTokens", "cache_read_tokens", "cache_read_input_tokens")
    if cache_read == 0 and isinstance(details.get("cached_tokens"), (int, float)):
        cache_read = int(details["cached_tokens"])
    cache_write = pick("cacheWriteTokens", "cache_creation_input_tokens", "cache_write_tokens")
    requests = pick("requests", "request_count", default=1) or 1
    return {
        "inputTokens": input_tokens,
        "outputTokens": output_tokens,
        "cacheReadTokens": cache_read,
        "cacheWriteTokens": cache_write,
        "requests": requests,
        "totalTokens": input_tokens + output_tokens + cache_read + cache_write,
    }


def compute_actual_cost(
    config: Mapping[str, Any],
    model: str,
    usage: Mapping[str, Any],
    *,
    requests: int | None = None,
) -> dict[str, Any]:
    input_tokens = int(usage.get("inputTokens", usage.get("input_tokens", 0)))
    output_tokens = int(usage.get("outputTokens", usage.get("output_tokens", 0)))
    cache_read = int(usage.get("cacheReadTokens", usage.get("cache_read_tokens", usage.get("cache_read_input_tokens", 0))))
    cache_write = int(usage.get("cacheWriteTokens", usage.get("cache_creation_input_tokens", usage.get("cache_write_tokens", 0))))
    reqs = int(requests if requests is not None else usage.get("requests", 1)) or 1
    prompt_tokens = input_tokens + cache_read + cache_write
    rates = _rates_for(config, model, prompt_tokens)
    input_cost = Decimal(input_tokens) * rates["input"] / Decimal(1_000_000)
    output_cost = Decimal(output_tokens) * rates["output"] / Decimal(1_000_000)
    cache_read_cost = Decimal(cache_read) * rates["cacheRead"] / Decimal(1_000_000)
    cache_write_cost = Decimal(cache_write) * rates["cacheWrite"] / Decimal(1_000_000)
    inference_cost = input_cost + output_cost + cache_read_cost + cache_write_cost
    hosting = _hosting_surcharge(config, inference_cost)
    fees = _per_request_fees(config, reqs)
    total = _money(inference_cost + hosting + fees)
    return {
        "costUsd": total,
        "inferenceCostUsd": _money(inference_cost),
        "hostingSurchargeUsd": _money(hosting),
        "requestFeesUsd": _money(fees),
        "inputCostUsd": _money(input_cost),
        "outputCostUsd": _money(output_cost),
        "cacheReadCostUsd": _money(cache_read_cost),
        "cacheWriteCostUsd": _money(cache_write_cost),
        "tokens": input_tokens + output_tokens + cache_read + cache_write,
        "requests": reqs,
        "model": model,
    }


def build_usage_limits(stage_cfg: StageConfig) -> Any:
    total_limit = stage_cfg.input_ceiling + stage_cfg.max_output_tokens
    if UsageLimits is None:
        return {
            "request_limit": 1,
            "input_tokens_limit": stage_cfg.input_ceiling,
            "output_tokens_limit": stage_cfg.max_output_tokens,
            "total_tokens_limit": total_limit,
            "count_tokens_before_request": True,
        }
    limits = UsageLimits(
        request_limit=1,
        input_tokens_limit=stage_cfg.input_ceiling,
        output_tokens_limit=stage_cfg.max_output_tokens,
        total_tokens_limit=total_limit,
        count_tokens_before_request=True,
    )
    try:
        setattr(limits, "per_request_input_tokens_limit", stage_cfg.input_ceiling)
    except AttributeError:
        pass
    return limits


def enforce_usage_limits(limits: Any, usage: Mapping[str, Any]) -> None:
    def limit(name: str, default: Any = None) -> Any:
        if isinstance(limits, Mapping):
            return limits.get(name, default)
        return getattr(limits, name, default)
    input_limit = limit("per_request_input_tokens_limit", limit("input_tokens_limit"))
    output_limit = limit("output_tokens_limit")
    total_limit = limit("total_tokens_limit")
    request_limit = limit("request_limit")
    input_tokens = int(usage.get("inputTokens", 0)) + int(usage.get("cacheReadTokens", 0)) + int(usage.get("cacheWriteTokens", 0))
    output_tokens = int(usage.get("outputTokens", 0))
    total_tokens = int(usage.get("totalTokens", input_tokens + output_tokens))
    if isinstance(input_limit, int) and input_tokens > input_limit:
        raise GatewayCapError("usage_input_limit_exceeded", 402)
    if isinstance(output_limit, int) and output_tokens > output_limit:
        raise GatewayCapError("usage_output_limit_exceeded", 402)
    if isinstance(total_limit, int) and total_tokens > total_limit:
        raise GatewayCapError("usage_total_limit_exceeded", 402)
    if isinstance(request_limit, int) and int(usage.get("requests", 1)) > request_limit:
        raise GatewayCapError("usage_request_limit_exceeded", 402)


def _as_number(value: Any, default: Decimal = Decimal("0")) -> Decimal:
    if value is None:
        return default
    return Decimal(str(value))


def _iso(value: Any) -> str | None:
    if value is None:
        return None
    if isinstance(value, datetime):
        return value.astimezone(timezone.utc).isoformat()
    if isinstance(value, date):
        return value.isoformat()
    return str(value)


class GatewayLedger:
    """Pre-call worst-case reservation ledger backed by real Postgres tables."""

    def __init__(
        self,
        conn: Any,
        *,
        telemetry: ContentFreeTelemetry | None = None,
        pricing_version: str | None = None,
    ):
        self.conn = conn
        self.telemetry = telemetry or ContentFreeTelemetry("gateway")
        self.pricing_version = pricing_version

    def load_pricing(self, version: str | None = None) -> tuple[str, dict[str, Any]]:
        return load_pricing_config(self.conn, version or self.pricing_version)

    def _heavy_entitlement_allows(self, tenant_id: str, now: datetime) -> bool:
        rows = _rows(
            self.conn,
            "SELECT plan, config_version, overrides FROM patent.tenant_entitlements WHERE tenant_id = %s AND status = 'active' LIMIT 1",
            (tenant_id,),
        )
        if not rows:
            return True
        entitlement = rows[0]
        config_rows = _rows(
            self.conn,
            "SELECT config FROM patent.billing_configs WHERE plan = %s AND version = %s AND active",
            (entitlement["plan"], entitlement["config_version"]),
        )
        if not config_rows:
            return False
        config = config_rows[0]["config"] if isinstance(config_rows[0]["config"], dict) else json.loads(config_rows[0]["config"])
        overrides = entitlement.get("overrides") if isinstance(entitlement.get("overrides"), dict) else {}
        if isinstance(overrides.get("heavyEnabled"), bool):
            return bool(overrides["heavyEnabled"])
        return config.get("heavyEnabled") is True

    def reserve(
        self,
        *,
        tenant_id: str,
        matter_id: str,
        stage: str,
        tier: str,
        input_tokens: int,
        revision_id: str | None = None,
        phase: str | None = None,
        request_id: str | None = None,
        max_output_tokens: int | None = None,
        now: Any = None,
    ) -> dict[str, Any]:
        at = _resolve_now(now)
        config_stage = stage_config(stage, tier)
        pricing_version, config = self.load_pricing()
        try:
            worst = compute_worst_case_reservation(
                config, config_stage, input_tokens, max_output_tokens=max_output_tokens,
            )
        except GatewayPolicyError as exc:
            return {
                "allowed": False,
                "code": exc.code,
                "statusCode": exc.status_code,
                "reservationId": None,
                "details": exc.details,
            }
        reserved_cost = worst["costUsd"]
        reserved_tokens = worst["tokens"]
        reserved_requests = 1
        with _tenant_transaction(self.conn, tenant_id, "worker", at):
            if request_id:
                existing = _rows(
                    self.conn,
                    "SELECT * FROM patent.gateway_reservations WHERE tenant_id = %s AND request_id = %s",
                    (tenant_id, request_id),
                )
                if existing:
                    row = existing[0]
                    return {
                        "allowed": row["status"] in ("reserved", "settled"),
                        "code": None if row["status"] in ("reserved", "settled") else "reservation_idempotent_denied",
                        "statusCode": 200,
                        "reservationId": str(row["reservation_id"]),
                        "matterId": str(row["matter_id"]),
                        "stage": row["stage"],
                        "tier": row["tier"],
                        "budgetGroup": row["budget_group"],
                        "model": row["model"],
                        "reservedCostUsd": float(row["reserved_cost_usd"]),
                        "reservedTokens": int(row["reserved_tokens"]),
                        "reservedRequests": int(row["reserved_requests"]),
                        "pricingVersion": row["pricing_version"],
                        "breakdown": {"worstCase": worst},
                        "warnings": [],
                        "idempotent": True,
                    }
            if tier == "heavy" and not self._heavy_entitlement_allows(tenant_id, at):
                return {
                    "allowed": False,
                    "code": "heavy_not_enabled",
                    "statusCode": 402,
                    "reservationId": None,
                    "details": {"tier": tier},
                }
            usage_rows = _rows(
                self.conn,
                """
                SELECT tier, budget_group, status, reserved_cost_usd, actual_cost_usd,
                       reserved_tokens, actual_tokens, reserved_requests, actual_requests, created_at
                  FROM patent.gateway_reservations
                 WHERE tenant_id = %s AND matter_id = %s AND status IN ('reserved', 'settled')
                """,
                (tenant_id, matter_id),
            )
            topup_rows = _rows(
                self.conn,
                "SELECT quantity, unit, metadata FROM patent.usage_ledger WHERE tenant_id = %s AND kind = 'top_up'",
                (tenant_id,),
            )
            month_start = at.astimezone(timezone.utc).date().replace(day=1)
            ceiling_rows = _rows(
                self.conn,
                "SELECT ceiling_usd FROM patent.org_monthly_ceilings WHERE tenant_id = %s AND month_start = %s",
                (tenant_id, month_start),
            )

        def row_metrics(row: Mapping[str, Any]) -> tuple[Decimal, int, int]:
            if row["status"] == "settled":
                cost = _as_number(row["actual_cost_usd"])
                tokens = int(row["actual_tokens"] or 0)
                requests = int(row["actual_requests"] or 0)
            else:
                cost = _as_number(row["reserved_cost_usd"])
                tokens = int(row["reserved_tokens"] or 0)
                requests = int(row["reserved_requests"] or 0)
            return cost, tokens, requests

        def zero() -> dict[str, Any]:
            return {"cost": Decimal("0"), "tokens": 0, "requests": 0}

        def add(target: dict[str, Any], cost: Decimal, tokens: int, requests: int) -> None:
            target["cost"] += cost
            target["tokens"] += tokens
            target["requests"] += requests

        tier_filter = {"lean": {"lean"}, "heavy": {"lean", "heavy"}}[tier]
        tier_totals = zero()
        stage_totals = zero()
        for row in usage_rows:
            if row["tier"] not in tier_filter:
                continue
            cost, tokens, requests = row_metrics(row)
            add(tier_totals, cost, tokens, requests)
            if row["budget_group"] == config_stage.budget_group:
                add(stage_totals, cost, tokens, requests)

        topup_tier = zero()
        topup_stage = zero()
        for row in topup_rows:
            meta = row["metadata"] if isinstance(row["metadata"], dict) else {}
            if not isinstance(meta, dict):
                continue
            resource = meta.get("resource")
            topup_matter = meta.get("matterId")
            if topup_matter and str(topup_matter) != str(matter_id):
                continue
            topup_tier_name = meta.get("tier")
            if resource == "gateway_stage":
                if topup_tier_name and topup_tier_name != tier:
                    continue
                topup_stage_name = meta.get("stage")
                topup_group = meta.get("budgetGroup")
                same_group = (
                    topup_stage_name == stage or topup_stage_name == config_stage.budget_group
                    or topup_group == config_stage.budget_group
                )
                if not same_group:
                    continue
                target_topup = topup_stage
            elif resource in ("gateway_lean", "gateway_heavy"):
                if resource == "gateway_lean" and tier != "lean":
                    continue
                if resource == "gateway_heavy" and tier != "heavy":
                    continue
                target_topup = topup_tier
            else:
                continue
            unit = str(row.get("unit") or meta.get("unit") or "usd").lower()
            amount = _as_number(row.get("quantity"))
            if unit in ("usd", "cost", "cost_usd", "dollars"):
                target_topup["cost"] += amount
            elif unit in ("token", "tokens"):
                target_topup["tokens"] += int(amount)
            elif unit in ("request", "requests"):
                target_topup["requests"] += int(amount)

        base_caps = config.get("caps", {}).get(tier, MATTER_CAPS[tier])
        base_stage = config.get("stageBudgets", {}).get(tier, {}).get(config_stage.budget_group, STAGE_BUDGETS[tier][config_stage.budget_group])
        tier_cap = {
            "cost": _as_number(base_caps.get("costUsd")) + topup_tier["cost"],
            "tokens": int(base_caps.get("tokens")) + topup_tier["tokens"],
            "requests": int(base_caps.get("requests")) + topup_tier["requests"],
        }
        stage_cap = {
            "cost": _as_number(base_stage.get("costUsd")) + topup_stage["cost"],
            "tokens": int(base_stage.get("tokens")) + topup_stage["tokens"],
            "requests": int(base_stage.get("requests")) + topup_stage["requests"],
        }

        def exceeds(current: dict[str, Any], cap: dict[str, Any]) -> str | None:
            if current["cost"] + reserved_cost > cap["cost"]:
                return "cost"
            if current["tokens"] + reserved_tokens > cap["tokens"]:
                return "tokens"
            if current["requests"] + reserved_requests > cap["requests"]:
                return "requests"
            return None

        denied_code: str | None = None
        denied_metric: str | None = None
        denied_scope: str | None = None
        stage_exceeded = exceeds(stage_totals, stage_cap)
        if stage_exceeded:
            denied_code = "stage_budget_exceeded"
            denied_metric = stage_exceeded
            denied_scope = config_stage.budget_group
        else:
            tier_exceeded = exceeds(tier_totals, tier_cap)
            if tier_exceeded:
                denied_code = "per_matter_cap_exceeded"
                denied_metric = tier_exceeded
                denied_scope = tier

        if denied_code is None and ceiling_rows:
            ceiling = _as_number(ceiling_rows[0]["ceiling_usd"])
            # Sum tenant-wide current-month reservations for the org ceiling.
            with _tenant_transaction(self.conn, tenant_id, "worker", at):
                month_rows = _rows(
                    self.conn,
                    """
                    SELECT status, reserved_cost_usd, actual_cost_usd
                      FROM patent.gateway_reservations
                     WHERE tenant_id = %s AND status IN ('reserved', 'settled')
                       AND created_at >= %s
                    """,
                    (tenant_id, datetime.combine(month_start, datetime.min.time(), tzinfo=timezone.utc).isoformat()),
                )
            org_spend = sum(
                (_as_number(row["actual_cost_usd"]) if row["status"] == "settled" else _as_number(row["reserved_cost_usd"]))
                for row in month_rows
            )
            if org_spend + reserved_cost > ceiling:
                denied_code = "org_monthly_ceiling_exceeded"
                denied_metric = "cost"
                denied_scope = "org_month"

        if denied_code is not None:
            self.telemetry.record(
                "reserve_denied", code=denied_code, stage=stage, tier=tier,
                model=config_stage.model, count=1,
            )
            return {
                "allowed": False,
                "code": denied_code,
                "statusCode": 402,
                "reservationId": None,
                "details": {
                    "metric": denied_metric,
                    "scope": denied_scope,
                    "stage": stage,
                    "tier": tier,
                    "budgetGroup": config_stage.budget_group,
                    "worstCaseCostUsd": float(reserved_cost),
                    "worstCaseTokens": reserved_tokens,
                    "tierCap": {k: float(v) if isinstance(v, Decimal) else v for k, v in tier_cap.items()},
                    "stageCap": {k: float(v) if isinstance(v, Decimal) else v for k, v in stage_cap.items()},
                },
            }

        result_totals = {
            "cost": tier_totals["cost"] + reserved_cost,
            "tokens": tier_totals["tokens"] + reserved_tokens,
            "requests": tier_totals["requests"] + reserved_requests,
        }
        stage_result = {
            "cost": stage_totals["cost"] + reserved_cost,
            "tokens": stage_totals["tokens"] + reserved_tokens,
            "requests": stage_totals["requests"] + reserved_requests,
        }
        max_ratio = Decimal("0")
        for current, cap in ((result_totals, tier_cap), (stage_result, stage_cap)):
            asums = [("cost", _as_number(cap["cost"])), ("tokens", _as_number(cap["tokens"])), ("requests", _as_number(cap["requests"]))]
            for key, limit in asums:
                if limit > 0:
                    ratio = _as_number(current[key]) / limit
                    if ratio > max_ratio:
                        max_ratio = ratio
        warnings: list[int] = []
        if max_ratio >= Decimal("0.70"):
            warnings.append(70)
        if max_ratio >= Decimal("0.90"):
            warnings.append(90)

        breakdown = {
            "pricingVersion": pricing_version,
            "model": config_stage.model,
            "stage": stage,
            "tier": tier,
            "budgetGroup": config_stage.budget_group,
            "worstCase": {
                "inputTokens": worst["inputTokens"],
                "maxOutputTokens": worst["maxOutputTokens"],
                "requests": worst["requests"],
                "inferenceCostUsd": float(worst["inferenceCostUsd"]),
                "hostingSurchargeUsd": float(worst["hostingSurchargeUsd"]),
                "requestFeesUsd": float(worst["requestFeesUsd"]),
                "costUsd": float(worst["costUsd"]),
                "tokens": int(worst["tokens"]),
            },
            "tierCap": {k: float(v) if isinstance(v, Decimal) else v for k, v in tier_cap.items()},
            "stageCap": {k: float(v) if isinstance(v, Decimal) else v for k, v in stage_cap.items()},
            "usageBefore": {
                "tier": {
                    "costUsd": float(tier_totals["cost"]),
                    "tokens": tier_totals["tokens"],
                    "requests": tier_totals["requests"],
                },
                "stage": {
                    "costUsd": float(stage_totals["cost"]),
                    "tokens": stage_totals["tokens"],
                    "requests": stage_totals["requests"],
                },
            },
            "carryOverIncluded": tier == "heavy",
            "warnings": warnings,
        }
        with _tenant_transaction(self.conn, tenant_id, "worker", at):
            inserted = _rows(
                self.conn,
                """
                INSERT INTO patent.gateway_reservations
                    (tenant_id, matter_id, revision_id, phase, stage, budget_group, tier, model,
                     request_id, status, reserved_cost_usd, reserved_tokens, reserved_requests,
                     input_tokens_estimate, max_output_tokens, pricing_version, breakdown, created_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, 'reserved', %s, %s, %s, %s, %s, %s, %s, %s)
                RETURNING reservation_id
                """,
                (
                    tenant_id, matter_id, revision_id, phase, stage, config_stage.budget_group, tier,
                    config_stage.model, request_id, reserved_cost, reserved_tokens, reserved_requests,
                    int(input_tokens), int(worst["maxOutputTokens"]), pricing_version,
                    Jsonb(breakdown), at.isoformat(),
                ),
            )
        reservation_id = str(inserted[0]["reservation_id"])
        self.telemetry.record(
            "reserved", reservation_id=reservation_id, stage=stage, tier=tier,
            model=config_stage.model, cost_usd=float(reserved_cost), token_count=reserved_tokens,
            warning_level=warnings[-1] if warnings else None,
        )
        return {
            "allowed": True,
            "code": None,
            "statusCode": 200,
            "reservationId": reservation_id,
            "matterId": matter_id,
            "stage": stage,
            "tier": tier,
            "budgetGroup": config_stage.budget_group,
            "model": config_stage.model,
            "reservedCostUsd": float(reserved_cost),
            "reservedTokens": reserved_tokens,
            "reservedRequests": reserved_requests,
            "pricingVersion": pricing_version,
            "breakdown": breakdown,
            "warnings": warnings,
            "idempotent": False,
        }

    def settle(
        self,
        *,
        tenant_id: str,
        reservation_id: str,
        usage: Mapping[str, Any],
        now: Any = None,
    ) -> dict[str, Any]:
        at = _resolve_now(now)
        with _tenant_transaction(self.conn, tenant_id, "worker", at):
            rows = _rows(
                self.conn,
                "SELECT * FROM patent.gateway_reservations WHERE tenant_id = %s AND reservation_id = %s FOR UPDATE",
                (tenant_id, reservation_id),
            )
            if not rows:
                raise GatewayError("reservation_not_found", 404)
            row = rows[0]
            if row["status"] == "settled":
                return {
                    "reservationId": reservation_id,
                    "status": "settled",
                    "actualCostUsd": float(row["actual_cost_usd"] or 0),
                    "reservedCostUsd": float(row["reserved_cost_usd"]),
                    "refundUsd": max(0.0, float(row["reserved_cost_usd"]) - float(row["actual_cost_usd"] or 0)),
                    "actualTokens": int(row["actual_tokens"] or 0),
                    "idempotent": True,
                }
            if row["status"] != "reserved":
                raise GatewayError("reservation_not_reserved", 409)
            _, config = self.load_pricing(row["pricing_version"])
            normalized = parse_gateway_usage({"usage": usage}) if not {
                "inputTokens", "outputTokens", "cacheReadTokens", "cacheWriteTokens", "requests",
            }.intersection(usage.keys()) else {
                "inputTokens": int(usage.get("inputTokens", 0)),
                "outputTokens": int(usage.get("outputTokens", 0)),
                "cacheReadTokens": int(usage.get("cacheReadTokens", 0)),
                "cacheWriteTokens": int(usage.get("cacheWriteTokens", 0)),
                "requests": int(usage.get("requests", 1)) or 1,
            }
            normalized["totalTokens"] = (
                normalized["inputTokens"] + normalized["outputTokens"]
                + normalized["cacheReadTokens"] + normalized["cacheWriteTokens"]
            )
            actual = compute_actual_cost(config, row["model"], normalized)
            _rows(
                self.conn,
                """
                UPDATE patent.gateway_reservations
                   SET status = 'settled', actual_cost_usd = %s, actual_tokens = %s,
                       actual_requests = %s, settled_at = %s
                 WHERE reservation_id = %s
                """,
                (
                    actual["costUsd"], actual["tokens"], actual["requests"], at.isoformat(),
                    reservation_id,
                ),
            )
            _rows(
                self.conn,
                """
                INSERT INTO patent.usage_ledger
                    (tenant_id, matter_id, user_id, kind, quantity, unit, cost_usd, metadata, occurred_at, idempotency_key)
                VALUES (%s, %s, 'worker', 'llm_request', %s, 'tokens', %s, %s, %s, %s)
                """,
                (
                    tenant_id, row["matter_id"], actual["tokens"], actual["costUsd"],
                    Jsonb({
                        "reservationId": reservation_id,
                        "stage": row["stage"],
                        "tier": row["tier"],
                        "model": row["model"],
                        "budgetGroup": row["budget_group"],
                        "pricingVersion": row["pricing_version"],
                    }),
                    at.isoformat(), f"reservation:{reservation_id}:settled",
                ),
            )
        reserved_cost = float(row["reserved_cost_usd"])
        actual_cost = float(actual["costUsd"])
        self.telemetry.record(
            "settled", reservation_id=reservation_id, stage=row["stage"], tier=row["tier"],
            model=row["model"], cost_usd=actual_cost, token_count=actual["tokens"],
        )
        return {
            "reservationId": reservation_id,
            "status": "settled",
            "reservedCostUsd": reserved_cost,
            "actualCostUsd": actual_cost,
            "refundUsd": max(0.0, reserved_cost - actual_cost),
            "actualTokens": actual["tokens"],
            "actualRequests": actual["requests"],
            "breakdown": {k: float(v) if isinstance(v, Decimal) else v for k, v in actual.items()},
            "idempotent": False,
        }

    def release(
        self,
        *,
        tenant_id: str,
        reservation_id: str,
        reason: str = "released",
        now: Any = None,
    ) -> dict[str, Any]:
        at = _resolve_now(now)
        with _tenant_transaction(self.conn, tenant_id, "worker", at):
            rows = _rows(
                self.conn,
                "SELECT status FROM patent.gateway_reservations WHERE tenant_id = %s AND reservation_id = %s FOR UPDATE",
                (tenant_id, reservation_id),
            )
            if not rows:
                raise GatewayError("reservation_not_found", 404)
            status = rows[0]["status"]
            if status == "released":
                return {"reservationId": reservation_id, "status": "released", "idempotent": True}
            if status == "settled":
                raise GatewayError("reservation_already_settled", 409)
            _rows(
                self.conn,
                "UPDATE patent.gateway_reservations SET status = 'released', settled_at = %s WHERE reservation_id = %s",
                (at.isoformat(), reservation_id),
            )
        self.telemetry.record("released", reservation_id=reservation_id, stage=reason[:40] if reason else "released")
        return {"reservationId": reservation_id, "status": "released", "idempotent": False}

    def record_top_up(
        self,
        *,
        tenant_id: str,
        matter_id: str | None,
        resource: str,
        amount: Any,
        reason: str,
        actor_user_id: str,
        tier: str | None = None,
        stage: str | None = None,
        unit: str = "usd",
        now: Any = None,
    ) -> dict[str, Any]:
        if resource not in ("gateway_lean", "gateway_heavy", "gateway_stage"):
            raise GatewayError("topup_resource_invalid", 422)
        if tier is not None and tier not in ("lean", "heavy"):
            raise GatewayError("topup_tier_invalid", 422)
        if not isinstance(reason, str) or not reason.strip():
            raise GatewayError("reason_required", 422)
        if not isinstance(actor_user_id, str) or not actor_user_id.strip():
            raise GatewayError("actor_required", 422)
        amount_dec = _dec(amount)
        if amount_dec <= 0:
            raise GatewayError("topup_amount_invalid", 422)
        normalized_unit = str(unit).lower()
        if normalized_unit not in ("usd", "cost", "cost_usd", "tokens", "requests"):
            raise GatewayError("topup_unit_invalid", 422)
        if normalized_unit in ("cost", "cost_usd"):
            normalized_unit = "usd"
        if normalized_unit in ("token",):
            normalized_unit = "tokens"
        if normalized_unit in ("request",):
            normalized_unit = "requests"
        at = _resolve_now(now)
        with _tenant_transaction(self.conn, tenant_id, actor_user_id.strip(), at):
            if matter_id is not None:
                matter_rows = _rows(
                    self.conn, "SELECT 1 FROM patent.matters WHERE matter_id = %s AND tenant_id = %s",
                    (matter_id, tenant_id),
                )
                if not matter_rows:
                    raise GatewayError("matter_not_found", 404)
            metadata = {
                "resource": resource,
                "reason": reason.strip(),
                "tier": tier,
                "stage": stage,
                "matterId": str(matter_id) if matter_id else None,
            }
            inserted = _rows(
                self.conn,
                """
                INSERT INTO patent.usage_ledger
                    (tenant_id, matter_id, user_id, kind, quantity, unit, cost_usd, metadata, occurred_at)
                VALUES (%s, %s, %s, 'top_up', %s, %s, %s, %s, %s)
                RETURNING entry_id
                """,
                (
                    tenant_id, matter_id, actor_user_id.strip(), amount_dec, normalized_unit,
                    amount_dec if normalized_unit == "usd" else 0, Jsonb(metadata), at.isoformat(),
                ),
            )
            _rows(
                self.conn,
                "SELECT patent.record_matter_audit(%s::uuid, %s::uuid, %s::text, 'gateway_top_up_recorded', %s::text, %s::text, %s::jsonb, %s::timestamptz)",
                (
                    tenant_id, matter_id, actor_user_id.strip(), str(inserted[0]["entry_id"]),
                    reason.strip(),
                    json.dumps({
                        "resource": resource, "amount": str(amount_dec), "unit": normalized_unit,
                        "tier": tier, "stage": stage,
                    }),
                    at.isoformat(),
                ),
            )
        self.telemetry.record(
            "top_up_recorded", count=1, stage=stage, tier=tier, code=resource,
        )
        return {
            "entryId": str(inserted[0]["entry_id"]),
            "resource": resource,
            "amount": float(amount_dec),
            "unit": normalized_unit,
            "occurredAt": at.isoformat(),
        }

    def set_org_monthly_ceiling(
        self,
        *,
        tenant_id: str,
        ceiling_usd: Any,
        actor_user_id: str,
        reason: str,
        month_start: date | None = None,
        now: Any = None,
    ) -> dict[str, Any]:
        at = _resolve_now(now)
        month = month_start or at.astimezone(timezone.utc).date().replace(day=1)
        with _tenant_transaction(self.conn, tenant_id, actor_user_id.strip(), at):
            rows = _rows(
                self.conn,
                "SELECT * FROM patent.set_org_monthly_ceiling(%s, %s, %s, %s, %s, %s)",
                (tenant_id, month, _dec(ceiling_usd), actor_user_id, reason, at.isoformat()),
            )
        return {
            "tenantId": str(rows[0]["tenant_id"]),
            "monthStart": _iso(rows[0]["month_start"]),
            "ceilingUsd": float(rows[0]["ceiling_usd"]),
        }

    def record_transient_pause(
        self,
        *,
        tenant_id: str,
        matter_id: str,
        stage: str,
        tier: str,
        request_key: str,
        error_class: str,
        now: Any = None,
    ) -> dict[str, Any]:
        at = _resolve_now(now)
        if not isinstance(request_key, str) or not request_key.strip() or len(request_key) > 200:
            raise GatewayError("request_key_invalid", 422)
        error_code = error_class[:60] if isinstance(error_class, str) else "transient_error"
        with _tenant_transaction(self.conn, tenant_id, "worker", at):
            rows = _rows(
                self.conn,
                "SELECT * FROM patent.gateway_call_pauses WHERE matter_id = %s AND request_key = %s FOR UPDATE",
                (matter_id, request_key),
            )
            if not rows:
                pause_step = 1
                status = "paused_auto_retry"
                delay = RETRY_PAUSE_SECONDS[0]
                next_retry = datetime.fromtimestamp(at.timestamp() + delay, tz=timezone.utc)
                inserted = _rows(
                    self.conn,
                    """
                    INSERT INTO patent.gateway_call_pauses
                        (tenant_id, matter_id, stage, tier, request_key, attempts, transient_cycles,
                         pause_step, status, next_retry_at, last_error_class, created_at, updated_at)
                    VALUES (%s, %s, %s, %s, %s, 1, 1, %s, %s, %s, %s, %s, %s)
                    RETURNING *
                    """,
                    (
                        tenant_id, matter_id, stage, tier, request_key, pause_step, status,
                        next_retry.isoformat(), error_code, at.isoformat(), at.isoformat(),
                    ),
                )
                row = inserted[0]
            else:
                row = rows[0]
                if row["status"] == "manual_resume":
                    pause_step = 4
                    status = "manual_resume"
                    delay = None
                    next_retry = None
                else:
                    previous_step = int(row["pause_step"] or 0)
                    pause_step = min(previous_step + 1, 4)
                    if pause_step <= len(RETRY_PAUSE_SECONDS):
                        delay = RETRY_PAUSE_SECONDS[pause_step - 1]
                        status = "paused_auto_retry"
                        next_retry = datetime.fromtimestamp(at.timestamp() + delay, tz=timezone.utc)
                    else:
                        delay = None
                        status = "manual_resume"
                        next_retry = None
                _rows(
                    self.conn,
                    """
                    UPDATE patent.gateway_call_pauses
                       SET attempts = attempts + 1, transient_cycles = transient_cycles + 1,
                           pause_step = %s, status = %s, next_retry_at = %s,
                           last_error_class = %s, updated_at = %s
                     WHERE call_id = %s
                    """,
                    (
                        pause_step, status, next_retry.isoformat() if next_retry else None,
                        error_code, at.isoformat(), row["call_id"],
                    ),
                )
                row = {**row, "pause_step": pause_step, "status": status}
        self.telemetry.record(
            "retry_paused", stage=stage, tier=tier, code=status,
            retry_after_seconds=delay, count=pause_step,
        )
        return {
            "status": status,
            "pauseStep": pause_step,
            "delaySeconds": delay,
            "nextRetryAt": next_retry.isoformat() if next_retry else None,
            "manualResumeRequired": status == "manual_resume",
            "lastErrorClass": error_code,
        }

    def pause_decision(
        self,
        *,
        tenant_id: str,
        matter_id: str,
        request_key: str,
        now: Any = None,
    ) -> dict[str, Any]:
        at = _resolve_now(now)
        with _tenant_transaction(self.conn, tenant_id, "worker", at):
            rows = _rows(
                self.conn,
                "SELECT * FROM patent.gateway_call_pauses WHERE tenant_id = %s AND matter_id = %s AND request_key = %s",
                (tenant_id, matter_id, request_key),
            )
        if not rows:
            return {"blocked": False, "status": "waiting", "manualResumeRequired": False, "nextRetryAt": None}
        row = rows[0]
        status = row["status"]
        next_retry = row["next_retry_at"]
        if status == "manual_resume":
            return {
                "blocked": True, "status": "manual_resume", "manualResumeRequired": True,
                "nextRetryAt": None, "pauseStep": int(row["pause_step"] or 0),
            }
        if status == "paused_auto_retry" and isinstance(next_retry, datetime) and next_retry > at:
            return {
                "blocked": True, "status": "paused_auto_retry", "manualResumeRequired": False,
                "nextRetryAt": _iso(next_retry), "pauseStep": int(row["pause_step"] or 0),
            }
        return {
            "blocked": False, "status": status, "manualResumeRequired": False,
            "nextRetryAt": _iso(next_retry) if next_retry else None,
            "pauseStep": int(row["pause_step"] or 0),
        }

    def manual_resume(
        self,
        *,
        tenant_id: str,
        matter_id: str,
        request_key: str,
        operator: str,
        now: Any = None,
    ) -> dict[str, Any]:
        if not isinstance(operator, str) or not operator.strip():
            raise GatewayError("operator_required", 422)
        at = _resolve_now(now)
        with _tenant_transaction(self.conn, tenant_id, operator.strip(), at):
            rows = _rows(
                self.conn,
                "SELECT * FROM patent.gateway_call_pauses WHERE tenant_id = %s AND matter_id = %s AND request_key = %s FOR UPDATE",
                (tenant_id, matter_id, request_key),
            )
            if not rows:
                raise GatewayError("paused_call_not_found", 404)
            _rows(
                self.conn,
                """
                UPDATE patent.gateway_call_pauses
                   SET status = 'waiting', pause_step = 0, next_retry_at = NULL,
                       transient_cycles = 0, updated_at = %s
                 WHERE call_id = %s
                """,
                (at.isoformat(), rows[0]["call_id"]),
            )
            _rows(
                self.conn,
                "SELECT patent.record_matter_audit(%s::uuid, %s::uuid, %s::text, 'gateway_manual_resume', %s::text, NULL::text, '{}'::jsonb, %s::timestamptz)",
                (tenant_id, matter_id, operator.strip(), str(rows[0]["call_id"]), at.isoformat()),
            )
        self.telemetry.record("manual_resume", code="manual_resume", count=1)
        return {"status": "waiting", "manualResumeRequired": False, "nextRetryAt": None}

    def summary(self, *, tenant_id: str, matter_id: str, now: Any = None) -> dict[str, Any]:
        at = _resolve_now(now)
        with _tenant_transaction(self.conn, tenant_id, "worker", at):
            rows = _rows(
                self.conn,
                "SELECT * FROM patent.gateway_reservations WHERE tenant_id = %s AND matter_id = %s ORDER BY created_at, reservation_id",
                (tenant_id, matter_id),
            )
        totals = {"reserved": 0.0, "settled": 0.0, "released": 0.0, "tokens": 0, "requests": 0}
        for row in rows:
            if row["status"] == "settled":
                totals["settled"] += float(row["actual_cost_usd"] or 0)
                totals["tokens"] += int(row["actual_tokens"] or 0)
                totals["requests"] += int(row["actual_requests"] or 0)
            elif row["status"] == "reserved":
                totals["reserved"] += float(row["reserved_cost_usd"] or 0)
                totals["tokens"] += int(row["reserved_tokens"] or 0)
                totals["requests"] += int(row["reserved_requests"] or 0)
            elif row["status"] == "released":
                totals["released"] += 1
        return {"reservations": len(rows), "totals": totals}


# ---------------------------------------------------------------------------
# Retry policy and circuit breaker.
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class RetryPolicy:
    max_retries: int = MAX_RETRIES
    base_delay: float = 1.0
    max_backoff: float = MAX_BACKOFF_SECONDS
    max_retry_after: int = MAX_RETRY_AFTER_SECONDS

    def __post_init__(self) -> None:
        if self.max_retries < 0 or self.max_retries > 3:
            raise ValueError("max_retries_must_be_at_most_3")
        if self.max_backoff > MAX_BACKOFF_SECONDS:
            raise ValueError("max_backoff_exceeds_60s")


def parse_retry_after(value: str | None, now: datetime) -> float | None:
    if not value:
        return None
    text = str(value).strip()
    if text.isdigit():
        return float(int(text))
    try:
        from email.utils import parsedate_to_datetime
        parsed = parsedate_to_datetime(text)
        if parsed.tzinfo is None:
            parsed = parsed.replace(tzinfo=timezone.utc)
        return max(0.0, parsed.timestamp() - now.timestamp())
    except (TypeError, ValueError):
        return None


def compute_backoff(
    attempt: int,
    *,
    policy: RetryPolicy | None = None,
    jitter: Callable[[], float] | None = None,
    rng: Any = None,
) -> float:
    selected = policy or RetryPolicy()
    base = selected.base_delay * (2 ** max(0, attempt))
    if jitter is not None:
        jitter_value = float(jitter())
    else:
        source = rng if rng is not None else __import__("random")
        jitter_value = float(source.random())
    delay = base + (jitter_value * selected.base_delay)
    return max(0.0, min(selected.max_backoff, delay))


def is_transient_status(status_code: int) -> bool:
    return status_code in (408, 429) or 500 <= status_code <= 599


@dataclass
class _BreakerState:
    consecutive: int = 0
    rate_429: list[float] = field(default_factory=list)
    state: str = "closed"
    open_until: float = 0.0
    half_open_probe: bool = False


class CircuitBreaker:
    def __init__(
        self,
        clock: Callable[[], datetime] | None = None,
        *,
        consecutive_limit: int = CIRCUIT_CONSECUTIVE_FAILURES,
        rate_limit_count: int = CIRCUIT_RATE_LIMIT_COUNT,
        rate_limit_window: int = CIRCUIT_RATE_LIMIT_WINDOW_SECONDS,
        cooldown_seconds: int = CIRCUIT_COOLDOWN_SECONDS,
    ):
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.consecutive_limit = consecutive_limit
        self.rate_limit_count = rate_limit_count
        self.rate_limit_window = rate_limit_window
        self.cooldown_seconds = cooldown_seconds
        self._states: dict[str, _BreakerState] = {}

    def _now(self) -> float:
        current = self.clock()
        if current.tzinfo is None:
            current = current.replace(tzinfo=timezone.utc)
        return current.timestamp()

    def state_for(self, model: str) -> _BreakerState:
        return self._states.setdefault(model, _BreakerState())

    def before_request(self, model: str) -> None:
        state = self.state_for(model)
        now = self._now()
        if state.state == "closed":
            return
        if state.half_open_probe:
            raise CircuitOpenError(datetime.fromtimestamp(state.open_until, tz=timezone.utc), model)
        if state.state == "open" and now < state.open_until:
            raise CircuitOpenError(datetime.fromtimestamp(state.open_until, tz=timezone.utc), model)
        state.state = "half_open"
        state.half_open_probe = True

    def record_success(self, model: str) -> None:
        state = self.state_for(model)
        state.consecutive = 0
        state.rate_429 = []
        state.state = "closed"
        state.open_until = 0.0
        state.half_open_probe = False

    def record_failure(self, model: str, *, status_code: int | None = None, transient: bool = True) -> None:
        if not transient:
            return
        state = self.state_for(model)
        now = self._now()
        if state.state == "half_open" or state.half_open_probe:
            state.state = "open"
            state.open_until = now + self.cooldown_seconds
            state.half_open_probe = False
            state.consecutive = max(state.consecutive + 1, 1)
            return
        state.consecutive += 1
        if status_code == 429:
            state.rate_429.append(now)
        cutoff = now - self.rate_limit_window
        state.rate_429 = [stamp for stamp in state.rate_429 if stamp >= cutoff]
        if state.consecutive >= self.consecutive_limit or len(state.rate_429) >= self.rate_limit_count:
            state.state = "open"
            state.open_until = now + self.cooldown_seconds
            state.half_open_probe = False

    def cooldown_remaining(self, model: str) -> float:
        state = self.state_for(model)
        if state.state != "open":
            return 0.0
        return max(0.0, state.open_until - self._now())


# ---------------------------------------------------------------------------
# Gateway client over the injectable httpx transport boundary.
# ---------------------------------------------------------------------------


@dataclass
class GatewayCallResult:
    status: str
    stage: str
    tier: str
    model: str
    reservation_id: str | None = None
    request_id: str | None = None
    content: Any = None
    usage: dict[str, Any] | None = None
    cost_usd: float | None = None
    warnings: list[int] = field(default_factory=list)
    attempts: int = 0
    provider: str | None = None
    code: str | None = None
    status_code: int | None = None
    next_retry_at: datetime | None = None
    delay_seconds: float | None = None
    manual_resume_required: bool = False
    response_body: Any = None


class GatewayClient:
    def __init__(
        self,
        *,
        policy: GatewayPolicy,
        ledger: GatewayLedger,
        transport: httpx.AsyncBaseTransport | None = None,
        api_key: str | None = None,
        clock: Callable[[], datetime] | None = None,
        sleep: Callable[[float], Any] | None = None,
        telemetry: ContentFreeTelemetry | None = None,
        breaker: CircuitBreaker | None = None,
        retry_policy: RetryPolicy | None = None,
        jitter: Callable[[], float] | None = None,
        on_delayed_command: Callable[[datetime, float], Any] | None = None,
        authorization_check: Callable[[StageConfig], None] | None = None,
    ):
        self.authorization_check = authorization_check
        self.policy = policy
        self.ledger = ledger
        self.transport = transport or httpx.AsyncHTTPTransport()
        self.api_key = api_key
        self.clock = clock or (lambda: datetime.now(timezone.utc))
        self.sleep = sleep or _async_sleep
        self.telemetry = telemetry or ContentFreeTelemetry("gateway")
        self.breaker = breaker or CircuitBreaker(self.clock)
        self.retry_policy = retry_policy or RetryPolicy()
        self.jitter = jitter
        self.on_delayed_command = on_delayed_command

    def _now(self) -> datetime:
        current = self.clock()
        if current.tzinfo is None:
            current = current.replace(tzinfo=timezone.utc)
        return current

    async def _maybe_await(self, value: Any) -> Any:
        import inspect
        if inspect.isawaitable(value):
            return await value
        return value

    async def call(
        self,
        *,
        tenant_id: str,
        matter_id: str,
        stage: str,
        tier: str,
        messages: list[dict[str, str]],
        session_affinity: str,
        input_tokens: int,
        request_id: str | None = None,
        revision_id: str | None = None,
        phase: str | None = None,
        request_key: str | None = None,
        max_output_tokens: int | None = None,
        output_schema: dict[str, Any] | None = None,
        resume: bool = False,
    ) -> GatewayCallResult:
        now = self._now()
        # Startup/catalog eligibility is rechecked before every call, including HITL resume.
        config = self.policy.assert_stage_allowed(stage, tier, resume=resume)
        if self.authorization_check is None:
            raise GatewayPolicyError("inference_authorization_required", 403)
        self.authorization_check(config)
        try:
            request = build_gateway_request(
                stage, tier, messages=messages, session_affinity=session_affinity,
                api_key=self.api_key, output_schema=output_schema,
                max_output_tokens=max_output_tokens, policy=self.policy, resume=resume,
            )
        except GatewayError:
            self.telemetry.record(
                "request_blocked_policy", stage=stage, tier=tier, model=config.model, code="policy_blocked",
            )
            raise
        if request_key:
            decision = self.ledger.pause_decision(
                tenant_id=tenant_id, matter_id=matter_id, request_key=request_key, now=now,
            )
            if decision["blocked"]:
                status = "manual_resume_required" if decision["manualResumeRequired"] else "paused"
                code = "manual_resume_required" if decision["manualResumeRequired"] else "auto_retry_not_due"
                self.telemetry.record(
                    "call_deferred_by_pause", stage=stage, tier=tier, model=config.model, code=code,
                )
                next_retry = datetime.fromisoformat(decision["nextRetryAt"]) if decision.get("nextRetryAt") else None
                return GatewayCallResult(
                    status=status, stage=stage, tier=tier, model=config.model,
                    code=code, next_retry_at=next_retry,
                    manual_resume_required=bool(decision["manualResumeRequired"]),
                    request_id=request_id,
                )
        # Circuit breaker fails closed before spending or making an outbound call.
        self.breaker.before_request(config.model)
        selected_tier = tier
        try:
            reservation = self.ledger.reserve(
                tenant_id=tenant_id, matter_id=matter_id, stage=stage, tier=selected_tier,
                input_tokens=input_tokens, revision_id=revision_id, phase=phase,
                request_id=request_id, max_output_tokens=max_output_tokens, now=now,
            )
        except GatewayError:
            raise
        if not reservation["allowed"]:
            code = reservation.get("code") or "reservation_denied"
            status_code = int(reservation.get("statusCode") or 402)
            self.telemetry.record(
                "cap_denied", stage=stage, tier=tier, model=config.model, code=code,
            )
            if code == "input_ceiling_exceeded":
                raise GatewayPolicyError(code, status_code, reservation.get("details") or {})
            raise GatewayCapError(code, status_code, reservation.get("details") or {})
        reservation_id = reservation["reservationId"]
        warnings = list(reservation.get("warnings") or [])
        limits = build_usage_limits(config)
        attempts = 0
        last_error_class = "transient_error"
        raw_body = json.dumps(request.body, separators=(",", ":")).encode("utf-8")
        self.telemetry.record(
            "request_started", reservation_id=reservation_id, stage=stage, tier=tier,
            model=config.model, warning_level=warnings[-1] if warnings else None,
        )
        while attempts <= self.retry_policy.max_retries:
            attempts += 1
            now = self._now()
            http_request = httpx.Request(
                method=request.method,
                url=request.url,
                headers=dict(request.headers),
                content=raw_body,
            )
            # Enforce the wire envelope at the transport boundary too.
            _validate_wire_headers(http_request.headers)
            try:
                self.authorization_check(config)
            except Exception:
                self.ledger.release(
                    tenant_id=tenant_id, reservation_id=reservation_id,
                    reason="authorization_revoked", now=now,
                )
                raise
            try:
                response = await self.transport.handle_async_request(http_request)
                response_body_bytes = await response.aread()
            except (httpx.TimeoutException, httpx.TransportError, TimeoutError, OSError) as exc:
                last_error_class = type(exc).__name__
                self.breaker.record_failure(config.model, transient=True)
                delay_decision = await self._handle_transient_retry(
                    attempts=attempts, stage=stage, tier=tier, config=config,
                    reservation_id=reservation_id, tenant_id=tenant_id, matter_id=matter_id,
                    request_key=request_key, error_class=last_error_class, now=now,
                    retry_after=None,
                )
                if isinstance(delay_decision, GatewayCallResult):
                    return delay_decision
                if delay_decision == "retry":
                    continue
                return delay_decision
            body: Any = None
            if response_body_bytes:
                try:
                    body = json.loads(response_body_bytes.decode("utf-8"))
                except (UnicodeDecodeError, json.JSONDecodeError):
                    body = None
            if response.status_code == 200 and isinstance(body, Mapping):
                if _is_refusal(body):
                    self.breaker.record_failure(config.model, transient=False)
                    self.ledger.release(
                        tenant_id=tenant_id, reservation_id=reservation_id, reason="refusal", now=now,
                    )
                    self.telemetry.record(
                        "refusal", reservation_id=reservation_id, stage=stage, tier=tier,
                        model=config.model, code="gateway_refusal",
                    )
                    raise GatewayRefusalError("gateway_refusal", 422, {"stage": stage, "model": config.model})
                provider = _final_provider(body)
                if provider is not None:
                    try:
                        assert_provider_allowed(config.model, provider)
                    except GatewayError:
                        self.ledger.release(
                            tenant_id=tenant_id, reservation_id=reservation_id, reason="provider_policy", now=now,
                        )
                        raise GatewayPolicyError("provider_route_not_allowed", 400, {"provider": provider})
                if _zdr_explicitly_disabled(body):
                    self.ledger.release(
                        tenant_id=tenant_id, reservation_id=reservation_id, reason="zdr_disabled", now=now,
                    )
                    raise GatewayPolicyError("zdr_not_enforced", 400)
                usage = parse_gateway_usage(body)
                try:
                    enforce_usage_limits(limits, usage)
                except GatewayCapError:
                    self.breaker.record_failure(config.model, transient=False)
                    try:
                        self.ledger.settle(
                            tenant_id=tenant_id, reservation_id=reservation_id, usage=usage, now=now,
                        )
                    except GatewayError:
                        self.ledger.release(
                            tenant_id=tenant_id, reservation_id=reservation_id, reason="usage_fuse", now=now,
                        )
                    self.telemetry.record(
                        "usage_fuse", reservation_id=reservation_id, stage=stage, tier=tier,
                        model=config.model, code="usage_limit_exceeded",
                    )
                    raise
                try:
                    settlement = self.ledger.settle(
                        tenant_id=tenant_id, reservation_id=reservation_id, usage=usage, now=now,
                    )
                except GatewayError:
                    self.ledger.release(
                        tenant_id=tenant_id, reservation_id=reservation_id, reason="settlement_failed", now=now,
                    )
                    raise
                self.breaker.record_success(config.model)
                content = _extract_content(body)
                self.telemetry.record(
                    "request_succeeded", reservation_id=reservation_id, stage=stage, tier=tier,
                    model=config.model, cost_usd=settlement["actualCostUsd"],
                    token_count=settlement["actualTokens"], warning_level=warnings[-1] if warnings else None,
                    code=provider or "unknown_provider",
                )
                return GatewayCallResult(
                    status="success", stage=stage, tier=tier, model=config.model,
                    reservation_id=reservation_id, request_id=request_id, content=content,
                    usage=usage, cost_usd=settlement["actualCostUsd"], warnings=warnings,
                    attempts=attempts, provider=provider, status_code=200, response_body=body,
                )
            error_code = _extract_error_code(body)
            if response.status_code in (401, 403):
                self.breaker.record_failure(config.model, transient=False)
                self.ledger.release(
                    tenant_id=tenant_id, reservation_id=reservation_id, reason="auth_failed", now=now,
                )
                self.telemetry.record(
                    "auth_failed", reservation_id=reservation_id, stage=stage, tier=tier,
                    model=config.model, status_code=response.status_code, code=error_code,
                )
                raise GatewayAuthError(error_code or "gateway_auth_failed", response.status_code)
            if is_transient_status(response.status_code):
                last_error_class = f"http_{response.status_code}"
                self.breaker.record_failure(config.model, status_code=response.status_code, transient=True)
                retry_after = parse_retry_after(response.headers.get("retry-after"), now)
                delay_decision = await self._handle_transient_retry(
                    attempts=attempts, stage=stage, tier=tier, config=config,
                    reservation_id=reservation_id, tenant_id=tenant_id, matter_id=matter_id,
                    request_key=request_key, error_class=last_error_class, now=now,
                    retry_after=retry_after,
                )
                if isinstance(delay_decision, GatewayCallResult):
                    return delay_decision
                if delay_decision == "retry":
                    continue
                return delay_decision
            # Non-transient policy/request/refusal failures fail closed with zero retry/downgrade.
            self.breaker.record_failure(config.model, transient=False)
            self.ledger.release(
                tenant_id=tenant_id, reservation_id=reservation_id, reason="policy_failed", now=now,
            )
            if error_code in {"no_zdr_providers_available", "invalid_request_error", "policy_violation"} or response.status_code == 400:
                self.telemetry.record(
                    "policy_failed", reservation_id=reservation_id, stage=stage, tier=tier,
                    model=config.model, status_code=response.status_code, code=error_code,
                )
                raise GatewayPolicyError(error_code or "gateway_policy_failed", response.status_code)
            self.telemetry.record(
                "request_failed", reservation_id=reservation_id, stage=stage, tier=tier,
                model=config.model, status_code=response.status_code, code=error_code,
            )
            raise GatewayError(error_code or "gateway_request_failed", response.status_code)
        # Defensive fail-closed after loop exhaustion.
        self.ledger.release(tenant_id=tenant_id, reservation_id=reservation_id, reason="retry_loop_exhausted", now=now)
        raise GatewayError("gateway_retry_loop_exhausted", 503)

    async def _handle_transient_retry(
        self,
        *,
        attempts: int,
        stage: str,
        tier: str,
        config: StageConfig,
        reservation_id: str,
        tenant_id: str,
        matter_id: str,
        request_key: str | None,
        error_class: str,
        now: datetime,
        retry_after: float | None,
    ) -> Any:
        if retry_after is not None and retry_after > self.retry_policy.max_retry_after:
            self.ledger.release(
                tenant_id=tenant_id, reservation_id=reservation_id, reason="retry_after_delayed", now=now,
            )
            not_before = datetime.fromtimestamp(now.timestamp() + retry_after, tz=timezone.utc)
            if self.on_delayed_command is not None:
                await self._maybe_await(self.on_delayed_command(not_before, retry_after))
            self.telemetry.record(
                "delayed_command", stage=stage, tier=tier, model=config.model,
                retry_after_seconds=retry_after, code="retry_after_exceeds_300s",
            )
            return GatewayCallResult(
                status="delayed", stage=stage, tier=tier, model=config.model,
                reservation_id=None, attempts=attempts, code="retry_after_exceeds_300s",
                next_retry_at=not_before, delay_seconds=retry_after, status_code=429,
            )
        if attempts <= self.retry_policy.max_retries:
            if retry_after is not None and retry_after > 0:
                delay = min(float(retry_after), float(self.retry_policy.max_retry_after))
            else:
                delay = compute_backoff(attempts - 1, policy=self.retry_policy, jitter=self.jitter)
            self.telemetry.record(
                "retry_scheduled", stage=stage, tier=tier, model=config.model,
                retry_attempt=attempts, retry_after_seconds=delay, code=error_class,
            )
            await self._maybe_await(self.sleep(delay))
            return "retry"
        self.ledger.release(
            tenant_id=tenant_id, reservation_id=reservation_id, reason="retries_exhausted", now=now,
        )
        if request_key:
            decision = self.ledger.record_transient_pause(
                tenant_id=tenant_id, matter_id=matter_id, stage=stage, tier=tier,
                request_key=request_key, error_class=error_class, now=now,
            )
        else:
            decision = {
                "status": "paused_auto_retry", "pauseStep": 1,
                "delaySeconds": RETRY_PAUSE_SECONDS[0],
                "nextRetryAt": datetime.fromtimestamp(now.timestamp() + RETRY_PAUSE_SECONDS[0], tz=timezone.utc).isoformat(),
                "manualResumeRequired": False,
            }
        manual = bool(decision.get("manualResumeRequired"))
        next_retry = datetime.fromisoformat(decision["nextRetryAt"]) if decision.get("nextRetryAt") else None
        self.telemetry.record(
            "request_paused", stage=stage, tier=tier, model=config.model, attempts=attempts,
            code=decision["status"], retry_after_seconds=decision.get("delaySeconds"),
        )
        return GatewayCallResult(
            status="manual_resume_required" if manual else "paused",
            stage=stage, tier=tier, model=config.model, reservation_id=None,
            attempts=attempts, code=decision["status"], next_retry_at=next_retry,
            delay_seconds=decision.get("delaySeconds"), manual_resume_required=manual,
            status_code=429, request_id=None,
        )


async def _async_sleep(seconds: float) -> None:
    await __import__("asyncio").sleep(seconds)


def _validate_wire_headers(headers: httpx.Headers) -> None:
    for header in headers.keys():
        lowered = header.lower()
        if lowered not in ALLOWED_WIRE_HEADERS:
            raise GatewayPolicyError("gateway_headers_not_allowed", 400, {"header": lowered})
        if any(marker in lowered for marker in FORBIDDEN_HEADER_MARKERS):
            raise GatewayPolicyError("gateway_byok_blocked", 400, {"header": lowered})


def _is_refusal(body: Mapping[str, Any]) -> bool:
    if body.get("refusal") not in (None, False, ""):
        return True
    error = body.get("error")
    if isinstance(error, Mapping) and str(error.get("code", "")).lower() in {"refusal", "content_filter", "safety"}:
        return True
    choices = body.get("choices")
    if isinstance(choices, list):
        for choice in choices:
            if isinstance(choice, Mapping) and str(choice.get("finish_reason", "")).lower() in {
                "content_filter", "refusal", "safety",
            }:
                return True
    return False


def _final_provider(body: Mapping[str, Any]) -> str | None:
    metadata = body.get("providerMetadata")
    if not isinstance(metadata, Mapping):
        return None
    gateway = metadata.get("gateway")
    if not isinstance(gateway, Mapping):
        return None
    routing = gateway.get("routing")
    if isinstance(routing, Mapping):
        provider = routing.get("finalProvider")
        if isinstance(provider, str) and provider:
            return provider
    provider = gateway.get("provider")
    return provider if isinstance(provider, str) and provider else None


def _zdr_explicitly_disabled(body: Mapping[str, Any]) -> bool:
    metadata = body.get("providerMetadata")
    if not isinstance(metadata, Mapping):
        return False
    gateway = metadata.get("gateway")
    if not isinstance(gateway, Mapping):
        return False
    if "enabledZeroDataRetention" in gateway and gateway.get("enabledZeroDataRetention") is not True:
        return True
    return False


def _extract_content(body: Mapping[str, Any]) -> Any:
    choices = body.get("choices")
    if isinstance(choices, list) and choices:
        first = choices[0]
        if isinstance(first, Mapping):
            message = first.get("message")
            if isinstance(message, Mapping):
                return message.get("content")
    return None


def _extract_error_code(body: Any) -> str | None:
    if not isinstance(body, Mapping):
        return None
    error = body.get("error")
    if isinstance(error, Mapping):
        for key in ("code", "type"):
            value = error.get(key)
            if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", value):
                return value
    for key in ("code", "error_code"):
        value = body.get(key)
        if isinstance(value, str) and re.fullmatch(r"[A-Za-z0-9_.-]{1,80}", value):
            return value
    return None


__all__ = [
    "ALLOWED_WIRE_HEADERS",
    "ANTHROPIC_PROVIDERS",
    "BLOCKED_MODELS",
    "BLOCKED_PROVIDERS",
    "CIRCUIT_CONSECUTIVE_FAILURES",
    "CIRCUIT_COOLDOWN_SECONDS",
    "CIRCUIT_RATE_LIMIT_COUNT",
    "CIRCUIT_RATE_LIMIT_WINDOW_SECONDS",
    "CircuitBreaker",
    "CircuitOpenError",
    "DEFAULT_PRICING_VERSION",
    "FORBIDDEN_BODY_KEYS",
    "GATEWAY_BASE_URL",
    "GATEWAY_URL",
    "GatewayAuthError",
    "GatewayCallResult",
    "GatewayCapError",
    "GatewayClient",
    "GatewayError",
    "GatewayLedger",
    "GatewayPolicy",
    "GatewayPolicyError",
    "GatewayRefusalError",
    "GatewayRequest",
    "INPUT_CEILINGS",
    "MATTER_CAPS",
    "MAX_BACKOFF_SECONDS",
    "MAX_RETRIES",
    "OPENAI_PROVIDERS",
    "RETRY_PAUSE_SECONDS",
    "RetryPolicy",
    "STAGE_BUDGETS",
    "STAGE_MATRIX",
    "STAGE_ORDER",
    "StageConfig",
    "assert_model_allowed",
    "assert_provider_allowed",
    "build_gateway_request",
    "build_usage_limits",
    "compute_actual_cost",
    "compute_backoff",
    "compute_worst_case_reservation",
    "default_gateway_catalog",
    "enforce_usage_limits",
    "is_transient_status",
    "load_pricing_config",
    "parse_gateway_usage",
    "parse_retry_after",
    "select_tier",
    "stage_config",
    "validate_gateway_catalog",
    "validate_gateway_request",
]
