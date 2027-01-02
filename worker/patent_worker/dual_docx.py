"""Deterministic, offline Dual-DOCX rendering, sanitization, Parity Oracle and preflight.

Everything in this module is pure/offline: no model calls, no wall-clock reads.
A canonical IR revision renders to a jurisdiction-neutral ``Review Redline`` and a
jurisdiction-adapted ``Filing Clean`` in one pass from the same core block plan.
"""

from __future__ import annotations

import difflib
import hashlib
import io
import json
import re
import shutil
import struct
import subprocess
import tempfile
import textwrap
import zipfile
from dataclasses import dataclass, field
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Callable, Literal

from docx import Document
from docx.enum.section import WD_ORIENT, WD_SECTION
from docx.enum.style import WD_STYLE_TYPE
from docx.enum.text import WD_ALIGN_PARAGRAPH
from docx.oxml import OxmlElement, parse_xml
from docx.oxml.ns import nsdecls, qn
from docx.shared import Cm, Inches, Pt
from lxml import etree
from pydantic import BaseModel, ConfigDict, Field, field_validator

# ---------------------------------------------------------------------------
# Canonical IR contract
# ---------------------------------------------------------------------------

APPROVED_FONTS = ("Times New Roman", "Arial", "Courier New")
SHARED_FONT = "Times New Roman"
MATH_FONT = "Cambria Math"
REVIEW_WATERMARK = "REVIEW — NOT FOR FILING"
TRACEABILITY_HEADING = "Traceability Appendix"
REVISION_AUTHOR = "Patent Studio"
DEFAULT_TIMESTAMP = "2026-01-01T00:00:00Z"
FORMAT_VIOLATION = "FORMAT_VIOLATION"

W_NS = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M_NS = "http://schemas.openxmlformats.org/officeDocument/2006/math"
V_NS = "urn:schemas-microsoft-com:vml"
A_NS = "http://schemas.openxmlformats.org/drawingml/2006/main"

_SECURE_PARSER = etree.XMLParser(
    resolve_entities=False, no_network=True, load_dtd=False, dtd_validation=False, huge_tree=False
)


class IRSection(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    heading: str = Field(min_length=1, max_length=200)
    kind: Literal["background", "summary", "details", "drawings", "other"] = "details"
    paragraphs: list["IRParagraph"] = Field(default_factory=list)

    @field_validator("heading")
    @classmethod
    def _heading_single_line(cls, value: str) -> str:
        if "\n" in value or "\r" in value:
            raise ValueError("section_heading_multiline")
        return value


class IRParagraph(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    text: str = Field(min_length=1, max_length=20000)


class IRClaimElement(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    text: str = Field(min_length=1, max_length=2000)


class IRClaim(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    number: int = Field(ge=1)
    text: str = Field(min_length=1, max_length=20000)
    elements: list[IRClaimElement] = Field(default_factory=list)
    multiple_dependent: bool = False
    parent_nums: list[int] = Field(default_factory=list)


class IREquation(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    text: str = Field(min_length=1, max_length=1000)
    paragraph_id: str | None = None


class IRDrawing(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    label: str = Field(min_length=1, max_length=120)
    description: str = Field(default="", max_length=1000)


class IRFinding(BaseModel):
    model_config = ConfigDict(extra="forbid")

    id: str = Field(min_length=1, max_length=80)
    target_id: str = Field(min_length=1, max_length=80)
    code: str = Field(min_length=1, max_length=80)
    severity: Literal["block", "warning", "info"] = "warning"
    message: str = Field(default="", max_length=2000)


class IRReference(BaseModel):
    model_config = ConfigDict(extra="forbid")

    term: str = Field(min_length=1, max_length=120)
    numeral: int = Field(ge=1)


class CanonicalIR(BaseModel):
    model_config = ConfigDict(extra="forbid")

    ir_version: Literal["canonical-ir-v1"] = "canonical-ir-v1"
    revision: int = Field(default=1, ge=1)
    title: str = Field(min_length=1, max_length=300)
    abstract: str = Field(default="", max_length=4000)
    sections: list[IRSection] = Field(default_factory=list)
    claims: list[IRClaim] = Field(default_factory=list)
    equations: list[IREquation] = Field(default_factory=list)
    drawings: list[IRDrawing] = Field(default_factory=list)
    findings: list[IRFinding] = Field(default_factory=list)
    references: list[IRReference] = Field(default_factory=list)
    sheet_count: int | None = Field(default=None, ge=1)
    filing_format: Literal["docx", "pdf", "paper", "non_docx"] = "docx"
    ids_references: list[dict[str, Any]] = Field(default_factory=list)
    applicant: dict[str, Any] = Field(default_factory=dict)
    inventors: list[dict[str, Any]] = Field(default_factory=list)
    priority: dict[str, Any] | None = None
    filing_date: str | None = None
    timestamp: str = DEFAULT_TIMESTAMP
    parent_revision: int | None = None

    @field_validator("timestamp")
    @classmethod
    def _timestamp(cls, value: str) -> str:
        # Deterministic RFC 3339 timestamp, never derived from the wall clock.
        datetime.fromisoformat(value.replace("Z", "+00:00"))
        return value


IRSection.model_rebuild()


def canonical_ir_json(ir: CanonicalIR | dict[str, Any]) -> str:
    model = ir if isinstance(ir, CanonicalIR) else CanonicalIR.model_validate(ir)
    return json.dumps(model.model_dump(mode="json"), sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def ir_revision_hash(ir: CanonicalIR | dict[str, Any]) -> str:
    return hashlib.sha256(canonical_ir_json(ir).encode("utf-8")).hexdigest()


# ---------------------------------------------------------------------------
# Core block plan (single source for both renderers and parity)
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class Block:
    id: str
    kind: Literal["title", "heading", "paragraph", "claim", "abstract", "equation"]
    text: str
    detail: bool = False
    styled_frame: str | None = None


def _claim_text(claim: IRClaim) -> str:
    prefix = f"{claim.number}."
    stripped = claim.text.lstrip()
    if stripped.startswith(prefix):
        return stripped
    return f"{prefix} {claim.text}"


def core_blocks(ir: CanonicalIR) -> list[Block]:
    blocks: list[Block] = [Block("TITLE", "title", ir.title)]
    equations_by_paragraph: dict[str, list[IREquation]] = {}
    loose_equations: list[IREquation] = []
    paragraph_ids = {p.id for section in ir.sections for p in section.paragraphs}
    for equation in ir.equations:
        if equation.paragraph_id and equation.paragraph_id in paragraph_ids:
            equations_by_paragraph.setdefault(equation.paragraph_id, []).append(equation)
        else:
            loose_equations.append(equation)

    for section in ir.sections:
        blocks.append(Block(section.id, "heading", section.heading))
        for paragraph in section.paragraphs:
            blocks.append(
                Block(paragraph.id, "paragraph", paragraph.text, detail=section.kind in ("background", "summary", "details"))
            )
            for equation in equations_by_paragraph.get(paragraph.id, []):
                blocks.append(Block(equation.id, "equation", equation.text))
    for equation in loose_equations:
        blocks.append(Block(equation.id, "equation", equation.text))

    if ir.claims:
        blocks.append(Block("SEC.CLAIMS", "heading", "Claims"))
        for claim in ir.claims:
            blocks.append(Block(claim.id, "claim", _claim_text(claim)))
    if ir.abstract:
        blocks.append(Block("SEC.ABSTRACT", "heading", "Abstract"))
        blocks.append(Block("ABSTRACT", "abstract", ir.abstract))
    return blocks


def core_plain_text(ir: CanonicalIR) -> str:
    return "\n".join(block.text for block in core_blocks(ir))


def _validate_unique_ids(ir: CanonicalIR) -> list[FormatViolation]:
    violations: list[FormatViolation] = []
    seen: set[str] = set()
    ids = ["TITLE", "SEC.CLAIMS", "SEC.ABSTRACT", "ABSTRACT"]
    ids += [section.id for section in ir.sections]
    ids += [paragraph.id for section in ir.sections for paragraph in section.paragraphs]
    ids += [claim.id for claim in ir.claims]
    ids += [element.id for claim in ir.claims for element in claim.elements]
    ids += [equation.id for equation in ir.equations]
    ids += [drawing.id for drawing in ir.drawings]
    ids += [finding.id for finding in ir.findings]
    for value in ids:
        if value in seen:
            violations.append(FormatViolation("IR_UNIQUE_ID", f"duplicate stable id: {value}"))
        seen.add(value)
    numbers = [claim.number for claim in ir.claims]
    if len(numbers) != len(set(numbers)) or numbers != sorted(numbers):
        violations.append(FormatViolation("IR_CLAIM_NUMBERS", "claim numbers must be unique and ascending"))
    for claim in ir.claims:
        for element in claim.elements:
            if element.text not in claim.text:
                violations.append(
                    FormatViolation("IR_ELEMENT_SPAN", f"claim element {element.id} text is absent from claim text")
                )
    for block in core_blocks(ir):
        if any(ord(ch) < 0x20 and ch not in "\t\n\r" for ch in block.text):
            violations.append(FormatViolation("IR_CONTROL_CHARACTERS", f"control character in {block.id}"))
    return violations


@dataclass(frozen=True)
class FormatViolation:
    rule_id: str
    message: str
    code: str = FORMAT_VIOLATION

    def as_finding(self) -> dict[str, str]:
        return {"code": self.code, "ruleId": self.rule_id, "message": self.message, "severity": "block"}


def validate_ir_constraints(ir: CanonicalIR, jurisdiction: str) -> list[FormatViolation]:
    violations = _validate_unique_ids(ir)
    if jurisdiction not in ("US", "IN"):
        return violations + [FormatViolation("JURISDICTION_UNSUPPORTED", f"unsupported jurisdiction: {jurisdiction}")]
    if jurisdiction == "IN":
        title_words = len(ir.title.split())
        if title_words > 15:
            violations.append(
                FormatViolation("IN_TITLE_WORDS", f"India title has {title_words} words; maximum is 15")
            )
        abstract_words = len(ir.abstract.split()) if ir.abstract.strip() else 0
        if abstract_words > 150:
            violations.append(
                FormatViolation("IN_ABSTRACT_WORDS", f"India abstract has {abstract_words} words; maximum is 150")
            )
        text = core_plain_text(ir)
        for reference in ir.references:
            parenthesized = f"({reference.numeral})"
            if parenthesized not in text:
                violations.append(
                    FormatViolation(
                        "IN_REFERENCE_NUMERAL",
                        f"reference numeral {reference.numeral} must appear parenthesized as {parenthesized}",
                    )
                )
            for match in re.finditer(rf"(?<!\()\b{reference.numeral}\b(?!\))", text):
                violations.append(
                    FormatViolation(
                        "IN_REFERENCE_NUMERAL",
                        f"bare reference numeral {reference.numeral} at offset {match.start()} must be parenthesized",
                    )
                )
        if ir.claims and "I/We Claim" in text:
            violations.append(FormatViolation("IN_FRAME_IN_CORE", "I/We Claim belongs to adapter framing only"))
    return violations


# ---------------------------------------------------------------------------
# Layout configuration
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class LayoutConfig:
    name: str
    page: Literal["A4", "Letter"]
    top_cm: float
    bottom_cm: float
    left_cm: float
    right_cm: float
    font_pt: int
    line_spacing: float | None
    paragraph_numbers: bool
    line_numbering_every: int | None
    include_watermark: bool
    include_comments: bool
    include_revisions: bool
    include_traceability: bool
    india_frame: bool
    footer_page_numbers: bool
    font: str = SHARED_FONT
    line_spacing_twips: int | None = None


REVIEW_LAYOUT = LayoutConfig(
    name="review-redline",
    page="A4",
    top_cm=2.2,
    bottom_cm=2.2,
    left_cm=2.2,
    right_cm=2.2,
    font_pt=12,
    line_spacing=1.15,
    line_spacing_twips=276,
    paragraph_numbers=False,
    line_numbering_every=None,
    include_watermark=True,
    include_comments=True,
    include_revisions=True,
    include_traceability=True,
    india_frame=False,
    footer_page_numbers=False,
)

US_LAYOUT = LayoutConfig(
    name="us-filing-clean",
    page="Letter",
    top_cm=2.0,
    bottom_cm=2.0,
    left_cm=2.5,
    right_cm=2.0,
    font_pt=12,
    line_spacing=1.0,
    line_spacing_twips=240,
    paragraph_numbers=True,
    line_numbering_every=None,
    include_watermark=False,
    include_comments=False,
    include_revisions=False,
    include_traceability=False,
    india_frame=False,
    footer_page_numbers=False,
)

INDIA_LAYOUT = LayoutConfig(
    name="india-form-2",
    page="A4",
    top_cm=4.0,
    bottom_cm=3.0,
    left_cm=4.0,
    right_cm=3.0,
    font_pt=12,
    line_spacing=1.5,
    line_spacing_twips=360,
    paragraph_numbers=False,
    line_numbering_every=5,
    include_watermark=False,
    include_comments=False,
    include_revisions=False,
    include_traceability=False,
    india_frame=True,
    footer_page_numbers=True,
)

LAYOUTS = {"US": US_LAYOUT, "IN": INDIA_LAYOUT}


# ---------------------------------------------------------------------------
# Low-level XML helpers
# ---------------------------------------------------------------------------


def _local(element: etree._Element) -> str:
    tag = element.tag
    if not isinstance(tag, str):
        return ""
    return etree.QName(tag).localname


def _ns(element: etree._Element) -> str:
    tag = element.tag
    if not isinstance(tag, str) or not tag.startswith("{"):
        return ""
    return etree.QName(tag).namespace or ""


def _w(name: str) -> str:
    return f"{{{W_NS}}}{name}"


def _el(name: str, *, ns: str = W_NS, **attrs: str) -> etree._Element:
    element = etree.Element(f"{{{ns}}}{name}")
    for key, value in attrs.items():
        element.set(_w(key) if ns == W_NS else key, value)
    return element


def _sub(parent: etree._Element, name: str, *, ns: str = W_NS, **attrs: str) -> etree._Element:
    element = etree.SubElement(parent, f"{{{ns}}}{name}")
    for key, value in attrs.items():
        element.set(_w(key) if ns == W_NS else key, value)
    return element


def _set_rfonts(rpr: etree._Element, font: str) -> None:
    for existing in rpr.findall(_w("rFonts")):
        rpr.remove(existing)
    rfonts = etree.Element(_w("rFonts"))
    for attr in ("ascii", "hAnsi", "eastAsia", "cs"):
        rfonts.set(_w(attr), font)
    rpr.insert(0, rfonts)


def _make_run_element(
    text: str,
    *,
    font: str,
    size_pt: int,
    bold: bool = False,
    italic: bool = False,
    deleted: bool = False,
) -> etree._Element:
    run = OxmlElement("w:r")
    rpr = _sub(run, "rPr")
    if bold:
        _sub(rpr, "b")
    if italic:
        _sub(rpr, "i")
    _set_rfonts(rpr, font)
    _sub(rpr, "sz", val=str(size_pt * 2))
    _sub(rpr, "szCs", val=str(size_pt * 2))
    t = etree.SubElement(run, _w("delText" if deleted else "t"))
    t.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    t.text = text
    return run


def _make_paragraph_element(
    text: str,
    cfg: LayoutConfig,
    *,
    bold: bool = False,
    size_pt: int | None = None,
    align: str | None = None,
    style_id: str | None = None,
    page_break_before: bool = False,
) -> etree._Element:
    p = OxmlElement("w:p")
    ppr = _sub(p, "pPr")
    if style_id:
        _sub(ppr, "pStyle", val=style_id)
    if align:
        _sub(ppr, "jc", val=align)
    if page_break_before:
        _sub(ppr, "pageBreakBefore")
    spacing_attrs: dict[str, str] = {}
    if cfg.line_spacing_twips is not None:
        spacing_attrs["line"] = str(cfg.line_spacing_twips)
        spacing_attrs["lineRule"] = "auto"
    spacing_attrs["after"] = "120"
    _sub(ppr, "spacing", **spacing_attrs)
    if text:
        p.append(
            _make_run_element(
                text,
                font=cfg.font,
                size_pt=size_pt or cfg.font_pt,
                bold=bold,
            )
        )
    return p


def _make_omml_paragraph(text: str, cfg: LayoutConfig) -> etree._Element:
    p = OxmlElement("w:p")
    ppr = _sub(p, "pPr")
    _sub(ppr, "spacing", line=str(cfg.line_spacing_twips or 240), lineRule="auto")
    omath = etree.SubElement(p, f"{{{M_NS}}}oMath")
    mr = etree.SubElement(omath, f"{{{M_NS}}}r")
    mrpr = etree.SubElement(mr, f"{{{M_NS}}}rPr")
    rfonts = etree.SubElement(mrpr, _w("rFonts"))
    for attr in ("ascii", "hAnsi", "eastAsia", "cs"):
        rfonts.set(_w(attr), MATH_FONT)
    etree.SubElement(mrpr, f"{{{M_NS}}}sty").set(f"{{{M_NS}}}val", "p")
    wrpr = etree.SubElement(mr, _w("rPr"))
    _set_rfonts(wrpr, MATH_FONT)
    _sub(wrpr, "sz", val=str(cfg.font_pt * 2))
    _sub(wrpr, "szCs", val=str(cfg.font_pt * 2))
    mt = etree.SubElement(mr, f"{{{M_NS}}}t")
    mt.set("{http://www.w3.org/XML/1998/namespace}space", "preserve")
    mt.text = text
    return p


def _append_before_sectpr(body: etree._Element, element: etree._Element) -> None:
    sectpr = body.find(_w("sectPr"))
    if sectpr is not None:
        body.insert(body.index(sectpr), element)
    else:
        body.append(element)


def _append_in_sdt(body: etree._Element, paragraph: etree._Element, tag: str) -> None:
    sdt = etree.Element(_w("sdt"))
    _append_before_sectpr(body, sdt)
    sdtpr = _sub(sdt, "sdtPr")
    _sub(sdtpr, "tag", val=tag)
    _sub(sdtpr, "alias", val=tag)
    content = _sub(sdt, "sdtContent")
    content.append(paragraph)


def _add_section_properties(section, cfg: LayoutConfig) -> None:
    if cfg.page == "A4":
        section.page_width = Cm(21.0)
        section.page_height = Cm(29.7)
    else:
        section.page_width = Inches(8.5)
        section.page_height = Inches(11.0)
    section.orientation = WD_ORIENT.PORTRAIT
    section.top_margin = Cm(cfg.top_cm)
    section.bottom_margin = Cm(cfg.bottom_cm)
    section.left_margin = Cm(cfg.left_cm)
    section.right_margin = Cm(cfg.right_cm)
    section.header_distance = Cm(1.25)
    section.footer_distance = Cm(1.0)
    sect_pr = section._sectPr
    for existing in sect_pr.findall(_w("lnNumType")):
        sect_pr.remove(existing)
    if cfg.line_numbering_every:
        ln = etree.Element(_w("lnNumType"))
        ln.set(_w("countBy"), str(cfg.line_numbering_every))
        ln.set(_w("restart"), "continuous")
        # Schema order: pgSz, pgMar, ... lnNumType, pgNumType, cols
        insert_at = len(sect_pr)
        for index, child in enumerate(sect_pr):
            if _local(child) in ("pgNumType", "cols", "formProt", "vAlign"):
                insert_at = index
                break
        sect_pr.insert(insert_at, ln)
    for existing in sect_pr.findall(_w("pgNumType")):
        sect_pr.remove(existing)
    if cfg.footer_page_numbers:
        pgnum = etree.Element(_w("pgNumType"))
        pgnum.set(_w("fmt"), "decimal")
        pgnum.set(_w("start"), "1")
        insert_at = len(sect_pr)
        for index, child in enumerate(sect_pr):
            if _local(child) in ("cols", "formProt", "vAlign"):
                insert_at = index
                break
        sect_pr.insert(insert_at, pgnum)


def _configure_document_defaults(document: Document, cfg: LayoutConfig) -> None:
    normal = document.styles["Normal"]
    normal.font.name = cfg.font
    normal.font.size = Pt(cfg.font_pt)
    rpr = normal.element.get_or_add_rPr()
    _set_rfonts(rpr, cfg.font)
    for style in document.styles:
        try:
            style_rpr = style.element.get_or_add_rPr()
        except Exception:
            continue
        if style_rpr is None:
            continue
        for rfonts in list(style_rpr.findall(_w("rFonts"))):
            for attr in list(rfonts.attrib):
                if etree.QName(attr).localname.endswith("Theme"):
                    del rfonts.attrib[attr]
            if not rfonts.get(_w("ascii")):
                rfonts.set(_w("ascii"), cfg.font)
            if not rfonts.get(_w("hAnsi")):
                rfonts.set(_w("hAnsi"), cfg.font)
    if "FilingFrame" not in [s.name for s in document.styles]:
        document.styles.add_style("FilingFrame", WD_STYLE_TYPE.PARAGRAPH)
    if "TraceabilityAppendix" not in [s.name for s in document.styles]:
        document.styles.add_style("TraceabilityAppendix", WD_STYLE_TYPE.PARAGRAPH)


def _style_id_for(document: Document, style_name: str) -> str:
    for style in document.styles:
        if style.name == style_name:
            return style.style_id
    return style_name


def _new_document(cfg: LayoutConfig, ir: CanonicalIR) -> Document:
    document = Document()
    _configure_document_defaults(document, cfg)
    core = document.core_properties
    fixed = datetime(2026, 1, 1, 0, 0, 0, tzinfo=timezone.utc)
    core.created = fixed
    core.modified = fixed
    core.author = REVISION_AUTHOR
    core.last_modified_by = REVISION_AUTHOR
    core.title = ir.title
    core.revision = 1
    _add_section_properties(document.sections[0], cfg)
    return document


def _body(document: Document) -> etree._Element:
    return document.element.body


def _add_page_break_paragraph(document: Document, cfg: LayoutConfig) -> None:
    body = _body(document)
    p = etree.Element(_w("p"))
    ppr = _sub(p, "pPr")
    _sub(ppr, "spacing", line=str(cfg.line_spacing_twips or 240), lineRule="auto")
    run = etree.SubElement(p, _w("r"))
    etree.SubElement(run, _w("br")).set(_w("type"), "page")
    body.insert(len(body) - 1, p)


def _add_centered_footer(section, page_number: int, cfg: LayoutConfig) -> None:
    section.footer.is_linked_to_previous = False
    footer = section.footer
    paragraph = footer.paragraphs[0] if footer.paragraphs else footer.add_paragraph()
    for child in list(paragraph._p):
        paragraph._p.remove(child)
    ppr = _sub(paragraph._p, "pPr")
    _sub(ppr, "jc", val="center")
    _sub(ppr, "spacing", line=str(cfg.line_spacing_twips or 240), lineRule="auto")
    paragraph._p.append(_make_run_element(str(page_number), font=cfg.font, size_pt=cfg.font_pt))


def _add_watermark(document: Document, cfg: LayoutConfig) -> None:
    section = document.sections[0]
    header = section.header
    header.is_linked_to_previous = False
    paragraph = header.paragraphs[0] if header.paragraphs else header.add_paragraph()
    for child in list(paragraph._p):
        paragraph._p.remove(child)
    ppr = _sub(paragraph._p, "pPr")
    _sub(ppr, "jc", val="center")
    run = paragraph._p.append(_make_run_element(REVIEW_WATERMARK, font=cfg.font, size_pt=18, bold=True))
    del run
    # VML watermark shape, retained in Review Redline only and stripped by the sanitizer.
    raw = (
        f'<w:r xmlns:w="{W_NS}" xmlns:v="{V_NS}" xmlns:o="urn:schemas-microsoft-com:office:office">'
        f"<w:pict>"
        f'<v:shape id="PowerPlusWaterMarkObject1" o:spid="_x0000_s2049" type="#_x0000_t136" '
        f'style="position:absolute;margin-left:0;margin-top:0;width:468pt;height:117pt;'
        f'rotation:315;z-index:-251658752" fillcolor="silver" stroked="f">'
        f'<v:textpath style="font-family:&quot;{cfg.font}&quot;;font-size:1pt" string="{REVIEW_WATERMARK}"/>'
        f"</v:shape></w:pict></w:r>"
    )
    paragraph._p.append(parse_xml(raw))


# ---------------------------------------------------------------------------
# Review Redline rendering
# ---------------------------------------------------------------------------


@dataclass
class _RedlineState:
    document: Document
    body: etree._Element
    revision_id: int = 1
    paragraph_map: dict[str, etree._Element] = field(default_factory=dict)
    run_map: dict[str, list[Any]] = field(default_factory=dict)


def _next_revision_id(state: _RedlineState) -> str:
    value = state.revision_id
    state.revision_id += 1
    return str(value)


def _text_tokens(text: str) -> list[str]:
    return re.findall(r"\S+\s*|\s+", text)


def _diff_runs(
    paragraph: etree._Element,
    old_text: str,
    new_text: str,
    cfg: LayoutConfig,
    state: _RedlineState,
    *,
    bold: bool,
    date: str,
) -> list[etree._Element]:
    """Attach word/segment tracked changes for one stable-ID paragraph."""
    created_runs: list[etree._Element] = []
    if old_text == new_text:
        run = _make_run_element(new_text, font=cfg.font, size_pt=cfg.font_pt, bold=bold)
        paragraph.append(run)
        created_runs.append(run)
        return created_runs
    matcher = difflib.SequenceMatcher(a=_text_tokens(old_text), b=_text_tokens(new_text), autojunk=False)
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            text = "".join(_text_tokens(new_text)[j1:j2])
            if text:
                run = _make_run_element(text, font=cfg.font, size_pt=cfg.font_pt, bold=bold)
                paragraph.append(run)
                created_runs.append(run)
        elif tag == "insert":
            text = "".join(_text_tokens(new_text)[j1:j2])
            if not text:
                continue
            ins = etree.SubElement(paragraph, _w("ins"))
            ins.set(_w("id"), _next_revision_id(state))
            ins.set(_w("author"), REVISION_AUTHOR)
            ins.set(_w("date"), date)
            run = _make_run_element(text, font=cfg.font, size_pt=cfg.font_pt, bold=bold)
            ins.append(run)
            created_runs.append(run)
        elif tag == "delete":
            text = "".join(_text_tokens(old_text)[i1:i2])
            if not text:
                continue
            dele = etree.SubElement(paragraph, _w("del"))
            dele.set(_w("id"), _next_revision_id(state))
            dele.set(_w("author"), REVISION_AUTHOR)
            dele.set(_w("date"), date)
            run = _make_run_element(text, font=cfg.font, size_pt=cfg.font_pt, bold=bold, deleted=True)
            dele.append(run)
        elif tag == "replace":
            old_del = "".join(_text_tokens(old_text)[i1:i2])
            new_ins = "".join(_text_tokens(new_text)[j1:j2])
            if old_del:
                dele = etree.SubElement(paragraph, _w("del"))
                dele.set(_w("id"), _next_revision_id(state))
                dele.set(_w("author"), REVISION_AUTHOR)
                dele.set(_w("date"), date)
                dele.append(
                    _make_run_element(old_del, font=cfg.font, size_pt=cfg.font_pt, bold=bold, deleted=True)
                )
            if new_ins:
                ins = etree.SubElement(paragraph, _w("ins"))
                ins.set(_w("id"), _next_revision_id(state))
                ins.set(_w("author"), REVISION_AUTHOR)
                ins.set(_w("date"), date)
                run = _make_run_element(new_ins, font=cfg.font, size_pt=cfg.font_pt, bold=bold)
                ins.append(run)
                created_runs.append(run)
    return created_runs


def _render_review_redline(ir: CanonicalIR, parent: CanonicalIR | None) -> bytes:
    cfg = REVIEW_LAYOUT
    document = _new_document(cfg, ir)
    body = _body(document)
    # Remove python-docx's initial empty paragraph if present.
    for p in list(body.findall(_w("p"))):
        body.remove(p)
    state = _RedlineState(document=document, body=body)
    date = ir.timestamp
    parent_blocks = {block.id: block for block in core_blocks(parent)} if parent is not None else {}
    blocks = core_blocks(ir)
    current_ids = {block.id for block in blocks}

    # Render core blocks anchored by stable IDs via content controls.
    for block in blocks:
        if block.kind == "equation":
            paragraph = _make_omml_paragraph(block.text, cfg)
            _append_in_sdt(body, paragraph, block.id)
            state.paragraph_map[block.id] = paragraph
            continue
        bold = block.kind in ("title", "heading")
        size = 14 if block.kind == "title" else cfg.font_pt
        if block.kind == "title":
            align = "center"
        else:
            align = None
        paragraph = etree.Element(_w("p"))
        ppr = _sub(paragraph, "pPr")
        if align:
            _sub(ppr, "jc", val=align)
        _sub(ppr, "spacing", line=str(cfg.line_spacing_twips), lineRule="auto", after="120")
        old_block = parent_blocks.get(block.id)
        if parent is None:
            # Revision 1 is clean: no tracked revisions at all.
            run = _make_run_element(
                block.text, font=cfg.font, size_pt=14 if block.kind == "title" else cfg.font_pt, bold=bold
            )
            paragraph.append(run)
            runs = [run]
        elif old_block is None:
            # A brand new block in revision > 1 is fully inserted.
            ins = etree.SubElement(paragraph, _w("ins"))
            ins.set(_w("id"), _next_revision_id(state))
            ins.set(_w("author"), REVISION_AUTHOR)
            ins.set(_w("date"), date)
            run = _make_run_element(
                block.text, font=cfg.font, size_pt=14 if block.kind == "title" else cfg.font_pt, bold=bold
            )
            ins.append(run)
            runs = [run]
        else:
            runs = _diff_runs(paragraph, old_block.text, block.text, cfg, state, bold=bold, date=date)
        _append_in_sdt(body, paragraph, block.id)
        state.paragraph_map[block.id] = paragraph
        state.run_map[block.id] = runs

    # Removed parent blocks are explicitly deleted, never silently renumbered.
    if parent is not None:
        removed = [block for block in core_blocks(parent) if block.id not in current_ids]
        for block in removed:
            paragraph = etree.Element(_w("p"))
            ppr = _sub(paragraph, "pPr")
            _sub(ppr, "spacing", line=str(cfg.line_spacing_twips), lineRule="auto", after="120")
            dele = etree.SubElement(paragraph, _w("del"))
            dele.set(_w("id"), _next_revision_id(state))
            dele.set(_w("author"), REVISION_AUTHOR)
            dele.set(_w("date"), date)
            dele.append(
                _make_run_element(
                    block.text,
                    font=cfg.font,
                    size_pt=cfg.font_pt,
                    bold=block.kind in ("title", "heading"),
                    deleted=True,
                )
            )
            _append_in_sdt(body, paragraph, block.id)
            state.paragraph_map[block.id] = paragraph

    # Finding-anchored margin comments.
    if cfg.include_comments and ir.findings:
        from docx.text.run import Run
        from docx.text.paragraph import Paragraph

        for finding in ir.findings:
            paragraph = state.paragraph_map.get(finding.target_id)
            run_elements: list[etree._Element] = []
            if paragraph is not None:
                for r_el in paragraph.iter(_w("r")):
                    # Skip runs inside w:del; comments must anchor visible accepted content.
                    ancestor = r_el.getparent()
                    inside_del = False
                    while ancestor is not None and ancestor is not paragraph:
                        if _local(ancestor) == "del":
                            inside_del = True
                            break
                        ancestor = ancestor.getparent()
                    if not inside_del and (r_el.find(_w("t")) is not None):
                        run_elements.append(r_el)
                if not run_elements:
                    run_elements = [r for r in paragraph.iter(_w("r"))]
            else:
                # Anchor unknown targets to the title paragraph deterministically.
                title = state.paragraph_map.get("TITLE")
                if title is not None:
                    run_elements = [r for r in title.iter(_w("r"))]
            if run_elements:
                parent_para = Paragraph(paragraph, document._body)
                runs = [Run(r_el, parent_para) for r_el in run_elements]
                comment_text = f"[{finding.id}] {finding.code} ({finding.severity}) target={finding.target_id}"
                if finding.message:
                    comment_text += f": {finding.message}"
                document.add_comment(runs, text=comment_text, author=REVISION_AUTHOR, initials="PS")

    # Traceability Appendix (review-only framing stripped by Parity Oracle).
    if cfg.include_traceability:
        _add_page_break_paragraph(document, cfg)
        appendix_heading = _make_paragraph_element(
            TRACEABILITY_HEADING, cfg, bold=True, align=None, style_id=_style_id_for(document, "TraceabilityAppendix")
        )
        body.insert(len(body) - 1, appendix_heading)
        appendix_style = _style_id_for(document, "TraceabilityAppendix")
        parent_hashes = {
            block.id: hashlib.sha256(block.text.encode("utf-8")).hexdigest()[:16]
            for block in (core_blocks(parent) if parent is not None else [])
        }
        for block in blocks:
            current_hash = hashlib.sha256(block.text.encode("utf-8")).hexdigest()[:16]
            previous_hash = parent_hashes.get(block.id, "-")
            if parent is not None and block.id not in parent_hashes:
                status = "inserted"
            elif parent is not None and parent_hashes.get(block.id) != current_hash:
                status = "changed"
            elif parent is not None:
                status = "unchanged"
            else:
                status = "base"
            line = f"{block.id} | {block.kind} | {previous_hash} | {current_hash} | {status}"
            body.insert(
                len(body) - 1,
                _make_paragraph_element(line, cfg, style_id=appendix_style, size_pt=9),
            )
        for block in (core_blocks(parent) if parent is not None else []):
            if block.id not in current_ids:
                body.insert(
                    len(body) - 1,
                    _make_paragraph_element(
                        f"{block.id} | {block.kind} | deleted | - | removed",
                        cfg,
                        style_id=appendix_style,
                        size_pt=9,
                    ),
                )
        for finding in ir.findings:
            body.insert(
                len(body) - 1,
                _make_paragraph_element(
                    f"FINDING {finding.id} | {finding.target_id} | {finding.code} | {finding.severity}",
                    cfg,
                    style_id=appendix_style,
                    size_pt=9,
                ),
            )

    _add_watermark(document, cfg)
    buffer = io.BytesIO()
    document.save(buffer)
    return _normalize_fonts_package(buffer.getvalue(), keep_theme=True, timestamp=ir.timestamp)


# ---------------------------------------------------------------------------
# Filing Clean rendering (US and India Form 2 adapters)
# ---------------------------------------------------------------------------


def _wrap_estimate(text: str, width: int) -> int:
    if not text:
        return 1
    return max(1, len(textwrap.wrap(text, width=width)))


def _paginate_india(ir: CanonicalIR, cfg: LayoutConfig) -> list[list[tuple[str, Any]]]:
    """Deterministic page plan for India Form 2 with static per-page footers."""
    width_chars = 52
    max_lines = 30
    pages: list[list[tuple[str, Any]]] = []
    frame_style = "FilingFrame"
    applicant = ir.applicant or {}
    applicant_name = str(applicant.get("name") or "[To be completed by applicant]")
    nationality = str(applicant.get("nationality") or "[To be completed by applicant]")
    address = str(applicant.get("address") or "[To be completed by applicant]")
    frame_blocks: list[tuple[str, Any]] = [
        ("frame", "FORM 2"),
        ("frame", "THE PATENTS ACT, 1970"),
        ("frame", "(See section 10; rule 13)"),
        ("frame", f"TITLE OF THE INVENTION: {ir.title}"),
        ("frame", f"APPLICANT: {applicant_name}"),
        ("frame", f"Nationality: {nationality}"),
        ("frame", f"Address: {address}"),
        (
            "frame",
            "The following specification particularly describes the invention and the manner in which it is to be performed:",
        ),
    ]
    pages.append([("frame", text) for _, text in frame_blocks])

    blocks = core_blocks(ir)
    claim_blocks = [block for block in blocks if block.kind == "claim"]
    before_claims = [
        block for block in blocks
        if block.id not in {c.id for c in claim_blocks} and block.id not in ("SEC.CLAIMS", "SEC.ABSTRACT", "ABSTRACT")
    ]
    after_claims = [block for block in blocks if block.id in ("SEC.ABSTRACT", "ABSTRACT")]
    width_chars = 52
    max_lines = 30

    def chunk(sequence: list[Block], start_lines: int = 0) -> list[list[Block]]:
        pages_out: list[list[Block]] = []
        current: list[Block] = []
        used = start_lines
        for block in sequence:
            if block.kind == "equation":
                height = 2
            elif block.kind == "heading":
                height = 2
            else:
                height = _wrap_estimate(block.text, width_chars) + 1
            if used + height > max_lines and current:
                pages_out.append(current)
                current = []
                used = 0
            current.append(block)
            used += height
        if current:
            pages_out.append(current)
        return pages_out

    for page_blocks in chunk(before_claims):
        pages.append([(block.kind, block) for block in page_blocks])

    if claim_blocks:
        claim_pages: list[list[tuple[str, Any]]] = []
        current: list[tuple[str, Any]] = [("frame", "I/We Claim")]
        used = 3
        current.append(("heading", Block("SEC.CLAIMS", "heading", "Claims")))
        used += 2
        for block in claim_blocks:
            height = _wrap_estimate(block.text, width_chars) + 1
            if used + height + 6 > max_lines and len(current) > 2:
                claim_pages.append(current)
                current = []
                used = 0
            current.append((block.kind, block))
            used += height
        for frame_text in (
            "Dated this ____ day of ________________, ______.",
            "Signature: ____________________________________________",
            "Name of applicant / authorised patent agent: ____________________________",
        ):
            current.append(("frame", frame_text))
        claim_pages.append(current)
        # Only the first claim page starts with I/We Claim; continuation pages just carry claims.
        pages.extend(claim_pages)

    if after_claims:
        pages.append([(block.kind, block) for block in after_claims])
    return pages


def _render_filing_clean_india(ir: CanonicalIR, cfg: LayoutConfig) -> bytes:
    document = _new_document(cfg, ir)
    body = _body(document)
    for p in list(body.findall(_w("p"))):
        body.remove(p)
    pages = _paginate_india(ir, cfg)
    frame_style = _style_id_for(document, "FilingFrame")

    # One section per page so each page has a static bottom-centered page number
    # without any dynamic field.
    for page_index, page in enumerate(pages):
        if page_index == 0:
            section = document.sections[0]
        else:
            section = document.add_section(WD_SECTION.NEW_PAGE)
        _add_section_properties(section, cfg)
        for entry_kind, payload in page:
            if entry_kind == "frame":
                p = _make_paragraph_element(payload, cfg, style_id=frame_style)
                _append_before_sectpr(body, p)
            elif entry_kind == "heading":
                block: Block = payload
                p = _make_paragraph_element(block.text, cfg, bold=True)
                _append_before_sectpr(body, p)
            elif entry_kind == "equation":
                block = payload
                _append_before_sectpr(body, _make_omml_paragraph(block.text, cfg))
            elif entry_kind == "title":
                block = payload
                _append_before_sectpr(body, _make_paragraph_element(block.text, cfg, bold=True, align="center"))
            else:
                block = payload
                _append_before_sectpr(
                    body, _make_paragraph_element(block.text, cfg, bold=block.kind == "heading")
                )
        _add_centered_footer(section, page_index + 1, cfg)
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def _render_filing_clean_us(ir: CanonicalIR, cfg: LayoutConfig) -> bytes:
    document = _new_document(cfg, ir)
    body = _body(document)
    for p in list(body.findall(_w("p"))):
        body.remove(p)
    paragraph_number = 0
    for block in core_blocks(ir):
        if block.kind == "equation":
            _append_before_sectpr(body, _make_omml_paragraph(block.text, cfg))
            continue
        text = block.text
        if block.kind == "paragraph" and block.detail:
            paragraph_number += 1
            text = f"[{paragraph_number:04d}] {text}"
        align = "center" if block.kind == "title" else None
        _append_before_sectpr(
            body,
            _make_paragraph_element(
                text,
                cfg,
                bold=block.kind in ("title", "heading"),
                size_pt=14 if block.kind == "title" else cfg.font_pt,
                align=align,
            ),
        )
    buffer = io.BytesIO()
    document.save(buffer)
    return buffer.getvalue()


def _render_filing_clean(ir: CanonicalIR, jurisdiction: str) -> bytes:
    if jurisdiction == "US":
        return _render_filing_clean_us(ir, US_LAYOUT)
    if jurisdiction == "IN":
        return _render_filing_clean_india(ir, INDIA_LAYOUT)
    raise ValueError("unsupported_jurisdiction")


# ---------------------------------------------------------------------------
# Deterministic package normalization + theme-font normalization
# ---------------------------------------------------------------------------


def _normalized_zip(parts: dict[str, bytes]) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=6) as archive:
        for name in sorted(parts):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            info.external_attr = 0o600 << 16
            archive.writestr(info, parts[name])
    return out.getvalue()


def _read_parts(data: bytes) -> dict[str, bytes]:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return {name: archive.read(name) for name in archive.namelist()}


def _parse_xml(data: bytes) -> etree._Element:
    return etree.fromstring(data, parser=_SECURE_PARSER)


def _serialize_xml(root: etree._Element) -> bytes:
    return etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)


def _normalize_fonts_package(
    data: bytes,
    *,
    keep_theme: bool = True,
    timestamp: str | None = None,
) -> bytes:
    parts = _read_parts(data)
    pinned_date = timestamp or DEFAULT_TIMESTAMP
    for name in list(parts):
        if name.endswith(".xml") and (name.startswith("word/") or name == "[Content_Types].xml"):
            if name == "[Content_Types].xml":
                continue
            try:
                root = _parse_xml(parts[name])
            except etree.XMLSyntaxError:
                continue
            changed = False
            for el in root.iter():
                local = _local(el)
                if local == "comment" and _ns(el) == W_NS:
                    if el.get(_w("date")) != pinned_date:
                        el.set(_w("date"), pinned_date)
                        changed = True
                elif local == "rFonts":
                    for attr in list(el.attrib):
                        if etree.QName(attr).localname.lower().endswith("theme"):
                            del el.attrib[attr]
                            changed = True
                    for attr in ("ascii", "hAnsi", "eastAsia", "cs"):
                        value = el.get(_w(attr))
                        if not value:
                            el.set(_w(attr), SHARED_FONT)
                            changed = True
                        elif value not in APPROVED_FONTS and value != MATH_FONT:
                            el.set(_w(attr), SHARED_FONT)
                            changed = True
                elif local == "fontScheme":
                    for font_el in el.iter():
                        if _local(font_el) in ("latin", "ea", "cs", "font") and font_el.get("typeface") is not None:
                            if font_el.get("typeface") not in APPROVED_FONTS:
                                font_el.set("typeface", SHARED_FONT)
                                changed = True
                elif local in ("rPr", "pPr") and _ns(el) == W_NS:
                    pass
            if changed:
                parts[name] = _serialize_xml(root)
    if not keep_theme and "word/theme/theme1.xml" in parts:
        root = _parse_xml(parts["word/theme/theme1.xml"])
        for font_el in root.iter():
            if _local(font_el) in ("latin", "ea", "cs", "font") and font_el.get("typeface") is not None:
                font_el.set("typeface", SHARED_FONT)
        parts["word/theme/theme1.xml"] = _serialize_xml(root)
    return _normalized_zip(parts)


# ---------------------------------------------------------------------------
# Hardened lxml sanitizer + deterministic XPath assertions
# ---------------------------------------------------------------------------

_DROP_PART_PATTERNS = (
    re.compile(r"^customXml/"),
    re.compile(r"^word/customXml/"),
    re.compile(r"^word/vbaProject\.bin$"),
    re.compile(r"^word/vbaData\.xml$"),
    re.compile(r"^word/activeX/"),
    re.compile(r"^word/embeddings/"),
    re.compile(r"^word/glossary/"),
    re.compile(r"^word/comments"),
    re.compile(r"^word/people\.xml$"),
    re.compile(r"^docProps/custom\.xml$"),
    re.compile(r"^docProps/app\.xml$"),
    re.compile(r"^docProps/thumbnail\.jpeg$"),
)

_MACRO_CONTENT_TYPE = "application/vnd.ms-word.document.macroEnabled.main+xml"
_STANDARD_CONTENT_TYPE = "application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"

_REVISION_RANGE_LOCALS = {
    "commentRangeStart",
    "commentRangeEnd",
    "commentReference",
    "annotationRef",
    "moveFromRangeStart",
    "moveFromRangeEnd",
    "moveToRangeStart",
    "moveToRangeEnd",
    "customXmlInsRangeStart",
    "customXmlInsRangeEnd",
    "customXmlDelRangeStart",
    "customXmlDelRangeEnd",
    "customXmlMoveFromRangeStart",
    "customXmlMoveFromRangeEnd",
    "customXmlMoveToRangeStart",
    "customXmlMoveToRangeEnd",
    "bookmarkStart",
    "bookmarkEnd",
    "proofErr",
    "permStart",
    "permEnd",
    "fldChar",
    "instrText",
    "fldData",
    "trackRevisions",
    "docVars",
    "attachedTemplate",
    "mailMerge",
}


def _unwrap(element: etree._Element) -> None:
    parent = element.getparent()
    if parent is None:
        return
    index = parent.index(element)
    for child in list(element):
        parent.insert(index, child)
        index += 1
    parent.remove(element)


def _remove(element: etree._Element) -> None:
    parent = element.getparent()
    if parent is not None:
        parent.remove(element)


def _sanitize_xml_tree(root: etree._Element, part_name: str) -> bool:
    changed = False
    is_header_footer = bool(re.search(r"word/(header|footer)\d*\.xml$", part_name))

    # 1. Content controls: promote w:sdtContent children.
    while True:
        sdts = [el for el in root.iter() if _local(el) == "sdt"]
        if not sdts:
            break
        for sdt in sdts:
            content = next((child for child in sdt if _local(child) == "sdtContent"), None)
            if content is not None:
                parent = sdt.getparent()
                if parent is not None:
                    index = parent.index(sdt)
                    for child in list(content):
                        parent.insert(index, child)
                        index += 1
                _remove(sdt)
            else:
                _remove(sdt)
            changed = True

    # 2. customXml wrappers: strip metadata, retain visible content.
    while True:
        nodes = [el for el in root.iter() if _local(el) == "customXml"]
        if not nodes:
            break
        for node in nodes:
            _unwrap(node)
            changed = True

    # 3. Revisions: accept all insertions, drop deletions and change metadata.
    for el in list(root.iter()):
        local = _local(el)
        if local in ("del", "moveFrom", "sdtPr", "sdtEndPr") or local.endswith("Change"):
            _remove(el)
            changed = True
    while True:
        nodes = [el for el in root.iter() if _local(el) in ("ins", "moveTo")]
        if not nodes:
            break
        for node in nodes:
            _unwrap(node)
            changed = True

    # 4. Hidden runs: remove runs whose run properties hide them (before clearing flags).
    for el in list(root.iter()):
        if _local(el) == "r":
            rpr = next((child for child in el if _local(child) == "rPr"), None)
            if rpr is not None and any(
                _local(desc) in ("vanish", "specVanish", "webHidden") for desc in rpr.iter()
            ):
                _remove(el)
                changed = True
            elif any(_local(desc) == "delText" for desc in el):
                # Deleted text should already be gone with w:del.
                _remove(el)
                changed = True
    for el in list(root.iter()):
        if _local(el) in ("vanish", "specVanish", "webHidden"):
            _remove(el)
            changed = True

    # 5. Comments, bookmarks, field controls and other metadata.
    for el in list(root.iter()):
        local = _local(el)
        if local in _REVISION_RANGE_LOCALS:
            _remove(el)
            changed = True
        elif local == "fldSimple":
            _unwrap(el)
            changed = True
        elif local == "hyperlink":
            _unwrap(el)
            changed = True

    # 6. Watermarks: drop VML shapes / picts in headers/footers and review marks.
    for el in list(root.iter()):
        local = _local(el)
        ns = _ns(el)
        if local == "pict":
            _remove(el)
            changed = True
        elif ns == V_NS and local in ("shape", "shapetype", "textpath", "imagedata", "group"):
            _remove(el)
            changed = True
        elif local == "shape" and (
            "watermark" in (el.get("id", "") + el.get("name", "")).lower()
            or "review" in (el.get("id", "") + el.get("name", "")).lower()
        ):
            _remove(el)
            changed = True
        elif local == "background":
            _remove(el)
            changed = True
    # Remove paragraphs that consist solely of the review watermark text.
    for el in list(root.iter()):
        if _local(el) == "p":
            text = "".join(t.text or "" for t in el.iter() if _local(t) == "t")
            if REVIEW_WATERMARK in text:
                _remove(el)
                changed = True

    # 7. Fonts: strip *Theme attrs and pin approved literal fonts.
    for el in list(root.iter()):
        if _local(el) == "rFonts":
            in_math = False
            ancestor = el.getparent()
            while ancestor is not None:
                if _local(ancestor) == "oMath" or _local(ancestor) == "rPr" and _ns(ancestor) == M_NS:
                    in_math = True
                    break
                ancestor = ancestor.getparent()
            target = MATH_FONT if in_math else None
            for attr in list(el.attrib):
                if etree.QName(attr).localname.lower().endswith("theme"):
                    del el.attrib[attr]
                    changed = True
            for attr in ("ascii", "hAnsi", "eastAsia", "cs"):
                value = el.get(_w(attr))
                if not value:
                    el.set(_w(attr), target or SHARED_FONT)
                    changed = True
                elif value not in APPROVED_FONTS and value != MATH_FONT:
                    el.set(_w(attr), target or SHARED_FONT)
                    changed = True
            if target == MATH_FONT:
                for attr in ("ascii", "hAnsi", "eastAsia", "cs"):
                    if el.get(_w(attr)) != MATH_FONT:
                        el.set(_w(attr), MATH_FONT)
                        changed = True

    # 8. Remove visible runs carrying findings/rubric metadata markers and metadata attrs.
    metadata_marker = re.compile(r"(?i)(rubricmetadata|findingmetadata|rubric_version|finding_id|rubric:|findings:)")
    for el in list(root.iter()):
        if _local(el) == "r":
            text = "".join(t.text or "" for t in el.iter() if _local(t) in ("t", "delText"))
            if metadata_marker.search(text):
                _remove(el)
                changed = True
    for el in list(root.iter()):
        for attr in list(el.attrib):
            if any(token in attr.lower() for token in ("rubric", "finding")):
                del el.attrib[attr]
                changed = True
    return changed


def _sanitize_theme(data: bytes) -> bytes:
    root = _parse_xml(data)
    for el in root.iter():
        if el.get("typeface") is not None:
            el.set("typeface", SHARED_FONT)
    return _serialize_xml(root)


def _sanitize_content_types(data: bytes, dropped_names: set[str]) -> bytes:
    root = _parse_xml(data)
    ns = "http://schemas.openxmlformats.org/package/2006/content-types"
    for child in list(root):
        if _local(child) == "Override":
            part = child.get("PartName", "").lstrip("/")
            ctype = child.get("ContentType", "")
            if part in dropped_names or "macroEnabled" in ctype or "vba" in ctype.lower():
                root.remove(child)
                continue
            if part == "word/document.xml":
                child.set("ContentType", _STANDARD_CONTENT_TYPE)
        elif _local(child) == "Default":
            ext = (child.get("Extension") or "").lower()
            ctype = child.get("ContentType") or ""
            if ext in ("bin", "vba") or "macroEnabled" in ctype:
                root.remove(child)
    # Ensure standard document override exists.
    if not any(
        _local(child) == "Override" and child.get("PartName") == "/word/document.xml" for child in root
    ):
        override = etree.SubElement(root, f"{{{ns}}}Override")
        override.set("PartName", "/word/document.xml")
        override.set("ContentType", _STANDARD_CONTENT_TYPE)
    return _serialize_xml(root)


def _sanitize_rels(data: bytes, dropped_names: set[str]) -> bytes:
    root = _parse_xml(data)
    dropped_types = ("/customXml", "/vbaProject", "/comments", "/people", "/glossaryDocument", "/activeX", "/package")
    for child in list(root):
        if _local(child) != "Relationship":
            continue
        rtype = child.get("Type", "")
        target = child.get("Target", "")
        mode = child.get("TargetMode", "")
        if mode == "External" or any(rtype.endswith(suffix) for suffix in dropped_types):
            root.remove(child)
            continue
        target_clean = target.lstrip("/")
        # Resolve relative targets like comments.xml or ../customXml/item1.xml.
        base = target_clean
        if not target_clean.startswith("word/") and "word/" + target_clean in dropped_names:
            base = "word/" + target_clean
        if target_clean in dropped_names or base in dropped_names or any(
            pattern.search(target_clean) for pattern in _DROP_PART_PATTERNS
        ):
            root.remove(child)
    return _serialize_xml(root)


def _sanitize_core_props(data: bytes) -> bytes:
    root = _parse_xml(data)
    title = ""
    for el in root.iter():
        if _local(el) == "title" and el.text:
            title = el.text
            break
    ns_cp = "http://schemas.openxmlformats.org/package/2006/metadata/core-properties"
    ns_dc = "http://purl.org/dc/elements/1.1/"
    ns_dcterms = "http://purl.org/dc/terms/"
    ns_xsi = "http://www.w3.org/2001/XMLSchema-instance"
    escaped_title = (
        title.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;").replace('"', "&quot;")
    )
    minimal = (
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>'
        f'<cp:coreProperties xmlns:cp="{ns_cp}" xmlns:dc="{ns_dc}" xmlns:dcterms="{ns_dcterms}" '
        f'xmlns:xsi="{ns_xsi}">'
        f"<dc:title>{escaped_title}</dc:title>"
        f"<dc:creator>{REVISION_AUTHOR}</dc:creator>"
        f"<cp:lastModifiedBy>{REVISION_AUTHOR}</cp:lastModifiedBy>"
        f'<dcterms:created xsi:type="dcterms:W3CDTF">{DEFAULT_TIMESTAMP}</dcterms:created>'
        f'<dcterms:modified xsi:type="dcterms:W3CDTF">{DEFAULT_TIMESTAMP}</dcterms:modified>'
        "</cp:coreProperties>"
    )
    del root
    return minimal.encode("utf-8")


def sanitize_docx(data: bytes) -> bytes:
    """Strip every review/macro/metadata construct from a DOCX package."""
    parts = _read_parts(data)
    dropped: set[str] = set()
    for name in list(parts):
        if any(pattern.search(name) for pattern in _DROP_PART_PATTERNS):
            dropped.add(name)
            del parts[name]
    for name in list(parts):
        if name.startswith("word/_rels/") and name.endswith(".rels"):
            # Clean relationships first, then drop empty relationship parts for removed parts.
            parts[name] = _sanitize_rels(parts[name], dropped)
        elif name == "_rels/.rels":
            parts[name] = _sanitize_rels(parts[name], dropped)
    for name in list(parts):
        if name.endswith(".xml") and name != "[Content_Types].xml":
            if name == "word/theme/theme1.xml":
                parts[name] = _sanitize_theme(parts[name])
            elif name == "docProps/core.xml":
                parts[name] = _sanitize_core_props(parts[name])
            else:
                try:
                    root = _parse_xml(parts[name])
                except etree.XMLSyntaxError:
                    continue
                if _sanitize_xml_tree(root, name):
                    parts[name] = _serialize_xml(root)
    if "[Content_Types].xml" in parts:
        parts["[Content_Types].xml"] = _sanitize_content_types(parts["[Content_Types].xml"], dropped)
    # The document root must have been normalized (even if unchanged, reserialize stale theme XML).
    if "word/theme/theme1.xml" in parts:
        parts["word/theme/theme1.xml"] = _sanitize_theme(parts["word/theme/theme1.xml"])
    return _normalized_zip(parts)


_FORBIDDEN_LOCALS = {
    "sdt",
    "sdtPr",
    "sdtContent",
    "customXml",
    "ins",
    "del",
    "delText",
    "moveFrom",
    "moveTo",
    "moveFromRangeStart",
    "moveFromRangeEnd",
    "moveToRangeStart",
    "moveToRangeEnd",
    "commentRangeStart",
    "commentRangeEnd",
    "commentReference",
    "vanish",
    "specVanish",
    "webHidden",
    "fldSimple",
    "fldChar",
    "instrText",
    "fldData",
    "bookmarkStart",
    "bookmarkEnd",
    "pict",
    "background",
    "docVars",
    "trackRevisions",
}


def sanitized_violations(data: bytes) -> list[str]:
    """Deterministic XPath assertions over every XML part of a sanitized package."""
    violations: list[str] = []
    try:
        parts = _read_parts(data)
    except zipfile.BadZipFile:
        return ["package_not_zip"]
    for name in sorted(parts):
        if any(pattern.search(name) for pattern in _DROP_PART_PATTERNS):
            violations.append(f"forbidden_part:{name}")
    if "[Content_Types].xml" in parts:
        ct_root = _parse_xml(parts["[Content_Types].xml"])
        for el in ct_root:
            ctype = el.get("ContentType", "")
            if "macroEnabled" in ctype or "vba" in ctype.lower():
                violations.append("content_type_macro_enabled")
            if el.get("Extension", "").lower() in ("bin", "vba"):
                violations.append("content_type_bin_default")
            if el.get("PartName", "").startswith("/customXml") or "comments" in el.get("PartName", ""):
                violations.append(f"content_type_forbidden:{el.get('PartName')}")
            if el.get("PartName") == "/word/document.xml" and ctype != _STANDARD_CONTENT_TYPE:
                violations.append("document_content_type_not_standard")
    for name in sorted(parts):
        if not name.endswith(".xml"):
            continue
        if name == "[Content_Types].xml":
            continue
        try:
            root = _parse_xml(parts[name])
        except etree.XMLSyntaxError:
            violations.append(f"xml_parse_error:{name}")
            continue
        # XPath assertion: no review/sanitizer-forbidden element remains.
        for el in root.iter():
            local = _local(el)
            if local in _FORBIDDEN_LOCALS or local.endswith("Change"):
                violations.append(f"forbidden_element:{name}:{local}")
            if local == "rFonts":
                for attr in el.attrib:
                    if etree.QName(attr).localname.lower().endswith("theme"):
                        violations.append(f"theme_font_attribute:{name}:{etree.QName(attr).localname}")
        if name == "word/theme/theme1.xml":
            for el in root.iter():
                typeface = el.get("typeface")
                if typeface is not None and typeface not in APPROVED_FONTS:
                    violations.append(f"unapproved_theme_font:{typeface}")
        if name.startswith("word/_rels/") or name == "_rels/.rels":
            for rel in root.iter():
                if _local(rel) != "Relationship":
                    continue
                rtype = rel.get("Type", "")
                if any(
                    rtype.endswith(suffix)
                    for suffix in ("/customXml", "/vbaProject", "/comments", "/people", "/activeX")
                ):
                    violations.append(f"forbidden_relationship:{name}:{rtype}")
    # Deterministic XPath checks for document-specific traps.
    for xml_name in [n for n in parts if n.startswith("word/") and n.endswith(".xml")]:
        root = _parse_xml(parts[xml_name])
        for xpath in (
            "//*[local-name()='fldSimple']",
            "//*[local-name()='fldChar']",
            "//*[local-name()='instrText']",
            "//*[local-name()='commentReference']",
            "//*[local-name()='bookmarkStart']",
            "//*[local-name()='sdt']",
        ):
            matches = root.xpath(xpath)
            if matches:
                violations.append(f"xpath_nonempty:{xml_name}:{xpath}")
        blob = parts[xml_name].decode("utf-8", errors="ignore")
        if REVIEW_WATERMARK in blob:
            violations.append(f"watermark_text_present:{xml_name}")
    # Metadata traps: customXml/docProps custom parts are already dropped; scan XML for rubric/finding markers.
    for name in sorted(parts):
        if not name.endswith(".xml"):
            continue
        blob = parts[name].decode("utf-8", errors="ignore").lower()
        for marker in ("rubricmetadata", "findingmetadata", "review — not for filing", "traceability appendix"):
            if marker in blob:
                violations.append(f"forbidden_metadata:{name}:{marker}")
    return sorted(set(violations))


def assert_sanitized(data: bytes) -> None:
    violations = sanitized_violations(data)
    if violations:
        raise SanitizationError(violations)


class SanitizationError(Exception):
    def __init__(self, violations: list[str]):
        self.violations = violations
        super().__init__("sanitization_failed")


# ---------------------------------------------------------------------------
# Format validators
# ---------------------------------------------------------------------------


def _twips_to_cm(value: int) -> float:
    return value / 1440.0 * 2.54


def _document_xml(data: bytes) -> etree._Element:
    return _parse_xml(_read_parts(data)["word/document.xml"])


def _all_text(root: etree._Element) -> str:
    return "\n".join(
        "".join(t.text or "" for t in p.iter() if _local(t) in ("t",))
        for p in root.iter() if _local(p) == "p"
    )


def _all_xml_text(data: bytes) -> str:
    parts = _read_parts(data)
    chunks = []
    for name in sorted(parts):
        if name.startswith("word/") and name.endswith(".xml") and "comments" not in name:
            root = _parse_xml(parts[name])
            chunks.append("".join(t.text or "" for t in root.iter() if _local(t) in ("t",)))
    return "\n".join(chunks)


def _sections(data: bytes) -> list[etree._Element]:
    root = _document_xml(data)
    return list(root.iter(_w("sectPr")))


def _fonts_in_document(data: bytes) -> list[str]:
    fonts: list[str] = []
    for name, blob in _read_parts(data).items():
        if not name.endswith(".xml") or not name.startswith("word/"):
            continue
        try:
            root = _parse_xml(blob)
        except etree.XMLSyntaxError:
            continue
        for el in root.iter():
            if _local(el) == "rFonts":
                for attr in ("ascii", "hAnsi", "eastAsia", "cs"):
                    value = el.get(_w(attr))
                    if value:
                        fonts.append(value)
    return fonts


def validate_filing_clean(data: bytes, ir: CanonicalIR, jurisdiction: str) -> list[FormatViolation]:
    violations: list[FormatViolation] = []
    if jurisdiction not in LAYOUTS:
        return [FormatViolation("JURISDICTION_UNSUPPORTED", jurisdiction)]
    cfg = LAYOUTS[jurisdiction]
    try:
        parts = _read_parts(data)
        root = _document_xml(data)
    except (KeyError, zipfile.BadZipFile, etree.XMLSyntaxError):
        return [FormatViolation("DOCX_INVALID", "Filing Clean is not a valid DOCX package")]
    sections = _sections(data)
    if not sections:
        return [FormatViolation("SECTION_MISSING", "document has no section properties")]
    first = sections[0]
    pg_sz = first.find(_w("pgSz"))
    pg_mar = first.find(_w("pgMar"))
    if pg_sz is None or pg_mar is None:
        return [FormatViolation("PAGE_SETUP_MISSING", "page size or margins missing")]

    def attr_int(el: etree._Element | None, name: str) -> int:
        if el is None:
            return 0
        return int(el.get(_w(name)) or 0)

    width = attr_int(pg_sz, "w")
    height = attr_int(pg_sz, "h")
    orientation = pg_sz.get(_w("orient"))
    if orientation not in (None, "portrait"):
        violations.append(FormatViolation("PAGE_ORIENTATION", "portrait orientation required"))
    if jurisdiction == "US":
        if (width, height) != (12240, 15840):
            violations.append(FormatViolation("US_PAGE_SIZE", f"US Letter required, got {width}x{height}"))
    else:
        if (width, height) != (11906, 16838):
            violations.append(FormatViolation("IN_PAGE_SIZE", f"A4 required, got {width}x{height}"))

    top_cm = _twips_to_cm(attr_int(pg_mar, "top"))
    bottom_cm = _twips_to_cm(attr_int(pg_mar, "bottom"))
    left_cm = _twips_to_cm(attr_int(pg_mar, "left"))
    right_cm = _twips_to_cm(attr_int(pg_mar, "right"))
    if jurisdiction == "US":
        if top_cm < 2.0 - 0.01 or bottom_cm < 2.0 - 0.01 or right_cm < 2.0 - 0.01:
            violations.append(FormatViolation("US_MARGINS", f"US margins too small: top={top_cm} bottom={bottom_cm} right={right_cm}"))
        if left_cm < 2.5 - 0.01:
            violations.append(FormatViolation("US_MARGINS", f"US left margin must be >= 2.5 cm, got {left_cm}"))
    else:
        if top_cm < 4.0 - 0.01 or left_cm < 4.0 - 0.01:
            violations.append(FormatViolation("IN_MARGINS", f"India top/left must be >= 4 cm: top={top_cm} left={left_cm}"))
        if bottom_cm < 3.0 - 0.01 or right_cm < 3.0 - 0.01:
            violations.append(FormatViolation("IN_MARGINS", f"India bottom/right must be >= 3 cm: bottom={bottom_cm} right={right_cm}"))

    # Font constraints and theme attributes.
    fonts = _fonts_in_document(data)
    if not fonts:
        violations.append(FormatViolation("FONT_MISSING", "no literal run fonts found"))
    for font in set(fonts):
        if font not in APPROVED_FONTS and font != MATH_FONT:
            violations.append(FormatViolation("FONT_UNAPPROVED", f"unapproved font {font}"))
    if jurisdiction == "US":
        for font in set(fonts):
            if font == MATH_FONT:
                continue
            if font not in APPROVED_FONTS:
                violations.append(FormatViolation("US_FONT", f"unapproved USPTO font {font}"))
        if ir.equations:
            has_omml = False
            has_cambria = False
            for el in root.iter():
                if _ns(el) == M_NS and _local(el) == "oMath":
                    has_omml = True
                    for desc in el.iter():
                        if _local(desc) == "rFonts" and desc.get(_w("ascii")) == MATH_FONT:
                            has_cambria = True
            if not has_omml or not has_cambria:
                violations.append(FormatViolation("US_OMML_FONT", "equations require OMML with Cambria Math"))
        text = _all_text(root)
        paragraphs = [
            "".join(t.text or "" for t in p.iter() if _local(t) == "t")
            for p in root.iter(_w("p"))
        ]
        expected_number = 1
        for block in core_blocks(ir):
            if block.kind == "paragraph" and block.detail:
                marker = f"[{expected_number:04d}] "
                if not any(line.startswith(marker) and line[len(marker):] == block.text for line in paragraphs):
                    violations.append(
                        FormatViolation("US_PARAGRAPH_NUMBER", f"missing sequential paragraph number {marker.strip()}")
                    )
                expected_number += 1
        for section in sections:
            if section.find(_w("lnNumType")) is not None:
                violations.append(FormatViolation("US_LINE_NUMBERS", "US filing clean must not contain line numbers"))
        if "/" in text and re.search(r"(?<!\w)/[A-Za-z][A-Za-z0-9 .,'-]{1,60}/(?!\w)", text):
            violations.append(FormatViolation("AUTO_S_SIGNATURE", "auto-populated /Name/ S-signature detected"))
    else:
        # Font height >= 0.28 cm => >= 8pt minimum for body runs.
        sizes: list[int] = []
        for el in root.iter(_w("sz")):
            value = el.get(_w("val"))
            if value and value.isdigit():
                sizes.append(int(value))
        if not sizes or min(sizes) < 16:
            violations.append(FormatViolation("IN_FONT_HEIGHT", "India font height must be >= 0.28 cm (8 pt)"))
        # Line spacing >= 1.5 (360 twips in auto rule).
        spacing_ok = True
        for el in root.iter(_w("spacing")):
            line = el.get(_w("line"))
            if line is not None and line.isdigit() and int(line) < 360:
                spacing_ok = False
        if not spacing_ok:
            violations.append(FormatViolation("IN_LINE_SPACING", "India line spacing must be >= 1.5"))
        spacing_nodes = list(root.iter(_w("spacing")))
        if not any(el.get(_w("line")) == "360" for el in spacing_nodes):
            violations.append(FormatViolation("IN_LINE_SPACING", "missing explicit 1.5 line spacing"))
        # Page numbers bottom-centered, static (no fields), consecutive.
        footer_parts = sorted(n for n in parts if re.match(r"word/footer\d*\.xml$", n))
        page_numbers: list[int] = []
        for name in footer_parts:
            froot = _parse_xml(parts[name])
            for f_p in froot.iter(_w("p")):
                jc = f_p.find(f"{_w('pPr')}/{_w('jc')}")
                text = "".join(t.text or "" for t in f_p.iter() if _local(t) == "t")
                if text.strip().isdigit() and jc is not None and jc.get(_w("val")) == "center":
                    page_numbers.append(int(text.strip()))
        if page_numbers != sorted(page_numbers) or page_numbers != list(range(1, len(page_numbers) + 1)) or not page_numbers:
            violations.append(FormatViolation("IN_PAGE_NUMBERS", "bottom-centered consecutive page numbers missing"))
        # Every-5th-line numbering.
        if not any(
            (ln := section.find(_w("lnNumType"))) is not None and ln.get(_w("countBy")) == "5"
            for section in sections
        ):
            violations.append(FormatViolation("IN_LINE_NUMBERING", "every 5th line numbering required"))
        # Title/abstract limits (zero truncation).
        title_words = len(ir.title.split())
        if title_words > 15:
            violations.append(FormatViolation("IN_TITLE_WORDS", f"India title has {title_words} words; max 15"))
        abstract_words = len(ir.abstract.split()) if ir.abstract.strip() else 0
        if abstract_words > 150:
            violations.append(FormatViolation("IN_ABSTRACT_WORDS", f"India abstract has {abstract_words} words; max 150"))
        # Parenthesized reference numerals.
        text = _all_text(root)
        for reference in ir.references:
            if f"({reference.numeral})" not in text:
                violations.append(FormatViolation("IN_REFERENCE_NUMERAL", f"reference {reference.numeral} not parenthesized"))
            if re.search(rf"(?<!\()\b{reference.numeral}\b(?!\))", text):
                violations.append(FormatViolation("IN_REFERENCE_NUMERAL", f"bare reference numeral {reference.numeral}"))
        # Fresh-page I/We Claim + blank signature block.
        claim_paragraphs = [p for p in root.iter(_w("p"))]
        iwe_text = "I/We Claim"
        found_iwe = False
        for p in claim_paragraphs:
            pt = "".join(t.text or "" for t in p.iter() if _local(t) == "t").strip()
            if pt == iwe_text:
                found_iwe = True
                has_break = p.find(f"{_w('pPr')}/{_w('pageBreakBefore')}") is not None
                if not has_break:
                    # It may start a new section due to page breaks in preceding paragraph.
                    previous = p.getprevious()
                    while previous is not None and _local(previous) not in ("p", "sectPr"):
                        previous = previous.getprevious()
                    if previous is not None and _local(previous) == "p":
                        if not any(_local(d) == "br" and d.get(_w("type")) == "page" for d in previous.iter()):
                            # Section break sits in a paragraph's pPr/sectPr.
                            if previous.find(f"{_w('pPr')}/{_w('sectPr')}") is None:
                                violations.append(FormatViolation("IN_CLAIMS_FRESH_PAGE", "I/We Claim must start on a fresh page"))
        if not found_iwe:
            violations.append(FormatViolation("IN_CLAIMS_FRESH_PAGE", "I/We Claim preamble missing"))
        all_text = _all_xml_text(data)
        if "Dated this" not in all_text or "Signature: ____" not in all_text:
            violations.append(FormatViolation("IN_SIGNATURE_BLOCK", "blank signature block missing"))
        if re.search(r"(?<!\w)/[A-Za-z][A-Za-z0-9 .,'-]{1,60}/(?!\w)", all_text):
            violations.append(FormatViolation("AUTO_S_SIGNATURE", "auto-populated /Name/ S-signature detected"))
        # Signature block must remain blank: no "Signed by" or filled name lines.
        for line in all_text.splitlines():
            if line.strip().startswith("Signature:") and set(line.split(":", 1)[1].strip()) - {"_", " "}:
                violations.append(FormatViolation("IN_SIGNATURE_NOT_BLANK", "signature field must be blank"))
    return violations


# ---------------------------------------------------------------------------
# Parity Oracle
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class ParityResult:
    passed: bool
    redline_blocked: bool
    clean_blocked: bool
    redline_text_sha256: str
    clean_text_sha256: str
    reason: str | None = None


class ParityMismatchError(Exception):
    def __init__(self, result: ParityResult):
        self.result = result
        super().__init__("parity_mismatch")


def _paragraph_style_name(paragraph: etree._Element) -> str:
    el = paragraph.find(f"{_w('pPr')}/{_w('pStyle')}")
    return el.get(_w("val")) if el is not None else ""


def _paragraph_visible_text(paragraph: etree._Element, *, accept_revisions: bool) -> str:
    chunks: list[str] = []
    for el in paragraph.iter():
        local = _local(el)
        ancestor = el.getparent()
        inside_del = False
        cursor = ancestor
        while cursor is not None and cursor is not paragraph:
            if _local(cursor) == "del":
                inside_del = True
                break
            cursor = cursor.getparent()
        if local == "t":
            if inside_del and not accept_revisions:
                continue
            if inside_del:
                continue
            chunks.append(el.text or "")
        elif local == "delText":
            continue
        elif local == "oMath":
            # Include OMML text in document order only once through m:t children.
            pass
        elif _ns(el) == M_NS and local == "t":
            chunks.append(el.text or "")
    return "".join(chunks)


def accept_revisions_plain_text(data: bytes, *, strip_review_frame: bool = True) -> bytes:
    """Accept tracked changes and strip review/adapter framing; return UTF-8 bytes."""
    root = _document_xml(data)
    lines: list[str] = []
    in_traceability = False
    for paragraph in root.iter(_w("p")):
        style = _paragraph_style_name(paragraph).lower()
        text = _paragraph_visible_text(paragraph, accept_revisions=True)
        if strip_review_frame:
            if style in ("traceabilityappendix",) or text.strip() == TRACEABILITY_HEADING:
                in_traceability = True
                continue
            if in_traceability:
                continue
            if text.strip() == REVIEW_WATERMARK:
                continue
            # Header/footer text never appears in document.xml body, but strip a stray watermark run.
            if REVIEW_WATERMARK in text:
                text = text.replace(REVIEW_WATERMARK, "")
        # Adapter framing: India Form 2 frame paragraphs are styled FilingFrame;
        # US [0001] numbering is adapter framing and stripped from the comparison.
        if style in ("filingframe",):
            continue
        text = re.sub(r"^\[\d{4}\]\s?", "", text)
        if text.strip() == "":
            continue
        lines.append(text)
    # Remove empty lines created solely by frame/watermark removal.
    while lines and not lines[0]:
        lines.pop(0)
    while lines and not lines[-1]:
        lines.pop()
    return "\n".join(lines).encode("utf-8")


def check_parity(redline: bytes, clean: bytes, jurisdiction: str) -> ParityResult:
    """Accept redline revisions/strip framing and compare byte-identical plain text."""
    if jurisdiction not in LAYOUTS:
        raise ValueError("unsupported_jurisdiction")
    redline_text = accept_revisions_plain_text(redline, strip_review_frame=True)
    clean_text = accept_revisions_plain_text(clean, strip_review_frame=True)
    passed = redline_text == clean_text
    return ParityResult(
        passed=passed,
        redline_blocked=not passed,
        clean_blocked=not passed,
        redline_text_sha256=hashlib.sha256(redline_text).hexdigest(),
        clean_text_sha256=hashlib.sha256(clean_text).hexdigest(),
        reason=None if passed else "parity_text_mismatch",
    )


def enforce_parity(redline: bytes, clean: bytes, jurisdiction: str) -> ParityResult:
    result = check_parity(redline, clean, jurisdiction)
    if not result.passed:
        raise ParityMismatchError(result)
    return result


# ---------------------------------------------------------------------------
# 300-DPI TIFF policy + LibreOffice preflight
# ---------------------------------------------------------------------------


class PreflightUnavailable(Exception):
    pass


class PreflightFailure(Exception):
    def __init__(self, violations: list[str]):
        self.violations = violations
        super().__init__("preflight_failed")


@dataclass(frozen=True)
class TiffPage:
    width: int
    height: int
    bits_per_sample: int
    samples_per_pixel: int
    compression: int
    photometric: int
    x_resolution: tuple[int, int]
    y_resolution: tuple[int, int]
    resolution_unit: int
    strip_bytes: tuple[int, ...]
    strip_offsets: tuple[int, ...]


@dataclass(frozen=True)
class TiffInfo:
    pages: tuple[TiffPage, ...]
    byte_order: str
    little_endian: bool


def parse_tiff(data: bytes) -> TiffInfo:
    if len(data) < 8 or data[:2] not in (b"II", b"MM"):
        raise ValueError("tiff_invalid_header")
    little = data[:2] == b"II"
    endian = "<" if little else ">"
    magic = struct.unpack(endian + "H", data[2:4])[0]
    if magic != 42:
        raise ValueError("tiff_invalid_magic")
    offset = struct.unpack(endian + "I", data[4:8])[0]
    pages: list[TiffPage] = []
    seen_offsets: set[int] = set()
    type_sizes = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8, 6: 1, 7: 1, 8: 2, 9: 4, 10: 8, 11: 4, 12: 8}
    while offset:
        if offset in seen_offsets or offset <= 0 or offset + 2 > len(data):
            raise ValueError("tiff_invalid_ifd")
        seen_offsets.add(offset)
        count = struct.unpack(endian + "H", data[offset:offset + 2])[0]
        cursor = offset + 2
        tags: dict[int, list[int]] = {}
        for _ in range(count):
            if cursor + 12 > len(data):
                raise ValueError("tiff_truncated_entry")
            tag, typ, num = struct.unpack(endian + "HHI", data[cursor:cursor + 8])
            value_field = data[cursor + 8:cursor + 12]
            cursor += 12
            size = type_sizes.get(typ, 1) * num
            if size <= 4:
                raw = value_field[:size]
            else:
                value_offset = struct.unpack(endian + "I", value_field)[0]
                if value_offset + size > len(data):
                    raise ValueError("tiff_truncated_value")
                raw = data[value_offset:value_offset + size]
            values: list[int] = []
            for index in range(num):
                piece = raw[index * (type_sizes.get(typ, 1)):(index + 1) * (type_sizes.get(typ, 1))]
                if typ == 3:
                    values.append(struct.unpack(endian + "H", piece)[0])
                elif typ == 4:
                    values.append(struct.unpack(endian + "I", piece)[0])
                elif typ == 5:
                    num_value, den_value = struct.unpack(endian + "II", piece)
                    values.extend([num_value, den_value])
                elif typ == 1:
                    values.append(piece[0])
                else:
                    values.append(int.from_bytes(piece, "little" if little else "big"))
            tags[tag] = values
        next_offset = struct.unpack(endian + "I", data[cursor:cursor + 4])[0]

        def first(tag: int, default: int = 0) -> int:
            values = tags.get(tag)
            return values[0] if values else default

        def pair(tag: int) -> tuple[int, int]:
            values = tags.get(tag) or [0, 1]
            if len(values) < 2:
                return (values[0], 1)
            return (values[0], values[1])

        strips_offsets_values = tags.get(273, [])
        strips_bytes_values = tags.get(279, [])
        page = TiffPage(
            width=first(256),
            height=first(257),
            bits_per_sample=first(258),
            samples_per_pixel=first(277, 1),
            compression=first(259, 1),
            photometric=first(262, 0),
            x_resolution=pair(282),
            y_resolution=pair(283),
            resolution_unit=first(296, 2),
            strip_bytes=tuple(strips_bytes_values),
            strip_offsets=tuple(strips_offsets_values),
        )
        pages.append(page)
        offset = next_offset
    if not pages:
        raise ValueError("tiff_no_pages")
    return TiffInfo(pages=tuple(pages), byte_order="little" if little else "big", little_endian=little)


def validate_tiff_policy(
    tiff_bytes: bytes,
    *,
    page_format: str,
    expected_pages: int | None = None,
) -> list[str]:
    violations: list[str] = []
    try:
        info = parse_tiff(tiff_bytes)
    except (ValueError, struct.error) as error:
        return [f"TIFF_PARSE:{error}"]
    nominal = {"A4": (2480, 3508), "Letter": (2550, 3300)}
    if page_format not in nominal:
        return [f"TIFF_UNKNOWN_PAGE:{page_format}"]
    want_w, want_h = nominal[page_format]
    if expected_pages is not None and len(info.pages) != expected_pages:
        violations.append(f"TIFF_PAGE_PARITY:{len(info.pages)}!={expected_pages}")
    for index, tiff_page in enumerate(info.pages, 1):
        if tiff_page.bits_per_sample != 1 or tiff_page.samples_per_pixel != 1:
            violations.append(f"TIFF_NOT_1BIT_PAGE:{index}")
        if tiff_page.compression not in (1, 4):
            violations.append(f"TIFF_UNSUPPORTED_COMPRESSION_PAGE:{index}:{tiff_page.compression}")
        if tiff_page.resolution_unit != 2:
            violations.append(f"TIFF_RESOLUTION_UNIT_PAGE:{index}:{tiff_page.resolution_unit}")
        for axis, resolution in (("x", tiff_page.x_resolution), ("y", tiff_page.y_resolution)):
            num, den = resolution
            if den == 0 or abs(num / den - 300.0) > 0.5:
                violations.append(f"TIFF_DPI_PAGE:{index}:{axis}:{num}/{den}")
        if abs(tiff_page.width - want_w) > 2 or abs(tiff_page.height - want_h) > 2:
            violations.append(
                f"TIFF_DIMENSIONS_PAGE:{index}:{tiff_page.width}x{tiff_page.height}!={want_w}x{want_h}"
            )
        if tiff_page.height < tiff_page.width:
            violations.append(f"TIFF_NOT_PORTRAIT_PAGE:{index}")
        if not tiff_page.strip_bytes or sum(tiff_page.strip_bytes) == 0:
            violations.append(f"TIFF_BLANK_PAGE:{index}")
        for strip_offset, strip_size in zip(tiff_page.strip_offsets, tiff_page.strip_bytes):
            if strip_offset + strip_size > len(tiff_bytes):
                violations.append(f"TIFF_TRUNCATED_STRIP_PAGE:{index}")
    return violations


@dataclass(frozen=True)
class PreflightResult:
    status: str  # passed | failed | renderer_unavailable
    structural_ok: bool
    renderer_available: bool
    renderer_command: tuple[str, ...] | None
    page_format: str
    page_count: int | None = None
    tiff_pages: int | None = None
    violations: tuple[str, ...] = ()
    availability_note: str | None = None


def find_libreoffice() -> str | None:
    return shutil.which("soffice") or shutil.which("libreoffice")


def find_rasterizer() -> str | None:
    return shutil.which("pdftoppm")


def _structural_preflight(docx_bytes: bytes, page_format: str) -> tuple[bool, list[str]]:
    violations: list[str] = []
    try:
        parts = _read_parts(docx_bytes)
    except zipfile.BadZipFile:
        return False, ["not_a_zip"]
    for required in ("[Content_Types].xml", "word/document.xml"):
        if required not in parts:
            violations.append(f"missing_part:{required}")
    if violations:
        return False, violations
    try:
        root = _document_xml(docx_bytes)
    except etree.XMLSyntaxError:
        return False, ["document_xml_invalid"]
    if not list(root.iter(_w("p"))):
        violations.append("no_paragraphs")
    sections = _sections(docx_bytes)
    if not sections:
        violations.append("no_sections")
    else:
        pg_sz = sections[0].find(_w("pgSz"))
        if pg_sz is None or int(pg_sz.get(_w("w")) or 0) <= 0 or int(pg_sz.get(_w("h")) or 0) <= 0:
            violations.append("page_size_invalid")
        orient = pg_sz.get(_w("orient")) if pg_sz is not None else None
        if orient not in (None, "portrait"):
            violations.append("page_not_portrait")
    try:
        document = Document(io.BytesIO(docx_bytes))
        if not document.paragraphs:
            violations.append("python_docx_no_paragraphs")
    except Exception:
        violations.append("python_docx_open_failed")
    if "word/vbaProject.bin" in parts:
        violations.append("macro_present")
    return not violations, violations


def _run_libreoffice_pdf(docx_bytes: bytes, libreoffice: str, workdir: Path) -> bytes:
    source = workdir / "preflight.docx"
    source.write_bytes(docx_bytes)
    result = subprocess.run(
        [libreoffice, "--headless", "--convert-to", "pdf", "--outdir", str(workdir), str(source)],
        capture_output=True,
        timeout=120,
        check=False,
    )
    pdf_path = workdir / "preflight.pdf"
    if result.returncode != 0 or not pdf_path.exists():
        raise PreflightFailure([f"LIBREOFFICE_CONVERT_FAILED:{result.returncode}"])
    return pdf_path.read_bytes()


def _run_pdftoppm_tiff(pdf_bytes: bytes, rasterizer: str, workdir: Path) -> tuple[list[bytes], int]:
    pdf_path = workdir / "preflight.pdf"
    pdf_path.write_bytes(pdf_bytes)
    prefix = workdir / "page"
    result = subprocess.run(
        [rasterizer, "-r", "300", "-mono", "-tiff", str(pdf_path), str(prefix)],
        capture_output=True,
        timeout=120,
        check=False,
    )
    if result.returncode != 0:
        raise PreflightFailure([f"RASTERIZE_FAILED:{result.returncode}"])
    files = sorted(workdir.glob("page-*.tif*"))
    if not files:
        raise PreflightFailure(["RASTERIZE_NO_PAGES"])
    pdf_page_count = len(re.findall(rb"/Type\s*/Page\b", pdf_bytes))
    tiffcp = shutil.which("tiffcp")
    output: list[bytes] = []
    for path in files:
        if tiffcp:
            compressed = path.with_name(path.stem + "-g4.tif")
            result = subprocess.run([tiffcp, "-c", "g4", str(path), str(compressed)], capture_output=True, timeout=120, check=False)
            if result.returncode == 0 and compressed.exists():
                output.append(compressed.read_bytes())
                continue
        output.append(path.read_bytes())
    return output, pdf_page_count


def preflight_docx(
    docx_bytes: bytes,
    *,
    page_format: str,
    converter: Callable[[bytes, str], tuple[list[bytes], int | None]] | None = None,
    require_renderer: bool = False,
) -> PreflightResult:
    """Structural preflight + injected/local headless LibreOffice -> 300-DPI TIFF check.

    When LibreOffice is absent and no converter is injected, core structural checks still
    run and the result honestly reports ``renderer_unavailable`` instead of a silent pass.
    """
    structural_ok, structural_violations = _structural_preflight(docx_bytes, page_format)
    if not structural_ok:
        return PreflightResult(
            status="failed",
            structural_ok=False,
            renderer_available=False,
            renderer_command=None,
            page_format=page_format,
            violations=tuple(structural_violations),
        )
    if converter is not None:
        try:
            tiffs, expected_pages = converter(docx_bytes, page_format)
        except PreflightFailure as failure:
            return PreflightResult(
                status="failed",
                structural_ok=True,
                renderer_available=True,
                renderer_command=("injected",),
                page_format=page_format,
                violations=tuple(failure.violations),
            )
        violations: list[str] = []
        for index, tiff in enumerate(tiffs, 1):
            page_violations = validate_tiff_policy(
                tiff, page_format=page_format, expected_pages=len(tiffs)
            )
            violations.extend(f"page{index}:{v}" for v in page_violations)
        if expected_pages is not None and expected_pages != len(tiffs):
            violations.append(f"PAGE_COUNT_MISMATCH:{expected_pages}!={len(tiffs)}")
        return PreflightResult(
            status="passed" if not violations else "failed",
            structural_ok=True,
            renderer_available=True,
            renderer_command=("injected",),
            page_format=page_format,
            page_count=expected_pages if expected_pages is not None else len(tiffs),
            tiff_pages=len(tiffs),
            violations=tuple(violations),
        )

    libreoffice = find_libreoffice()
    rasterizer = find_rasterizer()
    if not libreoffice or not rasterizer:
        note_parts = []
        if not libreoffice:
            note_parts.append("libreoffice/soffice not installed")
        if not rasterizer:
            note_parts.append("pdftoppm not installed")
        if require_renderer:
            raise PreflightUnavailable("; ".join(note_parts))
        return PreflightResult(
            status="renderer_unavailable",
            structural_ok=True,
            renderer_available=False,
            renderer_command=None,
            page_format=page_format,
            availability_note="; ".join(note_parts) + " — structural preflight passed; TIFF render not executed",
        )
    command = (libreoffice, rasterizer)
    try:
        with tempfile.TemporaryDirectory() as tmp:
            workdir = Path(tmp)
            pdf_bytes = _run_libreoffice_pdf(docx_bytes, libreoffice, workdir)
            tiffs, expected_pages = _run_pdftoppm_tiff(pdf_bytes, rasterizer, workdir)
            violations: list[str] = []
            if expected_pages and expected_pages != len(tiffs):
                violations.append(f"PAGE_PARITY:{expected_pages}!={len(tiffs)}")
            for index, tiff in enumerate(tiffs, 1):
                violations.extend(
                    f"page{index}:{v}"
                    for v in validate_tiff_policy(tiff, page_format=page_format, expected_pages=len(tiffs))
                )
    except (PreflightFailure, subprocess.SubprocessError, OSError) as error:
        violations = list(error.violations) if isinstance(error, PreflightFailure) else [f"TOOLCHAIN_ERROR:{error}"]
        return PreflightResult(
            status="failed",
            structural_ok=True,
            renderer_available=True,
            renderer_command=command,
            page_format=page_format,
            violations=tuple(violations),
        )
    return PreflightResult(
        status="passed" if not violations else "failed",
        structural_ok=True,
        renderer_available=True,
        renderer_command=command,
        page_format=page_format,
        page_count=expected_pages,
        tiff_pages=len(tiffs),
        violations=tuple(violations),
    )


# ---------------------------------------------------------------------------
# Single-pass dual renderer
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class DualDocxResult:
    redline: bytes | None
    filing_clean: bytes | None
    blocked: bool
    findings: tuple[dict[str, Any], ...]
    parity: ParityResult | None
    preflight: PreflightResult | None
    format_violations: tuple[FormatViolation, ...]
    ir_hash: str


def render_dual_docx(
    ir: CanonicalIR | dict[str, Any],
    jurisdiction: str,
    *,
    parent: CanonicalIR | dict[str, Any] | None = None,
    preflight: bool = False,
    converter: Callable[[bytes, str], tuple[list[bytes], int | None]] | None = None,
) -> DualDocxResult:
    """Render Review Redline + Filing Clean in one deterministic offline pass."""
    model = ir if isinstance(ir, CanonicalIR) else CanonicalIR.model_validate(ir)
    parent_model = None if parent is None else (
        parent if isinstance(parent, CanonicalIR) else CanonicalIR.model_validate(parent)
    )
    ir_hash = ir_revision_hash(model)
    violations = validate_ir_constraints(model, jurisdiction)
    if violations:
        return DualDocxResult(
            redline=None,
            filing_clean=None,
            blocked=True,
            findings=tuple(v.as_finding() for v in violations),
            parity=None,
            preflight=None,
            format_violations=tuple(violations),
            ir_hash=ir_hash,
        )
    # Revision 1 is clean; parent accepted revision is only honored for revision > 1.
    effective_parent = parent_model if model.revision > 1 and parent_model is not None else None
    if model.revision == 1 and parent_model is not None:
        violations = [FormatViolation("REVISION_BASE", "revision 1 must not have a parent accepted revision")]
        return DualDocxResult(
            redline=None,
            filing_clean=None,
            blocked=True,
            findings=tuple(v.as_finding() for v in violations),
            parity=None,
            preflight=None,
            format_violations=tuple(violations),
            ir_hash=ir_hash,
        )
    try:
        raw_redline = _render_review_redline(model, effective_parent)
        raw_clean = _render_filing_clean(model, jurisdiction)
    except (ValueError, KeyError) as error:
        finding = FormatViolation("RENDER_FAILED", str(error))
        return DualDocxResult(None, None, True, (finding.as_finding(),), None, None, (finding,), ir_hash)
    clean = sanitize_docx(raw_clean)
    try:
        assert_sanitized(clean)
    except SanitizationError as error:
        findings = tuple(
            {"code": "SANITIZER_VIOLATION", "message": item, "severity": "block"} for item in error.violations
        )
        return DualDocxResult(None, None, True, findings, None, None, (), ir_hash)

    clean_violations = validate_filing_clean(clean, model, jurisdiction)
    if clean_violations:
        return DualDocxResult(
            redline=None,
            filing_clean=None,
            blocked=True,
            findings=tuple(v.as_finding() for v in clean_violations),
            parity=None,
            preflight=None,
            format_violations=tuple(clean_violations),
            ir_hash=ir_hash,
        )

    parity = check_parity(raw_redline, clean, jurisdiction)
    if not parity.passed:
        finding = {"code": "PARITY_MISMATCH", "message": parity.reason or "parity_text_mismatch", "severity": "block"}
        return DualDocxResult(
            redline=None,
            filing_clean=None,
            blocked=True,
            findings=(finding,),
            parity=parity,
            preflight=None,
            format_violations=(),
            ir_hash=ir_hash,
        )

    preflight_result = None
    if preflight:
        preflight_result = preflight_docx(
            clean,
            page_format="Letter" if jurisdiction == "US" else "A4",
            converter=converter,
        )
        # Renderer absence is reported honestly, not treated as a structural failure.
        if preflight_result.status == "failed":
            finding = {
                "code": "PREFLIGHT_FAILED",
                "message": "; ".join(preflight_result.violations),
                "severity": "block",
            }
            return DualDocxResult(
                redline=None,
                filing_clean=None,
                blocked=True,
                findings=(finding,),
                parity=parity,
                preflight=preflight_result,
                format_violations=(),
                ir_hash=ir_hash,
            )

    return DualDocxResult(
        redline=raw_redline,
        filing_clean=clean,
        blocked=False,
        findings=(),
        parity=parity,
        preflight=preflight_result,
        format_violations=(),
        ir_hash=ir_hash,
    )
