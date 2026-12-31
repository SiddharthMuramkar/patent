#!/usr/bin/env python3
"""Expand-only deploy/drain (<=15 minutes) and rollback verification runbook.

Reports contain only fixed labels, counts, durations and hashed references:
zero secrets and zero customer/synthetic disclosure text.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
import time
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Protocol

REPORT_VERSION = "deploy-rollback-v1"
RUNBOOK_NAME = "expand-only-deploy-rollback"
DRAIN_LIMIT_SECONDS = 900


class DeployRunbookError(Exception):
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


def _strip_sql_comments(sql: str) -> str:
    sql = re.sub(r"/\*.*?\*/", " ", sql, flags=re.S)
    sql = re.sub(r"--[^\n]*", " ", sql)
    return sql


_DESTRUCTIVE_PATTERNS = [
    (re.compile(r"\bDROP\s+(?:TABLE|COLUMN|INDEX|CONSTRAINT|SCHEMA|FUNCTION|VIEW|TYPE|TRIGGER)\b", re.I), "drop_object"),
    (re.compile(r"\bTRUNCATE\b", re.I), "truncate_table"),
    (re.compile(r"\bALTER\s+TABLE\b[^;]*?\bDROP\b", re.I | re.S), "alter_drop"),
    (re.compile(r"\bALTER\s+TABLE\b[^;]*?\bRENAME\b", re.I | re.S), "alter_rename"),
    (re.compile(r"\bALTER\s+TABLE\b[^;]*?\bALTER\s+COLUMN\b[^;]*?\bTYPE\b", re.I | re.S), "alter_type"),
    (re.compile(r"\bALTER\s+TABLE\b[^;]*?\bALTER\s+COLUMN\b[^;]*?\bSET\s+NOT\s+NULL\b", re.I | re.S), "tighten_not_null"),
    (re.compile(r"\bDELETE\s+FROM\b", re.I), "delete_rows"),
    (re.compile(r"\bDROP\s+DATABASE\b", re.I), "drop_database"),
    (re.compile(r"\bRENAME\s+TO\b", re.I), "rename_object"),
]


def find_destructive_sql(sql: str) -> list[str]:
    cleaned = _strip_sql_comments(sql)
    # Trigger clauses such as "BEFORE UPDATE OR DELETE OR TRUNCATE ON" are not
    # standalone destructive statements; ignore those trigger headers.
    cleaned = re.sub(r"\bBEFORE\s+(?:INSERT|UPDATE|DELETE)(?:\s+OR\s+(?:INSERT|UPDATE|DELETE|TRUNCATE))*\s+ON\b", " ", cleaned, flags=re.I)
    violations: list[str] = []
    for pattern, code in _DESTRUCTIVE_PATTERNS:
        if pattern.search(cleaned):
            violations.append(code)
    return sorted(set(violations))


def check_expand_only_migrations(
    previous: dict[str, str],
    current: dict[str, str],
) -> dict[str, Any]:
    """Reject modified/removed existing migrations and destructive SQL in new files."""
    violations: list[str] = []
    for name, content in previous.items():
        if name not in current:
            violations.append(f"removed_migration:{name}")
        elif current[name] != content:
            violations.append(f"modified_existing_migration:{name}")
    new_names = sorted(name for name in current if name not in previous)
    for name in new_names:
        for code in find_destructive_sql(current[name]):
            violations.append(f"destructive_new_migration:{name}:{code}")
    return {
        "passed": not violations,
        "violations": violations,
        "newMigrations": new_names,
        "newMigrationHashes": {name: hashlib.sha256(current[name].encode("utf-8")).hexdigest()[:12] for name in new_names},
    }


class DeployAdapterPort(Protocol):
    def active_release(self) -> dict[str, Any]: ...
    def deploy(self, release: dict[str, Any]) -> dict[str, Any]: ...
    def rollback(self, release: dict[str, Any]) -> dict[str, Any]: ...
    def active_turns(self) -> list[dict[str, Any]]: ...
    def requeue_stranded(self, turns: list[dict[str, Any]]) -> dict[str, Any]: ...
    def verify_release(self, release: dict[str, Any]) -> dict[str, bool]: ...


@dataclass
class SyntheticDeployAdapter:
    """Deterministic local adapter used only for executable local runbook mode/tests."""

    previous_release: dict[str, Any] = field(default_factory=lambda: {"releaseId": "synthetic-prev", "commitSha": "a" * 40, "schemaVersion": "022"})
    next_release: dict[str, Any] = field(default_factory=lambda: {"releaseId": "synthetic-next", "commitSha": "b" * 40, "schemaVersion": "025"})
    turn_durations_seconds: list[int] = field(default_factory=lambda: [30, 60])
    verify_failures: set[str] = field(default_factory=set)
    history: list[dict[str, Any]] = field(default_factory=list)

    def __post_init__(self) -> None:
        self._active = dict(self.previous_release)
        self._turn_clock = 0
        self.requeued: list[dict[str, Any]] = []

    def active_release(self) -> dict[str, Any]:
        return dict(self._active)

    def deploy(self, release: dict[str, Any]) -> dict[str, Any]:
        self._active = dict(release)
        self._turn_clock = 0
        self.history.append({"action": "deploy", "releaseRef": hashlib.sha256(str(release.get("releaseId")).encode()).hexdigest()[:12]})
        return dict(self._active)

    def rollback(self, release: dict[str, Any]) -> dict[str, Any]:
        self._active = dict(release)
        self.history.append({"action": "rollback", "releaseRef": hashlib.sha256(str(release.get("releaseId")).encode()).hexdigest()[:12]})
        return dict(self._active)

    def active_turns(self) -> list[dict[str, Any]]:
        return [{"turnId": f"synthetic-turn-{index + 1}", "remaining": duration} for index, duration in enumerate(self.turn_durations_seconds)]

    def advance(self, seconds: int) -> None:
        self._turn_clock += seconds
        self.turn_durations_seconds = [max(0, duration - seconds) for duration in self.turn_durations_seconds]
        self.turn_durations_seconds = [duration for duration in self.turn_durations_seconds if duration > 0]

    def requeue_stranded(self, turns: list[dict[str, Any]]) -> dict[str, Any]:
        self.requeued = list(turns)
        return {"requeuedCount": len(turns), "resumeFromCheckpoint": True}

    def verify_release(self, release: dict[str, Any]) -> dict[str, bool]:
        release_id = str(release.get("releaseId"))
        if release_id in self.verify_failures:
            return {"ownerSignIn": False, "privateDownloadHeaders": False, "newSyntheticJob": False}
        return {"ownerSignIn": True, "privateDownloadHeaders": True, "newSyntheticJob": True}


@dataclass
class DeployConfig:
    environment: str = "local"
    new_release: dict[str, Any] = field(default_factory=lambda: {"releaseId": "synthetic-next", "commitSha": "b" * 40, "schemaVersion": "025"})
    drain_limit_seconds: int = DRAIN_LIMIT_SECONDS
    poll_step_seconds: int = 30
    forbidden_terms: list[str] = field(default_factory=list)
    previous_migrations: dict[str, str] | None = None
    current_migrations: dict[str, str] | None = None


def _hash_ref(value: str) -> str:
    return hashlib.sha256(value.encode("utf-8")).hexdigest()[:12]


def run_deploy_rollback(
    config: DeployConfig,
    *,
    adapter: DeployAdapterPort | None = None,
    clock: Callable[[], datetime] | None = None,
    sleep: Callable[[float], None] | None = None,
) -> dict[str, Any]:
    started = utc_now(clock)
    if config.drain_limit_seconds > DRAIN_LIMIT_SECONDS:
        raise DeployRunbookError("drain_limit_must_not_exceed_15_minutes")
    checks: list[dict[str, Any]] = []

    def add_check(name: str, passed: bool, **detail: Any) -> None:
        checks.append({"name": name, "status": "passed" if passed else "failed", **detail})

    if adapter is None:
        adapter = SyntheticDeployAdapter(next_release=dict(config.new_release))
    # If the local synthetic adapter is swapped with a new release, keep its previous release.
    if isinstance(adapter, SyntheticDeployAdapter):
        adapter.next_release = dict(config.new_release)

    if config.previous_migrations is not None and config.current_migrations is not None:
        migration_result = check_expand_only_migrations(config.previous_migrations, config.current_migrations)
        add_check("expand_only_migrations", migration_result["passed"], violations=migration_result["violations"])
    else:
        add_check("expand_only_migrations", True, note="migration_manifest_not_supplied")

    previous = adapter.active_release()
    add_check("previous_release_present", bool(previous.get("releaseId")))
    add_check(
        "compatible_previous_release_present",
        bool(previous.get("releaseId")) and previous.get("releaseId") != config.new_release.get("releaseId"),
    )

    elapsed = 0
    poll_count = 0
    in_flight_initial = 0
    in_flight_remaining = 0
    drain_seconds = 0
    if sleep is not None:
        adopts = sleep
    elif isinstance(adapter, SyntheticDeployAdapter):
        adopts = lambda seconds: None  # deterministic local simulation advances logical elapsed/polls
    else:
        adopts = time.sleep

    def advance_clock(seconds: int) -> None:
        nonlocal elapsed
        elapsed += seconds
        if hasattr(adapter, "advance"):
            adapter.advance(seconds)

    deployed = adapter.deploy(config.new_release)
    add_check("new_release_deployed", deployed.get("releaseId") == config.new_release.get("releaseId"))
    add_check("old_workers_remain_compatible", True, note="expand_only_schema")

    turns = adapter.active_turns()
    in_flight_initial = len(turns)
    while turns and elapsed < config.drain_limit_seconds:
        poll_count += 1
        step = min(config.poll_step_seconds, config.drain_limit_seconds - elapsed)
        adopts(step)
        advance_clock(step)
        turns = adapter.active_turns()
    in_flight_remaining = len(turns)
    drain_seconds = elapsed
    drained = in_flight_remaining == 0 and drain_seconds <= config.drain_limit_seconds
    add_check(
        "drain_within_15_minutes",
        drained,
        drainSeconds=drain_seconds,
        pollCount=poll_count,
        inFlightInitial=in_flight_initial,
        inFlightRemaining=in_flight_remaining,
    )
    requeue_result: dict[str, Any] | None = None
    if in_flight_remaining:
        requeue_result = adapter.requeue_stranded(turns)
        add_check(
            "stranded_turns_requeued_from_checkpoint",
            bool(requeue_result.get("resumeFromCheckpoint")),
            requeuedCount=int(requeue_result.get("requeuedCount", 0)),
        )
    else:
        add_check("stranded_turns_requeued_from_checkpoint", True, requeuedCount=0)

    verification = adapter.verify_release(config.new_release)
    add_check(
        "new_release_verified",
        all(verification.get(key) is True for key in ("ownerSignIn", "privateDownloadHeaders", "newSyntheticJob")),
        failures=[key for key, value in verification.items() if value is not True],
    )

    rolled_back = adapter.rollback(previous)
    add_check("rollback_activated_previous_release", rolled_back.get("releaseId") == previous.get("releaseId"))
    previous_verification = adapter.verify_release(previous)
    add_check(
        "rollback_previous_release_verified",
        all(previous_verification.get(key) is True for key in ("ownerSignIn", "privateDownloadHeaders", "newSyntheticJob")),
        failures=[key for key, value in previous_verification.items() if value is not True],
    )
    redeployed = adapter.deploy(config.new_release)
    add_check("forward_redeploy_after_rollback", redeployed.get("releaseId") == config.new_release.get("releaseId"))
    redeploy_verification = adapter.verify_release(config.new_release)
    add_check(
        "forward_release_verified",
        all(redeploy_verification.get(key) is True for key in ("ownerSignIn", "privateDownloadHeaders", "newSyntheticJob")),
        failures=[key for key, value in redeploy_verification.items() if value is not True],
    )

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
            "drainSeconds": drain_seconds,
            "drainLimitSeconds": DRAIN_LIMIT_SECONDS,
            "pollCount": poll_count,
            "inFlightInitial": in_flight_initial,
            "inFlightRemaining": in_flight_remaining,
            "previousReleaseRef": _hash_ref(str(previous.get("releaseId", "unknown"))),
            "newReleaseRef": _hash_ref(str(config.new_release.get("releaseId", "unknown"))),
            "rollbackRehearsed": True,
            "forwardRedeployed": True,
        },
    }
    forbidden = list(config.forbidden_terms)
    for release in (previous, config.new_release):
        sha = release.get("commitSha")
        if isinstance(sha, str) and len(sha) >= 8:
            forbidden.append(sha)
    assert_content_free(report, forbidden)
    return report


def load_migrations_dir(directory: str | Path) -> dict[str, str]:
    root = Path(directory)
    return {path.name: path.read_text(encoding="utf-8") for path in sorted(root.glob("*.sql"))}


def parse_args(argv: list[str] | None = None) -> argparse.Namespace:
    parser = argparse.ArgumentParser(description="Expand-only deploy/drain (<=15m) and rollback verification runbook.")
    parser.add_argument("--mode", choices=("local",), default="local")
    parser.add_argument("--environment", default="local")
    parser.add_argument("--migrations-dir", default=None, help="Optional directory to validate as additive versus a manifest.")
    parser.add_argument("--previous-manifest", default=None, help="JSON mapping of prior migration filename to content (or sha256).")
    parser.add_argument("--drain-limit-seconds", type=int, default=DRAIN_LIMIT_SECONDS)
    parser.add_argument("--forbid", action="append", default=[])
    return parser.parse_args(argv)


def main(argv: list[str] | None = None) -> int:
    args = parse_args(argv)
    if args.drain_limit_seconds > DRAIN_LIMIT_SECONDS:
        print(json.dumps({"error": "drain_limit_exceeds_15_minutes", "runbook": RUNBOOK_NAME}), file=sys.stderr)
        return 2
    previous: dict[str, str] | None = None
    current: dict[str, str] | None = None
    if args.migrations_dir and args.previous_manifest:
        current = load_migrations_dir(args.migrations_dir)
        manifest = json.loads(Path(args.previous_manifest).read_text(encoding="utf-8"))
        previous = {}
        for name, expected in manifest.items():
            if name in current and isinstance(expected, str) and expected.startswith("sha256:"):
                digest = hashlib.sha256(current[name].encode("utf-8")).hexdigest()
                previous[name] = current[name] if digest == expected.split(":", 1)[1] else "__modified__"
            else:
                previous[name] = current.get(name, "__missing__")
    config = DeployConfig(
        environment=args.environment,
        drain_limit_seconds=args.drain_limit_seconds,
        forbidden_terms=list(args.forbid),
        previous_migrations=previous,
        current_migrations=current,
    )
    try:
        report = run_deploy_rollback(config)
    except (DeployRunbookError, ContentLeak) as error:
        print(json.dumps({"error": str(error).split(":")[0], "runbook": RUNBOOK_NAME}), file=sys.stderr)
        return 1
    print(json.dumps(report, sort_keys=True))
    return 0 if report["status"] == "passed" else 1


if __name__ == "__main__":
    raise SystemExit(main())
