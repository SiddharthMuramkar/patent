"""Immutable Tier-1 India/US filing packages, fee schedules, prefills and deadlines.

Pure deterministic assembly (zero model calls, zero wall-clock reads) plus a
thin PostgreSQL repository layer for runtime roles with FORCE RLS.
"""

from __future__ import annotations

import calendar
import hashlib
import io
import json
import re
from dataclasses import dataclass
from datetime import date, datetime, timedelta, timezone
from typing import Any, Literal

from psycopg import Connection
from psycopg.types.json import Jsonb

from . import dual_docx, drawing_render

PACKAGE_MANIFEST_VERSION = "filing-package-manifest-v1"
ADAPTER_VERSION = "tier1-package-adapters-v1"
RULE_VERSION = "tier1-filing-rules-2026-01"
FEE_SCHEDULE_VERSION = "in-first-schedule-2026-07-31+us-2026-11-01"
DEADLINE_SCHEDULE_VERSION = "deadline-starter-v1"

type FilingKind = Literal["IN_PROVISIONAL", "IN_COMPLETE", "US_PROVISIONAL", "US_UTILITY"]
FILING_KINDS: tuple[FilingKind, ...] = ("IN_PROVISIONAL", "IN_COMPLETE", "US_PROVISIONAL", "US_UTILITY")
JURISDICTION_BY_KIND: dict[str, str] = {
    "IN_PROVISIONAL": "IN",
    "IN_COMPLETE": "IN",
    "US_PROVISIONAL": "US",
    "US_UTILITY": "US",
}

PACKAGE_STATUSES = ("blocked", "draft", "ready_for_human_signature", "ready_for_human_filing", "filed", "superseded")
ALLOWED_TRANSITIONS = {
    "blocked": {"draft", "superseded"},
    "draft": {"ready_for_human_signature", "superseded"},
    "ready_for_human_signature": {"ready_for_human_filing", "superseded"},
    "ready_for_human_filing": {"filed", "superseded"},
    "filed": {"superseded"},
    "superseded": set(),
}

PROHIBITED_PACKAGE_ACTIONS = frozenset(
    {
        "sign",
        "auto_sign",
        "auto_signature",
        "s_signature",
        "insert_s_signature",
        "dsc",
        "insert_dsc",
        "esign",
        "insert_esign",
        "auto_file",
        "automated_filing",
        "submit_filing",
        "office_submission",
        "pay_fee",
    }
)

S_SIGNATURE_PATTERN = re.compile(r"(?<![\w])/[A-Za-z][A-Za-z0-9 .,'-]{1,60}/(?![\w])")
SIGNATURE_FIELD_NAMES = frozenset(
    {
        "signature",
        "signaturevalue",
        "s-signature",
        "ssignature",
        "s_signature",
        "dsc",
        "dscsignature",
        "esign",
        "e-sign",
        "esignature",
        "witnesssignature",
        "datedsigned",
        "signedby",
    }
)


class PackageError(Exception):
    def __init__(self, code: str, *, findings: list[dict[str, Any]] | None = None):
        self.code = code
        self.findings = findings or []
        super().__init__(code)


class PackageBlocked(PackageError):
    pass


class SignatureBoundaryViolation(PackageError):
    pass


# ---------------------------------------------------------------------------
# Versioned fee schedules
# ---------------------------------------------------------------------------

INDIA_FEE_SCHEDULE: dict[str, Any] = {
    "version": "in-first-schedule-2026-07-31",
    "currency": "INR",
    "basis": "IP India First Schedule (published 31-07-2026), e-filing, official fees only",
    "tier1": {
        "form1": 1600,
        "excess_sheet": 160,
        "excess_claim": 320,
        "form9": 2500,
        "form18": 4000,
        "form18a": 8000,
        "form25": 1600,
    },
    "tier2": {
        "form1": 8000,
        "excess_sheet": 800,
        "excess_claim": 1600,
        "form9": 12500,
        "form18": 20000,
        "form18a": 60000,
        "form25": 8000,
    },
    "citations": {
        "form1": "Patents Rules 2003, First Schedule Entry 1(i)",
        "excess_sheet": "First Schedule Entry 2(i): each sheet over 30",
        "excess_claim": "First Schedule Entry 2(ii): each claim over 10",
        "form9": "First Schedule Entry 27 / Rule 24A",
        "form18a": "First Schedule Entry 32 / Rule 24C",
        "form25": "First Schedule Entry 31 / Section 39, Rule 71",
    },
}

US_FEE_SCHEDULE: dict[str, Any] = {
    "version": "us-2026-11-01",
    "currency": "USD",
    "basis": "USPTO fee schedule effective 2025-01-19 (37 CFR 1.16), last revised 2026-11-01",
    "fees": {
        "provisional_filing": {"large": 325, "small": 130, "micro": 65},
        "utility_basic_filing": {"large": 350, "small": 140, "micro": 70},
        "utility_search": {"large": 770, "small": 308, "micro": 154},
        "utility_examination": {"large": 880, "small": 352, "micro": 176},
        "excess_independent": {"large": 600, "small": 240, "micro": 120},
        "excess_total_claim": {"large": 200, "small": 80, "micro": 40},
        "multiple_dependent": {"large": 925, "small": 370, "micro": 185},
        "non_docx_surcharge": {"large": 430, "small": 172, "micro": 86},
    },
    "citations": {
        "provisional_filing": "37 CFR 1.16(d)",
        "utility_basic_filing": "37 CFR 1.16(a)",
        "utility_search": "37 CFR 1.16(k)",
        "utility_examination": "37 CFR 1.16(o)",
        "excess_independent": "37 CFR 1.16(h) each independent claim over 3",
        "excess_total_claim": "37 CFR 1.16(i) each total claim over 20",
        "multiple_dependent": "37 CFR 1.16(j)",
        "non_docx_surcharge": "37 CFR 1.16(u) non-DOCX utility filing surcharge",
    },
}


def _parse_now(now: str | datetime | date) -> datetime:
    if isinstance(now, datetime):
        return now if now.tzinfo else now.replace(tzinfo=timezone.utc)
    if isinstance(now, date):
        return datetime(now.year, now.month, now.day, tzinfo=timezone.utc)
    parsed = datetime.fromisoformat(now.replace("Z", "+00:00"))
    return parsed if parsed.tzinfo else parsed.replace(tzinfo=timezone.utc)


def _proof_verified(entity_snapshot: dict[str, Any], now: datetime) -> tuple[bool, str]:
    proof_status = entity_snapshot.get("proofStatus") or entity_snapshot.get("proof_status") or "unverified"
    if proof_status != "verified":
        return False, "proof_unverified"
    expires_raw = entity_snapshot.get("proofExpiresAt") or entity_snapshot.get("proof_expires_at")
    if not expires_raw:
        return False, "proof_expiry_missing"
    expires = _parse_now(expires_raw)
    if expires <= now:
        return False, "proof_expired"
    return True, "verified"


def estimate_india_fees(
    ir: dual_docx.CanonicalIR,
    filing_kind: FilingKind,
    entity_snapshot: dict[str, Any],
    gate_snapshot: dict[str, Any],
    now: datetime,
) -> dict[str, Any]:
    sheets = ir.sheet_count or max(1, sum(
        max(1, len(p.text) // 320 + 1) for section in ir.sections for p in section.paragraphs
    ) + len(ir.claims) // 4 + 1)
    claims = len(ir.claims)
    excess_sheets = max(0, sheets - 30)
    excess_claims = max(0, claims - 10)
    opt_in_early = bool(entity_snapshot.get("optInEarlyPublication") or entity_snapshot.get("opt_in_early_publication"))
    opt_in_expedited = bool(entity_snapshot.get("optInExpeditedExam") or entity_snapshot.get("opt_in_expedited_exam"))
    foreign_permit = bool(
        entity_snapshot.get("foreignFilingPermitRequired")
        or entity_snapshot.get("foreign_filing_permit_required")
        or gate_snapshot.get("foreignFilingPermitRequired")
        or gate_snapshot.get("foreign_filing_permit_required")
    )

    def compute(tier_key: str) -> dict[str, Any]:
        rates = INDIA_FEE_SCHEDULE[tier_key]
        lines: list[dict[str, Any]] = []

        def line(code: str, label: str, rate: int, quantity: int = 1, applicable: bool = True, note: str | None = None) -> None:
            amount = rate * quantity if applicable else 0
            lines.append(
                {
                    "code": code,
                    "label": label,
                    "rate": rate if applicable else 0,
                    "quantity": quantity if applicable else 0,
                    "amount": amount,
                    "currency": "INR",
                    "citation": INDIA_FEE_SCHEDULE["citations"].get(code, code),
                    "applicable": applicable,
                    **({"note": note} if note else {}),
                }
            )

        line("form1", "Form 1 application fee", rates["form1"])
        line("excess_sheet", "Excess specification sheet over 30", rates["excess_sheet"], excess_sheets, excess_sheets > 0)
        line("excess_claim", "Excess claim over 10", rates["excess_claim"], excess_claims, excess_claims > 0)
        line("form9", "Form 9 early publication (opt-in)", rates["form9"], 1, opt_in_early)
        line("form18a", "Form 18A expedited examination (opt-in)", rates["form18a"], 1, opt_in_expedited)
        line("form25", "Form 25 foreign filing permission", rates["form25"], 1, foreign_permit)
        total = sum(item["amount"] for item in lines)
        return {
            "tier": tier_key,
            "tierLabel": "Tier 1 (80% rebate)" if tier_key == "tier1" else "Tier 2 (Others)",
            "lines": lines,
            "total": total,
            "currency": "INR",
        }

    verified_entity = str(entity_snapshot.get("entityType") or entity_snapshot.get("entity_type") or "others")
    proof_ok, proof_reason = _proof_verified(entity_snapshot, now)
    tier1_types = {"natural_person", "startup", "small_entity", "educational_institution"}
    if verified_entity == "natural_person":
        verified_tier = compute("tier1")
        verified_tier["status"] = "verified"
        verified_tier["reason"] = "natural_person"
    elif verified_entity in tier1_types and proof_ok:
        verified_tier = compute("tier1")
        verified_tier["status"] = "verified"
        verified_tier["reason"] = "verified_proof"
    else:
        verified_tier = compute("tier2")
        verified_tier["status"] = "fallback_tier2"
        verified_tier["reason"] = proof_reason if verified_entity in tier1_types else "tier2_entity"
    worst_case = compute("tier2")
    worst_case["status"] = "worst_case_default"
    return {
        "feeScheduleVersion": FEE_SCHEDULE_VERSION,
        "schedule": "in-first-schedule-2026-07-31",
        "currency": "INR",
        "filingKind": filing_kind,
        "counts": {
            "sheets": sheets,
            "claims": claims,
            "excessSheets": excess_sheets,
            "excessClaims": excess_claims,
        },
        "worstCase": worst_case,
        "verified": verified_tier,
        "form28Required": verified_tier["tier"] == "tier1" and verified_entity != "natural_person",
        "form25Applicable": foreign_permit,
        "rule7_3Exposure": verified_tier["tier"] == "tier1" and verified_entity != "natural_person",
        "disclaimer": "Official fees only; excludes agent, stamp-duty and translation fees. Form 28 with every fee-bearing filing.",
    }


def estimate_us_fees(
    ir: dual_docx.CanonicalIR,
    filing_kind: FilingKind,
    entity_snapshot: dict[str, Any],
    gate_snapshot: dict[str, Any],
    now: datetime,
) -> dict[str, Any]:
    claims = ir.claims
    # An independent claim has no parent claim numbers; multiple-dependent is always dependent.
    independent_count = sum(1 for claim in claims if not claim.parent_nums)
    total_claims = len(claims)
    excess_independent = max(0, independent_count - 3)
    excess_total = max(0, total_claims - 20)
    multiple_dependent = any(
        claim.multiple_dependent or len(claim.parent_nums) > 1 for claim in claims
    )
    filing_format = str(
        gate_snapshot.get("filingFormat")
        or gate_snapshot.get("filing_format")
        or entity_snapshot.get("filingFormat")
        or entity_snapshot.get("filing_format")
        or ir.filing_format
    )
    non_docx = filing_format in ("non_docx", "pdf", "paper")
    schedule = US_FEE_SCHEDULE["fees"]
    is_provisional = filing_kind == "US_PROVISIONAL"

    def compute(tier_key: str) -> dict[str, Any]:
        lines: list[dict[str, Any]] = []

        def line(code: str, label: str, rate: int, quantity: int = 1, applicable: bool = True, note: str | None = None) -> None:
            amount = rate * quantity if applicable else 0
            lines.append(
                {
                    "code": code,
                    "label": label,
                    "rate": rate if applicable else 0,
                    "quantity": quantity if applicable else 0,
                    "amount": amount,
                    "currency": "USD",
                    "citation": US_FEE_SCHEDULE["citations"].get(code, code),
                    "applicable": applicable,
                    **({"note": note} if note else {}),
                }
            )

        if is_provisional:
            line("provisional_filing", "Provisional application filing fee", schedule["provisional_filing"][tier_key])
        else:
            line("utility_basic_filing", "Utility basic filing fee", schedule["utility_basic_filing"][tier_key])
            line("utility_search", "Utility search fee", schedule["utility_search"][tier_key])
            line("utility_examination", "Utility examination fee", schedule["utility_examination"][tier_key])
        line(
            "excess_independent",
            "Each independent claim over 3",
            schedule["excess_independent"][tier_key],
            excess_independent,
            (not is_provisional) and excess_independent > 0,
        )
        line(
            "excess_total_claim",
            "Each total claim over 20",
            schedule["excess_total_claim"][tier_key],
            excess_total,
            (not is_provisional) and excess_total > 0,
        )
        line(
            "multiple_dependent",
            "Multiple dependent claim surcharge",
            schedule["multiple_dependent"][tier_key],
            1,
            (not is_provisional) and multiple_dependent,
        )
        line(
            "non_docx_surcharge",
            "Non-DOCX filing surcharge (37 CFR 1.16(u))",
            schedule["non_docx_surcharge"][tier_key],
            1,
            (not is_provisional) and non_docx,
            "Exempt for provisionals, designs, plants, reissues and PDF drawings; applies to utility nonprovisional non-DOCX applications.",
        )
        total = sum(item["amount"] for item in lines)
        return {
            "tier": tier_key,
            "tierLabel": {"large": "Large (undiscounted)", "small": "Small entity", "micro": "Micro entity"}[tier_key],
            "lines": lines,
            "total": total,
            "currency": "USD",
        }

    entity = str(entity_snapshot.get("entityType") or entity_snapshot.get("entity_type") or "large")
    if entity in ("small", "small_entity"):
        entity = "small"
    elif entity in ("micro", "micro_entity"):
        entity = "micro"
    elif entity == "large":
        entity = "large"
    else:
        entity = "small" if entity else "large"
    proof_ok, proof_reason = _proof_verified(entity_snapshot, now)
    if entity == "large":
        verified_tier = compute("large")
        verified_tier["status"] = "verified"
        verified_tier["reason"] = "large_default"
    elif proof_ok:
        verified_tier = compute(entity)
        verified_tier["status"] = "verified"
        verified_tier["reason"] = "verified_proof"
    else:
        verified_tier = compute("large")
        verified_tier["status"] = "fallback_large"
        verified_tier["reason"] = proof_reason
    worst_case = compute("large")
    worst_case["status"] = "worst_case_default"
    return {
        "feeScheduleVersion": FEE_SCHEDULE_VERSION,
        "schedule": "us-2026-11-01",
        "currency": "USD",
        "filingKind": filing_kind,
        "counts": {
            "independentClaims": independent_count,
            "totalClaims": total_claims,
            "excessIndependentClaims": excess_independent,
            "excessTotalClaims": excess_total,
            "multipleDependent": multiple_dependent,
            "filingFormat": filing_format,
        },
        "worstCase": worst_case,
        "verified": verified_tier,
        "nonDocxSurcharge": non_docx and not is_provisional,
        "disclaimer": "Official USPTO fees only; excludes agent fees and later stage fees (oath surcharge, issue fee).",
    }


def estimate_fees(
    ir: dual_docx.CanonicalIR,
    filing_kind: FilingKind,
    entity_snapshot: dict[str, Any],
    gate_snapshot: dict[str, Any],
    now: datetime,
) -> dict[str, Any]:
    if filing_kind.startswith("IN_"):
        return estimate_india_fees(ir, filing_kind, entity_snapshot, gate_snapshot, now)
    return estimate_us_fees(ir, filing_kind, entity_snapshot, gate_snapshot, now)


# ---------------------------------------------------------------------------
# Deterministic PDF for 37 CFR 1.84 drawings artifact
# ---------------------------------------------------------------------------


def _pdf_escape(text: str) -> str:
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def build_deterministic_pdf(title: str, pages: list[list[str]]) -> bytes:
    """Minimal deterministic vector/text PDF (no timestamps or metadata)."""

    def build_content(lines: list[str]) -> bytes:
        commands = ["BT", "/F1 12 Tf", "72 720 Td", "14 TL"]
        for index, line in enumerate(lines):
            if index:
                commands.append("T*")
            commands.append(f"({_pdf_escape(line)}) Tj")
        commands.append("ET")
        return "\n".join(commands).encode("latin-1", "replace")

    page_count = max(1, len(pages))
    objects: list[bytes] = []
    kid_refs = " ".join(f"{3 + index * 2} 0 R" for index in range(page_count))
    objects.append(b"<< /Type /Catalog /Pages 2 0 R >>")
    objects.append(f"<< /Type /Pages /Kids [{kid_refs}] /Count {page_count} >>".encode("ascii"))
    contents_offsets: list[tuple[int, bytes]] = []
    next_obj = 3
    page_obj_numbers: list[int] = []
    content_obj_numbers: list[int] = []
    for index in range(page_count):
        page_obj = next_obj
        content_obj = next_obj + 1
        next_obj += 2
        page_obj_numbers.append(page_obj)
        content_obj_numbers.append(content_obj)
        lines = pages[index] if index < len(pages) else []
        lines = [title] + lines
        content = build_content(lines)
        objects.append(
            (
                f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] "
                f"/Resources << /Font << /F1 {3 + page_count * 2} 0 R >> >> /Contents {content_obj} 0 R >>"
            ).encode("ascii")
        )
        objects.append(b"<< /Length " + str(len(content)).encode("ascii") + b" >>\nstream\n" + content + b"\nendstream")
    font_obj = 3 + page_count * 2
    objects.append(b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>")
    out = bytearray(b"%PDF-1.4\n")
    offsets: list[int] = []
    for number, obj in enumerate(objects, 1):
        offsets.append(len(out))
        out += f"{number} 0 obj\n".encode("ascii") + obj + b"\nendobj\n"
    xref_offset = len(out)
    out += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode("ascii")
    for offset in offsets:
        out += f"{offset:010d} 00000 n \n".encode("ascii")
    out += (
        f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref_offset}\n%%EOF\n"
    ).encode("ascii")
    return bytes(out)


# ---------------------------------------------------------------------------
# Structured official-form prefills (never imitation legal forms)
# ---------------------------------------------------------------------------


def _canonical_json_bytes(value: Any) -> bytes:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")


def _blank_signature_fields(*extra: str) -> dict[str, str]:
    fields = {"signature": "", "date": ""}
    for name in extra:
        fields[name] = ""
    return fields


def _inventor_records(ir: dual_docx.CanonicalIR) -> list[dict[str, Any]]:
    inventors = []
    for index, inventor in enumerate(ir.inventors, 1):
        if isinstance(inventor, dict):
            inventors.append(
                {
                    "sequence": index,
                    "legalName": str(inventor.get("name") or inventor.get("legalName") or "[To be completed by applicant]"),
                    "residence": str(inventor.get("residence") or inventor.get("address") or ""),
                    "nationality": str(inventor.get("nationality") or ""),
                }
            )
        else:
            inventors.append({"sequence": index, "legalName": str(inventor)})
    return inventors


def _form_prefill(
    form_id: str,
    official_reference: str,
    title: str,
    fields: dict[str, Any],
    *,
    signature_fields: dict[str, str] | None = None,
    applicable: bool = True,
    note: str | None = None,
) -> dict[str, Any]:
    signatures = signature_fields if signature_fields is not None else _blank_signature_fields()
    for key in signatures:
        if key.lower() in SIGNATURE_FIELD_NAMES:
            signatures[key] = ""
    return {
        "formId": form_id,
        "officialReference": official_reference,
        "title": title,
        "format": "structured_prefill",
        "imitationLegalForm": False,
        "applicable": applicable,
        "note": note
        or "Structured prefill data only. Not an official form facsimile; complete and sign on the official form.",
        "fields": fields,
        "signatureFields": signatures,
        "signatureFieldsBlank": all(value == "" for value in signatures.values()),
    }


def build_forms(
    ir: dual_docx.CanonicalIR,
    filing_kind: FilingKind,
    fee_estimate: dict[str, Any],
    gate_snapshot: dict[str, Any],
    entity_snapshot: dict[str, Any],
) -> dict[str, dict[str, Any]]:
    applicant = ir.applicant or {}
    inventors = _inventor_records(ir)
    forms: dict[str, dict[str, Any]] = {}
    if filing_kind.startswith("IN_"):
        is_provisional = filing_kind == "IN_PROVISIONAL"
        entity_type = str(entity_snapshot.get("entityType") or entity_snapshot.get("entity_type") or "others")
        entity_proof_ref = str(
            entity_snapshot.get("proofReference")
            or entity_snapshot.get("proof_reference")
            or entity_snapshot.get("proofId")
            or ""
        )
        early_pub = bool(entity_snapshot.get("optInEarlyPublication") or entity_snapshot.get("opt_in_early_publication"))
        expedited = bool(entity_snapshot.get("optInExpeditedExam") or entity_snapshot.get("opt_in_expedited_exam"))
        permit = bool(fee_estimate.get("form25Applicable"))
        forms["forms/form_01.json"] = _form_prefill(
            "IN_FORM_1",
            "Patents Rules 2003, Form 1 (Sections 7, 54, 135; Rule 20(1))",
            "Application for Grant of Patent",
            {
                "applicationType": "Provisional" if is_provisional else "Complete (Form 2)",
                "title": ir.title,
                "applicant": {
                    "name": str(applicant.get("name") or "[To be completed by applicant]"),
                    "nationality": str(applicant.get("nationality") or ""),
                    "address": str(applicant.get("address") or ""),
                    "entityType": entity_type,
                },
                "inventors": inventors,
                "priorityClaim": ir.priority or {},
                "filingDate": ir.filing_date or "",
                "form28Attached": bool(fee_estimate.get("form28Required")),
                "feeTier": fee_estimate["verified"]["tier"],
                "feeEstimateWorstCase": fee_estimate["worstCase"]["total"],
                "feeEstimateVerified": fee_estimate["verified"]["total"],
            },
            signature_fields=_blank_signature_fields("applicantSignature", "agentSignature"),
        )
        forms["forms/form_02.json"] = _form_prefill(
            "IN_FORM_2",
            "Patents Rules 2003, Form 2 (Section 10; Rule 13)",
            "Provisional Specification" if is_provisional else "Complete Specification",
            {
                "specificationKind": "Provisional" if is_provisional else "Complete",
                "title": ir.title,
                "abstract": "" if is_provisional else ir.abstract,
                "claimCount": 0 if is_provisional else len(ir.claims),
                "sheetCount": fee_estimate["counts"]["sheets"],
                "referenceNumerals": [reference.model_dump() for reference in ir.references],
                "specificationArtifact": "filing_clean.docx",
                "formatAdapter": "india-form-2",
            },
            signature_fields=_blank_signature_fields("applicantSignature", "agentSignature"),
        )
        forms["forms/form_03.json"] = _form_prefill(
            "IN_FORM_3",
            "Patents Rules 2003, Form 3 (Section 8; Rule 12)",
            "Statement and Undertaking under Section 8",
            {
                "title": ir.title,
                "foreignFilings": gate_snapshot.get("foreignFilings") or [],
                "ferResponseDue": "Within 3 months from issuance of FER (Rule 12(2))",
            },
            signature_fields=_blank_signature_fields("applicantSignature", "agentSignature"),
        )
        forms["forms/form_05.json"] = _form_prefill(
            "IN_FORM_5",
            "Patents Rules 2003, Form 5 (Section 10(6); Rule 13(6))",
            "Declaration as to Inventorship",
            {
                "title": ir.title,
                "inventors": inventors,
                "declaration": "The inventors named are the true and first inventors of the invention.",
            },
            signature_fields=_blank_signature_fields("applicantSignature", "agentSignature"),
        )
        forms["forms/form_25.json"] = _form_prefill(
            "IN_FORM_25",
            "Patents Rules 2003, Form 25 (Section 39; Rule 71)",
            "Permission to Apply for Patent Outside India",
            {
                "title": ir.title,
                "applicant": applicant,
                "foreignFilingRoute": gate_snapshot.get("foreignFilingRoute") or "",
                "controllerDisposalWindowDays": 21,
            },
            signature_fields=_blank_signature_fields("applicantSignature", "agentSignature"),
            applicable=permit,
            note="Structured prefill only. Statutory Section 39 permit; 21-day disposal under Rule 71(2).",
        )
        forms["forms/form_26.json"] = _form_prefill(
            "IN_FORM_26",
            "Patents Rules 2003, Form 26 (Sections 127/132; Rule 135)",
            "Authorisation / Power of Attorney",
            {
                "title": ir.title,
                "applicant": applicant,
                "authorisedAgent": {"name": "", "registrationNumber": ""},
                "dueWithinMonths": 3,
                "stampDutyNote": "State stamp duty applies externally.",
            },
            signature_fields=_blank_signature_fields("applicantSignature", "agentSignature"),
        )
        forms["forms/form_28.json"] = _form_prefill(
            "IN_FORM_28",
            "Patents Rules 2003, Form 28 (Rules 2(ca)/(fa)/(fb), 7)",
            "Small Entity / Startup / Educational Institution Declaration",
            {
                "title": ir.title,
                "claimedEntityType": entity_type,
                "proofReference": entity_proof_ref,
                "proofStatus": str(entity_snapshot.get("proofStatus") or entity_snapshot.get("proof_status") or "unverified"),
                "rule7_3DifferentialExposure": bool(fee_estimate.get("rule7_3Exposure")),
            },
            signature_fields=_blank_signature_fields("applicantSignature", "agentSignature"),
            applicable=bool(fee_estimate.get("form28Required")),
            note="Required with every fee-bearing filing for Startup/Small/Educational Institution Tier 1; natural persons do not require Form 28.",
        )
        if early_pub:
            forms["forms/form_09.json"] = _form_prefill(
                "IN_FORM_9",
                "Patents Rules 2003, Form 9 (Section 11A(2); Rule 24A)",
                "Request for Early Publication (opt-in)",
                {"title": ir.title, "applicant": applicant, "form18ARequiredIfUnpublished": expedited},
                signature_fields=_blank_signature_fields("applicantSignature", "agentSignature"),
            )
        if expedited:
            forms["forms/form_18a.json"] = _form_prefill(
                "IN_FORM_18A",
                "Patents Rules 2003, Form 18A (Rule 24C)",
                "Request for Expedited Examination (opt-in)",
                {"title": ir.title, "applicant": applicant, "basis": entity_type, "form9Accompanies": early_pub},
                signature_fields=_blank_signature_fields("applicantSignature", "agentSignature"),
            )
        forms["docket_reminders.json"] = {
            "reminderVersion": "starter-docket-reminders-v1",
            "readOnly": True,
            "reminders": [
                {
                    "form": "Form 18",
                    "rule": "Rule 24B(1): request for examination within 31 months from priority/filing for applications filed on/after 2024-03-15 (48 months before that date).",
                    "note": "Opt-in Form 18A replaced by expedited request if enabled.",
                },
                {
                    "form": "Form 27",
                    "rule": "Rule 131(2) as amended 2024: commercial working statement once every 3 financial years following grant, within 6 months of block expiry.",
                    "note": "Post-grant reminder only; starter schedule is read-only.",
                },
            ],
        }
    else:
        is_provisional = filing_kind == "US_PROVISIONAL"
        forms["forms/aia_14_ads.json"] = _form_prefill(
            "US_AIA_14_ADS",
            "37 CFR 1.76, Form PTO/AIA/14 Application Data Sheet",
            "Application Data Sheet",
            {
                "applicationType": "Provisional" if is_provisional else "Utility Nonprovisional",
                "title": ir.title,
                "inventors": inventors,
                "applicant": applicant,
                "drawingCount": len(ir.drawings),
                "domesticBenefit": (ir.priority or {}).get("domesticBenefit", []) if ir.priority else [],
                "foreignPriority": (ir.priority or {}).get("foreignPriority", ir.priority or {}) if ir.priority else {},
                "correspondenceAddress": gate_snapshot.get("correspondenceAddress") or "",
                "unsignedAdsTransmittalNote": "Under 37 CFR 1.76(e), an unsigned ADS is treated only as a transmittal letter.",
            },
            signature_fields=_blank_signature_fields("inventorSignature", "practitionerSignature"),
        )
        forms["forms/decl_1_63.json"] = _form_prefill(
            "US_DECL_1_63",
            "37 CFR 1.63 Inventor's Oath or Declaration",
            "Inventor's Oath or Declaration",
            {
                "title": ir.title,
                "inventors": inventors,
                "statements": [
                    "Application was made or authorized by the inventor.",
                    "Inventor believes the named inventor is the original inventor of the claimed invention.",
                    "Acknowledges duty of disclosure under 37 CFR 1.56.",
                    "Acknowledges willful false statements punishable under 18 U.S.C. 1001.",
                ],
                "lateSubmissionSurcharge": "37 CFR 1.16(f) applies if submitted after filing fee payment.",
            },
            signature_fields=_blank_signature_fields(
                "inventorSignature", "inventorDate", "additionalInventorSignature"
            ),
        )
        forms["forms/decl_1_64.json"] = _form_prefill(
            "US_DECL_1_64",
            "37 CFR 1.64 Substitute Statement",
            "Substitute Statement in Lieu of Inventor Oath or Declaration",
            {
                "title": ir.title,
                "inventors": inventors,
                "substituteStatementGrounds": "",
                "signatoryAuthority": "",
                "statements": [
                    "Applies only when an inventor is deceased, legally incapacitated, obligated to assign but refuses, or cannot be reached after diligent effort.",
                ],
            },
            signature_fields=_blank_signature_fields("applicantSignature", "applicantDate"),
        )
        refs = ir.ids_references if isinstance(ir.ids_references, list) else []
        if refs:
            forms["forms/sb_08_ids.json"] = _form_prefill(
                "US_SB_08_IDS",
                "37 CFR 1.98, Form PTO/SB/08 (Patent Center auto-load version, updated 03/2026)",
                "Information Disclosure Statement",
                {
                    "title": ir.title,
                    "references": refs,
                    "referenceCount": len(refs),
                    "materialityFraming": "No statement of materiality is made under 37 CFR 1.97(h).",
                },
                signature_fields=_blank_signature_fields("attorneySignature", "applicantSignature"),
            )
            forms["forms/sb_08c.json"] = _form_prefill(
                "US_SB_08C",
                "37 CFR 1.98(a)(4), Form PTO/SB/08c (01/2025)",
                "IDS Size Fee / Written Assertion",
                {
                    "title": ir.title,
                    "referenceCount": len(refs),
                    "sizeFeeAssertion": "Exact-dollar assertion of fees paid under 37 CFR 1.17(v) to be completed by signer.",
                    "cumulativeFees": {"1.17(v)": [200, 500, 800]},
                },
                signature_fields=_blank_signature_fields("attorneySignature", "applicantSignature"),
            )
        forms["checklists/id_me_checklist.json"] = {
            "checklistVersion": "us-idme-filing-checklist-v1",
            "filingKind": filing_kind,
            "automatedFilingAllowed": False,
            "signatureBoundary": "Every signature field is blank. The named human personally inserts any S-signature and files in Patent Center; Patent Studio hard-blocks automated submissions.",
            "steps": [
                "Create or link a USPTO.gov account to ID.me (Self-Service or Video Chat Agent verification).",
                "Complete Patent Center self-enrollment as a registered eFiler before saving drafts or paying fees.",
                "Review the AIA/14 ADS, oath/declaration (37 CFR 1.63 or 1.64), and IDS forms; personally sign each required form.",
                "Confirm the DOCX file uses USPTO-approved fonts and [0001] paragraph numbering; confirm no track changes, comments or watermark remain.",
                "Aug 2026 Patent Center direct-TIFF preview check: preview the Patent Center generated 300-DPI TIFF pages before submission; local LibreOffice preflight is heuristic and not an exact USPTO converter clone.",
                "Personally submit and pay official fees; Patent Studio never submits, signs, or pays automatically.",
            ],
            "localPreflightNote": "Poppler/LibreOffice preflight checks 300-DPI bitonal pagination locally; final visual parity must be confirmed in the Patent Center TIFF preview.",
        }
    return forms


# ---------------------------------------------------------------------------
# Blank-signature boundary enforcement
# ---------------------------------------------------------------------------


def _assert_signature_json(value: Any, path: str, violations: list[str]) -> None:
    if isinstance(value, dict):
        for key, child in value.items():
            lower = key.lower()
            child_path = f"{path}.{key}"
            if lower in SIGNATURE_FIELD_NAMES or lower.endswith("signature") or lower in ("s_signature",):
                if isinstance(child, str) and child.strip() != "":
                    violations.append(f"filled_signature_field:{child_path}")
                elif isinstance(child, (int, float, bool)) and child not in (0, False):
                    violations.append(f"filled_signature_field:{child_path}")
                elif isinstance(child, (list, dict)) and child:
                    violations.append(f"filled_signature_field:{child_path}")
            if isinstance(child, str):
                if S_SIGNATURE_PATTERN.search(child):
                    violations.append(f"auto_s_signature:{child_path}")
                if "dsc" in lower and "certificate" in lower and child.strip():
                    violations.append(f"dsc_insertion:{child_path}")
            _assert_signature_json(child, child_path, violations)
    elif isinstance(value, list):
        for index, child in enumerate(value):
            _assert_signature_json(child, f"{path}[{index}]", violations)
    elif isinstance(value, str):
        if S_SIGNATURE_PATTERN.search(value):
            violations.append(f"auto_s_signature:{path}")


def assert_signature_boundary(artifacts: dict[str, bytes]) -> None:
    violations: list[str] = []
    for name, content in sorted(artifacts.items()):
        if name.endswith(".json"):
            try:
                parsed = json.loads(content.decode("utf-8"))
            except (UnicodeDecodeError, json.JSONDecodeError):
                violations.append(f"invalid_json_artifact:{name}")
                continue
            _assert_signature_json(parsed, name, violations)
        elif name.endswith(".docx"):
            try:
                parts = dual_docx._read_parts(content)
                for part_name, blob in parts.items():
                    if part_name.endswith(".xml") and part_name.startswith("word/"):
                        root = dual_docx._parse_xml(blob)
                        text_blob = "\n".join(
                            "".join(t.text or "" for t in paragraph.iter() if dual_docx._local(t) in ("t", "delText"))
                            for paragraph in root.iter() if dual_docx._local(paragraph) == "p"
                        )
                        if S_SIGNATURE_PATTERN.search(text_blob):
                            violations.append(f"auto_s_signature:{name}:{part_name}")
            except Exception:
                violations.append(f"invalid_docx_artifact:{name}")
    if violations:
        raise SignatureBoundaryViolation("signature_boundary_violation", findings=[{"code": "SIGNATURE_BOUNDARY_VIOLATION", "detail": v, "severity": "block"} for v in violations])


def enforce_package_action(action: str) -> None:
    if action in PROHIBITED_PACKAGE_ACTIONS:
        raise SignatureBoundaryViolation(
            "automated_signature_or_filing_blocked",
            findings=[
                {
                    "code": "SIGNATURE_BOUNDARY_VIOLATION",
                    "detail": f"action '{action}' is permanently blocked; a human signs and files",
                    "severity": "block",
                }
            ],
        )


# ---------------------------------------------------------------------------
# Starter deadline schedule + optional ICS
# ---------------------------------------------------------------------------


def _add_months(value: date, months: int) -> date:
    year = value.year + (value.month - 1 + months) // 12
    month = (value.month - 1 + months) % 12 + 1
    day = min(value.day, calendar.monthrange(year, month)[1])
    return date(year, month, day)


def _parse_date(value: Any) -> date | None:
    if not value:
        return None
    if isinstance(value, date) and not isinstance(value, datetime):
        return value
    text = str(value)[:10]
    try:
        return date.fromisoformat(text)
    except ValueError:
        return None


def build_deadline_schedule(
    ir: dual_docx.CanonicalIR,
    filing_kind: FilingKind,
    entity_snapshot: dict[str, Any],
    gate_snapshot: dict[str, Any],
) -> dict[str, Any]:
    priority = ir.priority or {}
    filing_date = _parse_date(ir.filing_date) or _parse_date(priority.get("filing_date")) or _parse_date(priority.get("date"))
    priority_date = _parse_date(priority.get("priority_date")) or _parse_date(priority.get("date")) or filing_date
    if filing_date is None:
        filing_date = _parse_date(ir.timestamp)
    if priority_date is None:
        priority_date = filing_date
    items: list[dict[str, Any]] = []

    def add_item(item_id: str, title: str, due: date | None, rule: str, *, scheduled: bool = True) -> None:
        items.append(
            {
                "id": item_id,
                "title": title,
                "date": due.isoformat() if due else None,
                "scheduled": bool(scheduled and due),
                "basis": "declared filing/priority dates",
                "rule": rule,
                "readOnly": True,
            }
        )

    if filing_kind == "IN_PROVISIONAL":
        add_item(
            "in_complete_or_priority_12m",
            "Complete specification / Paris priority filing due",
            _add_months(filing_date, 12),
            "Patents Act §9 / Rule 24B; 12 months from provisional filing date",
        )
        add_item(
            "in_section39_six_week_wait",
            "Section 39 six-week wait clears for foreign filing",
            filing_date + timedelta(weeks=6),
            "Patents Act §39(1)(b): file in India first and wait at least 6 weeks before foreign filing",
        )
        if bool(gate_snapshot.get("foreignFilingPermitRequired") or gate_snapshot.get("foreign_filing_permit_required")):
            add_item(
                "in_form25_disposal_21d",
                "Form 25 Section 39 permit disposal window",
                filing_date + timedelta(days=21),
                "Patents Rules Rule 71(2): Controller disposes of Form 25 within 21 days",
            )
    elif filing_kind == "IN_COMPLETE":
        add_item(
            "in_priority_12m",
            "Foreign/Paris priority filing window",
            _add_months(priority_date, 12),
            "Paris Convention / Patents Act §135; 12 months from earliest priority date",
        )
        add_item(
            "in_section39_six_week_wait",
            "Section 39 six-week wait clears for foreign filing",
            filing_date + timedelta(weeks=6),
            "Patents Act §39(1)(b): file in India first and wait at least 6 weeks before foreign filing",
        )
        add_item(
            "in_request_examination",
            "Request for examination (Form 18/18A)",
            _add_months(priority_date, 31 if filing_date >= date(2024, 3, 15) else 48),
            "Rule 24B(1): 31 months from priority/filing for applications filed on/after 2024-03-15; 48 months before",
        )
        add_item(
            "in_form27_working_statement",
            "Form 27 commercial working statement (post-grant)",
            None,
            "Rule 131(2) as amended 2024: once every 3 financial years after grant, due within 6 months of block expiry",
            scheduled=False,
        )
    elif filing_kind == "US_PROVISIONAL":
        add_item(
            "us_nonprovisional_12m",
            "US nonprovisional / Paris priority filing due",
            _add_months(filing_date, 12),
            "35 U.S.C. 119(e) / 120; 12 months from provisional filing date",
        )
        add_item(
            "us_foreign_filing_six_month_wait",
            "US foreign filing six-month wait clears",
            _add_months(filing_date, 6),
            "35 U.S.C. 184 / 37 CFR 5.12-5.13: automatic license on filing receipt or 6-month wait",
        )
    else:
        add_item(
            "us_priority_12m",
            "Foreign priority filing window",
            _add_months(priority_date, 12),
            "35 U.S.C. 119(a) / 172; 12 months from earliest priority date",
        )
        add_item(
            "us_foreign_filing_six_month_wait",
            "US foreign filing six-month wait clears",
            _add_months(filing_date, 6),
            "35 U.S.C. 184 / 37 CFR 5.12-5.13: automatic license on filing receipt or 6-month wait",
        )
        add_item(
            "us_nonprovisional_oath",
            "Inventor oath/declaration (37 CFR 1.63/1.64) due",
            None,
            "37 CFR 1.63/1.64; late submission surcharge 37 CFR 1.16(f). Submit with filing.",
            scheduled=False,
        )
    items.sort(key=lambda item: (item["date"] or "9999-12-31", item["id"]))
    return {
        "scheduleVersion": DEADLINE_SCHEDULE_VERSION,
        "readOnly": True,
        "filingKind": filing_kind,
        "generatedFrom": {
            "filingDate": filing_date.isoformat(),
            "priorityDate": priority_date.isoformat(),
        },
        "items": items,
        "disclaimer": "Read-only Phase 1 starter reminders only; not a docketing engine. Verify with a licensed practitioner.",
    }


def _ics_escape(text: str) -> str:
    return (
        text.replace("\\", "\\\\")
        .replace(";", "\\;")
        .replace(",", "\\,")
        .replace("\n", "\\n")
    )


def build_ics(schedule: dict[str, Any], ir: dual_docx.CanonicalIR, filing_kind: FilingKind) -> bytes:
    stamp = ir.timestamp.replace("-", "").replace(":", "")
    if not stamp.endswith("Z"):
        stamp = stamp + "Z"
    stamp = re.sub(r"\.\d+", "", stamp)
    uid_base = hashlib.sha256(
        f"{filing_kind}:{ir.title}:{schedule['generatedFrom']['filingDate']}".encode()
    ).hexdigest()[:16]
    lines = [
        "BEGIN:VCALENDAR",
        "VERSION:2.0",
        "PRODID:-//Patent Studio//Starter Deadlines 1.0//EN",
        "CALSCALE:GREGORIAN",
        "METHOD:PUBLISH",
    ]
    for item in schedule["items"]:
        if not item.get("scheduled") or not item.get("date"):
            continue
        due = item["date"].replace("-", "")
        lines.extend(
            [
                "BEGIN:VEVENT",
                f"UID:{uid_base}-{item['id']}@patent-studio.example",
                f"DTSTAMP:{stamp}",
                f"DTSTART;VALUE=DATE:{due}",
                f"SUMMARY:{_ics_escape(item['title'] + ' (read-only starter reminder)')}",
                f"DESCRIPTION:{_ics_escape(item['rule'])}",
                "END:VEVENT",
            ]
        )
    lines.append("END:VCALENDAR")
    return ("\r\n".join(lines) + "\r\n").encode("utf-8")


# ---------------------------------------------------------------------------
# Manifest, artifact assembly and deterministic offline rebuild
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class BuiltPackage:
    filing_kind: FilingKind
    jurisdiction: str
    artifacts: dict[str, bytes]
    manifest: dict[str, Any]
    manifest_sha256: str
    fee_estimate: dict[str, Any]
    deadline_schedule: dict[str, Any]
    initial_status: str
    ir_revision_hash: str
    ir_json: dict[str, Any]
    gate_snapshot: dict[str, Any]
    entity_snapshot: dict[str, Any]


def _artifact_meta(name: str, content: bytes) -> dict[str, Any]:
    if name.endswith(".docx"):
        kind = "review_redline_docx" if name == "review_redline.docx" else "filing_clean_docx"
        mime = "application/vnd.openxmlformats-officedocument.wordprocessingml.document"
    elif name.endswith(".tiff"):
        kind, mime = "drawings_tiff", "image/tiff"
    elif name.endswith(".pdf"):
        kind, mime = "drawings_pdf", "application/pdf"
    elif name.endswith(".ics"):
        kind, mime = "deadline_ics", "text/calendar"
    elif name.endswith("manifest.json"):
        kind, mime = "filing_manifest", "application/json"
    elif name.startswith("forms/"):
        kind, mime = "official_form_prefill", "application/json"
    elif name.startswith("checklists/"):
        kind, mime = "filing_checklist", "application/json"
    elif name in ("official_fees.json", "starter_deadlines.json", "docket_reminders.json"):
        kind, mime = "structured_data", "application/json"
    else:
        kind, mime = "structured_data", "application/json"
    return {
        "name": name,
        "kind": kind,
        "mimeType": mime,
        "sha256": hashlib.sha256(content).hexdigest(),
        "byteSize": len(content),
    }


def build_package(
    ir: dual_docx.CanonicalIR | dict[str, Any],
    *,
    filing_kind: FilingKind,
    gate_snapshot: dict[str, Any],
    entity_snapshot: dict[str, Any],
    now: datetime | str | date,
    parent_ir: dual_docx.CanonicalIR | dict[str, Any] | None = None,
    preflight_converter: Any | None = None,
    drawings_pdf: bytes | None = None,
) -> BuiltPackage:
    if filing_kind not in FILING_KINDS:
        raise PackageBlocked("unsupported_filing_kind")
    model = ir if isinstance(ir, dual_docx.CanonicalIR) else dual_docx.CanonicalIR.model_validate(ir)
    parent_model = None if parent_ir is None else (
        parent_ir if isinstance(parent_ir, dual_docx.CanonicalIR) else dual_docx.CanonicalIR.model_validate(parent_ir)
    )
    jurisdiction = JURISDICTION_BY_KIND[filing_kind]
    now_dt = _parse_now(now)
    gate = dict(gate_snapshot or {})
    entity = dict(entity_snapshot or {})
    if not gate:
        gate = {"cleared": False, "gates": {}, "blockedReasons": ["gate_snapshot_missing"]}
    if not entity:
        entity = {"jurisdiction": jurisdiction, "entityType": "others" if jurisdiction == "IN" else "large", "proofStatus": "unverified"}

    fee_estimate = estimate_fees(model, filing_kind, entity, gate, now_dt)
    deadline_schedule = build_deadline_schedule(model, filing_kind, entity, gate)
    dual = dual_docx.render_dual_docx(model, jurisdiction, parent=parent_model)
    if dual.blocked or dual.filing_clean is None:
        raise PackageBlocked("filing_clean_blocked", findings=list(dual.findings))
    artifacts: dict[str, bytes] = {
        "filing_clean.docx": dual.filing_clean,
        "official_fees.json": _canonical_json_bytes(fee_estimate),
        "starter_deadlines.json": _canonical_json_bytes(deadline_schedule),
        "starter_deadlines.ics": build_ics(deadline_schedule, model, filing_kind),
    }
    if dual.redline is not None:
        artifacts["review_redline.docx"] = dual.redline
    forms = build_forms(model, filing_kind, fee_estimate, gate, entity)
    for name, payload in forms.items():
        artifacts[name] = _canonical_json_bytes(payload)
    if model.drawings and drawings_pdf is None:
        raise PackageBlocked("drawing_artifact_required")
    if drawings_pdf is not None:
        violations = drawing_render.validate_pdfa(drawings_pdf, expected_sheets=len(model.drawings))
        if violations:
            raise PackageBlocked("drawings_pdfa_invalid", findings=violations)
        # Persist the real approved drawing bytes, never a text placeholder.
        name = "drawings_1_84.pdf" if jurisdiction == "US" else "drawings.pdf"
        artifacts[name] = drawings_pdf
        convert = preflight_converter or drawing_render.tiff_pages_for_pdf
        tiff_pages = convert(drawings_pdf, expected_sheets=len(model.drawings))
        for page_no, tiff in enumerate(tiff_pages, 1):
            _, bitmap = drawing_render.parse_tiff(tiff)
            _, violations = drawing_render.preflight_bitmap(bitmap, sheet_number=page_no)
            if violations:
                raise PackageBlocked("drawing_tiff_preflight_failed", findings=violations)
            artifacts[f"drawings/sheet-{page_no:03d}.tiff"] = tiff
    assert_signature_boundary(artifacts)
    artifact_meta = [_artifact_meta(name, content) for name, content in sorted(artifacts.items())]
    ir_hash = dual_docx.ir_revision_hash(model)
    parent_hash = dual_docx.ir_revision_hash(parent_model) if parent_model is not None else None
    manifest: dict[str, Any] = {
        "manifestVersion": PACKAGE_MANIFEST_VERSION,
        "filingKind": filing_kind,
        "jurisdiction": jurisdiction,
        "adapterVersion": ADAPTER_VERSION,
        "ruleVersion": RULE_VERSION,
        "feeScheduleVersion": FEE_SCHEDULE_VERSION,
        "deadlineScheduleVersion": DEADLINE_SCHEDULE_VERSION,
        "irRevisionHash": ir_hash,
        "parentIrRevisionHash": parent_hash,
        "gateSnapshot": gate,
        "entitySnapshot": entity,
        "officialFeeEstimate": {
            "feeScheduleVersion": fee_estimate["feeScheduleVersion"],
            "currency": fee_estimate["currency"],
            "worstCaseTier": fee_estimate["worstCase"]["tier"],
            "worstCaseTotal": fee_estimate["worstCase"]["total"],
            "verifiedTier": fee_estimate["verified"]["tier"],
            "verifiedStatus": fee_estimate["verified"]["status"],
            "verifiedTotal": fee_estimate["verified"]["total"],
        },
        "artifacts": artifact_meta,
        "signatureFieldsBlank": True,
        "humanSignatureRequired": True,
        "automatedFilingAllowed": False,
        "generatedAt": model.timestamp,
    }
    manifest_bytes = _canonical_json_bytes(manifest)
    manifest_sha = hashlib.sha256(manifest_bytes).hexdigest()
    artifacts["filing_manifest.json"] = manifest_bytes
    # Boundary check the manifest too (it embeds snapshot JSON).
    assert_signature_boundary({"filing_manifest.json": manifest_bytes})
    status = "draft" if gate.get("cleared") is True and not gate.get("blockedReasons") else "blocked"
    return BuiltPackage(
        filing_kind=filing_kind,
        jurisdiction=jurisdiction,
        artifacts=artifacts,
        manifest=manifest,
        manifest_sha256=manifest_sha,
        fee_estimate=fee_estimate,
        deadline_schedule=deadline_schedule,
        initial_status=status,
        ir_revision_hash=ir_hash,
        ir_json=model.model_dump(mode="json"),
        gate_snapshot=gate,
        entity_snapshot=entity,
    )


def verify_manifest(built: BuiltPackage) -> None:
    """Verify artifact SHA-256s and manifest digest for an in-memory build."""
    entries = {entry["name"]: entry for entry in built.manifest["artifacts"]}
    for name, content in built.artifacts.items():
        if name == "filing_manifest.json":
            continue
        entry = entries.get(name)
        if entry is None:
            raise PackageBlocked("manifest_artifact_missing", findings=[{"code": "MANIFEST_HASH_MISMATCH", "detail": name}])
        if entry["sha256"] != hashlib.sha256(content).hexdigest() or entry["byteSize"] != len(content):
            raise PackageBlocked("manifest_hash_mismatch", findings=[{"code": "MANIFEST_HASH_MISMATCH", "detail": name}])
    computed = hashlib.sha256(_canonical_json_bytes(built.manifest)).hexdigest()
    if computed != built.manifest_sha256:
        raise PackageBlocked("manifest_digest_mismatch")


# ---------------------------------------------------------------------------
# PostgreSQL repository (runtime roles with FORCE RLS)
# ---------------------------------------------------------------------------


def _set_context(conn: Connection[Any], tenant_id: str, user_id: str, now: datetime) -> None:
    conn.execute(
        "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true), "
        "set_config('app.now', %s, true)",
        (str(tenant_id), user_id, now.isoformat()),
    )


def store_package(
    conn: Connection[Any],
    built: BuiltPackage,
    *,
    tenant_id: str,
    matter_id: str,
    created_by_user_id: str,
    now: datetime | str | date,
    parent_ir: dual_docx.CanonicalIR | dict[str, Any] | None = None,
) -> str:
    """Persist an immutable package, artifacts and initial lifecycle event."""
    verify_manifest(built)
    now_dt = _parse_now(now)
    with conn.transaction():
        _set_context(conn, tenant_id, created_by_user_id, now_dt)
        package_id = conn.execute(
            """
            INSERT INTO patent.filing_packages
                (tenant_id, matter_id, created_by_user_id, jurisdiction, filing_kind, status,
                 status_changed_at, created_at, updated_at, ir_revision, ir_revision_hash,
                 parent_ir_revision, parent_ir_revision_hash, adapter_version, rule_version,
                 fee_schedule_version, gate_snapshot, entity_snapshot, manifest, manifest_sha256,
                 deadline_schedule)
            VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
            RETURNING package_id
            """,
            (
                tenant_id,
                matter_id,
                created_by_user_id,
                built.jurisdiction,
                built.filing_kind,
                built.initial_status,
                now_dt.isoformat(),
                now_dt.isoformat(),
                now_dt.isoformat(),
                Jsonb(built.ir_json),
                built.ir_revision_hash,
                Jsonb(parent_ir.model_dump(mode="json")) if isinstance(parent_ir, dual_docx.CanonicalIR) else (
                    Jsonb(parent_ir) if parent_ir is not None else None
                ),
                built.manifest["parentIrRevisionHash"],
                ADAPTER_VERSION,
                RULE_VERSION,
                FEE_SCHEDULE_VERSION,
                Jsonb(built.gate_snapshot),
                Jsonb(built.entity_snapshot),
                Jsonb(built.manifest),
                built.manifest_sha256,
                Jsonb(built.deadline_schedule),
            ),
        ).fetchone()["package_id"]
        for name, content in sorted(built.artifacts.items()):
            meta = _artifact_meta(name, content)
            conn.execute(
                """
                INSERT INTO patent.package_artifacts
                    (package_id, tenant_id, matter_id, name, artifact_kind, mime_type,
                     content, content_sha256, byte_size, created_at)
                VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                """,
                (
                    package_id,
                    tenant_id,
                    matter_id,
                    name,
                    meta["kind"],
                    meta["mimeType"],
                    content,
                    meta["sha256"],
                    len(content),
                    now_dt.isoformat(),
                ),
            )
        conn.execute(
            """
            INSERT INTO patent.package_lifecycle_events
                (package_id, tenant_id, matter_id, from_status, to_status, actor_user_id, reason, details, created_at)
            VALUES (%s, %s, %s, 'new', %s, %s, %s, %s, %s)
            """,
            (
                package_id,
                tenant_id,
                matter_id,
                built.initial_status,
                created_by_user_id,
                "package_assembled",
                Jsonb({"manifestSha256": built.manifest_sha256}),
                now_dt.isoformat(),
            ),
        )
    return str(package_id)


def transition_package(
    conn: Connection[Any],
    package_id: str,
    to_status: str,
    *,
    tenant_id: str,
    user_id: str,
    now: datetime | str | date,
    reason: str | None = None,
    human_attested_by: str | None = None,
) -> str:
    if to_status not in PACKAGE_STATUSES:
        raise PackageError("invalid_package_status")
    now_dt = _parse_now(now)
    if to_status == "filed" and not human_attested_by:
        raise PackageError("human_attestation_required")
    with conn.transaction():
        _set_context(conn, tenant_id, user_id, now_dt)
        row = conn.execute(
            "SELECT status FROM patent.filing_packages WHERE package_id = %s FOR UPDATE",
            (package_id,),
        ).fetchone()
        if row is None:
            raise PackageError("package_not_found")
        current = row["status"]
        if to_status not in ALLOWED_TRANSITIONS[current]:
            raise PackageError("invalid_package_transition")
        if to_status == "filed":
            updated = conn.execute(
                """
                UPDATE patent.filing_packages
                   SET status = %s, status_changed_at = %s, updated_at = %s,
                       human_attested_by = %s, human_attested_at = %s
                 WHERE package_id = %s
                """,
                (to_status, now_dt.isoformat(), now_dt.isoformat(), human_attested_by, now_dt.isoformat(), package_id),
            )
        else:
            updated = conn.execute(
                """
                UPDATE patent.filing_packages
                   SET status = %s, status_changed_at = %s, updated_at = %s
                 WHERE package_id = %s
                """,
                (to_status, now_dt.isoformat(), now_dt.isoformat(), package_id),
            )
        if updated.rowcount != 1:
            raise PackageError("package_not_found")
        conn.execute(
            """
            INSERT INTO patent.package_lifecycle_events
                (package_id, tenant_id, matter_id, from_status, to_status, actor_user_id, reason, details, created_at)
            SELECT package_id, tenant_id, matter_id, %s, %s, %s, %s, %s, %s
              FROM patent.filing_packages WHERE package_id = %s
            """,
            (current, to_status, user_id, reason, Jsonb({"humanAttestedBy": human_attested_by} if human_attested_by else {}), now_dt.isoformat(), package_id),
        )
    return to_status


def supersede_stale_packages(
    conn: Connection[Any],
    *,
    tenant_id: str,
    matter_id: str,
    user_id: str,
    versions: dict[str, str],
    gate_snapshot: dict[str, Any],
    entity_snapshot: dict[str, Any],
    now: datetime | str | date,
) -> list[dict[str, str]]:
    now_dt = _parse_now(now)
    with conn.transaction():
        _set_context(conn, tenant_id, user_id, now_dt)
        rows = conn.execute(
            """
            SELECT package_id, reason
              FROM patent.invalidate_stale_filing_packages(%s, %s, %s, %s, %s)
            """,
            (
                matter_id,
                Jsonb(versions),
                Jsonb(gate_snapshot),
                Jsonb(entity_snapshot),
                now_dt.isoformat(),
            ),
        ).fetchall()
    return [{"packageId": str(row["package_id"]), "reason": row["reason"]} for row in rows]


def get_package(conn: Connection[Any], package_id: str) -> dict[str, Any] | None:
    row = conn.execute(
        """
        SELECT package_id, tenant_id, matter_id, created_by_user_id, jurisdiction, filing_kind,
               status, status_changed_at, created_at, updated_at, ir_revision_hash,
               parent_ir_revision_hash, adapter_version, rule_version, fee_schedule_version,
               gate_snapshot, entity_snapshot, manifest, manifest_sha256, deadline_schedule,
               superseded_by, invalidation_reason, human_attested_by, human_attested_at
          FROM patent.filing_packages WHERE package_id = %s
        """,
        (package_id,),
    ).fetchone()
    return dict(row) if row is not None else None


def get_artifact(conn: Connection[Any], package_id: str, name: str) -> dict[str, Any] | None:
    row = conn.execute(
        """
        SELECT a.name, a.artifact_kind, a.mime_type, a.content, a.content_sha256, a.byte_size,
               p.status, p.superseded_by, p.invalidation_reason
          FROM patent.package_artifacts a JOIN patent.filing_packages p ON p.package_id = a.package_id
         WHERE a.package_id = %s AND a.name = %s
        """,
        (package_id, name),
    ).fetchone()
    if row is None:
        return None
    if row["status"] == "superseded":
        return None
    return dict(row)
