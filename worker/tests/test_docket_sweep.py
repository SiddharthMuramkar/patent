"""Phase 3 docket sweep, content-free alerts and DBOS scheduling tests."""

from __future__ import annotations

import hashlib
import json
import logging
import os
from datetime import date, datetime, time, timedelta, timezone
from pathlib import Path
import unittest
from urllib.parse import urlsplit
from uuid import uuid4
from zoneinfo import ZoneInfo

import httpx
import psycopg
from psycopg import sql
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb

from patent_worker import docket_sweep as sweep
from patent_worker.docket_sweep import (
    DBOS_SCHEDULE,
    SCHEDULE_INTERVAL_SECONDS,
    ZERO_LLM_CALLS,
    docket_sweep,
    pick_bucket,
)

ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")
CANARY_TITLE = "CANARY_MATTER_TITLE_DO_NOT_LEAK"
CANARY_CLAIM = "CANARY_CLAIM_TEXT_DO_NOT_LEAK"
EMAIL_ENDPOINT = "https://email.patent.invalid/send"


def office_civil_due(due: date, tz_name: str = "America/New_York") -> datetime:
    return datetime.combine(due, time(23, 59), tzinfo=ZoneInfo(tz_name)).astimezone(timezone.utc)


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class DocketSweepTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"docket_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(cls.dbname)))
        cls.addClassCleanup(cls.drop_test_database)
        cls.schema = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.schema.close)
        cls.schema.execute((ROOT / "db/bootstrap-roles.sql").read_text())
        cls.schema.execute("SET ROLE patent_schema")
        for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
            cls.schema.execute(migration.read_text())
        cls.admin = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.admin.close)
        cls.worker = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.worker.close)
        cls.worker.execute("SET ROLE patent_worker")

    @classmethod
    def drop_test_database(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(cls.dbname)))

    def setUp(self):
        # Isolate each test from previously seeded operational rows in the shared test DB.
        self.admin.execute("UPDATE patent.deadline_instances SET status = 'superseded' WHERE status IN ('armed', 'overdue', 'provisional')")
        self.admin.execute("UPDATE patent.deadline_notification SET status = 'sent' WHERE status IN ('pending', 'batched')")
        self.admin.execute("DELETE FROM patent.docket_workflow_commands")

    def seed_application(self, *, now: datetime, assignee: str | None = None) -> dict[str, str]:
        tenant_id = str(uuid4())
        matter_id = str(uuid4())
        family_id = str(uuid4())
        application_id = str(uuid4())
        owner = f"user_owner_{uuid4().hex[:8]}"
        lead = f"user_lead_{uuid4().hex[:8]}"
        prac = f"user_prac_{uuid4().hex[:8]}"
        assignee_user = assignee or f"user_assignee_{uuid4().hex[:8]}"
        iso = now.isoformat()
        self.admin.execute(
            """INSERT INTO patent.tenants (tenant_id, tenant_kind, display_name, created_by_user_id, created_at)
               VALUES (%s, 'firm', %s, %s, %s)""",
            (tenant_id, "Synthetic Docket Firm", owner, iso),
        )
        for user_id, role in ((owner, "tenant_owner"),):
            self.admin.execute(
                """INSERT INTO patent.tenant_members (tenant_id, user_id, org_role, created_at)
                   VALUES (%s, %s, %s, %s)""",
                (tenant_id, user_id, role, iso),
            )
        self.admin.execute(
            """INSERT INTO patent.matters
                 (matter_id, tenant_id, title, owner_user_id, created_by_user_id, created_at, updated_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s)""",
            (matter_id, tenant_id, CANARY_TITLE, owner, owner, iso, iso),
        )
        for user_id, role in ((lead, "matter_lead"), (prac, "practitioner_reviewer")):
            self.admin.execute(
                """INSERT INTO patent.matter_members
                     (member_id, tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at)
                   VALUES (%s, %s, %s, %s, %s, false, %s, %s)""",
                (str(uuid4()), tenant_id, matter_id, user_id, role, owner, iso),
            )
        self.admin.execute(
            """INSERT INTO patent.patent_families
                 (family_id, tenant_id, matter_id, family_ref, created_by_user_id, created_at)
               VALUES (%s, %s, %s, 'SYN-FAMILY', %s, %s)""",
            (family_id, tenant_id, matter_id, owner, iso),
        )
        self.admin.execute(
            """INSERT INTO patent.applications
                 (application_id, tenant_id, matter_id, family_id, office, application_number,
                  application_type, filing_date, priority_date, status, assignee_user_id,
                  created_by_user_id, created_at, updated_at)
               VALUES (%s, %s, %s, %s, 'US', %s, 'utility', %s, %s, 'pending', %s, %s, %s, %s)""",
            (
                application_id, tenant_id, matter_id, family_id, f"17/{uuid4().hex[:6]}",
                date(2026, 1, 5), date(2026, 1, 5), assignee_user, owner, iso, iso,
            ),
        )
        contacts = {
            owner: "owner@docket.example.test",
            lead: "lead@docket.example.test",
            prac: "prac@docket.example.test",
            assignee_user: "assignee@docket.example.test",
        }
        for user_id, email in contacts.items():
            self.admin.execute(
                """INSERT INTO patent.notification_contacts (tenant_id, user_id, email, updated_at)
                   VALUES (%s, %s, %s, %s)""",
                (tenant_id, user_id, email, iso),
            )
        return {
            "tenant_id": tenant_id,
            "matter_id": matter_id,
            "family_id": family_id,
            "application_id": application_id,
            "owner": owner,
            "lead": lead,
            "prac": prac,
            "assignee": assignee_user,
        }

    def seed_deadline(
        self,
        seeded: dict[str, str],
        *,
        now: datetime,
        due_date: date,
        cadence: str = "standard",
        status: str = "armed",
        rule_key: str = "us.oa_response",
    ) -> str:
        deadline_id = str(uuid4())
        due_at = office_civil_due(due_date)
        iso = now.isoformat()
        self.admin.execute(
            """INSERT INTO patent.deadline_instances
                 (deadline_instance_id, tenant_id, matter_id, application_id, rule_pack_key,
                  rule_pack_version, rule_key, rule_version, deadline_kind, office, due_date,
                  due_at, office_timezone, citation, status, statutory, cadence,
                  requires_human_acceptance, metadata, created_at, armed_at, updated_at)
               VALUES (%s, %s, %s, %s, 'us-37cfr', '2025.1', %s, '2025.1', 'statutory', 'US',
                       %s, %s, 'America/New_York', '35 U.S.C. §133', %s, true, %s, false,
                       %s, %s, %s, %s)""",
            (
                deadline_id, seeded["tenant_id"], seeded["matter_id"], seeded["application_id"],
                rule_key, due_date, due_at, status, cadence, Jsonb({}), iso,
                iso if status in ("armed", "overdue") else None, iso,
            ),
        )
        return deadline_id

    def seed_command(self, seeded: dict[str, str], *, now: datetime) -> tuple[str, str]:
        command_id = str(uuid4())
        key = f"{seeded['matter_id']}:docket:{command_id}"
        self.admin.execute(
            """INSERT INTO patent.docket_workflow_commands
                 (command_id, tenant_id, matter_id, command_key, command_type, payload, status,
                  attempts, available_at, created_at, updated_at)
               VALUES (%s, %s, %s, %s, 'docket.process_application', %s, 'queued', 0, %s, %s, %s)""",
            (
                command_id, seeded["tenant_id"], seeded["matter_id"], key,
                Jsonb({"applicationId": seeded["application_id"]}), now.isoformat(),
                now.isoformat(), now.isoformat(),
            ),
        )
        return command_id, key

    def mock_transport(self, requests: list[httpx.Request], status: int = 200) -> httpx.MockTransport:
        def handler(request: httpx.Request) -> httpx.Response:
            requests.append(request)
            return httpx.Response(status, json={"ok": status == 200})
        return httpx.MockTransport(handler)

    def notifications(self, seeded: dict[str, str]) -> list[dict]:
        return self.admin.execute(
            """SELECT * FROM patent.deadline_notification
                WHERE tenant_id = %s ORDER BY created_at, notification_id""",
            (seeded["tenant_id"],),
        ).fetchall()

    def test_command_claim_catch_up_advisory_lock_quiet_bypass_and_content_free_delivery(self):
        now = datetime(2026, 6, 10, 2, 0, tzinfo=timezone.utc)  # 22:00 EDT previous civil day (quiet hours)
        seeded = self.seed_application(now=now)
        due = date(2026, 6, 10)  # T-1 in office civil date -> urgent
        deadline_id = self.seed_deadline(seeded, now=now, due_date=due)
        command_id, command_key = self.seed_command(seeded, now=now)
        self.assertTrue(command_key.startswith(f"{seeded['matter_id']}:docket:"))
        self.assertEqual(SCHEDULE_INTERVAL_SECONDS, 300)
        self.assertTrue(ZERO_LLM_CALLS)
        self.assertEqual(DBOS_SCHEDULE["llm_calls"], 0)
        self.assertEqual(DBOS_SCHEDULE["name"], "docket_sweep")

        # Hold the per-application advisory lock on another connection.
        blocker = psycopg.connect(ADMIN_URL, dbname=self.dbname, autocommit=True, row_factory=dict_row)
        try:
            blocker.execute(
                "SELECT pg_advisory_lock(hashtext('patent.docket'), hashtext(%s::text))",
                (seeded["application_id"],),
            )
            worker_id = f"worker-lock-{uuid4().hex[:6]}"
            first = docket_sweep(
                self.worker, now=now, worker_id=worker_id, startup=True, transport=self.mock_transport([]),
            )
            self.assertTrue(first["ran"])
            self.assertTrue(first["catchUp"])
            self.assertEqual(first["commandsClaimed"], 1)
            command = self.admin.execute(
                "SELECT status, last_error_code, attempts, available_at FROM patent.docket_workflow_commands WHERE command_id = %s",
                (command_id,),
            ).fetchone()
            self.assertEqual(command["status"], "queued")
            self.assertEqual(command["last_error_code"], "advisory_lock_busy")
            self.assertEqual(command["attempts"], 1)
            self.assertEqual(self.notifications(seeded), [])
            heartbeat = self.admin.execute(
                "SELECT * FROM patent.docket_sweep_heartbeat WHERE worker_id = %s", (worker_id,)
            ).fetchone()
            self.assertTrue(heartbeat["catch_up"])
            self.assertEqual(heartbeat["last_sweep_at"], now)
        finally:
            blocker.execute(
                "SELECT pg_advisory_unlock(hashtext('patent.docket'), hashtext(%s::text))",
                (seeded["application_id"],),
            )
            blocker.close()

        # Same-timestamp scheduled invocation is skipped by the 5-minute cadence.
        skipped = docket_sweep(self.worker, now=now, worker_id=worker_id, transport=self.mock_transport([]))
        self.assertFalse(skipped["ran"])
        self.assertEqual(skipped["reason"], "cadence_not_due")

        # Startup catch-up executes the queued command and immediate T-1 delivery.
        # The advisory-lock retry deferred the command by 60s.
        now2 = now + timedelta(minutes=2)
        requests: list[httpx.Request] = []
        transport = self.mock_transport(requests)
        captured_logs: list[str] = []

        class Capture(logging.Handler):
            def emit(self, record):
                captured_logs.append(self.format(record))

        handler = Capture()
        logger = logging.getLogger("patent_worker")
        logger.addHandler(handler)
        try:
            second = docket_sweep(
                self.worker, now=now2, worker_id=worker_id, startup=True, transport=transport,
                email_endpoint=EMAIL_ENDPOINT,
            )
        finally:
            logger.removeHandler(handler)
        self.assertTrue(second["ran"])
        self.assertEqual(second["commandsSucceeded"], 1)
        command = self.admin.execute(
            "SELECT status, last_error_code FROM patent.docket_workflow_commands WHERE command_id = %s",
            (command_id,),
        ).fetchone()
        self.assertEqual(command["status"], "succeeded")
        self.assertIsNone(command["last_error_code"])

        rows = self.notifications(seeded)
        self.assertEqual(len(rows), 8)  # 4 escalating roles x (in_app + email)
        buckets = {(row["recipient_role"], row["channel"]) for row in rows}
        for role in ("assignee", "matter_lead", "practitioner_reviewer", "tenant_owner"):
            self.assertIn((role, "in_app"), buckets)
            self.assertIn((role, "email"), buckets)
        for row in rows:
            self.assertEqual(row["bucket"], "T-1")
            self.assertEqual(row["status"], "sent")
            self.assertEqual(str(row["deadline_instance_id"]), deadline_id)
            self.assertEqual(row["scheduled_for"], now2)  # urgent immediate, no quiet-hours delay
            self.assertNotIn(CANARY_TITLE, json.dumps(row["payload"]))
            self.assertNotIn(CANARY_CLAIM, json.dumps(row["payload"]))
        self.assertEqual(len(requests), 4)
        for request in requests:
            self.assertEqual(str(request.url), EMAIL_ENDPOINT)
            body = json.loads(request.content)
            serialized = json.dumps(body)
            self.assertNotIn(CANARY_TITLE, serialized)
            self.assertNotIn(CANARY_CLAIM, serialized)
            self.assertNotIn("synthetic claim", serialized.lower())
            self.assertIn("https://app.patent.invalid/docket/open/", body["text"])
            self.assertIn("T-1", body["text"])
            self.assertIn("ics", body)
            self.assertIn("BEGIN:VCALENDAR", body["ics"]["content"])
            self.assertNotIn(CANARY_TITLE, body["ics"]["content"])
        self.assertTrue(all(CANARY_TITLE not in line for line in captured_logs))
        self.assertTrue(all(CANARY_CLAIM not in line for line in captured_logs))

        # Overdue transition and T+1 bucket at a later sweep.
        later = now + timedelta(days=2)
        requests2: list[httpx.Request] = []
        overdue_run = docket_sweep(
            self.worker, now=later, worker_id=worker_id, force=True,
            transport=self.mock_transport(requests2), email_endpoint=EMAIL_ENDPOINT,
        )
        self.assertTrue(overdue_run["ran"])
        deadline = self.admin.execute(
            "SELECT status FROM patent.deadline_instances WHERE deadline_instance_id = %s", (deadline_id,)
        ).fetchone()
        self.assertEqual(deadline["status"], "overdue")
        overdue_rows = [row for row in self.notifications(seeded) if row["bucket"].startswith("T+")]
        self.assertTrue(overdue_rows)
        self.assertEqual(overdue_rows[0]["bucket"], "T+1")  # due 2026-06-10, office today 2026-06-11 => 1 day overdue
        self.assertTrue(all(row["status"] == "sent" for row in overdue_rows))

    def test_heartbeat_alert_and_cadence_buckets_short_window_and_digest(self):
        now = datetime(2026, 6, 10, 2, 0, tzinfo=timezone.utc)
        seeded = self.seed_application(now=now)
        # Standard T-30 deadline becomes batched for 09:00 UTC digest, not sent at 02:00.
        std_due = date(2026, 7, 9)  # 30 days ahead of office civil date 2026-06-09
        std_id = self.seed_deadline(seeded, now=now, due_date=std_due, cadence="standard")
        # Short-window deadline 20 days out has no triggered bucket yet.
        short_id = self.seed_deadline(
            seeded, now=now, due_date=date(2026, 6, 29), cadence="short",
        )
        worker_id = f"worker-digest-{uuid4().hex[:6]}"
        requests: list[httpx.Request] = []
        run = docket_sweep(
            self.worker, now=now, worker_id=worker_id, startup=True,
            transport=self.mock_transport(requests), email_endpoint=EMAIL_ENDPOINT,
        )
        self.assertTrue(run["ran"])
        self.assertEqual(requests, [])  # nothing non-urgent delivered before 09:00
        rows = self.notifications(seeded)
        std_rows = [row for row in rows if str(row["deadline_instance_id"]) == std_id]
        short_rows = [row for row in rows if str(row["deadline_instance_id"]) == short_id]
        self.assertTrue(std_rows)
        self.assertEqual(short_rows, [])
        self.assertTrue(all(row["status"] == "batched" for row in std_rows))
        self.assertTrue(all(row["scheduled_for"] == datetime(2026, 6, 10, 9, 0, tzinfo=timezone.utc) for row in std_rows))
        # Only assignee and matter_lead at T-30.
        self.assertEqual({row["recipient_role"] for row in std_rows}, {"assignee", "matter_lead"})

        # 08:59 still nothing delivered.
        requests_859: list[httpx.Request] = []
        early = docket_sweep(
            self.worker, now=datetime(2026, 6, 10, 8, 59, tzinfo=timezone.utc), worker_id=worker_id,
            transport=self.mock_transport(requests_859), email_endpoint=EMAIL_ENDPOINT,
        )
        self.assertTrue(early["ran"])
        self.assertEqual(requests_859, [])

        # 09:00 digest delivers one content-free email per recipient.
        digest_requests: list[httpx.Request] = []
        at_nine = docket_sweep(
            self.worker, now=datetime(2026, 6, 10, 9, 0, tzinfo=timezone.utc), worker_id=worker_id,
            force=True, transport=self.mock_transport(digest_requests), email_endpoint=EMAIL_ENDPOINT,
        )
        self.assertTrue(at_nine["ran"])
        self.assertEqual(len(digest_requests), 2)
        for request in digest_requests:
            payload = json.loads(request.content)
            self.assertIn("09:00 deadline digest", payload["subject"])
            self.assertIn("Digest entries:", payload["text"])
            self.assertIn(std_id, payload["text"])
            self.assertNotIn(CANARY_TITLE, json.dumps(payload))
        self.assertTrue(all(row["status"] == "sent" for row in self.notifications(seeded)))

        # A 15-minute gap triggers a HEARTBEAT_MISSED alert.
        alert_time = datetime(2026, 6, 10, 9, 15, tzinfo=timezone.utc)
        docket_sweep(
            self.worker, now=alert_time, worker_id=worker_id,
            transport=self.mock_transport([]), email_endpoint=EMAIL_ENDPOINT,
        )
        alerts = self.admin.execute(
            "SELECT * FROM patent.docket_sweep_alert WHERE worker_id = %s", (worker_id,)
        ).fetchall()
        self.assertGreaterEqual(len(alerts), 1)
        self.assertTrue(all(alert["code"] == "HEARTBEAT_MISSED" for alert in alerts))
        self.assertTrue(any(alert["gap_seconds"] >= 900 for alert in alerts))

    def test_short_window_t14_and_before_buckets(self):
        now = datetime(2026, 6, 10, 9, 0, tzinfo=timezone.utc)
        seeded = self.seed_application(now=now)
        short_id = self.seed_deadline(
            seeded, now=now, due_date=date(2026, 6, 23), cadence="short",
        )  # 14 days ahead (office date 2026-06-10) -> T-14
        worker_id = f"worker-short-{uuid4().hex[:6]}"
        requests: list[httpx.Request] = []
        docket_sweep(
            self.worker, now=now, worker_id=worker_id, startup=True,
            transport=self.mock_transport(requests), email_endpoint=EMAIL_ENDPOINT,
        )
        rows = [row for row in self.notifications(seeded) if str(row["deadline_instance_id"]) == short_id]
        self.assertTrue(rows)
        self.assertTrue(all(row["bucket"] == "T-14" for row in rows))
        self.assertEqual({row["recipient_role"] for row in rows}, {"assignee", "matter_lead", "practitioner_reviewer"})
        # Batched at 09:00 exactly so digest is delivered on this sweep.
        self.assertEqual(len(requests), 3)

    def test_pick_bucket_pure_calendar_rules(self):
        due = date(2026, 6, 15)
        # Standard 90 days before.
        self.assertEqual(
            pick_bucket("standard", due, office_civil_due(due), datetime(2026, 3, 17, 12, tzinfo=timezone.utc)),
            ("T-90", False, 90),
        )
        # T-0 on the due office civil date before 23:59.
        self.assertEqual(
            pick_bucket("standard", due, office_civil_due(due), datetime(2026, 6, 15, 12, tzinfo=timezone.utc)),
            ("T-0", True, 0),
        )
        # T+1 after the office due instant.
        self.assertEqual(
            pick_bucket("standard", due, office_civil_due(due), datetime(2026, 6, 16, 12, tzinfo=timezone.utc)),
            ("T+1", True, -1),
        )
        # T+21 weekly escalation at 22 days overdue.
        self.assertEqual(
            pick_bucket("standard", due, office_civil_due(due), datetime(2026, 7, 7, 12, tzinfo=timezone.utc)),
            ("T+21", True, -22),
        )


if __name__ == "__main__":
    unittest.main()
