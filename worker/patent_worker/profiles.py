"""Pure Phase 3 international profile helpers for the worker.

The web application owns profile orchestration and database operations. This
module provides deterministic, dependency-free (stdlib + python-docx) helpers
for package artifacts, claim linters, Art. 123(2) audits, fee estimates and
local-agent handoff building blocks so worker-side rendering and eval hooks can
run offline without model or network access.
"""

from __future__ import annotations

import base64
import calendar
import hashlib
import io
import json
import re
import zipfile
from collections.abc import Mapping, Sequence
from datetime import date, datetime, timezone
from decimal import Decimal, ROUND_HALF_UP
from typing import Any

from docx import Document


class ProfileBlocked(Exception):
    """A deterministic profile guard blocked an operation."""

    def __init__(self, code: str, message: str, *, details: Any = None):
        super().__init__(message)
        self.code = code
        self.message = message
        self.details = details


# ---------------------------------------------------------------------------
# Canonical JSON / hashing / deterministic DOCX
# ---------------------------------------------------------------------------


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sha256_hex(data: bytes | str) -> str:
    if isinstance(data, str):
        data = data.encode("utf-8")
    return hashlib.sha256(data).hexdigest()


def hash_canonical(value: Any) -> str:
    return sha256_hex(canonical_json(value))


def _xml_escape(value: str) -> str:
    return (
        value.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
        .replace('"', "&quot;").replace("'", "&apos;")
    )


def _docx_paragraph(text: str, *, bold: bool = False) -> str:
    if not text:
        return "<w:p/>"
    props = "<w:rPr><w:b/></w:rPr>" if bold else ""
    return f'<w:p><w:r>{props}<w:t xml:space="preserve">{_xml_escape(text)}</w:t></w:r></w:p>'


def render_docx(
    title: str | None,
    paragraphs: Sequence[str],
    *,
    watermark: str | None = None,
    blank_signature_block: bool = False,
) -> bytes:
    """Render a deterministic minimal OOXML DOCX artifact."""
    rendered: list[str] = []
    if watermark:
        rendered.append(_docx_paragraph(watermark, bold=True))
    if title:
        rendered.append(_docx_paragraph(title, bold=True))
    for paragraph in paragraphs:
        rendered.append(_docx_paragraph(paragraph))
    if blank_signature_block:
        rendered.extend([
            _docx_paragraph("Signature: ______________________________"),
            _docx_paragraph("Name (print): __________________________"),
            _docx_paragraph("Date: __________________________________"),
        ])
    if watermark:
        rendered.append(_docx_paragraph(watermark, bold=True))
    document_xml = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:body>'
        + "".join(rendered)
        + '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1440" w:right="1440" w:bottom="1440" w:left="1440" w:header="708" w:footer="708" w:gutter="0"/></w:sectPr></w:body></w:document>'
    )
    content_types = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">'
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>'
        '<Default Extension="xml" ContentType="application/xml"/>'
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>'
        '<Override PartName="/word/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml"/></Types>'
    )
    root_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>'
    )
    doc_rels = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">'
        '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>'
    )
    styles = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'
        '<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">'
        '<w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:rPr><w:sz w:val="22"/></w:rPr></w:style></w:styles>'
    )
    entries = [
        ("[Content_Types].xml", content_types),
        ("_rels/.rels", root_rels),
        ("word/_rels/document.xml.rels", doc_rels),
        ("word/document.xml", document_xml),
        ("word/styles.xml", styles),
    ]
    output = io.BytesIO()
    with zipfile.ZipFile(output, "w", compression=zipfile.ZIP_STORED) as archive:
        for name, data in entries:
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_STORED
            info.external_attr = 0
            archive.writestr(info, data.encode("utf-8"))
    return output.getvalue()


def docx_text(payload: bytes) -> list[str]:
    """Extract paragraph plain text using python-docx (test/support helper)."""
    document = Document(io.BytesIO(payload))
    return [paragraph.text for paragraph in document.paragraphs]


def _artifact(name: str, media_type: str, role: str, content: bytes, *, pass_through: bool = False) -> dict[str, Any]:
    return {
        "name": name,
        "mediaType": media_type,
        "role": role,
        "content": content,
        "sha256": sha256_hex(content),
        "byteSize": len(content),
        "passThrough": pass_through,
        "transformed": not pass_through,
    }


def _json_artifact(name: str, role: str, value: Any) -> dict[str, Any]:
    return _artifact(name, "application/json", role, canonical_json(value).encode("utf-8"))


def _docx_artifact(name: str, role: str, title: str | None, paragraphs: Sequence[str], **kwargs: Any) -> dict[str, Any]:
    return _artifact(
        name,
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        role,
        render_docx(title, paragraphs, **kwargs),
    )


def artifact_descriptor(artifact: Mapping[str, Any]) -> dict[str, Any]:
    return {
        "name": artifact["name"],
        "mediaType": artifact["mediaType"],
        "role": artifact["role"],
        "sha256": artifact["sha256"],
        "byteSize": artifact["byteSize"],
        "passThrough": artifact["passThrough"],
        "transformed": artifact["transformed"],
    }


# ---------------------------------------------------------------------------
# Fee estimator
# ---------------------------------------------------------------------------


def _round_currency(value: float, decimals: int) -> float:
    quantum = Decimal(1).scaleb(-decimals)
    return float(Decimal(str(value)).quantize(quantum, rounding=ROUND_HALF_UP))


def estimate_official_fees(
    schedule: Mapping[str, Any],
    facts: Mapping[str, Any],
    *,
    fx: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    """Data-driven local-currency official fee estimate (agent fees excluded)."""
    currency = schedule.get("currency")
    if currency not in ("CHF", "EUR", "CNY", "JPY", "KRW"):
        raise ProfileBlocked("invalid_fee_schedule", "Unsupported local currency.")
    decimals = schedule.get("decimals")
    if not isinstance(decimals, int) or decimals < 0 or decimals > 4:
        raise ProfileBlocked("invalid_fee_schedule", "Invalid decimal policy.")
    items = schedule.get("items")
    if not isinstance(items, list) or not items:
        raise ProfileBlocked("invalid_fee_schedule", "Fee schedule items required.")
    page_count = float(facts.get("pageCount", 0) or 0)
    claim_count = float(facts.get("claimCount", 0) or 0)
    designated = float(facts.get("designatedStateCount", 0) or 0)
    lines: list[dict[str, Any]] = []
    for item in items:
        applies = item.get("appliesWhen") or {}
        if applies.get("ro") and applies["ro"] != facts.get("ro"):
            continue
        if applies.get("isa") and applies["isa"] != facts.get("isa"):
            continue
        if applies.get("jurisdiction") and applies["jurisdiction"] != facts.get("jurisdiction"):
            continue
        basis = item["basis"]
        threshold = float(item.get("threshold", 0) or 0)
        if basis == "per_page_over":
            quantity = max(0.0, page_count - threshold)
        elif basis == "per_claim_over":
            quantity = max(0.0, claim_count - threshold)
        elif basis == "per_claim":
            quantity = claim_count
        elif basis == "per_designated_state":
            quantity = designated
        elif basis == "flat":
            quantity = 1.0
        else:
            raise ProfileBlocked("invalid_fee_schedule", f"Unknown fee basis {basis}.")
        if basis != "flat" and quantity == 0:
            continue
        amount = float(item["amount"])
        verified_amount = float(item.get("verifiedAmount", item["amount"]))
        lines.append({
            "code": item["code"],
            "label": item["label"],
            "quantity": quantity,
            "unitAmount": amount,
            "amount": _round_currency(amount * quantity, decimals),
            "verifiedUnitAmount": verified_amount,
            "verifiedAmount": _round_currency(verified_amount * quantity, decimals),
        })
    if not lines:
        raise ProfileBlocked("fee_schedule_no_applicable_items", "No fee schedule items apply.")
    worst_total = _round_currency(sum(line["amount"] for line in lines), decimals)
    verified_total = _round_currency(sum(line["verifiedAmount"] for line in lines), decimals)
    effective_fx = fx if fx is not None else schedule.get("fx")
    fx_result = None
    if effective_fx is not None:
        rate = effective_fx.get("rateToUsd")
        captured = effective_fx.get("capturedAt")
        if not isinstance(rate, (int, float)) or rate <= 0 or not isinstance(captured, str) or not captured:
            raise ProfileBlocked("invalid_fx_timestamp", "FX requires a positive rate and capturedAt timestamp.")
        try:
            datetime.fromisoformat(captured.replace("Z", "+00:00"))
        except ValueError as error:
            raise ProfileBlocked("invalid_fx_timestamp", "FX capturedAt must be an ISO timestamp.") from error
        fx_result = {
            "rateToUsd": float(rate),
            "capturedAt": captured,
            "worstCaseUsd": _round_currency(worst_total * float(rate), 2),
            "verifiedUsd": _round_currency(verified_total * float(rate), 2),
        }
    verified_eligible = facts.get("verifiedEntityEvidence") is True
    return {
        "scheduleId": schedule.get("scheduleId"),
        "scheduleVersion": schedule.get("version"),
        "currency": currency,
        "decimals": decimals,
        "effectiveFrom": schedule.get("effectiveFrom"),
        "tiers": {
            "worstCase": {"total": worst_total, "lines": lines},
            "verified": {"total": verified_total, "lines": lines},
        },
        "verifiedEligible": verified_eligible,
        "defaultTier": "verified" if verified_eligible else "worstCase",
        "fx": fx_result,
        "excludesAgentAndAttorneyFees": True,
        "excludedFeeCategories": ["agent_fees", "attorney_fees"],
    }


DEFAULT_FEE_SCHEDULES: dict[str, dict[str, Any]] = {
    "pct-chapter-i-en": {
        "scheduleId": "pct-fees-2026.1", "version": "2026.1", "currency": "CHF", "decimals": 2,
        "effectiveFrom": "2026-01-01",
        "items": [
            {"code": "transmittal_fee", "label": "Transmittal fee", "basis": "flat", "amount": 150, "verifiedAmount": 150},
            {"code": "international_filing_fee", "label": "International filing fee", "basis": "flat", "amount": 1330, "verifiedAmount": 133},
            {"code": "search_fee_isa_ep", "label": "Search fee ISA/EP", "basis": "flat", "amount": 1845, "verifiedAmount": 1845, "appliesWhen": {"isa": "ISA/EP"}},
            {"code": "search_fee_isa_us", "label": "Search fee ISA/US", "basis": "flat", "amount": 1940, "verifiedAmount": 1940, "appliesWhen": {"isa": "ISA/US"}},
            {"code": "search_fee_isa_in", "label": "Search fee ISA/IN", "basis": "flat", "amount": 620, "verifiedAmount": 620, "appliesWhen": {"isa": "ISA/IN"}},
            {"code": "page_fee_over_30", "label": "Page fee over 30 sheets", "basis": "per_page_over", "threshold": 30, "amount": 15, "verifiedAmount": 2},
            {"code": "electronic_filing_reduction", "label": "Electronic filing reduction", "basis": "flat", "amount": -100, "verifiedAmount": -100},
        ],
    },
    "epo": {
        "scheduleId": "epo-fees-2026.1", "version": "2026.1", "currency": "EUR", "decimals": 2,
        "effectiveFrom": "2026-01-01",
        "items": [
            {"code": "filing_fee", "label": "Filing fee", "basis": "flat", "amount": 135, "verifiedAmount": 135},
            {"code": "search_fee", "label": "Search fee", "basis": "flat", "amount": 1520, "verifiedAmount": 1520},
            {"code": "designation_fee", "label": "Designation fee", "basis": "flat", "amount": 685, "verifiedAmount": 685},
            {"code": "examination_fee", "label": "Examination fee", "basis": "flat", "amount": 1915, "verifiedAmount": 1915},
            {"code": "claims_fee_over_15", "label": "Claims fee over 15", "basis": "per_claim_over", "threshold": 15, "amount": 275, "verifiedAmount": 275},
            {"code": "page_fee_over_35", "label": "Page fee over 35", "basis": "per_page_over", "threshold": 35, "amount": 17, "verifiedAmount": 17},
        ],
    },
    "cn-national-phase": {
        "scheduleId": "cn-fees-2026.1", "version": "2026.1", "currency": "CNY", "decimals": 2,
        "effectiveFrom": "2026-01-01",
        "items": [
            {"code": "filing_fee", "label": "Filing fee", "basis": "flat", "amount": 900, "verifiedAmount": 135},
            {"code": "substantive_examination_fee", "label": "Substantive examination fee", "basis": "flat", "amount": 2500, "verifiedAmount": 375},
            {"code": "claim_fee_over_10", "label": "Claims fee over 10", "basis": "per_claim_over", "threshold": 10, "amount": 150, "verifiedAmount": 23},
            {"code": "page_fee_over_30", "label": "Page fee over 30", "basis": "per_page_over", "threshold": 30, "amount": 50, "verifiedAmount": 8},
            {"code": "publication_fee", "label": "Publication fee", "basis": "flat", "amount": 50, "verifiedAmount": 50},
        ],
    },
    "jp-national-phase": {
        "scheduleId": "jp-fees-2026.1", "version": "2026.1", "currency": "JPY", "decimals": 0,
        "effectiveFrom": "2026-01-01",
        "items": [
            {"code": "filing_fee", "label": "Filing fee", "basis": "flat", "amount": 14000, "verifiedAmount": 7000},
            {"code": "request_examination_fee", "label": "Request for examination fee", "basis": "flat", "amount": 138000, "verifiedAmount": 69000},
            {"code": "examination_claim_fee", "label": "Examination claim fee", "basis": "per_claim", "amount": 4000, "verifiedAmount": 2000},
            {"code": "page_fee_over_30", "label": "Page fee over 30", "basis": "per_page_over", "threshold": 30, "amount": 1200, "verifiedAmount": 600},
        ],
    },
    "kr-national-phase": {
        "scheduleId": "kr-fees-2026.1", "version": "2026.1", "currency": "KRW", "decimals": 0,
        "effectiveFrom": "2026-01-01",
        "items": [
            {"code": "filing_fee", "label": "Filing fee", "basis": "flat", "amount": 46000, "verifiedAmount": 23000},
            {"code": "examination_request_fee", "label": "Examination request fee", "basis": "flat", "amount": 166000, "verifiedAmount": 83000},
            {"code": "claim_fee_over_1", "label": "Claim fee over 1", "basis": "per_claim_over", "threshold": 1, "amount": 51000, "verifiedAmount": 25500},
            {"code": "registration_fee", "label": "Registration fee", "basis": "flat", "amount": 20000, "verifiedAmount": 10000},
        ],
    },
}


# ---------------------------------------------------------------------------
# Canonical IR helpers
# ---------------------------------------------------------------------------


def canonical_segments(ir: Mapping[str, Any]) -> list[dict[str, Any]]:
    explicit = ir.get("segments")
    if isinstance(explicit, list) and explicit:
        return [
            {
                "id": segment["id"], "kind": segment["kind"], "text": segment["text"],
                **({"claimId": segment["claimId"]} if segment.get("claimId") else {}),
                **({"figureId": segment["figureId"]} if segment.get("figureId") else {}),
            }
            for segment in explicit
        ]
    segments: list[dict[str, Any]] = [
        {"id": "SEG.TITLE", "kind": "title", "text": ir["title"]},
        {"id": "SEG.ABSTRACT", "kind": "abstract", "text": ir["abstract"]},
    ]
    paragraphs = [part.strip() for part in re.split(r"\n\s*\n|\r\n\s*\r\n", ir["description"]) if part.strip()]
    for index, text in enumerate(paragraphs, 1):
        segments.append({"id": f"SEG.DESC.{index:04d}", "kind": "description", "text": text})
    for claim in sorted(ir["claims"], key=lambda entry: entry["number"]):
        segments.append({
            "id": f"SEG.CLAIM.C{claim['number']}", "kind": "claim", "text": claim["text"], "claimId": claim["id"],
        })
    for drawing in sorted(ir.get("drawings") or [], key=lambda entry: entry["figureId"]):
        segments.append({
            "id": f"SEG.FIG.{drawing['figureId']}", "kind": "drawing_caption",
            "text": drawing["caption"], "figureId": drawing["figureId"],
        })
    return segments


def canonical_ir_hash(ir: Mapping[str, Any]) -> str:
    payload = {key: value for key, value in ir.items() if key != "irSha256"}
    return hash_canonical(payload)


def _decode_base64(value: Any, label: str) -> bytes:
    if not isinstance(value, str) or not value:
        raise ProfileBlocked("invalid_artifact", f"{label} requires base64 content.")
    try:
        return base64.b64decode(value, validate=True)
    except Exception as error:
        raise ProfileBlocked("invalid_artifact", f"{label} base64 content is malformed.") from error


def validate_drawing_passthrough(entries: Sequence[Mapping[str, Any]] | None) -> list[dict[str, Any]]:
    artifacts: list[dict[str, Any]] = []
    for entry in entries or []:
        if entry.get("pdfaConformance") != "PDF/A-1b":
            raise ProfileBlocked("drawing_pdfa1b_required", "Drawing pass-through requires PDF/A-1b only.")
        content = _decode_base64(entry.get("contentBase64"), "drawing")
        if not content.startswith(b"%PDF-1.4"):
            raise ProfileBlocked("drawing_pdfa1b_required", "Drawing PDF must be PDF 1.4 / PDF/A-1b.")
        body = content.decode("latin-1")
        if not re.search(r'pdfaid:part\s*=\s*["\']1["\']', body):
            raise ProfileBlocked("drawing_pdfa1b_required", "Drawing PDF lacks PDF/A-1b part 1 metadata.")
        if not re.search(r'pdfaid:conformance\s*=\s*["\']B["\']', body, re.I):
            raise ProfileBlocked("drawing_pdfa1b_required", "Drawing PDF lacks PDF/A-1b conformance B metadata.")
        computed = sha256_hex(content)
        if isinstance(entry.get("sha256"), str) and entry["sha256"] != computed:
            raise ProfileBlocked("artifact_hash_mismatch", "Drawing pass-through hash mismatch.")
        artifacts.append(_artifact(
            f"drawings/{entry['fileName'].strip()}",
            entry.get("mediaType") or "application/pdf",
            "drawing-ir-pdfa1b",
            content,
            pass_through=True,
        ))
    return artifacts


def validate_st26_passthrough(entry: Mapping[str, Any] | None) -> dict[str, Any] | None:
    if entry is None:
        return None
    if entry.get("standard") != "ST.26":
        raise ProfileBlocked("st26_standard_required", "Sequence listing must declare ST.26.")
    if not str(entry.get("fileName", "")).lower().endswith(".xml"):
        raise ProfileBlocked("invalid_st26_artifact", "ST.26 sequence listing must be an .xml file.")
    content = _decode_base64(entry.get("contentBase64"), "sequence listing")
    text = content.decode("utf-8", errors="replace")
    if "<SequenceListing" not in text or "ST.26" not in text:
        raise ProfileBlocked("st26_standard_required", "ST.26 XML is malformed.")
    computed = sha256_hex(content)
    if isinstance(entry.get("sha256"), str) and entry["sha256"] != computed:
        raise ProfileBlocked("artifact_hash_mismatch", "ST.26 pass-through hash mismatch.")
    return _artifact(
        f"sequence-listing/{entry['fileName'].strip()}",
        entry.get("mediaType") or "application/xml",
        "st26-sequence-listing",
        content,
        pass_through=True,
    )


# ---------------------------------------------------------------------------
# PCT Chapter I
# ---------------------------------------------------------------------------

PCT_RO_OPTIONS = ("RO/IB", "RO/IN", "RO/US", "RO/EP")
PCT_ISA_OPTIONS = ("ISA/EP", "ISA/US", "ISA/IN")
PCT_RO_ISA_MATRIX: dict[str, dict[str, tuple[bool, str]]] = {
    "RO/IB": {
        "ISA/EP": (True, "IB receives applications eligible for the European ISA."),
        "ISA/US": (True, "IB receives applications eligible for the USPTO ISA."),
        "ISA/IN": (True, "IB receives applications eligible for the Indian ISA."),
    },
    "RO/IN": {
        "ISA/EP": (True, "Indian RO accepts ISA/EP for eligible applicants."),
        "ISA/US": (False, "ISA/US is not competent for RO/IN filings."),
        "ISA/IN": (True, "Indian RO accepts the Indian ISA."),
    },
    "RO/US": {
        "ISA/EP": (False, "ISA/EP is not competent for RO/US filings."),
        "ISA/US": (True, "USPTO RO accepts the USPTO ISA."),
        "ISA/IN": (False, "ISA/IN is not competent for RO/US filings."),
    },
    "RO/EP": {
        "ISA/EP": (True, "EPO RO accepts the EPO ISA."),
        "ISA/US": (False, "ISA/US is not competent for RO/EP filings."),
        "ISA/IN": (False, "ISA/IN is not competent for RO/EP filings."),
    },
}


def validate_pct_ro_isa_pair(ro: Any, isa: Any) -> tuple[str, str, str]:
    if not isinstance(ro, str) or not isinstance(isa, str) or not ro.strip() or not isa.strip():
        raise ProfileBlocked("pct_ro_isa_requires_pinned_pair", "Pin both RO and ISA explicitly.")
    if ro not in PCT_RO_OPTIONS or isa not in PCT_ISA_OPTIONS:
        raise ProfileBlocked("pct_ro_isa_pair_ineligible", "RO/ISA pair is outside the matrix.", details={"ro": ro, "isa": isa})
    eligible, rationale = PCT_RO_ISA_MATRIX[ro][isa]
    if not eligible:
        raise ProfileBlocked("pct_ro_isa_pair_ineligible", rationale, details={"ro": ro, "isa": isa})
    return ro, isa, rationale


def add_months_clamped(value: date, months: int) -> date:
    month_index = value.month - 1 + months
    year = value.year + month_index // 12
    month = month_index % 12 + 1
    day = min(value.day, calendar.monthrange(year, month)[1])
    return date(year, month, day)


def compute_pct_deadlines(filing_date: str, priority_date: str | None = None) -> list[dict[str, Any]]:
    filing = date.fromisoformat(filing_date)
    priority = date.fromisoformat(priority_date) if priority_date else filing
    isr = max(add_months_clamped(priority, 16), add_months_clamped(filing, 9))
    return [
        {"code": "priority_period", "basis": "priorityDate", "date": add_months_clamped(priority, 12).isoformat(), "ruleVersion": "pct-deadlines-2026.1"},
        {"code": "isr_written_opinion", "basis": "max(priorityDate+16m, filingDate+9m)", "date": isr.isoformat(), "ruleVersion": "pct-deadlines-2026.1"},
        {"code": "international_publication", "basis": "priorityDate", "date": add_months_clamped(priority, 18).isoformat(), "ruleVersion": "pct-deadlines-2026.1"},
        {"code": "article_19_amendment", "basis": "priorityDate", "date": add_months_clamped(priority, 19).isoformat(), "ruleVersion": "pct-deadlines-2026.1"},
        {"code": "national_phase_entry_30m", "basis": "priorityDate", "date": add_months_clamped(priority, 30).isoformat(), "ruleVersion": "pct-deadlines-2026.1"},
    ]


def build_epct_checklist(ro: str, isa: str, *, has_drawings: bool, has_sequence_listing: bool) -> list[dict[str, Any]]:
    return [
        {"id": "epct_manual_account", "required": True, "manual": True, "note": "Sign in manually; ePCT credentials are never stored and submissions are never automated."},
        {"id": "upload_ro_101", "required": True, "manual": True, "note": "Upload the PCT/RO/101 draft."},
        {"id": "upload_claims_description", "required": True, "manual": True, "note": "Upload Rules 6/8/11 DOCX artifacts."},
        {"id": "upload_drawings", "required": has_drawings, "manual": True, "note": "Upload PDF/A-1b pass-through drawings."},
        {"id": "upload_sequence_listing", "required": has_sequence_listing, "manual": True, "note": "Upload ST.26 pass-through XML."},
        {"id": "pay_pct_fees", "required": True, "manual": True, "note": "Pay official fees manually; agent fees excluded."},
        {"id": "pin_ro_isa", "required": True, "manual": True, "note": f"Confirm pinned {ro} / {isa}."},
    ]


def build_pct_chapter_i_package(
    ir: Mapping[str, Any],
    *,
    ro: str,
    isa: str,
    verification_id: str,
    fee_schedule: Mapping[str, Any] | None = None,
    drawings: Sequence[Mapping[str, Any]] | None = None,
    sequence_listing: Mapping[str, Any] | None = None,
    page_count: int | None = None,
    entity_verified: bool = False,
) -> dict[str, Any]:
    if str(ir.get("sourceLanguage", "")).lower() != "en":
        raise ProfileBlocked("pct_english_source_required", "PCT Chapter I accepts English canonical IR only.")
    ro, isa, rationale = validate_pct_ro_isa_pair(ro, isa)
    schedule = fee_schedule or DEFAULT_FEE_SCHEDULES["pct-chapter-i-en"]
    drawing_artifacts = validate_drawing_passthrough(drawings)
    if ir.get("drawings") and not drawing_artifacts:
        raise ProfileBlocked("drawing_ir_pass_through_required", "Drawing IR PDF/A-1b pass-through required.")
    sequence_artifact = validate_st26_passthrough(sequence_listing)
    text_length = len(" ".join([ir["title"], ir["abstract"], ir["description"], *[claim["text"] for claim in ir["claims"]]]))
    pages = page_count if page_count is not None else max(1, -(-text_length // 2400))
    fee_estimate = estimate_official_fees(schedule, {
        "pageCount": pages,
        "claimCount": len(ir["claims"]),
        "independentClaimCount": sum(1 for claim in ir["claims"] if claim["type"] == "independent"),
        "verifiedEntityEvidence": entity_verified,
        "ro": ro,
        "isa": isa,
    })
    filing_date = (ir.get("internationalApplication") or {}).get("internationalFilingDate") or ir.get("filingDate")
    if not filing_date:
        raise ProfileBlocked("pct_dates_required", "PCT package requires an international filing date.")
    deadlines = compute_pct_deadlines(filing_date, ir.get("priorityDate"))
    checklist = build_epct_checklist(ro, isa, has_drawings=bool(ir.get("drawings")), has_sequence_listing=sequence_artifact is not None)
    artifacts = [
        _json_artifact("pct-ro-101-draft.json", "pct-ro-101-draft", {
            "form": "PCT/RO/101", "ro": ro, "isa": isa, "language": "en",
            "title": ir["title"], "claimCount": len(ir["claims"]),
            "signatureBlock": "blank — human signature required in ePCT",
            "epctCredentialsStored": False, "epctSubmissionAutomated": False,
        }),
        _docx_artifact("pct-rule-6-claims.docx", "pct-rule-6-claims-docx", "Claims (PCT Rule 6)",
                       [f"{claim['number']}. {claim['text']}" for claim in sorted(ir["claims"], key=lambda item: item["number"])]),
        _docx_artifact("pct-rule-8-abstract.docx", "pct-rule-8-abstract-docx", "Abstract (PCT Rule 8)", [ir["abstract"]]),
        _docx_artifact("pct-rule-11-physical.docx", "pct-rule-11-physical-docx", "Physical Requirements (PCT Rule 11) — Checklist", [
            "Format: A4 portrait.", "Language: English only.", "Signature: blank; manual ePCT submission only.",
        ]),
        *drawing_artifacts,
    ]
    if sequence_artifact:
        artifacts.append(sequence_artifact)
    artifacts.extend([
        _json_artifact("pct-fee-estimate.json", "fee-estimate", fee_estimate),
        _json_artifact("pct-deadlines.json", "pct-deadlines", {"ruleVersion": "pct-deadlines-2026.1", "deadlines": deadlines}),
        _json_artifact("epct-checklist.json", "epct-checklist", {
            "checklist": checklist, "epctCredentialsAllowed": False, "epctSubmissionAutomated": False,
        }),
    ])
    descriptors = [artifact_descriptor(artifact) for artifact in artifacts]
    manifest = {
        "manifestVersion": "profile-package-manifest.v1",
        "profileKey": "pct-chapter-i-en",
        "profileVersion": "2026.1",
        "routeKind": "pct_chapter_i",
        "language": "en",
        "ro": ro,
        "isa": isa,
        "roIsaEligibility": rationale,
        "irRevisionId": ir["irRevisionId"],
        "irSha256": canonical_ir_hash(ir),
        "verificationId": verification_id,
        "feeEstimate": fee_estimate,
        "deadlines": deadlines,
        "epctChecklist": checklist,
        "epctCredentialsStored": False,
        "epctSubmissionAutomated": False,
        "zeroAutonomousFiling": True,
        "signatures": "blank",
        "artifacts": descriptors,
    }
    return {
        "artifacts": artifacts,
        "artifactDescriptors": descriptors,
        "manifest": manifest,
        "manifestSha256": hash_canonical(manifest),
        "feeEstimate": fee_estimate,
        "deadlines": deadlines,
    }


# ---------------------------------------------------------------------------
# EPO linters / Art. 123(2) / MyEPO / package
# ---------------------------------------------------------------------------

EPC_CONTRACTING_STATES = frozenset({
    "AL", "AT", "BE", "BG", "CH", "CY", "CZ", "DE", "DK", "EE", "ES", "FI", "FR", "GB",
    "GR", "HR", "HU", "IE", "IS", "IT", "LI", "LT", "LU", "LV", "MC", "ME", "MK", "MT",
    "NL", "NO", "PL", "PT", "RO", "RS", "SE", "SI", "SK", "SM", "TR",
})
_COUNTRY_CODES = {
    "GERMANY": "DE", "FRANCE": "FR", "UNITED KINGDOM": "GB", "UK": "GB", "NETHERLANDS": "NL",
    "UNITED STATES": "US", "UNITED STATES OF AMERICA": "US", "USA": "US", "INDIA": "IN",
    "CHINA": "CN", "JAPAN": "JP", "SOUTH KOREA": "KR", "REPUBLIC OF KOREA": "KR",
}
_EPO_DELIMITERS = (
    re.compile(r"\bcharacteri[sz]ed in that\b", re.I),
    re.compile(r"\bdadurch gekennzeichnet,?\s*dass\b", re.I),
    re.compile(r"\bcaract[ée]ris[ée] en ce que\b", re.I),
)


def normalize_state_code(value: Any) -> str | None:
    if not isinstance(value, str) or not value.strip():
        return None
    upper = value.strip().upper()
    return _COUNTRY_CODES.get(upper, upper)


def evaluate_epo_representative_gate(
    applicants: Sequence[Mapping[str, Any]],
    representative: Mapping[str, Any] | None,
) -> dict[str, Any]:
    findings: list[dict[str, Any]] = []
    if not applicants:
        findings.append({"code": "EPO_APPLICANT_REQUIRED", "severity": "block", "message": "Applicant required."})
    states = [normalize_state_code(item.get("residenceState") or item.get("residenceCountry")) for item in applicants]
    has_epc = any(state in EPC_CONTRACTING_STATES for state in states if state)
    has_non_epc = any(state is None or state not in EPC_CONTRACTING_STATES for state in states)
    if has_non_epc and representative is None:
        findings.append({"code": "EPO_ART_133_2_REPRESENTATIVE_REQUIRED", "severity": "block", "message": "Non-EPC applicant requires a representative under Art. 133(2) EPC."})
    if representative is not None:
        if not (representative.get("isEuropeanPatentAttorney") is True and representative.get("credentialActive") is True):
            findings.append({"code": "EPO_ART_134_EUROPEAN_PATENT_ATTORNEY_REQUIRED", "severity": "block", "message": "Representation requires an active European Patent Attorney under Art. 134 EPC."})
    return {
        "ok": not findings,
        "representativeRequired": has_non_epc,
        "hasNonEpcApplicant": has_non_epc,
        "hasEpcApplicant": has_epc,
        "findings": findings,
        "poaRequired": not findings and representative is not None,
    }


def lint_epo_rule43_1(claims: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    for claim in claims:
        if claim.get("type") != "independent":
            continue
        text = claim["text"]
        hits = []
        for pattern in _EPO_DELIMITERS:
            for match in pattern.finditer(text):
                hits.append((match.start(), match.end()))
        hits.sort()
        if not hits:
            findings.append({"code": "EPO_RULE_43_1_TWO_PART_MISSING", "claimId": claim["id"], "severity": "block"})
            continue
        if len(hits) > 1:
            findings.append({"code": "EPO_RULE_43_1_MULTIPLE_DELIMITERS", "claimId": claim["id"], "severity": "block"})
            continue
        start, end = hits[0]
        if len(text[:start].strip()) < 3:
            findings.append({"code": "EPO_RULE_43_1_PREAMBLE_MISSING", "claimId": claim["id"], "severity": "block"})
        if len(text[end:].strip()) < 3:
            findings.append({"code": "EPO_RULE_43_1_CHARACTERISING_MISSING", "claimId": claim["id"], "severity": "block"})
    return findings


def lint_epo_rule43_7(claims: Sequence[Mapping[str, Any]], reference_signs: Sequence[str] = ()) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    declared = {str(sign).strip().lower() for sign in reference_signs if str(sign).strip()}
    for claim in claims:
        declared.update(str(sign).strip().lower() for sign in claim.get("referenceSigns", []) if str(sign).strip())
    for claim in claims:
        text = claim["text"]
        parenthesized = {match.group(1).lower() for match in re.finditer(r"\(\s*([0-9]+[a-z]?)\s*\)", text, re.I)}
        if declared:
            for sign in sorted(parenthesized - declared):
                findings.append({"code": "EPO_RULE_43_7_UNKNOWN_REFERENCE_SIGN", "claimId": claim["id"], "severity": "block", "detail": {"sign": sign}})
        for match in re.finditer(r"[\[{]\s*([0-9]+[a-z]?)\s*[\]}]", text, re.I):
            findings.append({"code": "EPO_RULE_43_7_UNPARENTHESIZED_REFERENCE_SIGN", "claimId": claim["id"], "severity": "block", "detail": {"sign": match.group(1)}})
        for sign in sorted(declared):
            if not re.fullmatch(r"[0-9]+[a-z]?", sign, re.I):
                continue
            for match in re.finditer(rf"(?<![0-9a-zA-Z]){re.escape(sign)}(?![0-9a-zA-Z])", text, re.I):
                before = text[:match.start()]
                after = text[match.end():]
                if not (re.search(r"\(\s*$", before) and re.match(r"^\s*\)", after)):
                    findings.append({"code": "EPO_RULE_43_7_UNPARENTHESIZED_REFERENCE_SIGN", "claimId": claim["id"], "severity": "block", "detail": {"sign": sign}})
    return findings


def run_epo_claim_linters(claims: Sequence[Mapping[str, Any]], reference_signs: Sequence[str] = ()) -> dict[str, Any]:
    findings = lint_epo_rule43_1(claims) + lint_epo_rule43_7(claims, reference_signs)
    return {"ok": not findings, "findings": findings}


def _normalize_application_text(value: str) -> str:
    working = re.sub(r"^\s*(?:claim\s+)?\d+\s*[.):]?\s*", "", value, flags=re.I)
    working = re.sub(r"characteri[sz]ed in that", " ", working, flags=re.I)
    working = re.sub(r"dadurch gekennzeichnet,?\s*dass", " ", working, flags=re.I)
    working = re.sub(r"caract[ée]ris[ée] en ce que", " ", working, flags=re.I)
    working = re.sub(r"\(\s*[0-9]+[a-z]?\s*\)", " ", working, flags=re.I)
    working = re.sub(r"[^\w]+", " ", working, flags=re.UNICODE)
    return " ".join(working.lower().split())


def _baseline_segments(baseline: Mapping[str, Any]) -> list[dict[str, Any]]:
    if baseline.get("segments"):
        return list(baseline["segments"])
    segments = [
        {"id": "SEG.TITLE", "kind": "title", "text": baseline["title"]},
        {"id": "SEG.ABSTRACT", "kind": "abstract", "text": baseline["abstract"]},
    ]
    paragraphs = [part.strip() for part in re.split(r"\n\s*\n|\r\n\s*\r\n", baseline["description"]) if part.strip()]
    for index, text in enumerate(paragraphs, 1):
        segments.append({"id": f"SEG.DESC.{index:04d}", "kind": "description", "text": text})
    for claim in sorted(baseline["claims"], key=lambda item: item["number"]):
        segments.append({"id": f"SEG.CLAIM.C{claim['number']}", "kind": "claim", "text": claim["text"], "claimId": claim["id"]})
    for drawing in baseline.get("drawings") or []:
        segments.append({"id": f"SEG.FIG.{drawing['figureId']}", "kind": "drawing_caption", "text": drawing["caption"], "figureId": drawing["figureId"]})
    return segments


def audit_epo_added_matter(application: Mapping[str, Any], baseline: Mapping[str, Any] | None = None) -> dict[str, Any]:
    baseline = baseline if baseline is not None else application.get("asFiledBaseline")
    application_hash = canonical_ir_hash(application)
    segments = canonical_segments(application)
    findings: list[dict[str, Any]] = []
    if baseline is None:
        findings.append({
            "code": "BASELINE_MISSING", "component": "whole_application", "targetId": "asFiledBaseline",
            "severity": "block", "waiverAllowed": False,
            "message": "An As-Filed Baseline is required for Art. 123(2) audit.",
        })
        base_hash = hash_canonical({"missing": True, "applicationHash": application_hash})
    else:
        base_segments = _baseline_segments(baseline)
        normalized_parts = [_normalize_application_text(segment["text"]) for segment in base_segments]
        normalized_parts = [part for part in normalized_parts if part]
        baseline_full = " ".join(normalized_parts)
        base_hash = hash_canonical({
            "title": baseline["title"], "abstract": baseline["abstract"], "description": baseline["description"],
            "claims": baseline["claims"], "segments": base_segments, "drawings": baseline.get("drawings") or [],
        })
        for segment in segments:
            normalized = _normalize_application_text(segment["text"])
            if not normalized:
                continue
            if baseline_full.find(normalized) >= 0:
                continue
            current_tokens = sorted(normalized.split(" "))
            contained = False
            for part in normalized_parts:
                tokens = sorted(part.split(" "))
                index = 0
                for token in current_tokens:
                    while index < len(tokens) and tokens[index] != token:
                        index += 1
                    if index >= len(tokens):
                        break
                    index += 1
                else:
                    contained = True
                    break
            if not contained:
                findings.append({
                    "code": "ADDED_MATTER", "component": segment["kind"], "targetId": segment["id"],
                    "severity": "block", "waiverAllowed": False,
                    "message": f"Added matter in {segment['kind']} {segment['id']}.",
                })
    audit_base = {
        "zeroWaiver": True,
        "ok": not findings,
        "baselineSha256": base_hash,
        "applicationSha256": application_hash,
        "findings": findings,
        "findingsCount": len(findings),
        "checkedComponents": [f"{segment['kind']}:{segment['id']}" for segment in segments],
    }
    return {**audit_base, "auditSha256": hash_canonical(audit_base)}


def normalize_epo_language(value: Any) -> str | None:
    if not isinstance(value, str):
        return None
    normalized = value.strip().upper()
    return normalized if normalized in ("EN", "FR", "DE") else None


def validate_epo_route(route_kind: Any, language: Any, ir: Mapping[str, Any]) -> tuple[str, str]:
    if route_kind not in ("euro_direct", "euro_pct"):
        raise ProfileBlocked("epo_route_invalid", "EPO route must be euro_direct or euro_pct.")
    normalized = normalize_epo_language(language)
    if not normalized:
        raise ProfileBlocked("epo_language_required", "EPO filing language must be EN, FR, or DE.")
    international = ir.get("internationalApplication") or {}
    filing_route = str(ir.get("filingRoute", "")).lower()
    if route_kind == "euro_pct":
        if not international.get("pctApplicationNumber") and filing_route not in ("pct", "euro_pct", "pct_national_phase"):
            raise ProfileBlocked("euro_pct_requires_pct_application", "Euro-PCT requires a PCT application.")
    elif filing_route in ("pct", "pct_national_phase", "euro_pct") and filing_route not in ("euro_direct", "direct"):
        raise ProfileBlocked("epo_route_mismatch", "Euro-direct cannot use a PCT basis.")
    return route_kind, normalized


def validate_epo_translations(
    artifacts: Sequence[Mapping[str, Any]] | None,
    source_language: str,
    target_language: str,
) -> list[dict[str, Any]]:
    source = normalize_epo_language(source_language)
    if not source:
        raise ProfileBlocked("epo_source_language_unsupported", "Source language must be EN, FR, or DE.")
    result: list[dict[str, Any]] = []
    for entry in artifacts or []:
        if entry.get("machineTranslated") is True or entry.get("humanTranslated") is not True:
            raise ProfileBlocked("EPO_AUTO_TRANSLATION_FORBIDDEN", "Human pass-through translation required; automated translation forbidden.")
        if normalize_epo_language(entry.get("language")) != target_language:
            raise ProfileBlocked("translation_language_mismatch", "Translation artifact language mismatch.")
        content = _decode_base64(entry.get("contentBase64"), "translation artifact")
        computed = sha256_hex(content)
        if isinstance(entry.get("sha256"), str) and entry["sha256"] != computed:
            raise ProfileBlocked("artifact_hash_mismatch", "Translation hash mismatch.")
        result.append(_artifact(
            f"translations/{entry.get('name') or ('translation-' + target_language.lower() + '.txt')}",
            "text/plain", "translation-pass-through", content, pass_through=True,
        ))
    if source != target_language and not result:
        raise ProfileBlocked("EPO_AUTO_TRANSLATION_FORBIDDEN", "Human translation pass-through required; zero auto-translation.")
    return result


MYEPO_READ_ONLY_SCOPES = ("openid", "profile", "myepo:read")
_MYEPO_FORBIDDEN = (
    "myepo:online-filing", "myepo:online-filing:write", "myepo:online-filing:submit",
    "myepo:submit", "myepo:write", "myepo:delete", "epo:online-filing", "online-filing-2.0",
)


def validate_myepo_scopes(scopes: Sequence[str]) -> list[str]:
    if not scopes:
        raise ProfileBlocked("myepo_scopes_invalid", "Read-only MyEPO scopes required.")
    normalized: list[str] = []
    for raw in scopes:
        value = str(raw).strip()
        lower = value.lower()
        if any(lower == forbidden or lower.startswith(forbidden + ":") for forbidden in _MYEPO_FORBIDDEN) or (
            re.search(r"write|submit|delete|modif|filing|payment|pay", lower) and lower != "myepo:read"
        ):
            raise ProfileBlocked("myepo_scope_forbidden", "Online Filing 2.0 write/submission scopes are excluded.", details={"scope": value})
        if lower not in ("openid", "profile", "myepo:read"):
            raise ProfileBlocked("myepo_scope_forbidden", "Only read-only MyEPO scopes are permitted.", details={"scope": value})
        normalized.append(value)
    if "myepo:read" not in [scope.lower() for scope in normalized]:
        raise ProfileBlocked("myepo_scope_forbidden", "The myepo:read scope is required.")
    return normalized


def build_epo_package(
    ir: Mapping[str, Any],
    *,
    route_kind: str,
    language: str,
    verification_id: str,
    attestation_id: str,
    ep_practitioner_user_id: str,
    ep_credential_id: str,
    audit: Mapping[str, Any],
    fee_schedule: Mapping[str, Any] | None = None,
    drawings: Sequence[Mapping[str, Any]] | None = None,
    translation_artifacts: Sequence[Mapping[str, Any]] | None = None,
    representative: Mapping[str, Any] | None = None,
) -> dict[str, Any]:
    route_kind, language = validate_epo_route(route_kind, language, ir)
    claims = list(ir["claims"])
    reference_signs = list(ir.get("referenceSigns") or [])
    for claim in claims:
        reference_signs.extend(claim.get("referenceSigns") or [])
    lint = run_epo_claim_linters(claims, reference_signs)
    if not lint["ok"]:
        raise ProfileBlocked("EPO_RULE_LINTER_FAILED", "Rule 43 linter failed.", details=lint["findings"])
    translations = validate_epo_translations(translation_artifacts, ir["sourceLanguage"], language)
    drawing_artifacts = validate_drawing_passthrough(drawings)
    if ir.get("drawings") and not drawing_artifacts:
        raise ProfileBlocked("drawing_ir_pass_through_required", "Drawing PDF/A-1b pass-through required.")
    gate = evaluate_epo_representative_gate(ir.get("applicants") or [], representative)
    if not gate["ok"]:
        raise ProfileBlocked(gate["findings"][0]["code"], gate["findings"][0]["message"], details=gate["findings"])
    if not audit.get("ok") or audit.get("findingsCount", 1) != 0:
        raise ProfileBlocked("EPO_ART123_2_ADDED_MATTER", "Art. 123(2) added matter blocks sealing; zero waiver.")
    schedule = fee_schedule or DEFAULT_FEE_SCHEDULES["epo"]
    fee_estimate = estimate_official_fees(schedule, {
        "pageCount": max(1, len(ir.get("description", "")) // 2400 + 1),
        "claimCount": len(claims),
        "independentClaimCount": sum(1 for claim in claims if claim["type"] == "independent"),
        "verifiedEntityEvidence": bool((ir.get("entity") or {}).get("verifiedEntityEvidence")),
    })
    artifacts = [
        _json_artifact("epo-form-1001-draft.json", "epo-form-1001-draft", {
            "form": "EPO Form 1001", "routeKind": route_kind, "language": language,
            "signatureBlock": "blank — human signature required", "autoTranslation": False,
        }),
    ]
    if route_kind == "euro_pct":
        artifacts.append(_json_artifact("epo-form-1200-draft.json", "epo-form-1200-draft", {
            "form": "EPO Form 1200", "language": language, "signatureBlock": "blank — human signature required",
        }))
    artifacts.append(_docx_artifact(
        "epo-application.docx", "epo-application-docx", ir["title"],
        [f"{claim['number']}. {claim['text']}" for claim in claims] + [ir["description"], ir["abstract"]],
    ))
    artifacts.extend(drawing_artifacts)
    artifacts.extend(translations)
    if representative is not None:
        artifacts.append(_docx_artifact(
            "epo-poa.docx", "poa-draft", "Power of Attorney — EPO",
            ["The undersigned appoints the European Patent Attorney.", "This draft is unsigned."],
            blank_signature_block=True,
        ))
    artifacts.append(_json_artifact("epo-fee-estimate.json", "fee-estimate", fee_estimate))
    descriptors = [artifact_descriptor(artifact) for artifact in artifacts]
    manifest = {
        "manifestVersion": "profile-package-manifest.v1",
        "profileKey": "epo", "profileVersion": "2026.1", "routeKind": route_kind, "language": language,
        "sourceLanguage": ir["sourceLanguage"], "irSha256": canonical_ir_hash(ir), "verificationId": verification_id,
        "claimsSha256": hash_canonical(claims), "autoTranslation": False,
        "art123_2": {
            "zeroWaiver": True, "auditSha256": audit.get("auditSha256"), "findingsCount": 0,
            "attestationId": attestation_id, "epPractitionerUserId": ep_practitioner_user_id,
            "credentialId": ep_credential_id,
        },
        "myepo": {"readOnlyOnly": True, "onlineFilingScopesExcluded": True, "tokensAtRest": False},
        "signatures": "blank", "feeEstimate": fee_estimate, "artifacts": descriptors,
    }
    return {
        "artifacts": artifacts, "artifactDescriptors": descriptors, "manifest": manifest,
        "manifestSha256": hash_canonical(manifest), "feeEstimate": fee_estimate,
    }


# ---------------------------------------------------------------------------
# CN / JP / KR national-phase local-agent helpers
# ---------------------------------------------------------------------------

NATIONAL_PHASE_STATUTES = {
    "CN": ("CN_ART_18", "CN Art. 18"),
    "JP": ("JP_ART_8", "JP Art. 8"),
    "KR": ("KR_ART_5", "KR Art. 5"),
}


def validate_national_phase_source_ir(ir: Mapping[str, Any], *, route_kind: str | None = None) -> dict[str, Any]:
    if route_kind and str(route_kind).lower() in ("paris", "paris_direct", "direct", "paris-route"):
        raise ProfileBlocked("PARIS_ROUTE_DIRECT_FORBIDDEN", "Paris-route direct CN/JP/KR filings are not supported.")
    filing_route = str(ir.get("filingRoute", "")).lower()
    filing_basis = str(ir.get("filingBasis", "")).lower()
    ir_route = str(ir.get("routeKind", "")).lower()
    if any(value in ("direct", "paris", "paris_direct") for value in (filing_route, filing_basis, ir_route)):
        raise ProfileBlocked("PARIS_ROUTE_DIRECT_FORBIDDEN", "Paris-route direct filings are rejected.")
    international = ir.get("internationalApplication") or {}
    pct_number = international.get("pctApplicationNumber")
    if not (isinstance(pct_number, str) and pct_number.strip()) or (
        filing_route not in ("pct", "pct_national_phase", "euro_pct", "")
        and ir_route not in ("pct", "pct_national_phase")
    ):
        raise ProfileBlocked("NATIONAL_PHASE_REQUIRES_PCT_ROUTE", "PCT international application number and route required.")
    if str(ir.get("sourceLanguage", "")).strip().lower() != "en":
        raise ProfileBlocked("NATIONAL_PHASE_ENGLISH_SOURCE_REQUIRED", "English canonical IR only.")
    return {"ok": True}


def check_cn_art19_secrecy_gate(ir: Mapping[str, Any], ffl: Mapping[str, Any] | None = None) -> dict[str, Any]:
    source = ffl if ffl is not None else (ir.get("ffl") or {})
    status = source.get("cnArt19")
    evidence = source.get("evidenceSha256")
    if status not in ("cleared", "not_required"):
        raise ProfileBlocked("CN_ART19_SECRECY_EXAMINATION_REQUIRED", "CN Art. 19 secrecy examination must be cleared or recorded not required.")
    if status == "cleared":
        if not isinstance(evidence, str) or not re.fullmatch(r"[0-9a-f]{64}", evidence):
            raise ProfileBlocked("CN_ART19_SECRECY_EXAMINATION_REQUIRED", "CN Art. 19 clearance requires a hash-bound clearance record.")
        return {"status": status, "evidenceSha256": evidence}
    return {"status": status, "evidenceSha256": None}


def lint_cn_two_part_claims(claims: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    patterns = (
        re.compile("其特征在于"), re.compile("其特征是"), re.compile("其特征为"),
        re.compile(r"characteri[sz]ed in that", re.I), re.compile(r"wherein the improvement comprises", re.I),
    )
    for claim in claims:
        if claim.get("type") != "independent":
            continue
        text = claim["text"]
        matched = next((pattern.search(text) for pattern in patterns if pattern.search(text)), None)
        if matched is None:
            findings.append({"code": "CN_TWO_PART_MISSING", "claimId": claim["id"], "severity": "block"})
            continue
        if len(text[:matched.start()].strip()) < 2:
            findings.append({"code": "CN_TWO_PART_PREAMBLE_MISSING", "claimId": claim["id"], "severity": "block"})
        if len(text[matched.end():].strip()) < 2:
            findings.append({"code": "CN_TWO_PART_CHARACTERISING_MISSING", "claimId": claim["id"], "severity": "block"})
    return findings


def parse_claim_dependency_numbers(text: str) -> list[int]:
    numbers: set[int] = set()
    range_patterns = (
        re.compile(r"claims?\s+(\d+)\s*(?:to|through|[-–—]|or)\s*(?:claims?\s+)?(\d+)", re.I),
        re.compile(r"权利要求\s*(\d+)\s*(?:至|到|[-–—~～]|或者|或)\s*(?:权利要求\s*)?(\d+)"),
        re.compile(r"請求項\s*(\d+)\s*(?:乃至|から|[-–—~～]|又は|または|或いは)\s*(?:請求項\s*)?(\d+)"),
        re.compile(r"청구항\s*(\d+)\s*(?:내지|부터|[-–—~～]|또는)\s*(?:청구항\s*)?(\d+)"),
    )
    for pattern in range_patterns:
        for match in pattern.finditer(text):
            first, second = int(match.group(1)), int(match.group(2))
            low, high = min(first, second), max(first, second)
            if high - low <= 50:
                numbers.update(range(low, high + 1))
            else:
                numbers.update({first, second})
    for pattern in (
        re.compile(r"\bclaim\s+(\d+)\b", re.I), re.compile(r"权利要求\s*(\d+)"),
        re.compile(r"請求項\s*(\d+)"), re.compile(r"청구항\s*(\d+)"),
    ):
        for match in pattern.finditer(text):
            numbers.add(int(match.group(1)))
    return sorted(value for value in numbers if value > 0)


def resolve_claim_dependencies(claims: Sequence[Mapping[str, Any]]) -> dict[str, set[str]]:
    by_id = {claim["id"]: claim for claim in claims}
    by_number = {claim["number"]: claim for claim in claims}
    result: dict[str, set[str]] = {}
    for claim in claims:
        deps: set[str] = set()
        for dependency in claim.get("dependsOn") or []:
            text = str(dependency)
            if text in by_id:
                deps.add(text)
            elif text.isdigit() and int(text) in by_number:
                deps.add(by_number[int(text)]["id"])
            else:
                deps.add(text)
        for number in parse_claim_dependency_numbers(claim["text"]):
            if number in by_number and number != claim["number"]:
                deps.add(by_number[number]["id"])
        result[claim["id"]] = deps
    return result


def lint_jp_kr_multi_dependent(claims: Sequence[Mapping[str, Any]], jurisdiction: str) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    deps = resolve_claim_dependencies(claims)
    by_id = {claim["id"]: claim for claim in claims}
    multiple = {
        claim["id"]: claim.get("multipleDependent") is True or len(deps.get(claim["id"], set())) > 1
        for claim in claims
    }
    for claim in claims:
        if not multiple[claim["id"]]:
            continue
        for dependency_id in deps.get(claim["id"], set()):
            if multiple.get(dependency_id):
                findings.append({
                    "code": f"{jurisdiction}_MULTI_MULTI_DEPENDENT",
                    "claimId": claim["id"],
                    "severity": "block",
                    "detail": {"dependencyClaimId": dependency_id, "dependencyNumber": by_id.get(dependency_id, {}).get("number")},
                })
    return findings


def compute_translation_hash(segment_map: Mapping[str, str]) -> str:
    return hash_canonical({key: segment_map[key] for key in sorted(segment_map)})


def compute_translation_attestation_hash(payload: Mapping[str, Any]) -> str:
    return hash_canonical(payload)


def check_segment_coverage(kit_segments: Sequence[Mapping[str, Any]], segment_map: Mapping[str, str]) -> list[dict[str, Any]]:
    findings: list[dict[str, Any]] = []
    expected = {segment["segmentId"] for segment in kit_segments}
    for segment_id in sorted(expected):
        if segment_id not in segment_map:
            findings.append({"code": "TRANSLATION_SEGMENT_MISSING", "segmentId": segment_id, "severity": "block"})
        elif not str(segment_map[segment_id]).strip():
            findings.append({"code": "TRANSLATION_SEGMENT_EMPTY", "segmentId": segment_id, "severity": "block"})
    for segment_id in sorted(set(segment_map) - expected):
        findings.append({"code": "TRANSLATION_SEGMENT_UNKNOWN", "segmentId": segment_id, "severity": "block"})
    return findings


def check_structural_parity(
    ir: Mapping[str, Any],
    kit: Mapping[str, Any],
    segment_map: Mapping[str, str],
) -> dict[str, Any]:
    findings: list[dict[str, Any]] = []
    expected_segments = canonical_segments(ir)
    kit_segments = kit.get("segments") or []
    if len(expected_segments) != len(kit_segments):
        findings.append({"code": "STRUCTURAL_PARITY_SEGMENT_MISMATCH", "severity": "block"})
    for expected, actual in zip(expected_segments, kit_segments, strict=False):
        if (
            expected["id"] != actual.get("segmentId")
            or expected["kind"] != actual.get("kind")
            or expected.get("claimId") != actual.get("claimId")
            or expected.get("figureId") != actual.get("figureId")
        ):
            findings.append({"code": "STRUCTURAL_PARITY_SEGMENT_MISMATCH", "segmentId": actual.get("segmentId"), "severity": "block"})
    claims = sorted(ir["claims"], key=lambda item: item["number"])
    structure = kit.get("claimStructure") or []
    if len(claims) != len(structure):
        findings.append({"code": "STRUCTURAL_PARITY_CLAIM_STRUCTURE_CHANGED", "severity": "block"})
    for claim, entry in zip(claims, structure, strict=False):
        if (
            entry.get("claimId") != claim["id"] or entry.get("number") != claim["number"]
            or entry.get("type") != claim["type"]
            or sorted(entry.get("dependsOn") or []) != sorted(claim.get("dependsOn") or [])
        ):
            findings.append({"code": "STRUCTURAL_PARITY_CLAIM_STRUCTURE_CHANGED", "claimId": claim["id"], "severity": "block"})
        segment = next((item for item in kit_segments if item.get("kind") == "claim" and item.get("claimId") == claim["id"]), None)
        if segment is None:
            findings.append({"code": "STRUCTURAL_PARITY_CLAIM_SEGMENT_MISSING", "claimId": claim["id"], "severity": "block"})
            continue
        target_text = segment_map.get(segment["segmentId"], "")
        source_deps = parse_claim_dependency_numbers(claim["text"])
        target_deps = parse_claim_dependency_numbers(target_text)
        if source_deps and source_deps != target_deps:
            findings.append({"code": "STRUCTURAL_PARITY_DEPENDENCY_CHANGED", "claimId": claim["id"], "segmentId": segment["segmentId"], "severity": "block"})
        for sign in sorted(set(claim.get("referenceSigns") or []) | set(entry.get("referenceSigns") or [])):
            if sign and not re.search(rf"(?<![0-9a-zA-Z]){re.escape(str(sign))}(?![0-9a-zA-Z])", target_text, re.I):
                findings.append({"code": "STRUCTURAL_PARITY_REFERENCE_SIGN_MISSING", "claimId": claim["id"], "severity": "block"})
    return {"ok": not findings, "findings": findings}


def build_translation_kit(
    ir: Mapping[str, Any],
    *,
    handoff_id: str,
    matter_id: str,
    jurisdiction: str,
    profile_key: str,
    profile_version: str,
    local_agent_grant_id: str,
    local_agent_user_id: str | None = None,
) -> dict[str, Any]:
    if jurisdiction not in NATIONAL_PHASE_STATUTES:
        raise ProfileBlocked("jurisdiction_invalid", "Jurisdiction must be CN, JP, or KR.")
    target_language = {"CN": "zh-CN", "JP": "ja", "KR": "ko"}[jurisdiction]
    code, authority = NATIONAL_PHASE_STATUTES[jurisdiction]
    segments = canonical_segments(ir)
    kit = {
        "kitVersion": "translation-kit.v1",
        "handoffId": handoff_id,
        "matterId": matter_id,
        "jurisdiction": jurisdiction,
        "profileKey": profile_key,
        "profileVersion": profile_version,
        "localAgentAuthority": authority,
        "localAgentGrantId": local_agent_grant_id,
        **({"localAgentUserId": local_agent_user_id} if local_agent_user_id else {}),
        "sourceLanguage": "en",
        "targetLanguage": target_language,
        "sourceIrRevisionId": ir["irRevisionId"],
        "sourceIrSha256": canonical_ir_hash(ir),
        "segments": [
            {
                "segmentId": segment["id"], "kind": segment["kind"],
                **({"claimId": segment["claimId"]} if segment.get("claimId") else {}),
                **({"figureId": segment["figureId"]} if segment.get("figureId") else {}),
                "sourceText": segment["text"],
                "wordCount": len(segment["text"].split()),
                "characterCount": len(segment["text"]),
            }
            for segment in segments
        ],
        "claimStructure": [
            {
                "claimId": claim["id"], "number": claim["number"], "type": claim["type"],
                "dependsOn": list(claim.get("dependsOn") or []),
                "referenceSigns": list(claim.get("referenceSigns") or []),
            }
            for claim in sorted(ir["claims"], key=lambda item: item["number"])
        ],
        "instructions": {
            "remap": "Map every canonical segmentId to target-language text.",
            "attestationRequired": True,
            "hashBoundFields": ["handoffId", "sourceIrSha256", "translationSha256", "targetLanguage"],
            "noAutomatedTranslation": True,
            "referenceDraftOutsideFilingBundle": True,
            "autonomousFiling": False,
        },
        "translationAttestationRequired": True,
        "referenceDraftExcludedFromFilingBundle": True,
        "autonomousFiling": False,
        "filingChannel": "local_agent_human_submission",
    }
    return {"kit": kit, "kitSha256": hash_canonical(kit), "authorityCode": code}


def build_watermarked_reference_draft(ir: Mapping[str, Any], *, handoff_id: str, jurisdiction: str) -> dict[str, Any]:
    watermark = "REFERENCE DRAFT — NOT FOR FILING — OUTSIDE FILING BUNDLE"
    content = render_docx(
        f"Reference draft (English source, {jurisdiction})",
        [
            "English reference draft only. No automated translation has been performed.",
            "Reference draft is strictly outside the filing bundle.",
            f"Handoff: {handoff_id}",
            ir["title"],
            *[f"{claim['number']}. {claim['text']}" for claim in sorted(ir["claims"], key=lambda item: item["number"])],
        ],
        watermark=watermark,
    )
    return {
        "fileName": f"reference-draft-EN-{jurisdiction}.docx",
        "mediaType": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "contentBase64": base64.b64encode(content).decode("ascii"),
        "sha256": sha256_hex(content),
        "byteSize": len(content),
        "watermark": watermark,
        "insideFilingBundle": False,
        "excludedFromFilingBundle": True,
        "language": "en",
    }


def translated_claims(ir: Mapping[str, Any], kit: Mapping[str, Any], segment_map: Mapping[str, str]) -> list[dict[str, Any]]:
    result = []
    for claim in sorted(ir["claims"], key=lambda item: item["number"]):
        segment = next((item for item in kit["segments"] if item.get("kind") == "claim" and item.get("claimId") == claim["id"]), None)
        if segment is None:
            segment = next((item for item in kit["segments"] if item.get("segmentId") == f"SEG.CLAIM.C{claim['number']}"), None)
        text = segment_map.get(segment["segmentId"], "") if segment else ""
        result.append({**claim, "text": text})
    return result


def build_national_filing_bundle(
    ir: Mapping[str, Any],
    *,
    jurisdiction: str,
    handoff_id: str,
    kit: Mapping[str, Any],
    segment_map: Mapping[str, str],
    translation_sha256: str,
    attestation: Mapping[str, Any],
    local_agent_grant_id: str,
    local_agent_user_id: str,
    verification_id: str,
    fee_schedule: Mapping[str, Any] | None = None,
    drawings: Sequence[Mapping[str, Any]] | None = None,
    reference_draft_sha256: str | None = None,
) -> dict[str, Any]:
    if jurisdiction not in NATIONAL_PHASE_STATUTES:
        raise ProfileBlocked("jurisdiction_invalid", "Jurisdiction must be CN, JP, or KR.")
    validate_national_phase_source_ir(ir)
    coverage = check_segment_coverage(kit["segments"], segment_map)
    if coverage:
        raise ProfileBlocked("translation_segment_coverage_failed", "Segment coverage failed.", details=coverage)
    parity = check_structural_parity(ir, kit, segment_map)
    if not parity["ok"]:
        raise ProfileBlocked("STRUCTURAL_PARITY_FAILED", "Structural parity failed.", details=parity["findings"])
    claims = translated_claims(ir, kit, segment_map)
    lint_findings = lint_cn_two_part_claims(claims) if jurisdiction == "CN" else lint_jp_kr_multi_dependent(claims, jurisdiction)
    if lint_findings:
        raise ProfileBlocked("LOCAL_LINTER_FAILED", "Local claim linter failed.", details=lint_findings)
    if compute_translation_hash(segment_map) != translation_sha256:
        raise ProfileBlocked("TRANSLATION_ATTESTATION_INVALID", "Translation hash mismatch.")
    if (
        attestation.get("translationSha256") != translation_sha256
        or attestation.get("sourceIrSha256") != canonical_ir_hash(ir)
        or attestation.get("handoffId") != handoff_id
        or attestation.get("targetLanguage") != kit["targetLanguage"]
    ):
        raise ProfileBlocked("TRANSLATION_ATTESTATION_INVALID", "Attestation is not hash-bound.")
    drawing_artifacts = validate_drawing_passthrough(drawings)
    if ir.get("drawings") and not drawing_artifacts:
        raise ProfileBlocked("drawing_ir_pass_through_required", "Drawing PDF/A-1b pass-through required.")
    schedule = fee_schedule or DEFAULT_FEE_SCHEDULES[f"{jurisdiction.lower()}-national-phase"]
    claim_count = len(claims)
    fee_estimate = estimate_official_fees(schedule, {
        "pageCount": max(1, len(ir.get("description", "")) // 2400 + 1),
        "claimCount": claim_count,
        "independentClaimCount": sum(1 for claim in claims if claim["type"] == "independent"),
        "verifiedEntityEvidence": bool((ir.get("entity") or {}).get("verifiedEntityEvidence")),
        "jurisdiction": jurisdiction,
    })
    target_segments = {segment["segmentId"]: segment_map[segment["segmentId"]] for segment in kit["segments"]}
    title_segment = next((item for item in kit["segments"] if item["kind"] == "title"), None)
    document_title = target_segments[title_segment["segmentId"]] if title_segment else ir["title"]
    artifacts = [
        _docx_artifact(
            f"local-agent-claims-{jurisdiction}.docx", "translated-claims-docx",
            f"{jurisdiction} national-phase claims ({kit['targetLanguage']})",
            [f"{claim['number']}. {claim['text']}" for claim in claims],
            blank_signature_block=True,
        ),
        _docx_artifact(
            f"local-agent-description-{jurisdiction}.docx", "translated-description-docx",
            document_title,
            [target_segments[item["segmentId"]] for item in kit["segments"] if item["kind"] in ("description", "abstract")],
        ),
        *drawing_artifacts,
        _json_artifact("translation-segments.json", "translation-segment-map", {
            "handoffId": handoff_id, "targetLanguage": kit["targetLanguage"],
            "sourceIrSha256": canonical_ir_hash(ir), "translationSha256": translation_sha256, "segments": target_segments,
        }),
        _json_artifact("translation-attestation.json", "translation-attestation", attestation),
        _json_artifact(f"{jurisdiction.lower()}-fee-estimate.json", "fee-estimate", fee_estimate),
    ]
    descriptors = [artifact_descriptor(artifact) for artifact in artifacts]
    _, authority = NATIONAL_PHASE_STATUTES[jurisdiction]
    manifest = {
        "manifestVersion": "profile-package-manifest.v1",
        "profileKey": f"{jurisdiction.lower()}-national-phase",
        "profileVersion": "2026.1",
        "jurisdiction": jurisdiction,
        "routeKind": "pct_national_phase",
        "sourceLanguage": "en",
        "targetLanguage": kit["targetLanguage"],
        "localAgentAuthority": authority,
        "localAgentGrantId": local_agent_grant_id,
        "localAgentUserId": local_agent_user_id,
        "irSha256": canonical_ir_hash(ir),
        "verificationId": verification_id,
        "handoffId": handoff_id,
        "translationSha256": translation_sha256,
        "translationAttestation": dict(attestation),
        "referenceDraft": {
            "excludedFromFilingBundle": True, "insideFilingBundle": False, "sha256": reference_draft_sha256,
        },
        "segmentCoverage": {"ok": True, "segments": len(kit["segments"])},
        "structuralParity": {"ok": True},
        "localLinters": {"passed": True, "findings": 0},
        "feeEstimate": fee_estimate,
        "zeroAutonomousFiling": True,
        "filingChannel": "local_agent_human_submission",
        "signatures": "blank",
        "artifacts": descriptors,
    }
    return {
        "artifacts": artifacts, "artifactDescriptors": descriptors, "manifest": manifest,
        "manifestSha256": hash_canonical(manifest), "feeEstimate": fee_estimate,
    }


# ---------------------------------------------------------------------------
# T0 eval hook for EP golden fixtures (worker-side offline deterministic)
# ---------------------------------------------------------------------------

EP_T0_FIXTURES: tuple[dict[str, Any], ...] = (
    {
        "id": "ep-t0-route-direct", "area": "route", "expectedPass": True,
        "input": {"routeKind": "euro_direct", "language": "EN", "ir": {"filingRoute": "direct"}},
    },
    {
        "id": "ep-t0-route-pct-missing", "area": "route", "expectedPass": False, "expectedCode": "euro_pct_requires_pct_application",
        "input": {"routeKind": "euro_pct", "language": "EN", "ir": {"filingRoute": "direct"}},
    },
    {
        "id": "ep-t0-art133-non-epc", "area": "art133", "expectedPass": False, "expectedCode": "EPO_ART_133_2_REPRESENTATIVE_REQUIRED",
        "input": {"applicants": [{"residenceState": "US"}], "representative": None},
    },
    {
        "id": "ep-t0-rule43-one-part", "area": "rule43", "expectedPass": False, "expectedCode": "EPO_RULE_43_1_TWO_PART_MISSING",
        "input": {"claims": [{"id": "C1", "number": 1, "type": "independent", "text": "A widget (10) comprising a frame."}], "referenceSigns": ["10"]},
    },
    {
        "id": "ep-t0-myepo-write", "area": "myepo", "expectedPass": False, "expectedCode": "myepo_scope_forbidden",
        "input": {"scopes": ["openid", "myepo:read", "myepo:online-filing:write"]},
    },
)


def run_ep_t0_eval_suite() -> dict[str, Any]:
    results: list[dict[str, Any]] = []
    for fixture in EP_T0_FIXTURES:
        observed: dict[str, Any]
        try:
            area = fixture["area"]
            if area == "route":
                validate_epo_route(fixture["input"]["routeKind"], fixture["input"]["language"], fixture["input"]["ir"])
            elif area == "art133":
                gate = evaluate_epo_representative_gate(fixture["input"]["applicants"], fixture["input"]["representative"])
                if not gate["ok"]:
                    raise ProfileBlocked(gate["findings"][0]["code"], "gate blocked")
            elif area == "rule43":
                findings = lint_epo_rule43_1(fixture["input"]["claims"])
                findings += lint_epo_rule43_7(fixture["input"]["claims"], fixture["input"]["referenceSigns"])
                if findings:
                    raise ProfileBlocked(findings[0]["code"], "linter blocked")
            else:
                validate_myepo_scopes(fixture["input"]["scopes"])
            observed = {"pass": True}
        except ProfileBlocked as error:
            observed = {"pass": False, "code": error.code}
        passed = observed["pass"] == fixture["expectedPass"] and (
            "expectedCode" not in fixture or observed.get("code") == fixture["expectedCode"]
        )
        results.append({"id": fixture["id"], "passed": passed, "expected": {k: v for k, v in fixture.items() if k != "input"}, "observed": observed})
    return {
        "tier": "T0",
        "total": len(results),
        "passed": sum(1 for result in results if result["passed"]),
        "failed": sum(1 for result in results if not result["passed"]),
        "results": results,
    }
