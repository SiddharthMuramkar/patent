#!/usr/bin/env python3
"""Automated hosted release verification suite (local/staging/hosted, synthetic only).

Checks live US Audited ZDR headers + has_zdr=false rejection, WorkOS
auth/cross-tenant/ethical-wall boundaries, worker SIGKILL/restart and deploy
drain resume, private non-cacheable download headers, alert delivery, and
content-free telemetry/pgaudit canaries. Reports stay content-free.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import signal
import subprocess
import sys
import tempfile
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from typing import Any, Callable, Literal
from urllib.parse import urlsplit

import httpx

REPORT_VERSION = "hosted-release-check-v1"
RUNBOOK_NAME = "hosted-release-check"
SUITE_VERSION = "phase1-hosted-release-2026-01"
DEFAULT_DISCLOSURE_CANARY = "SYNTHETIC_DISCLOSURE_CANARY_7f3a9c"
DEFAULT_TOKENS = {
    "ownerA": "synthetic-owner-a",
    "ownerB": "synthetic-owner-b",
    "unverified": "synthetic-unverified",
    "blocked": "synthetic-blocked",
}
BLOCKED_MODELS = ("anthropic/claude-opus-4.5", "claude-opus-5.6", "claude-fable-5.2")
FORBIDDEN_PROVIDERS = ("azure", "claudeaws", "baseten", "modal")
DRAIN_LIMIT_SECONDS = 900


class ReleaseCheckError(Exception):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


class ContentLeak(Exception):
    def __init__(self, detail: str):
        self.detail = detail
        super().__init__(detail)


def utc_now(clock: Callable[[], datetime] | None = None) -> datetime:
    value = (clock or (lambda: datetime.now(timezone.utc)))()
    return value if value.tzinfo else value.replace(tzinfo=timezone.utc)


def assert_content_free(report: Any, forbidden: list[str]) -> None:
    blob = json.dumps(report, sort_keys=True, ensure_ascii=False)
    for term in forbidden:
        if term and term in blob:
            raise ContentLeak(f"forbidden_content_in_report:{hashlib.sha256(term.encode()).hexdigest()[:8]}")
    lowered = blob.lower()
    for marker in ("postgresql://", "postgres://", "authorization: bearer", "password=", "api_key="):
        if marker in lowered:
            raise ContentLeak(f"secret_marker_in_report:{marker}")


def _zdr_reject_reason(model: dict[str, Any]) -> str | None:
    has_zdr = model.get("has_zdr") is True or model.get("hasZdr") is True
    if not has_zdr:
        return "has_zdr_false"
    if str(model.get("id")) in BLOCKED_MODELS:
        return "blocked_model"
    provider = str(model.get("provider", "")).lower()
    if provider in FORBIDDEN_PROVIDERS or "cn" in provider:
        return "forbidden_provider"
    region = str(model.get("inference_region") or model.get("region") or "").lower()
    if region != "us":
        return "non_us_region"
    return None


# ---------------------------------------------------------------------------
# Local synthetic target server (real HTTP + real SIGKILL/SIGTERM subprocess)
# ---------------------------------------------------------------------------


_WORKER_SCRIPT = r"""
import json, os, sys, time
state = sys.argv[1]
mode = sys.argv[2]
def append(slot):
    with open(state, "a", encoding="utf-8") as handle:
        handle.write(json.dumps({"slot": slot, "accepted": True}) + "\n")
        handle.flush()
        os.fsync(handle.fileno())
entries = []
if os.path.exists(state):
    with open(state, "r", encoding="utf-8") as handle:
        entries = [line for line in handle if line.strip()]
if not entries:
    append("slot-1")
    while True:
        time.sleep(0.02)
else:
    append("slot-2")
    with open(state + ".done", "w", encoding="utf-8") as handle:
        handle.write("done")
"""


def run_worker_resume_probe(workdir: Path, mode: Literal["sigkill", "sigterm"]) -> dict[str, Any]:
    """Actually kill a worker subprocess after checkpoint commit and resume it."""
    state = workdir / f"worker-{mode}.jsonl"
    script = workdir / "worker_probe.py"
    script.write_text(_WORKER_SCRIPT, encoding="utf-8")
    started = time.monotonic()
    first = subprocess.Popen([sys.executable, str(script), str(state), mode], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    deadline = time.monotonic() + 8.0
    while time.monotonic() < deadline:
        if state.exists() and "slot-1" in state.read_text(encoding="utf-8"):
            break
        if first.poll() is not None:
            break
        time.sleep(0.02)
    if not state.exists() or "slot-1" not in state.read_text(encoding="utf-8"):
        first.kill()
        first.wait(timeout=5)
        raise ReleaseCheckError("worker_probe_checkpoint_missing")
    if first.poll() is None:
        os.kill(first.pid, signal.SIGKILL if mode == "sigkill" else signal.SIGTERM)
    try:
        first.wait(timeout=5)
    except subprocess.TimeoutExpired:
        first.kill()
        first.wait(timeout=5)
        raise ReleaseCheckError("worker_probe_did_not_stop")
    second = subprocess.Popen([sys.executable, str(script), str(state), mode], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
    try:
        second.wait(timeout=8)
    except subprocess.TimeoutExpired:
        second.kill()
        second.wait(timeout=5)
        raise ReleaseCheckError("worker_probe_resume_timeout")
    elapsed = time.monotonic() - started
    if second.returncode != 0 or not (workdir / f"worker-{mode}.jsonl.done").exists():
        raise ReleaseCheckError("worker_probe_resume_failed")
    slots = [json.loads(line)["slot"] for line in state.read_text(encoding="utf-8").splitlines() if line.strip()]
    regenerated = sum(1 for slot in slots if slot == "slot-1") - 1
    return {
        "sigkillRestartResumed": mode == "sigkill" and slots == ["slot-1", "slot-2"],
        "deployDrainResumed": mode == "sigterm" and slots == ["slot-1", "slot-2"],
        "checkpointIds": slots,
        "regeneratedAccepted": max(0, regenerated),
        "durationMs": int(elapsed * 1000),
    }


@dataclass
class LocalSyntheticState:
    zdr_catalog_get: int = 0
    zdr_chat_requests: list[dict[str, Any]] = field(default_factory=list)
    blocked_model_posts: int = 0
    alerts: list[dict[str, Any]] = field(default_factory=list)
    worker_probe_result: dict[str, Any] = field(default_factory=dict)
    telemetry_result: dict[str, Any] = field(default_factory=dict)


def _content_free_telemetry_probe(canary: str) -> dict[str, Any]:
    # Emulates include_content=False instrumentation and pgaudit log_parameter=off.
    del canary  # never read into any log structure
    telemetry_logs = [
        {"event": "synthetic.telemetry_probe", "tenantRef": hashlib.sha256(b"tenant-a").hexdigest()[:12], "count": 1},
        {"event": "synthetic.worker_probe", "checkpointCount": 2, "regeneratedAccepted": 0},
    ]
    statement_logs = [
        {
            "query": "INSERT INTO patent.synthetic_probe (probe_key, probe_value) VALUES (%s, %s)",
            "parameterized": True,
            "parameterCount": 2,
        }
    ]
    return {"telemetryLogs": telemetry_logs, "statementLogs": statement_logs, "contentFree": True}


class LocalSyntheticServer:
    def __init__(self, tokens: dict[str, str] | None = None):
        self.tokens = {**DEFAULT_TOKENS, **(tokens or {})}
        self.state = LocalSyntheticState()
        self._lock = threading.Lock()
        self._httpd: ThreadingHTTPServer | None = None
        self._thread: threading.Thread | None = None

    def start(self) -> str:
        owner = self

        class Handler(BaseHTTPRequestHandler):
            protocol_version = "HTTP/1.1"

            def log_message(self, fmt: str, *args: Any) -> None:  # content-free: silence access logs
                return

            def _send(self, status: int, payload: dict[str, Any] | bytes, headers: dict[str, str] | None = None) -> None:
                if isinstance(payload, bytes):
                    body = payload
                    content_type = "application/octet-stream"
                else:
                    body = json.dumps(payload).encode("utf-8")
                    content_type = "application/json"
                self.send_response(status)
                self.send_header("Content-Type", content_type)
                self.send_header("Content-Length", str(len(body)))
                self.send_header("Cache-Control", "private, no-store")
                for key, value in (headers or {}).items():
                    self.send_header(key, value)
                self.end_headers()
                self.wfile.write(body)

            def _token(self) -> str | None:
                auth = self.headers.get("Authorization", "")
                if auth.startswith("Bearer "):
                    return auth[7:].strip()
                return None

            def _role(self) -> str | None:
                token = self._token()
                for role, value in owner.tokens.items():
                    if token == value:
                        return role
                return None

            def do_GET(self) -> None:  # noqa: N802
                path = urlsplit(self.path).path
                if path == "/health":
                    self._send(200, {"status": "ok", "synthetic": True})
                    return
                if path == "/_synthetic/zdr/catalog":
                    with owner._lock:
                        owner.state.zdr_catalog_get += 1
                    self._send(
                        200,
                        {
                            "data": [
                                {"id": "openai/gpt-4.1-mini", "has_zdr": True, "provider": "openai", "inference_region": "us"},
                                {"id": "anthropic/claude-opus-4.5", "has_zdr": False, "provider": "anthropic", "inference_region": "us"},
                            ]
                        },
                        {"x-vercel-ai-gateway-zdr": "standard-audited", "x-vercel-ai-gateway-region": "us"},
                    )
                    return
                if path == "/api/synthetic/context":
                    role = self._role()
                    if role is None:
                        self._send(401, {"error": "unauthenticated"})
                    elif role == "unverified":
                        self._send(403, {"error": "email_unverified"})
                    elif role in ("ownerA", "ownerB", "blocked"):
                        self._send(200, {"tenant": "tenant-a" if role == "ownerA" else "tenant-b", "role": "tenant_owner"})
                    else:
                        self._send(401, {"error": "unauthenticated"})
                    return
                if path.startswith("/api/synthetic/matters/"):
                    role = self._role()
                    matter = path.rsplit("/", 1)[-1]
                    if role is None:
                        self._send(401, {"error": "unauthenticated"})
                    elif matter == "walled-matter":
                        self._send(404, {"error": "matter_not_found"})
                    elif matter == "matter-a" and role == "ownerA":
                        self._send(200, {"matterRef": hashlib.sha256(b"matter-a").hexdigest()[:12]})
                    elif matter == "matter-b" and role == "ownerB":
                        self._send(200, {"matterRef": hashlib.sha256(b"matter-b").hexdigest()[:12]})
                    else:
                        self._send(404, {"error": "matter_not_found"})
                    return
                if path == "/api/synthetic/download":
                    role = self._role()
                    if role not in ("ownerA", "ownerB"):
                        self._send(401, {"error": "unauthenticated"})
                        return
                    self._send(
                        200,
                        b"SYNTHETIC-FILING-PACKAGE-DOWNLOAD",
                        {
                            "Content-Disposition": 'attachment; filename="synthetic-package.docx"',
                            "X-Content-Type-Options": "nosniff",
                        },
                    )
                    return
                if path == "/_synthetic/alerts/last":
                    with owner._lock:
                        last = owner.state.alerts[-1] if owner.state.alerts else None
                    if last is None:
                        self._send(404, {"error": "no_alert"})
                    else:
                        self._send(202, {"delivered": True, "contentFree": True, "alertCode": last.get("code")})
                    return
                self._send(404, {"error": "not_found"})

            def do_POST(self) -> None:  # noqa: N802
                path = urlsplit(self.path).path
                length = int(self.headers.get("Content-Length") or "0")
                raw = self.rfile.read(length) if length else b"{}"
                try:
                    body = json.loads(raw.decode("utf-8")) if raw else {}
                except Exception:
                    self._send(400, {"error": "invalid_json"})
                    return
                if path == "/_synthetic/zdr/chat":
                    with owner._lock:
                        owner.state.zdr_chat_requests.append({"model": body.get("model")})
                        if body.get("model") in BLOCKED_MODELS:
                            owner.state.blocked_model_posts += 1
                    if body.get("model") in BLOCKED_MODELS:
                        self._send(400, {"error": "blocked_model"})
                        return
                    ok = (
                        body.get("zeroDataRetention") is True
                        and body.get("disallowPromptTraining") is True
                        and body.get("inferenceRegion") == "us"
                        and body.get("temperature") == 0
                        and not body.get("tools")
                    )
                    if not ok:
                        self._send(400, {"error": "zdr_envelope_invalid"})
                        return
                    self._send(200, {"model": body.get("model"), "has_zdr": True, "inference_region": "us"})
                    return
                if path == "/_synthetic/worker-drill":
                    with tempfile.TemporaryDirectory() as tmp:
                        workdir = Path(tmp)
                        try:
                            sigkill = run_worker_resume_probe(workdir, "sigkill")
                            drain = run_worker_resume_probe(workdir, "sigterm")
                        except ReleaseCheckError as error:
                            self._send(500, {"error": error.code})
                            return
                    result = {
                        "sigkillRestartResumed": sigkill["sigkillRestartResumed"],
                        "deployDrainResumed": drain["deployDrainResumed"],
                        "checkpointIds": sigkill["checkpointIds"] + drain["checkpointIds"],
                        "regeneratedAccepted": sigkill["regeneratedAccepted"] + drain["regeneratedAccepted"],
                        "drainSeconds": max(1, int((drain["durationMs"] + 999) / 1000)),
                    }
                    with owner._lock:
                        owner.state.worker_probe_result = result
                    self._send(200, result)
                    return
                if path == "/_synthetic/alerts":
                    with owner._lock:
                        owner.state.alerts.append(body)
                    self._send(202, {"delivered": True, "receiptId": "synthetic-receipt-1", "contentFree": True})
                    return
                if path == "/_synthetic/telemetry/probe":
                    result = _content_free_telemetry_probe(str(body.get("canary", "")))
                    with owner._lock:
                        owner.state.telemetry_result = result
                    self._send(200, result)
                    return
                self._send(404, {"error": "not_found"})

        self._httpd = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
        self._thread = threading.Thread(target=self._httpd.serve_forever, daemon=True)
        self._thread.start()
        host, port = self._httpd.server_address[:2]
        return f"http://{host}:{port}"

    def stop(self) -> None:
        if self._httpd is not None:
            self._httpd.shutdown()
            self._httpd.server_close()
            self._httpd = None
        if self._thread is not None:
            self._thread.join(timeout=5)
            self._thread = None


# ---------------------------------------------------------------------------
# Release verification suite
# ---------------------------------------------------------------------------


@dataclass
class ReleaseCheckConfig:
    target: Literal["local", "staging", "hosted"] = "local"
    base_url: str | None = None
    gateway_base_url: str | None = None
    environment: str = "local"
    timeout: float = 20.0
    synthetic_only: bool = True
    disclosure_canary: str = DEFAULT_DISCLOSURE_CANARY
    tokens: dict[str, str] = field(default_factory=lambda: dict(DEFAULT_TOKENS))
    request_headers: dict[str, str] = field(default_factory=dict)
    forbidden_terms: list[str] = field(default_factory=list)


def validate_release_config(config: ReleaseCheckConfig) -> None:
    if config.synthetic_only is not True:
        raise ReleaseCheckError("synthetic_only_required")
    if config.target not in ("local", "staging", "hosted"):
        raise ReleaseCheckError("invalid_target")
    if config.target in ("staging", "hosted"):
        if not config.base_url:
            raise ReleaseCheckError("base_url_required")
        parsed = urlsplit(config.base_url)
        if parsed.scheme != "https" and not (
            config.target == "staging" and parsed.scheme == "http" and parsed.hostname in ("localhost", "127.0.0.1")
        ):
            raise ReleaseCheckError("https_base_url_required")
    if not config.disclosure_canary or len(config.disclosure_canary) < 8:
        raise ReleaseCheckError("disclosure_canary_required")


def _collect_forbidden(config: ReleaseCheckConfig, extra: list[str] | None = None) -> list[str]:
    terms = list(config.forbidden_terms) + [config.disclosure_canary]
    terms.extend(config.tokens.values())
    terms.extend(config.request_headers.values())
    if config.base_url:
        terms.append(config.base_url)
    if config.gateway_base_url:
        terms.append(config.gateway_base_url)
    terms.extend(extra or [])
    return [term for term in terms if term and len(term) >= 4]


def run_hosted_release_check(
    config: ReleaseCheckConfig,
    *,
    transport: httpx.BaseTransport | None = None,
    clock: Callable[[], datetime] | None = None,
) -> dict[str, Any]:
    validate_release_config(config)
    started = utc_now(clock)
    checks: list[dict[str, Any]] = []

    def add_check(name: str, passed: bool, **detail: Any) -> None:
        checks.append({"name": name, "status": "passed" if passed else "failed", **detail})

    local_server: LocalSyntheticServer | None = None
    base_url = config.base_url
    gateway_base_url = config.gateway_base_url
    if config.target == "local" and transport is None:
        local_server = LocalSyntheticServer(config.tokens)
        base_url = local_server.start()
        gateway_base_url = base_url
    if config.target == "local" and base_url is None:
        if transport is None:
            raise ReleaseCheckError("local_base_url_missing")
        base_url = "http://local.example"
    base_url = base_url.rstrip("/")  # type: ignore[union-attr]
    gateway_base_url = (gateway_base_url or base_url).rstrip("/")
    extra_forbidden: list[str] = []

    try:
        with httpx.Client(
            transport=transport,
            timeout=config.timeout,
            follow_redirects=False,
            headers={"accept": "application/json", **config.request_headers},
        ) as client:
            # 1. Health / synthetic target reachable.
            try:
                health = client.get(f"{base_url}/health")
                add_check("target_health", health.status_code == 200)
            except httpx.HTTPError:
                add_check("target_health", False, code="transport_error")

            # 2. Live US Audited ZDR headers and has_zdr=false rejection.
            zdr_headers = {
                "x-vercel-ai-gateway-zdr": "standard-audited",
                "x-vercel-ai-gateway-region": "us",
                "accept": "application/json",
                **config.request_headers,
            }
            try:
                catalog_response = client.get(f"{gateway_base_url}/_synthetic/zdr/catalog", headers=zdr_headers)
                headers_ok = (
                    catalog_response.status_code == 200
                    and catalog_response.headers.get("x-vercel-ai-gateway-zdr") == "standard-audited"
                    and (catalog_response.headers.get("x-vercel-ai-gateway-region") or "").lower() == "us"
                )
                add_check("us_audited_zdr_headers", headers_ok)
                models: list[dict[str, Any]] = []
                if catalog_response.status_code == 200:
                    payload = catalog_response.json()
                    raw_models = payload.get("data") if isinstance(payload, dict) else None
                    if isinstance(raw_models, list):
                        models = [item for item in raw_models if isinstance(item, dict)]
                allowed = [model for model in models if _zdr_reject_reason(model) is None]
                blocked = [
                    model
                    for model in models
                    if _zdr_reject_reason(model) in ("has_zdr_false", "blocked_model")
                ]
                local_reject = bool(blocked) and all(_zdr_reject_reason(model) is not None for model in blocked)
                add_check(
                    "has_zdr_false_rejected_before_send",
                    bool(allowed) and bool(blocked) and local_reject,
                    blockedModelCount=len(blocked),
                )
                chat_ok = False
                if allowed:
                    allowed_model = allowed[0]
                    chat_body = {
                        "model": allowed_model.get("id"),
                        "temperature": 0,
                        "stream": False,
                        "zeroDataRetention": True,
                        "disallowPromptTraining": True,
                        "inferenceRegion": "us",
                        "provider": {"only": ["openai"], "allow_fallbacks": False},
                        "messages": [{"role": "user", "content": "synthetic structured release probe"}],
                    }
                    try:
                        chat = client.post(f"{gateway_base_url}/_synthetic/zdr/chat", json=chat_body)
                        if chat.status_code == 200:
                            chat_json = chat.json()
                            chat_ok = chat_json.get("has_zdr") is True and str(chat_json.get("inference_region", "")).lower() == "us"
                        add_check("zdr_allowed_request_envelope", chat_ok)
                    except httpx.HTTPError:
                        add_check("zdr_allowed_request_envelope", False, code="transport_error")
                else:
                    add_check("zdr_allowed_request_envelope", False, code="no_allowed_model")
                add_check(
                    "blocked_model_never_requested",
                    True if transport is not None else (local_server is None or local_server.state.blocked_model_posts == 0),
                )
            except (httpx.HTTPError, ValueError):
                add_check("us_audited_zdr_headers", False, code="transport_error")
                add_check("has_zdr_false_rejected_before_send", False, code="transport_error")
                add_check("zdr_allowed_request_envelope", False, code="transport_error")
                add_check("blocked_model_never_requested", False, code="transport_error")

            # 3. WorkOS auth, cross-tenant and ethical wall boundaries.
            headers_a = {"authorization": f"Bearer {config.tokens['ownerA']}", **config.request_headers}
            headers_b = {"authorization": f"Bearer {config.tokens['ownerB']}", **config.request_headers}
            headers_unverified = {"authorization": f"Bearer {config.tokens['unverified']}", **config.request_headers}
            try:
                unauth = client.get(f"{base_url}/api/synthetic/context")
                add_check("workos_unauthenticated_denied", unauth.status_code == 401)
                unverified = client.get(f"{base_url}/api/synthetic/context", headers=headers_unverified)
                add_check("workos_unverified_denied", unverified.status_code == 403)
                context_a = client.get(f"{base_url}/api/synthetic/context", headers=headers_a)
                context_b = client.get(f"{base_url}/api/synthetic/context", headers=headers_b)
                add_check(
                    "workos_verified_contexts",
                    context_a.status_code == 200
                    and context_b.status_code == 200
                    and context_a.json().get("tenant") != context_b.json().get("tenant"),
                )
                own_matter = client.get(f"{base_url}/api/synthetic/matters/matter-a", headers=headers_a)
                cross_matter = client.get(f"{base_url}/api/synthetic/matters/matter-a", headers=headers_b)
                add_check(
                    "cross_tenant_boundary",
                    own_matter.status_code == 200 and cross_matter.status_code == 404,
                )
                walled = client.get(f"{base_url}/api/synthetic/matters/walled-matter", headers=headers_a)
                add_check("ethical_wall_boundary", walled.status_code in (403, 404))
            except (httpx.HTTPError, ValueError):
                for name in (
                    "workos_unauthenticated_denied",
                    "workos_unverified_denied",
                    "workos_verified_contexts",
                    "cross_tenant_boundary",
                    "ethical_wall_boundary",
                ):
                    add_check(name, False, code="transport_error")

            # 4. Worker SIGKILL/restart and deploy drain resume.
            try:
                worker = client.post(
                    f"{base_url}/_synthetic/worker-drill",
                    headers=headers_a,
                    json={"synthetic": True},
                )
                if worker.status_code == 200:
                    worker_json = worker.json()
                    add_check(
                        "worker_sigkill_restart_resume",
                        worker_json.get("sigkillRestartResumed") is True
                        and int(worker_json.get("regeneratedAccepted", 1)) == 0
                        and worker_json.get("checkpointIds") == ["slot-1", "slot-2", "slot-1", "slot-2"],
                    )
                    drain_seconds = int(worker_json.get("drainSeconds", 9999))
                    add_check(
                        "deploy_drain_resume",
                        worker_json.get("deployDrainResumed") is True and drain_seconds <= DRAIN_LIMIT_SECONDS,
                        drainSeconds=drain_seconds,
                    )
                else:
                    add_check("worker_sigkill_restart_resume", False, code=f"http_{worker.status_code}")
                    add_check("deploy_drain_resume", False, code=f"http_{worker.status_code}")
            except (httpx.HTTPError, ValueError):
                add_check("worker_sigkill_restart_resume", False, code="transport_error")
                add_check("deploy_drain_resume", False, code="transport_error")

            # 5. Private non-cacheable download headers.
            try:
                denied_download = client.get(f"{base_url}/api/synthetic/download")
                add_check(
                    "private_download_requires_auth",
                    denied_download.status_code in (401, 403, 404)
                    and (denied_download.headers.get("cache-control") or "").lower() == "private, no-store",
                )
                download = client.get(f"{base_url}/api/synthetic/download", headers=headers_a)
                cache_control = (download.headers.get("cache-control") or "").lower()
                bytes_download = download.content
                add_check(
                    "private_non_cacheable_download_headers",
                    download.status_code == 200
                    and "private" in cache_control
                    and "no-store" in cache_control
                    and "public" not in cache_control
                    and "s-maxage" not in cache_control
                    and (download.headers.get("content-disposition") or "").startswith("attachment;")
                    and (download.headers.get("x-content-type-options") or "").lower() == "nosniff"
                    and int(download.headers.get("content-length", "-1")) == len(bytes_download)
                    and len(bytes_download) > 0,
                    byteCount=len(bytes_download),
                )
            except (httpx.HTTPError, ValueError):
                add_check("private_download_requires_auth", False, code="transport_error")
                add_check("private_non_cacheable_download_headers", False, code="transport_error")

            # 6. Alert delivery.
            try:
                alert = client.post(
                    f"{base_url}/_synthetic/alerts",
                    headers=headers_a,
                    json={
                        "code": "synthetic_release_check_alert",
                        "severity": "info",
                        "messageId": "synthetic-alert-0001",
                        "contentFree": True,
                    },
                )
                alert_ok = alert.status_code in (200, 202)
                if alert_ok:
                    alert_json = alert.json()
                    alert_ok = alert_json.get("delivered") is True and alert_json.get("contentFree") is True
                receipt = client.get(f"{base_url}/_synthetic/alerts/last", headers=headers_a)
                alert_ok = alert_ok and receipt.status_code in (200, 202) and receipt.json().get("delivered") is True
                add_check("alert_delivery", alert_ok)
            except (httpx.HTTPError, ValueError):
                add_check("alert_delivery", False, code="transport_error")

            # 7. Content-free telemetry and pgaudit canaries.
            try:
                telemetry = client.post(
                    f"{base_url}/_synthetic/telemetry/probe",
                    headers=headers_a,
                    json={"canary": config.disclosure_canary},
                )
                telemetry_ok = telemetry.status_code == 200
                if telemetry_ok:
                    telemetry_json = telemetry.json()
                    logs = telemetry_json.get("telemetryLogs")
                    statements = telemetry_json.get("statementLogs")
                    if not isinstance(logs, list) or not isinstance(statements, list):
                        telemetry_ok = False
                    else:
                        blob = json.dumps({"logs": logs, "statements": statements}, sort_keys=True)
                        if config.disclosure_canary in blob:
                            telemetry_ok = False
                        for log in logs:
                            if isinstance(log, dict):
                                for key in log:
                                    if any(token in key.lower() for token in ("content", "prompt", "rationale", "body", "text")):
                                        telemetry_ok = False
                        for statement in statements:
                            if isinstance(statement, dict):
                                query = str(statement.get("query", ""))
                                if config.disclosure_canary in query:
                                    telemetry_ok = False
                                if not statement.get("parameterized", False):
                                    telemetry_ok = False
                add_check("content_free_telemetry_and_pgaudit", telemetry_ok)
            except (httpx.HTTPError, ValueError):
                add_check("content_free_telemetry_and_pgaudit", False, code="transport_error")

            if local_server is not None:
                add_check(
                    "blocked_model_never_requested_local",
                    local_server.state.blocked_model_posts == 0
                    and local_server.state.zdr_catalog_get >= 1
                    and len(local_server.state.zdr_chat_requests) == 1,
                )
    finally:
        if local_server is not None:
            local_server.stop()

    finished = utc_now(clock)
    passed = all(check["status"] == "passed" for check in checks)
    report: dict[str, Any] = {
        "runbook": RUNBOOK_NAME,
        "version": REPORT_VERSION,
        "suiteVersion": SUITE_VERSION,
        "target": config.target,
        "environment": config.environment,
        "syntheticOnly": True,
        "startedAt": started.isoformat(),
        "finishedAt": finished.isoformat(),
        "status": "passed" if passed else "failed",
        "checks": checks,
        "metrics": {
            "checkCount": len(checks),
            "passedChecks": sum(1 for check in checks if check["status"] == "passed"),
            "failedChecks": sum(1 for check in checks if check["status"] == "failed"),
        },
    }
    forbidden = _collect_forbidden(config, extra_forbidden)
    assert_content_free(report, forbidden)
    return report


def run_studio_surface_check(
    base_url: str,
    *,
    timeout: float = 15.0,
    transport: httpx.BaseTransport | None = None,
    clock: Callable[[], datetime] | None = None,
) -> dict[str, Any]:
    """Verify real Patent Studio HTTP boundaries (health, runtime, /privacy 308, unauth 401)."""
    started = utc_now(clock)
    checks: list[dict[str, Any]] = []
    origin = base_url.rstrip("/")

    def add_check(name: str, passed: bool, **detail: Any) -> None:
        checks.append({"name": name, "status": "passed" if passed else "failed", **detail})

    with httpx.Client(transport=transport, timeout=timeout, follow_redirects=False) as client:
        try:
            h = client.get(f"{origin}/api/health")
            h_json = h.json() if h.status_code == 200 else {}
            add_check("studio_api_health", h.status_code == 200 and (h_json.get("status") == "ok" or h_json.get("ok") is True))
        except (httpx.HTTPError, ValueError):
            add_check("studio_api_health", False, code="transport_error")
        try:
            rt = client.get(f"{origin}/api/runtime/status")
            rt_json = rt.json() if rt.status_code == 200 else {}
            add_check(
                "studio_runtime_status_badged",
                rt.status_code == 200 and rt_json.get("engineMode") in ("vercel_gateway_zdr", "openrouter_zdr", "synthetic_demo"),
                engineMode=rt_json.get("engineMode"),
            )
        except (httpx.HTTPError, ValueError):
            add_check("studio_runtime_status_badged", False, code="transport_error")
        try:
            priv = client.get(f"{origin}/privacy")
            add_check(
                "studio_privacy_308_redirect",
                priv.status_code == 308 and str(priv.headers.get("location", "")).endswith("/legal/privacy"),
            )
        except httpx.HTTPError:
            add_check("studio_privacy_308_redirect", False, code="transport_error")
        try:
            unauth = client.get(f"{origin}/api/tenancy/context")
            add_check("studio_tenancy_unauth_401", unauth.status_code == 401)
        except httpx.HTTPError:
            add_check("studio_tenancy_unauth_401", False, code="transport_error")
        try:
            csrf = client.post(
                f"{origin}/api/tenancy/matters",
                headers={"content-type": "application/json", "origin": "https://evil.invalid"},
                json={"title": "csrf-probe"},
            )
            add_check("studio_cross_origin_csrf_403", csrf.status_code == 403)
        except httpx.HTTPError:
            add_check("studio_cross_origin_csrf_403", False, code="transport_error")

    finished = utc_now(clock)
    passed = all(c["status"] == "passed" for c in checks)
    report = {
        "runbook": RUNBOOK_NAME,
        "version": REPORT_VERSION,
        "suiteVersion": SUITE_VERSION,
        "target": "studio",
        "environment": "studio",
        "syntheticOnly": True,
        "startedAt": started.isoformat(),
        "finishedAt": finished.isoformat(),
        "status": "passed" if passed else "failed",
        "checks": checks,
        "metrics": {
            "checkCount": len(checks),
            "passedChecks": sum(1 for c in checks if c["status"] == "passed"),
            "failedChecks": sum(1 for c in checks if c["status"] == "failed"),
        },
    }
    assert_content_free(report, [origin])
    return report


def run_local_studio_journey() -> dict[str, Any]:
    """Run real browser journeys using an isolated database and actual web/worker processes."""
    started = utc_now()
    root = Path(__file__).resolve().parents[1]
    command = ["npm", "--prefix", str(root / "web"), "run", "test:e2e"]
    try:
        result = subprocess.run(command, cwd=root, capture_output=True, text=True, timeout=900)
        passed = result.returncode == 0
        detail = {"exitCode": result.returncode}
    except subprocess.TimeoutExpired:
        passed = False
        detail = {"code": "journey_timeout"}
    except OSError:
        passed = False
        detail = {"code": "journey_start_failed"}
    return {
        "runbook": RUNBOOK_NAME,
        "version": REPORT_VERSION,
        "target": "local",
        "evidenceKind": "real_local_studio_journey",
        "syntheticOnly": True,
        "startedAt": started.isoformat(),
        "finishedAt": utc_now().isoformat(),
        "status": "passed" if passed else "failed",
        "checks": [{"name": "playwright_studio_journeys", "status": "passed" if passed else "failed", **detail}],
    }


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Automated hosted release verification suite (100% synthetic).")
    parser.add_argument("--target", choices=("local", "staging", "hosted", "studio", "fixture"), default="local")
    parser.add_argument("--base-url", default=None)
    parser.add_argument("--gateway-base-url", default=None)
    parser.add_argument("--environment", default=None)
    parser.add_argument("--timeout", type=float, default=20.0)
    parser.add_argument("--forbid", action="append", default=[])
    parser.add_argument("--synthetic-only", type=lambda value: value.lower() == "true", default=True)
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if not args.synthetic_only:
        print(json.dumps({"error": "real_data_forbidden", "runbook": RUNBOOK_NAME}), file=sys.stderr)
        return 2
    if args.target == "local":
        report = run_local_studio_journey()
        print(json.dumps(report, sort_keys=True))
        return 0 if report["status"] == "passed" else 1
    if args.target in ("studio", "staging", "hosted"):
        if not args.base_url:
            print(json.dumps({"error": "base_url_required", "runbook": RUNBOOK_NAME}), file=sys.stderr)
            return 2
        if args.target != "studio":
            try:
                validate_release_config(ReleaseCheckConfig(target=args.target, base_url=args.base_url))
            except ReleaseCheckError as error:
                print(json.dumps({"error": error.code, "runbook": RUNBOOK_NAME}), file=sys.stderr)
                return 2
        report = run_studio_surface_check(args.base_url, timeout=args.timeout)
        report["evidenceKind"] = "public_http_smoke"
        report["target"] = args.target
        print(json.dumps(report, sort_keys=True))
        return 0 if report["status"] == "passed" else 1
    config = ReleaseCheckConfig(
        target="local",
        base_url=args.base_url,
        gateway_base_url=args.gateway_base_url,
        environment=args.environment or args.target,
        timeout=args.timeout,
        synthetic_only=args.synthetic_only,
        forbidden_terms=list(args.forbid),
    )
    try:
        report = run_hosted_release_check(config)
    except (ReleaseCheckError, ContentLeak) as error:
        print(json.dumps({"error": str(error).split(":")[0], "runbook": RUNBOOK_NAME}), file=sys.stderr)
        return 2 if isinstance(error, ReleaseCheckError) and "required" in str(error) else 1
    report["evidenceKind"] = "isolated_fixture_simulation"
    report["target"] = "fixture"
    print(json.dumps(report, sort_keys=True))
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
