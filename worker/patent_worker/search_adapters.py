"""Air-gapped search adapters with scrubbed/approved dispatch and provider guards.

All outbound HTTP calls are made through httpx so the outer network edge can be
replaced with ``httpx.MockTransport`` in tests. No secrets or response bodies are
logged or placed in error messages; errors carry fixed codes only.
"""

from __future__ import annotations

import asyncio
import base64
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
import re
from typing import Any, Mapping
from urllib.parse import quote, urlencode, urlsplit
from uuid import uuid4
import xml.etree.ElementTree as ET

import httpx
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb


class SearchAdapterError(Exception):
    """Fixed-code adapter error without provider/query content."""

    def __init__(self, code: str, status: int | None = None):
        super().__init__(code)
        self.code = code
        self.status = status


ODP_SEARCH_ENDPOINT = "https://api.uspto.gov/api/v1/patent/applications/search"
ODP_ENRICHED_ENDPOINT = (
    "https://api.uspto.gov/api/v1/patent/oa/enriched_cited_reference_metadata/v3/records"
)
BIGQUERY_ENDPOINT = (
    "https://bigquery.googleapis.com/bigquery/v2/projects/patents-public-data/queries"
)
EPO_AUTH_ENDPOINT = "https://ops.epo.org/3.2/auth/accesstoken"
EPO_SEARCH_ENDPOINT = "https://ops.epo.org/3.2/rest-services/published-data/search"
PARALLEL_EU_SEARCH_ENDPOINT = "https://eu.parallel.ai/v1/search"
PARALLEL_EU_EXTRACT_ENDPOINT = "https://eu.parallel.ai/v1/extract"
INPASS_MANUAL_URL = "https://iprsearch.ipindia.gov.in/PublicSearch/"

ODP_METADATA_WEEKLY_LIMIT = 5_000_000
ODP_PFW_WEEKLY_LIMIT = 1_200_000
EPO_WEEKLY_BYTE_LIMIT = 4 * 1024 * 1024 * 1024
BIGQUERY_MONTHLY_BYTE_LIMIT = 1024 * 1024 * 1024 * 1024
PARALLEL_SEARCH_MODES = frozenset({"turbo", "fast", "basic"})
PARALLEL_EXTRACT_MODES = frozenset({"fast"})
BIGQUERY_ATTRIBUTION = "Google Patents Public Data (CC BY 4.0) — IFI CLAIMS Patent Services"

_ALLOWED_ACRONYMS = frozenset({
    "NIST", "IEEE", "ISO", "ASTM", "ANSI", "USPTO", "EPO", "WIPO", "PCT", "CRISPR",
    "DNA", "RNA", "AI", "ML", "CPU", "GPU", "USB", "PCI", "LTE", "5G", "HTTP", "TCP",
    "IP", "UV", "LED", "OLED", "LCD", "SOC", "IOT", "API", "SDK", "RF", "MEMS", "CMOS",
})
_CLAIM_PATTERNS = [
    re.compile(r"\bclaim\s*(?:no\.?\s*)?\d+\b", re.I),
    re.compile(r"\bwherein\b", re.I),
    re.compile(r"\bcomprising\b", re.I),
    re.compile(r"\bconsisting\s+(?:essentially\s+)?of\b", re.I),
    re.compile(r"\bthereof\b", re.I),
    re.compile(r"\baccording\s+to\s+claim\b", re.I),
    re.compile(r"\bthe\s+invention\b", re.I),
    re.compile(r"\bembodiment\b", re.I),
    re.compile(r"\bfigure\s+\d+\b", re.I),
    re.compile(r"\b(?:a|an)\s+(?:method|system|apparatus|device)\b", re.I),
]
_COMPANY_SUFFIX = re.compile(
    r"\b(?:inc|llc|l\.l\.c|ltd|limited|corp|corporation|gmbh|ag|sa|s\.a|bv|b\.v|plc|pvt|private\s+limited|co|company)\b\.?",
    re.I,
)
_ROLE_MARKER = re.compile(
    r"\b(?:inventor|assignee|applicant|attorney|agent|counsel|author|customer|client|employee)\s*:",
    re.I,
)
_HONORIFIC = re.compile(r"\b(?:mr|mrs|ms|dr|prof)\.?\s+\w", re.I)
_PII_PATTERNS = [
    re.compile(r"[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}"),
    re.compile(r"\b\d{3}-\d{2}-\d{4}\b"),
    re.compile(r"\+?\d[\d\s().-]{8,}\d"),
    re.compile(r"\b\d+\s+[A-Za-z]+\s+(?:street|st|road|rd|avenue|ave|lane|ln|drive|dr|boulevard|blvd)\b", re.I),
    re.compile(r"\b\d{1,3}(?:\.\d{1,3}){3}\b"),
    re.compile(r"\b\d{5}(?:-\d{4})?\b"),
]
_CODENAME_PATTERNS = [
    re.compile(r"\b(?:project|codename|code\s*name|programme|program|initiative|operation)\s+[A-Za-z0-9][\w-]*", re.I),
    re.compile(r"\b(?:internal|confidential|proprietary|unpublished|secret|draft|preliminary|prototype|experimental)\b", re.I),
    re.compile(r"(?:^|\s)(?:prj|proj|int|code|cn|op|sec)-[a-z0-9]+(?:\s|$)", re.I),
]
_PARAMETER_PATTERNS = [
    re.compile(r"\b\d+\.\d+\b"),
    re.compile(
        r"\b\d+(?:\.\d+)?\s*(?:%|°[cfk]|deg(?:rees)?\s*[cf]?|mm|cm|nm|µm|um|km|m|ms|µs|us|s|min|hz|khz|mhz|ghz|w|kw|mw|v|mv|a|ma|bar|kpa|mpa|pa|psi|rpm|l|ml|kg|g|mg|n·m)\b",
        re.I,
    ),
    re.compile(r"(?:<=|>=|=>|[<>]=?|=)"),
    re.compile(r"\b(?:threshold|parameter|setpoint|tunable|calibrated)\b.*\d", re.I),
    re.compile(r"\b(?:approximately|about|at\s+least|at\s+most)\s+\d", re.I),
    re.compile(r"\b\d+\s*-\s*\d+\b"),
]
_CLASS_RE = re.compile(r"^[A-H]\d{2}[A-Z](?:\d{1,4})?(?:/\d{1,6})?$")
_FORBIDDEN_CHARS = re.compile(r"[^\w\s'-]", re.UNICODE)


def canonical_payload(payload: Mapping[str, Any]) -> str:
    return json.dumps(
        {
            "keywords": sorted(list(payload["keywords"])),
            "cpc": sorted(list(payload["cpc"])),
            "ipc": sorted(list(payload["ipc"])),
            "publicTerms": sorted(list(payload["publicTerms"])),
        },
        separators=(",", ":"),
        ensure_ascii=False,
    )


def payload_digest(payload: Mapping[str, Any]) -> str:
    return sha256(canonical_payload(payload).encode("utf-8")).hexdigest()


def _validate_term(term: str) -> None:
    if not isinstance(term, str) or not term or len(term) > 120:
        raise SearchAdapterError("scrubber_rejected")
    stripped = " ".join(term.strip().split())
    if not stripped:
        raise SearchAdapterError("scrubber_rejected")
    if any(ord(ch) < 32 or ord(ch) == 127 for ch in stripped):
        raise SearchAdapterError("scrubber_rejected")
    if len(stripped.split(" ")) > 14:
        raise SearchAdapterError("scrubber_rejected")
    for pattern in _CLAIM_PATTERNS:
        if pattern.search(stripped):
            raise SearchAdapterError("scrubber_rejected")
    if _COMPANY_SUFFIX.search(stripped) or _ROLE_MARKER.search(stripped) or _HONORIFIC.search(stripped):
        raise SearchAdapterError("scrubber_rejected")
    for pattern in _PII_PATTERNS:
        if pattern.search(stripped):
            raise SearchAdapterError("scrubber_rejected")
    for pattern in _CODENAME_PATTERNS:
        if pattern.search(stripped):
            raise SearchAdapterError("scrubber_rejected")
    for pattern in _PARAMETER_PATTERNS:
        if pattern.search(stripped):
            raise SearchAdapterError("scrubber_rejected")
    if re.search(r"[.;:\n\r]", stripped):
        raise SearchAdapterError("scrubber_rejected")
    if _FORBIDDEN_CHARS.search(stripped):
        raise SearchAdapterError("scrubber_rejected")
    for token in stripped.split(" "):
        if not re.search(r"[A-Za-z]", token) and not token.isdigit():
            raise SearchAdapterError("scrubber_rejected")
        if re.search(r"[A-Z]{2,}", token) and token.upper() not in _ALLOWED_ACRONYMS:
            raise SearchAdapterError("scrubber_rejected")
        if re.search(r"[A-Z]", token) and token not in _ALLOWED_ACRONYMS:
            raise SearchAdapterError("scrubber_rejected")
        if re.search(r"\d", token) and token.upper() not in _ALLOWED_ACRONYMS:
            raise SearchAdapterError("scrubber_rejected")


def validate_scrubbed_payload(payload: Any) -> dict[str, list[str]]:
    if not isinstance(payload, dict):
        raise SearchAdapterError("scrubber_rejected")
    if set(payload.keys()) != {"keywords", "cpc", "ipc", "publicTerms"}:
        raise SearchAdapterError("scrubber_rejected")
    result: dict[str, list[str]] = {}
    for key in ("keywords", "cpc", "ipc", "publicTerms"):
        value = payload[key]
        if not isinstance(value, list) or any(not isinstance(item, str) for item in value):
            raise SearchAdapterError("scrubber_rejected")
        result[key] = list(value)
    if len(result["keywords"]) > 12 or len(result["publicTerms"]) > 12 or len(result["cpc"]) > 8 or len(result["ipc"]) > 8:
        raise SearchAdapterError("scrubber_rejected")
    for key in ("keywords", "publicTerms"):
        for term in result[key]:
            _validate_term(term)
    for key in ("cpc", "ipc"):
        for code in result[key]:
            normalized = code.strip().upper().replace(" ", "")
            if not _CLASS_RE.match(normalized):
                raise SearchAdapterError("scrubber_rejected")
    if not any(result[key] for key in result):
        raise SearchAdapterError("scrubber_rejected")
    return result


def query_text(payload: Mapping[str, Any]) -> str:
    terms = list(payload["keywords"]) + list(payload["cpc"]) + list(payload["ipc"]) + list(payload["publicTerms"])
    return " ".join(str(term) for term in terms)


def set_search_context(
    conn: Any,
    tenant_id: str,
    *,
    actor_user_id: str = "search_worker",
    scope: str = "search_sandbox",
) -> None:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT set_config('app.search_tenant_id', %s, true), "
            "set_config('app.search_actor_id', %s, true), "
            "set_config('app.search_scope', %s, true)",
            (str(tenant_id), actor_user_id, scope),
        )


def _env(environ: Mapping[str, str] | None, name: str) -> str:
    if environ is not None:
        return environ.get(name, "")
    return os.environ.get(name, "")


def _period_start_weekly(now: datetime, week_start_weekday: int) -> datetime:
    current = now.astimezone(timezone.utc)
    days = (current.weekday() - week_start_weekday) % 7
    return (current - timedelta(days=days)).replace(hour=0, minute=0, second=0, microsecond=0)


def _period_start_monthly(now: datetime) -> datetime:
    current = now.astimezone(timezone.utc)
    return current.replace(day=1, hour=0, minute=0, second=0, microsecond=0)


def _consume_usage(
    conn: Any,
    provider: str,
    quota_key: str,
    period_start: datetime,
    *,
    now: datetime,
    requests: int = 0,
    bytes_delta: int = 0,
    request_limit: int | None = None,
    byte_limit: int | None = None,
    quota_code: str,
) -> tuple[int, int]:
    if requests < 0 or bytes_delta < 0:
        raise SearchAdapterError("usage_invalid")
    if request_limit is not None and requests > request_limit:
        raise SearchAdapterError(quota_code)
    if byte_limit is not None and bytes_delta > byte_limit:
        raise SearchAdapterError(quota_code)
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO search.provider_usage AS u
                (provider, quota_key, period_start, requests, bytes_used, updated_at)
            VALUES (%s, %s, %s, %s, %s, %s)
            ON CONFLICT (provider, quota_key, period_start) DO UPDATE SET
                requests = u.requests + EXCLUDED.requests,
                bytes_used = u.bytes_used + EXCLUDED.bytes_used,
                updated_at = EXCLUDED.updated_at
            WHERE (%s::int IS NULL OR u.requests + EXCLUDED.requests <= %s::int)
              AND (%s::bigint IS NULL OR u.bytes_used + EXCLUDED.bytes_used <= %s::bigint)
            RETURNING requests, bytes_used
            """,
            (
                provider, quota_key, period_start, requests, bytes_delta, now,
                request_limit, request_limit, byte_limit, byte_limit,
            ),
        )
        row = cur.fetchone()
    if row is None:
        raise SearchAdapterError(quota_code)
    return int(row[0]), int(row[1])


def _used_bytes(conn: Any, provider: str, quota_key: str, period_start: datetime) -> int:
    with conn.cursor() as cur:
        cur.execute(
            "SELECT bytes_used FROM search.provider_usage "
            "WHERE provider = %s AND quota_key = %s AND period_start = %s",
            (provider, quota_key, period_start),
        )
        row = cur.fetchone()
    return int(row[0]) if row else 0


def _acquire_odp_lock(conn: Any, key_sha256: str, now: datetime, lease_seconds: int = 60) -> str:
    lease_id = str(uuid4())
    expires_at = now + timedelta(seconds=lease_seconds)
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO search.odp_key_locks AS l
                (key_sha256, lease_id, acquired_at, expires_at)
            VALUES (%s, %s, %s, %s)
            ON CONFLICT (key_sha256) DO UPDATE SET
                lease_id = EXCLUDED.lease_id,
                acquired_at = EXCLUDED.acquired_at,
                expires_at = EXCLUDED.expires_at
            WHERE l.expires_at <= %s
            RETURNING lease_id
            """,
            (key_sha256, lease_id, now, expires_at, now),
        )
        row = cur.fetchone()
    if row is None:
        raise SearchAdapterError("odp_concurrent_limit", status=429)
    return lease_id


def _release_odp_lock(conn: Any, key_sha256: str, lease_id: str) -> None:
    with conn.cursor() as cur:
        cur.execute(
            "DELETE FROM search.odp_key_locks WHERE key_sha256 = %s AND lease_id = %s",
            (key_sha256, lease_id),
        )


def _approval_row(conn: Any, approval_id: str) -> dict[str, Any]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(
            """
            SELECT a.*, q.scrubbed_payload, q.payload_sha256 AS query_sha256,
                   q.status AS query_status, q.matter_id AS query_matter_id
              FROM search.search_dispatch_approvals a
              JOIN search.search_queries q ON q.query_id = a.query_id
             WHERE a.approval_id = %s
            """,
            (approval_id,),
        )
        row = cur.fetchone()
    if row is None:
        raise SearchAdapterError("approval_not_found", status=404)
    return dict(row)


def _require_explicit_approval(approval: Mapping[str, Any], tenant_id: str, now: datetime, provider: str) -> tuple[dict[str, list[str]], str, str, str | None]:
    if str(approval["tenant_id"]) != str(tenant_id):
        raise SearchAdapterError("approval_tenant_mismatch")
    if approval["matter_id"] != approval["query_matter_id"]:
        raise SearchAdapterError("approval_matter_mismatch")
    if approval["query_status"] not in ("approved", "dispatched"):
        raise SearchAdapterError("approval_not_approved")
    if not (approval["payload_approved"] and approval["endpoint_approved"] and approval["residency_approved"]):
        raise SearchAdapterError("explicit_approval_required")
    if approval["provider"] != provider:
        raise SearchAdapterError("provider_mismatch")
    expires_at = approval["expires_at"]
    if isinstance(expires_at, str):
        expires_at = datetime.fromisoformat(expires_at.replace("Z", "+00:00"))
    if expires_at <= now:
        raise SearchAdapterError("approval_expired")
    if str(approval["payload_sha256"]) != str(approval["query_sha256"]):
        raise SearchAdapterError("approval_payload_mismatch")
    payload = validate_scrubbed_payload(approval["scrubbed_payload"])
    if payload_digest(payload) != str(approval["payload_sha256"]):
        raise SearchAdapterError("approval_payload_mismatch")
    return payload, str(approval["endpoint"]), str(approval["residency"]), approval["mode"]


def _validate_endpoint_for_provider(provider: str, endpoint: str) -> None:
    parsed = urlsplit(endpoint)
    if parsed.scheme != "https" or not parsed.hostname:
        raise SearchAdapterError("endpoint_invalid")
    host = parsed.hostname.lower()
    if host == "api.parallel.ai" or host.endswith(".api.parallel.ai"):
        raise SearchAdapterError("parallel_payg_blocked")
    if host == "iprsearch.ipindia.gov.in":
        raise SearchAdapterError("inpass_manual_only")
    allowed = {
        "uspto_odp": {ODP_SEARCH_ENDPOINT, ODP_ENRICHED_ENDPOINT},
        "google_patents_bigquery": {BIGQUERY_ENDPOINT},
        "epo_ops": {EPO_SEARCH_ENDPOINT},
        "eu_parallel_search": {PARALLEL_EU_SEARCH_ENDPOINT},
        "eu_parallel_extract": {PARALLEL_EU_EXTRACT_ENDPOINT},
    }
    if provider not in allowed or endpoint not in allowed[provider]:
        if host == "api.parallel.ai":
            raise SearchAdapterError("parallel_payg_blocked")
        raise SearchAdapterError("endpoint_not_allowed")


def _export_gate_recheck(conn: Any, approval: Mapping[str, Any], now: datetime) -> None:
    matter_id = approval.get("matter_id")
    if matter_id is None:
        if approval["export_clearance"] != "not_required":
            raise SearchAdapterError("us_eu_export_blocked")
        return
    with conn.cursor() as cur:
        cur.execute(
            "SELECT allowed, origin_jurisdiction, basis FROM search.export_clearance(%s, %s, %s)",
            (str(approval["tenant_id"]), str(matter_id), now),
        )
        row = cur.fetchone()
    if row is None:
        raise SearchAdapterError("us_eu_export_blocked")
    allowed, origin, basis = bool(row[0]), row[1], row[2]
    if not allowed:
        raise SearchAdapterError("us_eu_export_blocked")
    if origin == "US" and basis not in ("publication", "ffl_clearance"):
        raise SearchAdapterError("us_eu_export_blocked")
    if approval["export_clearance"] != basis:
        raise SearchAdapterError("us_eu_export_blocked")


def _request_units_and_bytes(response: httpx.Response) -> tuple[int, int]:
    return 1, len(response.content)


def _parse_odp_hits(data: Any) -> list[dict[str, Any]]:
    if not isinstance(data, dict):
        raise SearchAdapterError("invalid_provider_response")
    raw_results = data.get("results") or data.get("searchResults") or data.get("citedReferences") or []
    if not isinstance(raw_results, list):
        raise SearchAdapterError("invalid_provider_response")
    hits: list[dict[str, Any]] = []
    for item in raw_results[:100]:
        if not isinstance(item, dict):
            continue
        publication = item.get("publicationNumber") or item.get("citedPublicationNumber") or item.get("applicationNumberText")
        title = item.get("inventionTitle") or item.get("title") or item.get("citedReferenceTitle")
        if not isinstance(publication, str) or not publication.strip() or not isinstance(title, str) or not title.strip():
            continue
        hits.append({
            "publicationNumber": publication.strip()[:240],
            "familyId": item.get("familyId") if isinstance(item.get("familyId"), str) else None,
            "title": title.strip()[:500],
            "sourceUrl": item.get("url") if isinstance(item.get("url"), str) else None,
            "rawPayload": item,
        })
    return hits


def _parse_epo_hits(xml_bytes: bytes) -> list[dict[str, Any]]:
    try:
        root = ET.fromstring(xml_bytes)
    except ET.ParseError as error:
        raise SearchAdapterError("invalid_provider_response") from error
    hits: list[dict[str, Any]] = []
    for element in root.iter():
        if element.tag.split("}")[-1] != "exchange-document":
            continue
        country = element.attrib.get("country", "")
        doc_number = element.attrib.get("doc-number", "")
        kind = element.attrib.get("kind", "")
        family_id = element.attrib.get("family-id")
        publication = f"{country}{doc_number}{kind}".strip()
        title = ""
        for child in element.iter():
            if child.tag.split("}")[-1] == "invention-title" and child.text:
                title = child.text.strip()
                break
        if not publication or not title:
            continue
        hits.append({
            "publicationNumber": publication[:240],
            "familyId": family_id,
            "title": title[:500],
            "sourceUrl": f"https://worldwide.espacenet.com/patent/search?q={quote(publication)}",
            "rawPayload": {"country": country, "docNumber": doc_number, "kind": kind, "familyId": family_id, "title": title},
        })
    return hits[:100]


async def _odp_dispatch(
    conn: Any, approval: Mapping[str, Any], payload: Mapping[str, Any], now: datetime,
    transport: httpx.AsyncBaseTransport | None, environ: Mapping[str, str] | None,
) -> dict[str, Any]:
    endpoint = str(approval["endpoint"])
    if endpoint not in (ODP_SEARCH_ENDPOINT, ODP_ENRICHED_ENDPOINT):
        raise SearchAdapterError("endpoint_not_allowed")
    api_key = _env(environ, "USPTO_ODP_API_KEY")
    if not api_key:
        raise SearchAdapterError("provider_key_missing")
    key_sha = sha256(api_key.encode("utf-8")).hexdigest()
    lease_id = _acquire_odp_lock(conn, key_sha, now)
    try:
        period = _period_start_weekly(now, week_start_weekday=6)  # Sunday 00:00 UTC
        _consume_usage(
            conn, "uspto_odp", "metadata_weekly", period, now=now, requests=1,
            request_limit=ODP_METADATA_WEEKLY_LIMIT, quota_code="odp_weekly_quota_exceeded",
        )
        body = {
            "criteria": query_text(payload),
            "start": 0,
            "rows": 25,
        }
        headers = {
            "x-api-key": api_key,
            "content-type": "application/x-www-form-urlencoded",
            "accept": "application/json",
        }
        try:
            async with httpx.AsyncClient(transport=transport, timeout=15.0, follow_redirects=False, trust_env=False) as client:
                response = await client.request(
                    "POST", endpoint, headers=headers,
                    content=urlencode({k: str(v) for k, v in body.items()}).encode("ascii"),
                )
        except httpx.HTTPError as error:
            raise SearchAdapterError("provider_transport_error") from error
        request_units, response_bytes = _request_units_and_bytes(response)
        if response.status_code != 200:
            raise SearchAdapterError("odp_http_error", status=response.status_code)
        try:
            data = response.json()
        except ValueError as error:
            raise SearchAdapterError("invalid_provider_response") from error
        hits = _parse_odp_hits(data)
        return {
            "hits": hits,
            "request_units": request_units,
            "response_bytes": response_bytes,
            "provider_metadata": {"license": "USPTO Open Data Portal public data"},
        }
    finally:
        _release_odp_lock(conn, key_sha, lease_id)


async def _bigquery_dispatch(
    conn: Any, approval: Mapping[str, Any], payload: Mapping[str, Any], now: datetime,
    transport: httpx.AsyncBaseTransport | None, environ: Mapping[str, str] | None,
) -> dict[str, Any]:
    token = _env(environ, "GOOGLE_PATENTS_BIGQUERY_TOKEN")
    if not token:
        raise SearchAdapterError("provider_key_missing")
    period = _period_start_monthly(now)
    used = _used_bytes(conn, "google_patents_bigquery", "bytes_monthly", period)
    if used >= BIGQUERY_MONTHLY_BYTE_LIMIT:
        raise SearchAdapterError("bigquery_monthly_quota_exceeded")
    _consume_usage(
        conn, "google_patents_bigquery", "bytes_monthly", period, now=now,
        requests=1, quota_code="bigquery_monthly_quota_exceeded",
    )
    terms = list(payload["keywords"]) + list(payload["cpc"]) + list(payload["ipc"]) + list(payload["publicTerms"])
    sql = (
        "SELECT publication_number, family_id, title "
        "FROM `patents-public-data.patents.publications` "
        "WHERE EXISTS (SELECT 1 FROM UNNEST(@terms) t WHERE LOWER(title) LIKE CONCAT('%', LOWER(t), '%')) "
        "LIMIT @limit"
    )
    body = {
        "query": sql,
        "useLegacySql": False,
        "parameterMode": "NAMED",
        "queryParameters": [
            {
                "name": "terms",
                "parameterType": {"type": "ARRAY", "arrayType": {"type": "STRING"}},
                "parameterValue": {"arrayValues": [{"value": term} for term in terms]},
            },
            {
                "name": "limit",
                "parameterType": {"type": "INT64"},
                "parameterValue": {"value": "25"},
            },
        ],
        "maxResults": 25,
        "location": "US",
        "maximumBytesBilled": str(max(0, BIGQUERY_MONTHLY_BYTE_LIMIT - used)),
    }
    headers = {"authorization": f"Bearer {token}", "content-type": "application/json", "accept": "application/json"}
    try:
        async with httpx.AsyncClient(transport=transport, timeout=20.0, follow_redirects=False, trust_env=False) as client:
            response = await client.post(BIGQUERY_ENDPOINT, headers=headers, json=body)
    except httpx.HTTPError as error:
        raise SearchAdapterError("provider_transport_error") from error
    request_units, response_bytes = _request_units_and_bytes(response)
    if response.status_code != 200:
        raise SearchAdapterError("bigquery_http_error", status=response.status_code)
    try:
        data = response.json()
    except ValueError as error:
        raise SearchAdapterError("invalid_provider_response") from error
    bytes_processed = data.get("totalBytesProcessed", 0) if isinstance(data, dict) else 0
    try:
        processed = int(bytes_processed)
    except (TypeError, ValueError):
        processed = response_bytes
    _consume_usage(
        conn, "google_patents_bigquery", "bytes_monthly", period, now=now,
        bytes_delta=max(0, processed), byte_limit=BIGQUERY_MONTHLY_BYTE_LIMIT,
        quota_code="bigquery_monthly_quota_exceeded",
    )
    fields: list[str] = []
    rows = data.get("rows", []) if isinstance(data, dict) else []
    if isinstance(data, dict) and isinstance(data.get("schema"), dict):
        fields = [field.get("name", "") for field in data["schema"].get("fields", []) if isinstance(field, dict)]
    hits: list[dict[str, Any]] = []
    if isinstance(rows, list):
        for row in rows[:100]:
            values = row.get("f", []) if isinstance(row, dict) else []
            record = {}
            for index, item in enumerate(values):
                key = fields[index] if index < len(fields) and fields[index] else f"col{index}"
                record[key] = item.get("v") if isinstance(item, dict) else None
            publication = record.get("publication_number")
            title = record.get("title")
            if not isinstance(publication, str) or not publication.strip() or not isinstance(title, str) or not title.strip():
                continue
            hits.append({
                "publicationNumber": publication.strip()[:240],
                "familyId": record.get("family_id") if isinstance(record.get("family_id"), str) else None,
                "title": title.strip()[:500],
                "sourceUrl": f"https://patents.google.com/patent/{quote(publication.strip())}",
                "rawPayload": {**record, "license": "CC BY 4.0", "attribution": BIGQUERY_ATTRIBUTION},
            })
    return {
        "hits": hits,
        "request_units": request_units,
        "response_bytes": response_bytes,
        "provider_metadata": {"license": "CC BY 4.0", "attribution": BIGQUERY_ATTRIBUTION},
    }


def _epo_off_peak_ok(now: datetime) -> bool:
    current = now.astimezone(timezone.utc)
    if current.weekday() >= 5:  # Saturday / Sunday UTC
        return True
    hour = current.hour
    return hour >= 19 or hour < 7


async def _epo_dispatch(
    conn: Any, approval: Mapping[str, Any], payload: Mapping[str, Any], now: datetime,
    transport: httpx.AsyncBaseTransport | None, environ: Mapping[str, str] | None,
) -> dict[str, Any]:
    if not _epo_off_peak_ok(now):
        raise SearchAdapterError("epo_off_peak_required")
    client_key = _env(environ, "EPO_OPS_CLIENT_KEY")
    client_secret = _env(environ, "EPO_OPS_CLIENT_SECRET")
    if not client_key or not client_secret:
        raise SearchAdapterError("provider_key_missing")
    period = _period_start_weekly(now, week_start_weekday=0)  # Monday 00:00 UTC
    used = _used_bytes(conn, "epo_ops", "weekly_bytes", period)
    if used >= EPO_WEEKLY_BYTE_LIMIT:
        raise SearchAdapterError("epo_weekly_quota_exceeded")
    _consume_usage(
        conn, "epo_ops", "weekly_bytes", period, now=now, requests=1,
        quota_code="epo_weekly_quota_exceeded",
    )
    basic = base64.b64encode(f"{client_key}:{client_secret}".encode("utf-8")).decode("ascii")
    try:
        async with httpx.AsyncClient(transport=transport, timeout=20.0, follow_redirects=False, trust_env=False) as client:
            token_response = await client.post(
                EPO_AUTH_ENDPOINT,
                headers={
                    "authorization": f"Basic {basic}",
                    "content-type": "application/x-www-form-urlencoded",
                    "accept": "application/json",
                },
                content=b"grant_type=client_credentials",
            )
            if token_response.status_code != 200:
                raise SearchAdapterError("epo_auth_failed", status=token_response.status_code)
            try:
                token_data = token_response.json()
                access_token = token_data["access_token"]
            except (ValueError, KeyError, TypeError) as error:
                raise SearchAdapterError("invalid_provider_response") from error
            response = await client.get(
                EPO_SEARCH_ENDPOINT,
                params={"q": query_text(payload)},
                headers={"authorization": f"Bearer {access_token}", "accept": "application/xml"},
            )
    except httpx.HTTPError as error:
        raise SearchAdapterError("provider_transport_error") from error
    if response.status_code != 200:
        raise SearchAdapterError("epo_http_error", status=response.status_code)
    total_bytes = len(token_response.content) + len(response.content)
    _consume_usage(
        conn, "epo_ops", "weekly_bytes", period, now=now, bytes_delta=total_bytes,
        byte_limit=EPO_WEEKLY_BYTE_LIMIT, quota_code="epo_weekly_quota_exceeded",
    )
    hits = _parse_epo_hits(response.content)
    return {
        "hits": hits,
        "request_units": 2,
        "response_bytes": total_bytes,
        "provider_metadata": {"provider": "EPO OPS v3.2"},
    }


def _parallel_options(approval: Mapping[str, Any]) -> dict[str, Any]:
    options = approval.get("provider_options")
    if isinstance(options, str):
        try:
            options = json.loads(options)
        except ValueError:
            options = None
    return options if isinstance(options, dict) else {}


async def _parallel_search_dispatch(
    conn: Any, approval: Mapping[str, Any], payload: Mapping[str, Any], now: datetime,
    transport: httpx.AsyncBaseTransport | None, environ: Mapping[str, str] | None,
) -> dict[str, Any]:
    endpoint = str(approval["endpoint"])
    if endpoint != PARALLEL_EU_SEARCH_ENDPOINT:
        if urlsplit(endpoint).hostname == "api.parallel.ai":
            raise SearchAdapterError("parallel_payg_blocked")
        raise SearchAdapterError("endpoint_not_allowed")
    mode = approval.get("mode")
    if mode not in PARALLEL_SEARCH_MODES:
        raise SearchAdapterError("parallel_mode_not_allowed")
    _export_gate_recheck(conn, approval, now)
    api_key = _env(environ, "PARALLEL_EU_API_KEY")
    if not api_key:
        raise SearchAdapterError("provider_key_missing")
    options = _parallel_options(approval)
    max_results = options.get("maxResults", 5)
    if not isinstance(max_results, int) or max_results < 1 or max_results > 20:
        raise SearchAdapterError("provider_option_invalid")
    body = {
        "search_queries": [query_text(payload)],
        "mode": mode,
        "advanced_settings": {"max_results": max_results},
    }
    headers = {"x-api-key": api_key, "content-type": "application/json", "accept": "application/json"}
    try:
        async with httpx.AsyncClient(transport=transport, timeout=20.0, follow_redirects=False, trust_env=False) as client:
            response = await client.post(PARALLEL_EU_SEARCH_ENDPOINT, headers=headers, json=body)
    except httpx.HTTPError as error:
        raise SearchAdapterError("provider_transport_error") from error
    request_units, response_bytes = _request_units_and_bytes(response)
    if response.status_code != 200:
        raise SearchAdapterError("parallel_http_error", status=response.status_code)
    try:
        data = response.json()
    except ValueError as error:
        raise SearchAdapterError("invalid_provider_response") from error
    results = data.get("results", []) if isinstance(data, dict) else []
    hits: list[dict[str, Any]] = []
    if isinstance(results, list):
        for result in results[:20]:
            if not isinstance(result, dict):
                continue
            url = result.get("url") if isinstance(result.get("url"), str) else None
            publication = result.get("publication_number") if isinstance(result.get("publication_number"), str) else None
            if not publication and url:
                match = re.search(r"/patent/([^/?#]+)", url)
                publication = match.group(1) if match else url
            title = result.get("title") if isinstance(result.get("title"), str) and result.get("title").strip() else publication
            if not publication or not title:
                continue
            hits.append({
                "publicationNumber": publication.strip()[:240],
                "familyId": result.get("family_id") if isinstance(result.get("family_id"), str) else None,
                "title": title.strip()[:500],
                "sourceUrl": url,
                "rawPayload": result,
            })
    return {
        "hits": hits,
        "request_units": request_units,
        "response_bytes": response_bytes,
        "provider_metadata": {"residency": "EU", "zdr": True, "mode": mode},
    }


def _validate_public_urls(urls: Any) -> list[str]:
    if not isinstance(urls, list) or not (1 <= len(urls) <= 20):
        raise SearchAdapterError("provider_option_invalid")
    normalized: list[str] = []
    for candidate in urls:
        if not isinstance(candidate, str) or len(candidate) > 2048:
            raise SearchAdapterError("provider_option_invalid")
        parsed = urlsplit(candidate)
        if parsed.scheme != "https" or not parsed.hostname or parsed.username or parsed.password:
            raise SearchAdapterError("provider_option_invalid")
        host = parsed.hostname.lower()
        if host == "localhost" or host.endswith(".local") or re.match(r"^(?:127|10)\.", host) or host.startswith("192.168.") or host.startswith("169.254."):
            raise SearchAdapterError("provider_option_invalid")
        normalized.append(candidate)
    return normalized


async def _parallel_extract_dispatch(
    conn: Any, approval: Mapping[str, Any], payload: Mapping[str, Any], now: datetime,
    transport: httpx.AsyncBaseTransport | None, environ: Mapping[str, str] | None,
) -> dict[str, Any]:
    endpoint = str(approval["endpoint"])
    if endpoint != PARALLEL_EU_EXTRACT_ENDPOINT:
        if urlsplit(endpoint).hostname == "api.parallel.ai":
            raise SearchAdapterError("parallel_payg_blocked")
        raise SearchAdapterError("endpoint_not_allowed")
    if approval.get("mode") != "fast":
        raise SearchAdapterError("parallel_mode_not_allowed")
    _export_gate_recheck(conn, approval, now)
    api_key = _env(environ, "PARALLEL_EU_API_KEY")
    if not api_key:
        raise SearchAdapterError("provider_key_missing")
    options = _parallel_options(approval)
    urls = _validate_public_urls(options.get("urls"))
    body = {"urls": urls, "mode": "fast"}
    headers = {"x-api-key": api_key, "content-type": "application/json", "accept": "application/json"}
    try:
        async with httpx.AsyncClient(transport=transport, timeout=25.0, follow_redirects=False, trust_env=False) as client:
            response = await client.post(PARALLEL_EU_EXTRACT_ENDPOINT, headers=headers, json=body)
    except httpx.HTTPError as error:
        raise SearchAdapterError("provider_transport_error") from error
    request_units, response_bytes = _request_units_and_bytes(response)
    if response.status_code != 200:
        raise SearchAdapterError("parallel_http_error", status=response.status_code)
    try:
        data = response.json()
    except ValueError as error:
        raise SearchAdapterError("invalid_provider_response") from error
    results = data.get("results", []) if isinstance(data, dict) else []
    hits: list[dict[str, Any]] = []
    if isinstance(results, list):
        for result in results[:20]:
            if not isinstance(result, dict):
                continue
            url = result.get("url") if isinstance(result.get("url"), str) else None
            publication = result.get("publication_number") if isinstance(result.get("publication_number"), str) else None
            if not publication and url:
                match = re.search(r"/patent/([^/?#]+)", url)
                publication = match.group(1) if match else url
            title = result.get("title") if isinstance(result.get("title"), str) and result.get("title").strip() else publication
            if not publication or not title:
                continue
            hits.append({
                "publicationNumber": publication.strip()[:240],
                "familyId": result.get("family_id") if isinstance(result.get("family_id"), str) else None,
                "title": title.strip()[:500],
                "sourceUrl": url,
                "rawPayload": result,
            })
    return {
        "hits": hits,
        "request_units": request_units,
        "response_bytes": response_bytes,
        "provider_metadata": {"residency": "EU", "zdr": True, "mode": "fast"},
    }


def assert_parallel_endpoint(endpoint: str) -> str:
    host = (urlsplit(endpoint).hostname or "").lower()
    if host == "api.parallel.ai" or host.endswith(".api.parallel.ai"):
        raise SearchAdapterError("parallel_payg_blocked")
    if host != "eu.parallel.ai":
        raise SearchAdapterError("parallel_endpoint_not_allowed")
    return endpoint


def manual_inpass_lookup(query: str | None = None) -> dict[str, Any]:
    return {
        "provider": "inpass",
        "mode": "manual_only",
        "automatedDispatch": False,
        "url": INPASS_MANUAL_URL,
        "instructions": [
            "Open the IP India InPASS public search portal in a browser.",
            "Complete the CAPTCHA manually and perform the lookup as a human researcher.",
            "Record relevant publication or application details manually as a Curated Reference candidate.",
        ],
        "query": query.strip()[:120] if isinstance(query, str) and query.strip() else None,
    }


def _run_status_for_error(code: str) -> str:
    if "quota" in code or "limit" in code:
        return "quota_limited"
    if code in {
        "parallel_payg_blocked", "us_eu_export_blocked", "inpass_manual_only",
        "scrubber_rejected", "endpoint_not_allowed", "provider_mismatch", "search_scope_revoked",
    }:
        return "blocked"
    return "failed"


def _record_run(
    conn: Any, approval: Mapping[str, Any], *, status: str, now: datetime,
    request_units: int = 0, response_bytes: int = 0, error_code: str | None = None,
) -> str:
    run_id = str(uuid4())
    with conn.cursor() as cur:
        cur.execute(
            """
            INSERT INTO search.search_runs
                (run_id, query_id, approval_id, tenant_id, matter_id, provider, endpoint, mode,
                 status, request_units, response_bytes, error_code, created_at, completed_at)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            """,
            (
                run_id, str(approval["query_id"]), str(approval["approval_id"]),
                str(approval["tenant_id"]), approval.get("matter_id"), str(approval["provider"]),
                str(approval["endpoint"]), approval.get("mode"), status, request_units,
                response_bytes, error_code, now, None if status == "pending" else now,
            ),
        )
    return run_id


def _persist_hits(conn: Any, approval: Mapping[str, Any], run_id: str, hits: list[dict[str, Any]], now: datetime) -> list[str]:
    hit_ids: list[str] = []
    expires_at = now + timedelta(days=90)
    for hit in hits:
        publication = str(hit.get("publicationNumber", "")).strip()
        title = str(hit.get("title", "")).strip()
        if not publication or not title:
            continue
        hit_id = str(uuid4())
        with conn.cursor() as cur:
            cur.execute(
                """
                INSERT INTO search.search_hits
                    (hit_id, run_id, tenant_id, matter_id, provider, publication_number, family_id,
                     title, source_url, raw_payload, created_at, expires_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    hit_id, run_id, str(approval["tenant_id"]), approval.get("matter_id"),
                    str(approval["provider"]), publication[:240], hit.get("familyId"),
                    title[:500], hit.get("sourceUrl"), Jsonb(hit.get("rawPayload", {})),
                    now, expires_at,
                ),
            )
        hit_ids.append(hit_id)
    return hit_ids


async def _dispatch_approved_search(
    conn: Any,
    approval_id: str,
    *,
    tenant_id: str,
    now: datetime,
    transport: httpx.AsyncBaseTransport | None = None,
    environ: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    """Dispatch one human-approved, scrubbed query and persist its run/hits."""
    set_search_context(conn, tenant_id, actor_user_id="search_worker")
    approval = _approval_row(conn, approval_id)
    provider = str(approval["provider"])
    if provider == "inpass" or provider == "inpass_manual":
        raise SearchAdapterError("inpass_manual_only")
    try:
        payload, endpoint, residency, mode = _require_explicit_approval(
            approval, tenant_id, now, provider,
        )
        _validate_endpoint_for_provider(provider, endpoint)
        with conn.cursor() as cur:
            cur.execute("SELECT search.is_scope_authorized(%s, %s, %s)",
                        (tenant_id, approval["approved_by_user_id"], approval.get("matter_id")))
            scope = cur.fetchone()
            if not scope or scope[0] is not True:
                raise SearchAdapterError("search_scope_revoked")
        expected_residency = {
            "uspto_odp": "US",
            "google_patents_bigquery": "US",
            "epo_ops": "EU",
            "eu_parallel_search": "EU",
            "eu_parallel_extract": "EU",
        }.get(provider)
        if residency != expected_residency:
            raise SearchAdapterError("residency_mismatch")
        if provider == "eu_parallel_search":
            if mode not in PARALLEL_SEARCH_MODES:
                raise SearchAdapterError("parallel_mode_not_allowed")
            result = await _parallel_search_dispatch(conn, approval, payload, now, transport, environ)
        elif provider == "eu_parallel_extract":
            if mode not in PARALLEL_EXTRACT_MODES:
                raise SearchAdapterError("parallel_mode_not_allowed")
            result = await _parallel_extract_dispatch(conn, approval, payload, now, transport, environ)
        elif provider == "uspto_odp":
            result = await _odp_dispatch(conn, approval, payload, now, transport, environ)
        elif provider == "google_patents_bigquery":
            result = await _bigquery_dispatch(conn, approval, payload, now, transport, environ)
        elif provider == "epo_ops":
            result = await _epo_dispatch(conn, approval, payload, now, transport, environ)
        else:
            raise SearchAdapterError("provider_not_allowed")
        run_id = _record_run(
            conn, approval, status="succeeded", now=now,
            request_units=int(result.get("request_units", 0)),
            response_bytes=int(result.get("response_bytes", 0)),
        )
        hit_ids = _persist_hits(conn, approval, run_id, list(result.get("hits", [])), now)
        with conn.cursor() as cur:
            cur.execute(
                "UPDATE search.search_queries SET status = 'completed' WHERE query_id = %s AND tenant_id = %s",
                (str(approval["query_id"]), str(tenant_id)),
            )
        return {
            "runId": run_id,
            "approvalId": str(approval["approval_id"]),
            "queryId": str(approval["query_id"]),
            "provider": provider,
            "status": "succeeded",
            "hits": result.get("hits", []),
            "hitIds": hit_ids,
            "hitExpiresAt": (now + timedelta(days=90)).isoformat(),
            "requestUnits": int(result.get("request_units", 0)),
            "responseBytes": int(result.get("response_bytes", 0)),
            "providerMetadata": result.get("provider_metadata", {}),
        }
    except SearchAdapterError as error:
        if error.code not in {
            "approval_not_found", "approval_tenant_mismatch", "approval_not_approved",
            "approval_payload_mismatch", "approval_expired", "explicit_approval_required",
            "provider_mismatch",
        }:
            try:
                _record_run(
                    conn, approval, status=_run_status_for_error(error.code), now=now,
                    error_code=error.code,
                )
            except Exception:
                pass
        raise


async def dispatch_approved_search(
    conn: Any,
    approval_id: str,
    *,
    tenant_id: str,
    now: datetime,
    transport: httpx.AsyncBaseTransport | None = None,
    environ: Mapping[str, str] | None = None,
) -> dict[str, Any]:
    # PgBouncer transaction pooling requires a transaction-local RLS scope.
    error: SearchAdapterError | None = None
    result: dict[str, Any] | None = None
    with conn.transaction():
        try:
            result = await _dispatch_approved_search(
                conn, approval_id, tenant_id=tenant_id, now=now,
                transport=transport, environ=environ,
            )
        except SearchAdapterError as exc:
            error = exc  # Commit usage and failure records before raising the fixed-code error.
    if error is not None:
        raise error
    assert result is not None
    return result


def run_search_once(
    conn: Any, *, now: datetime | None = None,
    transport: httpx.AsyncBaseTransport | None = None,
    environ: Mapping[str, str] | None = None,
) -> bool:
    """Claim and dispatch one explicitly approved query through the isolated search role."""
    at = now or datetime.now(timezone.utc)
    with conn.transaction(), conn.cursor(row_factory=dict_row) as cur:
        cur.execute("SELECT * FROM search.claim_dispatch_approval(%s)", (at,))
        claimed = cur.fetchone()
    if not claimed:
        return False
    tenant_id, approval_id = str(claimed["tenant_id"]), str(claimed["approval_id"])
    try:
        asyncio.run(dispatch_approved_search(conn, approval_id, tenant_id=tenant_id, now=at,
                                             transport=transport, environ=environ))
    except SearchAdapterError as exc:
        # A failed or expired dispatch is terminal; a fresh explicit approval is needed.
        with conn.transaction():
            set_search_context(conn, tenant_id)
            with conn.cursor() as cur:
                approval = _approval_row(conn, approval_id)
                cur.execute("""SELECT 1 FROM search.search_runs WHERE approval_id=%s""", (approval_id,))
                if cur.fetchone() is None:
                    _record_run(conn, approval, status=_run_status_for_error(exc.code), now=at, error_code=exc.code)
                cur.execute("""UPDATE search.search_queries SET status='rejected'
                    WHERE tenant_id=%s AND query_id=%s AND status='dispatched'""", (tenant_id, str(approval["query_id"])))
    return True
