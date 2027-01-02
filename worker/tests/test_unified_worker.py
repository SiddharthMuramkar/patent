"""End-to-end tests for Wave 1 unified worker, LLM adapters, workflows, and RPC server."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import io
import json
import os
from pathlib import Path
import tempfile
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
    dual_docx,
    kg as kgmod,
    gateway as gw,
    upload_crypto,
    llm_adapters,
    rpc_server,
    verification as ver,
    workflows,
)
from patent_worker.inference_authorization import InferenceAuthorizationError, require_authorized_route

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
        # Production RENDER=true overrides PATENT_ALLOW_LOCAL_DB=1 -> rejected
        with patch.dict(
            os.environ,
            {"PATENT_WORKER_DATABASE_URL": local_url, "PATENT_ALLOW_LOCAL_DB": "1", "RENDER": "true"},
            clear=True,
        ):
            with self.assertRaises(ValueError):
                worker_main.database_parameters()
            with self.assertRaises(RuntimeError):
                rpc_server.create_rpc_server(host="127.0.0.1", port=0, secret="")
            with self.assertRaises(dur.CheckpointCipherError):
                workflows._checkpoint_cipher()
        # Non-loopback RPC server without secret -> rejected even outside production
        with patch.dict(os.environ, {}, clear=True):
            with self.assertRaises(RuntimeError):
                rpc_server.create_rpc_server(host="0.0.0.0", port=0, secret="")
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
            self.assertEqual(llm_adapters.resolve_llm_config().provider, "synthetic")
            cfg = llm_adapters.resolve_llm_config(explicit_provider="vercel_gateway")
            self.assertEqual(cfg.provider, "vercel_gateway")
            self.assertEqual(cfg.engine_mode, "vercel_gateway_zdr")
            self.assertFalse(cfg.synthetic_demo)
            self.assertEqual(cfg.drafter_model, "anthropic/claude-sonnet-4.5")
            self.assertEqual(cfg.judge_model, "openai/gpt-4.1-mini")

        with patch.dict(os.environ, {"PATENT_OPENROUTER_API_KEY": "or-test"}, clear=True):
            self.assertEqual(llm_adapters.resolve_llm_config().provider, "synthetic")
            cfg = llm_adapters.resolve_llm_config(explicit_provider="openrouter")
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

        # Verify cross-family two-judge panel passes validate_judge_panel cleanly for all providers.
        for env_map in (
            {},
            {"PATENT_OPENROUTER_API_KEY": "or-test", "PATENT_LLM_PROVIDER": "openrouter"},
        ):
            with patch.dict(os.environ, env_map, clear=True):
                cfg = llm_adapters.resolve_llm_config()
                judges = llm_adapters.create_rubric_judges(cfg)
                self.assertEqual(ver.validate_judge_panel(judges, cfg.drafter_family), [])

        # Verify dual_docx redline comments pin w:date to ir.timestamp (deterministic across clock changes).
        ir = dual_docx.CanonicalIR.model_validate({
            "title": "Optical Tabletop Sorter",
            "abstract": "Optical sorter separating tiles with a felt stop.",
            "sections": [{
                "id": "SEC.DETAILS",
                "heading": "Detailed Description",
                "kind": "details",
                "paragraphs": [{"id": "P.0001", "text": "An inclined ramp feeds pieces to a felt stop."}],
            }],
            "claims": [{"id": "CL.1", "number": 1, "text": "A sorter with a ramp and felt stop."}],
            "findings": [{"id": "F.1", "target_id": "P.0001", "code": "NOTE", "severity": "warning", "message": "Check detail."}],
            "timestamp": "2026-04-01T12:00:00Z",
        })
        r1 = dual_docx.render_dual_docx(ir, "US")
        self.assertFalse(r1.blocked)
        comments_xml = dual_docx._read_parts(r1.redline)["word/comments.xml"].decode("utf-8")
        self.assertIn('w:date="2026-04-01T12:00:00Z"', comments_xml)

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
            authorization_check=lambda model: ["synthetic-upstream/us"],
        )
        out = adapter.slot({"slot_id": "background", "kind": "background", "evidence": [{"id": "KG.N0001"}]})
        self.assertEqual(out["slot_id"], "background")
        self.assertEqual(len(captured), 1)
        self.assertEqual(captured[0]["provider"], {**llm_adapters.OPENROUTER_ZDR_PROVIDER, "only": ["synthetic-upstream/us"]})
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
        self.addCleanup(patch.stopall)
        tmp_custody = tempfile.TemporaryDirectory(prefix="patent-worker-custody-")
        self.addCleanup(tmp_custody.cleanup)
        patch.dict(os.environ, {
            "PATENT_ALLOW_LOCAL_DB": "1",
            "PATENT_LLM_PROVIDER": "synthetic",
            "PATENT_LOCAL_KEY_CUSTODY_DIR": tmp_custody.name,
            "PATENT_LOCAL_KMS_MASTER_KEY_HEX": "ab" * 32,
        }).start()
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
        nonce = bytes(range(12))
        dek, share_neon = upload_crypto.provision_local_matter_dek(tenant_id, matter_id, key_version=1)
        upload_aad = f"{tenant_id}|{matter_id}|{upload_id}".lower().encode("utf-8")
        ciphertext, tag = dur.AES256GCM.encrypt(dek, nonce, disclosure_text.encode("utf-8"), upload_aad)

        # Seed matter, DEK share, upload metadata, upload blob ciphertext, and cleared compliance gate as web user.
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
                """INSERT INTO patent.matter_dek_shares (tenant_id, matter_id, key_version, share_neon, status, created_at)
                   VALUES (%s, %s, 1, %s, 'active', %s)""",
                (tenant_id, matter_id, share_neon, NOW.isoformat()),
            )
            self.web.execute(
                """INSERT INTO patent.matter_uploads (upload_id, tenant_id, matter_id, filename, byte_size, content_sha256, uploaded_by_user_id, created_at)
                   VALUES (%s, %s, %s, 'inventor-notes.txt', %s, %s, %s, %s)""",
                (upload_id, tenant_id, matter_id, len(disclosure_text), sha, user_id, NOW.isoformat()),
            )
            self.web.execute(
                """INSERT INTO patent.matter_upload_blobs (tenant_id, matter_id, upload_id, ciphertext, nonce, auth_tag, key_version, encryption_scheme, extracted_text, extraction_status, created_at)
                   VALUES (%s, %s, %s, %s, %s, %s, 1, 'matter_dek_v1', NULL, 'extracted', %s)""",
                (tenant_id, matter_id, upload_id, ciphertext, nonce, tag, NOW.isoformat()),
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

        # A caller may not draft from a candidate claim revision even with a false gate override.
        unfrozen = enqueue_and_run("draft_spec", {"claimRevisionId": cl_out["claimRevisionId"], "requireFrozen": False})
        self.assertEqual(unfrozen["code"], "frozen_claims_required")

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

        # 4. Draft specification + run Layer 1 & Layer 2 verification (must pass all 5 rubric axes)
        draft_out = enqueue_and_run("draft_spec", {"claimRevisionId": frozen["revisionId"]})
        self.assertEqual(draft_out["status"], "passed", draft_out)
        self.assertIsNone(draft_out["escalationCode"], draft_out)
        self.assertIsNotNone(draft_out["specRevisionId"])
        self.assertIsNotNone(draft_out["reportId"])
        self.assertTrue(draft_out["llm"]["syntheticDemo"])
        with dur._tenant_transaction(self.worker, tenant_id, user_id, NOW):
            vr = self.worker.execute(
                "SELECT l2_report FROM patent.verification_rounds WHERE run_id = %s ORDER BY round_no DESC LIMIT 1",
                (draft_out["runId"],),
            ).fetchone()
        self.assertIsNotNone(vr)
        axes = (vr["l2_report"] or {}).get("axes") or {}
        self.assertEqual(
            set(axes.keys()),
            {"detectability", "divided_infringement", "eligibility", "enablement", "anti_parroting"},
            axes,
        )
        for axis_key, entry in axes.items():
            self.assertEqual(entry["band"], "pass", f"{axis_key}: {entry}")
            self.assertGreaterEqual(float(entry["score"]), 0.75, f"{axis_key}: {entry}")

        # 4b. Verify live Vercel AI Gateway ZDR adapters handle GatewayCallResult cleanly over MockTransport.
        gw_calls: list[dict[str, object]] = []

        def _gw_handler(request: httpx.Request) -> httpx.Response:
            body = json.loads(request.content.decode("utf-8"))
            gw_calls.append(body)
            is_judge = any("rubric axis" in str(m.get("content", "")) for m in body.get("messages", []))
            if is_judge:
                content = json.dumps({
                    "score": 0.91,
                    "rationale": "Strong technical disclosure grounded in eligible KG nodes.",
                    "flags": {
                        "singleActorClean": True,
                        "dividedActorsCount": 1,
                        "purelyBusinessMentalMath": False,
                        "practicalApplicationBeyondGeneric": True,
                        "india10_4StepByStep": True,
                        "technicalEffectGrounded": True,
                        "mechanismScore": 0.91,
                        "tag": "wire_observable",
                    },
                })
                provider = "openai"
            else:
                content = json.dumps({
                    "slot_id": "background",
                    "paragraphs": [{
                        "text": "The inclined ramp guides tiles toward the optical sensor and cushioned felt stop.",
                        "evidence_refs": ["KG.N0001"],
                        "figure_refs": [],
                        "paragraph_refs": [],
                    }],
                    "questions": [],
                })
                provider = "anthropic"
            return httpx.Response(200, json={
                "choices": [{"message": {"content": content}, "finish_reason": "stop"}],
                "usage": {"inputTokens": 300, "outputTokens": 120, "requests": 1},
                "providerMetadata": {"gateway": {"routing": {"finalProvider": provider}, "enabledZeroDataRetention": True}},
            })

        with patch.dict(os.environ, {"VERCEL_AI_GATEWAY_API_KEY": "gw-mock-key"}, clear=False):
            gw_cfg = llm_adapters.resolve_llm_config(explicit_provider="vercel_gateway", tier="lean")
            gw_slot = llm_adapters.create_slot_adapter(
                gw_cfg,
                conn=self.worker,
                tenant_id=tenant_id,
                matter_id=matter_id,
                revision_id=str(uuid4()),
                gateway_transport=httpx.MockTransport(_gw_handler),
            )
            slot_context = {"slot_id": "background", "kind": "background", "evidence": [{"id": "KG.N0001"}]}
            with self.assertRaises(InferenceAuthorizationError):
                gw_slot.slot(slot_context)
            self.assertEqual(gw_calls, [])
            release_now = datetime.now(timezone.utc)
            # Only the test's operator connection may approve a concrete route.
            self.schema.execute("SELECT patent.set_real_data_unlock(true, 'Synthetic test operator approval', %s)", (release_now,))
            evidence = {"provider": "vercel_gateway", "hasZdr": True, "rejectedHasZdrFalse": True,
                        "usOnly": True, "auditedZdr": True, "noTraining": True,
                        "keySha256": hashlib.sha256(b"gw-mock-key").hexdigest(),
                        "modelProviders": {stage.model: list(stage.provider_allowlist) for stage in gw.STAGE_MATRIX["lean"].values()}}
            approval_id = self.schema.execute("SELECT patent.record_zdr_catalog_verification(%s,%s,'passed',%s,%s,%s) AS verification_id",
                                ("synthetic-mock", gw.GATEWAY_URL, release_now, release_now + timedelta(days=1), Jsonb(evidence))).fetchone()["verification_id"]
            with dur._tenant_transaction(self.web, tenant_id, user_id, release_now):
                self.web.execute("""INSERT INTO patent.matter_inference_authorizations
                    (tenant_id, matter_id, provider, verification_id, authorized_by_user_id, authorized_at)
                    VALUES (%s,%s,'vercel_gateway',%s,%s,%s)""", (tenant_id,matter_id,approval_id,user_id,release_now))
            # Exercise current calibration prerequisites rather than manufacturing provider access in production.
            for tier in ("T0", "T1", "T2"):
                summary = {"structuredOnly": True, "deterministic": True, "bandAgreement": 100,
                           "falsePasses": 0, "falseBlocks": 0, "awaitingHumanExpected": 0,
                           "awaitingHumanObserved": 0, "ruleVersion": "synthetic-rule"}
                self.schema.execute("""INSERT INTO patent.eval_tier_results
                    (suite_version,tier,runner_version,status,repeats,summary,spend_cents,started_at,finished_at,expires_at,created_at)
                    VALUES ('synthetic-suite',%s,'synthetic-runner','passed',3,%s,0,%s,%s,%s,%s)""",
                    (tier,Jsonb(summary),release_now,release_now,release_now+timedelta(days=1),release_now))
            self.schema.execute("""INSERT INTO patent.eval_fixture_registry
                (fixture_id,suite_version,fixture_type,tier,lifecycle,created_at,updated_at)
                VALUES ('EVAL-SYNTHETIC-0001','synthetic-suite','NEGATIVE_CONTROL','T2','active',%s,%s)""", (release_now,release_now))
            self.schema.execute("""INSERT INTO patent.eval_calibration_signoffs
                (fixture_id,suite_version,benchmark_owner,reviewer_one,reviewer_two,practitioner_name,practitioner_registration,jurisdiction,rule_version,signed_at,expires_at,created_at)
                VALUES ('EVAL-SYNTHETIC-0001','synthetic-suite','benchmark','r1','r2','practitioner','synthetic','US','synthetic-rule',%s,%s,%s)""",
                (release_now,release_now+timedelta(days=1),release_now))
            slot_res = gw_slot.slot(slot_context)
            self.assertEqual(slot_res["slot_id"], "background")
            gw_judges = llm_adapters.create_rubric_judges(
                gw_cfg,
                conn=self.worker,
                tenant_id=tenant_id,
                matter_id=matter_id,
                revision_id=str(uuid4()),
                gateway_transport=httpx.MockTransport(_gw_handler),
            )
            self.assertEqual(ver.validate_judge_panel(gw_judges, gw_cfg.drafter_family), [])
            j_res = gw_judges[0].evaluate("detectability", {"detectability": {"claims": [{"claimId": "C1", "tag": "wire_observable"}]}})
            self.assertAlmostEqual(float(j_res["score"]), 0.91, places=2)
            self.assertGreaterEqual(len(gw_calls), 2)
            sent_count = len(gw_calls)
            with dur._tenant_transaction(self.web, tenant_id, user_id, release_now):
                self.web.execute("UPDATE patent.matter_inference_authorizations SET revoked_at=%s WHERE tenant_id=%s AND matter_id=%s", (datetime.now(timezone.utc),tenant_id,matter_id))
            with self.assertRaises(InferenceAuthorizationError):
                gw_slot.slot(slot_context, retry=True)
            self.assertEqual(len(gw_calls), sent_count)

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

        # A caller-supplied clearance cannot bypass persisted compliance status.
        with dur._tenant_transaction(self.web, tenant_id, user_id, NOW):
            self.web.execute("UPDATE patent.compliance_gates SET status='blocked' WHERE matter_id=%s", (matter_id,))
        denied = enqueue_and_run("render_package", {"filingKind": "US_UTILITY", "gateSnapshot": {"cleared": True}})
        self.assertEqual(denied["code"], "compliance_gate_not_cleared")
        with dur._tenant_transaction(self.web, tenant_id, user_id, NOW):
            self.web.execute("UPDATE patent.compliance_gates SET status='cleared' WHERE matter_id=%s", (matter_id,))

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

    def test_upload_crypto_split_key_rotation_erasure_and_fail_closed(self):
        tenant_id = str(uuid4())
        matter_id = str(uuid4())
        upload_id = str(uuid4())
        plaintext = "Split-key upload disclosure content"
        nonce = bytes(range(12))
        aad = f"{tenant_id}|{matter_id}|{upload_id}".lower().encode("utf-8")

        with tempfile.TemporaryDirectory(prefix="patent-uc-test-") as tmp_dir:
            env = {
                "PATENT_ALLOW_LOCAL_DB": "1",
                "PATENT_LOCAL_KEY_CUSTODY_DIR": tmp_dir,
                "PATENT_LOCAL_KMS_MASTER_KEY_HEX": "cd" * 32,
            }
            with patch.dict(os.environ, env, clear=True):
                dek_v1, share_v1 = upload_crypto.provision_local_matter_dek(tenant_id, matter_id, key_version=1)
                ct_v1, tag_v1 = dur.AES256GCM.encrypt(dek_v1, nonce, plaintext.encode("utf-8"), aad)
                row_v1 = {
                    "upload_id": upload_id,
                    "encryption_scheme": "matter_dek_v1",
                    "key_version": 1,
                    "ciphertext": ct_v1,
                    "nonce": nonce,
                    "auth_tag": tag_v1,
                    "extracted_text": None,
                    "share_neon": share_v1,
                    "share_status": "active",
                }
                self.assertEqual(upload_crypto.read_extracted_text(row_v1, tenant_id, matter_id, synthetic=False), plaintext)

                # Rotated v2 key decrypts cleanly
                dek_v2, share_v2 = upload_crypto.provision_local_matter_dek(tenant_id, matter_id, key_version=2)
                ct_v2, tag_v2 = dur.AES256GCM.encrypt(dek_v2, nonce, plaintext.encode("utf-8"), aad)
                row_v2 = {**row_v1, "key_version": 2, "ciphertext": ct_v2, "auth_tag": tag_v2, "share_neon": share_v2}
                self.assertEqual(upload_crypto.read_extracted_text(row_v2, tenant_id, matter_id, synthetic=False), plaintext)

                # Erased share status fails closed
                with self.assertRaises(upload_crypto.UploadCryptoError):
                    upload_crypto.read_extracted_text({**row_v2, "share_status": "erased"}, tenant_id, matter_id, synthetic=False)

                # Deleted external share file fails closed
                Path(tmp_dir, f"{matter_id.lower()}.v2.share").unlink()
                with self.assertRaises(upload_crypto.UploadCryptoError):
                    upload_crypto.read_extracted_text(row_v2, tenant_id, matter_id, synthetic=False)

                # Production flag without PATENT_KEY_CUSTODY_ENDPOINT fails closed
                with patch.dict(os.environ, {"NODE_ENV": "production"}, clear=False):
                    with self.assertRaisesRegex(upload_crypto.UploadCryptoError, "external_key_custody_required"):
                        upload_crypto.read_extracted_text(row_v1, tenant_id, matter_id, synthetic=False)

    def test_word_addin_sync_verifies_clean_and_blocks_bad_revisions(self):
        user_id = f"u_wa_{uuid4().hex[:8]}"
        with self.web.transaction():
            self.web.execute("SELECT set_config('app.now', %s, true)", (NOW.isoformat(),))
            prov = self.web.execute(
                "SELECT * FROM patent.provision_identity(%s, NULL, NULL, NULL, %s)",
                (user_id, NOW.isoformat()),
            ).fetchone()
        tenant_id = str(prov["tenant_id"])
        matter_id = str(uuid4())
        base_rev_id = str(uuid4())
        clean_rev_id = str(uuid4())
        bad_rev_id = str(uuid4())

        base_spec = {
            "blocks": [
                {"id": "H.0001", "kind": "title", "section": "front", "text": "Optical Sorter"},
                {"id": "P.0001", "kind": "description_paragraph", "section": "description", "text": "An optical sensor inspects each tile."},
                {"id": "CL.1", "kind": "claim", "section": "claims", "text": "1. An apparatus comprising a ramp and a felt stop."},
            ]
        }
        clean_spec = {
            "blocks": [
                {"id": "H.0001", "kind": "title", "section": "front", "text": "Optical Sorter"},
                {"id": "P.0001", "kind": "description_paragraph", "section": "description", "text": "An optical sensor inspects each tile along the ramp."},
                {"id": "CL.1", "kind": "claim", "section": "claims", "text": "1. An apparatus comprising a ramp and a felt stop."},
            ]
        }
        bad_spec = {
            "blocks": [
                {"id": "H.0001", "kind": "title", "section": "front", "text": "Optical Sorter"},
                {"id": "P.0001", "kind": "description_paragraph", "section": "description", "text": "TODO insert calibration details"},
                {"id": "CL.1", "kind": "claim", "section": "claims", "text": "1. An apparatus comprising a modified claim."},
            ]
        }
        h = hashlib.sha256(b"spec").hexdigest()

        with self.web.transaction():
            self.web.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true), set_config('app.now', %s, true)",
                (tenant_id, user_id, NOW.isoformat()),
            )
            self.web.execute(
                "INSERT INTO patent.matters (matter_id, tenant_id, title, owner_user_id, created_by_user_id, created_at, updated_at) VALUES (%s, %s, 'Word Sync Matter', %s, %s, %s, %s)",
                (matter_id, tenant_id, user_id, user_id, NOW.isoformat(), NOW.isoformat()),
            )
            self.web.execute(
                "INSERT INTO patent.matter_members (member_id, tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at) VALUES (gen_random_uuid(), %s, %s, %s, 'matter_lead', false, %s, %s)",
                (tenant_id, matter_id, user_id, user_id, NOW.isoformat()),
            )
            self.web.execute(
                """INSERT INTO patent.word_addin_revisions
                   (revision_id, tenant_id, matter_id, revision_number, revision_kind, edit_mode, spec, ir_hash, draft, verification_status, created_by_user_id, created_at)
                   VALUES (%s, %s, %s, 1, 'BASELINE', 'phase2', %s, %s, false, 'not_required', %s, %s)""",
                (base_rev_id, tenant_id, matter_id, Jsonb(base_spec), h, user_id, NOW.isoformat()),
            )
            for tag, kind in (("H.0001", "title"), ("P.0001", "description_paragraph"), ("CL.1", "claim")):
                self.web.execute(
                    """INSERT INTO patent.word_addin_anchors
                       (tenant_id, matter_id, anchor_tag, kind, status, first_revision_id, last_revision_id, updated_at)
                       VALUES (%s, %s, %s, %s, 'active', %s, %s, %s)""",
                    (tenant_id, matter_id, tag, kind, base_rev_id, base_rev_id, NOW.isoformat()),
                )
            for rid, num, spec in ((clean_rev_id, 2, clean_spec), (bad_rev_id, 3, bad_spec)):
                self.web.execute(
                    """INSERT INTO patent.word_addin_revisions
                       (revision_id, tenant_id, matter_id, parent_revision_id, revision_number, revision_kind, edit_mode, spec, ir_hash, draft, verification_status, created_by_user_id, created_at)
                       VALUES (%s, %s, %s, %s, %s, 'WORD_ADDIN_SYNC', 'phase2', %s, %s, true, 'queued', %s, %s)""",
                    (rid, tenant_id, matter_id, base_rev_id, num, Jsonb(spec), h, user_id, NOW.isoformat()),
                )

        engine = workflows.build_workflow_engine(application_version="patent-worker-test-v1", worker_id="test-wa")
        engine.pin_application_version(self.worker, git_sha="testsha", created_by="test-wa", now=NOW)

        cmd_clean = engine.enqueue_command(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=clean_rev_id,
            phase="word_addin_sync", turn_seq=1, payload={"wordRevisionId": clean_rev_id}, now=NOW,
        )
        worker_main.run_single_cycle(self.worker, mode="all", engine=engine, worker_id="test-wa")
        res_clean = engine.get_command(self.worker, cmd_clean["command_id"])["result"]
        self.assertEqual(res_clean["status"], "passed", res_clean)

        cmd_bad = engine.enqueue_command(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=bad_rev_id,
            phase="word_addin_sync", turn_seq=1, payload={"wordRevisionId": bad_rev_id}, now=NOW,
        )
        worker_main.run_single_cycle(self.worker, mode="all", engine=engine, worker_id="test-wa")
        res_bad = engine.get_command(self.worker, cmd_bad["command_id"])["result"]
        self.assertEqual(res_bad["status"], "blocked", res_bad)

        with dur._tenant_transaction(self.worker, tenant_id, "worker", NOW):
            rev_rows = self.worker.execute(
                "SELECT revision_id, verification_status FROM patent.word_addin_revisions WHERE matter_id = %s AND revision_id IN (%s, %s)",
                (matter_id, clean_rev_id, bad_rev_id),
            ).fetchall()
            findings = self.worker.execute(
                "SELECT anchor_tag, rule_id, severity FROM patent.word_addin_findings WHERE matter_id = %s AND revision_id = %s",
                (matter_id, bad_rev_id),
            ).fetchall()
        statuses = {str(r["revision_id"]): r["verification_status"] for r in rev_rows}
        self.assertEqual(statuses[clean_rev_id], "passed")
        self.assertEqual(statuses[bad_rev_id], "blocked")
        rules = {f["rule_id"] for f in findings}
        self.assertIn("word.placeholder_text", rules)
        self.assertIn("word.claim_freeze_drift", rules)


if __name__ == "__main__":
    unittest.main()
