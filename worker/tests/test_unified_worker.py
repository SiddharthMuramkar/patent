"""End-to-end tests for Wave 1 unified worker, LLM adapters, workflows, and RPC server."""

from __future__ import annotations

from datetime import datetime, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import unittest
from unittest.mock import patch
from urllib.parse import urlsplit
from uuid import uuid4
import zipfile

import httpx
import psycopg
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from patent_worker import (
    __main__ as worker_main,
    claim_tree as ct,
    dbos_durability as dur,
    kg as kgmod,
    llm_adapters,
    rpc_server,
    workflows,
)

ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")
NOW = datetime(2026, 4, 1, 12, 0, 0, tzinfo=timezone.utc)


def db_dsn(dbname: str, role: str | None = None) -> str:
    assert ADMIN_URL
    url = urlsplit(ADMIN_URL)
    host = url.hostname
    port = url.port or 5432
    user = role or url.username or "postgres"
    password = f":{url.password}" if (role is None and url.password) else ""
    query = f"?{url.query}" if url.query else ""
    return f"postgresql://{user}{password}@{host}:{port}/{dbname}{query}"


class UnifiedWorkerConfigAndAdapterTests(unittest.TestCase):
    def test_database_parameters_fail_closed_in_production(self):
        local_url = "postgresql://patent_worker@127.0.0.1:55437/patent_dev"
        # Unset PATENT_ALLOW_LOCAL_DB -> rejected
        with patch.dict(os.environ, {"PATENT_WORKER_DATABASE_URL": local_url}, clear=True):
            with self.assertRaises(ValueError):
                worker_main.database_parameters()
        # Production NODE_ENV overrides PATENT_ALLOW_LOCAL_DB=1 -> rejected
        with patch.dict(
            os.environ,
            {"PATENT_WORKER_DATABASE_URL": local_url, "PATENT_ALLOW_LOCAL_DB": "1", "NODE_ENV": "production"},
            clear=True,
        ):
            with self.assertRaises(ValueError):
                worker_main.database_parameters()
        # Production VERCEL_ENV overrides PATENT_ALLOW_LOCAL_DB=1 -> rejected
        with patch.dict(
            os.environ,
            {"PATENT_WORKER_DATABASE_URL": local_url, "PATENT_ALLOW_LOCAL_DB": "1", "VERCEL_ENV": "production"},
            clear=True,
        ):
            with self.assertRaises(ValueError):
                worker_main.database_parameters()
        # Local dev allowed -> accepted
        with patch.dict(
            os.environ,
            {"PATENT_WORKER_DATABASE_URL": local_url, "PATENT_ALLOW_LOCAL_DB": "1", "NODE_ENV": "development"},
            clear=True,
        ):
            params = worker_main.database_parameters()
            self.assertEqual(params["host"], "127.0.0.1")
            self.assertEqual(params["port"], 55437)
            self.assertEqual(params["user"], "patent_worker")
        # Neon pooled verify-full in production -> accepted
        neon_url = "postgresql://patent_worker:secret@ep-demo-pooler.us-east-2.aws.neon.tech/patent?sslmode=verify-full"
        with patch.dict(os.environ, {"PATENT_WORKER_DATABASE_URL": neon_url, "NODE_ENV": "production"}, clear=True):
            params = worker_main.database_parameters()
            self.assertEqual(params["sslmode"], "verify-full")
            self.assertEqual(params["channel_binding"], "require")

    def test_llm_mode_resolution_and_openrouter_zdr_wire_envelope(self):
        with patch.dict(os.environ, {}, clear=True):
            cfg = llm_adapters.resolve_llm_config()
            self.assertEqual(cfg.provider, "synthetic")
            self.assertEqual(cfg.engine_mode, "synthetic_demo")
            self.assertTrue(cfg.synthetic_demo)

        with patch.dict(os.environ, {"VERCEL_AI_GATEWAY_API_KEY": "gw-test"}, clear=True):
            cfg = llm_adapters.resolve_llm_config()
            self.assertEqual(cfg.provider, "vercel_gateway")
            self.assertEqual(cfg.engine_mode, "vercel_gateway_zdr")
            self.assertFalse(cfg.synthetic_demo)
            self.assertEqual(cfg.drafter_model, "anthropic/claude-sonnet-4.5")
            self.assertEqual(cfg.judge_model, "openai/gpt-4.1-mini")

        with patch.dict(os.environ, {"PATENT_OPENROUTER_API_KEY": "or-test"}, clear=True):
            cfg = llm_adapters.resolve_llm_config()
            self.assertEqual(cfg.provider, "openrouter")
            self.assertEqual(cfg.engine_mode, "openrouter_zdr")
            self.assertFalse(cfg.synthetic_demo)

        # Explicit live provider without API key must fail closed (never silently fall back to synthetic).
        with patch.dict(os.environ, {"PATENT_LLM_PROVIDER": "vercel_gateway"}, clear=True):
            with self.assertRaises(ValueError):
                llm_adapters.resolve_llm_config()
        with patch.dict(os.environ, {"PATENT_LLM_PROVIDER": "openrouter"}, clear=True):
            with self.assertRaises(ValueError):
                llm_adapters.resolve_llm_config()

        # Verify OpenRouter ZDR adapter sends strict ZDR headers & provider options.
        captured: list[dict[str, object]] = []

        def _handler(request: httpx.Request) -> httpx.Response:
            captured.append(json.loads(request.content.decode("utf-8")))
            return httpx.Response(200, json={
                "choices": [{
                    "message": {
                        "content": json.dumps({
                            "slot_id": "background",
                            "paragraphs": [{
                                "text": "Optical sorting trays separate geometric pieces along a sloped guide channel.",
                                "evidence_refs": ["KG.N0001"],
                                "figure_refs": [],
                                "paragraph_refs": [],
                            }],
                            "questions": [],
                        })
                    }
                }]
            })

        adapter = llm_adapters.OpenRouterZdrSlotAdapter(
            api_key="or-test-key",
            model="anthropic/claude-sonnet-4.5",
            transport=httpx.MockTransport(_handler),
        )
        out = adapter.slot({"slot_id": "background", "kind": "background", "evidence": [{"id": "KG.N0001"}]})
        self.assertEqual(out["slot_id"], "background")
        self.assertEqual(len(captured), 1)
        self.assertEqual(captured[0]["provider"], llm_adapters.OPENROUTER_ZDR_PROVIDER)
        self.assertEqual(captured[0]["model"], "anthropic/claude-sonnet-4.5")
        self.assertIs(captured[0]["stream"], False)

    def test_rpc_server_auth_drawing_and_word_addin(self):
        server, _ = rpc_server.start_rpc_server_background(host="127.0.0.1", port=0, secret="test-rpc-secret-123456")
        try:
            port = server.server_address[1]
            base = f"http://127.0.0.1:{port}"
            # Health check requires no secret
            h = httpx.get(f"{base}/health", timeout=5.0)
            self.assertEqual(h.status_code, 200)
            self.assertTrue(h.json()["ok"])

            # Missing or wrong secret -> 401
            unauth = httpx.post(f"{base}/internal/drawing-render", json={"command": "track_a_build"}, timeout=5.0)
            self.assertEqual(unauth.status_code, 401)
            wrong = httpx.post(
                f"{base}/internal/drawing-render",
                headers={"X-Worker-Secret": "wrong"},
                json={"command": "track_a_build"},
                timeout=5.0,
            )
            self.assertEqual(wrong.status_code, 401)

            # Real Track A vector PDF/A drawing via RPC
            dr = httpx.post(
                f"{base}/internal/drawing-render",
                headers={"X-Worker-Secret": "test-rpc-secret-123456"},
                json={
                    "command": "track_a_build",
                    "profile": "US",
                    "title": "TABLETOP SORTER",
                    "applicant": "SYNTHETIC APPLICANT",
                    "runPreflight": False,
                    "sheets": [{
                        "template": "block_architecture",
                        "figureLabel": "FIG. 1",
                        "nodes": [
                            {"id": "N1", "label": "FEED RAMP", "numeral": 100},
                            {"id": "N2", "label": "FELT STOP", "numeral": 102},
                        ],
                        "edges": [{"from": "N1", "to": "N2"}],
                    }],
                },
                timeout=30.0,
            )
            self.assertEqual(dr.status_code, 200)
            dr_json = dr.json()
            self.assertTrue(dr_json["ok"], dr_json)
            self.assertIn("pdfaBase64", dr_json)

            # Real Word Add-in round-trip via RPC
            wa = httpx.post(
                f"{base}/internal/word-addin",
                headers={"X-Worker-Secret": "test-rpc-secret-123456"},
                json={
                    "action": "validate_round_trip",
                    "spec": {
                        "schema": "word-addin-spec-v1",
                        "title": "Synthetic Tabletop Sorter",
                        "blocks": [
                            {"id": "H.0001", "kind": "heading", "section": "description", "text": "Detailed Description", "editable": False},
                            {"id": "P.0001", "kind": "description_paragraph", "section": "description", "numbering": "[0001]", "text": "A sloped ramp guides pieces into a tray.", "editable": True},
                        ],
                    },
                },
                timeout=30.0,
            )
            self.assertEqual(wa.status_code, 200)
            self.assertTrue(wa.json()["ok"], wa.json())
        finally:
            server.shutdown()
            server.server_close()


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated localhost Postgres cluster")
class UnifiedWorkerPipelinePostgresTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"unified_worker_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(f'CREATE DATABASE "{cls.dbname}" OWNER patent_schema')
        cls.addClassCleanup(cls.drop_db)
        cls.admin = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.admin.close)
        cls.admin.execute((ROOT / "db/bootstrap-roles.sql").read_text())
        cls.schema = psycopg.connect(db_dsn(cls.dbname, "patent_schema"), autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.schema.close)
        for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
            cls.schema.execute(migration.read_text())
        cls.web = psycopg.connect(db_dsn(cls.dbname, "patent_web"), autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.web.close)
        cls.worker = psycopg.connect(db_dsn(cls.dbname, "patent_worker"), autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.worker.close)

    @classmethod
    def drop_db(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(f'DROP DATABASE IF EXISTS "{cls.dbname}" WITH (FORCE)')

    def test_full_end_to_end_matter_pipeline_via_unified_worker(self):
        user_id = f"u_{uuid4().hex[:8]}"
        with self.web.transaction():
            self.web.execute("SELECT set_config('app.now', %s, true)", (NOW.isoformat(),))
            prov = self.web.execute(
                "SELECT * FROM patent.provision_identity(%s, NULL, NULL, NULL, %s)",
                (user_id, NOW.isoformat()),
            ).fetchone()
        tenant_id = str(prov["tenant_id"])
        matter_id = str(uuid4())
        upload_id = str(uuid4())
        disclosure_text = (
            "The technical problem is that mechanical desktop sorters jam when uneven tiles slide down narrow chutes. "
            "An inclined striped guide ramp routes crescent tiles toward an optical sensor module at the tray entrance. "
            "A cushioned felt stop mounted along the lower tray wall arrests each tile smoothly without rebound. "
            "A controller executes a validation step and emits a wire telemetry packet on a local API endpoint reporting sorted counts. "
            "This architecture reduces sorting jam rates by forty percent compared to rigid wall stops."
        )
        sha = hashlib.sha256(disclosure_text.encode("utf-8")).hexdigest()

        # Seed matter, upload metadata, upload blob text, and cleared compliance gate as web user.
        with self.web.transaction():
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true), set_config('app.now', %s, true)",
                (tenant_id, user_id, NOW.isoformat()),
            )
            self.web.execute(
                """INSERT INTO patent.matters (matter_id, tenant_id, title, owner_user_id, created_by_user_id, created_at, updated_at)
                   VALUES (%s, %s, 'Optical Tabletop Sorter With Cushioned Felt Stop', %s, %s, %s, %s)""",
                (matter_id, tenant_id, user_id, user_id, NOW.isoformat(), NOW.isoformat()),
            )
            self.web.execute(
                """INSERT INTO patent.matter_members (member_id, tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at)
                   VALUES (gen_random_uuid(), %s, %s, %s, 'matter_lead', false, %s, %s)""",
                (tenant_id, matter_id, user_id, user_id, NOW.isoformat()),
            )
            self.web.execute(
                """INSERT INTO patent.matter_uploads (upload_id, tenant_id, matter_id, filename, byte_size, content_sha256, uploaded_by_user_id, created_at)
                   VALUES (%s, %s, %s, 'inventor-notes.txt', %s, %s, %s, %s)""",
                (upload_id, tenant_id, matter_id, len(disclosure_text), sha, user_id, NOW.isoformat()),
            )
            self.web.execute(
                """INSERT INTO patent.matter_upload_blobs (tenant_id, matter_id, upload_id, ciphertext, nonce, auth_tag, key_version, extracted_text, extraction_status, created_at)
                   VALUES (%s, %s, %s, %s, %s, %s, 1, %s, 'extracted', %s)""",
                (tenant_id, matter_id, upload_id, disclosure_text.encode("utf-8"), b"0" * 12, b"1" * 16, disclosure_text, NOW.isoformat()),
            )
            self.web.execute(
                """INSERT INTO patent.compliance_gates (matter_id, tenant_id, facts, ffl_sequence_pinned, status, last_evaluation, last_evaluated_at, updated_by_user_id, created_at, updated_at)
                   VALUES (%s, %s, %s, 'us_5_12_auto', 'cleared', '{"blocked":false}'::jsonb, %s, %s, %s, %s)""",
                (
                    matter_id, tenant_id,
                    Jsonb({
                        "originJurisdiction": "US",
                        "matterJurisdiction": "US",
                        "inventors": [{"name": "Ada Synthetic", "residenceCountry": "US", "domicileCountry": "US"}],
                        "applicants": [{"name": "Synthetic Labs", "jurisdiction": "US"}],
                    }),
                    NOW.isoformat(), user_id, NOW.isoformat(), NOW.isoformat(),
                ),
            )

        engine = workflows.build_workflow_engine(application_version="patent-worker-test-v1", worker_id="test-w1")
        engine.pin_application_version(self.worker, git_sha="testsha", created_by="test-w1", now=NOW)

        def enqueue_and_run(phase: str, payload: dict):
            cmd = engine.enqueue_command(
                self.worker,
                tenant_id=tenant_id,
                matter_id=matter_id,
                revision_id=str(uuid4()),
                phase=phase,
                turn_seq=1,
                payload={"actorUserId": user_id, **payload},
                now=NOW,
            )
            res = worker_main.run_single_cycle(self.worker, mode="all", engine=engine, worker_id="test-w1", startup_docket=True)
            self.assertTrue(res["didWork"])
            stored = engine.get_command(self.worker, cmd["command_id"])
            self.assertEqual(stored["status"], "completed", stored)
            return stored["result"]

        # 1. Extract KG from uploaded disclosure blob
        kg_out = enqueue_and_run("disclosure_extract", {})
        self.assertEqual(kg_out["status"], "extracted")
        self.assertGreaterEqual(kg_out["eligibleNodesCount"], 3)
        self.assertTrue(kg_out["llm"]["syntheticDemo"])

        # 2. Generate fee-aware candidate claim tree from eligible KG
        cl_out = enqueue_and_run("claim_generate", {"jurisdictions": ["US"]})
        self.assertEqual(cl_out["status"], "generated", cl_out)
        self.assertGreaterEqual(cl_out["claimCount"], 1)

        # 3. Human freezes the generated claims via canonical freeze gate
        with dur._tenant_transaction(self.worker, tenant_id, user_id, NOW):
            kg_row = self.worker.execute(
                "SELECT document FROM patent.kg_revisions WHERE revision_id = %s", (kg_out["kgRevisionId"],)
            ).fetchone()
            cl_row = self.worker.execute(
                "SELECT claim_tree FROM patent.claim_revisions WHERE revision_id = %s", (cl_out["claimRevisionId"],)
            ).fetchone()
        frozen = ct.freeze_claim_revision_db(
            self.worker,
            tenant_id=tenant_id,
            matter_id=matter_id,
            tree=cl_row["claim_tree"],
            kg=kg_row["document"],
            actor_user_id=user_id,
            now=NOW,
            jurisdictions=("US",),
            require_human_confirmation=True,
        )
        self.assertTrue(frozen["isFrozen"])

        # 4. Draft specification + run Layer 1 & Layer 2 verification
        draft_out = enqueue_and_run("draft_spec", {"claimRevisionId": frozen["revisionId"]})
        self.assertIn(draft_out["status"], ("passed", "awaiting_human"), draft_out)
        self.assertIsNotNone(draft_out["specRevisionId"])
        self.assertIsNotNone(draft_out["reportId"])
        self.assertTrue(draft_out["llm"]["syntheticDemo"])

        # 5. Render deterministic Track A vector PDF/A drawing
        draw_out = enqueue_and_run("render_drawing", {
            "command": "track_a_build",
            "profile": "US",
            "title": "TABLETOP SORTER",
            "applicant": "SYNTHETIC LABS",
            "runPreflight": False,
            "sheets": [{
                "template": "block_architecture",
                "figureLabel": "FIG. 1",
                "nodes": [
                    {"id": "N1", "label": "GUIDE RAMP", "numeral": 100},
                    {"id": "N2", "label": "FELT STOP", "numeral": 102},
                ],
                "edges": [{"from": "N1", "to": "N2"}],
            }],
        })
        self.assertEqual(draw_out["status"], "rendered", draw_out)
        self.assertIsNotNone(draw_out["drawingRevisionId"])

        # 6. Render deterministic US Utility Filing Package (real Dual-DOCX)
        pkg_out = enqueue_and_run("render_package", {"filingKind": "US_UTILITY"})
        self.assertEqual(pkg_out["status"], "draft", pkg_out)
        self.assertGreaterEqual(pkg_out["artifactCount"], 6)
        with dur._tenant_transaction(self.worker, tenant_id, user_id, NOW):
            docx_row = self.worker.execute(
                "SELECT content FROM patent.package_artifacts WHERE package_id = %s AND name = 'filing_clean.docx'",
                (pkg_out["packageId"],),
            ).fetchone()
            hb = self.worker.execute("SELECT status FROM patent.docket_sweep_heartbeat").fetchone()
        self.assertIsNotNone(docx_row)
        with zipfile.ZipFile(io.BytesIO(bytes(docx_row["content"]))) as zf:
            self.assertIn("word/document.xml", zf.namelist())
        self.assertIsNotNone(hb)
        self.assertEqual(hb["status"], "ok")


if __name__ == "__main__":
    unittest.main()
