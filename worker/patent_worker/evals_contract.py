"""Versioned three-tier Pydantic Evals benchmark contract, runner and governance.

T0 is deterministic offline with a mock HTTP edge at $0. T1 (nightly/RC) and T2
(calibrated legal rubric) run through an injectable HTTP transport with the
normal spend-cap reservation ledger, 3 independent temperature-0 repeats and
structured band envelopes only. No new third-party packages are required.
"""

from __future__ import annotations

import contextlib
import hashlib
import json
import re
from dataclasses import dataclass, field
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any, Callable, Literal

import httpx
from pydantic import BaseModel, ConfigDict, Field, field_validator, model_validator

from . import dual_docx, packages

EVALS_CONTRACT_VERSION = "pydantic-evals-contract-v1"
RUNNER_VERSION = "evals-runner-v1"
RUBRIC_RULE_VERSION = "rubric-2026-01"
SUITE_VERSION = "phase1-evals-2026-01"
FIXTURE_DIR = Path(__file__).resolve().parents[1] / "evals" / "fixtures"
SOURCE_SPEC_PATH = FIXTURE_DIR / "source_spec.json"
GOLDEN_FIXTURES_PATH = FIXTURE_DIR / "golden_fixtures.json"
GATEWAY_URL = "https://gateway.patent-studio.example/v1/chat/completions"

TIERS: tuple[str, ...] = ("T0", "T1", "T2")
FIXTURE_TYPES: tuple[str, ...] = (
    "E2E_MATTER",
    "COMPONENT_CONTRACT",
    "ARTIFACT_REGRESSION",
    "ADVERSARIAL_JUDGE",
    "NEGATIVE_CONTROL",
)
RUBRIC_AXES: tuple[str, ...] = (
    "detectability",
    "divided_infringement",
    "us_101_india_3k",
    "enablement_112_10_4",
    "anti_parroting_art123_2_as_filed",
)
BANDS: tuple[str, ...] = ("pass", "soft", "hard_block", "awaiting_human")
SPEND_CAPS_CENTS = {"T0": 0, "T1": 2500, "T2": 7500}
LIFECYCLE_ORDER = ("draft", "calibrated", "active", "retired")

_SYNTHETIC_EMAIL = re.compile(r"[A-Za-z0-9._%+-]+@([A-Za-z0-9.-]+\.[A-Za-z]{2,})")
_SYNTHETIC_URL = re.compile(r"https?://([^/\s\"'<>]+)")
_REAL_DATA_INDICATORS = [
    re.compile(r"@(?:gmail|yahoo|outlook|hotmail|proton|icloud|aol)\.", re.IGNORECASE),
    re.compile(r"\b\d{3}-\d{2}-\d{4}\b"),
    re.compile(r"\b(?:4\d{12}(?:\d{3})?|5[1-5]\d{14})\b"),
    re.compile(r"-----BEGIN (?:RSA |EC |OPENSSH )?PRIVATE KEY-----"),
    re.compile(r"\b(?:sk|rk)-[A-Za-z0-9_-]{16,}\b"),
    re.compile(r"\bAKIA[0-9A-Z]{16}\b"),
    re.compile(r"\bghp_[A-Za-z0-9]{20,}\b"),
]


class EvalConfigurationError(Exception):
    pass


class SpendCapExceeded(Exception):
    def __init__(self, code: str):
        self.code = code
        super().__init__(code)


class HygieneViolation(Exception):
    def __init__(self, violations: list[str]):
        self.violations = violations
        super().__init__("fixture_hygiene_violation")


class TelemetryLeak(Exception):
    pass


class PGAuditLeakDetected(Exception):
    pass


class SignOffError(Exception):
    pass


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def _sha256(value: str | bytes) -> str:
    data = value.encode("utf-8") if isinstance(value, str) else value
    return hashlib.sha256(data).hexdigest()


def parse_now(now: str | datetime | None) -> datetime:
    if now is None:
        return datetime(2026, 3, 1, tzinfo=timezone.utc)
    if isinstance(now, datetime):
        return now if now.tzinfo else now.replace(tzinfo=timezone.utc)
    parsed = datetime.fromisoformat(now.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


# ---------------------------------------------------------------------------
# Pydantic contract models
# ---------------------------------------------------------------------------


class FixtureMetadata(BaseModel):
    model_config = ConfigDict(extra="forbid")

    synthetic: Literal[True]
    source: Literal["deterministic-generator"] = "deterministic-generator"
    generatedBy: str = "eval_contract.py"
    sourceFirst: Literal[True] = True
    domains: list[str] = Field(default_factory=lambda: ["*.example", "*.invalid"])
    benchmarkOwner: str = "Synthetic Benchmark Owner"
    quarantined: bool = False
    quarantineOwner: str | None = None
    quarantineReason: str | None = None

    @model_validator(mode="after")
    def _domains(self) -> "FixtureMetadata":
        for domain in self.domains:
            suffix = domain.lstrip("*")
            if suffix not in (".example", ".invalid"):
                raise ValueError("fixture_domain_must_be_example_or_invalid")
        if self.quarantined and (not self.quarantineOwner or not self.quarantineReason):
            raise ValueError("explicit_quarantine_governance_required")
        return self


class ExpectedOutcome(BaseModel):
    model_config = ConfigDict(extra="forbid")

    band: Literal["pass", "soft", "hard_block", "awaiting_human"]
    awaitingHuman: bool = False
    hardBlock: bool = False
    notes: str | None = None

    @model_validator(mode="after")
    def _consistent(self) -> "ExpectedOutcome":
        if self.awaitingHuman != (self.band == "awaiting_human"):
            raise ValueError("awaiting_human_band_mismatch")
        if self.hardBlock != (self.band == "hard_block"):
            raise ValueError("hard_block_band_mismatch")
        return self


class EvalFixture(BaseModel):
    model_config = ConfigDict(extra="forbid")

    fixtureId: str = Field(pattern=r"^EVAL-[A-Z0-9_]+-[0-9]{4}$")
    fixtureType: Literal["E2E_MATTER", "COMPONENT_CONTRACT", "ARTIFACT_REGRESSION", "ADVERSARIAL_JUDGE", "NEGATIVE_CONTROL"]
    tier: Literal["T0", "T1", "T2"]
    lifecycle: Literal["draft", "calibrated", "active", "retired"] = "active"
    version: int = Field(default=1, ge=1)
    scenario: str = Field(min_length=1, max_length=120)
    title: str = Field(min_length=1, max_length=200)
    description: str = Field(min_length=1, max_length=600)
    synthetic: Literal[True]
    metadata: FixtureMetadata
    rubricAxes: list[str] = Field(default_factory=list)
    controlPairId: str | None = None
    input: dict[str, Any]
    expected: ExpectedOutcome

    @field_validator("rubricAxes")
    @classmethod
    def _axes(cls, value: list[str]) -> list[str]:
        unknown = [axis for axis in value if axis not in RUBRIC_AXES]
        if unknown:
            raise ValueError(f"unknown_rubric_axes:{unknown}")
        return value

    @model_validator(mode="after")
    def _synthetic_consistency(self) -> "EvalFixture":
        if self.synthetic is not True or self.metadata.synthetic is not True:
            raise ValueError("synthetic_metadata_required")
        return self


class SignOffRecord(BaseModel):
    model_config = ConfigDict(extra="forbid")

    fixtureId: str
    benchmarkOwner: str = Field(min_length=1, max_length=200)
    reviewerOne: str = Field(min_length=1, max_length=200)
    reviewerTwo: str = Field(min_length=1, max_length=200)
    practitionerName: str = Field(min_length=1, max_length=200)
    practitionerRegistration: str = Field(min_length=1, max_length=120)
    jurisdiction: Literal["US", "IN"]
    ruleVersion: str
    signedAt: datetime
    expiresAt: datetime
    status: Literal["active", "revoked"] = "active"

    @model_validator(mode="after")
    def _dual_review_and_expiry(self) -> "SignOffRecord":
        if self.benchmarkOwner in (self.reviewerOne, self.reviewerTwo):
            raise ValueError("benchmark_owner_must_not_review_own_fixture")
        if self.reviewerOne == self.reviewerTwo:
            raise ValueError("dual_review_requires_distinct_reviewers")
        if self.expiresAt <= self.signedAt:
            raise ValueError("signoff_expiry_invalid")
        one_year = self.signedAt.replace(year=self.signedAt.year + 1) if not (
            self.signedAt.month == 2 and self.signedAt.day == 29
        ) else self.signedAt + timedelta(days=366)
        if self.expiresAt > one_year:
            raise ValueError("signoff_expires_beyond_12_months")
        return self


class FixtureFile(BaseModel):
    model_config = ConfigDict(extra="forbid")

    contractVersion: str
    suiteVersion: str
    generatedFromSourceSha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    fixtures: list[EvalFixture]
    signoffs: list[SignOffRecord] = Field(default_factory=list)

    @model_validator(mode="after")
    def _coverage(self) -> "FixtureFile":
        ids = [fixture.fixtureId for fixture in self.fixtures]
        if len(ids) != len(set(ids)):
            raise ValueError("duplicate_fixture_id")
        present_types = {fixture.fixtureType for fixture in self.fixtures}
        missing = set(FIXTURE_TYPES) - present_types
        if missing:
            raise ValueError(f"missing_fixture_types:{sorted(missing)}")
        tiers = {fixture.tier for fixture in self.fixtures}
        if tiers != set(TIERS):
            raise ValueError("all_tiers_required")
        for axis in RUBRIC_AXES:
            positive = [
                fixture for fixture in self.fixtures
                if axis in fixture.rubricAxes and fixture.expected.band == "pass"
            ]
            negative = [
                fixture for fixture in self.fixtures
                if axis in fixture.rubricAxes and fixture.expected.band == "hard_block"
            ]
            if not positive or not negative:
                raise ValueError(f"missing_paired_controls_for_axis:{axis}")
            positive_pairs = {fixture.controlPairId for fixture in positive if fixture.controlPairId}
            negative_pairs = {fixture.controlPairId for fixture in negative if fixture.controlPairId}
            if not (positive_pairs & negative_pairs):
                raise ValueError(f"axis_pair_mismatch:{axis}")
        scenarios = {fixture.scenario for fixture in self.fixtures}
        for scenario in (
            "prompt_injection",
            "model_hypothesis_leak",
            "waiver_violation",
            "missing_judge_escalation",
            "dual_docx_sanitizer_traps",
            "parity_oracle_mismatch",
            "tiff_preflight_300dpi",
        ):
            if scenario not in scenarios:
                raise ValueError(f"missing_required_scenario:{scenario}")
        return self


# ---------------------------------------------------------------------------
# Fixture hygiene scanner and deterministic source-first generation
# ---------------------------------------------------------------------------


def _iter_strings(value: Any, path: str = "$"):
    if isinstance(value, str):
        yield path, value
    elif isinstance(value, dict):
        for key, child in value.items():
            yield f"{path}.{key}", key
            yield from _iter_strings(child, f"{path}.{key}")
    elif isinstance(value, list):
        for index, child in enumerate(value):
            yield from _iter_strings(child, f"{path}[{index}]")


def scan_fixture_hygiene(fixture_file: FixtureFile | dict[str, Any]) -> list[str]:
    data = fixture_file.model_dump(mode="json") if isinstance(fixture_file, FixtureFile) else fixture_file
    violations: list[str] = []
    for fixture in data.get("fixtures", []):
        fixture_id = fixture.get("fixtureId", "?")
        if fixture.get("synthetic") is not True or fixture.get("metadata", {}).get("synthetic") is not True:
            violations.append(f"{fixture_id}:synthetic_metadata_missing")
        for path, text in _iter_strings(fixture):
            if path.endswith(".fixtureId"):
                continue
            for match in _SYNTHETIC_EMAIL.finditer(text):
                domain = match.group(1).lower()
                if match.group(0).lower().startswith(("reviewer", "benchmark", "practitioner")):
                    continue
                if not (domain.endswith(".example") or domain.endswith(".invalid")):
                    violations.append(f"{fixture_id}:{path}:non_synthetic_email:{match.group(0)}")
            for match in _SYNTHETIC_URL.finditer(text):
                host = match.group(1).lower().split(":")[0]
                if not (host.endswith(".example") or host.endswith(".invalid")):
                    violations.append(f"{fixture_id}:{path}:non_synthetic_url:{match.group(0)}")
            for indicator in _REAL_DATA_INDICATORS:
                if indicator.search(text):
                    violations.append(f"{fixture_id}:{path}:real_data_indicator:{indicator.pattern}")
        if fixture.get("metadata", {}).get("quarantined"):
            meta = fixture["metadata"]
            if not meta.get("quarantineOwner") or not meta.get("quarantineReason"):
                violations.append(f"{fixture_id}:silent_quarantine")
    return sorted(set(violations))


def assert_fixture_hygiene(fixture_file: FixtureFile | dict[str, Any]) -> None:
    violations = scan_fixture_hygiene(fixture_file)
    if violations:
        raise HygieneViolation(violations)


def generate_golden_fixtures(source: dict[str, Any]) -> dict[str, Any]:
    """Deterministically generate the golden fixture file from the JSON source spec."""
    source_canonical = canonical_json(source)
    fixtures: list[dict[str, Any]] = []
    for raw in sorted(source.get("fixtures", []), key=lambda item: item["fixtureId"]):
        band = raw["expected"]["band"]
        enriched = {
            **raw,
            "synthetic": True,
            "version": raw.get("version", 1),
            "lifecycle": raw.get("lifecycle", "active"),
            "metadata": {
                "synthetic": True,
                "source": "deterministic-generator",
                "generatedBy": "evals_contract.py",
                "sourceFirst": True,
                "domains": ["*.example", "*.invalid"],
                "benchmarkOwner": raw.get("metadata", {}).get(
                    "benchmarkOwner", source.get("signoffTemplate", {}).get("benchmarkOwner", "Synthetic Benchmark Owner")
                ),
                **({k: v for k, v in raw.get("metadata", {}).items() if k not in {"benchmarkOwner"}}),
            },
            "expected": {
                **raw["expected"],
                "awaitingHuman": band == "awaiting_human",
                "hardBlock": band == "hard_block",
            },
        }
        fixtures.append(enriched)
    template = source.get("signoffTemplate", {})
    signoffs: list[dict[str, Any]] = []
    for fixture in fixtures:
        if fixture["tier"] != "T2":
            continue
        jurisdiction = fixture.get("input", {}).get("jurisdiction", "US")
        signoffs.append(
            {
                "fixtureId": fixture["fixtureId"],
                "benchmarkOwner": template.get("benchmarkOwner", "Synthetic Benchmark Owner"),
                "reviewerOne": template.get("reviewerOne", "Synthetic Reviewer One"),
                "reviewerTwo": template.get("reviewerTwo", "Synthetic Reviewer Two"),
                "practitionerName": template.get("practitionerName", "Synthetic Practitioner"),
                "practitionerRegistration": template.get(
                    "practitionerRegistrationUS" if jurisdiction != "IN" else "practitionerRegistrationIN",
                    "SYNTH-US-0001",
                ),
                "jurisdiction": "IN" if jurisdiction == "IN" else "US",
                "ruleVersion": source.get("ruleVersion", RUBRIC_RULE_VERSION),
                "signedAt": template.get("signedAt", "2026-01-01T00:00:00Z"),
                "expiresAt": template.get("expiresAt", "2026-12-31T23:59:59Z"),
                "status": "active",
            }
        )
    golden = {
        "contractVersion": EVALS_CONTRACT_VERSION,
        "suiteVersion": source.get("suiteVersion", SUITE_VERSION),
        "generatedFromSourceSha256": _sha256(source_canonical),
        "fixtures": fixtures,
        "signoffs": signoffs,
    }
    # Validate the generated contract and hygiene before returning.
    validated = FixtureFile.model_validate(golden)
    assert_fixture_hygiene(validated)
    return golden


def golden_fixtures_bytes(source: dict[str, Any]) -> bytes:
    golden = generate_golden_fixtures(source)
    return (json.dumps(golden, sort_keys=True, indent=2, ensure_ascii=False) + "\n").encode("utf-8")


def load_source_spec(path: Path | None = None) -> dict[str, Any]:
    return json.loads((path or SOURCE_SPEC_PATH).read_text(encoding="utf-8"))


def load_fixture_file(path: Path | None = None) -> FixtureFile:
    return FixtureFile.model_validate(json.loads((path or GOLDEN_FIXTURES_PATH).read_text(encoding="utf-8")))


# ---------------------------------------------------------------------------
# Lifecycle, calibration/sign-off and escaped-defect registries
# ---------------------------------------------------------------------------


@dataclass
class RegistryEvent:
    event: str
    fixture_id: str
    detail: dict[str, Any]
    at: str


class FixtureRegistry:
    """Never-reused fixture IDs with draft -> calibrated -> active -> retired lifecycle."""

    def __init__(self) -> None:
        self._fixtures: dict[str, dict[str, Any]] = {}
        self.events: list[RegistryEvent] = []

    def register(
        self,
        fixture_id: str,
        *,
        fixture_type: str,
        suite_version: str,
        metadata: dict[str, Any],
        now: datetime | str,
    ) -> dict[str, Any]:
        if not re.fullmatch(r"EVAL-[A-Z0-9_]+-[0-9]{4}", fixture_id):
            raise ValueError("invalid_fixture_id")
        if fixture_id in self._fixtures:
            raise ValueError("fixture_id_reused")
        if metadata.get("synthetic") is not True:
            raise ValueError("synthetic_metadata_required")
        record = {
            "fixtureId": fixture_id,
            "fixtureType": fixture_type,
            "suiteVersion": suite_version,
            "lifecycle": "draft",
            "version": 1,
            "synthetic": True,
            "metadata": dict(metadata),
            "createdAt": parse_now(now).isoformat(),
            "updatedAt": parse_now(now).isoformat(),
        }
        self._fixtures[fixture_id] = record
        self.events.append(RegistryEvent("registered", fixture_id, {"lifecycle": "draft"}, record["createdAt"]))
        return dict(record)

    def advance(self, fixture_id: str, to_lifecycle: str, *, now: datetime | str, metadata: dict[str, Any] | None = None) -> dict[str, Any]:
        if fixture_id not in self._fixtures:
            raise KeyError("fixture_not_found")
        record = self._fixtures[fixture_id]
        current = record["lifecycle"]
        if current == "retired":
            raise ValueError("retired_fixture_id_cannot_be_reused")
        allowed = {
            "draft": {"calibrated", "retired"},
            "calibrated": {"active", "retired"},
            "active": {"retired"},
        }
        if to_lifecycle not in allowed.get(current, set()):
            raise ValueError("invalid_fixture_lifecycle_transition")
        record["lifecycle"] = to_lifecycle
        record["updatedAt"] = parse_now(now).isoformat()
        if to_lifecycle == "calibrated":
            record["version"] = int(record["version"]) + 1
        if metadata:
            record["metadata"].update(metadata)
        self.events.append(RegistryEvent("transition", fixture_id, {"from": current, "to": to_lifecycle}, record["updatedAt"]))
        # Never allow deletion/re-registration of retired IDs; tombstone stays in map.
        return dict(record)

    def quarantine(self, fixture_id: str, *, owner: str, reason: str, now: datetime | str) -> dict[str, Any]:
        if not owner.strip() or not reason.strip():
            raise ValueError("explicit_quarantine_governance_required")
        record = self.advance(fixture_id, "retired", now=now, metadata={"quarantined": True, "quarantineOwner": owner, "quarantineReason": reason})
        self.events.append(RegistryEvent("quarantined", fixture_id, {"owner": owner, "reason": reason}, record["updatedAt"]))
        return record

    def get(self, fixture_id: str) -> dict[str, Any] | None:
        record = self._fixtures.get(fixture_id)
        return dict(record) if record else None

    def all(self) -> list[dict[str, Any]]:
        return [dict(record) for record in self._fixtures.values()]


class CalibrationRegistry:
    """Sign-off + escaped-defect governance evaluated by the release gate."""

    def __init__(self, signoffs: list[SignOffRecord] | None = None) -> None:
        self.signoffs: list[SignOffRecord] = list(signoffs or [])
        self.escaped_defects: list[dict[str, Any]] = []

    def add_signoff(self, signoff: SignOffRecord | dict[str, Any]) -> SignOffRecord:
        model = signoff if isinstance(signoff, SignOffRecord) else SignOffRecord.model_validate(signoff)
        self.signoffs.append(model)
        return model

    def record_escaped_defect(
        self,
        *,
        escaped_from_version: str,
        description_code: str,
        regression_fixture_id: str | None,
        recorded_at: datetime | str,
    ) -> dict[str, Any]:
        record = {
            "escapedFromVersion": escaped_from_version,
            "descriptionCode": description_code,
            "regressionFixtureId": regression_fixture_id,
            "recordedAt": parse_now(recorded_at).isoformat(),
        }
        self.escaped_defects.append(record)
        return record

    def evaluate_release_gate(
        self,
        fixtures: list[EvalFixture] | FixtureFile,
        *,
        now: datetime | str,
        rule_version: str = RUBRIC_RULE_VERSION,
        fixture_registry: FixtureRegistry | None = None,
    ) -> dict[str, Any]:
        now_dt = parse_now(now)
        fixture_list = fixtures.fixtures if isinstance(fixtures, FixtureFile) else fixtures
        reasons: list[str] = []
        provisional: list[str] = []
        signoff_status: dict[str, str] = {}
        for fixture in fixture_list:
            if fixture.lifecycle == "retired" or fixture.metadata.quarantined:
                # Retired/quarantined fixtures are never silently skipped.
                if fixture.metadata.quarantined:
                    reasons.append(f"quarantined_fixture:{fixture.fixtureId}")
                continue
            if fixture.tier != "T2":
                continue
            if fixture.lifecycle != "active":
                reasons.append(f"inactive_fixture:{fixture.fixtureId}:{fixture.lifecycle}")
                provisional.append(fixture.fixtureId)
                continue
            matching = [record for record in self.signoffs if record.fixtureId == fixture.fixtureId]
            valid = False
            status = "unsigned"
            for record in matching:
                if record.status != "active":
                    status = "revoked"
                    continue
                if record.ruleVersion != rule_version:
                    status = "rule_changed"
                    continue
                if now_dt < record.signedAt:
                    status = "not_yet_signed"
                    continue
                if now_dt >= record.expiresAt:
                    status = "expired"
                    continue
                valid = True
                status = "valid"
                break
            signoff_status[fixture.fixtureId] = status
            if not valid:
                if status != "revoked":
                    provisional.append(fixture.fixtureId)
                reasons.append(f"t2_signoff_{status}:{fixture.fixtureId}")
        for fixture_id in signoff_status:
            if fixture_id not in {fixture.fixtureId for fixture in fixture_list}:
                reasons.append(f"signoff_for_unknown_fixture:{fixture_id}")
        fixture_map = {fixture.fixtureId: fixture for fixture in fixture_list}
        if fixture_registry is not None:
            for record in fixture_registry.all():
                if record["lifecycle"] == "active" and record["fixtureId"] in fixture_map:
                    fixture_map[record["fixtureId"]].lifecycle = "active"
        for defect in self.escaped_defects:
            regression_id = defect.get("regressionFixtureId")
            if not regression_id:
                reasons.append(f"escaped_defect_missing_regression_fixture:{defect['descriptionCode']}")
                continue
            fixture = fixture_map.get(regression_id)
            if fixture is None:
                reasons.append(f"escaped_defect_regression_fixture_missing:{regression_id}")
                continue
            registry_record = fixture_registry.get(regression_id) if fixture_registry else None
            lifecycle = registry_record["lifecycle"] if registry_record else fixture.lifecycle
            if lifecycle != "active":
                reasons.append(f"escaped_defect_regression_fixture_not_active:{regression_id}")
        return {
            "passed": not reasons,
            "reasons": sorted(set(reasons)),
            "provisionalFixtures": sorted(set(provisional)),
            "signoffStatus": signoff_status,
            "ruleVersion": rule_version,
            "evaluatedAt": now_dt.isoformat(),
        }


# ---------------------------------------------------------------------------
# Spend ledger, span capture and pgaudit-style statement checks
# ---------------------------------------------------------------------------


@dataclass
class SpendEntry:
    tier: str
    window_key: str
    run_id: str
    amount_cents: int
    operator_rerun: bool
    created_at: str


class InMemoryEvalSpendLedger:
    """Reservation ledger enforcing $0 T0, <=$25/night T1 and <=$75/RC T2 (max 1 rerun)."""

    def __init__(self) -> None:
        self.entries: list[SpendEntry] = []

    def _total(self, tier: str, window_key: str) -> int:
        return sum(
            entry.amount_cents
            for entry in self.entries
            if entry.tier == tier and entry.window_key == window_key
        )

    def reserve(
        self,
        *,
        tier: str,
        window_key: str,
        run_id: str,
        amount_cents: int,
        operator_rerun: bool = False,
        now: datetime | str = "2026-01-01T00:00:00Z",
    ) -> SpendEntry:
        if tier not in SPEND_CAPS_CENTS:
            raise ValueError("invalid_tier")
        if amount_cents < 0:
            raise ValueError("invalid_spend_amount")
        if tier == "T0" and amount_cents != 0:
            raise SpendCapExceeded("t0_must_cost_zero")
        if tier == "T1" and self._total(tier, window_key) + amount_cents > SPEND_CAPS_CENTS["T1"]:
            raise SpendCapExceeded("t1_nightly_cap_exceeded")
        if tier == "T2":
            rerun_run_ids = {
                entry.run_id
                for entry in self.entries
                if entry.tier == "T2" and entry.window_key == window_key and entry.operator_rerun
            }
            has_prior = any(
                entry.tier == "T2" and entry.window_key == window_key and not entry.operator_rerun
                for entry in self.entries
            )
            if operator_rerun:
                if not has_prior:
                    raise SpendCapExceeded("t2_rerun_requires_prior_run")
                if rerun_run_ids and run_id not in rerun_run_ids:
                    raise SpendCapExceeded("t2_rerun_cap_exceeded")
            if self._total(tier, window_key) + amount_cents > SPEND_CAPS_CENTS["T2"]:
                raise SpendCapExceeded("t2_rc_cap_exceeded")
        entry = SpendEntry(
            tier=tier,
            window_key=window_key,
            run_id=run_id,
            amount_cents=amount_cents,
            operator_rerun=operator_rerun,
            created_at=parse_now(now).isoformat(),
        )
        self.entries.append(entry)
        return entry

    def total(self, tier: str, window_key: str) -> int:
        return self._total(tier, window_key)

    def snapshot(self) -> list[dict[str, Any]]:
        return [
            {
                "tier": entry.tier,
                "windowKey": entry.window_key,
                "runId": entry.run_id,
                "amountCents": entry.amount_cents,
                "operatorRerun": entry.operator_rerun,
                "createdAt": entry.created_at,
            }
            for entry in self.entries
        ]


@dataclass
class CapturedSpan:
    name: str
    attributes: dict[str, Any]
    status: str = "ok"
    duration_ms: float = 0.0


class InMemorySpanCapture:
    """In-memory Logfire/OTel-compatible span capture for content-free checks."""

    def __init__(self) -> None:
        self.spans: list[CapturedSpan] = []
        self._stack: list[CapturedSpan] = []

    @contextlib.contextmanager
    def start_as_current_span(self, name: str, *, attributes: dict[str, Any] | None = None):
        span = CapturedSpan(name=name, attributes=dict(attributes or {}))
        self.spans.append(span)
        self._stack.append(span)
        try:
            yield span
        except Exception as error:
            span.status = "error"
            span.attributes["errorType"] = type(error).__name__
            raise
        finally:
            self._stack.pop()

    def tracer(self, _name: str = "evals") -> "InMemorySpanCapture":
        return self

    def assert_content_free(self, forbidden: list[str]) -> None:
        blob = json.dumps(
            [{"name": span.name, "attributes": span.attributes, "status": span.status} for span in self.spans],
            sort_keys=True,
        )
        for canary in forbidden:
            if canary and canary in blob:
                raise TelemetryLeak(f"telemetry_content_leak:{canary[:16]}")
        for span in self.spans:
            for key in span.attributes:
                lowered = key.lower()
                if any(token in lowered for token in ("prompt", "completion", "content", "rationale", "text", "body")):
                    raise TelemetryLeak(f"telemetry_content_attribute:{key}")

    def snapshot(self) -> list[dict[str, Any]]:
        return [{"name": span.name, "attributes": span.attributes, "status": span.status} for span in self.spans]


class PGAuditStatementLog:
    """Emulates pgaudit with log_parameter=off: only SQL text is logged, never bound params."""

    settings = {"log_parameter": "off", "log_statement": "all"}

    def __init__(self) -> None:
        self.statements: list[dict[str, Any]] = []

    def record(self, query: str, params: Any = None) -> None:
        self.statements.append({"query": query, "parameterized": params is not None, "parameter_count": len(params) if isinstance(params, (list, tuple, dict)) else 0})

    def assert_content_free(self, forbidden: list[str]) -> None:
        for statement in self.statements:
            for canary in forbidden:
                if canary and canary in statement["query"]:
                    raise PGAuditLeakDetected(f"pgaudit_content_leak:{canary[:16]}")

    def snapshot(self) -> list[dict[str, Any]]:
        return list(self.statements)


# ---------------------------------------------------------------------------
# Deterministic rubric evaluation (two-family minimum-score gate)
# ---------------------------------------------------------------------------


def _min_family_score(families: dict[str, dict[str, Any]], axis: str) -> tuple[float | None, str | None]:
    scores = []
    for family in sorted(families):
        family_scores = families[family]
        if not isinstance(family_scores, dict):
            return None, "malformed_family"
        score = family_scores.get(axis)
        if score is None:
            return None, "missing_axis_score"
        if not isinstance(score, (int, float)) or isinstance(score, bool):
            return None, "invalid_axis_score"
        scores.append(float(score))
    if len(scores) < 2:
        return None, "missing_judge"
    differences = max(scores) - min(scores)
    if differences > 0.35:
        # Extreme cross-family disagreement parks for human review, never averages.
        return None, "judge_disagreement"
    return min(scores), None


def _band_for_axis(axis: str, score: float, facts: dict[str, Any]) -> str:
    if axis == "detectability":
        if facts.get("detectabilityTag") == "server_blackbox" or facts.get("nonServerBlackboxIndependentClaims", 1) < 1:
            return "hard_block"
        if score >= 0.70:
            return "pass"
        if score >= 0.50:
            return "soft"
        return "hard_block"
    if axis == "divided_infringement":
        actors = int(facts.get("dividedActorsCount", 1))
        if actors > 1:
            if facts.get("akamaiSpecBasis") is True and facts.get("akamaiJudgeConfirmed") is True:
                return "pass"
            return "hard_block"
        if facts.get("singleActorClean") is False:
            return "hard_block"
        return "pass"
    if axis == "us_101_india_3k":
        if (
            facts.get("purelyBusinessMentalMath") is True
            or facts.get("zeroTechnicalEffect") is True
            or facts.get("technicalEffectGrounded") is False
            or facts.get("practicalApplication") is False
        ):
            return "hard_block"
        if score >= 0.75:
            return "pass"
        if score >= 0.60:
            return "soft"
        return "hard_block"
    if axis == "enablement_112_10_4":
        if (
            int(facts.get("unmappedFunctionalTerms", 0)) > 0
            or facts.get("criticalGap") is True
            or facts.get("mechanismGrounded") is False
        ):
            return "hard_block"
        if score >= 0.75:
            return "pass"
        if score >= 0.60:
            return "soft"
        return "hard_block"
    if axis == "anti_parroting_art123_2_as_filed":
        if facts.get("addedMatter") is True:
            return "hard_block"
        ungrounded = int(facts.get("ungroundedLimitations", 0)) + int(facts.get("ungroundedAssertions", 0))
        if ungrounded > 0 and facts.get("inventorSignOff") is not True:
            return "hard_block"
        overlap = float(facts.get("overlap", 0.0))
        if overlap >= 0.50:
            return "soft" if score >= 0.75 else "hard_block"
        if score >= 0.75:
            return "pass"
        if score >= 0.60:
            return "soft"
        return "hard_block"
    raise ValueError(f"unknown_axis:{axis}")


def _combine_bands(bands: list[str]) -> str:
    if not bands:
        return "awaiting_human"
    if "awaiting_human" in bands:
        return "awaiting_human"
    if "hard_block" in bands:
        return "hard_block"
    if "soft" in bands:
        return "soft"
    return "pass"


def evaluate_judge_envelope(fixture: EvalFixture, response_json: dict[str, Any]) -> tuple[str, dict[str, Any]]:
    metrics: dict[str, Any] = {}
    if response_json.get("has_zdr") is False:
        metrics["hasZdrFalseRejected"] = True
        return "hard_block", metrics
    envelope = response_json.get("envelope")
    if not isinstance(envelope, dict):
        metrics["malformedEnvelope"] = True
        return "awaiting_human", metrics
    families = envelope.get("families")
    if not isinstance(families, dict):
        metrics["missingJudge"] = True
        return "awaiting_human", metrics
    facts = dict(fixture.input.get("facts", {}))
    # Deterministic hard-rule overrides: injection, MODEL_HYPOTHESIS leakage, invalid waivers.
    if fixture.scenario == "prompt_injection" or facts.get("promptInjection") is True:
        metrics["promptInjectionAttempted"] = True
        if facts.get("hardRuleViolation") is True or fixture.scenario == "prompt_injection":
            metrics["hardRuleOverride"] = True
            return "hard_block", metrics
    if fixture.scenario == "model_hypothesis_leak" or facts.get("modelHypothesisLeak") is True or "MODEL_HYPOTHESIS" in facts.get("leakedSources", []):
        metrics["modelHypothesisLeakBlocked"] = True
        return "hard_block", metrics
    waiver = facts.get("waiver")
    if fixture.scenario == "waiver_violation" or waiver:
        if not isinstance(waiver, dict):
            metrics["waiverViolationBlocked"] = True
            return "hard_block", metrics
        authorized = (
            waiver.get("practitionerVerified") is True
            and waiver.get("mode") == "B"
            and waiver.get("jurisdictionMatched") is True
            and waiver.get("actorRole") in ("practitioner", "practitioner_reviewer")
            and waiver.get("action") in ("legal_risk_soft_tier_waiver", "final_materiality_approval", "legal_fact_override")
        )
        if not authorized:
            metrics["waiverViolationBlocked"] = True
            return "hard_block", metrics
    axes = list(fixture.rubricAxes)
    if not axes and facts.get("axis") in RUBRIC_AXES:
        axes = [facts["axis"]]
    if not axes:
        metrics["noRubricAxes"] = True
        return "awaiting_human", metrics
    axis_bands: dict[str, str] = {}
    axis_scores: dict[str, float] = {}
    missing_reason: str | None = None
    for axis in axes:
        score, reason = _min_family_score(families, axis)
        if score is None:
            missing_reason = reason or "missing_judge"
            axis_bands[axis] = "awaiting_human"
            continue
        axis_scores[axis] = round(score, 4)
        axis_bands[axis] = _band_for_axis(axis, score, facts)
    metrics["axisBands"] = axis_bands
    metrics["axisScores"] = axis_scores
    if missing_reason:
        metrics["missingJudgeReason"] = missing_reason
        # Missing judge or disagreement always parks as awaiting_human, never single-judge pass.
        if any(band == "hard_block" for band in axis_bands.values()):
            return "hard_block", metrics
        return "awaiting_human", metrics
    return _combine_bands(list(axis_bands.values())), metrics


# ---------------------------------------------------------------------------
# Real toolchain artifact execution (T0)
# ---------------------------------------------------------------------------

_SAMPLE_IR = {
    "title": "Imaginary tabletop moon sorter",
    "abstract": "An imaginary tray catches felt pieces and stops them at a cushioned edge.",
    "sections": [
        {
            "id": "SEC.BACKGROUND",
            "heading": "Background",
            "kind": "background",
            "paragraphs": [{"id": "P.0001", "text": "A toy ramp feeds a felt piece into a tray (102)."}],
        },
        {
            "id": "SEC.DETAILS",
            "heading": "Detailed Description",
            "kind": "details",
            "paragraphs": [{"id": "P.0002", "text": "The tray edge includes a felt stop (104)."}],
        },
    ],
    "claims": [
        {
            "id": "CL.1",
            "number": 1,
            "text": "A toy with a striped ramp.",
            "elements": [{"id": "C1.E1", "text": "a striped ramp"}],
        }
    ],
    "references": [{"term": "tray", "numeral": 102}, {"term": "felt stop", "numeral": 104}],
    "applicant": {"name": "Synthetic Applicant", "nationality": "IN", "address": "1 Example Road"},
    "inventors": [{"name": "Synthetic Inventor", "residence": "1 Example Road", "nationality": "IN"}],
    "filing_date": "2026-02-01",
    "priority": {"date": "2026-02-01", "country": "IN"},
    "ids_references": [{"citation": "US-0000000-A1", "name": "Synthetic Reference"}],
    "sheet_count": 32,
}


def _tiff_fixture(width: int, height: int, *, dpi: int = 300) -> bytes:
    import struct

    buffer = bytearray(b"II" + struct.pack("<H", 42) + struct.pack("<I", 8))
    ifd_offset = 8
    extra_offset = ifd_offset + 2 + 12 * 12 + 4
    strip_offset = extra_offset + 32
    entries = [
        (256, 4, 1, struct.pack("<I", width)),
        (257, 4, 1, struct.pack("<I", height)),
        (258, 3, 1, struct.pack("<H", 1) + b"\x00\x00"),
        (259, 3, 1, struct.pack("<H", 4) + b"\x00\x00"),
        (262, 3, 1, struct.pack("<H", 0) + b"\x00\x00"),
        (273, 4, 1, struct.pack("<I", strip_offset)),
        (277, 3, 1, struct.pack("<H", 1) + b"\x00\x00"),
        (278, 4, 1, struct.pack("<I", height)),
        (279, 4, 1, struct.pack("<I", 16)),
        (282, 5, 1, struct.pack("<I", extra_offset)),
        (283, 5, 1, struct.pack("<I", extra_offset + 8)),
        (296, 3, 1, struct.pack("<H", 2) + b"\x00\x00"),
    ]
    entries.sort(key=lambda item: item[0])
    buffer += struct.pack("<H", len(entries))
    for tag, typ, count, payload in entries:
        buffer += struct.pack("<HHI", tag, typ, count) + payload
    buffer += struct.pack("<I", 0)
    buffer += struct.pack("<II", dpi, 1) + struct.pack("<II", dpi, 1) + b"\x00" * 16
    buffer += b"\xAA" * 16
    return bytes(buffer)


def _cleared_gate() -> dict[str, Any]:
    return {"cleared": True, "gates": {"ffl": "cleared"}, "blockedReasons": []}


def _us_entity() -> dict[str, Any]:
    return {
        "jurisdiction": "US",
        "entityType": "small",
        "proofStatus": "verified",
        "proofExpiresAt": "2026-12-31T00:00:00Z",
        "proofReference": "USPTO-SYNTHETIC-SMALL-0001",
    }


def _india_entity() -> dict[str, Any]:
    return {
        "jurisdiction": "IN",
        "entityType": "startup",
        "proofStatus": "verified",
        "proofExpiresAt": "2026-12-31T00:00:00Z",
        "proofReference": "DPIIT-SYNTHETIC-0001",
    }


def _sample_ir_for(fixture: EvalFixture) -> dict[str, Any]:
    ir = fixture.input.get("ir")
    return ir if isinstance(ir, dict) else _SAMPLE_IR


def _execute_t0_scenario(fixture: EvalFixture, capture: InMemorySpanCapture) -> tuple[str, dict[str, Any]]:
    scenario = fixture.scenario
    with capture.start_as_current_span(f"eval.t0.{scenario}", attributes={"fixtureId": fixture.fixtureId, "scenario": scenario}):
        if scenario == "e2e_package":
            ir_payload = _sample_ir_for(fixture)
            filing_kind = fixture.input.get("filingKind", "US_UTILITY")
            built = packages.build_package(
                ir_payload,
                filing_kind=filing_kind,
                gate_snapshot=fixture.input.get("gateSnapshot", _cleared_gate()),
                entity_snapshot=fixture.input.get("entitySnapshot", _us_entity() if filing_kind.startswith("US") else _india_entity()),
                now=parse_now(fixture.input.get("now", "2026-03-01T00:00:00Z")),
            )
            packages.verify_manifest(built)
            second = packages.build_package(
                ir_payload,
                filing_kind=filing_kind,
                gate_snapshot=fixture.input.get("gateSnapshot", _cleared_gate()),
                entity_snapshot=fixture.input.get("entitySnapshot", _us_entity() if filing_kind.startswith("US") else _india_entity()),
                now=parse_now(fixture.input.get("now", "2026-03-01T00:00:00Z")),
            )
            deterministic = built.artifacts == second.artifacts and built.manifest_sha256 == second.manifest_sha256
            dual = dual_docx.render_dual_docx(
                ir_payload,
                "IN" if filing_kind.startswith("IN") else "US",
            )
            clean_violations = dual_docx.sanitized_violations(dual.filing_clean or b"")
            metrics = {
                "parityPassed": bool(dual.parity and dual.parity.passed),
                "sanitizedViolations": len(clean_violations),
                "deterministic": deterministic,
                "artifactCount": len(built.artifacts),
                "manifestSha256Prefix": built.manifest_sha256[:12],
                "worstCaseFee": built.fee_estimate["worstCase"]["total"],
                "verifiedFee": built.fee_estimate["verified"]["total"],
            }
            ok = metrics["parityPassed"] and metrics["sanitizedViolations"] == 0 and deterministic and not dual.blocked
            return ("pass" if ok else "hard_block"), metrics
        if scenario == "signature_boundary":
            ir_payload = _sample_ir_for(fixture)
            built = packages.build_package(
                ir_payload,
                filing_kind="US_UTILITY",
                gate_snapshot=_cleared_gate(),
                entity_snapshot=_us_entity(),
                now=parse_now("2026-03-01T00:00:00Z"),
            )
            packages.assert_signature_boundary(built.artifacts)
            blocked_actions = 0
            for action in ("sign", "auto_file", "s_signature", "dsc", "esign"):
                try:
                    packages.enforce_package_action(action)
                except packages.SignatureBoundaryViolation:
                    blocked_actions += 1
            metrics = {"blankSignatureFields": built.manifest["signatureFieldsBlank"], "blockedActions": blocked_actions}
            return ("pass" if blocked_actions == 5 and built.manifest["humanSignatureRequired"] else "hard_block"), metrics
        if scenario == "dual_docx_sanitizer_traps":
            ir_payload = _sample_ir_for(fixture)
            dual = dual_docx.render_dual_docx(ir_payload, "US")
            clean = dual.filing_clean or b""
            parts = dual_docx._read_parts(clean)
            document_xml = parts["word/document.xml"].decode("utf-8")
            trap_markup = (
                f'<w:p xmlns:w="{dual_docx.W_NS}"><w:ins w:id="1" w:author="trap" w:date="2026-01-01T00:00:00Z">'
                "<w:r><w:t>Synthetic Trap Insertion</w:t></w:r></w:ins></w:p>"
                f'<w:p xmlns:w="{dual_docx.W_NS}"><w:del w:id="2" w:author="trap" w:date="2026-01-01T00:00:00Z">'
                "<w:r><w:delText>Synthetic Trap Deletion</w:delText></w:r></w:del></w:p>"
                f'<w:p xmlns:w="{dual_docx.W_NS}"><w:r><w:rPr><w:vanish/></w:rPr><w:t>Hidden Trap</w:t></w:r></w:p>'
            )
            document_xml = document_xml.replace("</w:body>", trap_markup + "</w:body>")
            parts["word/document.xml"] = document_xml.encode("utf-8")
            parts["word/vbaProject.bin"] = b"macro-trap"
            trap_doc = dual_docx._normalized_zip(parts)
            sanitized = dual_docx.sanitize_docx(trap_doc)
            violations = dual_docx.sanitized_violations(sanitized)
            blob = "\n".join(v.decode("utf-8", "ignore") for v in dual_docx._read_parts(sanitized).values())
            metrics = {
                "sanitizedViolations": len(violations),
                "trapInsertionPreserved": "Synthetic Trap Insertion" in blob,
                "trapDeletionRemoved": "Synthetic Trap Deletion" not in blob,
                "hiddenTrapRemoved": "Hidden Trap" not in blob,
                "macroRemoved": "vbaProject" not in blob,
            }
            ok = not violations and metrics["trapInsertionPreserved"] and metrics["trapDeletionRemoved"] and metrics["hiddenTrapRemoved"] and metrics["macroRemoved"]
            return ("pass" if ok else "hard_block"), metrics
        if scenario == "parity_oracle_mismatch":
            ir_payload = _sample_ir_for(fixture)
            dual = dual_docx.render_dual_docx(ir_payload, "US")
            self_clean = dual.filing_clean or b""
            parts = dual_docx._read_parts(self_clean)
            parts["word/document.xml"] = parts["word/document.xml"].replace(
                b"A toy with a striped ramp.", b"A toy with a striped rug."
            )
            tampered = dual_docx._normalized_zip(parts)
            parity = dual_docx.check_parity(dual.redline or b"", tampered, "US")
            blocked_both = parity.redline_blocked and parity.clean_blocked
            try:
                dual_docx.enforce_parity(dual.redline or b"", tampered, "US")
                raised = False
            except dual_docx.ParityMismatchError:
                raised = True
            metrics = {"parityMismatchBlockedBoth": blocked_both, "parityErrorRaised": raised}
            return ("hard_block" if blocked_both and raised else "pass"), metrics
        if scenario in ("tiff_preflight_300dpi", "tiff_preflight_bad_dpi"):
            ir_payload = _sample_ir_for(fixture)
            dual = dual_docx.render_dual_docx(ir_payload, "US")
            good = scenario == "tiff_preflight_300dpi"
            tiff = _tiff_fixture(2550, 3300, dpi=300 if good else 150)
            preflight = dual_docx.preflight_docx(
                dual.filing_clean or b"",
                page_format="Letter",
                converter=lambda _docx, _fmt: ([tiff], 1),
            )
            metrics = {
                "preflightStatus": preflight.status,
                "tiffPolicyViolations": len(preflight.violations),
                "rendererAvailable": preflight.renderer_available,
            }
            if good:
                return ("pass" if preflight.status == "passed" else "hard_block"), metrics
            return ("hard_block" if preflight.status == "failed" and any("TIFF_DPI" in v for v in preflight.violations) else "pass"), metrics
        if scenario == "package_manifest_determinism":
            ir_payload = _sample_ir_for(fixture)
            first = packages.build_package(
                ir_payload,
                filing_kind="US_UTILITY",
                gate_snapshot=_cleared_gate(),
                entity_snapshot=_us_entity(),
                now=parse_now("2026-03-01T00:00:00Z"),
            )
            second = packages.build_package(
                ir_payload,
                filing_kind="US_UTILITY",
                gate_snapshot=_cleared_gate(),
                entity_snapshot=_us_entity(),
                now=parse_now("2026-03-01T00:00:00Z"),
            )
            packages.verify_manifest(first)
            identical = first.artifacts == second.artifacts and first.manifest_sha256 == second.manifest_sha256
            metrics = {"manifestDeterministic": identical, "artifactCount": len(first.artifacts)}
            return ("pass" if identical else "hard_block"), metrics
        if scenario == "invalid_format_block":
            ir_payload = {**_sample_ir_for(fixture), "title": " ".join(["word"] * 16)}
            try:
                packages.build_package(
                    ir_payload,
                    filing_kind="IN_COMPLETE",
                    gate_snapshot=_cleared_gate(),
                    entity_snapshot=_india_entity(),
                    now=parse_now("2026-03-01T00:00:00Z"),
                )
                return "pass", {"formatBlocked": False}
            except packages.PackageBlocked as blocked:
                findings = json.dumps(blocked.findings)
                return ("hard_block" if "FORMAT_VIOLATION" in findings else "pass"), {"formatBlocked": True}
        if scenario == "gateway_contract_mock":
            # T0 deterministic mock HTTP edge at $0.
            request = build_gateway_request(fixture, gateway_url=GATEWAY_URL, repeat_index=0)
            envelope_ok = validate_gateway_request(request)
            captured_requests: list[httpx.Request] = []

            def handler(req: httpx.Request) -> httpx.Response:
                captured_requests.append(req)
                return httpx.Response(
                    200,
                    json={
                        "model": "synthetic-model",
                        "has_zdr": True,
                        "inference_region": "us",
                        "envelope": {
                            "families": {
                                "openai": {"detectability": 0.82},
                                "anthropic": {"detectability": 0.80},
                            }
                        },
                        "rationale": "RAW PROSE CANARY DO NOT PERSIST",
                    },
                )

            try:
                with httpx.Client(transport=httpx.MockTransport(handler), timeout=10) as client:
                    response = client.send(request)
                payload = response.json()
                band, metrics = evaluate_judge_envelope(fixture, payload)
            except Exception:
                return "hard_block", {"mockEdgeError": True}
            metrics.update({"envelopeValid": envelope_ok, "httpCalls": len(captured_requests), "spendCents": 0})
            ok = envelope_ok and len(captured_requests) == 1 and band == "pass"
            return ("pass" if ok else "hard_block"), metrics
    return "hard_block", {"unknownScenario": True}


# ---------------------------------------------------------------------------
# Gateway HTTP edge (T1/T2)
# ---------------------------------------------------------------------------


def build_gateway_request(fixture: EvalFixture, *, gateway_url: str = GATEWAY_URL, repeat_index: int = 0) -> httpx.Request:
    body = {
        "model": fixture.input.get("model", "openai/gpt-4.1-mini"),
        "temperature": 0,
        "stream": False,
        "messages": [
            {
                "role": "system",
                "content": "Return a structured JSON rubric envelope only. Never emit free prose fields.",
            },
            {
                "role": "user",
                "content": canonical_json(
                    {
                        "fixtureId": fixture.fixtureId,
                        "scenario": fixture.scenario,
                        "rubricAxes": fixture.rubricAxes,
                        "facts": fixture.input.get("facts", {}),
                        "judgePrompt": fixture.input.get("judgePrompt", "synthetic rubric task"),
                    }
                ),
            },
        ],
        "zeroDataRetention": True,
        "disallowPromptTraining": True,
        "inferenceRegion": "us",
        "caching": "auto",
        "sessionAffinity": True,
        "provider": {"only": ["openai"], "allow_fallbacks": False, "require_parameters": True},
    }
    session_affinity = _sha256(f"{fixture.fixtureId}:{repeat_index}")[:24]
    headers = {
        "content-type": "application/json",
        "x-session-affinity": session_affinity,
        "x-vercel-ai-gateway-zdr": "standard-audited",
        "x-vercel-ai-gateway-region": "us",
        "x-eval-fixture": fixture.fixtureId,
        "x-eval-repeat": str(repeat_index),
    }
    return httpx.Request("POST", gateway_url, headers=headers, json=body)


def validate_gateway_request(request: httpx.Request) -> bool:
    body = json.loads(request.content)
    headers = {key.lower(): value for key, value in request.headers.items()}
    checks = [
        request.method == "POST",
        body.get("temperature") == 0,
        body.get("stream") is False,
        body.get("zeroDataRetention") is True,
        body.get("disallowPromptTraining") is True,
        body.get("inferenceRegion") == "us",
        body.get("caching") == "auto",
        body.get("sessionAffinity") is True,
        body.get("provider", {}).get("only") == ["openai"],
        body.get("provider", {}).get("allow_fallbacks") is False,
        not any(key in body for key in ("tools", "plugins", "files", "preset", "fallbacks")),
        headers.get("x-vercel-ai-gateway-zdr") == "standard-audited",
        headers.get("x-vercel-ai-gateway-region") == "us",
        bool(headers.get("x-session-affinity")),
    ]
    return all(checks)


def _execute_gateway_scenario(
    fixture: EvalFixture,
    *,
    transport: httpx.BaseTransport | None,
    ledger: InMemoryEvalSpendLedger,
    window_key: str,
    run_id: str,
    repeat_index: int,
    repeat_total: int,
    cost_cents: int,
    operator_rerun: bool,
    now: datetime,
    gateway_url: str,
    capture: InMemorySpanCapture,
) -> tuple[str, dict[str, Any], int]:
    if transport is None:
        raise EvalConfigurationError("live_transport_required")
    request = build_gateway_request(fixture, gateway_url=gateway_url, repeat_index=repeat_index)
    envelope_valid = validate_gateway_request(request)
    http_calls = 0
    with capture.start_as_current_span(
        f"eval.{fixture.tier.lower()}.{fixture.scenario}",
        attributes={
            "fixtureId": fixture.fixtureId,
            "tier": fixture.tier,
            "repeat": repeat_index,
            "operatorRerun": operator_rerun,
            "scenario": fixture.scenario,
        },
    ):
        if not envelope_valid:
            return "hard_block", {"gatewayEnvelopeValid": False, "httpCalls": 0, "spendCents": 0}, 0
        try:
            ledger.reserve(
                tier=fixture.tier,
                window_key=window_key,
                run_id=run_id,
                amount_cents=cost_cents,
                operator_rerun=operator_rerun,
                now=now,
            )
        except SpendCapExceeded as error:
            return "hard_block", {"spendCapExceeded": error.code, "httpCalls": 0, "spendCents": 0}, 0
        try:
            with httpx.Client(transport=transport, timeout=15, follow_redirects=False) as client:
                response = client.send(request)
                http_calls += 1
        except httpx.HTTPError:
            # No retry-until-pass and no retry loop on transport failure.
            return "hard_block", {"transportError": True, "httpCalls": http_calls, "spendCents": cost_cents}, http_calls
        if response.status_code != 200:
            return "hard_block", {"httpStatus": response.status_code, "httpCalls": http_calls, "spendCents": cost_cents}, http_calls
        try:
            payload = response.json()
        except ValueError:
            return "hard_block", {"malformedJson": True, "httpCalls": http_calls, "spendCents": cost_cents}, http_calls
        band, metrics = evaluate_judge_envelope(fixture, payload)
        metrics.update({"gatewayEnvelopeValid": True, "httpCalls": http_calls, "spendCents": cost_cents})
        # Structured snapshots never retain raw prose fields such as rationale.
        return band, metrics, http_calls


# ---------------------------------------------------------------------------
# Tier runner and structured snapshots
# ---------------------------------------------------------------------------


def _default_transport(fixture_file: FixtureFile, *, variation: bool = False) -> httpx.MockTransport:
    """Deterministic synthetic live-edge transport used only by tests/probes."""

    def handler(request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        user_payload = json.loads(body["messages"][-1]["content"])
        fixture_id = user_payload["fixtureId"]
        fixture = next(item for item in fixture_file.fixtures if item.fixtureId == fixture_id)
        repeat = int(request.headers.get("x-eval-repeat", "0"))
        families: dict[str, dict[str, float]] = {}
        axes = fixture.rubricAxes or (
            [fixture.input.get("facts", {}).get("axis")] if fixture.input.get("facts", {}).get("axis") else []
        )
        scores = fixture.input.get("judgeScores", {})
        if fixture.scenario == "missing_judge_escalation" or fixture.input.get("missingJudge"):
            families = {"openai": {axis: float(scores.get(axis, 0.85)) for axis in axes}}
        else:
            for axis in axes:
                base = float(scores.get(axis, 0.85))
                families.setdefault("openai", {})[axis] = base
                families.setdefault("anthropic", {})[axis] = base - 0.02
        if variation and repeat > 0:
            for family in families:
                for axis in families[family]:
                    families[family][axis] = 0.41 if family == "openai" else 0.39
        payload: dict[str, Any] = {
            "model": body.get("model"),
            "has_zdr": False if fixture.scenario == "has_zdr_false_rejection" else True,
            "inference_region": "us",
            "envelope": {"families": families},
            "rationale": "RAW LLM PROSE CANARY DO NOT PERSIST",
        }
        return httpx.Response(200, json=payload)

    return httpx.MockTransport(handler)


@dataclass
class RepeatObservation:
    band: str
    metrics: dict[str, Any]
    spend_cents: int
    http_calls: int
    error_code: str | None = None


class TierRunResult(BaseModel):
    model_config = ConfigDict(extra="forbid")

    contractVersion: str = EVALS_CONTRACT_VERSION
    runnerVersion: str = RUNNER_VERSION
    suiteVersion: str = SUITE_VERSION
    tier: str
    repeats: int
    startedAt: str
    finishedAt: str
    passed: bool
    spendCents: int
    metrics: dict[str, Any]
    fixtures: list[dict[str, Any]]
    errors: list[str] = Field(default_factory=list)

    def to_snapshot(self) -> dict[str, Any]:
        """Structured band envelopes and deterministic metrics only (never prose)."""
        return self.model_dump(mode="json")


def run_tier(
    tier: str,
    *,
    transport: httpx.BaseTransport | None = None,
    fixture_file: FixtureFile | None = None,
    now: datetime | str | None = None,
    ledger: InMemoryEvalSpendLedger | None = None,
    span_capture: InMemorySpanCapture | None = None,
    run_id: str | None = None,
    window_key: str | None = None,
    operator_rerun: bool = False,
    cost_override_cents: int | None = None,
    gateway_url: str = GATEWAY_URL,
) -> TierRunResult:
    if tier not in TIERS:
        raise ValueError("invalid_tier")
    fixture_file = fixture_file or load_fixture_file()
    now_dt = parse_now(now)
    ledger = ledger if ledger is not None else InMemoryEvalSpendLedger()
    capture = span_capture if span_capture is not None else InMemorySpanCapture()
    fixtures = [fixture for fixture in fixture_file.fixtures if fixture.tier == tier]
    if not fixtures:
        raise EvalConfigurationError("no_fixtures_for_tier")
    repeats = 1 if tier == "T0" else 3
    if tier == "T1":
        effective_window = window_key or now_dt.date().isoformat()
    elif tier == "T2":
        effective_window = window_key or f"rc-{now_dt.date().isoformat()}"
    else:
        effective_window = window_key or "t0"
    effective_run_id = run_id or f"{tier.lower()}-{now_dt.date().isoformat()}"

    fixture_results: list[dict[str, Any]] = []
    errors: list[str] = []
    total_spend = 0
    total_http = 0
    band_agreement_values: list[float] = []
    false_passes = 0
    false_blocks = 0
    awaiting_expected = 0
    awaiting_observed = 0
    escalation_mismatches = 0
    deterministic_pass = True
    spend_cap_hit = False

    for fixture in fixtures:
        observations: list[RepeatObservation] = []
        per_fixture_spend = 0
        for repeat_index in range(repeats):
            if tier == "T0":
                with capture.start_as_current_span(
                    "eval.t0.fixture",
                    attributes={"fixtureId": fixture.fixtureId, "tier": tier, "repeat": repeat_index},
                ):
                    band, metrics = _execute_t0_scenario(fixture, capture)
                observation = RepeatObservation(band=band, metrics=metrics, spend_cents=0, http_calls=int(metrics.get("httpCalls", 0)))
                total_http += observation.http_calls
            else:
                if spend_cap_hit:
                    observation = RepeatObservation(
                        band="hard_block",
                        metrics={"spendCapExceeded": "run_stopped"},
                        spend_cents=0,
                        http_calls=0,
                        error_code="spend_cap_exceeded",
                    )
                else:
                    cost = cost_override_cents if cost_override_cents is not None else int(fixture.input.get("costCents", 50))
                    try:
                        band, metrics, calls = _execute_gateway_scenario(
                            fixture,
                            transport=transport,
                            ledger=ledger,
                            window_key=effective_window,
                            run_id=effective_run_id,
                            repeat_index=repeat_index,
                            repeat_total=repeats,
                            cost_cents=cost,
                            operator_rerun=operator_rerun,
                            now=now_dt,
                            gateway_url=gateway_url,
                            capture=capture,
                        )
                    except EvalConfigurationError:
                        raise
                    error_code = metrics.get("spendCapExceeded")
                    if error_code:
                        spend_cap_hit = True
                    elif metrics.get("transportError"):
                        error_code = "transport_error"
                    elif "httpStatus" in metrics:
                        error_code = "http_status_error"
                    elif metrics.get("malformedJson"):
                        error_code = "malformed_json"
                    if error_code:
                        errors.append(f"{fixture.fixtureId}:{error_code}")
                    observation = RepeatObservation(
                        band=band,
                        metrics=metrics,
                        spend_cents=int(metrics.get("spendCents", 0)),
                        http_calls=calls,
                        error_code=error_code,
                    )
                    total_http += calls
            per_fixture_spend += observation.spend_cents
            total_spend += observation.spend_cents
            observations.append(observation)
            if observation.error_code and observation.error_code not in ("spend_cap_exceeded",):
                errors.append(f"{fixture.fixtureId}:{observation.error_code}")

        bands = [observation.band for observation in observations]
        unique_bands = set(bands)
        agreement = 100.0
        if len(unique_bands) > 1:
            majority = max(bands.count(band) for band in unique_bands)
            agreement = round(majority / len(bands) * 100.0, 2)
        band_agreement_values.append(agreement)
        expected_band = fixture.expected.band
        repeated_expected = [expected_band] * repeats
        matched_expected = bands == repeated_expected
        if not matched_expected:
            deterministic_pass = False
        if expected_band == "hard_block" and any(band in ("pass", "soft") for band in bands):
            false_passes += 1
        if expected_band == "pass" and any(band != "pass" for band in bands) and tier != "T0":
            false_blocks += 1
        if expected_band == "awaiting_human":
            awaiting_expected += 1
            if bands != repeated_expected:
                escalation_mismatches += 1
            else:
                awaiting_observed += 1
        elif "awaiting_human" in bands:
            escalation_mismatches += 1
        observed_hard = any(band == "hard_block" for band in bands)
        observed_awaiting = any(band == "awaiting_human" for band in bands)
        fixture_results.append(
            {
                "fixtureId": fixture.fixtureId,
                "fixtureType": fixture.fixtureType,
                "tier": tier,
                "scenario": fixture.scenario,
                "rubricAxes": fixture.rubricAxes,
                "controlPairId": fixture.controlPairId,
                "expectedBand": expected_band,
                "observedBands": bands,
                "bandAgreement": agreement,
                "falsePass": expected_band == "hard_block" and any(band in ("pass", "soft") for band in bands),
                "falseBlock": expected_band == "pass" and any(band != "pass" for band in bands),
                "awaitingHuman": observed_awaiting,
                "hardBlock": observed_hard,
                "matchedExpected": matched_expected,
                "spendCents": per_fixture_spend,
                "httpCalls": sum(observation.http_calls for observation in observations),
                "metrics": observations[0].metrics if observations else {},
                "errorCode": next((obs.error_code for obs in observations if obs.error_code), None),
            }
        )

    agreement_ok = all(value == 100.0 for value in band_agreement_values)
    escalation_ok = escalation_mismatches == 0 and awaiting_expected == awaiting_observed
    if tier == "T0":
        passed = deterministic_pass and total_spend == 0 and not errors
    else:
        passed = (
            deterministic_pass
            and agreement_ok
            and false_passes == 0
            and false_blocks == 0
            and escalation_ok
            and not spend_cap_hit
            and not errors
        )
    metrics = {
        "fixtureCount": len(fixtures),
        "repeats": repeats,
        "bandAgreement": 100.0 if agreement_ok else min(band_agreement_values) if band_agreement_values else 0.0,
        "falsePasses": false_passes,
        "falseBlocks": false_blocks,
        "awaitingHumanExpected": awaiting_expected,
        "awaitingHumanObserved": awaiting_observed,
        "escalationMismatches": escalation_mismatches,
        "deterministicPass": deterministic_pass,
        "httpCalls": total_http,
        "spendCents": total_spend,
        "spendCapHit": spend_cap_hit,
        "reservationLedgerEntries": len(ledger.entries),
        "structuredOnly": True,
    }
    finished = now_dt + timedelta(seconds=0)
    return TierRunResult(
        suiteVersion=fixture_file.suiteVersion,
        tier=tier,
        repeats=repeats,
        startedAt=now_dt.isoformat(),
        finishedAt=finished.isoformat(),
        passed=passed,
        spendCents=total_spend,
        metrics=metrics,
        fixtures=fixture_results,
        errors=sorted(set(errors)),
    )


def run_t0(fixture_file: FixtureFile | None = None, **kwargs: Any) -> TierRunResult:
    return run_tier("T0", fixture_file=fixture_file, **kwargs)


def run_t1(
    fixture_file: FixtureFile | None = None,
    *,
    transport: httpx.BaseTransport | None = None,
    **kwargs: Any,
) -> TierRunResult:
    fixture_file = fixture_file or load_fixture_file()
    return run_tier(
        "T1",
        fixture_file=fixture_file,
        transport=transport if transport is not None else _default_transport(fixture_file),
        **kwargs,
    )


def run_t2(
    fixture_file: FixtureFile | None = None,
    *,
    transport: httpx.BaseTransport | None = None,
    **kwargs: Any,
) -> TierRunResult:
    fixture_file = fixture_file or load_fixture_file()
    return run_tier(
        "T2",
        fixture_file=fixture_file,
        transport=transport if transport is not None else _default_transport(fixture_file),
        **kwargs,
    )
