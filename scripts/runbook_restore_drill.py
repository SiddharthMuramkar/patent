#!/usr/bin/env python3
"""Tested Neon isolated branch backup/restore drill with a content-free report.

Never prints secrets, connection strings, branch IDs, or synthetic disclosure
text. All outer I/O (Neon HTTP API, Postgres verifier, clock) is injectable.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import sys
from dataclasses import dataclass, field
from datetime import datetime, timezone
from typing import Any, Callable, Protocol
from urllib.parse import urlsplit, urlunsplit

import httpx

REPORT_VERSION = "restore-drill-v1"
RUNBOOK_NAME = "neon-restore-drill"


class RestoreDrillError(Exception):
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
    for marker in ("postgresql://", "postgres://", "neon_api_key", "authorization: bearer", "password="):
        if marker in lowered:
            raise ContentLeak(f"secret_marker_in_report:{marker}")


def collect_forbidden(config: "RestoreConfig") -> list[str]:
    forbidden = list(config.forbidden_terms)
    if config.api_key:
        forbidden.append(config.api_key)
    for value in (config.source_dsn, config.project_id, config.parent_branch_id):
        if value:
            forbidden.append(value)
    if config.source_dsn:
        parsed = urlsplit(config.source_dsn)
        if parsed.password:
            forbidden.append(parsed.password)
    return [term for term in forbidden if term and len(term) >= 4]


def _redact_dsn(dsn: str | None) -> str:
    return "configured" if dsn else "missing"


class NeonClientPort(Protocol):
    def create_branch(self, project_id: str, parent_branch_id: str, restore_point: str) -> str: ...
    def create_endpoint(self, project_id: str, branch_id: str, role_name: str, database_name: str) -> str: ...
    def delete_branch(self, project_id: str, branch_id: str) -> bool: ...


class NeonBranchClient:
    """Small Neon API v2 client. Point-in-time branch body is explicit and injectable."""

    def __init__(
        self,
        api_key: str,
        *,
        base_url: str = "https://console.neon.tech/api/v2",
        transport: httpx.BaseTransport | None = None,
        timeout: float = 30.0,
    ) -> None:
        self.api_key = api_key
        self.base_url = base_url.rstrip("/")
        self.transport = transport
        self.timeout = timeout

    def _client(self) -> httpx.Client:
        headers = {"Authorization": f"Bearer {self.api_key}", "Accept": "application/json"}
        if self.transport is not None:
            return httpx.Client(transport=self.transport, headers=headers, timeout=self.timeout, follow_redirects=False)
        return httpx.Client(headers=headers, timeout=self.timeout, follow_redirects=False)

    def create_branch(self, project_id: str, parent_branch_id: str, restore_point: str) -> str:
        with self._client() as client:
            response = client.post(
                f"{self.base_url}/projects/{project_id}/branches",
                json={
                    "branch": {
                        "parent_id": parent_branch_id,
                        "parent_timestamp": restore_point,
                    }
                },
            )
            if response.status_code not in (200, 201):
                raise RestoreDrillError(f"neon_branch_create_failed:{response.status_code}")
            payload = response.json()
            branch_id = payload.get("branch", {}).get("id")
            if not isinstance(branch_id, str) or not branch_id:
                raise RestoreDrillError("neon_branch_create_missing_id")
            return branch_id

    def create_endpoint(self, project_id: str, branch_id: str, role_name: str, database_name: str) -> str:
        with self._client() as client:
            response = client.post(
                f"{self.base_url}/projects/{project_id}/endpoints",
                json={"endpoint": {"branch_id": branch_id, "type": "read_write"}},
            )
            if response.status_code not in (200, 201):
                raise RestoreDrillError(f"neon_endpoint_create_failed:{response.status_code}")
            payload = response.json()
            endpoint = payload.get("endpoint", {})
            if isinstance(endpoint.get("connection_uri"), str) and endpoint["connection_uri"]:
                return endpoint["connection_uri"]
            endpoint_id = endpoint.get("id")
            if not isinstance(endpoint_id, str):
                raise RestoreDrillError("neon_endpoint_missing_id")
            uri_response = client.get(
                f"{self.base_url}/projects/{project_id}/connection_uri",
                params={
                    "branch_id": branch_id,
                    "endpoint_id": endpoint_id,
                    "role_name": role_name,
                    "database_name": database_name,
                    "pooled": "false",
                },
            )
            if uri_response.status_code != 200:
                raise RestoreDrillError(f"neon_connection_uri_failed:{uri_response.status_code}")
            uri = uri_response.json().get("uri")
            if not isinstance(uri, str) or not uri:
                raise RestoreDrillError("neon_connection_uri_missing")
            return uri

    def delete_branch(self, project_id: str, branch_id: str) -> bool:
        with self._client() as client:
            response = client.delete(f"{self.base_url}/projects/{project_id}/branches/{branch_id}")
            return response.status_code in (200, 202, 204, 404)


class RestoreVerifierPort(Protocol):
    def pre_backup_state(self, dsn: str, canary_a_fingerprint: str) -> dict[str, Any]: ...
    def verify_branch(
        self,
        dsn: str,
        *,
        expected_a_hash: str,
        canary_b_fingerprint: str,
    ) -> dict[str, Any]: ...


class PsycopgRestoreVerifier:
    """Verifies synthetic canaries and restricted runtime role boundaries on a branch."""

    def __init__(self, *, canary_a_fingerprint: str, canary_b_fingerprint: str) -> None:
        self.canary_a_fingerprint = canary_a_fingerprint
        self.canary_b_fingerprint = canary_b_fingerprint

    @staticmethod
    def _canonical_hash(value: Any) -> str:
        return hashlib.sha256(
            json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
        ).hexdigest()

    def _connect(self, dsn: str):
        import psycopg  # local import keeps pure helpers importable without a DB
        from psycopg.rows import dict_row

        return psycopg.connect(dsn, autocommit=True, row_factory=dict_row)

    def pre_backup_state(self, dsn: str, canary_a_fingerprint: str) -> dict[str, Any]:
        with self._connect(dsn) as conn:
            row = conn.execute(
                "SELECT intake FROM patent.revisions WHERE versions->>'restoreCanaryKey' = %s",
                (canary_a_fingerprint,),
            ).fetchone()
            if row is None:
                return {"canaryPresent": False, "canarySha256": None}
            return {"canaryPresent": True, "canarySha256": self._canonical_hash(row["intake"])}

    def verify_branch(
        self,
        dsn: str,
        *,
        expected_a_hash: str,
        canary_b_fingerprint: str,
    ) -> dict[str, Any]:
        with self._connect(dsn) as conn:
            a_row = conn.execute(
                "SELECT intake FROM patent.revisions WHERE versions->>'restoreCanaryKey' = %s",
                (self.canary_a_fingerprint,),
            ).fetchone()
            b_row = conn.execute(
                "SELECT 1 AS present FROM patent.revisions WHERE versions->>'restoreCanaryKey' = %s",
                (canary_b_fingerprint,),
            ).fetchone()
            role_row = conn.execute(
                """
                SELECT current_user AS role,
                       COALESCE((SELECT rolbypassrls FROM pg_roles WHERE rolname = current_user), true) AS bypass_rls,
                       has_database_privilege(current_database(), 'CREATE') AS can_create,
                       has_table_privilege('patent.revisions', 'DELETE') AS can_delete_revisions,
                       has_any_column_privilege('patent.revisions', 'UPDATE') AS can_update_revisions
                  FROM (SELECT 1) AS one
                """
            ).fetchone()
        a_hash = self._canonical_hash(a_row["intake"]) if a_row is not None else None
        role_ok = bool(
            role_row
            and role_row["role"] in ("patent_web", "patent_worker", "dbos_worker", "search_worker", "drafting_worker")
            and role_row["bypass_rls"] is False
            and role_row["can_create"] is False
            and role_row["can_delete_revisions"] is False
            and role_row["can_update_revisions"] is False
        )
        return {
            "canaryAPresent": a_row is not None,
            "canaryAHashMatches": a_hash == expected_a_hash,
            "canaryBAbsent": b_row is None,
            "roleBoundariesEnforced": role_ok,
            "restoredArtifactSha256": a_hash,
            "role": role_row["role"] if role_row else None,
        }


@dataclass
class RestoreConfig:
    project_id: str
    parent_branch_id: str
    restore_point: str
    source_dsn: str
    canary_a_fingerprint: str
    canary_b_fingerprint: str
    role_name: str = "patent_worker"
    database_name: str = "neondb"
    environment: str = "staging"
    api_key: str | None = None
    neon_base_url: str = "https://console.neon.tech/api/v2"
    forbidden_terms: list[str] = field(default_factory=list)


def _hash_ref(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:12]


def run_restore_drill(
    config: RestoreConfig,
    *,
    neon_client: NeonClientPort | None = None,
    verifier: RestoreVerifierPort | None = None,
    transport: httpx.BaseTransport | None = None,
    clock: Callable[[], datetime] | None = None,
) -> dict[str, Any]:
    started = utc_now(clock)
    checks: list[dict[str, Any]] = []

    def add_check(name: str, passed: bool, detail: str | None = None) -> None:
        checks.append({"name": name, "status": "passed" if passed else "failed", **({"code": detail} if detail else {})})

    api_key = config.api_key or os.environ.get("NEON_API_KEY")
    if neon_client is None:
        if not api_key:
            raise RestoreDrillError("neon_api_key_required")
        neon_client = NeonBranchClient(api_key, base_url=config.neon_base_url, transport=transport)
    if verifier is None:
        verifier = PsycopgRestoreVerifier(
            canary_a_fingerprint=config.canary_a_fingerprint,
            canary_b_fingerprint=config.canary_b_fingerprint,
        )

    branch_id: str | None = None
    verifier_result: dict[str, Any] | None = None
    try:
        source_state = verifier.pre_backup_state(config.source_dsn, config.canary_a_fingerprint)
        add_check("source_canary_present", bool(source_state.get("canaryPresent")))
        add_check("source_canary_hash_recorded", isinstance(source_state.get("canarySha256"), str))
        expected_hash = str(source_state.get("canarySha256") or "")
        try:
            branch_id = neon_client.create_branch(config.project_id, config.parent_branch_id, config.restore_point)
            add_check("isolated_branch_created", bool(branch_id))
            branch_dsn = neon_client.create_endpoint(
                config.project_id, branch_id, config.role_name, config.database_name
            )
            add_check("branch_endpoint_created", bool(branch_dsn))
        except RestoreDrillError as error:
            add_check("isolated_branch_created", False, error.code)
            branch_dsn = ""
        if branch_dsn and expected_hash:
            verifier_result = verifier.verify_branch(
                branch_dsn,
                expected_a_hash=expected_hash,
                canary_b_fingerprint=config.canary_b_fingerprint,
            )
            add_check("restored_canary_a_present", bool(verifier_result.get("canaryAPresent")))
            add_check("restored_canary_a_hash_matches", bool(verifier_result.get("canaryAHashMatches")))
            add_check("restored_canary_b_absent", bool(verifier_result.get("canaryBAbsent")))
            add_check("runtime_role_boundaries", bool(verifier_result.get("roleBoundariesEnforced")))
            add_check(
                "restored_artifact_hash_compared",
                verifier_result.get("restoredArtifactSha256") == expected_hash,
            )
        else:
            add_check("restored_canary_a_present", False, "branch_unavailable")
    finally:
        if branch_id is not None:
            try:
                deleted = neon_client.delete_branch(config.project_id, branch_id)
            except Exception:
                deleted = False
            add_check("isolated_branch_deleted", bool(deleted))
        else:
            add_check("isolated_branch_deleted", True, "no_branch_created")

    finished = utc_now(clock)
    passed = all(check["status"] == "passed" for check in checks)
    report: dict[str, Any] = {
        "runbook": RUNBOOK_NAME,
        "version": REPORT_VERSION,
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
            "branchRef": _hash_ref(branch_id) if branch_id else None,
            "restoredArtifactHashMatched": bool(
                verifier_result and verifier_result.get("restoredArtifactSha256") and verifier_result.get("canaryAHashMatches")
            ),
        },
    }
    forbidden = collect_forbidden(config)
    assert_content_free(report, forbidden)
    return report


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Neon isolated branch backup/restore verification drill (synthetic only).")
    parser.add_argument("--project-id", required=True)
    parser.add_argument("--parent-branch-id", required=True)
    parser.add_argument("--restore-point", required=True, help="UTC ISO-8601 point in time for the isolated branch.")
    parser.add_argument("--source-dsn", default=os.environ.get("PATENT_SOURCE_DATABASE_URL", ""))
    parser.add_argument("--canary-a-fingerprint", required=True, help="Synthetic revision fingerprint present at the restore point.")
    parser.add_argument("--canary-b-fingerprint", required=True, help="Synthetic revision fingerprint created after the restore point.")
    parser.add_argument("--role-name", default="patent_worker")
    parser.add_argument("--database-name", default="neondb")
    parser.add_argument("--environment", default="staging")
    parser.add_argument("--neon-base-url", default=os.environ.get("NEON_API_BASE_URL", "https://console.neon.tech/api/v2"))
    parser.add_argument("--forbid", action="append", default=[], help="Extra disclosure canary that must never appear in the report.")
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    api_key = os.environ.get("NEON_API_KEY")
    if not api_key:
        print(json.dumps({"error": "neon_api_key_required", "runbook": RUNBOOK_NAME}), file=sys.stderr)
        return 2
    config = RestoreConfig(
        project_id=args.project_id,
        parent_branch_id=args.parent_branch_id,
        restore_point=args.restore_point,
        source_dsn=args.source_dsn,
        canary_a_fingerprint=args.canary_a_fingerprint,
        canary_b_fingerprint=args.canary_b_fingerprint,
        role_name=args.role_name,
        database_name=args.database_name,
        environment=args.environment,
        api_key=api_key,
        neon_base_url=args.neon_base_url,
        forbidden_terms=list(args.forbid),
    )
    try:
        report = run_restore_drill(config)
    except (RestoreDrillError, ContentLeak) as error:
        print(json.dumps({"error": str(error).split(":")[0], "runbook": RUNBOOK_NAME}), file=sys.stderr)
        return 1
    assert_report = report
    del assert_report
    print(json.dumps(report, sort_keys=True))
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
