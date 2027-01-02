"""Release gate and revocable matter consent for hosted Phase 1–3 inference."""

from __future__ import annotations

from collections.abc import Mapping, Sequence
from datetime import datetime, timezone
import hashlib
import hmac
from typing import Any

from psycopg.rows import dict_row

from . import dbos_durability as dur


class InferenceAuthorizationError(RuntimeError):
    pass


def _require_current_release_prerequisites(cur: Any, now: datetime) -> None:
    required_docs = {"terms", "privacy", "dpa", "subprocessors", "security", "upl", "security_contact"}
    cur.execute("""SELECT DISTINCT ON (record_key) record_key, expires_at
        FROM patent.compliance_bootstrap_records WHERE active AND effective_at <= %s
        ORDER BY record_key, effective_at DESC, version DESC""", (now,))
    docs = {row["record_key"] for row in cur.fetchall() if row["expires_at"] is None or row["expires_at"] > now}
    if not required_docs.issubset(docs):
        raise InferenceAuthorizationError("release_compliance_documents_missing_or_expired")
    cur.execute("""SELECT DISTINCT ON (tier) tier, status, repeats, summary, spend_cents, expires_at
        FROM patent.eval_tier_results WHERE finished_at <= %s
        ORDER BY tier, finished_at DESC, created_at DESC, result_id DESC""", (now,))
    tiers = {row["tier"]: row for row in cur.fetchall()}
    for tier, max_spend in (("T0", 0), ("T1", 2500), ("T2", 7500)):
        row = tiers.get(tier)
        if not row or row["status"] != "passed" or row["expires_at"] <= now or not 0 <= row["spend_cents"] <= max_spend:
            raise InferenceAuthorizationError("release_eval_missing_failed_or_expired")
        summary = row["summary"]
        if summary.get("structuredOnly") is not True:
            raise InferenceAuthorizationError("release_eval_contract_invalid")
        if tier == "T0":
            if summary.get("deterministic") is not True:
                raise InferenceAuthorizationError("release_eval_contract_invalid")
        elif (row["repeats"] < 3 or summary.get("bandAgreement") != 100
                or summary.get("falsePasses") != 0 or summary.get("falseBlocks") != 0
                or summary.get("awaitingHumanExpected") != summary.get("awaitingHumanObserved")
                or not str(summary.get("ruleVersion") or "").strip()):
            raise InferenceAuthorizationError("release_eval_contract_invalid")
    rule_version = tiers["T2"]["summary"]["ruleVersion"]
    cur.execute("SELECT fixture_id, tier, lifecycle, metadata FROM patent.eval_fixture_registry")
    fixtures = {row["fixture_id"]: row for row in cur.fetchall()}
    active_t2 = [row for row in fixtures.values() if row["tier"] == "T2" and row["lifecycle"] != "retired"]
    if not active_t2 or any(row["metadata"].get("quarantined") is True for row in fixtures.values()):
        raise InferenceAuthorizationError("release_eval_fixture_missing_or_quarantined")
    cur.execute("""SELECT DISTINCT fixture_id FROM patent.eval_calibration_signoffs
        WHERE status = 'active' AND rule_version = %s AND signed_at <= %s AND expires_at > %s""",
        (rule_version, now, now))
    signed = {row["fixture_id"] for row in cur.fetchall()}
    if any(row["lifecycle"] != "active" or row["fixture_id"] not in signed for row in active_t2):
        raise InferenceAuthorizationError("release_eval_signoff_missing_or_expired")
    cur.execute("SELECT regression_fixture_id FROM patent.eval_escaped_defects")
    if any(fixtures.get(row["regression_fixture_id"], {}).get("lifecycle") != "active" for row in cur.fetchall()):
        raise InferenceAuthorizationError("release_escaped_defect_unresolved")


def require_authorized_route(
    conn: Any, tenant_id: str, matter_id: str, *, provider: str, endpoint: str,
    model: str, api_key: str, exact_providers: Sequence[str] = (),
) -> list[str]:
    """Check live DB state at each send, including retries, before transmitting any content.

    The trusted release record must bind the API key, exact endpoint, model, and
    upstream provider route. A generic ZDR catalog probe is insufficient.
    """
    if conn is None or not tenant_id or not matter_id or not api_key:
        raise InferenceAuthorizationError("inference_authorization_context_missing")
    now = datetime.now(timezone.utc)
    with dur._tenant_transaction(conn, tenant_id, "worker", now):
        with conn.cursor(row_factory=dict_row) as cur:
            cur.execute("SELECT real_data_unlock_enabled FROM patent.release_gate_controls WHERE control_id = 1")
            control = cur.fetchone()
            if not control or control["real_data_unlock_enabled"] is not True:
                raise InferenceAuthorizationError("real_data_unlock_disabled")
            cur.execute("""SELECT status, last_evaluation FROM patent.compliance_gates
                WHERE tenant_id = %s AND matter_id = %s""", (tenant_id, matter_id))
            compliance = cur.fetchone()
            if not compliance or compliance["status"] != "cleared" or (compliance.get("last_evaluation") or {}).get("blocked") is not False:
                raise InferenceAuthorizationError("compliance_gate_not_cleared")
            cur.execute("""SELECT verification_id FROM patent.matter_inference_authorizations
                WHERE tenant_id = %s AND matter_id = %s AND provider = %s
                    AND authorized_at <= %s AND revoked_at IS NULL""", (tenant_id, matter_id, provider, now))
            consent = cur.fetchone()
            if not consent or not consent.get("verification_id"):
                raise InferenceAuthorizationError("matter_inference_authorization_missing")
            cur.execute("""SELECT verification_id, status, expires_at, endpoint, evidence
                FROM patent.zdr_catalog_verifications
                WHERE evidence->>'provider' = %s AND checked_at <= %s
                ORDER BY checked_at DESC, created_at DESC, verification_id DESC LIMIT 1""", (provider, now))
            verification = cur.fetchone()
            _require_current_release_prerequisites(cur, now)
    if not verification or verification["status"] != "passed" or verification["expires_at"] <= now or verification["endpoint"] != endpoint:
        raise InferenceAuthorizationError("inference_route_unverified")
    if consent["verification_id"] != verification["verification_id"]:
        raise InferenceAuthorizationError("matter_inference_authorization_stale")
    evidence = verification["evidence"]
    if not isinstance(evidence, Mapping) or not all(evidence.get(flag) is True for flag in (
        "hasZdr", "rejectedHasZdrFalse", "usOnly", "auditedZdr", "noTraining",
    )):
        raise InferenceAuthorizationError("inference_route_privacy_unverified")
    if provider == "openrouter" and evidence.get("safetyRetentionExcluded") is not True:
        raise InferenceAuthorizationError("inference_route_safety_retention_unverified")
    fingerprint = evidence.get("keySha256")
    if not isinstance(fingerprint, str) or not hmac.compare_digest(fingerprint, hashlib.sha256(api_key.encode("utf-8")).hexdigest()):
        raise InferenceAuthorizationError("inference_route_key_unverified")
    models = evidence.get("modelProviders")
    routes = models.get(model) if isinstance(models, Mapping) else None
    if not isinstance(routes, list) or not routes or not all(isinstance(route, str) and route for route in routes):
        raise InferenceAuthorizationError("inference_model_unverified")
    if exact_providers and set(routes) != set(exact_providers):
        raise InferenceAuthorizationError("inference_upstream_route_unverified")
    if provider == "openrouter" and len(routes) != 1:
        raise InferenceAuthorizationError("inference_upstream_route_not_pinned")
    return routes
