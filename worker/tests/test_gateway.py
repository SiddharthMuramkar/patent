"""Synthetic tests for US Audited ZDR Gateway routing, ledger and resilience."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from decimal import Decimal
import hashlib
import json
import logging
import os
from pathlib import Path
import unittest
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import psycopg
from psycopg.rows import dict_row

from patent_worker.dbos_durability import ContentFreeTelemetry
from patent_worker.gateway import (
    ANTHROPIC_PROVIDERS,
    BLOCKED_MODELS,
    BLOCKED_PROVIDERS,
    CIRCUIT_CONSECUTIVE_FAILURES,
    CircuitBreaker,
    CircuitOpenError,
    GATEWAY_URL,
    GOOGLE_PROVIDERS,
    GatewayAuthError,
    GatewayCapError,
    GatewayClient,
    GatewayLedger,
    GatewayPolicy,
    GatewayPolicyError,
    GatewayRefusalError,
    INPUT_CEILINGS,
    MATTER_CAPS,
    OPENAI_PROVIDERS,
    RETRY_PAUSE_SECONDS,
    RetryPolicy,
    STAGE_BUDGETS,
    STAGE_MATRIX,
    assert_model_allowed,
    assert_provider_allowed,
    build_gateway_request,
    build_usage_limits,
    compute_actual_cost,
    compute_backoff,
    default_gateway_catalog,
    parse_gateway_usage,
    select_tier,
    stage_config,
    validate_gateway_catalog,
    validate_gateway_request,
)


ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")


def db_dsn(dbname: str, role: str | None = None) -> str:
    assert ADMIN_URL
    url = urlsplit(ADMIN_URL)
    host = url.hostname
    port = url.port or 5432
    user = role or url.username or "postgres"
    password = f":{url.password}" if (role is None and url.password) else ""
    query = f"?{url.query}" if url.query else ""
    return f"postgresql://{user}{password}@{host}:{port}/{dbname}{query}"


def iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


class FakeClock:
    def __init__(self, value: datetime):
        self.current = value

    def __call__(self) -> datetime:
        return self.current

    def advance(self, seconds: float) -> None:
        self.current = self.current + timedelta(seconds=seconds)


class SleepRecorder:
    def __init__(self):
        self.sleeps: list[float] = []

    async def __call__(self, seconds: float) -> None:
        self.sleeps.append(seconds)


def success_response(
    *,
    content: str = "synthetic gateway output",
    input_tokens: int = 20,
    output_tokens: int = 10,
    provider: str = "openai",
    provider_enabled: bool = True,
    refusal: bool = False,
) -> httpx.Response:
    return httpx.Response(200, json={
        "id": "synthetic-completion",
        "model": "synthetic",
        "providerMetadata": {
            "gateway": {
                "enabledZeroDataRetention": provider_enabled,
                "routing": {"finalProvider": provider},
            },
        },
        "choices": [{
            "index": 0,
            "finish_reason": "content_filter" if refusal else "stop",
            "message": {"role": "assistant", "content": content},
        }],
        "usage": {
            "prompt_tokens": input_tokens,
            "completion_tokens": output_tokens,
            "prompt_tokens_details": {"cached_tokens": 0},
        },
    })


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class GatewayTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"gateway_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(f'CREATE DATABASE "{cls.dbname}" OWNER patent_schema')
        cls.addClassCleanup(cls.drop_test_database)
        cls.admin = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.admin.close)
        cls.admin.execute((ROOT / "db/bootstrap-roles.sql").read_text())
        cls.schema = psycopg.connect(db_dsn(cls.dbname, "patent_schema"), autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.schema.close)
        for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
            cls.schema.execute(migration.read_text())
        cls.worker = psycopg.connect(db_dsn(cls.dbname, "patent_worker"), autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.worker.close)
        cls.web = psycopg.connect(db_dsn(cls.dbname, "patent_web"), autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.web.close)

    @classmethod
    def drop_test_database(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(f'DROP DATABASE IF EXISTS "{cls.dbname}" WITH (FORCE)')

    def fixture_matter(self, now: datetime | None = None):
        at = now or datetime(2026, 3, 1, 12, 0, 0, tzinfo=timezone.utc)
        user = f"gw_user_{uuid4().hex[:10]}"
        with self.web.transaction():
            self.web.execute("SELECT set_config('app.now', %s, true)", (iso(at),))
            rows = self.web.execute(
                "SELECT * FROM patent.provision_identity(%s, %s, %s, %s, %s)",
                (user, None, None, None, iso(at)),
            ).fetchall()
        tenant_id = rows[0]["tenant_id"]
        matter_id = uuid4()
        revision_id = uuid4()
        with self.web.transaction():
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true), set_config('app.now', %s, true)",
                (str(tenant_id), user, iso(at)),
            )
            self.web.execute(
                """INSERT INTO patent.matters
                     (matter_id, tenant_id, title, owner_user_id, created_by_user_id, created_at, updated_at)
                   VALUES (%s, %s, %s, %s, %s, %s, %s)""",
                (matter_id, tenant_id, "Synthetic gateway matter", user, user, iso(at), iso(at)),
            )
            self.web.execute(
                """INSERT INTO patent.matter_members
                     (member_id, tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at)
                   VALUES (%s, %s, %s, %s, 'matter_lead', false, %s, %s)""",
                (uuid4(), tenant_id, matter_id, user, user, iso(at)),
            )
        return str(tenant_id), str(matter_id), str(revision_id), user

    def tenant_query(self, conn, tenant_id, user_id, now, query, params=()):
        with conn.transaction():
            conn.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true), set_config('app.now', %s, true)",
                (str(tenant_id), user_id or "worker", iso(now)),
            )
            cursor = conn.execute(query, params)
            if cursor.description is None:
                return []
            return cursor.fetchall()

    def test_exact_stage_matrix_catalog_policy_and_wire_envelope_blocks(self):
        expected = {
            ("lean", "extract"): ("anthropic/claude-haiku-4.5", "low", 8000, 0.0, 90_000, ANTHROPIC_PROVIDERS),
            ("lean", "interview_draft"): ("anthropic/claude-sonnet-4.5", "high", 16000, 0.0, 200_000, ANTHROPIC_PROVIDERS),
            ("lean", "trajectory_guard"): ("anthropic/claude-haiku-4.5", "low", 4000, 0.0, 90_000, ANTHROPIC_PROVIDERS),
            ("lean", "structured_verify"): ("openai/gpt-4.1-mini", "medium", 6000, 0.0, 250_000, OPENAI_PROVIDERS),
            ("lean", "reasoned_verify"): ("google/gemini-2.5-pro", "high", 12000, 0.0, 250_000, GOOGLE_PROVIDERS),
            ("heavy", "extract"): ("anthropic/claude-sonnet-4.5", "low", 8000, 0.0, 90_000, ANTHROPIC_PROVIDERS),
            ("heavy", "interview_draft"): ("anthropic/claude-opus-4.5", "high", 16000, 0.0, 200_000, ANTHROPIC_PROVIDERS),
            ("heavy", "trajectory_guard"): ("openai/gpt-4.1-mini", "medium", 4000, 0.0, 90_000, OPENAI_PROVIDERS),
            ("heavy", "structured_verify"): ("openai/gpt-4.1", "medium", 6000, 0.0, 250_000, OPENAI_PROVIDERS),
            ("heavy", "reasoned_verify"): ("google/gemini-2.5-pro", "high", 12000, 0.0, 250_000, GOOGLE_PROVIDERS),
        }
        for (tier, stage), values in expected.items():
            config = stage_config(stage, tier)
            self.assertEqual(
                (config.model, config.effort, config.max_output_tokens, config.temperature,
                 config.input_ceiling, list(config.provider_allowlist)),
                values,
            )
        self.assertEqual(ANTHROPIC_PROVIDERS, ["anthropic", "vertexAnthropic", "bedrock"])
        self.assertEqual(OPENAI_PROVIDERS, ["openai"])
        self.assertEqual(select_tier(), "lean")
        self.assertEqual(select_tier(heavy_enabled=True), "heavy")
        self.assertEqual(MATTER_CAPS["lean"]["costUsd"], Decimal("1.50"))
        self.assertEqual(MATTER_CAPS["heavy"]["costUsd"], Decimal("7.50"))
        self.assertEqual(STAGE_BUDGETS["lean"]["verification"]["requests"], 7)
        self.assertEqual(STAGE_BUDGETS["heavy"]["verification"]["requests"], 19)
        self.assertEqual(sum(v["costUsd"] for v in STAGE_BUDGETS["lean"].values()), Decimal("1.50"))
        self.assertEqual(sum(v["tokens"] for v in STAGE_BUDGETS["lean"].values()), 1_200_000)
        self.assertEqual(sum(v["requests"] for v in STAGE_BUDGETS["lean"].values()), 24)
        self.assertEqual(sum(v["costUsd"] for v in STAGE_BUDGETS["heavy"].values()), Decimal("7.50"))
        self.assertEqual(sum(v["tokens"] for v in STAGE_BUDGETS["heavy"].values()), 2_000_000)
        self.assertEqual(sum(v["requests"] for v in STAGE_BUDGETS["heavy"].values()), 40)

        catalog = default_gateway_catalog()
        policy = GatewayPolicy(catalog=catalog)
        self.assertEqual(policy.preflight()["stages"], 10)
        validate_gateway_catalog(catalog)

        request = build_gateway_request(
            "extract", "lean",
            messages=[{"role": "user", "content": "synthetic prompt"}],
            session_affinity="sess-opaque-0001",
            api_key="gateway-synthetic-key",
            policy=policy,
        )
        self.assertEqual(request.method, "POST")
        self.assertEqual(request.url, GATEWAY_URL)
        self.assertEqual(request.headers, {
            "authorization": "Bearer gateway-synthetic-key",
            "content-type": "application/json",
            "x-session-affinity": "sess-opaque-0001",
        })
        self.assertEqual(set(request.body), {
            "model", "messages", "max_tokens", "temperature", "reasoning_effort", "stream", "providerOptions",
        })
        self.assertEqual(request.body["model"], "anthropic/claude-haiku-4.5")
        self.assertEqual(request.body["max_tokens"], 8000)
        self.assertEqual(request.body["temperature"], 0.0)
        self.assertEqual(request.body["reasoning_effort"], "low")
        self.assertIs(request.body["stream"], False)
        gateway = request.body["providerOptions"]["gateway"]
        self.assertEqual(gateway, {
            "zeroDataRetention": True,
            "disallowPromptTraining": True,
            "inferenceRegion": {"scope": "zone", "geoRegion": "us"},
            "only": ["anthropic", "vertexAnthropic", "bedrock"],
            "caching": "auto",
            "sessionAffinity": True,
        })
        self.assertNotIn("models", gateway)
        self.assertNotIn("models", request.body)
        self.assertNotIn("tools", request.body)

        judge_request = build_gateway_request(
            "structured_verify", "lean",
            messages=[{"role": "user", "content": "synthetic judge prompt"}],
            session_affinity="sess-opaque-0002",
            api_key="gateway-synthetic-key",
            output_schema={"type": "object", "properties": {"score": {"type": "number"}}},
            policy=policy,
        )
        self.assertEqual(judge_request.body["model"], "openai/gpt-4.1-mini")
        self.assertEqual(judge_request.body["max_tokens"], 6000)
        self.assertEqual(judge_request.body["temperature"], 0.0)
        self.assertEqual(judge_request.body["reasoning_effort"], "medium")
        self.assertEqual(judge_request.body["providerOptions"]["gateway"]["only"], ["openai"])
        self.assertEqual(judge_request.body["response_format"]["type"], "json_schema")
        self.assertIs(judge_request.body["response_format"]["json_schema"]["strict"], True)

        # Hard-blocked models, non-US/non-ZDR endpoints, BYOK, fallbacks and provider tools.
        for blocked in ("anthropic/claude-opus-5.6", "anthropic/claude-fable-5.2"):
            with self.assertRaises(GatewayPolicyError):
                assert_model_allowed(blocked)
            with self.assertRaises(GatewayPolicyError):
                policy.assert_model_allowed(blocked)
        for provider in BLOCKED_PROVIDERS:
            with self.assertRaises(GatewayPolicyError):
                assert_provider_allowed("openai/gpt-4.1-mini", provider)
        with self.assertRaises(GatewayPolicyError):
            assert_provider_allowed("openai/gpt-4.1-mini", "bedrock")
        for model in ("moonshotai/kimi-k3.1-pro", "deepseek/deepseek-v4-pro"):
            with self.assertRaises(GatewayPolicyError):
                assert_model_allowed(model)

        def mutated(mutator):
            payload = {
                "method": request.method, "url": request.url,
                "headers": dict(request.headers), "body": json.loads(json.dumps(request.body)),
                "stage": request.stage, "tier": request.tier, "model": request.model,
                "provider_allowlist": request.provider_allowlist,
            }
            mutator(payload)
            return payload

        cases = [
            lambda p: p["body"].__setitem__("model", "anthropic/claude-opus-5.6"),
            lambda p: p["body"]["providerOptions"]["gateway"].__setitem__("models", ["anthropic/claude-opus-5.6"]),
            lambda p: p["body"]["providerOptions"]["gateway"].__setitem__("only", ["azure"]),
            lambda p: p["body"]["providerOptions"]["gateway"].__setitem__("only", ["openai"]),
            lambda p: p["body"].__setitem__("tools", [{"type": "web_search"}]),
            lambda p: p["headers"].__setitem__("x-vercel-ai-gateway-byok", "synthetic-key"),
            lambda p: p["headers"].__setitem__("x-api-key", "synthetic-key"),
            lambda p: p["body"]["providerOptions"]["gateway"].__setitem__("zeroDataRetention", False),
            lambda p: p["body"]["providerOptions"]["gateway"].pop("disallowPromptTraining"),
            lambda p: p["body"]["providerOptions"]["gateway"].__setitem__("inferenceRegion", {"scope": "zone", "geoRegion": "eu"}),
            lambda p: p["headers"].__setitem__("x-session-affinity", "contains invention text"),
            lambda p: p["body"].__setitem__("model", "anthropic/claude-fable-5.2"),
        ]
        for mutator in cases:
            payload = mutated(mutator)
            with self.assertRaises(GatewayPolicyError):
                validate_gateway_request(
                    type(request)(
                        method=payload["method"], url=payload["url"], headers=payload["headers"],
                        body=payload["body"], stage=payload["stage"], tier=payload["tier"],
                        model=payload["model"], provider_allowlist=tuple(payload["provider_allowlist"]),
                    ),
                    catalog=catalog,
                )
        with self.assertRaises(GatewayPolicyError):
            build_gateway_request(
                "extract", "lean", messages=[{"role": "user", "content": "x"}],
                session_affinity="bad affinity text", api_key="k",
            )
        with self.assertRaises(GatewayAuthError):
            build_gateway_request(
                "extract", "lean", messages=[{"role": "user", "content": "x"}],
                session_affinity="sess-opaque-0001", api_key="",
            )

        # Catalog validation rejects a live revocation (has_zdr false).
        revoked = default_gateway_catalog()
        revoked["models"]["anthropic/claude-sonnet-4.5"]["providers"]["anthropic"]["has_zdr"] = False
        with self.assertRaises(GatewayPolicyError):
            GatewayPolicy(catalog=revoked).preflight()
        non_us = default_gateway_catalog()
        non_us["models"]["openai/gpt-4.1-mini"]["providers"]["openai"]["headquarters_country"] = "CN"
        with self.assertRaises(GatewayPolicyError):
            validate_gateway_catalog(non_us)
        expired_region = default_gateway_catalog()
        expired_region["models"]["anthropic/claude-haiku-4.5"]["providers"]["bedrock"]["inference_regions"] = []
        with self.assertRaises(GatewayPolicyError):
            validate_gateway_catalog(expired_region)
        blocked_catalog = default_gateway_catalog()
        blocked_catalog["models"]["anthropic/claude-haiku-4.5"]["has_zdr"] = False
        with self.assertRaises(GatewayPolicyError):
            validate_gateway_catalog(blocked_catalog)

    def test_reservation_ledger_caps_settlement_warnings_topups_and_org_ceiling(self):
        now = datetime(2026, 3, 1, 12, 0, 0, tzinfo=timezone.utc)
        ledger_loader = GatewayLedger(self.worker)
        version, config = ledger_loader.load_pricing()
        self.assertEqual(version, "gateway-us-zdr-v3")
        self.assertEqual(config["caps"]["lean"]["costUsd"], 1.50)
        self.assertEqual(config["caps"]["heavy"]["costUsd"], 7.50)

        tenant_id, matter_id, revision_id, user = self.fixture_matter(now)
        ledger = GatewayLedger(self.worker)

        # Worst-case reservation then settlement to actual usage.
        reserved = ledger.reserve(
            tenant_id=tenant_id, matter_id=matter_id, stage="extract", tier="lean",
            input_tokens=10_000, revision_id=revision_id, phase="extract",
            request_id="req-settle-1", now=now,
        )
        self.assertTrue(reserved["allowed"])
        # 10k * $1.00/M + 8k * $5.00/M + 5% hosting + $0.0002 ZDR/region fees.
        self.assertAlmostEqual(reserved["reservedCostUsd"], 0.052700, places=6)
        self.assertEqual(reserved["reservedTokens"], 18_000)
        self.assertEqual(reserved["pricingVersion"], "gateway-us-zdr-v3")
        duplicate = ledger.reserve(
            tenant_id=tenant_id, matter_id=matter_id, stage="extract", tier="lean",
            input_tokens=10_000, revision_id=revision_id, phase="extract",
            request_id="req-settle-1", now=now,
        )
        self.assertTrue(duplicate["idempotent"])
        self.assertEqual(duplicate["reservationId"], reserved["reservationId"])
        settlement = ledger.settle(
            tenant_id=tenant_id, reservation_id=reserved["reservationId"],
            usage={"inputTokens": 8000, "outputTokens": 2000, "cacheReadTokens": 0, "cacheWriteTokens": 0, "requests": 1},
            now=now,
        )
        self.assertEqual(settlement["status"], "settled")
        self.assertLess(settlement["actualCostUsd"], settlement["reservedCostUsd"])
        self.assertGreater(settlement["refundUsd"], 0)
        self.assertEqual(settlement["actualTokens"], 10_000)
        again = ledger.settle(
            tenant_id=tenant_id, reservation_id=reserved["reservationId"],
            usage={"inputTokens": 8000, "outputTokens": 2000}, now=now,
        )
        self.assertTrue(again["idempotent"])
        self.assertAlmostEqual(again["actualCostUsd"], settlement["actualCostUsd"], places=6)
        summary = ledger.summary(tenant_id=tenant_id, matter_id=matter_id, now=now)
        self.assertEqual(summary["reservations"], 1)
        self.assertAlmostEqual(summary["totals"]["settled"], settlement["actualCostUsd"], places=6)
        usage_rows = self.tenant_query(
            self.worker, tenant_id, "worker", now,
            "SELECT kind, cost_usd, metadata FROM patent.usage_ledger WHERE tenant_id = %s AND kind = 'llm_request'",
            (tenant_id,),
        )
        self.assertEqual(len(usage_rows), 1)
        self.assertEqual(usage_rows[0]["metadata"]["reservationId"], reserved["reservationId"])

        # Stage top-ups + 70/90 warnings + total per-Matter cap denial + additive audited top-up.
        tenant2, matter2, revision2, user2 = self.fixture_matter(now)
        topup1 = ledger.record_top_up(
            tenant_id=tenant2, matter_id=matter2, resource="gateway_stage", amount=5,
            reason="synthetic stage budget top-up", actor_user_id=user2,
            tier="lean", stage="interview_draft", unit="usd", now=now,
        )
        ledger.record_top_up(
            tenant_id=tenant2, matter_id=matter2, resource="gateway_stage", amount=2_000_000,
            reason="synthetic stage token top-up", actor_user_id=user2,
            tier="lean", stage="interview_draft", unit="tokens", now=now,
        )
        self.assertEqual(topup1["unit"], "usd")
        first = ledger.reserve(
            tenant_id=tenant2, matter_id=matter2, stage="interview_draft", tier="lean",
            input_tokens=50_000, now=now,
        )
        self.assertTrue(first["allowed"])
        self.assertEqual(first["warnings"], [])
        second = ledger.reserve(
            tenant_id=tenant2, matter_id=matter2, stage="interview_draft", tier="lean",
            input_tokens=100_000, now=now,
        )
        self.assertTrue(second["allowed"])
        self.assertEqual(second["warnings"], [])
        third = ledger.reserve(
            tenant_id=tenant2, matter_id=matter2, stage="interview_draft", tier="lean",
            input_tokens=80_000, now=now,
        )
        self.assertTrue(third["allowed"])
        self.assertEqual(third["warnings"], [70, 90])
        fourth = ledger.reserve(
            tenant_id=tenant2, matter_id=matter2, stage="interview_draft", tier="lean",
            input_tokens=50_000, now=now,
        )
        self.assertFalse(fourth["allowed"])
        self.assertEqual(fourth["code"], "per_matter_cap_exceeded")
        self.assertEqual(fourth["statusCode"], 402)
        self.assertEqual(fourth["details"]["scope"], "lean")
        self.assertEqual(fourth["details"]["metric"], "cost")
        # Additive audited top-up to the Matter lean cap unblocks the reservation.
        cap_topup = ledger.record_top_up(
            tenant_id=tenant2, matter_id=matter2, resource="gateway_lean", amount=1,
            reason="synthetic matter cap top-up", actor_user_id=user2, tier="lean", unit="usd", now=now,
        )
        self.assertEqual(cap_topup["resource"], "gateway_lean")
        after_topup = ledger.reserve(
            tenant_id=tenant2, matter_id=matter2, stage="interview_draft", tier="lean",
            input_tokens=50_000, now=now,
        )
        self.assertTrue(after_topup["allowed"])
        self.assertIn(70, after_topup["warnings"])
        audit_rows = self.tenant_query(
            self.worker, tenant2, user2, now,
            "SELECT event_type, reason FROM patent.audit_events WHERE tenant_id = %s AND event_type = 'gateway_top_up_recorded' ORDER BY created_at",
            (tenant2,),
        )
        self.assertEqual(len(audit_rows), 3)
        self.assertTrue(all(row["reason"].startswith("synthetic") for row in audit_rows))

        # Zero cross-stage borrowing: exhausting extract budget does not consume interview budget.
        tenant3, matter3, _, _ = self.fixture_matter(now)
        for index in range(3):
            ok = ledger.reserve(
                tenant_id=tenant3, matter_id=matter3, stage="extract", tier="lean",
                input_tokens=1_000, max_output_tokens=2_000, now=now,
            )
            self.assertTrue(ok["allowed"], index)
        denied_extract = ledger.reserve(
            tenant_id=tenant3, matter_id=matter3, stage="extract", tier="lean",
            input_tokens=1_000, max_output_tokens=2_000, now=now,
        )
        self.assertFalse(denied_extract["allowed"])
        self.assertEqual(denied_extract["code"], "stage_budget_exceeded")
        self.assertEqual(denied_extract["details"]["scope"], "extract")
        self.assertEqual(denied_extract["details"]["metric"], "requests")
        other_stage = ledger.reserve(
            tenant_id=tenant3, matter_id=matter3, stage="interview_draft", tier="lean",
            input_tokens=10_000, now=now,
        )
        self.assertTrue(other_stage["allowed"])

        # Heavy spend is denied on default solo_trial entitlement, then carries over Lean spend once entitled.
        tenant4, matter4, _, user4 = self.fixture_matter(now)
        lean_reserved = ledger.reserve(
            tenant_id=tenant4, matter_id=matter4, stage="extract", tier="lean",
            input_tokens=10_000, now=now,
        )
        self.assertTrue(lean_reserved["allowed"])
        heavy_denied = ledger.reserve(
            tenant_id=tenant4, matter_id=matter4, stage="interview_draft", tier="heavy",
            input_tokens=100_000, now=now,
        )
        self.assertFalse(heavy_denied["allowed"])
        self.assertEqual(heavy_denied["code"], "heavy_not_enabled")
        self.tenant_query(
            self.web, tenant4, user4, now,
            "UPDATE patent.tenant_entitlements SET overrides = overrides || '{\"heavyEnabled\": true}'::jsonb WHERE tenant_id = %s",
            (tenant4,),
        )
        heavy = ledger.reserve(
            tenant_id=tenant4, matter_id=matter4, stage="interview_draft", tier="heavy",
            input_tokens=100_000, now=now,
        )
        self.assertTrue(heavy["allowed"])
        self.assertTrue(heavy["breakdown"]["carryOverIncluded"])
        self.assertAlmostEqual(
            heavy["breakdown"]["usageBefore"]["tier"]["costUsd"],
            lean_reserved["reservedCostUsd"], places=6,
        )

        # Optional org monthly ceiling denies the worst-case reservation before spend.
        tenant5, matter5, _, user5 = self.fixture_matter(now)
        ceiling = ledger.set_org_monthly_ceiling(
            tenant_id=tenant5, ceiling_usd=0.30, actor_user_id=user5,
            reason="synthetic org ceiling", now=now,
        )
        self.assertEqual(ceiling["ceilingUsd"], 0.30)
        over_ceiling = ledger.reserve(
            tenant_id=tenant5, matter_id=matter5, stage="interview_draft", tier="lean",
            input_tokens=50_000, now=now,
        )
        self.assertFalse(over_ceiling["allowed"])
        self.assertEqual(over_ceiling["code"], "org_monthly_ceiling_exceeded")
        ledger.set_org_monthly_ceiling(
            tenant_id=tenant5, ceiling_usd=5.0, actor_user_id=user5,
            reason="synthetic raised org ceiling", now=now,
        )
        allowed_ceiling = ledger.reserve(
            tenant_id=tenant5, matter_id=matter5, stage="interview_draft", tier="lean",
            input_tokens=50_000, now=now,
        )
        self.assertTrue(allowed_ceiling["allowed"])

    def test_client_wire_envelope_content_free_telemetry_and_fail_closed(self):
        now = datetime(2026, 3, 2, 12, 0, 0, tzinfo=timezone.utc)
        tenant_id, matter_id, revision_id, _ = self.fixture_matter(now)
        policy = GatewayPolicy()
        policy.preflight()
        ledger = GatewayLedger(self.worker)
        telemetry = ContentFreeTelemetry("gateway")
        clock = FakeClock(now)
        sent: list[httpx.Request] = []

        def handler(request: httpx.Request) -> httpx.Response:
            sent.append(request)
            return success_response(content="synthetic response canary", provider="openai")

        client = GatewayClient(
            authorization_check=lambda stage: None,
            policy=policy, ledger=ledger, transport=httpx.MockTransport(handler),
            api_key="gateway-synthetic-key", clock=clock, sleep=SleepRecorder(), telemetry=telemetry,
            jitter=lambda: 0.0,
        )
        logs: list[str] = []
        handler_log = logging.StreamHandler()
        handler_log.emit = lambda record: logs.append(record.getMessage())
        logger = logging.getLogger("patent_worker")
        logger.addHandler(handler_log)
        logger.setLevel(logging.INFO)
        try:
            result = asyncio.run(client.call(
                tenant_id=tenant_id, matter_id=matter_id, stage="structured_verify", tier="lean",
                messages=[{"role": "user", "content": "synthetic prompt canary"}],
                session_affinity="sess-opaque-1001", input_tokens=1000,
                request_id="wire-req-1", revision_id=revision_id, phase="structured_verify",
            ))
        finally:
            logger.removeHandler(handler_log)
        self.assertEqual(result.status, "success")
        self.assertEqual(result.content, "synthetic response canary")
        self.assertEqual(result.provider, "openai")
        self.assertEqual(len(sent), 1)
        wire = sent[0]
        self.assertEqual(wire.method, "POST")
        self.assertEqual(str(wire.url), GATEWAY_URL)
        self.assertEqual(set(wire.headers.keys()), {
            "host", "authorization", "content-type", "x-session-affinity", "content-length",
        })
        self.assertEqual(wire.headers["authorization"], "Bearer gateway-synthetic-key")
        self.assertEqual(wire.headers["x-session-affinity"], "sess-opaque-1001")
        body = json.loads(wire.content)
        self.assertEqual(body["model"], "openai/gpt-4.1-mini")
        self.assertEqual(body["providerOptions"]["gateway"]["only"], ["openai"])
        self.assertEqual(body["providerOptions"]["gateway"]["zeroDataRetention"], True)
        self.assertEqual(body["providerOptions"]["gateway"]["disallowPromptTraining"], True)
        self.assertEqual(body["providerOptions"]["gateway"]["inferenceRegion"], {"scope": "zone", "geoRegion": "us"})
        self.assertEqual(body["providerOptions"]["gateway"]["caching"], "auto")
        self.assertEqual(body["reasoning_effort"], "medium")
        self.assertEqual(body["max_tokens"], 6000)
        self.assertEqual(body["temperature"], 0.0)
        self.assertEqual(body["messages"], [{"role": "user", "content": "synthetic prompt canary"}])
        self.assertNotIn("models", body)
        self.assertNotIn("tools", body)
        self.assertIsInstance(result.usage, dict)
        self.assertGreater(result.cost_usd, 0)
        self.assertTrue(telemetry.events)
        for event in telemetry.events:
            self.assertNotIn("synthetic prompt canary", json.dumps(event))
            self.assertNotIn("synthetic response canary", json.dumps(event))
        self.assertNotIn("synthetic prompt canary", "\n".join(logs))
        self.assertNotIn("synthetic response canary", "\n".join(logs))

        # Refusal, ZDR policy, auth and provider-route violations fail closed with zero retries.
        for response, error_type, expected_requests in [
            (success_response(refusal=True), GatewayRefusalError, 1),
            (httpx.Response(400, json={"error": {"code": "no_zdr_providers_available"}}), GatewayPolicyError, 1),
            (httpx.Response(401, json={"error": {"code": "invalid_api_key"}}), GatewayAuthError, 1),
            (success_response(provider="azure"), GatewayPolicyError, 1),
            (success_response(provider_enabled=False), GatewayPolicyError, 1),
        ]:
            calls: list[httpx.Request] = []
            def fail_handler(request: httpx.Request, response=response) -> httpx.Response:
                calls.append(request)
                return response
            failing_client = GatewayClient(
                authorization_check=lambda stage: None,
                policy=policy, ledger=ledger, transport=httpx.MockTransport(fail_handler),
                api_key="gateway-synthetic-key", clock=clock, sleep=SleepRecorder(), telemetry=telemetry,
                jitter=lambda: 0.0,
            )
            with self.assertRaises(error_type):
                asyncio.run(failing_client.call(
                    tenant_id=tenant_id, matter_id=matter_id, stage="structured_verify", tier="lean",
                    messages=[{"role": "user", "content": "synthetic prompt canary"}],
                    session_affinity="sess-opaque-1002", input_tokens=1000,
                ))
            self.assertEqual(len(calls), expected_requests)

    def test_catalog_revalidation_before_call_and_on_hitl_resume(self):
        now = datetime(2026, 3, 3, 12, 0, 0, tzinfo=timezone.utc)
        tenant_id, matter_id, _, _ = self.fixture_matter(now)
        catalog = default_gateway_catalog()
        policy = GatewayPolicy(catalog=catalog)
        policy.preflight()
        ledger = GatewayLedger(self.worker)
        calls: list[httpx.Request] = []
        client = GatewayClient(
            authorization_check=lambda stage: None,
            policy=policy, ledger=ledger,
            transport=httpx.MockTransport(lambda request: calls.append(request) or success_response(provider="vertex")),
            api_key="gateway-synthetic-key", clock=FakeClock(now), sleep=SleepRecorder(),
            telemetry=ContentFreeTelemetry("gateway"),
        )
        first = asyncio.run(client.call(
            tenant_id=tenant_id, matter_id=matter_id, stage="reasoned_verify", tier="lean",
            messages=[{"role": "user", "content": "synthetic pre-call"}],
            session_affinity="sess-opaque-2001", input_tokens=1000,
        ))
        self.assertEqual(first.status, "success")
        self.assertEqual(len(calls), 1)
        before = ledger.summary(tenant_id=tenant_id, matter_id=matter_id, now=now)
        # Revoke ZDR eligibility in the live catalog; both normal and HITL resume calls must fail before HTTP/reserve.
        catalog["models"]["google/gemini-2.5-pro"]["providers"]["vertex"]["has_zdr"] = False
        with self.assertRaises(GatewayPolicyError):
            asyncio.run(client.call(
                tenant_id=tenant_id, matter_id=matter_id, stage="reasoned_verify", tier="lean",
                messages=[{"role": "user", "content": "synthetic pre-call"}],
                session_affinity="sess-opaque-2002", input_tokens=1000, resume=True,
            ))
        self.assertEqual(len(calls), 1)
        after = ledger.summary(tenant_id=tenant_id, matter_id=matter_id, now=now)
        self.assertEqual(before["reservations"], after["reservations"])
        # Startup/CI preflight catches the same revocation.
        with self.assertRaises(GatewayPolicyError):
            policy.preflight()

    def test_transient_retries_backoff_retry_after_delayed_and_pauses(self):
        now = datetime(2026, 3, 4, 12, 0, 0, tzinfo=timezone.utc)

        # Exponential backoff + jitter is bounded at 60s, max 3 retries.
        policy_bounds = [compute_backoff(attempt, jitter=lambda: 1.0) for attempt in range(4)]
        self.assertTrue(all(0 <= delay <= 60 for delay in policy_bounds))
        with self.assertRaises(ValueError):
            RetryPolicy(max_retries=4)

        # Two 503s then success: 2 retries with deterministic exponential backoff.
        tenant_id, matter_id, _, _ = self.fixture_matter(now)
        policy = GatewayPolicy()
        policy.preflight()
        ledger = GatewayLedger(self.worker)
        clock = FakeClock(now)
        sleeps = SleepRecorder()
        responses = [
            httpx.Response(503, json={"error": {"code": "upstream_unavailable"}}),
            httpx.Response(503, json={"error": {"code": "upstream_unavailable"}}),
            success_response(provider="openai"),
        ]
        calls: list[httpx.Request] = []
        def transient_handler(request: httpx.Request) -> httpx.Response:
            calls.append(request)
            return responses.pop(0) if responses else httpx.Response(503)
        client = GatewayClient(
            authorization_check=lambda stage: None,
            policy=policy, ledger=ledger, transport=httpx.MockTransport(transient_handler),
            api_key="gateway-synthetic-key", clock=clock, sleep=sleeps,
            telemetry=ContentFreeTelemetry("gateway"), jitter=lambda: 0.0,
        )
        result = asyncio.run(client.call(
            tenant_id=tenant_id, matter_id=matter_id, stage="structured_verify", tier="lean",
            messages=[{"role": "user", "content": "synthetic retry prompt"}],
            session_affinity="sess-opaque-3001", input_tokens=1000, request_id="retry-req-1",
        ))
        self.assertEqual(result.status, "success")
        self.assertEqual(result.attempts, 3)
        self.assertEqual(len(calls), 3)
        self.assertEqual(sleeps.sleeps, [1.0, 2.0])

        # Retry-After <= 300s is honored; Retry-After > 300s schedules a delayed command without sleeping.
        tenant2, matter2, _, _ = self.fixture_matter(now)
        sleep2 = SleepRecorder()
        responses2 = [
            httpx.Response(429, headers={"retry-after": "2"}, json={"error": {"code": "rate_limit"}}),
            success_response(provider="openai"),
        ]
        client2 = GatewayClient(
            authorization_check=lambda stage: None,
            policy=policy, ledger=ledger,
            transport=httpx.MockTransport(lambda request: responses2.pop(0)),
            api_key="gateway-synthetic-key", clock=clock, sleep=sleep2,
            telemetry=ContentFreeTelemetry("gateway"), jitter=lambda: 0.0,
        )
        result2 = asyncio.run(client2.call(
            tenant_id=tenant2, matter_id=matter2, stage="structured_verify", tier="lean",
            messages=[{"role": "user", "content": "synthetic retry-after"}],
            session_affinity="sess-opaque-3002", input_tokens=1000,
        ))
        self.assertEqual(result2.status, "success")
        self.assertEqual(sleep2.sleeps, [2.0])

        tenant3, matter3, _, _ = self.fixture_matter(now)
        sleep3 = SleepRecorder()
        delayed: list[tuple[datetime, float]] = []
        client3 = GatewayClient(
            authorization_check=lambda stage: None,
            policy=policy, ledger=ledger,
            transport=httpx.MockTransport(lambda request: httpx.Response(429, headers={"retry-after": "600"})),
            api_key="gateway-synthetic-key", clock=clock, sleep=sleep3,
            telemetry=ContentFreeTelemetry("gateway"), jitter=lambda: 0.0,
            on_delayed_command=lambda not_before, delay: delayed.append((not_before, delay)),
        )
        result3 = asyncio.run(client3.call(
            tenant_id=tenant3, matter_id=matter3, stage="structured_verify", tier="lean",
            messages=[{"role": "user", "content": "synthetic delayed"}],
            session_affinity="sess-opaque-3003", input_tokens=1000,
        ))
        self.assertEqual(result3.status, "delayed")
        self.assertEqual(result3.delay_seconds, 600)
        self.assertEqual(sleep3.sleeps, [])
        self.assertEqual(delayed[0][1], 600)
        self.assertEqual(delayed[0][0], now + timedelta(seconds=600))
        self.assertEqual(ledger.summary(tenant_id=tenant3, matter_id=matter3, now=now)["totals"]["reserved"], 0)

        # Timeout / reset exception is transient and retried.
        tenant4, matter4, _, _ = self.fixture_matter(now)
        sleep4 = SleepRecorder()
        attempts4 = {"count": 0}
        def timeout_handler(request: httpx.Request) -> httpx.Response:
            attempts4["count"] += 1
            if attempts4["count"] == 1:
                raise httpx.ReadTimeout("synthetic timeout")
            return success_response(provider="openai")
        client4 = GatewayClient(
            authorization_check=lambda stage: None,
            policy=policy, ledger=ledger, transport=httpx.MockTransport(timeout_handler),
            api_key="gateway-synthetic-key", clock=clock, sleep=sleep4,
            telemetry=ContentFreeTelemetry("gateway"), jitter=lambda: 0.0,
        )
        result4 = asyncio.run(client4.call(
            tenant_id=tenant4, matter_id=matter4, stage="structured_verify", tier="lean",
            messages=[{"role": "user", "content": "synthetic timeout"}],
            session_affinity="sess-opaque-3004", input_tokens=1000,
        ))
        self.assertEqual(result4.status, "success")
        self.assertEqual(result4.attempts, 2)

        # Four exhausted attempts pause a request + record the +5m/+30m/+2h/manual-resume schedule.
        tenant5, matter5, _, _ = self.fixture_matter(now)
        clock5 = FakeClock(now)
        calls5: list[httpx.Request] = []
        client5 = GatewayClient(
            authorization_check=lambda stage: None,
            policy=policy, ledger=ledger,
            transport=httpx.MockTransport(lambda request: calls5.append(request) or httpx.Response(503)),
            api_key="gateway-synthetic-key", clock=clock5, sleep=SleepRecorder(),
            telemetry=ContentFreeTelemetry("gateway"), jitter=lambda: 0.0,
        )
        paused = asyncio.run(client5.call(
            tenant_id=tenant5, matter_id=matter5, stage="structured_verify", tier="lean",
            messages=[{"role": "user", "content": "synthetic exhausted"}],
            session_affinity="sess-opaque-3005", input_tokens=1000,
            request_key="synthetic-request-key-1",
        ))
        self.assertEqual(paused.status, "paused")
        self.assertEqual(paused.attempts, 4)
        self.assertEqual(len(calls5), 4)
        self.assertEqual(paused.delay_seconds, RETRY_PAUSE_SECONDS[0])
        self.assertEqual(paused.next_retry_at, now + timedelta(seconds=RETRY_PAUSE_SECONDS[0]))
        not_due = asyncio.run(client5.call(
            tenant_id=tenant5, matter_id=matter5, stage="structured_verify", tier="lean",
            messages=[{"role": "user", "content": "synthetic exhausted"}],
            session_affinity="sess-opaque-3005", input_tokens=1000,
            request_key="synthetic-request-key-1",
        ))
        self.assertEqual(not_due.status, "paused")
        self.assertEqual(not_due.code, "auto_retry_not_due")
        self.assertEqual(len(calls5), 4)
        self.assertEqual(ledger.summary(tenant_id=tenant5, matter_id=matter5, now=now)["totals"]["reserved"], 0)

        # Full pause ladder with an injectable clock: +5m, +30m, +2h, then manual resume required.
        tenant6, matter6, _, _ = self.fixture_matter(now)
        clock6 = FakeClock(now)
        step1 = ledger.record_transient_pause(
            tenant_id=tenant6, matter_id=matter6, stage="extract", tier="lean",
            request_key="ladder-key", error_class="http_503", now=clock6(),
        )
        self.assertEqual((step1["status"], step1["delaySeconds"]), ("paused_auto_retry", 300))
        clock6.advance(300)
        step2 = ledger.record_transient_pause(
            tenant_id=tenant6, matter_id=matter6, stage="extract", tier="lean",
            request_key="ladder-key", error_class="http_503", now=clock6(),
        )
        self.assertEqual((step2["status"], step2["delaySeconds"]), ("paused_auto_retry", 1800))
        clock6.advance(1800)
        step3 = ledger.record_transient_pause(
            tenant_id=tenant6, matter_id=matter6, stage="extract", tier="lean",
            request_key="ladder-key", error_class="http_503", now=clock6(),
        )
        self.assertEqual((step3["status"], step3["delaySeconds"]), ("paused_auto_retry", 7200))
        clock6.advance(7200)
        step4 = ledger.record_transient_pause(
            tenant_id=tenant6, matter_id=matter6, stage="extract", tier="lean",
            request_key="ladder-key", error_class="http_503", now=clock6(),
        )
        self.assertEqual(step4["status"], "manual_resume")
        self.assertTrue(step4["manualResumeRequired"])
        self.assertIsNone(step4["delaySeconds"])
        blocked = ledger.pause_decision(
            tenant_id=tenant6, matter_id=matter6, request_key="ladder-key", now=clock6(),
        )
        self.assertTrue(blocked["blocked"])
        self.assertTrue(blocked["manualResumeRequired"])
        resumed = ledger.manual_resume(
            tenant_id=tenant6, matter_id=matter6, request_key="ladder-key",
            operator="operator-resume", now=clock6(),
        )
        self.assertEqual(resumed["status"], "waiting")
        self.assertFalse(ledger.pause_decision(
            tenant_id=tenant6, matter_id=matter6, request_key="ladder-key", now=clock6(),
        )["blocked"])

    def test_circuit_breaker_trip_cooldown_half_open_and_usage_limits_fuse(self):
        clock = FakeClock(datetime(2026, 3, 5, 12, 0, 0, tzinfo=timezone.utc))
        breaker = CircuitBreaker(clock=clock)
        model = "openai/gpt-4.1-mini"
        for _ in range(CIRCUIT_CONSECUTIVE_FAILURES - 1):
            breaker.before_request(model)
            breaker.record_failure(model, status_code=503)
        breaker.before_request(model)  # 10th consecutive failure trips the breaker.
        breaker.record_failure(model, status_code=503)
        with self.assertRaises(CircuitOpenError):
            breaker.before_request(model)
        clock.advance(119)
        with self.assertRaises(CircuitOpenError):
            breaker.before_request(model)
        clock.advance(1)
        breaker.before_request(model)  # half-open probe allowed
        with self.assertRaises(CircuitOpenError):
            breaker.before_request(model)  # only one half-open probe
        breaker.record_failure(model, status_code=503)  # failed probe reopens cooldown
        with self.assertRaises(CircuitOpenError):
            breaker.before_request(model)
        clock.advance(120)
        breaker.before_request(model)
        breaker.record_success(model)
        breaker.before_request(model)

        # Five 429s within 60 seconds trip the breaker; spread-out 429s do not.
        rate_breaker = CircuitBreaker(clock=clock)
        for _ in range(4):
            rate_breaker.before_request(model)
            rate_breaker.record_failure(model, status_code=429)
        rate_breaker.before_request(model)
        rate_breaker.record_failure(model, status_code=429)
        with self.assertRaises(CircuitOpenError):
            rate_breaker.before_request(model)
        spread_breaker = CircuitBreaker(clock=clock)
        for _ in range(5):
            spread_breaker.before_request(model)
            spread_breaker.record_failure(model, status_code=429)
            clock.advance(61)
        spread_breaker.before_request(model)  # not open

        # Client fails closed on an open breaker with zero outbound calls/reservations.
        now = clock.current
        tenant_id, matter_id, _, _ = self.fixture_matter(now)
        policy = GatewayPolicy()
        policy.preflight()
        ledger = GatewayLedger(self.worker)
        calls: list[httpx.Request] = []
        blocked_breaker = CircuitBreaker(clock=FakeClock(now))
        for _ in range(10):
            blocked_breaker.record_failure(model, status_code=503)
        client = GatewayClient(
            authorization_check=lambda stage: None,
            policy=policy, ledger=ledger,
            transport=httpx.MockTransport(lambda request: calls.append(request) or success_response()),
            api_key="gateway-synthetic-key", clock=FakeClock(now), sleep=SleepRecorder(),
            telemetry=ContentFreeTelemetry("gateway"), breaker=blocked_breaker,
        )
        with self.assertRaises(CircuitOpenError):
            asyncio.run(client.call(
                tenant_id=tenant_id, matter_id=matter_id, stage="structured_verify", tier="lean",
                messages=[{"role": "user", "content": "synthetic breaker"}],
                session_affinity="sess-opaque-4001", input_tokens=1000,
            ))
        self.assertEqual(calls, [])
        self.assertEqual(ledger.summary(tenant_id=tenant_id, matter_id=matter_id, now=now)["reservations"], 0)

        # UsageLimits is a secondary fuse: response usage above the input ceiling fails closed.
        tenant2, matter2, _, _ = self.fixture_matter(now)
        limits = build_usage_limits(stage_config("extract", "lean"))
        self.assertTrue(hasattr(limits, "input_tokens_limit") or isinstance(limits, dict))
        fuse_calls: list[httpx.Request] = []
        fuse_client = GatewayClient(
            authorization_check=lambda stage: None,
            policy=policy, ledger=ledger,
            transport=httpx.MockTransport(lambda request: fuse_calls.append(request) or success_response(
                input_tokens=100_000, output_tokens=10, provider="anthropic",
            )),
            api_key="gateway-synthetic-key", clock=FakeClock(now), sleep=SleepRecorder(),
            telemetry=ContentFreeTelemetry("gateway"),
        )
        with self.assertRaises(GatewayCapError):
            asyncio.run(fuse_client.call(
                tenant_id=tenant2, matter_id=matter2, stage="extract", tier="lean",
                messages=[{"role": "user", "content": "synthetic fuse"}],
                session_affinity="sess-opaque-4002", input_tokens=1000,
            ))
        self.assertEqual(len(fuse_calls), 1)
        fuse_summary = ledger.summary(tenant_id=tenant2, matter_id=matter2, now=now)
        self.assertEqual(fuse_summary["totals"]["reserved"], 0)
        self.assertEqual(fuse_summary["totals"]["settled"] > 0, True)

        # Usage parser/cost functions round-trip actual cache-aware usage.
        parsed = parse_gateway_usage({"usage": {
            "prompt_tokens": 1000, "completion_tokens": 500,
            "prompt_tokens_details": {"cached_tokens": 200},
            "cache_creation_input_tokens": 100,
        }})
        self.assertEqual(parsed["totalTokens"], 1800)
        _, config = ledger.load_pricing()
        cost = compute_actual_cost(config, "openai/gpt-4.1-mini", parsed)
        self.assertGreater(cost["costUsd"], 0)
        self.assertGreater(cost["cacheReadCostUsd"], 0)


if __name__ == "__main__":
    unittest.main()
