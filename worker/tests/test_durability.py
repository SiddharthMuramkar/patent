"""Synthetic durability tests against real Postgres/psycopg and worker subprocesses."""

from __future__ import annotations

from datetime import datetime, timedelta, timezone
import hashlib
import json
import logging
import os
from pathlib import Path
import subprocess
import sys
import time
import unittest
from urllib.parse import urlsplit
from uuid import uuid4

import psycopg
from psycopg.rows import dict_row

from patent_worker.dbos_durability import (
    AES256GCM,
    AESGCMCheckpointCipher,
    ActiveTurnConflict,
    CheckpointCipherError,
    ConnectionBudgetError,
    ContentFreeTelemetry,
    DBOSDurability,
    DeferredToolResultsError,
    DurabilityConfig,
    DurabilityError,
    JsonWorkflowSerializer,
    PausedWorkflow,
    PayloadTooLargeError,
    PgauditConfigError,
    TelemetryPrivacyError,
    WorkflowNotLaunchedError,
    WorkflowRegistrationError,
    checkpoint_aad,
    configure_privacy_telemetry,
    instrument_httpx_safely,
    make_privacy_instrumentation_settings,
    migrate_dbos_schema,
    parse_workflow_id,
    pause_workflow,
    validate_connection_budget,
    validate_pgaudit_settings,
    validate_workflow_id_parts,
)
from pydantic_ai import DeferredToolRequests, DeferredToolResults
from pydantic_ai.messages import ToolCallPart


ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")


def iso(value: datetime) -> str:
    return value.astimezone(timezone.utc).isoformat()


def db_dsn(dbname: str, role: str | None = None) -> str:
    assert ADMIN_URL
    url = urlsplit(ADMIN_URL)
    host = url.hostname
    port = url.port or 5432
    user = role or url.username or "postgres"
    password = f":{url.password}" if (role is None and url.password) else ""
    query = f"?{url.query}" if url.query else ""
    return f"postgresql://{user}{password}@{host}:{port}/{dbname}{query}"


class ConfigAndRecorder:
    def __init__(self) -> None:
        self.settings = None

    def instrument_all(self, settings) -> None:
        self.settings = settings


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class DurabilityTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"durability_{uuid4().hex}"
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

    def tenant_query(self, conn, tenant_id, user_id, now, query, params=()):
        with conn.transaction():
            conn.execute(
                "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true), set_config('app.now', %s, true)",
                (str(tenant_id), user_id or "tester", iso(now)),
            )
            cursor = conn.execute(query, params)
            if cursor.description is None:
                return []
            return cursor.fetchall()

    def fixture_matter(self, user_id: str | None = None, now: datetime | None = None):
        user = user_id or f"user_{uuid4().hex[:10]}"
        at = now or datetime(2026, 2, 1, 12, 0, 0, tzinfo=timezone.utc)
        rows = self.tenant_query(
            self.web, "00000000-0000-0000-0000-000000000000", user, at,
            "SELECT * FROM patent.provision_identity(%s, %s, %s, %s, %s)",
            (user, None, None, None, iso(at)),
        )
        # provision_identity is security definer and does not require a tenant GUC.
        if not rows:
            with self.web.transaction():
                self.web.execute(
                    "SELECT set_config('app.now', %s, true)", (iso(at),)
                )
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
                (matter_id, tenant_id, "Synthetic durability matter", user, user, iso(at), iso(at)),
            )
            self.web.execute(
                """INSERT INTO patent.matter_members
                     (member_id, tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at)
                   VALUES (%s, %s, %s, %s, 'matter_lead', false, %s, %s)""",
                (uuid4(), tenant_id, matter_id, user, user, iso(at)),
            )
        return str(tenant_id), str(matter_id), str(revision_id)

    def test_config_guards_dbos_migration_and_role_isolation(self):
        config = DurabilityConfig(
            application_version="release-2026-02",
            dbos_system_database_url="postgresql://dbos_worker:secret@ep-direct.us-east-2.aws.neon.tech/neondb?sslmode=verify-full",
            app_database_url="postgresql://patent_worker:secret@ep-direct-pooler.us-east-2.aws.neon.tech/neondb?sslmode=verify-full",
            worker_replicas=1,
            sys_db_pool_size=5,
            pooler_server_conns=20,
            max_connections=30,
        )
        self.assertIs(config.validate(), config)
        with self.assertRaises(ConnectionBudgetError):
            DurabilityConfig(
                application_version="release-2026-02",
                dbos_system_database_url=config.dbos_system_database_url,
                app_database_url=config.app_database_url,
                max_connections=29,
            ).validate()
        with self.assertRaises(DurabilityError):
            DurabilityConfig(
                application_version="release-2026-02",
                dbos_system_database_url=config.app_database_url,
                app_database_url=config.app_database_url,
            ).validate()
        with self.assertRaises(DurabilityError):
            DurabilityConfig(
                application_version="release-2026-02",
                dbos_system_database_url=config.dbos_system_database_url,
                app_database_url=config.dbos_system_database_url,
            ).validate()
        with self.assertRaises(DurabilityError):
            DurabilityConfig(
                application_version="release-2026-02",
                dbos_system_database_url=config.dbos_system_database_url,
                app_database_url=config.app_database_url,
                run_migrations=True,
            ).validate()
        with self.assertRaises(PgauditConfigError):
            validate_pgaudit_settings({"pgaudit.log_parameter": "on", "pgaudit.log_statement": "on"})
        self.assertEqual(
            validate_pgaudit_settings({"pgaudit.log_parameter": "off", "pgaudit.log": "all, -misc", "pgaudit.log_statement": "on"})["pgaudit.log_parameter"],
            "off",
        )
        self.assertEqual(
            validate_connection_budget(worker_replicas=1, sys_db_pool_size=5, pooler_server_conns=20, max_connections=30),
            29,
        )
        with self.assertRaises(ConnectionBudgetError):
            validate_connection_budget(worker_replicas=2, sys_db_pool_size=10, pooler_server_conns=50, max_connections=74)

        # Privacy instrumentation flags and httpx capture guard.
        settings = make_privacy_instrumentation_settings()
        self.assertIs(settings.include_content, False)
        self.assertIs(settings.include_binary_content, False)
        self.assertIs(settings.include_model_request_parameters, False)
        with self.assertRaises(TelemetryPrivacyError):
            instrument_httpx_safely(capture_all=True)
        recorder = ConfigAndRecorder()
        privacy = configure_privacy_telemetry(agent_class=recorder)
        self.assertIs(privacy.include_content, False)
        self.assertIs(privacy.include_binary_content, False)
        self.assertIs(privacy.include_model_request_parameters, False)
        self.assertIs(privacy.instrument_httpx_capture_all, False)
        self.assertIs(recorder.settings.include_content, False)
        self.assertIs(recorder.settings.include_model_request_parameters, False)

        tables = migrate_dbos_schema(db_dsn(self.dbname), schema="dbos", application_role="dbos_worker")
        self.assertEqual(tables, ["dbos.dbos_migrations", "dbos.workflow_status", "dbos.operation_outputs"])
        dbos_conn = psycopg.connect(db_dsn(self.dbname, "dbos_worker"), autocommit=True, row_factory=dict_row)
        self.addCleanup(dbos_conn.close)
        self.assertEqual(dbos_conn.execute("SELECT count(*) AS count FROM dbos.workflow_status").fetchone()["count"], 0)
        with dbos_conn.transaction():
            dbos_conn.execute(
                "INSERT INTO dbos.workflow_status (workflow_uuid, workflow_name, status) VALUES (%s, %s, %s)",
                (str(uuid4()), "synthetic_probe", "SUCCESS"),
            )
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            dbos_conn.execute("SELECT count(*) FROM patent.workflow_commands")
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            dbos_conn.execute("SELECT count(*) FROM patent.matters")
        with self.assertRaises(psycopg.errors.InsufficientPrivilege):
            dbos_conn.execute("CREATE TABLE dbos.forbidden_table (id integer)")
        role = self.admin.execute(
            "SELECT rolname, rolbypassrls, rolcreatedb, rolcreaterole FROM pg_roles WHERE rolname IN ('dbos_worker','patent_worker','patent_web') ORDER BY rolname"
        ).fetchall()
        self.assertTrue(all(row["rolbypassrls"] is False for row in role))
        self.assertFalse(self.admin.execute("SELECT has_schema_privilege('dbos_worker','patent','USAGE') AS ok").fetchone()["ok"])
        self.assertFalse(self.admin.execute("SELECT has_schema_privilege('dbos_worker','dbos','CREATE') AS ok").fetchone()["ok"])
        self.assertTrue(self.admin.execute("SELECT has_table_privilege('dbos_worker','dbos.workflow_status','SELECT') AS ok").fetchone()["ok"])

    def test_outbox_dedup_active_turn_opaque_id_skip_locked_and_payload_cap(self):
        tenant_id, matter_id, revision_id = self.fixture_matter()
        now = datetime(2026, 2, 1, 12, 30, 0, tzinfo=timezone.utc)
        durability = DBOSDurability(
            application_version="release-outbox-1",
            telemetry=ContentFreeTelemetry("durability"),
        )
        durability.pin_application_version(self.worker, git_sha="abc123", created_by="tester", now=now)
        first = durability.enqueue_command(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=revision_id,
            phase="interview_draft", turn_seq=1, payload={"syntheticCanary": "not-in-workflow-id"},
            now=now,
        )
        self.assertFalse(first["deduplicated"])
        expected_id = f"{matter_id}:{revision_id}:interview_draft:1"
        self.assertEqual(first["workflow_id"], expected_id)
        self.assertEqual(parse_workflow_id(first["workflow_id"]), {
            "matter_id": matter_id, "revision_id": revision_id, "phase": "interview_draft", "turn_seq": 1,
        })
        self.assertNotIn("not-in-workflow-id", first["workflow_id"])
        second = durability.enqueue_command(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=revision_id,
            phase="interview_draft", turn_seq=1, payload={"syntheticCanary": "not-in-workflow-id"},
            now=now,
        )
        self.assertTrue(second["deduplicated"])
        self.assertEqual(second["command_id"], first["command_id"])
        with self.worker.transaction():
            rows = self.tenant_query(
                self.worker, tenant_id, "tester", now,
                "SELECT count(*) AS count FROM patent.workflow_commands WHERE matter_id = %s", (matter_id,),
            )
        self.assertEqual(rows[0]["count"], 1)
        with self.assertRaises(ActiveTurnConflict):
            durability.enqueue_command(
                self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=revision_id,
                phase="extract", turn_seq=1, payload={}, now=now,
            )
        cancelled = durability.cancel_command(
            self.worker, first["command_id"], operator="operator-1", reason="synthetic cancel", now=now,
        )
        self.assertEqual(cancelled["status"], "cancelled")
        after_cancel = durability.enqueue_command(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=revision_id,
            phase="extract", turn_seq=1, payload={}, now=now,
        )
        self.assertEqual(after_cancel["status"], "queued")

        # Payload cap (<2 MB) and custom JSON-only serializer (never pickle).
        oversized = {"blob": "x" * (2 * 1024 * 1024)}
        with self.assertRaises(PayloadTooLargeError):
            durability.enqueue_command(
                self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=revision_id,
                phase="extract", turn_seq=2, payload=oversized, now=now,
            )
        serializer = JsonWorkflowSerializer()
        self.assertEqual(serializer.deserialize(serializer.serialize({"b": 1, "a": 2})), {"a": 2, "b": 1})
        with self.assertRaises(DurabilityError):
            serializer.serialize({"bad": {1, 2, 3}})
        source = Path("patent_worker/dbos_durability.py").read_text()
        self.assertNotIn("import pickle", source)
        self.assertNotIn("pickle.dumps", source)

        # SKIP LOCKED: two concurrent claims take two different queued commands.
        claim_version = "release-claim-1"
        durability.pin_application_version(self.worker, git_sha="def456", created_by="tester", now=now, version=claim_version)
        fixtures = [self.fixture_matter(user_id=f"claim_user_{index}") for index in range(2)]
        queued_ids = []
        for tid, mid, rid in fixtures:
            queued = durability.enqueue_command(
                self.worker, tenant_id=tid, matter_id=mid, revision_id=rid, phase="extract",
                turn_seq=1, payload={}, application_version=claim_version, now=now,
            )
            queued_ids.append(queued["command_id"])
        conn1 = psycopg.connect(db_dsn(self.dbname, "patent_worker"), autocommit=True, row_factory=dict_row)
        conn2 = psycopg.connect(db_dsn(self.dbname, "patent_worker"), autocommit=True, row_factory=dict_row)
        self.addCleanup(conn1.close)
        self.addCleanup(conn2.close)
        claim1 = conn1.execute(
            "SELECT * FROM patent.claim_workflow_command('worker-a', %s, 30, %s)", (claim_version, iso(now))
        ).fetchone()
        claim2 = conn2.execute(
            "SELECT * FROM patent.claim_workflow_command('worker-b', %s, 30, %s)", (claim_version, iso(now))
        ).fetchone()
        claim3 = conn1.execute(
            "SELECT * FROM patent.claim_workflow_command('worker-c', %s, 30, %s)", (claim_version, iso(now))
        ).fetchone()
        self.assertIsNotNone(claim1)
        self.assertIsNotNone(claim2)
        self.assertNotEqual(claim1["command_id"], claim2["command_id"])
        self.assertEqual({str(claim1["command_id"]), str(claim2["command_id"])}, set(queued_ids))
        self.assertIsNone(claim3)

        # Registration after launch is rejected; running before launch is rejected.
        not_launched = DBOSDurability(application_version="release-outbox-1")
        with self.assertRaises(WorkflowNotLaunchedError):
            not_launched.run_once(self.worker, now=now)
        not_launched.launch()
        with self.assertRaises(WorkflowRegistrationError):
            not_launched.register_workflow("late")(lambda ctx, payload: None)

    def test_checkpoint_aes_gcm_encryption_and_content_free_telemetry_and_sql(self):
        key = hashlib.sha256(b"synthetic checkpoint key").digest()
        cipher = AESGCMCheckpointCipher(key)
        nonce = bytes(range(12))
        ciphertext, tag = AES256GCM.encrypt(key, nonce, b"synthetic gcm canary", b"aad")
        self.assertEqual(AES256GCM.decrypt(key, nonce, ciphertext, tag, b"aad"), b"synthetic gcm canary")
        with self.assertRaises(CheckpointCipherError):
            AES256GCM.decrypt(key, nonce, ciphertext, bytes(16), b"aad")
        with self.assertRaises(CheckpointCipherError):
            AES256GCM.decrypt(key, nonce, ciphertext, tag, b"other-aad")

        # Ciphertext generated by the previous implementation must still decrypt unchanged.
        legacy_ciphertext = bytes.fromhex("347bb86fad80b672ee61f4e3d48a131decbfe940")
        legacy_tag = bytes.fromhex("c6f8ff23b523f5d552e7705f270b6114")
        self.assertEqual(AES256GCM.decrypt(bytes(range(32)), nonce, legacy_ciphertext, legacy_tag,
                                          b"tenant|matter|revision|draft:1"), b"synthetic checkpoint")

        tenant_id, matter_id, revision_id = self.fixture_matter()
        now = datetime(2026, 2, 2, 9, 0, 0, tzinfo=timezone.utc)
        telemetry = ContentFreeTelemetry("durability")
        telemetry.record("privacy_probe", content="synthetic canary content", prompt="synthetic canary prompt", phase="extract")
        self.assertNotIn("synthetic canary", json.dumps(telemetry.events))

        durability = DBOSDurability(
            application_version="release-checkpoint-1",
            checkpoint_cipher=cipher,
            telemetry=telemetry,
            record_sql=True,
        )
        durability.pin_application_version(self.worker, git_sha="aaa111", created_by="tester", now=now)

        @durability.workflow("interview_draft")
        def workflow(ctx, payload):
            stored = ctx.run_step("prepare", lambda: {"echo": payload.get("note")})
            return pause_workflow(
                DeferredToolRequests(approvals=[ToolCallPart("approve_fact", {"synthetic": True}, "tool-1")]),
                state={"conversation": ["synthetic conversation canary"], "step": stored},
                pinned_versions={"profile": "profile-v1", "prompt": "prompt-v2", "renderer": "renderer-v3"},
            )

        durability.launch()
        queued = durability.enqueue_command(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=revision_id,
            phase="interview_draft", turn_seq=1,
            payload={"note": "synthetic sql canary payload", "messages": [{"role": "user", "content": "synthetic prompt canary"}]},
            now=now,
        )
        stream = logging.StreamHandler()
        captured: list[str] = []
        stream.emit = lambda record: captured.append(record.getMessage())
        logger = logging.getLogger("patent_worker")
        logger.addHandler(stream)
        logger.setLevel(logging.INFO)
        try:
            outcome = durability.run_once(self.worker, now=now, lease_seconds=30)
        finally:
            logger.removeHandler(stream)
        self.assertIsNotNone(outcome)
        self.assertEqual(outcome.status, "paused")
        self.assertEqual(outcome.deferred_request_ids, ["tool-1"])
        self.assertTrue(outcome.checkpoint_id)
        command = durability.get_command(self.worker, queued["command_id"])
        self.assertEqual(command["status"], "paused")
        self.assertNotIn("synthetic conversation canary", json.dumps(command["result"]))
        self.assertNotIn("synthetic prompt canary", json.dumps(command["result"]))

        row = self.worker.execute(
            "SELECT * FROM patent.get_workflow_checkpoint(%s)", (outcome.checkpoint_id,)
        ).fetchone()
        self.assertNotIn(b"synthetic conversation canary", bytes(row["ciphertext"]))
        self.assertNotIn(b"synthetic sql canary payload", bytes(row["ciphertext"]))
        loaded = durability.load_checkpoint(self.worker, outcome.checkpoint_id)
        self.assertEqual(loaded["state"]["conversation"], ["synthetic conversation canary"])
        self.assertEqual(loaded["pinnedVersions"]["renderer"], "renderer-v3")
        with self.assertRaises(CheckpointCipherError):
            durability.load_checkpoint(self.worker, outcome.checkpoint_id, cipher=AESGCMCheckpointCipher(hashlib.sha256(b"wrong key").digest()))
        tampered = bytearray(row["ciphertext"])
        tampered[0] ^= 1
        with self.assertRaises(CheckpointCipherError):
            cipher.decrypt(bytes(row["nonce"]), bytes(tampered), bytes(row["auth_tag"]), str(row["aad"]))

        # Content-free telemetry/logs and parameterized SQL statements (pgaudit.log_parameter=off).
        self.assertNotIn("synthetic conversation canary", json.dumps(telemetry.events))
        self.assertNotIn("synthetic sql canary payload", json.dumps(telemetry.events))
        self.assertNotIn("synthetic prompt canary", json.dumps(telemetry.events))
        self.assertNotIn("synthetic conversation canary", "\n".join(captured))
        self.assertNotIn("synthetic prompt canary", "\n".join(captured))
        self.assertTrue(durability.sql_trace)
        for query, _params in durability.sql_trace:
            self.assertNotIn("synthetic sql canary payload", query)
            self.assertNotIn("synthetic prompt canary", query)
            self.assertNotIn("synthetic conversation canary", query)

    def test_hitl_exit_and_new_workflow_resume_across_version_bump(self):
        tenant_id, matter_id, revision_id = self.fixture_matter()
        t1 = datetime(2026, 2, 3, 10, 0, 0, tzinfo=timezone.utc)
        t2 = datetime(2026, 2, 3, 11, 0, 0, tzinfo=timezone.utc)
        t3 = datetime(2026, 2, 3, 12, 0, 0, tzinfo=timezone.utc)
        cipher = AESGCMCheckpointCipher(hashlib.sha256(b"synthetic hitl key").digest())
        telemetry = ContentFreeTelemetry("durability")

        def register(durability: DBOSDurability):
            @durability.workflow("interview_draft")
            def workflow(ctx, payload):
                if ctx.deferred_results is not None:
                    return ctx.run_step("resume_apply", lambda: {
                        "approved": sorted(ctx.deferred_results.approvals.keys()),
                        "pinned": ctx.pinned_versions,
                        "applicationVersion": ctx.application_version,
                        "resumeFrom": payload.get("resumeFromCommandId"),
                    })
                ctx.run_step("prepare", lambda: {"prepared": True})
                return pause_workflow(
                    DeferredToolRequests(approvals=[
                        ToolCallPart("approve_claim_freeze", {"synthetic": True}, "tool-call-1"),
                    ]),
                    state={"conversation": ["synthetic hitl canary conversation"]},
                    pinned_versions={
                        "profile": "pilot-profile-v1", "prompt": "grounded-draft-v2", "renderer": "review-docx-v1",
                    },
                )
            return workflow

        d1 = DBOSDurability(application_version="release-1", checkpoint_cipher=cipher, telemetry=telemetry)
        d1.pin_application_version(self.worker, git_sha="sha-release-1", created_by="tester", now=t1)
        d1.pin_application_version(self.worker, git_sha="sha-release-2", created_by="tester", now=t2, version="release-2")
        register(d1)
        d1.launch()
        enqueued = d1.enqueue_command(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=revision_id,
            phase="interview_draft", turn_seq=1, payload={"synthetic": "hitl input"}, now=t1,
        )
        paused = d1.run_once(self.worker, now=t1, lease_seconds=30)
        self.assertIsNotNone(paused)
        self.assertEqual(paused.status, "paused")
        self.assertEqual(paused.workflow_id, enqueued["workflow_id"])
        self.assertEqual(len(paused.deferred_request_ids), 1)
        self.assertFalse(hasattr(d1, "fork_workflow"))

        # A new release starts a fresh durable workflow on the current application_version.
        d2 = DBOSDurability(application_version="release-2", checkpoint_cipher=cipher, telemetry=telemetry)
        register(d2)
        d2.launch()
        with self.assertRaises(DeferredToolResultsError):
            d2.resume_from_pause(
                self.worker, paused.command_id, decisions={"approvals": {"unknown-tool": True}},
                current_application_version="release-2", now=t2,
            )
        with self.assertRaises(DeferredToolResultsError):
            d2.resume_from_pause(
                self.worker, paused.command_id, decisions={"approvals": {}},
                current_application_version="release-2", now=t2,
            )
        resumed = d2.resume_from_pause(
            self.worker, paused.command_id,
            decisions={"approvals": {"tool-call-1": True}},
            current_application_version="release-2", now=t2,
        )
        self.assertEqual(resumed["application_version"], "release-2")
        self.assertEqual(resumed["turn_seq"], 2)
        self.assertEqual(resumed["status"], "queued")
        self.assertEqual(resumed["workflow_id"], f"{matter_id}:{revision_id}:interview_draft:2")
        self.assertNotEqual(resumed["command_id"], paused.command_id)
        self.assertEqual(resumed["pinned_versions"], {
            "profile": "pilot-profile-v1", "prompt": "grounded-draft-v2", "renderer": "review-docx-v1",
        })
        old_command = d2.get_command(self.worker, paused.command_id)
        self.assertEqual(old_command["status"], "paused")
        new_command = d2.get_command(self.worker, resumed["command_id"])
        self.assertNotIn("synthetic hitl canary conversation", json.dumps(new_command["payload"]))
        self.assertEqual(new_command["application_version"], "release-2")
        self.assertEqual(new_command["turn_seq"], 2)

        # New worker version claims the resumed turn and preserves pinned profile/prompt/renderer versions.
        completed = d2.run_once(self.worker, now=t3, lease_seconds=30)
        self.assertIsNotNone(completed)
        self.assertEqual(completed.status, "completed")
        self.assertEqual(completed.workflow_id, resumed["workflow_id"])
        final = d2.get_command(self.worker, resumed["command_id"])
        self.assertEqual(final["status"], "completed")
        self.assertEqual(final["result"]["approved"], ["tool-call-1"])
        self.assertEqual(final["result"]["pinned"]["profile"], "pilot-profile-v1")
        self.assertEqual(final["result"]["pinned"]["prompt"], "grounded-draft-v2")
        self.assertEqual(final["result"]["pinned"]["renderer"], "review-docx-v1")
        self.assertEqual(final["result"]["applicationVersion"], "release-2")
        self.assertEqual(final["result"]["resumeFrom"], paused.command_id)
        self.assertEqual(d2.get_command(self.worker, paused.command_id)["status"], "paused")
        # Idempotent resume returns deduplicated existing turn.
        again = d2.resume_from_pause(
            self.worker, paused.command_id,
            decisions={"approvals": {"tool-call-1": True}},
            current_application_version="release-2", now=t3,
        )
        self.assertTrue(again["deduplicated"])
        self.assertEqual(again["command_id"], resumed["command_id"])

    def test_operator_cancel_requeue_and_expand_only_drain(self):
        t0 = datetime(2026, 2, 4, 8, 0, 0, tzinfo=timezone.utc)
        t1 = datetime(2026, 2, 4, 9, 0, 0, tzinfo=timezone.utc)
        d1 = DBOSDurability(application_version="drain-release-1")
        d2 = DBOSDurability(application_version="drain-release-2")
        d1.pin_application_version(self.worker, git_sha="old", created_by="tester", now=t0)
        d1.pin_application_version(self.worker, git_sha="new", created_by="tester", now=t0, version="drain-release-2")
        for durability in (d1, d2):
            @durability.workflow("extract")
            def workflow(ctx, payload):
                return ctx.run_step("work", lambda: {
                    "applicationVersion": ctx.application_version,
                    "turnSeq": ctx.command.turn_seq,
                })
            durability.launch()
        tenant_id, matter_id, revision_id = self.fixture_matter()
        queued = d1.enqueue_command(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=revision_id,
            phase="extract", turn_seq=1, payload={}, now=t0,
        )
        cancelled = d1.cancel_command(self.worker, queued["command_id"], operator="operator-1", reason="synthetic strand", now=t0)
        self.assertEqual(cancelled["status"], "cancelled")
        requeued = d1.requeue_command(
            self.worker, queued["command_id"], operator="operator-1",
            target_application_version="drain-release-2", now=t1,
        )
        self.assertEqual(requeued["status"], "queued")
        self.assertEqual(requeued["workflow_id"], queued["workflow_id"])
        self.assertEqual(requeued["application_version"], "drain-release-2")
        outcome = d2.run_once(self.worker, now=t1, lease_seconds=30)
        self.assertIsNotNone(outcome)
        self.assertEqual(outcome.status, "completed")
        self.assertEqual(outcome.workflow_id, queued["workflow_id"])
        self.assertEqual(d2.get_command(self.worker, queued["command_id"])["result"]["applicationVersion"], "drain-release-2")

        # Expand-only drain: a new-version worker does not claim an old-version command until operator requeues.
        tenant2, matter2, revision2 = self.fixture_matter(user_id="drain_second_user")
        old_command = d1.enqueue_command(
            self.worker, tenant_id=tenant2, matter_id=matter2, revision_id=revision2,
            phase="extract", turn_seq=1, payload={}, application_version="drain-release-1", now=t0,
        )
        self.assertIsNone(d2.run_once(self.worker, now=t1, lease_seconds=30))
        drain_before = d1.drain_status(self.worker, "drain-release-1")
        self.assertEqual(drain_before["active"], 1)
        self.assertEqual(drain_before["queued"], 1)
        d1.requeue_command(
            self.worker, old_command["command_id"], operator="operator-2",
            target_application_version="drain-release-2", now=t1,
        )
        drained = d2.run_once(self.worker, now=t1, lease_seconds=30)
        self.assertIsNotNone(drained)
        self.assertEqual(drained.status, "completed")
        drain_after = d1.drain_status(self.worker, "drain-release-1")
        self.assertEqual(drain_after["active"], 0)
        self.assertEqual(drain_after["queued"], 0)

        # Delayed command scheduling (e.g. Retry-After > 300s) defers SKIP LOCKED claims until not_before.
        tenant3, matter3, revision3 = self.fixture_matter(user_id="delayed_command_user")
        delayed_cmd = d1.enqueue_command(
            self.worker, tenant_id=tenant3, matter_id=matter3, revision_id=revision3,
            phase="extract", turn_seq=1, payload={}, application_version="drain-release-1", now=t0,
        )
        delayed_result = d1.delay_command(
            self.worker, delayed_cmd["command_id"], not_before=t1 + timedelta(seconds=600), now=t1,
        )
        self.assertEqual(delayed_result["status"], "queued")
        self.assertIsNone(d1.run_once(self.worker, now=t1, lease_seconds=30))
        self.assertEqual(d1.get_command(self.worker, delayed_cmd["command_id"])["status"], "queued")
        claimed_later = d1.run_once(self.worker, now=t1 + timedelta(seconds=601), lease_seconds=30)
        self.assertIsNotNone(claimed_later)
        self.assertEqual(claimed_later.status, "completed")

    def test_sigkill_worker_subprocess_crash_recovery_replays_completed_steps_once(self):
        tenant_id, matter_id, revision_id = self.fixture_matter(user_id="crash_user")
        first_now = datetime(2026, 2, 5, 10, 0, 0, tzinfo=timezone.utc)
        second_now = datetime(2026, 2, 5, 10, 0, 11, tzinfo=timezone.utc)
        durability = DBOSDurability(application_version="crash-release-1")
        durability.pin_application_version(self.worker, git_sha="crashsha", created_by="tester", now=first_now)
        queued = durability.enqueue_command(
            self.worker, tenant_id=tenant_id, matter_id=matter_id, revision_id=revision_id,
            phase="extract", turn_seq=1, payload={"synthetic": "crash input"}, now=first_now,
        )
        step1_file = Path(self.id().replace(".", "_") + "_step1.txt")
        step2_file = Path(self.id().replace(".", "_") + "_step2.txt")
        ready_file = Path(self.id().replace(".", "_") + "_ready.txt")
        for path in (step1_file, step2_file, ready_file):
            if path.exists():
                path.unlink()
        self.addCleanup(lambda: [path.unlink(missing_ok=True) for path in (step1_file, step2_file, ready_file)])
        script = """
import os, sys, time, psycopg
from datetime import datetime
from psycopg.rows import dict_row
from patent_worker.dbos_durability import DBOSDurability
conn = psycopg.connect(os.environ["TEST_DSN"], autocommit=True, row_factory=dict_row)
durability = DBOSDurability(application_version="crash-release-1")
@durability.workflow("extract")
def workflow(ctx, payload):
    def step_one():
        with open(os.environ["STEP1_FILE"], "a", encoding="utf-8") as handle:
            handle.write("step1\\n")
        return {"step": 1}
    ctx.run_step("step_one", step_one)
    if os.environ.get("SECOND_RUN") == "1":
        def step_two():
            with open(os.environ["STEP2_FILE"], "w", encoding="utf-8") as handle:
                handle.write("completed\\n")
            return {"step": 2}
        ctx.run_step("step_two", step_two)
    else:
        def step_two():
            with open(os.environ["READY_FILE"], "w", encoding="utf-8") as handle:
                handle.write(str(os.getpid()))
            time.sleep(30)
            return {"step": 2}
        ctx.run_step("step_two", step_two)
    return {"status": "completed", "result": {"synthetic": True}}
durability.launch()
outcome = durability.run_once(conn, worker_id="subprocess-1", lease_seconds=10, now=datetime.fromisoformat(os.environ["TEST_NOW"].replace("Z", "+00:00")))
print("OUTCOME", outcome.status if outcome else "none", flush=True)
"""
        base_env = os.environ.copy()
        base_env.update({
            "TEST_DSN": db_dsn(self.dbname, "patent_worker"),
            "STEP1_FILE": str(step1_file),
            "STEP2_FILE": str(step2_file),
            "READY_FILE": str(ready_file),
            "TEST_NOW": iso(first_now),
            "PYTHONPATH": str(ROOT / "worker"),
        })
        first = subprocess.Popen(
            [sys.executable, "-u", "-c", script], cwd=str(ROOT / "worker"),
            env=base_env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, text=True,
        )
        deadline = time.monotonic() + 45
        while not ready_file.exists() and time.monotonic() < deadline:
            if first.poll() is not None:
                break
            time.sleep(0.05)
        self.assertTrue(ready_file.exists(), f"worker did not reach step_two; stderr={first.stderr.read() if first.poll() is not None else ''}")
        first.kill()
        first.wait(timeout=10)
        first.stdout.close()
        first.stderr.close()
        self.assertNotEqual(first.returncode, 0)
        self.assertEqual(step1_file.read_text(encoding="utf-8"), "step1\n")
        running = durability.get_command(self.worker, queued["command_id"])
        self.assertEqual(running["status"], "running")
        self.assertIsNotNone(running["claim_token"])

        second_env = {**base_env, "SECOND_RUN": "1", "TEST_NOW": iso(second_now)}
        second = subprocess.run(
            [sys.executable, "-u", "-c", script], cwd=str(ROOT / "worker"), env=second_env,
            capture_output=True, text=True, timeout=45,
        )
        self.assertEqual(second.returncode, 0, second.stderr)
        self.assertIn("OUTCOME completed", second.stdout)
        # Completed step_one is replayed from durable storage instead of re-executing.
        self.assertEqual(step1_file.read_text(encoding="utf-8"), "step1\n")
        self.assertEqual(step2_file.read_text(encoding="utf-8"), "completed\n")
        final = durability.get_command(self.worker, queued["command_id"])
        self.assertEqual(final["status"], "completed")
        self.assertEqual(final["result"]["status"], "completed")


if __name__ == "__main__":
    unittest.main()
