"""Office.js MS Word Add-in OOXML engine.

Hardened lxml OOXML parsing (<=10 MiB, DTD/XXE/zip-bomb/macro/encrypted-input
refusal), deterministic anchor re-anchoring with tombstones, tracked-change
validation, server-generated ``word_review.docx`` working copies, and assisted
rebase validation. All behaviour is deterministic and offline.
"""

from __future__ import annotations

import base64
from copy import deepcopy
from datetime import datetime, timezone
import difflib
import hashlib
import io
import json
import re
import sys
import zipfile
from typing import Any

from docx import Document
from docx.opc.constants import RELATIONSHIP_TYPE as RT
from docx.oxml import OxmlElement
from docx.oxml.ns import qn
from lxml import etree

MAX_OOXML_BYTES = 10 * 1024 * 1024
MAX_XML_PART_BYTES = 8 * 1024 * 1024
MAX_ZIP_ENTRIES = 512
MAX_TOTAL_UNCOMPRESSED = 64 * 1024 * 1024
WATERMARK = "REVIEW — NOT FOR FILING"
FIXED_DATE = "2026-01-01T00:00:00Z"
FIXED_DT = datetime(2026, 1, 1, 0, 0, 0, tzinfo=timezone.utc)

W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
M = "http://schemas.openxmlformats.org/officeDocument/2006/math"
R = "http://schemas.openxmlformats.org/officeDocument/2006/relationships"
V = "urn:schemas-microsoft-com:vml"
DS = "http://schemas.openxmlformats.org/officeDocument/2006/customXml"
CT = "http://schemas.openxmlformats.org/package/2006/content-types"
PR = "http://schemas.openxmlformats.org/package/2006/relationships"
NS = {"w": W, "m": M, "r": R, "v": V, "ds": DS}

TINY_PNG = base64.b64decode(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
)

PHASE2_EDITABLE = {"description_paragraph", "abstract_paragraph"}
PHASE3_EDITABLE = PHASE2_EDITABLE | {"claim", "claim_element", "table", "equation", "drawing_anchor"}
PROSE_KINDS = {
    "title", "heading", "description_paragraph", "abstract_paragraph", "claim", "claim_element",
}
ALL_KINDS = PROSE_KINDS | {"table", "equation", "drawing_anchor", "image", "footnote", "field"}
SECTIONS = {"front", "description", "claims", "abstract"}

TAG_PATTERNS = {
    "P": re.compile(r"^P\.\d{4}$"),
    "H": re.compile(r"^H\.\d{4}$"),
    "I": re.compile(r"^I\.\d{4}$"),
    "FN": re.compile(r"^FN\.\d{4}$"),
    "FD": re.compile(r"^FD\.\d{4}$"),
    "T": re.compile(r"^T\.\d{4}$"),
    "EQ": re.compile(r"^EQ\.\d{4}$"),
    "D": re.compile(r"^D\.\d{4}$"),
    "CL": re.compile(r"^CL\.\d+$"),
    "CE": re.compile(r"^C\d+\.E\d+$"),
}
DRAWING_TEXT_RE = re.compile(r"^FIG\. (\d+) · (REF-\d{4})$")


def _w(tag: str) -> str:
    return f"{{{W}}}{tag}"


def _m(tag: str) -> str:
    return f"{{{M}}}{tag}"


def canonical_json(value: Any) -> str:
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def canonical_ir_hash(spec: dict[str, Any]) -> str:
    return hashlib.sha256(canonical_json(spec).encode("utf-8")).hexdigest()


class SyncFailure(Exception):
    def __init__(self, code: str, details: dict[str, Any] | None = None,
                 message: str | None = None, *, outcome: str = "SYNC_REJECTED",
                 http_status: int = 422):
        super().__init__(code)
        self.code = code
        self.details = details or {}
        self.message = message or _DEFAULT_MESSAGES.get(code, code)
        self.outcome = outcome
        self.http_status = http_status


_DEFAULT_MESSAGES = {
    "PAYLOAD_TOO_LARGE": "The submitted Word document exceeds the 10 MiB limit.",
    "UNSAFE_OOXML": "The submitted Word document failed OOXML safety validation.",
    "MALFORMED_REVISION_MARKUP": "Tracked-change markup is malformed.",
    "UNTRACKED_EDIT": "Every textual change must be a valid tracked change attributed to the session member.",
    "READ_ONLY_BLOCK_EDIT": "This block is read-only in the active Word Add-in mode.",
    "GROUNDING_GAP": "Deleting this block removes the sole grounding for a claim element.",
    "ANCHOR_REUSE": "A tombstoned anchor ID cannot be reused.",
    "TYPED_ANCHOR_INVALID": "The typed drawing/reference-numeral anchor is invalid.",
    "SYNC_NEEDS_RESOLUTION": "Anchor conflicts require an explicit resolution map.",
    "SYNC_REJECTED": "The sync was rejected.",
}


def _fail(code: str, *, details: dict[str, Any] | None = None,
          outcome: str = "SYNC_REJECTED", http_status: int = 422) -> None:
    raise SyncFailure(code, details, outcome=outcome, http_status=http_status)


def _needs_resolution(details: dict[str, Any]) -> None:
    raise SyncFailure("SYNC_NEEDS_RESOLUTION", details, outcome="SYNC_NEEDS_RESOLUTION", http_status=422)


# ---------------------------------------------------------------------------
# Hardened OOXML container + XML parsing
# ---------------------------------------------------------------------------

def _parse_xml(data: bytes, part_name: str) -> etree._Element:
    if len(data) > MAX_XML_PART_BYTES:
        _fail("UNSAFE_OOXML", details={"reason": "xml_part_too_large", "part": part_name})
    lowered = data.lower()
    if b"<!doctype" in lowered or b"<!entity" in lowered:
        _fail("UNSAFE_OOXML", details={"reason": "doctype_or_entity_forbidden", "part": part_name})
    parser = etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        load_dtd=False,
        dtd_validation=False,
        huge_tree=False,
        recover=False,
        remove_blank_text=False,
    )
    try:
        root = etree.fromstring(data, parser=parser)
    except (etree.XMLSyntaxError, ValueError):
        _fail("MALFORMED_REVISION_MARKUP", details={"reason": "xml_parse_error", "part": part_name})
    if root is None:
        _fail("MALFORMED_REVISION_MARKUP", details={"reason": "xml_parse_error", "part": part_name})
    return root


def read_ooxml(data: bytes) -> dict[str, Any]:
    """Validate container hardening and return parsed XML parts."""
    if not isinstance(data, (bytes, bytearray)):
        _fail("UNSAFE_OOXML", details={"reason": "not_bytes"})
    raw = bytes(data)
    if len(raw) == 0:
        _fail("UNSAFE_OOXML", details={"reason": "empty_payload"})
    if len(raw) > MAX_OOXML_BYTES:
        _fail("PAYLOAD_TOO_LARGE", details={"byteSize": len(raw), "limit": MAX_OOXML_BYTES}, http_status=413)
    if raw[:8] == b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1":
        _fail("UNSAFE_OOXML", details={"reason": "ole_or_encrypted_document"})
    try:
        archive = zipfile.ZipFile(io.BytesIO(raw))
    except zipfile.BadZipFile:
        _fail("UNSAFE_OOXML", details={"reason": "not_a_zip_package"})
    with archive:
        infos = archive.infolist()
        if len(infos) > MAX_ZIP_ENTRIES:
            _fail("UNSAFE_OOXML", details={"reason": "too_many_zip_entries"})
        total = 0
        names: dict[str, zipfile.ZipInfo] = {}
        for info in infos:
            name = info.filename
            if name.startswith("/") or "\\" in name or ".." in name.split("/"):
                _fail("UNSAFE_OOXML", details={"reason": "unsafe_zip_path"})
            if info.flag_bits & 0x1:
                _fail("UNSAFE_OOXML", details={"reason": "encrypted_zip_entry"})
            lower_name = name.lower()
            if "vbaproject" in lower_name or lower_name.endswith("vbadata.xml"):
                _fail("UNSAFE_OOXML", details={"reason": "macro_enabled"})
            if info.file_size > MAX_XML_PART_BYTES and lower_name.endswith((".xml", ".rels")):
                _fail("UNSAFE_OOXML", details={"reason": "xml_part_too_large", "part": name})
            total += info.file_size
            if total > MAX_TOTAL_UNCOMPRESSED:
                _fail("UNSAFE_OOXML", details={"reason": "zip_bomb_limit"})
            names[name] = info
        required = ["[Content_Types].xml", "word/document.xml"]
        for needed in required:
            if needed not in names:
                _fail("UNSAFE_OOXML", details={"reason": "missing_required_part", "part": needed})
        content_types = archive.read("[Content_Types].xml")
        if b"macroenabled" in content_types.lower() or b"vbaproject" in content_types.lower():
            _fail("UNSAFE_OOXML", details={"reason": "macro_enabled"})
        if "word/_rels/document.xml.rels" in names:
            rels_bytes = archive.read("word/_rels/document.xml.rels")
            if b'TargetMode="External"' in rels_bytes or b"TargetMode='External'" in rels_bytes:
                _fail("UNSAFE_OOXML", details={"reason": "external_relationship_forbidden"})
        document_xml = archive.read("word/document.xml")
        settings_xml = archive.read("word/settings.xml") if "word/settings.xml" in names else None
        comments_xml = archive.read("word/comments.xml") if "word/comments.xml" in names else None
        header_xml: dict[str, bytes] = {
            name: archive.read(name)
            for name in names
            if name.startswith("word/header") and name.endswith(".xml")
        }
        custom_xml: dict[str, bytes] = {
            name: archive.read(name)
            for name in names
            if name.startswith("customXml/") and name.endswith(".xml")
        }
    document = _parse_xml(document_xml, "word/document.xml")
    settings = _parse_xml(settings_xml, "word/settings.xml") if settings_xml is not None else None
    comments = _parse_xml(comments_xml, "word/comments.xml") if comments_xml is not None else None
    headers = {name: _parse_xml(blob, name) for name, blob in header_xml.items()}
    custom = {name: _parse_xml(blob, name) for name, blob in custom_xml.items()}
    return {
        "document": document,
        "settings": settings,
        "comments": comments,
        "headers": headers,
        "custom": custom,
        "names": list(names),
    }


# ---------------------------------------------------------------------------
# Text / revision analysis
# ---------------------------------------------------------------------------

class _TextCollector:
    def __init__(self, author: str) -> None:
        self.author = author
        self.original: list[str] = []
        self.accepted: list[str] = []
        self.revision_elems: list[dict[str, Any]] = []
        self.structural = {
            "omml": False, "drawing": False, "table": False, "footnote": False,
            "field": False, "ole": False,
        }
        self.comment_ids: set[str] = set()
        self.moves: list[dict[str, Any]] = []
        self._rev_depth = 0

    def add_text(self, text: str, rev: str | None) -> None:
        if rev in ("del", "moveFrom"):
            self.original.append(text)
        elif rev in ("ins", "moveTo"):
            self.accepted.append(text)
        else:
            self.original.append(text)
            self.accepted.append(text)

    def walk(self, element: etree._Element, rev: str | None = None) -> None:
        tag = element.tag
        if not isinstance(tag, str):
            return
        if tag == _w("ins") or tag == _w("del") or tag == _w("moveFrom") or tag == _w("moveTo"):
            if rev is not None:
                _fail("MALFORMED_REVISION_MARKUP", details={"reason": "nested_revision"})
            kind = etree.QName(tag).localname
            author = element.get(_w("author"))
            date = element.get(_w("date"))
            rev_id = element.get(_w("id"))
            if not author or not author.strip() or not date or not date.strip() or not rev_id or not rev_id.strip():
                _fail("MALFORMED_REVISION_MARKUP", details={"reason": "revision_missing_attributes"})
            if author != self.author:
                _fail("UNTRACKED_EDIT", details={
                    "reason": "revision_author_mismatch", "author": author,
                })
            self.revision_elems.append({"kind": kind, "id": rev_id, "author": author})
            start_original = len(self.original)
            start_accepted = len(self.accepted)
            for child in element:
                self.walk(child, kind)
            if kind in ("moveFrom", "moveTo"):
                if kind == "moveFrom":
                    moved_text = "".join(self.original[start_original:])
                else:
                    moved_text = "".join(self.accepted[start_accepted:])
                self.moves.append({"kind": kind, "id": rev_id, "text": moved_text})
            return
        if tag == _w("delText"):
            if rev not in ("del", "moveFrom"):
                _fail("MALFORMED_REVISION_MARKUP", details={"reason": "delText_outside_deletion"})
            self.original.append(element.text or "")
            return
        if tag == _w("t"):
            if rev in ("del", "moveFrom"):
                _fail("MALFORMED_REVISION_MARKUP", details={"reason": "w_t_inside_deletion"})
            self.add_text(element.text or "", rev)
            return
        if tag == _m("t"):
            self.structural["omml"] = True
            self.add_text(element.text or "", rev)
            return
        if tag == _w("tab"):
            self.add_text("\t", rev)
            return
        if tag == _w("br"):
            self.add_text("\n", rev)
            return
        if tag == _w("cr"):
            self.add_text("\r", rev)
            return
        if tag in (_w("commentReference"), _w("commentRangeStart"), _w("commentRangeEnd")):
            cid = element.get(_w("id"))
            if cid:
                self.comment_ids.add(cid)
            return
        if tag in (_w("drawing"), _w("pict")):
            self.structural["drawing"] = True
            self._scan_ole(element)
            return
        if tag in (_w("object"), _w("OLEObject")):
            self.structural["ole"] = True
            self.structural["drawing"] = True
            return
        if tag in (_w("footnoteReference"), _w("endnoteReference")):
            self.structural["footnote"] = True
            return
        if tag == _w("tbl"):
            self.structural["table"] = True
            return
        if tag in (_w("fldSimple"), _w("fldChar")):
            self.structural["field"] = True
            for child in element:
                self.walk(child, rev)
            return
        if tag == _w("instrText"):
            self.structural["field"] = True
            return
        if tag in (_m("oMath"), _m("oMathPara")):
            self.structural["omml"] = True
            for child in element:
                self.walk(child, rev)
            return
        for child in element:
            self.walk(child, rev)

    def _scan_ole(self, element: etree._Element) -> None:
        for node in element.iter():
            if not isinstance(node.tag, str):
                continue
            local = etree.QName(node.tag).localname
            if local in ("OLEObject", "object"):
                self.structural["ole"] = True


def _analyze_paragraph(element: etree._Element, author: str) -> dict[str, Any]:
    collector = _TextCollector(author)
    collector.walk(element)
    return {
        "original_text": "".join(collector.original),
        "accepted_text": "".join(collector.accepted),
        "has_tracked": bool(collector.revision_elems),
        "revision_elems": collector.revision_elems,
        "structural": collector.structural,
        "comment_ids": sorted(collector.comment_ids),
        "moves": collector.moves,
    }


def _accepted_omml(paragraph: etree._Element) -> str:
    """Extract accepted OMML (unwrap insertions/moves, drop deletions)."""
    math_nodes = list(paragraph.iter(_m("oMath"))) + list(paragraph.iter(_m("oMathPara")))
    if not math_nodes:
        return ""
    root = deepcopy(math_nodes[0])

    def transform(node: etree._Element) -> None:
        for child in list(node):
            tag = child.tag
            if tag in (_w("del"), _w("moveFrom")):
                node.remove(child)
                continue
            if tag in (_w("ins"), _w("moveTo")):
                index = list(node).index(child)
                node.remove(child)
                for offset, grand in enumerate(list(child)):
                    node.insert(index + offset, grand)
                    transform(grand)
                continue
            transform(child)

    transform(root)
    return etree.tostring(root, encoding="unicode")


def _omml_text(omml: str) -> str:
    if not omml:
        return ""
    try:
        root = _parse_xml(omml.encode("utf-8"), "omml")
    except SyncFailure:
        _fail("MALFORMED_REVISION_MARKUP", details={"reason": "invalid_omml"})
    return "".join(node.text or "" for node in root.iter(_m("t")))


def _drawing_text(figure: int, ref_numeral: str) -> str:
    return f"FIG. {figure} · {ref_numeral}"


def _validate_moves(moves: list[dict[str, Any]]) -> None:
    froms: dict[str, list[str]] = {}
    tos: dict[str, list[str]] = {}
    for move in moves:
        bucket = froms if move["kind"] == "moveFrom" else tos
        bucket.setdefault(move["id"], []).append(move["text"])
    if set(froms) != set(tos):
        _fail("MALFORMED_REVISION_MARKUP", details={"reason": "unpaired_move"})
    for move_id, texts in froms.items():
        if len(texts) != 1 or len(tos[move_id]) != 1 or texts[0] != tos[move_id][0]:
            _fail("MALFORMED_REVISION_MARKUP", details={"reason": "move_pair_mismatch"})


def _parse_comments_part(comments_root: etree._Element | None) -> dict[str, dict[str, Any]]:
    if comments_root is None:
        return {}
    if comments_root.tag != _w("comments"):
        _fail("MALFORMED_REVISION_MARKUP", details={"reason": "invalid_comments_root"})
    result: dict[str, dict[str, Any]] = {}
    for comment in comments_root.findall(_w("comment")):
        cid = comment.get(_w("id"))
        if not cid or not cid.strip():
            _fail("MALFORMED_REVISION_MARKUP", details={"reason": "comment_missing_id"})
        if cid in result:
            _fail("MALFORMED_REVISION_MARKUP", details={"reason": "duplicate_comment_id"})
        author = (comment.get(_w("author")) or "").strip()
        date = (comment.get(_w("date")) or "").strip()
        body = "".join(
            node.text or ""
            for node in comment.iter()
            if node.tag in (_w("t"), _w("delText"))
        ).strip()
        if not body:
            body = "(empty comment)"
        if len(body) > 4000:
            _fail("MALFORMED_REVISION_MARKUP", details={"reason": "comment_too_long"})
        result[cid] = {"wordCommentId": cid, "author": author, "date": date, "body": body}
    return result


def _heading_section(text: str) -> str | None:
    normalized = " ".join(text.strip().lower().split())
    if normalized == "claims":
        return "claims"
    if normalized == "abstract":
        return "abstract"
    if normalized in {
        "detailed description", "background", "summary", "brief description of drawings",
    }:
        return "description"
    return None


def _parse_table_block(sdt_content: etree._Element, author: str, tag: str) -> dict[str, Any]:
    table = sdt_content.find(_w("tbl"))
    rows_original: list[list[str]] = []
    rows_accepted: list[list[str]] = []
    cell_tags: list[list[str]] = []
    has_tracked = False
    revision_elems: list[dict[str, Any]] = []
    structural: dict[str, bool] = {
        "omml": False, "drawing": False, "table": False, "footnote": False,
        "field": False, "ole": False,
    }
    comment_ids: set[str] = set()
    moves: list[dict[str, Any]] = []
    tr_list = table.findall(_w("tr"))
    for r_index, tr in enumerate(tr_list, start=1):
        row_orig: list[str] = []
        row_acc: list[str] = []
        row_tags: list[str] = []
        tc_list = tr.findall(_w("tc"))
        for c_index, tc in enumerate(tc_list, start=1):
            cell_sdt = tc.find(_w("sdt"))
            if cell_sdt is None:
                _fail("MALFORMED_REVISION_MARKUP", details={
                    "reason": "table_cell_missing_content_control", "anchorTag": tag,
                })
            cell_tag = _sdt_tag(cell_sdt)
            expected = f"{tag}.R{r_index}.C{c_index}"
            if cell_tag != expected:
                _fail("MALFORMED_REVISION_MARKUP", details={
                    "reason": "table_cell_anchor_mismatch", "expected": expected,
                })
            cell_content = cell_sdt.find(_w("sdtContent"))
            paragraph = cell_content.find(_w("p")) if cell_content is not None else None
            if paragraph is None:
                _fail("MALFORMED_REVISION_MARKUP", details={
                    "reason": "table_cell_missing_paragraph", "anchorTag": cell_tag,
                })
            info = _analyze_paragraph(paragraph, author)
            row_orig.append(info["original_text"])
            row_acc.append(info["accepted_text"])
            row_tags.append(cell_tag)
            has_tracked = has_tracked or info["has_tracked"]
            revision_elems.extend(info["revision_elems"])
            comment_ids.update(info["comment_ids"])
            moves.extend(info["moves"])
            for key, value in info["structural"].items():
                if value and key != "table":
                    structural[key] = True
        rows_original.append(row_orig)
        rows_accepted.append(row_acc)
        cell_tags.append(row_tags)
    return {
        "tag": tag,
        "node_kind": "table",
        "rows_original": rows_original,
        "rows_accepted": rows_accepted,
        "cell_tags": cell_tags,
        "original_text": "",
        "accepted_text": "",
        "has_tracked": has_tracked,
        "revision_elems": revision_elems,
        "structural": structural,
        "comment_ids": sorted(comment_ids),
        "moves": moves,
    }


def _sdt_tag(sdt: etree._Element) -> str | None:
    sdt_pr = sdt.find(_w("sdtPr"))
    if sdt_pr is None:
        return None
    tag_el = sdt_pr.find(_w("tag"))
    if tag_el is None:
        return None
    value = tag_el.get(_w("val"))
    return value.strip() if isinstance(value, str) and value.strip() else None


def _parse_document_blocks(root: etree._Element, author: str) -> dict[str, Any]:
    body = root.find(_w("body"))
    if body is None:
        _fail("MALFORMED_REVISION_MARKUP", details={"reason": "missing_document_body"})
    blocks: list[dict[str, Any]] = []
    current_section = "front"
    moves: list[dict[str, Any]] = []
    outside_content = False
    for child in body:
        tag = child.tag
        if tag == _w("sdt"):
            sdt_tag = _sdt_tag(child)
            sdt_content = child.find(_w("sdtContent"))
            if sdt_content is None:
                _fail("MALFORMED_REVISION_MARKUP", details={"reason": "missing_sdt_content"})
            table = sdt_content.find(_w("tbl"))
            if table is not None:
                if sdt_tag is None:
                    _fail("MALFORMED_REVISION_MARKUP", details={"reason": "missing_anchor_tag"})
                block = _parse_table_block(sdt_content, author, sdt_tag)
                block["section"] = current_section
                block["style_hint"] = None
                blocks.append(block)
                moves.extend(block.pop("moves"))
                continue
            paragraphs = sdt_content.findall(_w("p"))
            if len(paragraphs) != 1:
                _fail("MALFORMED_REVISION_MARKUP", details={
                    "reason": "block_must_contain_one_paragraph", "anchorTag": sdt_tag,
                })
            paragraph = paragraphs[0]
            info = _analyze_paragraph(paragraph, author)
            style_el = paragraph.find(f"{_w('pPr')}/{_w('pStyle')}")
            style_hint = style_el.get(_w("val")) if style_el is not None else None
            if sdt_tag is None:
                if info["original_text"] or info["accepted_text"] or info["has_tracked"]:
                    _fail("UNTRACKED_EDIT", details={"reason": "unmanaged_content_control_missing_tag"})
                continue
            block = {
                "tag": sdt_tag,
                "node_kind": "equation" if info["structural"]["omml"] else "paragraph",
                "original_text": info["original_text"],
                "accepted_text": info["accepted_text"],
                "has_tracked": info["has_tracked"],
                "revision_elems": info["revision_elems"],
                "structural": info["structural"],
                "comment_ids": info["comment_ids"],
                "style_hint": style_hint,
                "accepted_omml": _accepted_omml(paragraph) if info["structural"]["omml"] else "",
            }
            moves.extend(info["moves"])
            if style_hint == "Title":
                block["section"] = "front"
                block["is_title_hint"] = True
            elif style_hint in ("Heading1", "Heading2"):
                section = _heading_section(info["accepted_text"] or info["original_text"])
                if section is not None:
                    current_section = section
                    block["section"] = section
                else:
                    block["section"] = current_section if blocks else "front"
                block["is_heading_hint"] = True
            else:
                block["section"] = current_section
            blocks.append(block)
            continue
        if tag == _w("p"):
            info = _analyze_paragraph(child, author)
            has_content = bool(
                info["original_text"] or info["accepted_text"] or info["has_tracked"]
                or info["structural"]["omml"] or info["structural"]["drawing"]
                or info["structural"]["footnote"] or info["structural"]["field"]
            )
            if has_content:
                outside_content = True
            continue
        if tag == _w("tbl"):
            outside_content = True
            continue
    _validate_moves(moves)
    return {"blocks": blocks, "outside_content": outside_content}


def _strip_description_numbering(text: str) -> str:
    return re.sub(r"^\[\d{4}\]\s?", "", text, count=1)


# ---------------------------------------------------------------------------
# Anchor validation and spec helpers
# ---------------------------------------------------------------------------

def _valid_tag_for_kind(tag: str, kind: str) -> bool:
    if kind in ("title", "heading"):
        return bool(TAG_PATTERNS["H"].match(tag))
    if kind in ("description_paragraph", "abstract_paragraph"):
        return bool(TAG_PATTERNS["P"].match(tag))
    if kind == "claim":
        return bool(TAG_PATTERNS["CL"].match(tag))
    if kind == "claim_element":
        return bool(TAG_PATTERNS["CE"].match(tag))
    if kind == "table":
        return bool(TAG_PATTERNS["T"].match(tag))
    if kind == "equation":
        return bool(TAG_PATTERNS["EQ"].match(tag))
    if kind == "drawing_anchor":
        return bool(TAG_PATTERNS["D"].match(tag))
    if kind == "image":
        return bool(TAG_PATTERNS["I"].match(tag))
    if kind == "footnote":
        return bool(TAG_PATTERNS["FN"].match(tag))
    if kind == "field":
        return bool(TAG_PATTERNS["FD"].match(tag))
    return False


def _infer_kind_for_tag(tag: str, section: str, node_kind: str) -> str | None:
    if node_kind == "table":
        return "table" if _valid_tag_for_kind(tag, "table") else None
    if node_kind == "equation":
        return "equation" if _valid_tag_for_kind(tag, "equation") else None
    if _valid_tag_for_kind(tag, "description_paragraph"):
        return "abstract_paragraph" if section == "abstract" else "description_paragraph"
    if _valid_tag_for_kind(tag, "claim"):
        return "claim"
    if _valid_tag_for_kind(tag, "claim_element"):
        return "claim_element"
    if _valid_tag_for_kind(tag, "drawing_anchor"):
        return "drawing_anchor"
    if _valid_tag_for_kind(tag, "heading"):
        return "heading"
    return None


def _block_signature(block: dict[str, Any]) -> Any:
    kind = block.get("kind")
    if kind == "table":
        return {"kind": "table", "rows": block.get("rows", [])}
    if kind == "equation":
        return {"kind": "equation", "text": block.get("text", "")}
    if kind == "drawing_anchor":
        return {
            "kind": "drawing_anchor",
            "figure": block.get("figure"),
            "refNumeral": block.get("refNumeral"),
        }
    if kind == "image":
        return {"kind": "image"}
    if kind == "footnote":
        return {"kind": "footnote", "text": block.get("text", "")}
    if kind == "field":
        return {"kind": "field", "text": block.get("text", "")}
    return {"kind": kind, "text": block.get("text", "")}


def _grounding_check(base_spec: dict[str, Any], new_blocks: list[dict[str, Any]]) -> None:
    base_active = [b for b in base_spec.get("blocks", []) if not b.get("tombstone")]
    base_elements = {
        b["id"] for b in base_active if b.get("kind") == "claim_element"
    }
    base_grounders: dict[str, set[str]] = {}
    for block in base_active:
        for element in block.get("grounding", []) or []:
            if element in base_elements:
                base_grounders.setdefault(element, set()).add(block["id"])
    new_active_elements = {
        b["id"] for b in new_blocks
        if not b.get("tombstone") and b.get("kind") == "claim_element"
    }
    new_grounders: dict[str, set[str]] = {}
    for block in new_blocks:
        if block.get("tombstone"):
            continue
        for element in block.get("grounding", []) or []:
            if element in new_active_elements:
                new_grounders.setdefault(element, set()).add(block["id"])
    for element in sorted(new_active_elements):
        had = base_grounders.get(element)
        if not had:
            continue
        remaining = new_grounders.get(element, set()) & {b["id"] for b in new_blocks if not b.get("tombstone")}
        if not remaining:
            deleted = sorted(had)
            _fail("GROUNDING_GAP", details={
                "claimElement": element,
                "deletedAnchors": deleted,
                "soleGrounding": True,
            })


def _recompute_numbering(blocks: list[dict[str, Any]]) -> None:
    counter = 0
    for block in blocks:
        if block.get("tombstone"):
            continue
        if block.get("kind") == "description_paragraph":
            counter += 1
            block["numbering"] = f"[{counter:04d}]"
        else:
            block.pop("numbering", None)


def _claim_refs_for_block(block: dict[str, Any]) -> list[str]:
    refs: set[str] = set()
    for item in block.get("claimRefs", []) or []:
        refs.add(str(item))
    for item in block.get("grounding", []) or []:
        match = re.match(r"^C(\d+)\.E\d+$", str(item))
        if match:
            refs.add(f"CL.{match.group(1)}")
    return sorted(refs)


def _compute_claim_delta(base_spec: dict[str, Any], new_blocks: list[dict[str, Any]],
                         edit_mode: str) -> tuple[bool, list[str], list[dict[str, Any]], list[dict[str, Any]]]:
    base_active = {b["id"]: b for b in base_spec.get("blocks", []) if not b.get("tombstone")}
    new_active = {b["id"]: b for b in new_blocks if not b.get("tombstone")}
    new_by_id = {b["id"]: b for b in new_blocks}
    changed_claim_ids: set[str] = set()
    changed_claim_blocks: set[str] = set()
    changed_elements: set[str] = set()
    claim_changed = False
    for bid in sorted(set(base_active) | set(new_by_id)):
        base_block = base_active.get(bid)
        new_block = new_by_id.get(bid)
        if base_block is None and new_block is not None and not new_block.get("tombstone"):
            kind = new_block.get("kind")
            if kind in ("claim", "claim_element"):
                claim_changed = True
                if kind == "claim":
                    changed_claim_ids.add(bid)
                else:
                    changed_elements.add(bid)
            continue
        if base_block is None:
            continue
        if new_block is None:
            if base_block.get("kind") in ("claim", "claim_element"):
                claim_changed = True
                changed_claim_blocks.add(bid) if base_block.get("kind") == "claim" else changed_elements.add(bid)
            continue
        if new_block.get("tombstone"):
            if base_block.get("kind") in ("claim", "claim_element"):
                claim_changed = True
                changed_claim_blocks.add(bid) if base_block.get("kind") == "claim" else changed_elements.add(bid)
            continue
        if base_block.get("kind") in ("claim", "claim_element"):
            if _block_signature(base_block) != _block_signature(new_block):
                claim_changed = True
                if base_block.get("kind") == "claim":
                    changed_claim_blocks.add(bid)
                else:
                    changed_elements.add(bid)
    impacted: list[dict[str, Any]] = []
    retained: list[dict[str, Any]] = []
    if not claim_changed:
        return False, [], [], []
    for block in new_blocks:
        if block.get("tombstone") or block.get("kind") in ("claim", "claim_element", "heading", "title"):
            continue
        slot_key = block.get("slotKey") or block["id"]
        refs = _claim_refs_for_block(block)
        ground_refs = set(block.get("grounding", []) or [])
        explicit_refs = set(block.get("claimRefs", []) or [])
        why: str | None = None
        if ground_refs & changed_elements:
            why = "claim_element_changed"
        elif (explicit_refs | set(refs)) & changed_claim_blocks:
            why = "claim_changed"
        elif base_active.get(block["id"]) is not None and _block_signature(base_active[block["id"]]) != _block_signature(block):
            why = "local_slot_changed"
        record = {
            "slotKey": slot_key,
            "anchorTag": block["id"],
            "claimRefs": refs,
            "reason": why or "unaffected",
        }
        if why:
            impacted.append(record)
        else:
            retained.append(record)
    return claim_changed, sorted(changed_elements), impacted, retained


def _anchor_events_for_spec(blocks: list[dict[str, Any]], pending_revision_id: str) -> list[dict[str, Any]]:
    events: list[dict[str, Any]] = []
    for block in blocks:
        if block.get("tombstone"):
            events.append({
                "anchorTag": block["id"],
                "action": "tombstone",
                "kind": block.get("kind", "description_paragraph"),
                "status": "merged" if block.get("merged_into") else "deleted",
                "splitFrom": block.get("split_from"),
                "mergedInto": block.get("merged_into"),
                "deletedInRevision": block.get("deleted_in_revision") or pending_revision_id,
            })
        else:
            events.append({
                "anchorTag": block["id"],
                "action": "active",
                "kind": block.get("kind", "description_paragraph"),
                "splitFrom": block.get("split_from"),
            })
    return events


# ---------------------------------------------------------------------------
# Working copy renderer
# ---------------------------------------------------------------------------

def _set_cell_text(cell, text: str) -> None:
    cell.text = ""
    paragraph = cell.paragraphs[0]
    if text:
        paragraph.add_run(text)


def _add_sdt(body, tag: str, content_element, sdt_id: int) -> None:
    old_parent = content_element.getparent()
    if old_parent is not None:
        old_parent.remove(content_element)
    sdt = OxmlElement("w:sdt")
    sdt_pr = OxmlElement("w:sdtPr")
    tag_el = OxmlElement("w:tag")
    tag_el.set(qn("w:val"), tag)
    alias_el = OxmlElement("w:alias")
    alias_el.set(qn("w:val"), tag)
    id_el = OxmlElement("w:id")
    id_el.set(qn("w:val"), str(sdt_id))
    sdt_pr.append(alias_el)
    sdt_pr.append(tag_el)
    sdt_pr.append(id_el)
    sdt_content = OxmlElement("w:sdtContent")
    sdt_content.append(content_element)
    sdt.append(sdt_pr)
    sdt.append(sdt_content)
    body.append(sdt)


def _append_tracked_runs(paragraph, text: str, *, mode: str = "plain", author: str = "",
                         revision_start: int = 1) -> int:
    """Append text runs in plain or tracked insertion/deletion mode."""
    if not text:
        return revision_start
    if mode == "del":
        wrapper = OxmlElement("w:del")
        wrapper.set(qn("w:id"), str(revision_start))
        wrapper.set(qn("w:author"), author)
        wrapper.set(qn("w:date"), FIXED_DATE)
        run = OxmlElement("w:r")
        for index, piece in enumerate(text.split("\n")):
            if index:
                run.append(OxmlElement("w:br"))
            if piece:
                node = OxmlElement("w:delText")
                node.set(qn("xml:space"), "preserve")
                node.text = piece
                run.append(node)
        wrapper.append(run)
        paragraph._p.append(wrapper)
        return revision_start + 1
    if mode == "ins":
        wrapper = OxmlElement("w:ins")
        wrapper.set(qn("w:id"), str(revision_start))
        wrapper.set(qn("w:author"), author)
        wrapper.set(qn("w:date"), FIXED_DATE)
        run = OxmlElement("w:r")
        for index, piece in enumerate(text.split("\n")):
            if index:
                run.append(OxmlElement("w:br"))
            if piece:
                node = OxmlElement("w:t")
                node.set(qn("xml:space"), "preserve")
                node.text = piece
                run.append(node)
        wrapper.append(run)
        paragraph._p.append(wrapper)
        return revision_start + 1
    paragraph.add_run(text)
    return revision_start


def _append_diff_runs(paragraph, base_text: str, new_text: str, author: str, revision_start: int) -> int:
    matcher = difflib.SequenceMatcher(a=base_text, b=new_text, autojunk=False)
    for op, a1, a2, b1, b2 in matcher.get_opcodes():
        if op == "equal":
            if a1 < a2:
                paragraph.add_run(base_text[a1:a2])
        elif op == "delete":
            revision_start = _append_tracked_runs(
                paragraph, base_text[a1:a2], mode="del", author=author, revision_start=revision_start,
            )
        elif op == "insert":
            revision_start = _append_tracked_runs(
                paragraph, new_text[b1:b2], mode="ins", author=author, revision_start=revision_start,
            )
        elif op == "replace":
            revision_start = _append_tracked_runs(
                paragraph, base_text[a1:a2], mode="del", author=author, revision_start=revision_start,
            )
            revision_start = _append_tracked_runs(
                paragraph, new_text[b1:b2], mode="ins", author=author, revision_start=revision_start,
            )
    return revision_start


def _add_comment_markers(paragraph, comment_ids: list[int]) -> None:
    if not comment_ids:
        return
    p = paragraph._p
    for cid in comment_ids:
        start = OxmlElement("w:commentRangeStart")
        start.set(qn("w:id"), str(cid))
        p.insert(0, start)
        end = OxmlElement("w:commentRangeEnd")
        end.set(qn("w:id"), str(cid))
        p.append(end)
        run = OxmlElement("w:r")
        ref = OxmlElement("w:commentReference")
        ref.set(qn("w:id"), str(cid))
        run.append(ref)
        p.append(run)


def _comments_xml(comments: list[dict[str, Any]]) -> bytes:
    root = etree.Element(_w("comments"), nsmap={"w": W})
    for index, comment in enumerate(comments):
        cid = str(comment.get("wordCommentId", 1000 + index))
        el = etree.SubElement(root, _w("comment"))
        el.set(_w("id"), cid)
        el.set(_w("author"), str(comment.get("author", "Patent Studio")))
        el.set(_w("date"), FIXED_DATE)
        el.set(_w("initials"), "PS")
        paragraph = etree.SubElement(el, _w("p"))
        run = etree.SubElement(paragraph, _w("r"))
        text = etree.SubElement(run, _w("t"))
        text.text = str(comment.get("body", ""))
    return etree.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True)


def _custom_xml_parts(opaque_ids: dict[str, Any]) -> dict[str, bytes]:
    root = etree.Element("wordReviewOpaqueIds", nsmap={"wr": "urn:patent-studio:word-review:v1"})
    root.set("readOnly", "true")
    root.set("synthetic", "true")
    ids_el = etree.SubElement(root, "opaqueIds")
    for anchor in sorted(opaque_ids):
        node = etree.SubElement(ids_el, "id")
        node.set("anchor", anchor)
        node.text = str(opaque_ids[anchor])
    props = etree.Element(f"{{{DS}}}datastoreItem", nsmap={"ds": DS})
    props.set(f"{{{DS}}}itemID", "{11111111-2222-3333-4444-555555555555}")
    etree.SubElement(props, f"{{{DS}}}schemaRefs")
    return {
        "customXml/item1.xml": etree.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True),
        "customXml/itemProps1.xml": etree.tostring(props, encoding="UTF-8", xml_declaration=True, standalone=True),
    }


def _rewrite_zip_with_extras(docx_bytes: bytes, extras: dict[str, bytes],
                             extra_rels: list[tuple[str, str, str]], *,
                             comments_xml: bytes | None = None) -> bytes:
    input_zip = zipfile.ZipFile(io.BytesIO(docx_bytes))
    out = io.BytesIO()
    with input_zip, zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as output:
        names = input_zip.namelist()
        for name in names:
            data = extras[name] if name in extras else input_zip.read(name)
            if name == "[Content_Types].xml":
                root = etree.fromstring(data)
                existing = {child.get("PartName") for child in root}
                if comments_xml is not None and "/word/comments.xml" not in existing:
                    override = etree.SubElement(root, f"{{{CT}}}Override")
                    override.set("PartName", "/word/comments.xml")
                    override.set(
                        "ContentType",
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml",
                    )
                for extra_name in extras:
                    part_name = "/" + extra_name
                    if part_name not in existing:
                        override = etree.SubElement(root, f"{{{CT}}}Override")
                        override.set("PartName", part_name)
                        override.set(
                            "ContentType",
                            "application/vnd.openxmlformats-officedocument.customXmlProperties+xml"
                            if extra_name.endswith("itemProps1.xml") else "application/xml",
                        )
                data = etree.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True)
            if name.endswith(".rels") and extra_rels:
                root = etree.fromstring(data)
                for rels_file, rel_type, target in extra_rels:
                    if rels_file != name:
                        continue
                    if not any(child.get("Target") == target for child in root):
                        rel = etree.SubElement(root, f"{{{PR}}}Relationship")
                        rel.set("Id", f"rIdWordAddin{len(root)}")
                        rel.set("Type", rel_type)
                        rel.set("Target", target)
                data = etree.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True)
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            output.writestr(info, data)
        if comments_xml is not None and "word/comments.xml" not in names:
            info = zipfile.ZipInfo("word/comments.xml", date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            output.writestr(info, comments_xml)
        for name, blob in extras.items():
            if name in names:
                continue
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            output.writestr(info, blob)
        # Add any relationship files that did not exist yet.
        for rels_file in sorted({rf for rf, _, _ in extra_rels}):
            if rels_file in names:
                continue
            root = etree.Element(f"{{{PR}}}Relationships", nsmap={None: PR})
            for target_file, rel_type, target in extra_rels:
                if target_file != rels_file:
                    continue
                rel = etree.SubElement(root, f"{{{PR}}}Relationship")
                rel.set("Id", f"rIdWordAddin{len(root)}")
                rel.set("Type", rel_type)
                rel.set("Target", target)
            info = zipfile.ZipInfo(rels_file, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            output.writestr(info, etree.tostring(root, encoding="UTF-8", xml_declaration=True, standalone=True))
    return out.getvalue()


def _render_paragraph_block(document, block: dict[str, Any], *,
                           base_block: dict[str, Any] | None, mode: str,
                           author: str, revision_id: int,
                           comment_ids: list[int]) -> int:
    """Append one non-table/non-equation block. mode is active/insert/delete."""
    kind = block.get("kind")
    paragraph = document.add_paragraph()
    if kind == "title":
        paragraph.style = "Title"
    elif kind == "heading":
        paragraph.style = "Heading 1"
    if mode == "delete":
        base_text = ""
        if kind == "drawing_anchor":
            base_text = _drawing_text(int(block.get("figure", 1)), str(block.get("refNumeral", "REF-0001")))
        else:
            base_text = block.get("text", "")
        if base_text:
            revision_id = _append_tracked_runs(
                paragraph, base_text, mode="del", author=author, revision_start=revision_id,
            )
        _add_comment_markers(paragraph, comment_ids)
        _add_sdt(document.element.body, block["id"], paragraph._p, 1)
        return revision_id
    if mode == "insert":
        text = (
            _drawing_text(int(block.get("figure", 1)), str(block.get("refNumeral", "REF-0001")))
            if kind == "drawing_anchor" else block.get("text", "")
        )
        if kind == "description_paragraph" and block.get("numbering"):
            paragraph.add_run(f"{block['numbering']} ")
        revision_id = _append_tracked_runs(
            paragraph, text, mode="ins", author=author, revision_start=revision_id,
        )
        _add_comment_markers(paragraph, comment_ids)
        _add_sdt(document.element.body, block["id"], paragraph._p, 1)
        return revision_id
    if kind == "image":
        run = paragraph.add_run()
        run.add_picture(io.BytesIO(TINY_PNG))
    elif kind == "footnote":
        paragraph.add_run(block.get("text", ""))
        ref_run = OxmlElement("w:r")
        ref = OxmlElement("w:footnoteReference")
        ref.set(qn("w:id"), "1")
        ref_run.append(ref)
        paragraph._p.append(ref_run)
    elif kind == "field":
        fld = OxmlElement("w:fldSimple")
        fld.set(qn("w:instr"), " MERGEFIELD Synthetic ")
        run = OxmlElement("w:r")
        node = OxmlElement("w:t")
        node.text = block.get("text", "")
        run.append(node)
        fld.append(run)
        paragraph._p.append(fld)
    else:
        prefix = ""
        if kind == "description_paragraph":
            prefix = f"{block.get('numbering', '[0001]')} "
        new_text = block.get("text", "")
        if kind == "drawing_anchor":
            new_text = _drawing_text(int(block.get("figure", 1)), str(block.get("refNumeral", "REF-0001")))
        if prefix:
            paragraph.add_run(prefix)
        if base_block is not None:
            base_text = base_block.get("text", "")
            if kind == "drawing_anchor":
                base_text = _drawing_text(
                    int(base_block.get("figure", 1)), str(base_block.get("refNumeral", "REF-0001")),
                )
            if base_text != new_text:
                revision_id = _append_diff_runs(paragraph, base_text, new_text, author, revision_id)
            else:
                paragraph.add_run(new_text)
        else:
            paragraph.add_run(new_text)
    _add_comment_markers(paragraph, comment_ids)
    _add_sdt(document.element.body, block["id"], paragraph._p, 1)
    return revision_id


def _render_table(document, block: dict[str, Any], *, base_block: dict[str, Any] | None,
                  mode: str, author: str, revision_id: int,
                  comment_ids: list[int]) -> int:
    rows = base_block.get("rows", []) if mode == "delete" and base_block else block.get("rows", [])
    base_rows = base_block.get("rows") if base_block else None
    table = document.add_table(rows=len(rows), cols=len(rows[0]) if rows else 0)
    table.style = "Table Grid"
    for r_index, row in enumerate(rows, start=1):
        for c_index, cell_text in enumerate(row, start=1):
            cell = table.cell(r_index - 1, c_index - 1)
            cell.text = ""
            paragraph = cell.paragraphs[0]
            if mode == "delete":
                if cell_text:
                    revision_id = _append_tracked_runs(
                        paragraph, cell_text, mode="del", author=author, revision_start=revision_id,
                    )
            elif mode == "insert":
                if cell_text:
                    revision_id = _append_tracked_runs(
                        paragraph, cell_text, mode="ins", author=author, revision_start=revision_id,
                    )
            else:
                base_text = ""
                if base_rows and r_index - 1 < len(base_rows) and c_index - 1 < len(base_rows[r_index - 1]):
                    base_text = base_rows[r_index - 1][c_index - 1]
                if base_block is not None and base_text != cell_text:
                    revision_id = _append_diff_runs(paragraph, base_text, cell_text, author, revision_id)
                else:
                    paragraph.add_run(cell_text)
            cell_tag = f"{block['id']}.R{r_index}.C{c_index}"
            cell_tc = cell._tc
            old_p = paragraph._p
            cell_tc.remove(old_p)
            sdt_content = OxmlElement("w:sdtContent")
            sdt_content.append(old_p)
            sdt = OxmlElement("w:sdt")
            sdt_pr = OxmlElement("w:sdtPr")
            tag_el = OxmlElement("w:tag")
            tag_el.set(qn("w:val"), cell_tag)
            sdt_pr.append(tag_el)
            sdt.append(sdt_pr)
            sdt.append(sdt_content)
            cell_tc.append(sdt)
    _add_sdt(document.element.body, block["id"], table._tbl, 1)
    return revision_id


def _render_equation(document, block: dict[str, Any], *, base_block: dict[str, Any] | None,
                     mode: str, author: str, revision_id: int,
                     comment_ids: list[int]) -> int:
    paragraph = document.add_paragraph()
    if mode == "delete" and base_block is not None:
        base_text = base_block.get("text", "")
        del_node = (
            f'<w:del xmlns:w="{W}" xmlns:m="{M}" w:id="{revision_id}" '
            f'w:author="{_xml_attr(author)}" w:date="{FIXED_DATE}">'
            f'<m:r><m:t>{_xml_escape(base_text)}</m:t></m:r></w:del>'
        ) if base_text else ""
        xml = f'<m:oMath xmlns:m="{M}" xmlns:w="{W}">{del_node}</m:oMath>'
        paragraph._p.append(etree.fromstring(xml.encode("utf-8")))
        revision_id += 1
    elif mode == "insert":
        text = block.get("text", "")
        ins_node = (
            f'<w:ins xmlns:w="{W}" xmlns:m="{M}" w:id="{revision_id}" '
            f'w:author="{_xml_attr(author)}" w:date="{FIXED_DATE}">'
            f'<m:r><m:t>{_xml_escape(text)}</m:t></m:r></w:ins>'
        ) if text else ""
        xml = f'<m:oMath xmlns:m="{M}" xmlns:w="{W}">{ins_node}</m:oMath>'
        paragraph._p.append(etree.fromstring(xml.encode("utf-8")))
        revision_id += 1
    else:
        omml = block.get("omml") or (
            f'<m:oMath xmlns:m="{M}"><m:r><m:t>{_xml_escape(block.get("text", ""))}</m:t></m:r></m:oMath>'
        )
        base_text = base_block.get("text", "") if base_block else ""
        if base_block is not None and base_text != block.get("text", ""):
            del_el = (
                f'<w:del xmlns:w="{W}" xmlns:m="{M}" w:id="{revision_id}" '
                f'w:author="{_xml_attr(author)}" w:date="{FIXED_DATE}">'
                f'<m:r><m:t>{_xml_escape(base_text)}</m:t></m:r></w:del>'
            ) if base_text else ""
            ins_el = (
                f'<w:ins xmlns:w="{W}" xmlns:m="{M}" w:id="{revision_id + 1}" '
                f'w:author="{_xml_attr(author)}" w:date="{FIXED_DATE}">'
                f'<m:r><m:t>{_xml_escape(block.get("text", ""))}</m:t></m:r></w:ins>'
            ) if block.get("text", "") else ""
            xml = f'<m:oMath xmlns:m="{M}" xmlns:w="{W}">{del_el}{ins_el}</m:oMath>'
            paragraph._p.append(etree.fromstring(xml.encode("utf-8")))
            revision_id += 2
        else:
            try:
                math_el = etree.fromstring(omml.encode("utf-8"))
            except etree.XMLSyntaxError:
                _fail("MALFORMED_REVISION_MARKUP", details={"reason": "invalid_base_omml", "anchorTag": block["id"]})
            paragraph._p.append(math_el)
    if mode == "delete":
        # comments are not attached to tombstones
        pass
    else:
        _add_comment_markers(paragraph, comment_ids)
    _add_sdt(document.element.body, block["id"], paragraph._p, 1)
    return revision_id


def _render_base_document(spec: dict[str, Any], *, opaque_ids: dict[str, Any],
                          comments: list[dict[str, Any]] | None = None,
                          author: str = "Patent Studio",
                          diff_spec: dict[str, Any] | None = None) -> bytes:
    """Render a working copy (or tracked diff against another spec)."""
    comments = comments or []
    document = Document()
    core = document.core_properties
    core.title = str(spec.get("title", "Word Review"))
    core.author = "Patent Studio"
    core.last_modified_by = "Patent Studio"
    core.comments = WATERMARK
    core.created = FIXED_DT
    core.modified = FIXED_DT
    core.revision = 1
    settings = document.settings.element
    if settings.find(_w("trackRevisions")) is None:
        settings.append(OxmlElement("w:trackRevisions"))

    section = document.sections[0]
    header = section.header
    header_paragraph = header.paragraphs[0] if header.paragraphs else header.add_paragraph()
    header_paragraph.text = ""
    header_run = header_paragraph.add_run(WATERMARK)
    header_run.bold = True
    pict = etree.fromstring(
        f'<w:pict xmlns:w="{W}" xmlns:v="{V}">'
        '<v:shape id="WordReviewWatermark" style="position:absolute;width:420pt;height:80pt;rotation:-30"'
        ' fillcolor="silver" stroked="f">'
        f'<v:textpath style="font-family:Calibri;font-size:48pt" string="{WATERMARK}"/>'
        "</v:shape></w:pict>"
    )
    header_paragraph._p.append(pict)

    body = document.element.body
    for child in list(body):
        if child.tag != _w("sectPr"):
            body.remove(child)

    diff_blocks: dict[str, dict[str, Any]] = {}
    render_items: list[tuple[str, dict[str, Any], dict[str, Any] | None]] = []
    if diff_spec is not None:
        diff_blocks = {b["id"]: b for b in diff_spec.get("blocks", [])}
        spec_blocks = spec.get("blocks", [])
        spec_by_id = {b["id"]: b for b in spec_blocks}
        used_new: set[str] = set()
        for base_block in diff_spec.get("blocks", []):
            if base_block.get("tombstone"):
                continue
            new_block = spec_by_id.get(base_block["id"])
            if new_block is not None and not new_block.get("tombstone"):
                render_items.append(("active", new_block, base_block))
            else:
                render_items.append(("delete", base_block, base_block))
            for candidate in spec_blocks:
                if (
                    candidate["id"] not in diff_blocks
                    and not candidate.get("tombstone")
                    and candidate.get("split_from") == base_block["id"]
                ):
                    render_items.append(("insert", candidate, None))
                    used_new.add(candidate["id"])
        for candidate in spec_blocks:
            if candidate["id"] not in diff_blocks and candidate["id"] not in used_new and not candidate.get("tombstone"):
                render_items.append(("insert", candidate, None))
    else:
        render_items = [
            ("active", block, None)
            for block in spec.get("blocks", [])
            if not block.get("tombstone")
        ]

    comment_map: dict[str, list[int]] = {}
    for index, comment in enumerate(comments):
        cid = int(comment.get("wordCommentId", 1000 + index))
        anchor = comment.get("anchorTag")
        if anchor:
            comment_map.setdefault(anchor, []).append(cid)

    sdt_id = 1
    revision_id = 1
    for mode, block, base_block in render_items:
        tag = block["id"]
        kind = block.get("kind")
        comment_ids = comment_map.get(tag, [])
        if kind == "table":
            revision_id = _render_table(
                document, block, base_block=base_block, mode=mode,
                author=author, revision_id=revision_id, comment_ids=comment_ids,
            )
            continue
        if kind == "equation":
            revision_id = _render_equation(
                document, block, base_block=base_block, mode=mode,
                author=author, revision_id=revision_id, comment_ids=comment_ids,
            )
            continue
        revision_id = _render_paragraph_block(
            document, block, base_block=base_block, mode=mode,
            author=author, revision_id=revision_id, comment_ids=comment_ids,
        )

    sect_pr = body.find(_w("sectPr"))
    if sect_pr is not None:
        body.remove(sect_pr)
        body.append(sect_pr)
    buffer = io.BytesIO()
    document.save(buffer)
    docx_bytes = buffer.getvalue()

    extras = _custom_xml_parts(opaque_ids)
    rels: list[tuple[str, str, str]] = list(extra_rels_base())
    comments_xml = _comments_xml(comments) if comments else None
    if comments_xml is not None:
        rels.append(("word/_rels/document.xml.rels", RT.COMMENTS, "comments.xml"))
    return _rewrite_zip_with_extras(docx_bytes, extras, rels, comments_xml=comments_xml)


def extra_rels_base() -> list[tuple[str, str, str]]:
    return [
        ("_rels/.rels", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXml",
         "customXml/item1.xml"),
        ("customXml/_rels/item1.xml.rels",
         "http://schemas.openxmlformats.org/officeDocument/2006/relationships/customXmlProps",
         "itemProps1.xml"),
    ]


def _xml_escape(text: str) -> str:
    return (
        text.replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    )


def _xml_attr(text: str) -> str:
    return _xml_escape(text).replace('"', "&quot;")


def render_working_copy(spec: dict[str, Any], opaque_ids: dict[str, Any] | None = None,
                        comments: list[dict[str, Any]] | None = None) -> bytes:
    return _render_base_document(
        spec, opaque_ids=opaque_ids or {}, comments=comments or [], author="Patent Studio",
    )


# ---------------------------------------------------------------------------
# Sync analysis
# ---------------------------------------------------------------------------

def _parse_comment_list(parts: dict[str, Any], blocks: list[dict[str, Any]]) -> list[dict[str, Any]]:
    comments_map = _parse_comments_part(parts.get("comments"))
    anchor_by_comment: dict[str, str] = {}
    for block in blocks:
        for cid in block.get("comment_ids", []):
            anchor_by_comment.setdefault(cid, block["tag"])
    result: list[dict[str, Any]] = []
    for cid in sorted(comments_map, key=lambda value: int(value) if value.isdigit() else value):
        item = comments_map[cid]
        result.append({
            "wordCommentId": cid,
            "anchorTag": anchor_by_comment.get(cid),
            "author": item["author"],
            "date": item["date"],
            "body": item["body"],
        })
    return result


def _block_content_from_parsed(base_block: dict[str, Any], parsed: dict[str, Any]) -> dict[str, Any]:
    kind = base_block.get("kind")
    new_block = {
        k: deepcopy(v) for k, v in base_block.items()
        if k not in ("tombstone", "deleted_in_revision", "merged_into")
    }
    if kind == "table":
        new_block["rows"] = parsed["rows_accepted"]
        return new_block
    if kind == "equation":
        new_block["text"] = parsed["accepted_text"]
        new_block["omml"] = parsed.get("accepted_omml", "")
        return new_block
    if kind == "drawing_anchor":
        parsed_text = parsed["accepted_text"]
        match = DRAWING_TEXT_RE.match(parsed_text)
        if not match:
            _fail("TYPED_ANCHOR_INVALID", details={
                "anchorTag": base_block["id"], "reason": "drawing_anchor_format",
            })
        figure = int(match.group(1))
        ref_numeral = match.group(2)
        new_block["figure"] = figure
        new_block["refNumeral"] = ref_numeral
        new_block["text"] = parsed_text
        return new_block
    new_block["text"] = parsed["accepted_text"]
    return new_block


def _strip_numbering_if_needed(base_block: dict[str, Any] | None, parsed: dict[str, Any], *,
                               kind_hint: str | None = None) -> None:
    is_description = (
        (base_block is not None and base_block.get("kind") == "description_paragraph")
        or (base_block is None and kind_hint == "description_paragraph")
    )
    if is_description:
        parsed["original_text"] = _strip_description_numbering(parsed["original_text"])
        parsed["accepted_text"] = _strip_description_numbering(parsed["accepted_text"])


def _parse_sync_document(ooxml: bytes, author: str) -> dict[str, Any]:
    parts = read_ooxml(ooxml)
    parsed_doc = _parse_document_blocks(parts["document"], author)
    blocks = parsed_doc["blocks"]
    comments = _parse_comment_list(parts, blocks)
    return {
        "blocks": blocks,
        "outside_content": parsed_doc["outside_content"],
        "comments": comments,
        "parts": parts,
    }


def _check_base_hash_not_needed(base_spec: dict[str, Any]) -> None:
    if base_spec.get("schema") != "word-addin-spec-v1":
        _fail("MALFORMED_REVISION_MARKUP", details={"reason": "unsupported_base_schema"})


def _active_blocks_equal(left: list[dict[str, Any]], right: list[dict[str, Any]]) -> bool:
    if len(left) != len(right):
        return False
    for lb, rb in zip(left, right):
        if lb["id"] != rb["id"] or lb.get("kind") != rb.get("kind"):
            return False
        if lb.get("section") != rb.get("section"):
            return False
        if lb.get("split_from") != rb.get("split_from"):
            return False
        if (lb.get("grounding") or []) != (rb.get("grounding") or []):
            return False
        if lb.get("numbering") != rb.get("numbering"):
            return False
        if lb.get("slotKey") != rb.get("slotKey"):
            return False
        if _block_signature(lb) != _block_signature(rb):
            return False
    return True


def _analyze_sync(
    base_spec: dict[str, Any],
    ooxml: bytes,
    *,
    user_id: str,
    edit_mode: str,
    resolution_map: dict[str, Any] | None = None,
    pending_revision_id: str,
    known_anchors: list[str] | None = None,
) -> dict[str, Any]:
    _check_base_hash_not_needed(base_spec)
    resolution_map = resolution_map or {}
    parsed_doc = _parse_sync_document(ooxml, user_id)
    if parsed_doc["outside_content"]:
        _fail("UNTRACKED_EDIT", details={"reason": "content_outside_content_controls"})
    base_blocks = base_spec.get("blocks", [])
    base_active = [b for b in base_blocks if not b.get("tombstone")]
    base_active_by_id = {b["id"]: b for b in base_active}
    base_all_ids = {b["id"] for b in base_blocks}
    known = set(known_anchors or []) | base_all_ids
    editable = PHASE3_EDITABLE if edit_mode == "phase3" else PHASE2_EDITABLE
    parsed_blocks = parsed_doc["blocks"]

    # Group occurrences by tag.
    occurrences: dict[str, list[dict[str, Any]]] = {}
    for block in parsed_blocks:
        occurrences.setdefault(block["tag"], []).append(block)

    # Reject tombstoned/unknown reuse before resolution.
    for tag in occurrences:
        if tag in base_all_ids and tag not in base_active_by_id:
            _fail("ANCHOR_REUSE", details={"anchorTag": tag})

    missing: list[str] = [
        b["id"] for b in base_active if occurrences.get(b["id"]) is None
    ]
    duplicates: dict[str, list[dict[str, Any]]] = {
        tag: items for tag, items in occurrences.items()
        if tag in base_active_by_id and len(items) > 1
    }
    unknown_tags: list[str] = [
        tag for tag in occurrences
        if tag not in base_active_by_id and tag not in base_all_ids
    ]

    # Apply duplicate tag mapping into occurrence wrappers.
    duplicate_map_raw = resolution_map.get("duplicates", {})
    if not isinstance(duplicate_map_raw, dict):
        duplicate_map_raw = {}
    resolved_duplicates: dict[str, list[tuple[str, dict[str, Any]]]] = {}
    unresolved_duplicates: list[dict[str, Any]] = []
    for tag, items in duplicates.items():
        mapping = duplicate_map_raw.get(tag)
        if (
            not isinstance(mapping, list)
            or len(mapping) != len(items)
            or not all(isinstance(x, str) and x for x in mapping)
        ):
            unresolved_duplicates.append({"anchorTag": tag, "occurrences": len(items)})
            continue
        if mapping.count(tag) != 1:
            unresolved_duplicates.append({
                "anchorTag": tag, "occurrences": len(items), "reason": "must_keep_one_original",
            })
            continue
        kind_hint = base_active_by_id[tag].get("kind")
        assigned: list[tuple[str, dict[str, Any]]] = []
        seen_new: set[str] = set()
        valid = True
        for mapped_tag, item in zip(mapping, items):
            if mapped_tag == tag:
                assigned.append((mapped_tag, item))
                continue
            if mapped_tag in known or mapped_tag in seen_new or not _valid_tag_for_kind(mapped_tag, kind_hint):
                if mapped_tag in known:
                    _fail("ANCHOR_REUSE", details={"anchorTag": mapped_tag})
                valid = False
                break
            seen_new.add(mapped_tag)
            assigned.append((mapped_tag, item))
        if not valid:
            unresolved_duplicates.append({
                "anchorTag": tag, "occurrences": len(items), "reason": "invalid_new_tag",
            })
            continue
        resolved_duplicates[tag] = assigned

    # Fast read-only pre-pass: reject edits to headings/claims/read-only blocks
    # before section/body movement heuristics can mask them.
    for tag, items in occurrences.items():
        base_block = base_active_by_id.get(tag)
        if base_block is None or base_block.get("kind") in editable:
            continue
        for item in items:
            kind = base_block.get("kind")
            if kind == "table":
                changed = (
                    item.get("node_kind") != "table"
                    or item.get("rows_accepted") != base_block.get("rows")
                    or item.get("rows_original") != base_block.get("rows")
                    or item.get("has_tracked")
                )
            elif kind == "equation":
                changed = (
                    not item["structural"]["omml"]
                    or item.get("accepted_text") != base_block.get("text", "")
                    or item.get("has_tracked")
                )
            elif kind == "image":
                changed = not item["structural"]["drawing"] or item.get("has_tracked")
            elif kind in ("footnote", "field"):
                flag = "footnote" if kind == "footnote" else "field"
                changed = (
                    not item["structural"][flag]
                    or item.get("accepted_text") != base_block.get("text", "")
                    or item.get("original_text") != base_block.get("text", "")
                    or item.get("has_tracked")
                )
            else:
                changed = (
                    item.get("accepted_text") != base_block.get("text", "")
                    or item.get("original_text") != base_block.get("text", "")
                    or item.get("has_tracked")
                )
            if item.get("section") != base_block.get("section") and kind != "equation":
                changed = True
            if changed:
                _fail("READ_ONLY_BLOCK_EDIT", details={
                    "anchorTag": tag, "kind": kind, "editMode": edit_mode,
                })

    # Missing resolution entries.
    missing_map = resolution_map.get("missing", {})
    if not isinstance(missing_map, dict):
        missing_map = {}
    merges_map = resolution_map.get("merges", {})
    if not isinstance(merges_map, dict):
        merges_map = {}
    splits_map = resolution_map.get("splits", {})
    if not isinstance(splits_map, dict):
        splits_map = {}
    moved_map = resolution_map.get("moved", {})
    if not isinstance(moved_map, dict):
        moved_map = {}

    unresolved_missing: list[str] = []
    deleted_missing: dict[str, dict[str, Any]] = {}
    merged_missing: dict[str, str] = {}
    for tag in missing:
        entry = missing_map.get(tag)
        merge_entry = merges_map.get(tag)
        if merge_entry is not None and entry is None:
            target = merge_entry if isinstance(merge_entry, str) else (
                merge_entry.get("into") if isinstance(merge_entry, dict) else None
            )
            if isinstance(target, str) and target:
                merged_missing[tag] = target
                continue
        if isinstance(entry, dict):
            action = entry.get("action")
            if action == "delete":
                deleted_missing[tag] = entry
                continue
            if action == "merge":
                target = entry.get("into")
                if isinstance(target, str) and target:
                    merged_missing[tag] = target
                    continue
        unresolved_missing.append(tag)

    # Unknown anchors: require explicit splits resolution.
    unresolved_unknown: list[str] = []
    split_sources: dict[str, str] = {}
    for tag in unknown_tags:
        entry = splits_map.get(tag)
        split_from = None
        if isinstance(entry, dict):
            split_from = entry.get("splitFrom")
        elif isinstance(entry, str):
            split_from = entry
        if not isinstance(split_from, str) or not split_from or split_from not in base_active_by_id:
            unresolved_unknown.append(tag)
        else:
            split_sources[tag] = split_from

    # Moved section detection uses single-occurrence parsed blocks first.
    moved_unresolved: list[dict[str, Any]] = []
    for tag, items in occurrences.items():
        if tag not in base_active_by_id:
            continue
        base_block = base_active_by_id[tag]
        if base_block.get("kind") not in editable:
            continue
        for item in items:
            parsed_section = item.get("section")
            if parsed_section != base_block.get("section"):
                moved_entry = moved_map.get(tag)
                accepted_move = isinstance(moved_entry, dict) and moved_entry.get("accept") is True
                if not accepted_move:
                    moved_unresolved.append({
                        "anchorTag": tag,
                        "fromSection": base_block.get("section"),
                        "toSection": parsed_section,
                    })
                    break

    if unresolved_missing or unresolved_duplicates or unresolved_unknown or moved_unresolved:
        _needs_resolution({
            "missingAnchors": sorted(unresolved_missing),
            "duplicateAnchors": unresolved_duplicates,
            "unknownAnchors": sorted(unresolved_unknown),
            "movedAnchors": moved_unresolved,
        })

    # Validate merged_missing targets.
    for source, target in list(merged_missing.items()):
        if target not in base_active_by_id:
            _fail("MALFORMED_REVISION_MARKUP", details={
                "reason": "merge_target_unknown", "source": source, "target": target,
            })
        if target in base_blocks and target not in base_active_by_id:
            _fail("MALFORMED_REVISION_MARKUP", details={
                "reason": "merge_target_tombstoned", "source": source, "target": target,
            })
        if target in merged_missing:
            _fail("MALFORMED_REVISION_MARKUP", details={"reason": "merge_cycle"})

    # Validate splits resolution sources and new tag reuse.
    for new_tag, split_from in split_sources.items():
        if new_tag in known:
            _fail("ANCHOR_REUSE", details={"anchorTag": new_tag})
        if split_from not in base_active_by_id:
            _fail("MALFORMED_REVISION_MARKUP", details={
                "reason": "split_source_unknown", "anchorTag": new_tag,
            })
        if split_from in deleted_missing or split_from in merged_missing:
            _fail("MALFORMED_REVISION_MARKUP", details={
                "reason": "split_from_deleted_block", "anchorTag": new_tag,
            })

    # Build parsed block lookup for single occurrences too.
    single_by_tag: dict[str, dict[str, Any]] = {}
    for tag, items in occurrences.items():
        if tag in base_active_by_id and tag not in duplicates:
            single_by_tag[tag] = items[0]

    # Track new/active blocks in submitted order.
    active_blocks: list[dict[str, Any]] = []
    tombstone_blocks: dict[str, dict[str, Any]] = {}
    consumed_base_ids: set[str] = set()
    anchor_events_split: set[str] = set()
    changed_anchors: set[str] = set()
    reorder_detected = False
    submitted_base_order: list[str] = []

    def check_read_only(base_block: dict[str, Any], parsed: dict[str, Any], *, aggregated_original: str | None = None,
                        aggregated_accepted: str | None = None) -> None:
        kind = base_block.get("kind")
        if kind in editable:
            return
        original = parsed["original_text"] if aggregated_original is None else aggregated_original
        accepted = parsed["accepted_text"] if aggregated_accepted is None else aggregated_accepted
        base_text = base_block.get("text", "")
        base_sig = _block_signature(base_block)
        changed_struct = False
        if kind in PROSE_KINDS:
            changed_struct = any(parsed["structural"].values())
        elif kind == "table":
            changed_struct = parsed.get("node_kind") != "table" or bool(parsed.get("rows_accepted")) and (
                parsed.get("rows_accepted") != base_block.get("rows")
            )
        elif kind == "equation":
            changed_struct = not parsed["structural"]["omml"] or (
                parsed.get("accepted_omml", "") and _omml_text(parsed.get("accepted_omml", "")) != base_text
            )
        elif kind == "image":
            changed_struct = not parsed["structural"]["drawing"]
        elif kind == "footnote":
            changed_struct = not parsed["structural"]["footnote"] or accepted != base_text
        elif kind == "field":
            changed_struct = not parsed["structural"]["field"] or accepted != base_text
        changed = (
            original != base_text or accepted != base_text or parsed["has_tracked"]
            or changed_struct
        )
        if kind == "table" and kind not in editable:
            changed = changed or parsed.get("rows_accepted") != base_block.get("rows") or parsed.get("rows_original") != base_block.get("rows")
        if kind == "equation":
            changed = changed or (parsed.get("accepted_omml", "") != "" and parsed["accepted_text"] != base_text)
        if changed:
            _fail("READ_ONLY_BLOCK_EDIT", details={
                "anchorTag": base_block["id"], "kind": kind, "editMode": edit_mode,
            })

    def check_structure_for_editable(base_block: dict[str, Any], parsed: dict[str, Any]) -> None:
        kind = base_block.get("kind")
        if kind in PROSE_KINDS:
            structural = parsed["structural"]
            if any(structural[key] for key in ("table", "omml", "drawing", "footnote", "field", "ole")):
                _fail("READ_ONLY_BLOCK_EDIT", details={
                    "anchorTag": base_block["id"], "kind": kind,
                    "reason": "embedded_read_only_structure",
                })
        if kind == "drawing_anchor":
            if any(parsed["structural"][key] for key in ("table", "omml", "drawing", "footnote", "field", "ole")):
                _fail("READ_ONLY_BLOCK_EDIT", details={
                    "anchorTag": base_block["id"], "kind": kind,
                })
        if kind == "equation":
            if any(parsed["structural"][key] for key in ("table", "drawing", "footnote", "field", "ole")):
                _fail("READ_ONLY_BLOCK_EDIT", details={
                    "anchorTag": base_block["id"], "kind": kind,
                })

    # Walk parsed blocks in document order.
    for parsed in parsed_blocks:
        tag = parsed["tag"]
        if tag in base_active_by_id and tag in duplicates:
            # Duplicate group handled when first occurrence is encountered.
            if resolved_duplicates.get(tag) is None:
                continue
            # Defer processing until group marker: process whole group once.
            if parsed is resolved_duplicates[tag][0][1]:
                group = resolved_duplicates[tag]
                base_block = base_active_by_id[tag]
                first_tag, first_parsed = group[0]
                if base_block["kind"] not in editable:
                    _strip_numbering_if_needed(base_block, group[0][1])
                    for extra_tag, extra_parsed in group[1:]:
                        _strip_numbering_if_needed(base_block, extra_parsed, kind_hint=base_block["kind"])
                    total_orig = "".join(p["original_text"] for _, p in group)
                    check_read_only(base_block, first_parsed, aggregated_original=total_orig)
                    # Duplicating a read-only content control is still a read-only structural edit.
                    _fail("READ_ONLY_BLOCK_EDIT", details={
                        "anchorTag": tag, "kind": base_block["kind"], "reason": "duplicate_read_only_block",
                    })
                _strip_numbering_if_needed(base_block, first_parsed)
                for extra_tag, extra_parsed in group[1:]:
                    _strip_numbering_if_needed(base_block, extra_parsed, kind_hint=base_block["kind"])
                total_original = "".join(p["original_text"] for _, p in group)
                if total_original != base_block.get("text", ""):
                    _fail("UNTRACKED_EDIT", details={
                        "anchorTag": tag, "reason": "untracked_split_original",
                    })
                check_structure_for_editable(base_block, first_parsed)
                for extra_tag, extra_parsed in group[1:]:
                    check_structure_for_editable(base_block, extra_parsed)
                # First occurrence keeps base ID.
                base_new = _block_content_from_parsed(base_block, first_parsed)
                base_new["section"] = first_parsed["section"]
                if base_new.get("text", "") == "" and base_block["kind"] in PROSE_KINDS:
                    tomb = _tombstone(base_block, pending_revision_id, kind="deleted")
                    tombstone_blocks[tag] = tomb
                else:
                    active_blocks.append(base_new)
                    consumed_base_ids.add(tag)
                submitted_base_order.append(tag)
                if _block_signature(base_block) != _block_signature(base_new):
                    changed_anchors.add(tag)
                for extra_tag, extra_parsed in group[1:]:
                    if not extra_parsed["accepted_text"].strip() and not extra_parsed["original_text"]:
                        _fail("MALFORMED_REVISION_MARKUP", details={
                            "reason": "empty_split_block", "anchorTag": extra_tag,
                        })
                    if extra_parsed["original_text"] != "":
                        _fail("UNTRACKED_EDIT", details={
                            "anchorTag": extra_tag, "reason": "split_original_text_must_be_tracked_into_base",
                        })
                    if extra_tag in known:
                        _fail("ANCHOR_REUSE", details={"anchorTag": extra_tag})
                    kind = _infer_kind_for_tag(extra_tag, extra_parsed["section"], extra_parsed["node_kind"])
                    if kind is None or not _valid_tag_for_kind(extra_tag, base_block["kind"]):
                        _fail("MALFORMED_REVISION_MARKUP", details={
                            "reason": "invalid_split_anchor_tag", "anchorTag": extra_tag,
                        })
                    new_block = deepcopy(base_block)
                    new_block["id"] = extra_tag
                    new_block["split_from"] = tag
                    new_block.pop("numbering", None)
                    new_block = _block_content_from_parsed(new_block, extra_parsed)
                    new_block["section"] = extra_parsed["section"]
                    active_blocks.append(new_block)
                    changed_anchors.add(extra_tag)
                    anchor_events_split.add(extra_tag)
            continue
        if tag in base_active_by_id:
            if tag in merged_missing:
                continue
            base_block = base_active_by_id[tag]
            _strip_numbering_if_needed(base_block, parsed)
            if tag in occurrences and len(occurrences[tag]) > 1:
                continue
            check_read_only(base_block, parsed)
            if base_block["kind"] in editable:
                check_structure_for_editable(base_block, parsed)
            if base_block["kind"] == "table":
                if parsed["node_kind"] != "table":
                    _fail("READ_ONLY_BLOCK_EDIT", details={"anchorTag": tag, "kind": "table"})
                if len(parsed["rows_original"]) != len(base_block.get("rows", [])) or any(
                    len(row) != len(base_block.get("rows", [])[r])
                    for r, row in enumerate(parsed["rows_original"])
                ):
                    _fail("READ_ONLY_BLOCK_EDIT", details={
                        "anchorTag": tag, "kind": "table", "reason": "table_shape_change",
                    })
                if base_block["kind"] not in editable:
                    check_read_only(base_block, parsed)
                else:
                    for r_index, row in enumerate(parsed["rows_original"]):
                        for c_index, cell_original in enumerate(row):
                            if cell_original != base_block["rows"][r_index][c_index]:
                                _fail("UNTRACKED_EDIT", details={
                                    "anchorTag": tag,
                                    "cell": f"R{r_index + 1}.C{c_index + 1}",
                                })
                    if parsed["structural"]["table"]:
                        _fail("READ_ONLY_BLOCK_EDIT", details={"anchorTag": tag, "reason": "nested_table"})
                    for key in ("omml", "drawing", "footnote", "field", "ole"):
                        if parsed["structural"][key]:
                            _fail("READ_ONLY_BLOCK_EDIT", details={"anchorTag": tag, "kind": "table"})
                new_block = _block_content_from_parsed(base_block, parsed)
            elif base_block["kind"] == "equation":
                if not parsed["structural"]["omml"]:
                    _fail("READ_ONLY_BLOCK_EDIT", details={"anchorTag": tag, "kind": "equation"})
                if parsed["original_text"] != base_block.get("text", ""):
                    _fail("UNTRACKED_EDIT", details={"anchorTag": tag, "reason": "untracked_math_edit"})
                if base_block["kind"] not in editable:
                    check_read_only(base_block, parsed)
                new_block = _block_content_from_parsed(base_block, parsed)
                if parsed["accepted_text"] != _omml_text(parsed.get("accepted_omml", "")):
                    _fail("MALFORMED_REVISION_MARKUP", details={
                        "reason": "omml_text_mismatch", "anchorTag": tag,
                    })
                if parsed["accepted_text"] == "":
                    tombstone_blocks[tag] = _tombstone(base_block, pending_revision_id, kind="deleted")
                    consumed_base_ids.add(tag)
                    submitted_base_order.append(tag)
                    continue
            elif base_block["kind"] == "image":
                check_read_only(base_block, parsed)
                new_block = deepcopy(base_block)
            elif base_block["kind"] == "footnote":
                if not parsed["structural"]["footnote"]:
                    _fail("READ_ONLY_BLOCK_EDIT", details={"anchorTag": tag, "kind": "footnote"})
                check_read_only(base_block, parsed)
                new_block = deepcopy(base_block)
            elif base_block["kind"] == "field":
                if not parsed["structural"]["field"]:
                    _fail("READ_ONLY_BLOCK_EDIT", details={"anchorTag": tag, "kind": "field"})
                check_read_only(base_block, parsed)
                new_block = deepcopy(base_block)
            elif base_block["kind"] == "drawing_anchor":
                if base_block["kind"] not in editable:
                    check_read_only(base_block, parsed)
                if parsed["original_text"] != base_block.get("text", ""):
                    _fail("UNTRACKED_EDIT", details={"anchorTag": tag, "reason": "untracked_anchor_edit"})
                new_block = _block_content_from_parsed(base_block, parsed)
                if parsed["accepted_text"] == "":
                    tombstone_blocks[tag] = _tombstone(base_block, pending_revision_id, kind="deleted")
                    consumed_base_ids.add(tag)
                    submitted_base_order.append(tag)
                    continue
            else:
                if parsed["original_text"] != base_block.get("text", ""):
                    _fail("UNTRACKED_EDIT", details={"anchorTag": tag})
                new_block = _block_content_from_parsed(base_block, parsed)
                if base_block["kind"] in editable and parsed["accepted_text"] == "":
                    tombstone_blocks[tag] = _tombstone(base_block, pending_revision_id, kind="deleted")
                    consumed_base_ids.add(tag)
                    submitted_base_order.append(tag)
                    if _block_signature(base_block) != _block_signature(tombstone_blocks[tag]):
                        changed_anchors.add(tag)
                    continue
            if new_block.get("section") != base_block.get("section"):
                new_block["section"] = parsed["section"]
            new_block["section"] = parsed["section"]
            active_blocks.append(new_block)
            consumed_base_ids.add(tag)
            submitted_base_order.append(tag)
            if new_block.get("section") != base_block.get("section"):
                changed_anchors.add(tag)
            if _block_signature(base_block) != _block_signature(new_block):
                changed_anchors.add(tag)
                if base_block["kind"] == "drawing_anchor":
                    _validate_ref_numerals(base_spec, active_blocks, new_block)
            continue
        # Unknown / new split anchor.
        if tag in split_sources:
            parsed["_kind_hint"] = _infer_kind_for_tag(tag, parsed["section"], parsed["node_kind"])
            kind = parsed["_kind_hint"]
            if kind is None:
                _fail("MALFORMED_REVISION_MARKUP", details={"reason": "invalid_new_anchor_tag", "anchorTag": tag})
            if tag in known:
                _fail("ANCHOR_REUSE", details={"anchorTag": tag})
            if parsed["original_text"] != "":
                _fail("UNTRACKED_EDIT", details={
                    "anchorTag": tag, "reason": "new_block_original_text_must_be_tracked",
                })
            if kind in ("table", "equation", "drawing_anchor", "heading", "title", "image", "footnote", "field"):
                _fail("READ_ONLY_BLOCK_EDIT", details={"anchorTag": tag, "kind": kind})
            split_source_block = base_active_by_id[split_sources[tag]]
            if split_source_block.get("kind") not in editable:
                _fail("READ_ONLY_BLOCK_EDIT", details={
                    "anchorTag": tag, "kind": split_source_block.get("kind"),
                })
            new_block = deepcopy(split_source_block)
            new_block["id"] = tag
            new_block["split_from"] = split_sources[tag]
            new_block.pop("numbering", None)
            if new_block["kind"] == "table":
                rows = parsed.get("rows_accepted", [])
                new_block["rows"] = rows
            else:
                new_block["text"] = parsed["accepted_text"]
            new_block["section"] = parsed["section"]
            if not parsed["accepted_text"].strip():
                _fail("MALFORMED_REVISION_MARKUP", details={"reason": "empty_split_block", "anchorTag": tag})
            active_blocks.append(new_block)
            changed_anchors.add(tag)
            anchor_events_split.add(tag)
            continue
        _fail("MALFORMED_REVISION_MARKUP", details={"reason": "unhandled_new_anchor", "anchorTag": tag})

    # Apply missing deletions and merges.
    for tag, base_block in base_active_by_id.items():
        if tag in consumed_base_ids or tag in tombstone_blocks or tag in merged_missing:
            continue
        if tag in deleted_missing:
            tombstone_blocks[tag] = _tombstone(base_block, pending_revision_id, kind="deleted")
            changed_anchors.add(tag)
        elif tag in base_active_by_id and tag not in occurrences:
            _fail("MALFORMED_REVISION_MARKUP", details={"reason": "unresolved_missing_anchor", "anchorTag": tag})

    all_merges: dict[str, str] = dict(merged_missing)
    for source, entry in merges_map.items():
        if source in all_merges or source not in base_active_by_id:
            continue
        target = entry if isinstance(entry, str) else (
            entry.get("into") if isinstance(entry, dict) else None
        )
        if not isinstance(target, str) or not target:
            _fail("MALFORMED_REVISION_MARKUP", details={"reason": "merge_target_required", "source": source})
        if target not in base_active_by_id:
            _fail("MALFORMED_REVISION_MARKUP", details={
                "reason": "merge_target_unknown", "source": source, "target": target,
            })
        if source in occurrences and source not in tombstone_blocks:
            _fail("SYNC_REJECTED", details={"reason": "merge_source_still_active", "source": source})
        all_merges[source] = target

    order_ids = [b["id"] for b in base_active]
    for source, target in all_merges.items():
        if source not in base_active_by_id or target not in base_active_by_id:
            _fail("MALFORMED_REVISION_MARKUP", details={"reason": "merge_target_unknown"})
        source_base = base_active_by_id[source]
        target_base = base_active_by_id[target]
        earlier = source if order_ids.index(source) < order_ids.index(target) else target
        later = target if earlier == source else source
        earlier_base = base_active_by_id[earlier]
        later_base = base_active_by_id[later]
        # Determine surviving content from the present target occurrence.
        if earlier == target:
            surviving = next((b for b in active_blocks if b["id"] == target), None)
            if surviving is None:
                present_parsed = single_by_tag.get(target)
                if present_parsed is None:
                    _fail("MALFORMED_REVISION_MARKUP", details={"reason": "merge_target_missing_submitted"})
                if target_base["kind"] not in editable:
                    _fail("READ_ONLY_BLOCK_EDIT", details={"anchorTag": target, "kind": target_base["kind"]})
                if target_base["kind"] in PROSE_KINDS and present_parsed["original_text"] != target_base.get("text", ""):
                    _fail("UNTRACKED_EDIT", details={"anchorTag": target, "reason": "untracked_merge_target_edit"})
                surviving = _block_content_from_parsed(target_base, present_parsed)
                surviving["section"] = present_parsed["section"]
                active_blocks.append(surviving)
            grounding = sorted(set(earlier_base.get("grounding", []) or []) | set(later_base.get("grounding", []) or []))
            if grounding:
                surviving["grounding"] = grounding
            tombstone_blocks[later] = _tombstone(later_base, pending_revision_id, kind="merged", merged_into=earlier)
            tombstone_blocks.pop(source, None) if later != source else None
            active_blocks = [b for b in active_blocks if b["id"] != later]
            consumed_base_ids.add(earlier)
            changed_anchors.add(earlier)
            changed_anchors.add(later)
        else:
            # Earlier source is missing/tombstoned; later target is present and its content
            # is retained under the earlier ID, with the later ID tombstoned.
            target_index = next((i for i, b in enumerate(active_blocks) if b["id"] == target), None)
            surviving = next((b for b in active_blocks if b["id"] == target), None)
            if surviving is None:
                present_parsed = single_by_tag.get(target)
                if present_parsed is None:
                    _fail("MALFORMED_REVISION_MARKUP", details={"reason": "merge_target_missing_submitted"})
                if target_base["kind"] not in editable:
                    _fail("READ_ONLY_BLOCK_EDIT", details={"anchorTag": target, "kind": target_base["kind"]})
                if target_base["kind"] in PROSE_KINDS and present_parsed["original_text"] != target_base.get("text", ""):
                    _fail("UNTRACKED_EDIT", details={"anchorTag": target, "reason": "untracked_merge_target_edit"})
                surviving = _block_content_from_parsed(target_base, present_parsed)
                surviving["section"] = present_parsed["section"]
            merged_block = deepcopy(earlier_base)
            merged_block.pop("tombstone", None)
            merged_block.pop("deleted_in_revision", None)
            merged_block.pop("merged_into", None)
            merged_block.update({
                k: deepcopy(v) for k, v in surviving.items() if k not in ("id", "split_from")
            })
            merged_block["id"] = earlier
            grounding = sorted(set(earlier_base.get("grounding", []) or []) | set(later_base.get("grounding", []) or []))
            if grounding:
                merged_block["grounding"] = grounding
            active_blocks = [b for b in active_blocks if b["id"] not in (earlier, later)]
            if target_index is None:
                active_blocks.append(merged_block)
            else:
                active_blocks.insert(min(target_index, len(active_blocks)), merged_block)
            tombstone_blocks[earlier] = _tombstone(later_base, pending_revision_id, kind="merged", merged_into=earlier)
            tombstone_blocks.pop(earlier, None)
            tombstone_blocks[later] = _tombstone(later_base, pending_revision_id, kind="merged", merged_into=earlier)
            tombstone_blocks.pop(source, None)
            consumed_base_ids.add(earlier)
            changed_anchors.add(earlier)
            changed_anchors.add(later)
    merged_missing = {}

    # Recompute reference numerals monotonicity for drawing anchors.
    _validate_all_ref_numerals(base_spec, active_blocks)

    # Reorder detection and ordering.
    base_order = [b["id"] for b in base_active if b["id"] in consumed_base_ids and b["id"] not in tombstone_blocks]
    new_common_order = [b["id"] for b in active_blocks if b["id"] in base_active_by_id and b["id"] not in anchor_events_split]
    if base_order != new_common_order:
        reorder_detected = True

    # Build final blocks list: active order as submitted (active_blocks), tombstones appended in base order.
    for tomb_id, tomb in tombstone_blocks.items():
        tomb.setdefault("deleted_in_revision", pending_revision_id)
    tombstone_list = [tombstone_blocks[bid] for bid in [b["id"] for b in base_active] if bid in tombstone_blocks]
    # Include tombstones from base spec that remain tombstones.
    existing_tombs = [deepcopy(b) for b in base_blocks if b.get("tombstone") and b["id"] not in tombstone_blocks]
    final_blocks = active_blocks + tombstone_list + existing_tombs
    _recompute_numbering(final_blocks)

    # Grounding gap check (only when there is a content change; still deterministic otherwise).
    _grounding_check(base_spec, final_blocks)

    new_spec = deepcopy(base_spec)
    new_spec["schema"] = "word-addin-spec-v1"
    new_spec["blocks"] = final_blocks

    comments = parsed_doc["comments"]
    final_active = [b for b in final_blocks if not b.get("tombstone")]
    active_equal = _active_blocks_equal(base_active, final_active)
    content_changed = bool(
        changed_anchors or tombstone_blocks or anchor_events_split or reorder_detected
        or not active_equal
    )
    # Filter changed_anchors to tags actually differing (tombstones/reorders/new/changed).
    if not content_changed:
        # Preserve comments-only/formatting-only as no-content-change.
        return {
            "ok": True,
            "content_changed": False,
            "no_content_change": True,
            "new_spec": base_spec,
            "ir_hash": canonical_ir_hash(base_spec),
            "anchor_events": [],
            "comments": comments,
            "changed_anchors": [],
            "claim_changed": False,
            "impacted_slots": [],
            "retained_slots": [],
        }

    claim_changed, _, impacted_slots, retained_slots = _compute_claim_delta(
        base_spec, final_blocks, edit_mode,
    )
    anchor_events = _anchor_events_for_spec(final_blocks, pending_revision_id)
    return {
        "ok": True,
        "content_changed": True,
        "no_content_change": False,
        "new_spec": new_spec,
        "ir_hash": canonical_ir_hash(new_spec),
        "anchor_events": anchor_events,
        "comments": comments,
        "changed_anchors": sorted(changed_anchors),
        "claim_changed": claim_changed,
        "impacted_slots": impacted_slots,
        "retained_slots": retained_slots,
    }


def analyze_sync(
    base_spec: dict[str, Any],
    ooxml: bytes,
    *,
    user_id: str,
    edit_mode: str,
    resolution_map: dict[str, Any] | None = None,
    pending_revision_id: str,
    known_anchors: list[str] | None = None,
) -> dict[str, Any]:
    try:
        return _analyze_sync(
            base_spec, ooxml, user_id=user_id, edit_mode=edit_mode,
            resolution_map=resolution_map, pending_revision_id=pending_revision_id,
            known_anchors=known_anchors,
        )
    except SyncFailure as exc:
        return _failure_payload(exc)



def _tombstone(base_block: dict[str, Any], pending_revision_id: str, *, kind: str,
               merged_into: str | None = None) -> dict[str, Any]:
    tomb = deepcopy(base_block)
    tomb["tombstone"] = True
    tomb["deleted_in_revision"] = pending_revision_id
    if kind == "merged":
        tomb["merged_into"] = merged_into
    return tomb


def _validate_ref_numerals(base_spec: dict[str, Any], active_blocks: list[dict[str, Any]],
                           changed_block: dict[str, Any]) -> None:
    base_numerals: set[str] = set()
    for block in base_spec.get("blocks", []):
        if block.get("kind") == "drawing_anchor" and block.get("refNumeral"):
            base_numerals.add(str(block["refNumeral"]))
    base_values = [int(n.split("-")[1]) for n in base_numerals if re.match(r"^REF-\d{4}$", n)]
    max_base = max(base_values) if base_values else 0
    ref = str(changed_block.get("refNumeral", ""))
    old_ref = None
    for block in base_spec.get("blocks", []):
        if block["id"] == changed_block["id"]:
            old_ref = block.get("refNumeral")
            break
    if ref == old_ref:
        return
    if not re.match(r"^REF-\d{4}$", ref):
        _fail("TYPED_ANCHOR_INVALID", details={
            "anchorTag": changed_block["id"], "reason": "ref_numeral_format",
        })
    value = int(ref.split("-")[1])
    if value <= max_base:
        _fail("TYPED_ANCHOR_INVALID", details={
            "anchorTag": changed_block["id"], "reason": "ref_numeral_not_monotonic",
        })
    for block in active_blocks:
        if block["id"] != changed_block["id"] and block.get("kind") == "drawing_anchor" and block.get("refNumeral") == ref:
            _fail("TYPED_ANCHOR_INVALID", details={
                "anchorTag": changed_block["id"], "reason": "ref_numeral_duplicate",
            })


def _validate_all_ref_numerals(base_spec: dict[str, Any], active_blocks: list[dict[str, Any]]) -> None:
    seen: set[str] = set()
    base_numerals = {
        str(b.get("refNumeral")) for b in base_spec.get("blocks", [])
        if b.get("kind") == "drawing_anchor" and b.get("refNumeral")
    }
    for block in active_blocks:
        if block.get("kind") != "drawing_anchor":
            continue
        ref = str(block.get("refNumeral", ""))
        if not re.match(r"^REF-\d{4}$", ref):
            _fail("TYPED_ANCHOR_INVALID", details={
                "anchorTag": block["id"], "reason": "ref_numeral_format",
            })
        if ref in seen:
            _fail("TYPED_ANCHOR_INVALID", details={
                "anchorTag": block["id"], "reason": "ref_numeral_duplicate",
            })
        seen.add(ref)


# ---------------------------------------------------------------------------
# Assisted rebase
# ---------------------------------------------------------------------------

def _spec_maps(spec: dict[str, Any]) -> tuple[dict[str, dict[str, Any]], list[str], list[dict[str, Any]]]:
    blocks = spec.get("blocks", [])
    active = {b["id"]: b for b in blocks if not b.get("tombstone")}
    order = [b["id"] for b in blocks if not b.get("tombstone")]
    tombs = [b for b in blocks if b.get("tombstone")]
    return active, order, tombs


def _rebase_sync(
    old_base_spec: dict[str, Any],
    head_spec: dict[str, Any],
    ooxml: bytes,
    *,
    user_id: str,
    edit_mode: str,
    resolution_map: dict[str, Any] | None = None,
    pending_revision_id: str,
    known_anchors: list[str] | None = None,
    head_revision_id: str,
) -> dict[str, Any]:
    resolution_map = resolution_map or {}
    local_result = _analyze_sync(
        old_base_spec, ooxml,
        user_id=user_id, edit_mode=edit_mode, resolution_map=resolution_map,
        pending_revision_id=pending_revision_id, known_anchors=known_anchors,
    )
    local_spec = local_result["new_spec"]
    if not local_result.get("content_changed"):
        return {
            "ok": True,
            "content_changed": False,
            "no_content_change": True,
            "new_spec": head_spec,
            "ir_hash": canonical_ir_hash(head_spec),
            "anchor_events": [],
            "comments": local_result.get("comments", []),
            "changed_anchors": [],
            "claim_changed": False,
            "impacted_slots": [],
            "retained_slots": [],
            "rebased_ooxml": None,
            "conflicts": [],
        }

    old_active, old_order, old_tombs = _spec_maps(old_base_spec)
    head_active, head_order, head_tombs = _spec_maps(head_spec)
    local_active, local_order, local_tombs = _spec_maps(local_spec)
    old_tomb_ids = {b["id"] for b in old_tombs}
    head_tomb_map = {b["id"]: b for b in head_tombs}
    local_tomb_map = {b["id"]: b for b in local_tombs}

    conflicts_map = resolution_map.get("conflicts", {})
    if not isinstance(conflicts_map, dict):
        conflicts_map = {}
    conflicts: list[dict[str, Any]] = []
    merged_active: dict[str, dict[str, Any]] = {}
    merged_tombs: dict[str, dict[str, Any]] = {}

    def resolve_conflict(anchor: str, local_block: dict[str, Any], head_block: dict[str, Any]) -> dict[str, Any]:
        choice = conflicts_map.get(anchor)
        accept = choice.get("accept") if isinstance(choice, dict) else None
        if accept == "local":
            return deepcopy(local_block)
        if accept == "remote":
            return deepcopy(head_block)
        conflicts.append({
            "anchorTag": anchor,
            "local": _block_signature(local_block),
            "remote": _block_signature(head_block),
        })
        return deepcopy(head_block)

    # Head active blocks and remote additions.
    for anchor in head_order:
        head_block = head_active[anchor]
        old_block = old_active.get(anchor)
        local_block = local_active.get(anchor)
        if old_block is None:
            # Remote added block; keep unless local deleted/conflicted with same ID (handled below).
            if anchor in local_tomb_map:
                local_t = local_tomb_map[anchor]
                if local_t.get("deleted_in_revision") is None:
                    merged_active[anchor] = head_block
                else:
                    # Local split/new with colliding id cannot reuse remote id.
                    conflicts.append({
                        "anchorTag": anchor, "local": "new_local_block", "remote": "remote_new_block",
                    })
            else:
                merged_active[anchor] = deepcopy(head_block)
            continue
        if anchor in head_tomb_map:
            continue
        head_changed = _block_signature(head_block) != _block_signature(old_block)
        if local_block is None:
            # Local deleted/merged/absent.
            local_tomb = local_tomb_map.get(anchor)
            if local_tomb is None:
                # Local did not mention this block at all (e.g. old base had it, submitted missing without resolution?
                # analyze_sync requires resolution, so this means it was merged/tombstoned).
                local_tomb = {"tombstone": True, "deleted_in_revision": pending_revision_id}
            if head_changed:
                choice = conflicts_map.get(anchor)
                accept = choice.get("accept") if isinstance(choice, dict) else None
                if accept == "local":
                    tomb = deepcopy(local_tomb)
                    tomb["deleted_in_revision"] = pending_revision_id
                    if tomb.get("merged_into"):
                        merged_tombs[anchor] = tomb
                        merged_active[anchor] = deepcopy(head_block)  # placeholder removed below
                        merged_active.pop(anchor, None)
                    else:
                        merged_tombs[anchor] = tomb
                    continue
                if accept == "remote":
                    merged_active[anchor] = deepcopy(head_block)
                    continue
                conflicts.append({
                    "anchorTag": anchor,
                    "local": {"deleted": True},
                    "remote": _block_signature(head_block),
                })
                merged_active[anchor] = deepcopy(head_block)
                continue
            if local_tomb.get("merged_into"):
                local_tomb = deepcopy(local_tomb)
                local_tomb["deleted_in_revision"] = pending_revision_id
                merged_tombs[anchor] = local_tomb
                # find target (earlier) survives; merged content already on target in local spec.
            else:
                local_tomb = deepcopy(local_tomb)
                local_tomb["deleted_in_revision"] = pending_revision_id
                merged_tombs[anchor] = local_tomb
            continue
        local_changed = _block_signature(local_block) != _block_signature(old_block)
        if head_changed and local_changed and _block_signature(head_block) != _block_signature(local_block):
            chosen = resolve_conflict(anchor, local_block, head_block)
            merged_active[anchor] = chosen
        elif local_changed:
            chosen = deepcopy(local_block)
            if anchor in merged_tombs:
                merged_tombs.pop(anchor, None)
            merged_active[anchor] = chosen
        else:
            merged_active[anchor] = deepcopy(head_block)

    # Local tombstones for blocks present in old base and head active.
    for anchor, local_tomb in local_tomb_map.items():
        if anchor in old_active and anchor in head_active and anchor not in merged_active and anchor not in merged_tombs:
            head_block = head_active[anchor]
            old_block = old_active[anchor]
            head_changed = _block_signature(head_block) != _block_signature(old_block)
            if head_changed:
                choice = conflicts_map.get(anchor)
                accept = choice.get("accept") if isinstance(choice, dict) else None
                if accept == "remote":
                    merged_active[anchor] = deepcopy(head_block)
                    continue
                if accept != "local":
                    conflicts.append({
                        "anchorTag": anchor,
                        "local": {"deleted": True},
                        "remote": _block_signature(head_block),
                    })
                    merged_active[anchor] = deepcopy(head_block)
                    continue
            tomb = deepcopy(local_tomb)
            tomb["deleted_in_revision"] = pending_revision_id
            merged_tombs[anchor] = tomb
            if tomb.get("merged_into"):
                target = tomb["merged_into"]
                # Ensure earlier target survives; content already merged in local target.
                if target in merged_active:
                    merged_active[target] = deepcopy(local_active.get(target, merged_active[target]))
                elif target in head_active:
                    merged_active[target] = deepcopy(local_active.get(target, head_active[target]))

    # Local tombstones/new blocks not in head active.
    for anchor, local_tomb in local_tomb_map.items():
        if anchor in merged_tombs or anchor in head_tomb_map:
            continue
        if anchor in old_tomb_ids:
            continue
        if anchor in head_active:
            continue
        tomb = deepcopy(local_tomb)
        tomb["deleted_in_revision"] = pending_revision_id
        merged_tombs[anchor] = tomb

    # Local active new blocks (splits) or blocks absent from head/old.
    for anchor in local_order:
        if anchor in merged_active or anchor in merged_tombs or anchor in head_tomb_map:
            continue
        block = local_active[anchor]
        if anchor in old_active:
            # Was in old base but removed from head (remote delete); conflict unless accept local.
            if anchor in head_tomb_map:
                choice = conflicts_map.get(anchor)
                accept = choice.get("accept") if isinstance(choice, dict) else None
                if accept == "local":
                    merged_active[anchor] = deepcopy(block)
                else:
                    conflicts.append({
                        "anchorTag": anchor,
                        "local": _block_signature(block),
                        "remote": {"deleted": True},
                    })
                continue
        if anchor in (known_anchors or []) or anchor in {b["id"] for b in head_tombs}:
            _fail("ANCHOR_REUSE", details={"anchorTag": anchor})
        if anchor in head_active:
            continue
        if not block.get("split_from"):
            # Local new block should have split_from by analyze.
            _fail("MALFORMED_REVISION_MARKUP", details={"reason": "new_block_without_split_from", "anchorTag": anchor})
        merged_active[anchor] = deepcopy(block)

    # Keep remote tombstones.
    for anchor, head_tomb in head_tomb_map.items():
        if anchor in merged_tombs:
            continue
        merged_tombs[anchor] = deepcopy(head_tomb)

    # If conflicts unresolved, return needs-resolution without mutations.
    if conflicts:
        return {
            "ok": False,
            "outcome": "SYNC_NEEDS_RESOLUTION",
            "code": "SYNC_NEEDS_RESOLUTION",
            "message": _DEFAULT_MESSAGES["SYNC_NEEDS_RESOLUTION"],
            "details": {"conflicts": conflicts},
            "conflicts": conflicts,
        }

    # Build merged order preserving head order, applying local reorder among common ids.
    head_common_local = [a for a in local_order if a in head_active and a in old_active]
    head_common = [a for a in head_order if a in old_active and a in local_active]
    order_ids: list[str] = []
    if head_common_local and head_common_local != head_common:
        for a in local_order:
            if a in merged_active and a not in order_ids:
                order_ids.append(a)
        for a in head_order:
            if a in merged_active and a not in order_ids:
                order_ids.append(a)
    else:
        for a in head_order:
            if a in merged_active and a not in order_ids:
                order_ids.append(a)
        for a in local_order:
            if a in merged_active and a not in order_ids:
                order_ids.append(a)
    for a in sorted(merged_active):
        if a not in order_ids:
            order_ids.append(a)

    final_active = [merged_active[a] for a in order_ids]
    tomb_list: list[dict[str, Any]] = []
    seen_tombs: set[str] = set()
    for anchor in head_order:
        if anchor in merged_tombs and anchor not in seen_tombs:
            tomb_list.append(merged_tombs[anchor])
            seen_tombs.add(anchor)
    for anchor in local_order:
        if anchor in merged_tombs and anchor not in seen_tombs:
            tomb_list.append(merged_tombs[anchor])
            seen_tombs.add(anchor)
    for anchor in sorted(merged_tombs):
        if anchor not in seen_tombs:
            tomb_list.append(merged_tombs[anchor])
            seen_tombs.add(anchor)
    final_blocks = final_active + tomb_list
    _recompute_numbering(final_blocks)
    _grounding_check(head_spec, final_blocks)

    merged_spec = deepcopy(head_spec)
    merged_spec["schema"] = "word-addin-spec-v1"
    merged_spec["blocks"] = final_blocks
    _validate_all_ref_numerals(head_spec, final_active)

    if _blocks_equal(head_spec, merged_spec):
        return {
            "ok": True,
            "content_changed": False,
            "no_content_change": True,
            "new_spec": head_spec,
            "ir_hash": canonical_ir_hash(head_spec),
            "anchor_events": [],
            "comments": local_result.get("comments", []),
            "changed_anchors": [],
            "claim_changed": False,
            "impacted_slots": [],
            "retained_slots": [],
            "rebased_ooxml": None,
            "conflicts": [],
        }

    # Synthesize tracked OOXML relative to head and validate it end-to-end.
    rebased_docx = _render_base_document(
        merged_spec,
        opaque_ids={b["id"]: f"rebase-{pending_revision_id[:8]}-{b['id']}" for b in final_blocks},
        author=user_id,
        diff_spec=head_spec,
    )
    synth_map: dict[str, Any] = {}
    merges_res: dict[str, Any] = {}
    splits_res: dict[str, Any] = {}
    for block in final_blocks:
        if block.get("tombstone") and block.get("merged_into"):
            merges_res[block["id"]] = {"into": block["merged_into"]}
        if not block.get("tombstone") and block.get("split_from"):
            splits_res[block["id"]] = {"splitFrom": block["split_from"]}
    if merges_res:
        synth_map["merges"] = merges_res
    if splits_res:
        synth_map["splits"] = splits_res
    validation = _analyze_sync(
        head_spec, rebased_docx,
        user_id=user_id, edit_mode=edit_mode, resolution_map=synth_map,
        pending_revision_id=pending_revision_id, known_anchors=known_anchors,
    )
    if not validation.get("content_changed"):
        _fail("MALFORMED_REVISION_MARKUP", details={"reason": "rebased_ooxml_no_change"})
    if not _blocks_equal(validation["new_spec"], merged_spec):
        _fail("MALFORMED_REVISION_MARKUP", details={"reason": "rebased_round_trip_mismatch"})

    claim_changed, _, impacted, retained = _compute_claim_delta(head_spec, final_blocks, edit_mode)
    changed_anchors = []
    for block in final_blocks:
        old_block = head_active.get(block["id"])
        if old_block is None:
            changed_anchors.append(block["id"])
        elif block.get("tombstone") or _block_signature(old_block) != _block_signature(block):
            changed_anchors.append(block["id"])
    for anchor in merged_tombs:
        if anchor not in changed_anchors:
            changed_anchors.append(anchor)
    return {
        "ok": True,
        "content_changed": True,
        "no_content_change": False,
        "new_spec": merged_spec,
        "ir_hash": canonical_ir_hash(merged_spec),
        "anchor_events": _anchor_events_for_spec(final_blocks, pending_revision_id),
        "comments": validation.get("comments", local_result.get("comments", [])),
        "changed_anchors": sorted(set(changed_anchors)),
        "claim_changed": claim_changed,
        "impacted_slots": impacted,
        "retained_slots": retained,
        "rebased_ooxml": rebased_docx,
        "conflicts": [],
    }


def rebase_sync(
    old_base_spec: dict[str, Any],
    head_spec: dict[str, Any],
    ooxml: bytes,
    *,
    user_id: str,
    edit_mode: str,
    resolution_map: dict[str, Any] | None = None,
    pending_revision_id: str,
    known_anchors: list[str] | None = None,
    head_revision_id: str,
) -> dict[str, Any]:
    try:
        return _rebase_sync(
            old_base_spec, head_spec, ooxml, user_id=user_id, edit_mode=edit_mode,
            resolution_map=resolution_map, pending_revision_id=pending_revision_id,
            known_anchors=known_anchors, head_revision_id=head_revision_id,
        )
    except SyncFailure as exc:
        return _failure_payload(exc)


def _blocks_equal(left: dict[str, Any], right: dict[str, Any]) -> bool:
    l_active = [b for b in left.get("blocks", []) if not b.get("tombstone")]
    r_active = [b for b in right.get("blocks", []) if not b.get("tombstone")]
    l_tomb = {b["id"]: (b.get("kind"), b.get("merged_into")) for b in left.get("blocks", []) if b.get("tombstone")}
    r_tomb = {b["id"]: (b.get("kind"), b.get("merged_into")) for b in right.get("blocks", []) if b.get("tombstone")}
    if l_tomb != r_tomb:
        return False
    if len(l_active) != len(r_active):
        return False
    for lb, rb in zip(l_active, r_active):
        if lb["id"] != rb["id"] or lb.get("kind") != rb.get("kind"):
            return False
        if lb.get("section") != rb.get("section"):
            return False
        if _block_signature(lb) != _block_signature(rb):
            return False
        if lb.get("split_from") != rb.get("split_from"):
            return False
        if (lb.get("grounding") or []) != (rb.get("grounding") or []):
            return False
        if lb.get("numbering") != rb.get("numbering"):
            return False
    return True


def parse_comments(ooxml: bytes, user_id: str = "comment-probe") -> dict[str, Any]:
    parts = read_ooxml(ooxml)
    parsed_doc = _parse_document_blocks(parts["document"], user_id)
    comments = _parse_comment_list(parts, parsed_doc["blocks"])
    return {"ok": True, "comments": comments}


def validate_round_trip(spec: dict[str, Any], *, user_id: str = "roundtrip") -> dict[str, Any]:
    opaque = {b["id"]: f"rt-{b['id']}" for b in spec.get("blocks", []) if not b.get("tombstone")}
    docx_bytes = render_working_copy(spec, opaque)
    try:
        result = analyze_sync(
            spec, docx_bytes, user_id=user_id, edit_mode="phase3", pending_revision_id="00000000-0000-0000-0000-000000000000",
            known_anchors=[b["id"] for b in spec.get("blocks", [])],
        )
    except SyncFailure as exc:
        return {"ok": False, "code": "ROUND_TRIP_MISMATCH", "details": _failure_payload(exc)}
    if not result.get("ok") or result.get("content_changed"):
        return {"ok": False, "code": "ROUND_TRIP_MISMATCH", "details": result}
    return {"ok": True, "round_trip": True, "blocks": len(spec.get("blocks", [])), "ir_hash": canonical_ir_hash(spec)}


# ---------------------------------------------------------------------------
# CLI protocol
# ---------------------------------------------------------------------------

def _failure_payload(exc: SyncFailure) -> dict[str, Any]:
    return {
        "ok": False,
        "outcome": exc.outcome,
        "code": exc.code,
        "message": exc.message,
        "details": exc.details,
        "http_status": exc.http_status,
    }


def _dispatch(request: dict[str, Any]) -> dict[str, Any]:
    action = request.get("action")
    try:
        if action == "render_working_copy":
            spec = request["spec"]
            opaque = request.get("opaque_ids") or {}
            comments = request.get("comments") or []
            docx_bytes = render_working_copy(spec, opaque, comments)
            return {
                "ok": True,
                "docx_base64": base64.b64encode(docx_bytes).decode("ascii"),
                "sha256": hashlib.sha256(docx_bytes).hexdigest(),
                "ir_hash": canonical_ir_hash(spec),
            }
        if action == "analyze_sync":
            ooxml = base64.b64decode(request["ooxml_base64"], validate=True)
            result = analyze_sync(
                request["base_spec"], ooxml,
                user_id=request["user_id"],
                edit_mode=request.get("edit_mode", "phase2"),
                resolution_map=request.get("resolution_map") or {},
                pending_revision_id=request.get("pending_revision_id") or "",
                known_anchors=request.get("known_anchors") or [],
            )
            return result
        if action == "rebase_sync":
            ooxml = base64.b64decode(request["ooxml_base64"], validate=True)
            result = rebase_sync(
                request["old_base_spec"], request["head_spec"], ooxml,
                user_id=request["user_id"],
                edit_mode=request.get("edit_mode", "phase3"),
                resolution_map=request.get("resolution_map") or {},
                pending_revision_id=request.get("pending_revision_id") or "",
                known_anchors=request.get("known_anchors") or [],
                head_revision_id=request.get("head_revision_id") or "",
            )
            if result.get("rebased_ooxml"):
                result["rebased_ooxml_base64"] = base64.b64encode(result.pop("rebased_ooxml")).decode("ascii")
            return result
        if action == "parse_comments":
            ooxml = base64.b64decode(request["ooxml_base64"], validate=True)
            return parse_comments(ooxml, request.get("user_id", "comment-probe"))
        if action == "validate_round_trip":
            return validate_round_trip(request["spec"], user_id=request.get("user_id", "roundtrip"))
        raise SyncFailure("MALFORMED_REVISION_MARKUP", {"reason": "unknown_action"})
    except SyncFailure as exc:
        return _failure_payload(exc)
    except (KeyError, ValueError, TypeError) as exc:
        return _failure_payload(SyncFailure("MALFORMED_REVISION_MARKUP", {"reason": "invalid_request"}))


def main() -> int:
    try:
        raw = sys.stdin.buffer.read()
        request = json.loads(raw.decode("utf-8"))
        response = _dispatch(request)
    except Exception:  # noqa: BLE001 - never leak raw exception content to stderr
        response = {
            "ok": False,
            "outcome": "SYNC_REJECTED",
            "code": "MALFORMED_REVISION_MARKUP",
            "message": _DEFAULT_MESSAGES["MALFORMED_REVISION_MARKUP"],
            "details": {"reason": "engine_failure"},
            "http_status": 422,
        }
    sys.stdout.write(json.dumps(response, ensure_ascii=False))
    sys.stdout.flush()
    return 0 if response.get("ok") else 1


if __name__ == "__main__":
    raise SystemExit(main())
