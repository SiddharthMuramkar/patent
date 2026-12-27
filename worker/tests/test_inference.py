"""Synthetic-only tests exercising the worker and real SDK serialization, never a socket."""

from base64 import b64decode
from hashlib import sha256
import json
import os
from pathlib import Path
import unittest
from unittest.mock import Mock, patch
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic_ai import Agent
from pydantic_ai.models.instrumented import InstrumentationSettings

from patent_worker.worker import run_once


ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")
RUNTIME = {
    "PATENT_INFERENCE_MODE": "live-synthetic",
    "RENDER": "true",
    "RENDER_SERVICE_ID": "srv-fixture",
    "PATENT_OPENROUTER_API_KEY": "key-fixture-never-real",
}
V2 = {"prompt": "grounded-draft-v2", "schema": "grounded-outline-slot-v1", "inference": "live-synthetic"}
VERSIONS = {
    "intake": "synthetic-intake-v1", "profile": "pilot-profile-v1",
    "prompt": "grounded-draft-v1", "renderer": "review-docx-v1",
}


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class InferenceTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"inference_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(cls.dbname)))
        cls.addClassCleanup(cls.drop_test_database)
        cls.owner = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.owner.close)
        cls.owner.execute((ROOT / "db/bootstrap-roles.sql").read_text())
        cls.owner.execute("SET ROLE patent_schema")
        for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
            cls.owner.execute(migration.read_text())
        cls.worker = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.worker.close)
        cls.worker.execute("SET ROLE patent_worker")

    @classmethod
    def drop_test_database(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(cls.dbname)))

    def add_job(self, project=None, *, excerpt_suffix="", drawings=False, frozen=None, excerpts=None):
        project = project or f"fixture-{uuid4().hex}"
        fixture = json.loads((ROOT / "web/fixtures/synthetic-intake.json").read_text())
        fixture["excerpts"][0]["text"] += excerpt_suffix
        if excerpts is not None:
            fixture["excerpts"] = excerpts
        versions = {**VERSIONS, **(frozen or {})}
        files = []
        if drawings:
            fixture["drawings"] = [{"id": "D10", "label": "Figure 10",
                                    "description": "Front view of the striped ramp.", "mime": "image/png",
                                    "width": 2, "height": 2}]
            versions.update(intake="synthetic-intake-v2", renderer="review-docx-v2")
            files.append(b64decode(
                "iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAEElEQVR4nGO4w8UFRAwQCgAdlgPBeyIiHAAAAABJRU5ErkJggg=="
            ))
        revision = self.owner.execute(
            """INSERT INTO patent.revisions (project_id, fingerprint, intake, versions, drawing_files)
               VALUES (%s, %s, %s, %s, %s) RETURNING id""",
            (project, uuid4().hex, Jsonb(fixture), Jsonb(versions), files),
        ).fetchone()
        return self.owner.execute(
            "INSERT INTO patent.jobs (revision_id) VALUES (%s) RETURNING id",
            (revision["id"],),
        ).fetchone()["id"]

    def status(self, job):
        row = self.owner.execute(
            "SELECT status, stage, error_code FROM patent.jobs WHERE id=%s", (job,)
        ).fetchone()
        return row["status"], row["stage"], row["error_code"]

    def test_explicit_live_mode_needs_both_approvals(self):
        job = self.add_job()
        calls = []
        with patch.dict(os.environ, RUNTIME, clear=True), patch(
            "httpx.AsyncHTTPTransport",
            return_value=httpx.MockTransport(lambda request: calls.append(request) or httpx.Response(500)),
        ):
            self.assertTrue(run_once(self.worker))
        self.assertEqual(calls, [])
        self.assertEqual(self.status(job), ("paused", "outline", "inference_approval_required"))

    def approve_route(self, *, service="srv-fixture"):
        return self.owner.execute(
            """
            INSERT INTO patent.inference_route_approvals
                (model, canonical_model, endpoint, policy_version, render_service_id, key_sha256)
            VALUES ('anthropic/claude-haiku-4.5', 'anthropic/claude-4.5-haiku-20251001',
                    'amazon-bedrock/global', 'openrouter-bedrock-synthetic-v1', %s, %s)
            RETURNING id
            """,
            (service, sha256(RUNTIME["PATENT_OPENROUTER_API_KEY"].encode()).hexdigest()),
        ).fetchone()["id"]

    def opt_in(self, project, route):
        self.owner.execute(
            "INSERT INTO patent.inference_project_opt_ins (project_id, route_id) VALUES (%s, %s)",
            (project, route),
        )

    def tearDown(self):
        self.owner.execute("DELETE FROM patent.inference_project_opt_ins")
        self.owner.execute("DELETE FROM patent.inference_route_approvals")

    def run_worker(self, handler, environ=None):
        with patch.dict(os.environ, RUNTIME if environ is None else environ, clear=True), patch(
            "httpx.AsyncHTTPTransport", side_effect=lambda **_: httpx.MockTransport(handler),
        ):
            self.assertTrue(run_once(self.worker))

    def review(self, job):
        return self.owner.execute("SELECT report FROM patent.drafts WHERE job_id=%s", (job,)).fetchone()["report"]

    @staticmethod
    def reply(content, *, code="stop"):
        return httpx.Response(200, json={
            "id": "fake-completion", "model": "anthropic/claude-haiku-4.5", "provider": "Amazon Bedrock",
            "created": 1, "object": "chat.completion",
            "choices": [{"index": 0, "finish_reason": code, "message": {
                "role": "assistant", "content": json.dumps(content),
            }}],
        })

    def generated(self, request):
        context = json.loads(json.loads(request.content)["messages"][-1]["content"])
        if "slot_id" not in context:
            return self.reply({"topics": [
                {"name": "Inclined ramp and cushioning", "element_ids": ["C1.E1", "C2.E1"], "source_ids": ["S1", "S2"]},
            ]})
        return self.reply({"slot_id": context["slot_id"], "questions": [], "paragraphs": [{
            "text": "The tray catches rolling toy pieces, and its cushioned edge arrests their motion.",
            "element_ids": ["C1.E1", "C2.E1"], "source_ids": ["S1", "S2"], "paragraph_refs": [], "figure_ids": [],
        }]})

    def test_exact_native_wire_contract_and_minimal_context(self):
        route = self.approve_route()
        self.opt_in("approved-project", route)
        job = self.add_job("approved-project")
        sent = []

        def handler(request):
            sent.append(request)
            return self.generated(request)

        self.run_worker(handler)
        self.assertEqual(self.status(job), ("succeeded", "review", None))
        self.assertEqual(len(sent), 5)
        self.assertEqual({str(request.url) for request in sent}, {"https://openrouter.ai/api/v1/chat/completions"})
        for i, request in enumerate(sent):
            self.assertEqual(request.method, "POST")
            self.assertEqual(set(request.headers), {"host", "authorization", "content-length", "content-type"})
            raw = request.content.decode()
            for forbidden in ("approved-project", "Imaginary notebook", "Imaginary tabletop", "1. A toy", "cache_control"):
                self.assertNotIn(forbidden, raw)
            body = json.loads(raw)
            self.assertEqual(body["model"], "anthropic/claude-haiku-4.5")
            self.assertEqual(body["provider"], {
                "only": ["amazon-bedrock/global"], "allow_fallbacks": False, "require_parameters": True,
                "data_collection": "deny", "zdr": True,
            })
            self.assertEqual(body["max_tokens"], 4096)
            self.assertFalse(body["stream"])
            self.assertEqual(body["response_format"]["type"], "json_schema")
            output = body["response_format"]["json_schema"]
            self.assertIs(output["strict"], True)
            self.assertEqual(output["name"], "Outline" if i == 0 else "SlotBlock")
            expected = ["topics"] if i == 0 else ["paragraphs", "questions", "slot_id"]
            self.assertEqual(sorted(output["schema"]["required"]), expected)
            self.assertIs(output["schema"]["additionalProperties"], False)
            self.assertNotRegex(json.dumps(output["schema"]), r'"(?:minLength|maxLength|maxItems)"')
            self.assertTrue({"models", "tools", "plugins", "files", "preset", "transforms"}.isdisjoint(body))
            context = json.loads(body["messages"][-1]["content"])
            if i >= 3:  # Derivation never sends raw claim or excerpt text.
                self.assertEqual(context["claims"], [])
                self.assertEqual(context["sources"], [])
                self.assertEqual(len(context["description"]), 1)
            else:
                self.assertIn("so felt moons roll down", raw)

    def test_only_supplied_drawing_metadata_leaves_worker(self):
        project = "approved-drawing-project"
        self.opt_in(project, self.approve_route())
        job = self.add_job(project, drawings=True)
        scoped = []

        def handler(request):
            raw = request.content.decode()
            for forbidden in ("iVBORw0K", "image/png", "base64", "drawing_files", '"width"', '"height"'):
                self.assertNotIn(forbidden, raw)
            body = json.loads(raw)
            context = json.loads(body["messages"][-1]["content"])
            scoped.append((context.get("kind"), context.get("drawings", [])))
            if context.get("kind") == "details":
                definitions = body["response_format"]["json_schema"]["schema"]["$defs"]
                self.assertIn("figure_ids", definitions["Paragraph"]["required"])
            return self.generated(request)

        self.run_worker(handler)
        self.assertEqual(self.status(job), ("succeeded", "review", None))
        sample = {"id": "D10", "label": "Figure 10", "description": "Front view of the striped ramp."}
        self.assertEqual(scoped, [
            (None, []), ("background", [sample]), ("details", [sample]), ("summary", []), ("abstract", []),
        ])

    def test_key_approval_and_opt_in_do_not_authorize_other_projects_or_runtimes(self):
        route = self.approve_route()
        self.opt_in("approved-project", route)
        cases = [
            ("different-project", RUNTIME),
            ("approved-project", {**RUNTIME, "RENDER_SERVICE_ID": "srv-preview"}),
            ("approved-project", {**RUNTIME, "RENDER": ""}),
            ("approved-project", {**RUNTIME, "PATENT_OPENROUTER_API_KEY": ""}),
            ("approved-project", {**RUNTIME, "PATENT_OPENROUTER_API_KEY": "different-fake-key"}),
        ]
        for project, env in cases:
            with self.subTest(env=env.get("RENDER_SERVICE_ID"), project=project):
                job = self.add_job(project)
                self.run_worker(lambda request: self.fail("unauthorized HTTP send"), environ=env)
                self.assertEqual(self.status(job), ("paused", "outline", "inference_approval_required"))

    def test_a_key_alone_leaves_dev_on_the_scripted_adapter(self):
        job = self.add_job()
        self.run_worker(lambda request: self.fail("dev HTTP send"), environ={
            "PATENT_OPENROUTER_API_KEY": "key-fixture-never-real",
        })
        self.assertEqual(self.status(job), ("succeeded", "review", None))

    def test_revocation_or_changed_approval_blocks_an_invalid_response_retry(self):
        changes = [
            "UPDATE patent.inference_project_opt_ins SET revoked_at=clock_timestamp() WHERE route_id=%s",
            "UPDATE patent.inference_route_approvals SET revoked_at=clock_timestamp() WHERE id=%s",
            "UPDATE patent.inference_route_approvals SET endpoint='amazon-bedrock' WHERE id=%s",
            "UPDATE patent.inference_route_approvals SET canonical_model='different-date' WHERE id=%s",
            "UPDATE patent.inference_route_approvals SET policy_version='changed' WHERE id=%s",
        ]
        for change in changes:
            with self.subTest(change=change):
                self.tearDown()
                route = self.approve_route()
                self.opt_in("approved-project", route)
                job = self.add_job("approved-project")
                calls = []

                def handler(request):
                    calls.append(request)
                    self.owner.execute(change, (route,))
                    return self.reply({"topics": []})

                self.run_worker(handler)
                self.assertEqual(len(calls), 1)
                self.assertEqual(self.status(job), ("paused", "outline", "inference_approval_required"))

                # Owner Resume uses the same path from a fresh worker attempt.
                self.owner.execute("UPDATE patent.jobs SET status='queued' WHERE id=%s", (job,))
                self.run_worker(lambda request: self.fail("revoked approval sent after Resume"))
                self.assertEqual(self.status(job), ("paused", "outline", "inference_approval_required"))

    def test_new_route_does_not_reuse_previous_opt_in(self):
        previous = self.approve_route()
        self.opt_in("approved-project", previous)
        self.owner.execute("UPDATE patent.inference_route_approvals SET revoked_at=clock_timestamp() WHERE id=%s",
                           (previous,))
        self.approve_route()
        job = self.add_job("approved-project")
        self.run_worker(lambda request: self.fail("old approval authorized new route"))
        self.assertEqual(self.status(job), ("paused", "outline", "inference_approval_required"))

    def test_native_output_is_still_validated_locally_and_invalid_retry_is_bounded(self):
        route = self.approve_route()
        self.opt_in("approved-project", route)
        job = self.add_job("approved-project")
        calls = []

        def handler(request):
            calls.append(request)
            # Valid native shape, but violates the retained local length limit.
            return self.reply({"topics": [
                {"name": "x" * 161, "element_ids": ["C1.E1"], "source_ids": ["S1"]},
            ]})

        self.run_worker(handler)
        self.assertEqual(len(calls), 2)
        self.assertEqual(self.status(job), ("blocked", "outline", "malformed_outline"))

    def test_outage_does_not_retry_or_fall_back_and_preserves_accepted_blocks(self):
        route = self.approve_route()
        self.opt_in("approved-project", route)
        job = self.add_job("approved-project")
        stages = []

        def handler(request):
            context = json.loads(json.loads(request.content)["messages"][-1]["content"])
            stages.append(context.get("slot_id", "outline"))
            if stages[-1] == "details-01":
                return httpx.Response(503, json={"error": {"message": "raw-provider-canary-do-not-log"}})
            return self.generated(request)

        tracer = Mock()
        Agent.instrument_all(InstrumentationSettings(tracer_provider=Mock(get_tracer=Mock(return_value=tracer))))
        self.addCleanup(Agent.instrument_all, False)
        with self.assertLogs(level="DEBUG") as captured:
            self.run_worker(handler)
        tracer.start_as_current_span.assert_not_called()
        tracer.start_span.assert_not_called()
        self.assertEqual(stages, ["outline", "background", "details-01"])
        self.assertEqual(self.status(job), ("paused", "details-01", "inference_unavailable"))
        for forbidden in ("raw-provider-canary", "key-fixture", "felt moons roll", "approved-project"):
            self.assertNotIn(forbidden, "\n".join(captured.output))
        background = self.review(job)["sections"][0]
        self.assertEqual(background["state"], "accepted")
        self.assertEqual(background["paragraphs"][0]["id"], "background-p01")

        self.owner.execute("UPDATE patent.jobs SET status='queued' WHERE id=%s", (job,))
        self.run_worker(lambda request: self.fail("scripted fallback attempted live send"), environ={})
        self.assertEqual(self.status(job), ("paused", "details-01", "inference_profile_unavailable"))
        self.assertEqual(self.review(job)["sections"][0], background)

        stages.clear()
        self.owner.execute("UPDATE patent.jobs SET status='queued' WHERE id=%s", (job,))

        def resumed(request):
            context = json.loads(json.loads(request.content)["messages"][-1]["content"])
            stages.append(context["slot_id"])
            return self.generated(request)

        self.run_worker(resumed)
        self.assertEqual(stages, ["details-01", "summary", "abstract"])
        self.assertEqual(self.status(job), ("succeeded", "review", None))
        self.assertEqual(self.review(job)["sections"][0], background)

    def test_transport_does_not_follow_redirects_or_accept_mismatched_provider(self):
        route = self.approve_route()
        self.opt_in("approved-project", route)

        def wrong_provider(request):
            response = self.generated(request).json()
            response["provider"] = "Different provider"
            return httpx.Response(200, json=response)

        for responder in (
            lambda _: httpx.Response(307, headers={"Location": "https://example.invalid/other-provider"}),
            wrong_provider,
        ):
            job = self.add_job("approved-project")
            calls = []

            def handler(request):
                calls.append(str(request.url))
                return responder(request)

            self.run_worker(handler)
            self.assertEqual(calls, ["https://openrouter.ai/api/v1/chat/completions"])
            self.assertEqual(self.status(job), ("paused", "outline", "inference_unavailable"))

    def test_oversize_prompt_is_not_sent(self):
        route = self.approve_route()
        self.opt_in("approved-project", route)
        job = self.add_job("approved-project", excerpt_suffix="x" * (49 * 1024))
        self.run_worker(lambda request: self.fail("oversize body sent"))
        self.assertEqual(self.status(job), ("blocked", "outline", "inference_context_limit"))
        self.assertTrue(any(f["code"] == "inference_context_limit" for f in self.review(job)["findings"]))
        with psycopg.connect(ADMIN_URL, dbname=self.dbname, autocommit=True) as web:
            web.execute("SET ROLE patent_web")
            self.assertEqual(web.execute("SELECT * FROM patent.resume_paused_job(%s, %s)",
                                         ("approved-project", job)).fetchall(), [])

    def test_old_checkpoint_keeps_the_exact_v1_prompt_and_schema(self):
        project = "legacy-wire"
        self.opt_in(project, self.approve_route())
        job = self.add_job(project, drawings=True)
        sent = []

        def outage(request):
            body = json.loads(request.content)
            sent.append(body)
            if len(sent) == 3:
                return httpx.Response(503)
            return self.generated(request)

        self.run_worker(outage)
        self.assertEqual(self.status(job), ("paused", "details-01", "inference_unavailable"))
        accepted = self.review(job)["sections"][0]
        for i, body in enumerate(sent):
            prompt_hash = sha256(body["messages"][0]["content"].encode()).hexdigest()
            schema = body["response_format"]["json_schema"]["schema"]
            schema_hash = sha256(json.dumps(schema, separators=(",", ":"), sort_keys=True).encode()).hexdigest()
            self.assertEqual((prompt_hash, schema_hash), (
                ("3715119f6feca4c50c090a9fa614f1910cb6584da4965e9fc800d880db32d675",
                 "fc9c36172bfaa6da2da3823cd1011f6c0ae85459ff98d10d6a01df0a91ea3beb") if i == 0 else
                ("f85c1f48c839499f392f155d156fb6bafe03376ab49bbd5a1c6f1743719b419a",
                 "7e41645d9e286994da371799bbe64cb37f59d17a12a7d17d3c8e14c44ad1a72a")
            ))
        self.owner.execute("UPDATE patent.jobs SET status='queued' WHERE id=%s", (job,))
        resumed = []
        self.run_worker(lambda request: resumed.append(json.loads(request.content)) or self.generated(request))
        self.assertEqual(self.status(job), ("succeeded", "review", None))
        self.assertEqual([json.loads(body["messages"][1]["content"])["slot_id"] for body in resumed],
                         ["details-01", "summary", "abstract"])
        self.assertEqual(resumed[0], sent[2])
        self.assertEqual(self.review(job)["sections"][0], accepted)

    def test_legacy_live_attempt_before_any_send_cannot_resume_as_scripted(self):
        project = "legacy-unapproved"
        job = self.add_job(project)
        self.run_worker(lambda request: self.fail("unapproved live job sent"))
        self.assertEqual(self.status(job), ("paused", "outline", "inference_approval_required"))
        with psycopg.connect(ADMIN_URL, dbname=self.dbname, autocommit=True) as web:
            web.execute("SET ROLE patent_web")
            self.assertTrue(web.execute("SELECT * FROM patent.resume_paused_job(%s, %s)", (project, job)).fetchone())
        self.run_worker(lambda request: self.fail("incorrect engine sent"), environ={})
        self.assertEqual(self.status(job), ("paused", "outline", "inference_profile_unavailable"))
        self.assertEqual(self.review(job)["sections"][0]["state"], "pending")

    def test_v2_frozen_profile_never_converts_to_another_adapter(self):
        job = self.add_job(frozen=V2)
        self.run_worker(lambda request: self.fail("wrong runtime sent"), environ={})
        self.assertEqual(self.status(job), ("paused", "outline", "inference_profile_unavailable"))
        scripted = self.add_job(frozen={**V2, "inference": "scripted"})
        self.run_worker(lambda request: self.fail("scripted profile sent to provider"))
        self.assertEqual(self.status(scripted), ("paused", "outline", "inference_profile_unavailable"))
        unknown = self.add_job(frozen={**V2, "schema": "unrecognized"})
        self.run_worker(lambda request: self.fail("unrecognized schema sent"))
        self.assertEqual(self.status(unknown), ("failed", "outline", "unsupported_scripted_input"))

    def test_v2_sends_approved_answer_scope_but_cannot_count_it_for_another_element(self):
        project = "answer-scope"
        self.opt_in(project, self.approve_route())
        excerpts = [
            {"id": "S1", "text": "Adhesive anchors a rim to the tray.", "locator": "private locator", "approved": True,
             "answerTo": {"elementId": "C2.E1", "slotId": "details-02", "jobId": "private-old-job",
                          "questionId": "private-old-question"}},
            {"id": "S2", "text": "pending-answer-canary", "locator": "private locator", "approved": False},
        ]
        job = self.add_job(project, frozen=V2, excerpts=excerpts)
        seen = []

        def handler(request):
            raw = request.content.decode()
            self.assertNotRegex(raw, "pending-answer-canary|private locator|private-old")
            body = json.loads(raw)
            context = json.loads(body["messages"][1]["content"])
            self.assertEqual(context["sources"], [
                {"id": "S1", "text": excerpts[0]["text"], "answerTo": {"elementId": "C2.E1", "slotId": "details-02"}},
            ])
            seen.append(context.get("kind", "outline"))
            if not context.get("slot_id"):
                self.assertIn("every confirmed claim element", body["messages"][0]["content"])
                return self.reply({"topics": [
                    {"name": "Ramp and rim", "element_ids": ["C1.E1", "C2.E1"], "source_ids": ["S1"]},
                ]})
            return self.reply({"slot_id": context["slot_id"], "questions": [], "paragraphs": [{
                "text": "Adhesive anchors the rim at the tray edge.",
                "element_ids": ["C1.E1", "C2.E1"] if context["kind"] == "details" else [],
                "source_ids": ["S1"], "paragraph_refs": [], "figure_ids": [],
            }]})

        self.run_worker(handler)
        self.assertEqual(seen, ["outline", "background", "details", "details"])
        self.assertEqual(self.status(job), ("blocked", "details-01", "missing_links"))
        self.assertEqual(self.review(job)["trace"][0]["paragraphs"], [])

    def test_runtime_roles_cannot_write_approvals(self):
        route = self.approve_route()
        self.opt_in("approved-project", route)
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            self.worker.execute("UPDATE patent.inference_route_approvals SET endpoint='alternate'")
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            self.worker.execute("DELETE FROM patent.inference_project_opt_ins")
        with psycopg.connect(ADMIN_URL, dbname=self.dbname, autocommit=True) as web:
            web.execute("SET ROLE patent_web")
            for table in ("inference_route_approvals", "inference_project_opt_ins"):
                with self.assertRaises(psycopg.errors.InsufficientPrivilege):
                    web.execute(sql.SQL("SELECT * FROM patent.{}").format(sql.Identifier(table)))
