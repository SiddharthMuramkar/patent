"""Tests for tested runbooks: restore drill, deploy/drain rollback and hosted release check."""

from __future__ import annotations

import json
import os
import subprocess
import sys
import unittest
from datetime import datetime, timedelta, timezone
from pathlib import Path
from urllib.parse import urlsplit
from uuid import uuid4

import httpx
import psycopg
from psycopg import sql

ROOT = Path(__file__).resolve().parents[2]
sys.path.insert(0, str(ROOT / "scripts"))
import hosted_release_check as hrc  # noqa: E402
import runbook_deploy_rollback as drb  # noqa: E402
import runbook_restore_drill as rrd  # noqa: E402

ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")
FIXED_NOW = datetime(2026, 3, 1, 12, 0, tzinfo=timezone.utc)


class FakeClock:
    def __init__(self, value: datetime = FIXED_NOW):
        self.value = value

    def __call__(self) -> datetime:
        return self.value

    def sleep(self, seconds: float) -> None:
        self.value = self.value + timedelta(seconds=seconds)


class RestoreVerifierFake:
    def __init__(self, *, present=True, hash_matches=True, b_absent=True, roles=True):
        self.present = present
        self.hash_matches = hash_matches
        self.b_absent = b_absent
        self.roles = roles
        self.calls = []

    def pre_backup_state(self, dsn, canary_a_fingerprint):
        self.calls.append(("pre", dsn, canary_a_fingerprint))
        return {"canaryPresent": True, "canarySha256": "a" * 64}

    def verify_branch(self, dsn, *, expected_a_hash, canary_b_fingerprint):
        self.calls.append(("verify", dsn, canary_b_fingerprint))
        return {
            "canaryAPresent": self.present,
            "canaryAHashMatches": self.hash_matches and expected_a_hash == "a" * 64,
            "canaryBAbsent": self.b_absent,
            "roleBoundariesEnforced": self.roles,
            "restoredArtifactSha256": "a" * 64 if self.hash_matches else "b" * 64,
            "role": "patent_worker",
        }


class RestoreDrillTests(unittest.TestCase):
    def neon_transport(self, deleted: list[str]):
        def handler(request: httpx.Request) -> httpx.Response:
            self.assertEqual(request.headers.get("authorization"), "Bearer fake-neon-api-key-secret")
            path = urlsplit(str(request.url)).path
            if request.method == "POST" and path.endswith("/branches"):
                body = json.loads(request.content)
                self.assertEqual(body["branch"]["parent_id"], "br-parent-synthetic")
                self.assertEqual(body["branch"]["parent_timestamp"], "2026-03-01T00:00:00Z")
                return httpx.Response(201, json={"branch": {"id": "br-isolated-synthetic-1"}})
            if request.method == "POST" and path.endswith("/endpoints"):
                return httpx.Response(
                    201,
                    json={
                        "endpoint": {
                            "id": "ep-synthetic-1",
                            "connection_uri": "postgresql://patent_worker:branch-secret-pw@branch.invalid/neondb",
                        }
                    },
                )
            if request.method == "DELETE" and "/branches/" in path:
                deleted.append(path.rsplit("/", 1)[-1])
                return httpx.Response(204)
            return httpx.Response(404, json={"error": "not_found"})

        return httpx.MockTransport(handler)

    def config(self, **overrides):
        payload = {
            "project_id": "proj-synthetic-0001",
            "parent_branch_id": "br-parent-synthetic",
            "restore_point": "2026-03-01T00:00:00Z",
            "source_dsn": "postgresql://patent_worker:source-secret-pw@source.invalid/neondb",
            "canary_a_fingerprint": "canary-a-synthetic",
            "canary_b_fingerprint": "canary-b-synthetic",
            "api_key": "fake-neon-api-key-secret",
            "forbidden_terms": ["SYNTHETIC_DISCLOSURE_CANARY", "source-secret-pw", "branch-secret-pw"],
            "environment": "staging",
        }
        payload.update(overrides)
        return rrd.RestoreConfig(**payload)

    def test_restore_drill_success_cleanup_and_content_free_report(self):
        deleted: list[str] = []
        config = self.config()
        client = rrd.NeonBranchClient(config.api_key, transport=self.neon_transport(deleted))
        verifier = RestoreVerifierFake()
        report = rrd.run_restore_drill(config, neon_client=client, verifier=verifier, clock=FakeClock())
        self.assertEqual(report["status"], "passed", report)
        self.assertTrue(report["syntheticOnly"])
        names = {check["name"] for check in report["checks"]}
        for expected in (
            "source_canary_present",
            "isolated_branch_created",
            "branch_endpoint_created",
            "restored_canary_a_present",
            "restored_canary_a_hash_matches",
            "restored_canary_b_absent",
            "runtime_role_boundaries",
            "restored_artifact_hash_compared",
            "isolated_branch_deleted",
        ):
            self.assertIn(expected, names)
        self.assertEqual(deleted, ["br-isolated-synthetic-1"])
        self.assertTrue(verifier.calls[0][0] == "pre")
        self.assertEqual(verifier.calls[0][2], "canary-a-synthetic")
        self.assertTrue(verifier.calls[1][0] == "verify")
        blob = json.dumps(report)
        for forbidden in (
            "fake-neon-api-key-secret",
            "source-secret-pw",
            "branch-secret-pw",
            "br-isolated-synthetic-1",
            "br-parent-synthetic",
            "proj-synthetic-0001",
            "postgresql://",
            "SYNTHETIC_DISCLOSURE_CANARY",
        ):
            self.assertNotIn(forbidden, blob)
        rrd.assert_content_free(report, ["fake-neon-api-key-secret", "SYNTHETIC_DISCLOSURE_CANARY"])
        self.assertEqual(report["startedAt"], FIXED_NOW.isoformat())
        self.assertEqual(report["finishedAt"], FIXED_NOW.isoformat())

    def test_restore_drill_failure_still_deletes_branch_and_never_leaks(self):
        deleted: list[str] = []
        config = self.config()
        client = rrd.NeonBranchClient(config.api_key, transport=self.neon_transport(deleted))
        verifier = RestoreVerifierFake(b_absent=False, roles=False)
        report = rrd.run_restore_drill(config, neon_client=client, verifier=verifier, clock=FakeClock())
        self.assertEqual(report["status"], "failed")
        checks = {check["name"]: check["status"] for check in report["checks"]}
        self.assertEqual(checks["restored_canary_b_absent"], "failed")
        self.assertEqual(checks["runtime_role_boundaries"], "failed")
        self.assertEqual(checks["isolated_branch_deleted"], "passed")
        self.assertEqual(deleted, ["br-isolated-synthetic-1"])
        rrd.assert_content_free(report, ["branch-secret-pw", "SYNTHETIC_DISCLOSURE_CANARY", "fake-neon-api-key-secret"])
        with self.assertRaises(rrd.ContentLeak):
            rrd.assert_content_free({"leaked": "SYNTHETIC_DISCLOSURE_CANARY"}, ["SYNTHETIC_DISCLOSURE_CANARY"])
        with self.assertRaises(rrd.ContentLeak):
            rrd.assert_content_free({"dsn": "postgresql://x@y/z"}, [])

    def test_restore_drill_cli_help_and_fail_closed_without_api_key(self):
        help_result = subprocess.run(
            [sys.executable, str(ROOT / "scripts/runbook_restore_drill.py"), "--help"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(help_result.returncode, 0)
        env = {key: value for key, value in os.environ.items() if key != "NEON_API_KEY"}
        missing = subprocess.run(
            [
                sys.executable,
                str(ROOT / "scripts/runbook_restore_drill.py"),
                "--project-id", "proj",
                "--parent-branch-id", "br",
                "--restore-point", "2026-03-01T00:00:00Z",
                "--canary-a-fingerprint", "a",
                "--canary-b-fingerprint", "b",
            ],
            capture_output=True,
            text=True,
            env=env,
        )
        self.assertEqual(missing.returncode, 2)
        self.assertIn("neon_api_key_required", missing.stderr)


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class RestoreVerifierPostgresTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"restore_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(cls.dbname)))
        cls.addClassCleanup(cls.drop_database)
        cls.owner = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True)
        cls.addClassCleanup(cls.owner.close)
        cls.owner.execute((ROOT / "db/bootstrap-roles.sql").read_text())
        cls.owner.execute("SET ROLE patent_schema")
        for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
            cls.owner.execute(migration.read_text())
        cls.owner.execute(
            """
            INSERT INTO patent.revisions (project_id, fingerprint, intake, versions)
            VALUES ('synthetic-restore', 'canary-a-synthetic',
                    '{"dataClass":"synthetic","syntheticAttestation":true,"title":"Synthetic restore canary"}'::jsonb,
                    '{"renderer":"review-docx-v1","restoreCanaryKey":"canary-a-synthetic"}'::jsonb)
            """
        )

    @classmethod
    def drop_database(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(cls.dbname)))

    def runtime_dsn(self, role: str) -> str:
        parsed = urlsplit(ADMIN_URL)
        host = parsed.hostname or "127.0.0.1"
        port = parsed.port or 5432
        return f"postgresql://{role}@{host}:{port}/{self.dbname}"

    def test_psycopg_restore_verifier_checks_canary_hash_and_runtime_role_boundaries(self):
        verifier = rrd.PsycopgRestoreVerifier(
            canary_a_fingerprint="canary-a-synthetic",
            canary_b_fingerprint="canary-b-synthetic",
        )
        dsn = self.runtime_dsn("patent_worker")
        pre = verifier.pre_backup_state(dsn, "canary-a-synthetic")
        self.assertTrue(pre["canaryPresent"])
        self.assertEqual(len(pre["canarySha256"]), 64)
        verified = verifier.verify_branch(
            dsn,
            expected_a_hash=pre["canarySha256"],
            canary_b_fingerprint="canary-b-synthetic",
        )
        self.assertTrue(verified["canaryAPresent"])
        self.assertTrue(verified["canaryAHashMatches"])
        self.assertTrue(verified["canaryBAbsent"])
        self.assertTrue(verified["roleBoundariesEnforced"])
        self.assertEqual(verified["role"], "patent_worker")
        self.assertEqual(verified["restoredArtifactSha256"], pre["canarySha256"])
        # Wrong expected hash and an existing canary B are detected.
        mismatch = verifier.verify_branch(
            dsn, expected_a_hash="b" * 64, canary_b_fingerprint="canary-a-synthetic"
        )
        self.assertFalse(mismatch["canaryAHashMatches"])
        self.assertFalse(mismatch["canaryBAbsent"])


class DeployRollbackTests(unittest.TestCase):
    def migrations(self) -> dict[str, str]:
        directory = ROOT / "db" / "migrations"
        return {path.name: path.read_text(encoding="utf-8") for path in sorted(directory.glob("*.sql"))}

    def test_expand_only_migration_checker_accepts_additive_and_rejects_destructive_or_modified(self):
        baseline = self.migrations()
        unchanged = drb.check_expand_only_migrations(baseline, baseline)
        self.assertTrue(unchanged["passed"])
        self.assertEqual(unchanged["newMigrations"], [])
        additive = dict(baseline)
        additive["026_additive.sql"] = "CREATE TABLE patent.synthetic_additive (id uuid PRIMARY KEY);\n"
        accepted = drb.check_expand_only_migrations(baseline, additive)
        self.assertTrue(accepted["passed"], accepted["violations"])
        self.assertEqual(accepted["newMigrations"], ["026_additive.sql"])
        for name, content in (
            ("026_drop.sql", "ALTER TABLE patent.jobs DROP CONSTRAINT jobs_status_check;\n"),
            ("027_rename.sql", "ALTER TABLE patent.jobs RENAME TO jobs_old;\n"),
            ("028_type.sql", "ALTER TABLE patent.jobs ALTER COLUMN status TYPE varchar(20);\n"),
            ("029_not_null.sql", "ALTER TABLE patent.jobs ALTER COLUMN error_code SET NOT NULL;\n"),
            ("030_delete.sql", "DELETE FROM patent.jobs;\n"),
            ("031_truncate.sql", "TRUNCATE patent.jobs;\n"),
        ):
            with self.subTest(name=name):
                destructive = {**baseline, name: content}
                result = drb.check_expand_only_migrations(baseline, destructive)
                self.assertFalse(result["passed"])
                self.assertTrue(any("destructive_new_migration" in violation for violation in result["violations"]))
        modified = dict(baseline)
        modified["001_foundation.sql"] = modified["001_foundation.sql"] + "\n-- edited\n"
        rejected_modified = drb.check_expand_only_migrations(baseline, modified)
        self.assertFalse(rejected_modified["passed"])
        self.assertIn("modified_existing_migration:001_foundation.sql", rejected_modified["violations"])
        removed = {key: value for key, value in baseline.items() if key != "001_foundation.sql"}
        rejected_removed = drb.check_expand_only_migrations(baseline, removed)
        self.assertIn("removed_migration:001_foundation.sql", rejected_removed["violations"])
        # Historical migrations 002/015 contain legacy constraint drops; the new G3
        # migration and fresh additive migrations are clean.
        self.assertEqual(drb.find_destructive_sql(baseline["025_render_packages_evals.sql"]), [])
        self.assertEqual(drb.find_destructive_sql(baseline["001_foundation.sql"]), [])
        self.assertIn("delete_rows", drb.find_destructive_sql(baseline["022_dual_mode_tenancy.sql"]))
        self.assertIn("alter_drop", drb.find_destructive_sql(baseline["015_recovery.sql"]))

    def test_deploy_rollback_rehearsal_drain_and_content_free_report(self):
        clock = FakeClock()
        baseline = self.migrations()
        additive = {**baseline, "026_additive.sql": "CREATE TABLE patent.synthetic_additive (id uuid PRIMARY KEY);\n"}
        adapter = drb.SyntheticDeployAdapter(turn_durations_seconds=[30, 60])
        config = drb.DeployConfig(
            environment="staging",
            drain_limit_seconds=900,
            forbidden_terms=["SYNTHETIC_DISCLOSURE_CANARY", "password=secret"],
            previous_migrations=baseline,
            current_migrations=additive,
        )
        report = drb.run_deploy_rollback(config, adapter=adapter, clock=clock, sleep=clock.sleep)
        self.assertEqual(report["status"], "passed", report)
        checks = {check["name"]: check for check in report["checks"]}
        self.assertEqual(checks["expand_only_migrations"]["status"], "passed")
        self.assertEqual(checks["drain_within_15_minutes"]["status"], "passed")
        self.assertLessEqual(checks["drain_within_15_minutes"]["drainSeconds"], 900)
        self.assertEqual(checks["stranded_turns_requeued_from_checkpoint"]["status"], "passed")
        self.assertEqual(checks["rollback_activated_previous_release"]["status"], "passed")
        self.assertEqual(checks["rollback_previous_release_verified"]["status"], "passed")
        self.assertEqual(checks["forward_redeploy_after_rollback"]["status"], "passed")
        actions = [entry["action"] for entry in adapter.history]
        self.assertEqual(actions, ["deploy", "rollback", "deploy"])
        blob = json.dumps(report)
        for forbidden in ("a" * 40, "b" * 40, "SYNTHETIC_DISCLOSURE_CANARY", "postgresql://"):
            self.assertNotIn(forbidden, blob)
        drb.assert_content_free(report, ["a" * 40, "SYNTHETIC_DISCLOSURE_CANARY"])
        with self.assertRaises(drb.ContentLeak):
            drb.assert_content_free({"leaked": "SYNTHETIC_DISCLOSURE_CANARY"}, ["SYNTHETIC_DISCLOSURE_CANARY"])
        with self.assertRaises(drb.ContentLeak):
            drb.assert_content_free({"dsn": "postgresql://user@host/db"}, [])

    def test_drain_timeout_fails_and_requeues_stranded_turns_from_checkpoint(self):
        clock = FakeClock()
        adapter = drb.SyntheticDeployAdapter(turn_durations_seconds=[1200, 1800])
        report = drb.run_deploy_rollback(
            drb.DeployConfig(environment="staging"), adapter=adapter, clock=clock, sleep=clock.sleep
        )
        self.assertEqual(report["status"], "failed")
        checks = {check["name"]: check for check in report["checks"]}
        self.assertEqual(checks["drain_within_15_minutes"]["status"], "failed")
        self.assertEqual(checks["drain_within_15_minutes"]["drainSeconds"], 900)
        self.assertEqual(checks["stranded_turns_requeued_from_checkpoint"]["status"], "passed")
        self.assertEqual(checks["stranded_turns_requeued_from_checkpoint"]["requeuedCount"], 2)
        self.assertEqual(len(adapter.requeued), 2)
        self.assertEqual(len(adapter.requeued), 2)
        with self.assertRaises(drb.DeployRunbookError):
            drb.run_deploy_rollback(drb.DeployConfig(drain_limit_seconds=901), adapter=adapter, clock=clock, sleep=clock.sleep)

    def test_failed_release_verification_blocks_runbook_and_cli_local_passes(self):
        clock = FakeClock()
        adapter = drb.SyntheticDeployAdapter(turn_durations_seconds=[30], verify_failures={"synthetic-next"})
        report = drb.run_deploy_rollback(drb.DeployConfig(environment="staging"), adapter=adapter, clock=clock, sleep=clock.sleep)
        self.assertEqual(report["status"], "failed")
        checks = {check["name"]: check for check in report["checks"]}
        self.assertEqual(checks["new_release_verified"]["status"], "failed")
        self.assertEqual(checks["rollback_previous_release_verified"]["status"], "passed")
        cli = subprocess.run(
            [sys.executable, str(ROOT / "scripts/runbook_deploy_rollback.py"), "--mode", "local"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(cli.returncode, 0, cli.stderr)
        parsed = json.loads(cli.stdout)
        self.assertEqual(parsed["status"], "passed")
        self.assertNotIn("postgresql://", cli.stdout)


class HostedReleaseCheckTests(unittest.TestCase):
    def staging_transport(self, *, variants: dict[str, str] | None = None):
        variants = variants or {}
        canary = hrc.DEFAULT_DISCLOSURE_CANARY

        def handler(request: httpx.Request) -> httpx.Response:
            path = urlsplit(str(request.url)).path
            if path == "/health":
                return httpx.Response(200, json={"status": "ok"})
            if path == "/_synthetic/zdr/catalog":
                headers = {
                    "x-vercel-ai-gateway-zdr": "standard-audited",
                    "x-vercel-ai-gateway-region": "us",
                }
                if variants.get("zdr_headers") == "missing":
                    headers = {"x-vercel-ai-gateway-region": "us"}
                models = [
                    {"id": "gpt-6.1-sol", "has_zdr": True, "provider": "openai", "inference_region": "us"},
                    {"id": "claude-opus-5.6", "has_zdr": False, "provider": "anthropic", "inference_region": "us"},
                ]
                if variants.get("zdr_headers") == "no_blocked":
                    models = [models[0]]
                return httpx.Response(200, json={"data": models}, headers=headers)
            if path == "/_synthetic/zdr/chat":
                return httpx.Response(200, json={"has_zdr": True, "inference_region": "us"})
            if path == "/api/synthetic/context":
                auth = request.headers.get("authorization", "")
                if auth == f"Bearer {hrc.DEFAULT_TOKENS['unverified']}":
                    return httpx.Response(403, json={"error": "email_unverified"})
                if auth == f"Bearer {hrc.DEFAULT_TOKENS['ownerA']}":
                    return httpx.Response(200, json={"tenant": "tenant-a"})
                if auth == f"Bearer {hrc.DEFAULT_TOKENS['ownerB']}":
                    return httpx.Response(200, json={"tenant": "tenant-b"})
                return httpx.Response(401, json={"error": "unauthenticated"})
            if path.startswith("/api/synthetic/matters/"):
                auth = request.headers.get("authorization", "")
                matter = path.rsplit("/", 1)[-1]
                if matter == "walled-matter":
                    return httpx.Response(404, json={"error": "matter_not_found"})
                if matter == "matter-a" and auth == f"Bearer {hrc.DEFAULT_TOKENS['ownerA']}":
                    return httpx.Response(200, json={"matterRef": "abc"})
                return httpx.Response(404, json={"error": "matter_not_found"})
            if path == "/api/synthetic/download":
                auth = request.headers.get("authorization", "")
                if auth not in (f"Bearer {hrc.DEFAULT_TOKENS['ownerA']}", f"Bearer {hrc.DEFAULT_TOKENS['ownerB']}"):
                    return httpx.Response(401, json={"error": "unauthenticated"}, headers={"cache-control": "private, no-store"})
                headers = {
                    "cache-control": "private, no-store",
                    "content-disposition": 'attachment; filename="synthetic-package.docx"',
                    "x-content-type-options": "nosniff",
                }
                if variants.get("download") == "public":
                    headers["cache-control"] = "public, max-age=60"
                body = b"SYNTHETIC-DOWNLOAD"
                headers["content-length"] = str(len(body))
                return httpx.Response(200, content=body, headers=headers)
            if path == "/_synthetic/worker-drill":
                return httpx.Response(
                    200,
                    json={
                        "sigkillRestartResumed": variants.get("worker") != "fail",
                        "deployDrainResumed": variants.get("drain") != "slow",
                        "checkpointIds": ["slot-1", "slot-2", "slot-1", "slot-2"],
                        "regeneratedAccepted": 0,
                        "drainSeconds": 901 if variants.get("drain") == "slow" else 45,
                    },
                )
            if path == "/_synthetic/alerts":
                if variants.get("alert") == "fail":
                    return httpx.Response(500, json={"error": "delivery_failed"})
                return httpx.Response(202, json={"delivered": True, "receiptId": "synthetic-receipt-1", "contentFree": True})
            if path == "/_synthetic/alerts/last":
                if variants.get("alert") == "fail":
                    return httpx.Response(404, json={"error": "no_alert"})
                return httpx.Response(202, json={"delivered": True, "contentFree": True, "alertCode": "synthetic_release_check_alert"})
            if path == "/_synthetic/telemetry/probe":
                logs = [{"event": "synthetic.telemetry_probe", "count": 1}]
                if variants.get("telemetry") == "leak":
                    logs = [{"event": "synthetic.telemetry_probe", "content": canary}]
                return httpx.Response(
                    200,
                    json={
                        "telemetryLogs": logs,
                        "statementLogs": [
                            {
                                "query": "INSERT INTO patent.synthetic_probe (probe_key, probe_value) VALUES (%s, %s)",
                                "parameterized": True,
                                "parameterCount": 2,
                            }
                        ],
                        "contentFree": variants.get("telemetry") != "leak",
                    },
                )
            return httpx.Response(404, json={"error": "not_found"})

        return httpx.MockTransport(handler)

    def check_map(self, report):
        return {check["name"]: check for check in report["checks"]}

    def test_local_target_runs_real_http_and_real_sigkill_worker_resume_probe(self):
        config = hrc.ReleaseCheckConfig(
            target="local",
            environment="local",
            forbidden_terms=["SYNTHETIC_DISCLOSURE_CANARY_EXTRA"],
        )
        report = hrc.run_hosted_release_check(config, clock=FakeClock())
        self.assertEqual(report["status"], "passed", report)
        checks = self.check_map(report)
        for name in (
            "target_health",
            "us_audited_zdr_headers",
            "has_zdr_false_rejected_before_send",
            "zdr_allowed_request_envelope",
            "blocked_model_never_requested",
            "workos_unauthenticated_denied",
            "workos_unverified_denied",
            "workos_verified_contexts",
            "cross_tenant_boundary",
            "ethical_wall_boundary",
            "worker_sigkill_restart_resume",
            "deploy_drain_resume",
            "private_download_requires_auth",
            "private_non_cacheable_download_headers",
            "alert_delivery",
            "content_free_telemetry_and_pgaudit",
        ):
            self.assertIn(name, checks)
            self.assertEqual(checks[name]["status"], "passed", name)
        blob = json.dumps(report)
        for forbidden in (
            hrc.DEFAULT_DISCLOSURE_CANARY,
            hrc.DEFAULT_TOKENS["ownerA"],
            "http://127.0.0.1",
            "SYNTHETIC-FILING-PACKAGE",
        ):
            self.assertNotIn(forbidden, blob)
        self.assertEqual(report["startedAt"], FIXED_NOW.isoformat())

    def test_staging_target_is_configurable_and_negative_checks_fail_closed(self):
        config = hrc.ReleaseCheckConfig(
            target="staging",
            base_url="https://staging.patent-studio.example",
            gateway_base_url="https://gateway.staging.patent-studio.example",
            environment="staging",
            forbidden_terms=["SYNTHETIC_DISCLOSURE_CANARY_EXTRA"],
        )
        ok = hrc.run_hosted_release_check(config, transport=self.staging_transport(), clock=FakeClock())
        self.assertEqual(ok["status"], "passed", ok)
        for variant, expected_failed in (
            ({"zdr_headers": "missing"}, "us_audited_zdr_headers"),
            ({"zdr_headers": "no_blocked"}, "has_zdr_false_rejected_before_send"),
            ({"download": "public"}, "private_non_cacheable_download_headers"),
            ({"alert": "fail"}, "alert_delivery"),
            ({"worker": "fail"}, "worker_sigkill_restart_resume"),
            ({"drain": "slow"}, "deploy_drain_resume"),
            ({"telemetry": "leak"}, "content_free_telemetry_and_pgaudit"),
        ):
            with self.subTest(variant=variant):
                failed = hrc.run_hosted_release_check(
                    config,
                    transport=self.staging_transport(variants=variant),
                    clock=FakeClock(),
                )
                self.assertEqual(failed["status"], "failed")
                checks = self.check_map(failed)
                self.assertEqual(checks[expected_failed]["status"], "failed")
                blob = json.dumps(failed)
                self.assertNotIn(hrc.DEFAULT_DISCLOSURE_CANARY, blob)
                self.assertNotIn("staging.patent-studio.example", blob)
                self.assertNotIn(hrc.DEFAULT_TOKENS["ownerA"], blob)

    def test_config_validation_and_synthetic_only_cli(self):
        with self.assertRaises(hrc.ReleaseCheckError):
            hrc.validate_release_config(hrc.ReleaseCheckConfig(target="local", synthetic_only=False))
        with self.assertRaises(hrc.ReleaseCheckError):
            hrc.validate_release_config(hrc.ReleaseCheckConfig(target="hosted", base_url="http://insecure.example"))
        with self.assertRaises(hrc.ReleaseCheckError):
            hrc.validate_release_config(hrc.ReleaseCheckConfig(target="staging"))
        cli = subprocess.run(
            [sys.executable, str(ROOT / "scripts/hosted_release_check.py"), "--target", "fixture"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(cli.returncode, 0, cli.stderr)
        parsed = json.loads(cli.stdout)
        self.assertEqual(parsed["status"], "passed")
        self.assertEqual(parsed["evidenceKind"], "isolated_fixture_simulation")
        self.assertNotIn(hrc.DEFAULT_DISCLOSURE_CANARY, cli.stdout)
        refused = subprocess.run(
            [sys.executable, str(ROOT / "scripts/hosted_release_check.py"), "--synthetic-only", "false"],
            capture_output=True,
            text=True,
        )
        self.assertEqual(refused.returncode, 2)
        self.assertIn("real_data_forbidden", refused.stderr)
        with self.assertRaises(hrc.ContentLeak):
            hrc.assert_content_free({"leaked": hrc.DEFAULT_DISCLOSURE_CANARY}, [hrc.DEFAULT_DISCLOSURE_CANARY])
        with self.assertRaises(hrc.ContentLeak):
            hrc.assert_content_free({"dsn": "postgresql://user@host/db"}, [])


if __name__ == "__main__":
    unittest.main()
