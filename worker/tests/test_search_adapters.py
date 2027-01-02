"""Synthetic-only adapters tests against real Postgres roles and mocked HTTP transport."""

from __future__ import annotations

import asyncio
from datetime import datetime, timedelta, timezone
from hashlib import sha256
import json
import os
from pathlib import Path
import unittest
from urllib.parse import parse_qs, urlsplit
from uuid import uuid4
from zoneinfo import ZoneInfo

import httpx
import psycopg
from psycopg import sql
from psycopg.types.json import Jsonb

from patent_worker.search_adapters import (
    BIGQUERY_ATTRIBUTION,
    BIGQUERY_ENDPOINT,
    BIGQUERY_MONTHLY_BYTE_LIMIT,
    EPO_AUTH_ENDPOINT,
    EPO_SEARCH_ENDPOINT,
    EPO_WEEKLY_BYTE_LIMIT,
    INPASS_MANUAL_URL,
    ODP_ENRICHED_ENDPOINT,
    ODP_METADATA_WEEKLY_LIMIT,
    PARALLEL_EU_EXTRACT_ENDPOINT,
    PARALLEL_EU_SEARCH_ENDPOINT,
    SearchAdapterError,
    assert_parallel_endpoint,
    canonical_payload,
    dispatch_approved_search,
    manual_inpass_lookup,
    payload_digest,
    set_search_context,
    validate_scrubbed_payload,
)


ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")
VALID_PAYLOAD = {
    "keywords": ["solid state electrolyte", "separator"],
    "cpc": ["H01M10/0525"],
    "ipc": [],
    "publicTerms": ["nist thermoelectric reference"],
}
NOW = datetime(2026, 3, 2, 12, 0, tzinfo=timezone.utc)


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class SearchAdaptersTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"search_adapters_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute((ROOT / "db/bootstrap-roles.sql").read_text())
            admin.execute(sql.SQL("CREATE DATABASE {} OWNER patent_schema").format(sql.Identifier(cls.dbname)))
        cls.addClassCleanup(cls.drop_test_database)
        cls.admin = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True)
        cls.addClassCleanup(cls.admin.close)
        cls.admin.execute("SET ROLE patent_schema")
        for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
            cls.admin.execute(migration.read_text())
        cls.admin.execute("RESET ROLE")

        cls.search = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True)
        cls.addClassCleanup(cls.search.close)
        cls.search.execute("SET ROLE search_worker")
        cls.web = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True)
        cls.addClassCleanup(cls.web.close)
        cls.web.execute("SET ROLE patent_web")
        cls.worker = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True)
        cls.addClassCleanup(cls.worker.close)
        cls.worker.execute("SET ROLE patent_worker")
        cls.drafting = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True)
        cls.addClassCleanup(cls.drafting.close)
        cls.drafting.execute("SET ROLE drafting_worker")

        cls.tenant_id = str(uuid4())
        cls.matter_unpublished = str(uuid4())
        cls.matter_published = str(uuid4())
        cls.matter_ffl = str(uuid4())
        cls.user_id = "user_search_adapter_test"
        cls.admin.execute(
            """INSERT INTO patent.tenants
                 (tenant_id, tenant_kind, display_name, personal_owner_user_id, created_by_user_id)
               VALUES (%s, 'personal', 'Synthetic search tenant', %s, %s)""",
            (cls.tenant_id, cls.user_id, cls.user_id),
        )
        cls.admin.execute(
            """INSERT INTO patent.tenant_members
                 (tenant_id, user_id, org_role)
               VALUES (%s, %s, 'tenant_owner')""",
            (cls.tenant_id, cls.user_id),
        )
        for matter_id, title in (
            (cls.matter_unpublished, "Unpublished US matter"),
            (cls.matter_published, "Published US matter"),
            (cls.matter_ffl, "FFL cleared US matter"),
        ):
            cls.admin.execute(
                """INSERT INTO patent.matters
                     (matter_id, tenant_id, title, owner_user_id, created_by_user_id)
                   VALUES (%s, %s, %s, %s, %s)""",
                (matter_id, cls.tenant_id, title, cls.user_id, cls.user_id),
            )
            cls.admin.execute(
                """INSERT INTO patent.matter_members
                     (tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id)
                   VALUES (%s, %s, %s, 'matter_lead', false, %s)""",
                (cls.tenant_id, matter_id, cls.user_id, cls.user_id),
            )
        cls.admin.execute(
            """INSERT INTO patent.matter_export_posture
                 (tenant_id, matter_id, origin_jurisdiction, matter_jurisdiction, published,
                  publication_reference, ffl_cleared, updated_by_user_id, updated_at)
               VALUES (%s, %s, 'US', 'US', true, 'US 2026/000123 A1', false, %s, %s),
                      (%s, %s, 'US', 'US', false, NULL, true, %s, %s)""",
            (
                cls.tenant_id, cls.matter_published, cls.user_id, NOW,
                cls.tenant_id, cls.matter_ffl, cls.user_id, NOW,
            ),
        )

    @classmethod
    def drop_test_database(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE IF EXISTS {} WITH (FORCE)").format(sql.Identifier(cls.dbname)))

    def setUp(self):
        self.admin.execute(
            "TRUNCATE search.search_hits, search.search_runs, search.search_dispatch_approvals, "
            "search.search_queries, search.curated_candidates, search.search_sessions, "
            "search.provider_usage, search.odp_key_locks"
        )

    def create_approval(
        self,
        *,
        provider: str,
        endpoint: str,
        residency: str,
        mode: str | None = None,
        matter_id: str | None = None,
        payload: dict | None = None,
        export_clearance: str = "not_required",
        provider_options: dict | None = None,
        approved_at: datetime | None = None,
        expires_at: datetime | None = None,
        query_status: str = "approved",
        query_payload: dict | None = None,
        query_hash: str | None = None,
        approval_hash: str | None = None,
    ) -> str:
        payload = VALID_PAYLOAD if payload is None else payload
        query_payload = payload if query_payload is None else query_payload
        digest = payload_digest(payload)
        query_hash = query_hash if query_hash is not None else digest
        approval_hash = approval_hash if approval_hash is not None else digest
        query_id = str(uuid4())
        approval_id = str(uuid4())
        approved_at = approved_at or NOW
        expires_at = expires_at or (approved_at + timedelta(hours=1))
        with self.search.transaction(), self.search.cursor() as cur:
            set_search_context(self.search, self.tenant_id)
            cur.execute(
                """INSERT INTO search.search_queries
                     (query_id, tenant_id, matter_id, created_by_user_id, scrubbed_payload,
                      payload_sha256, scrubber_version, status, created_at, expires_at)
                   VALUES (%s, %s, %s, %s, %s, %s,
                           'search-scrubber-v1', %s, %s, %s)""",
                (
                    query_id, self.tenant_id, matter_id, self.user_id, Jsonb(query_payload), query_hash,
                    query_status, approved_at, approved_at + timedelta(days=90),
                ),
            )
            cur.execute(
                """INSERT INTO search.search_dispatch_approvals
                     (approval_id, query_id, tenant_id, matter_id, approved_by_user_id,
                      payload_approved, endpoint_approved, residency_approved, payload_sha256,
                      endpoint, provider, residency, mode, provider_options, export_clearance,
                      export_checked_at, approved_at, expires_at)
                   VALUES (%s, %s, %s, %s, %s, true, true, true, %s,
                           %s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                (
                    approval_id, query_id, self.tenant_id, matter_id, self.user_id, approval_hash,
                    endpoint, provider, residency, mode, Jsonb(provider_options or {}),
                    export_clearance, approved_at, approved_at, expires_at,
                ),
            )
        return approval_id

    def dispatch(self, approval_id: str, *, now: datetime | None = None, handler=None, environ=None):
        transport = httpx.MockTransport(handler) if handler is not None else None
        return asyncio.run(dispatch_approved_search(
            self.search, approval_id, tenant_id=self.tenant_id,
            now=now or NOW, transport=transport, environ=environ,
        ))

    def test_role_isolation_and_python_scrubber_rejections(self):
        roles = self.admin.execute(
            "SELECT rolname, rolbypassrls FROM pg_roles "
            "WHERE rolname IN ('search_worker','drafting_worker','patent_web','patent_worker') ORDER BY rolname"
        ).fetchall()
        self.assertEqual(roles, [
            ("drafting_worker", False), ("patent_web", False),
            ("patent_worker", False), ("search_worker", False),
        ])
        grants = self.admin.execute(
            """SELECT
                 has_schema_privilege('search_worker','patent','USAGE'),
                 has_table_privilege('search_worker','patent.matters','SELECT'),
                 has_table_privilege('search_worker','patent.ids_references','SELECT'),
                 has_schema_privilege('patent_web','search','USAGE'),
                 has_schema_privilege('patent_worker','search','USAGE'),
                 has_schema_privilege('drafting_worker','search','USAGE'),
                 has_table_privilege('drafting_worker','search.search_hits','SELECT'),
                 has_table_privilege('search_worker','search.search_queries','SELECT,INSERT,UPDATE')"""
        ).fetchone()
        self.assertEqual(grants, (False, False, False, False, False, False, False, True))
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            self.search.execute("SELECT count(*) FROM patent.matters")
        for role_conn in (self.web, self.worker, self.drafting):
            with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                role_conn.execute("SELECT count(*) FROM search.search_queries")

        self.assertEqual(
            json.loads(canonical_payload(VALID_PAYLOAD)),
            {"keywords": ["separator", "solid state electrolyte"], "cpc": ["H01M10/0525"],
             "ipc": [], "publicTerms": ["nist thermoelectric reference"]},
        )
        validate_scrubbed_payload(VALID_PAYLOAD)
        for bad in [
            {"keywords": ["A method comprising: claim 1"], "cpc": [], "ipc": [], "publicTerms": []},
            {"keywords": ["Jane Doe"], "cpc": [], "ipc": [], "publicTerms": []},
            {"keywords": ["jane@example.test"], "cpc": [], "ipc": [], "publicTerms": []},
            {"keywords": ["Project Bluebird"], "cpc": [], "ipc": [], "publicTerms": []},
            {"keywords": ["threshold 4.2 bar"], "cpc": [], "ipc": [], "publicTerms": []},
            {"keywords": ["solid state"], "cpc": ["NOT-CPC"], "ipc": [], "publicTerms": []},
        ]:
            with self.assertRaises(SearchAdapterError) as caught:
                validate_scrubbed_payload(bad)
            self.assertEqual(caught.exception.code, "scrubber_rejected")
        with self.assertRaises(SearchAdapterError) as caught:
            assert_parallel_endpoint("https://api.parallel.ai/v1/search")
        self.assertEqual(caught.exception.code, "parallel_payg_blocked")
        manual = manual_inpass_lookup("synthetic battery query")
        self.assertEqual(manual["mode"], "manual_only")
        self.assertFalse(manual["automatedDispatch"])
        self.assertEqual(manual["url"], INPASS_MANUAL_URL)

    def test_odp_concurrency_enriched_citations_and_weekly_quota(self):
        env = {"USPTO_ODP_API_KEY": "synthetic-odp-key"}
        approval = self.create_approval(
            provider="uspto_odp", endpoint=ODP_ENRICHED_ENDPOINT, residency="US",
            matter_id=self.matter_published,
        )
        requests: list[httpx.Request] = []

        async def handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(200, json={
                "count": 1,
                "results": [{
                    "citedPublicationNumber": "US-10123456-B2",
                    "citedReferenceTitle": "Synthetic enriched cited reference",
                    "familyId": "FAM-ODP-1",
                }],
            })

        result = self.dispatch(approval, handler=handler, environ=env)
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(result["provider"], "uspto_odp")
        self.assertEqual(len(result["hits"]), 1)
        self.assertEqual(requests[0].url, httpx.URL(ODP_ENRICHED_ENDPOINT))
        self.assertEqual(requests[0].headers["x-api-key"], "synthetic-odp-key")
        self.assertEqual(requests[0].headers["content-type"], "application/x-www-form-urlencoded")
        body_params = parse_qs(requests[0].content.decode())
        self.assertIn("solid state electrolyte", body_params["criteria"][0])
        self.assertNotIn("claim", body_params["criteria"][0].lower())
        self.assertEqual(len(result["hitIds"]), 1)
        hit = self.admin.execute(
            "SELECT publication_number, family_id, title, expires_at - created_at AS ttl "
            "FROM search.search_hits WHERE hit_id = %s",
            (result["hitIds"][0],),
        ).fetchone()
        self.assertEqual(hit, ("US-10123456-B2", "FAM-ODP-1", "Synthetic enriched cited reference", timedelta(days=90)))
        run = self.admin.execute(
            "SELECT status, request_units FROM search.search_runs WHERE run_id = %s",
            (result["runId"],),
        ).fetchone()
        self.assertEqual(run, ("succeeded", 1))
        usage = self.admin.execute(
            "SELECT requests, period_start FROM search.provider_usage "
            "WHERE provider='uspto_odp' AND quota_key='metadata_weekly'"
        ).fetchone()
        self.assertEqual(usage, (1, datetime(2026, 3, 1, 0, 0, tzinfo=timezone.utc)))

        # A live lease for the same API key blocks a second concurrent request (including Enriched Citations).
        key_sha = sha256(b"synthetic-odp-key").hexdigest()
        self.admin.execute(
            "INSERT INTO search.odp_key_locks (key_sha256, lease_id, acquired_at, expires_at) "
            "VALUES (%s, %s, %s, %s)",
            (key_sha, str(uuid4()), NOW, NOW + timedelta(seconds=30)),
        )
        blocked_approval = self.create_approval(
            provider="uspto_odp", endpoint=ODP_ENRICHED_ENDPOINT, residency="US",
        )
        sent_before = len(requests)
        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(blocked_approval, handler=handler, environ=env)
        self.assertEqual(caught.exception.code, "odp_concurrent_limit")
        self.assertEqual(len(requests), sent_before)
        run_blocked = self.admin.execute(
            "SELECT status, error_code FROM search.search_runs WHERE approval_id = %s",
            (blocked_approval,),
        ).fetchone()
        self.assertEqual(run_blocked, ("quota_limited", "odp_concurrent_limit"))
        self.admin.execute("DELETE FROM search.odp_key_locks")
        # Lock is released after a normal call.
        self.dispatch(self.create_approval(
            provider="uspto_odp", endpoint=ODP_ENRICHED_ENDPOINT, residency="US",
        ), handler=handler, environ=env)
        self.assertEqual(self.admin.execute("SELECT count(*) FROM search.odp_key_locks").fetchone()[0], 0)

        self.admin.execute(
            "UPDATE search.provider_usage SET requests = %s "
            "WHERE provider='uspto_odp' AND quota_key='metadata_weekly'",
            (ODP_METADATA_WEEKLY_LIMIT,),
        )
        quota_approval = self.create_approval(
            provider="uspto_odp", endpoint=ODP_ENRICHED_ENDPOINT, residency="US",
        )
        sent_before = len(requests)
        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(quota_approval, handler=handler, environ=env)
        self.assertEqual(caught.exception.code, "odp_weekly_quota_exceeded")
        self.assertEqual(len(requests), sent_before)
        self.assertEqual(self.admin.execute(
            "SELECT status, error_code FROM search.search_runs WHERE approval_id = %s",
            (quota_approval,),
        ).fetchone(), ("quota_limited", "odp_weekly_quota_exceeded"))

    def test_epo_ops_off_peak_scheduling_and_weekly_byte_quota(self):
        env = {"EPO_OPS_CLIENT_KEY": "synthetic-epo-key", "EPO_OPS_CLIENT_SECRET": "synthetic-epo-secret"}
        peak_now = datetime(2026, 3, 3, 12, 0, tzinfo=timezone.utc)  # Tuesday daytime UTC
        approval = self.create_approval(
            provider="epo_ops", endpoint=EPO_SEARCH_ENDPOINT, residency="EU",
            approved_at=peak_now, expires_at=peak_now + timedelta(hours=12),
        )
        requests: list[httpx.Request] = []
        search_response_bytes: list[int] = []
        token_json = {"access_token": "synthetic-token"}
        token_bytes = json.dumps(token_json, separators=(",", ":")).encode()

        async def handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            if str(request.url) == EPO_AUTH_ENDPOINT:
                return httpx.Response(200, content=token_bytes, headers={"content-type": "application/json"})
            if str(request.url).startswith(EPO_SEARCH_ENDPOINT):
                xml = (
                    "<world-patent-data><search-result>"
                    '<exchange-document family-id="FAM-EPO-1" country="EP" doc-number="3456789" kind="A1">'
                    "<bibliographic-data><invention-title>Synthetic EPO reference</invention-title>"
                    "</bibliographic-data></exchange-document></search-result></world-patent-data>"
                )
                payload = xml.encode()
                search_response_bytes.append(len(payload))
                return httpx.Response(200, content=payload, headers={"content-type": "application/xml"})
            raise AssertionError("unexpected EPO request")

        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(approval, now=peak_now, handler=handler, environ=env)
        self.assertEqual(caught.exception.code, "epo_off_peak_required")
        self.assertEqual(requests, [])

        off_peak = datetime(2026, 3, 3, 20, 0, tzinfo=timezone.utc)  # 20:00 GMT is in the off-peak window
        result = self.dispatch(approval, now=off_peak, handler=handler, environ=env)
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(len(requests), 2)
        self.assertEqual(str(requests[0].url), EPO_AUTH_ENDPOINT)
        expected_basic = "Basic " + __import__("base64").b64encode(
            b"synthetic-epo-key:synthetic-epo-secret"
        ).decode()
        self.assertEqual(requests[0].headers["authorization"], expected_basic)
        self.assertEqual(requests[0].content, b"grant_type=client_credentials")
        self.assertTrue(str(requests[1].url).startswith(EPO_SEARCH_ENDPOINT))
        self.assertEqual(requests[1].headers["authorization"], "Bearer synthetic-token")
        params = parse_qs(urlsplit(str(requests[1].url)).query)
        self.assertIn("solid state electrolyte", params["q"][0])
        self.assertEqual(len(result["hits"]), 1)
        self.assertEqual(result["hits"][0]["publicationNumber"], "EP3456789A1")
        self.assertEqual(result["hits"][0]["familyId"], "FAM-EPO-1")
        usage = self.admin.execute(
            "SELECT requests, bytes_used, period_start FROM search.provider_usage "
            "WHERE provider='epo_ops' AND quota_key='weekly_bytes'"
        ).fetchone()
        self.assertEqual(usage[0], 1)
        expected_bytes = len(token_bytes) + search_response_bytes[0]
        self.assertEqual(usage[1], expected_bytes)
        self.assertEqual(usage[2], datetime(2026, 3, 2, 0, 0, tzinfo=timezone.utc))

        self.admin.execute(
            "UPDATE search.provider_usage SET bytes_used = %s "
            "WHERE provider='epo_ops' AND quota_key='weekly_bytes'",
            (EPO_WEEKLY_BYTE_LIMIT,),
        )
        quota_approval = self.create_approval(
            provider="epo_ops", endpoint=EPO_SEARCH_ENDPOINT, residency="EU",
            approved_at=off_peak, expires_at=off_peak + timedelta(hours=1),
        )
        sent_before = len(requests)
        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(quota_approval, now=off_peak, handler=handler, environ=env)
        self.assertEqual(caught.exception.code, "epo_weekly_quota_exceeded")
        self.assertEqual(len(requests), sent_before)

    def test_google_patents_bigquery_cc_by_4_and_monthly_quota(self):
        env = {"GOOGLE_PATENTS_BIGQUERY_TOKEN": "synthetic-bigquery-token"}
        now = datetime(2026, 3, 15, 15, 0, tzinfo=timezone.utc)
        approval = self.create_approval(
            provider="google_patents_bigquery", endpoint=BIGQUERY_ENDPOINT, residency="US",
            approved_at=now, expires_at=now + timedelta(hours=1),
        )
        requests: list[httpx.Request] = []

        async def handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(200, json={
                "jobComplete": True,
                "totalBytesProcessed": "123456",
                "schema": {"fields": [
                    {"name": "publication_number"}, {"name": "family_id"}, {"name": "title"},
                ]},
                "rows": [{"f": [
                    {"v": "US-2021-000555-A1"}, {"v": "FAM-BQ-1"}, {"v": "Synthetic BigQuery patent"},
                ]}],
            })

        result = self.dispatch(approval, now=now, handler=handler, environ=env)
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(len(requests), 1)
        self.assertEqual(str(requests[0].url), BIGQUERY_ENDPOINT)
        self.assertEqual(requests[0].headers["authorization"], "Bearer synthetic-bigquery-token")
        body = json.loads(requests[0].content)
        self.assertIn("patents-public-data.patents.publications", body["query"])
        self.assertFalse(body["useLegacySql"])
        array_values = body["queryParameters"][0]["parameterValue"]["arrayValues"]
        query_terms = {item["value"] for item in array_values}
        self.assertIn("solid state electrolyte", query_terms)
        self.assertIn("H01M10/0525", query_terms)
        self.assertFalse(any("claim" in term.lower() or "jane" in term.lower() for term in query_terms))
        self.assertEqual(body["maximumBytesBilled"], str(BIGQUERY_MONTHLY_BYTE_LIMIT))
        self.assertEqual(result["providerMetadata"]["license"], "CC BY 4.0")
        self.assertEqual(result["providerMetadata"]["attribution"], BIGQUERY_ATTRIBUTION)
        hit = self.admin.execute(
            "SELECT publication_number, family_id, title, source_url, raw_payload, "
            "expires_at - created_at AS ttl FROM search.search_hits WHERE hit_id = %s",
            (result["hitIds"][0],),
        ).fetchone()
        self.assertEqual(hit[0], "US-2021-000555-A1")
        self.assertEqual(hit[1], "FAM-BQ-1")
        self.assertEqual(hit[4]["license"], "CC BY 4.0")
        self.assertEqual(hit[4]["attribution"], BIGQUERY_ATTRIBUTION)
        self.assertIn("patents.google.com", hit[3])
        self.assertEqual(hit[5], timedelta(days=90))
        usage = self.admin.execute(
            "SELECT requests, bytes_used, period_start FROM search.provider_usage "
            "WHERE provider='google_patents_bigquery' AND quota_key='bytes_monthly'"
        ).fetchone()
        self.assertEqual(usage, (1, 123456, datetime(2026, 3, 1, 0, 0, tzinfo=timezone.utc)))

        self.admin.execute(
            "UPDATE search.provider_usage SET bytes_used = %s "
            "WHERE provider='google_patents_bigquery' AND quota_key='bytes_monthly'",
            (BIGQUERY_MONTHLY_BYTE_LIMIT,),
        )
        quota_approval = self.create_approval(
            provider="google_patents_bigquery", endpoint=BIGQUERY_ENDPOINT, residency="US",
            approved_at=now, expires_at=now + timedelta(hours=1),
        )
        sent_before = len(requests)
        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(quota_approval, now=now, handler=handler, environ=env)
        self.assertEqual(caught.exception.code, "bigquery_monthly_quota_exceeded")
        self.assertEqual(len(requests), sent_before)

    def test_parallel_eu_export_gate_payg_block_and_modes(self):
        env = {"PARALLEL_EU_API_KEY": "synthetic-parallel-eu-key"}
        # The DB constraint itself rejects api.parallel.ai PAYG endpoints.
        with self.assertRaises(psycopg.errors.CheckViolation):
            self.create_approval(
                provider="eu_parallel_search", endpoint="https://api.parallel.ai/v1/search",
                residency="EU", mode="turbo", matter_id=self.matter_published,
                export_clearance="publication",
            )
        # Mode constraint rejects unsupported EU Search modes and non-fast Extract modes.
        with self.assertRaises(psycopg.errors.CheckViolation):
            self.create_approval(
                provider="eu_parallel_search", endpoint=PARALLEL_EU_SEARCH_ENDPOINT,
                residency="EU", mode="advanced", matter_id=self.matter_published,
                export_clearance="publication",
            )
        with self.assertRaises(psycopg.errors.CheckViolation):
            self.create_approval(
                provider="eu_parallel_extract", endpoint=PARALLEL_EU_EXTRACT_ENDPOINT,
                residency="EU", mode="advanced", matter_id=self.matter_published,
                export_clearance="publication", provider_options={"urls": ["https://example.test/article"]},
            )

        requests: list[httpx.Request] = []

        async def handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(200, json={
                "results": [{
                    "url": "https://example.test/patent/US-2022-777777-A1",
                    "title": "Synthetic EU Parallel result",
                }],
            })

        # US-origin unpublished matter without publication or FFL clearance is blocked on dispatch.
        blocked = self.create_approval(
            provider="eu_parallel_search", endpoint=PARALLEL_EU_SEARCH_ENDPOINT,
            residency="EU", mode="turbo", matter_id=self.matter_unpublished,
            export_clearance="publication",
        )
        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(blocked, handler=handler, environ=env)
        self.assertEqual(caught.exception.code, "us_eu_export_blocked")
        self.assertEqual(requests, [])
        self.assertEqual(self.admin.execute(
            "SELECT status, error_code FROM search.search_runs WHERE approval_id = %s",
            (blocked,),
        ).fetchone(), ("blocked", "us_eu_export_blocked"))

        # Published US-origin matter permits EU Search with explicit mode and advanced_settings placement.
        published = self.create_approval(
            provider="eu_parallel_search", endpoint=PARALLEL_EU_SEARCH_ENDPOINT,
            residency="EU", mode="turbo", matter_id=self.matter_published,
            export_clearance="publication", provider_options={"maxResults": 7},
        )
        result = self.dispatch(published, handler=handler, environ=env)
        self.assertEqual(result["status"], "succeeded")
        self.assertEqual(len(requests), 1)
        self.assertEqual(str(requests[0].url), PARALLEL_EU_SEARCH_ENDPOINT)
        self.assertEqual(requests[0].headers["x-api-key"], "synthetic-parallel-eu-key")
        body = json.loads(requests[0].content)
        self.assertEqual(body["mode"], "turbo")
        self.assertEqual(body["search_queries"], ["solid state electrolyte separator H01M10/0525 nist thermoelectric reference"])
        self.assertEqual(body["advanced_settings"], {"max_results": 7})
        self.assertNotIn("max_results", body)
        self.assertEqual(len(result["hits"]), 1)
        self.assertEqual(result["hits"][0]["publicationNumber"], "US-2022-777777-A1")
        self.assertEqual(result["providerMetadata"], {"residency": "EU", "zdr": True, "mode": "turbo"})

        # Fast Extract is permitted only with explicit fast mode and public URLs.
        extract_handler_requests: list[httpx.Request] = []

        async def extract_handler(request: httpx.Request) -> httpx.Response:
            extract_handler_requests.append(request)
            return httpx.Response(200, json={
                "results": [{"url": "https://example.test/patent/EP-2023-888888-A1", "title": "Synthetic extract result"}],
            })

        ffl_extract = self.create_approval(
            provider="eu_parallel_extract", endpoint=PARALLEL_EU_EXTRACT_ENDPOINT,
            residency="EU", mode="fast", matter_id=self.matter_ffl,
            export_clearance="ffl_clearance", provider_options={"urls": ["https://example.test/article"]},
        )
        extract_result = self.dispatch(ffl_extract, handler=extract_handler, environ=env)
        self.assertEqual(extract_result["status"], "succeeded")
        self.assertEqual(len(extract_handler_requests), 1)
        self.assertEqual(str(extract_handler_requests[0].url), PARALLEL_EU_EXTRACT_ENDPOINT)
        extract_body = json.loads(extract_handler_requests[0].content)
        self.assertEqual(extract_body, {"urls": ["https://example.test/article"], "mode": "fast"})
        self.assertEqual(len(extract_result["hits"]), 1)

        # Private URLs are rejected before any HTTP send.
        bad_url_approval = self.create_approval(
            provider="eu_parallel_extract", endpoint=PARALLEL_EU_EXTRACT_ENDPOINT,
            residency="EU", mode="fast", matter_id=self.matter_ffl,
            export_clearance="ffl_clearance", provider_options={"urls": ["https://localhost/private"]},
        )
        sent_before = len(extract_handler_requests)
        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(bad_url_approval, handler=extract_handler, environ=env)
        self.assertEqual(caught.exception.code, "provider_option_invalid")
        self.assertEqual(len(extract_handler_requests), sent_before)

    def test_approval_integrity_expired_mismatch_scrubber_and_inpass_manual_only(self):
        env = {"USPTO_ODP_API_KEY": "synthetic-odp-key"}
        requests: list[httpx.Request] = []

        async def handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(200, json={"results": []})

        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(str(uuid4()), handler=handler, environ=env)
        self.assertEqual(caught.exception.code, "approval_not_found")

        expired = self.create_approval(
            provider="uspto_odp", endpoint=ODP_ENRICHED_ENDPOINT, residency="US",
            approved_at=NOW - timedelta(hours=2), expires_at=NOW - timedelta(hours=1),
        )
        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(expired, handler=handler, environ=env)
        self.assertEqual(caught.exception.code, "approval_expired")

        mismatch_payload = {
            "keywords": ["different scrubbed subject"], "cpc": [], "ipc": [], "publicTerms": [],
        }
        mismatch = self.create_approval(
            provider="uspto_odp", endpoint=ODP_ENRICHED_ENDPOINT, residency="US",
            query_payload=mismatch_payload,
        )
        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(mismatch, handler=handler, environ=env)
        self.assertEqual(caught.exception.code, "approval_payload_mismatch")

        malicious_payload = {
            "keywords": ["A method comprising: claim 1"], "cpc": [], "ipc": [], "publicTerms": [],
        }
        malicious = self.create_approval(
            provider="uspto_odp", endpoint=ODP_ENRICHED_ENDPOINT, residency="US",
            payload=malicious_payload,
        )
        with self.assertRaises(SearchAdapterError) as caught:
            self.dispatch(malicious, handler=handler, environ=env)
        self.assertEqual(caught.exception.code, "scrubber_rejected")
        self.assertEqual(requests, [])

        manual = manual_inpass_lookup()
        self.assertEqual(manual["mode"], "manual_only")
        self.assertFalse(manual["automatedDispatch"])
        self.assertEqual(manual["url"], INPASS_MANUAL_URL)


if __name__ == "__main__":
    unittest.main()
