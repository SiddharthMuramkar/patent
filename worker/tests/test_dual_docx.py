"""Adversarial tests for Dual-DOCX rendering, sanitizer, Parity Oracle and preflight."""

from __future__ import annotations

import io
import json
import re
import shutil
import struct
import subprocess
import tempfile
import unittest
import zipfile
from pathlib import Path

from docx import Document
from lxml import etree

from patent_worker import dual_docx as dd


def sample_ir(**overrides):
    payload = {
        "title": "Imaginary tabletop moon sorter",
        "abstract": "An imaginary tray catches felt pieces and stops them at a cushioned edge.",
        "sections": [
            {
                "id": "SEC.BACKGROUND",
                "heading": "Background",
                "kind": "background",
                "paragraphs": [
                    {"id": "P.0001", "text": "A toy ramp feeds a felt piece into a tray (102)."},
                ],
            },
            {
                "id": "SEC.DETAILS",
                "heading": "Detailed Description",
                "kind": "details",
                "paragraphs": [
                    {"id": "P.0002", "text": "The tray edge includes a felt stop (104)."},
                    {"id": "P.0003", "text": "A curved catch wall (106) guides each piece."},
                ],
            },
        ],
        "claims": [
            {
                "id": "CL.1",
                "number": 1,
                "text": "A toy with a striped ramp.",
                "elements": [{"id": "C1.E1", "text": "a striped ramp"}],
            },
            {
                "id": "CL.2",
                "number": 2,
                "text": "The toy of claim 1 with a felt stop.",
                "elements": [{"id": "C2.E1", "text": "a felt stop"}],
                "parent_nums": [1],
            },
        ],
        "equations": [{"id": "EQ.1", "text": "F = m a", "paragraph_id": "P.0002"}],
        "drawings": [{"id": "D1", "label": "Figure 1", "description": "Ramp and tray."}],
        "findings": [
            {
                "id": "F.1",
                "target_id": "P.0002",
                "code": "MISSING_SUPPORT",
                "message": "Add support for the felt stop.",
            }
        ],
        "references": [
            {"term": "tray", "numeral": 102},
            {"term": "felt stop", "numeral": 104},
            {"term": "catch wall", "numeral": 106},
        ],
        "applicant": {"name": "Synthetic Applicant", "nationality": "IN", "address": "1 Example Road"},
    }
    payload.update(overrides)
    return payload


def part_names(data: bytes) -> list[str]:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return sorted(archive.namelist())


def read_part(data: bytes, name: str) -> bytes:
    with zipfile.ZipFile(io.BytesIO(data)) as archive:
        return archive.read(name)


def write_parts(parts: dict[str, bytes]) -> bytes:
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", compression=zipfile.ZIP_DEFLATED) as archive:
        for name in sorted(parts):
            info = zipfile.ZipInfo(name, date_time=(1980, 1, 1, 0, 0, 0))
            archive.writestr(info, parts[name])
    return out.getvalue()


def make_tiff(
    width: int,
    height: int,
    *,
    pages: int = 1,
    dpi: int = 300,
    bits: int = 1,
    compression: int = 4,
    strip_bytes: int = 16,
) -> bytes:
    """Build a deterministic little-endian bitonal TIFF for policy tests."""
    buffer = bytearray(b"II" + struct.pack("<H", 42) + struct.pack("<I", 8))
    ifd_offsets: list[int] = []
    for _ in range(pages):
        ifd_offset = len(buffer)
        ifd_offsets.append(ifd_offset)
        entries: list[tuple[int, int, int, bytes]] = []
        data_offsets: list[int] = []

        def add_entry(tag: int, typ: int, count: int, payload: bytes) -> None:
            entries.append((tag, typ, count, payload))

        add_entry(256, 4, 1, struct.pack("<I", width))
        add_entry(257, 4, 1, struct.pack("<I", height))
        add_entry(258, 3, 1, struct.pack("<H", bits) + b"\x00\x00")
        add_entry(259, 3, 1, struct.pack("<H", compression) + b"\x00\x00")
        add_entry(262, 3, 1, struct.pack("<H", 0) + b"\x00\x00")
        add_entry(277, 3, 1, struct.pack("<H", 1) + b"\x00\x00")
        add_entry(278, 4, 1, struct.pack("<I", height))
        # We will fill strip offset after entry table layout; use placeholder extra value area.
        # Reserve extra data region after the IFD.
        extra_offset = ifd_offset + 2 + 12 * 12 + 4
        strip_data_offset = extra_offset + 32
        add_entry(273, 4, 1, struct.pack("<I", strip_data_offset))
        add_entry(279, 4, 1, struct.pack("<I", strip_bytes))
        # 282 and 283 rationals stored in extra data area (offsets extra_offset + 0 / 8)
        add_entry(282, 5, 1, struct.pack("<I", extra_offset))
        add_entry(283, 5, 1, struct.pack("<I", extra_offset + 8))
        add_entry(296, 3, 1, struct.pack("<H", 2) + b"\x00\x00")
        assert len(entries) == 12
        # Sort tags ascending.
        entries.sort(key=lambda item: item[0])
        buffer += struct.pack("<H", len(entries))
        for tag, typ, count, payload in entries:
            buffer += struct.pack("<HHI", tag, typ, count) + payload
        next_offset = len(buffer)
        buffer += struct.pack("<I", 0)
        # Extra data: rationals 300/1 each + reserved + strip bytes.
        buffer += struct.pack("<II", dpi, 1) + struct.pack("<II", dpi, 1) + b"\x00" * 16
        buffer += b"\xAA" * strip_bytes
        assert len(buffer) >= next_offset
    # Patch first IFD's next pointer isn't needed for single page; for multipage write chain.
    if pages > 1:
        # Rebuild sequentially by linking next offsets: simpler approach - build pages separately
        # and link at known ifd_offsets positions (the next pointer is right after entries).
        for index in range(pages - 1):
            ifd = ifd_offsets[index]
            entry_count = struct.unpack("<H", buffer[ifd:ifd + 2])[0]
            next_pos = ifd + 2 + 12 * entry_count
            struct.pack_into("<I", buffer, next_pos, ifd_offsets[index + 1])
    return bytes(buffer)


class DualDocxTests(unittest.TestCase):
    def test_revision_one_render_is_clean_deterministic_and_offline(self):
        ir = dd.CanonicalIR.model_validate(sample_ir())
        first = dd.render_dual_docx(ir, "US")
        second = dd.render_dual_docx(ir, "US")
        self.assertFalse(first.blocked, first.findings)
        self.assertTrue(first.parity.passed)
        self.assertEqual(first.redline, second.redline)
        self.assertEqual(first.filing_clean, second.filing_clean)
        # Revision 1 redline has zero tracked insertions/deletions.
        root = dd._document_xml(first.redline)
        self.assertEqual(root.xpath("//*[local-name()='ins']"), [])
        self.assertEqual(root.xpath("//*[local-name()='del']"), [])
        self.assertEqual(root.xpath("//*[local-name()='moveFrom']"), [])
        self.assertEqual(root.xpath("//*[local-name()='moveTo']"), [])

    def test_redline_has_stable_id_controls_comments_watermark_and_traceability(self):
        ir = dd.CanonicalIR.model_validate(sample_ir())
        result = dd.render_dual_docx(ir, "US")
        self.assertFalse(result.blocked)
        redline_parts = dd._read_parts(result.redline)
        self.assertIn("word/comments.xml", redline_parts)
        comments = redline_parts["word/comments.xml"].decode("utf-8")
        self.assertIn("F.1", comments)
        self.assertIn("MISSING_SUPPORT", comments)
        self.assertIn("target=P.0002", comments)
        self.assertIn("REVIEW — NOT FOR FILING", redline_parts["word/header1.xml"].decode("utf-8"))
        document_xml = redline_parts["word/document.xml"].decode("utf-8")
        self.assertIn("Traceability Appendix", document_xml)
        self.assertIn("P.0002 | paragraph", document_xml)
        self.assertIn("FINDING F.1", document_xml)
        root = dd._document_xml(result.redline)
        tags = [tag.get(dd._w("val")) for tag in root.xpath("//*[local-name()='tag']")]
        for stable_id in ("TITLE", "SEC.BACKGROUND", "P.0001", "SEC.DETAILS", "P.0002", "CL.1", "CL.2", "ABSTRACT"):
            self.assertIn(stable_id, tags)
        # Filing Clean strips all review framing.
        dd.assert_sanitized(result.filing_clean)
        clean_parts = dd._read_parts(result.filing_clean)
        self.assertNotIn("word/comments.xml", clean_parts)
        self.assertNotIn("word/header1.xml", clean_parts)
        self.assertNotIn("Traceability Appendix", clean_parts["word/document.xml"].decode("utf-8"))
        self.assertNotIn("REVIEW — NOT FOR FILING", "\n".join(v.decode("utf-8", "ignore") for v in clean_parts.values()))

    def test_revision_two_anchors_word_diffs_to_stable_ids_without_false_moves(self):
        parent = sample_ir()
        child = json.loads(json.dumps(parent))
        child["revision"] = 2
        child["sections"][1]["paragraphs"][0]["text"] = (
            "The tray edge includes a cushioned felt stop (104) and a lip."
        )
        child["sections"][1]["paragraphs"].append(
            {"id": "P.0004", "text": "A curved catch wall (106) guides each piece."}
        )
        child["findings"] = [
            {"id": "F.2", "target_id": "P.0002", "code": "SCOPE_NOTE", "message": "Clarify lip."}
        ]
        result = dd.render_dual_docx(child, "US", parent=parent)
        self.assertFalse(result.blocked, result.findings)
        self.assertTrue(result.parity.passed)
        redline_root = dd._document_xml(result.redline)
        ins = redline_root.xpath("//*[local-name()='ins']")
        deleted = redline_root.xpath("//*[local-name()='del']")
        self.assertTrue(ins)
        self.assertTrue(deleted)
        for element in ins + deleted:
            self.assertEqual(element.get(dd._w("author")), "Patent Studio")
            self.assertEqual(element.get(dd._w("date")), "2026-01-01T00:00:00Z")
        self.assertEqual(redline_root.xpath("//*[local-name()='moveFrom']"), [])
        self.assertEqual(redline_root.xpath("//*[local-name()='moveTo']"), [])
        # Unchanged paragraph P.0001 has no revision markup inside its content control.
        sdts = redline_root.xpath("//*[local-name()='sdt']")
        by_tag = {}
        for sdt in sdts:
            tag = sdt.xpath(".//*[local-name()='tag']")[0].get(dd._w("val"))
            by_tag[tag] = sdt
        self.assertEqual(by_tag["P.0001"].xpath(".//*[local-name()='ins' or local-name()='del']"), [])
        self.assertTrue(by_tag["P.0002"].xpath(".//*[local-name()='ins' or local-name()='del']"))
        self.assertTrue(by_tag["P.0004"].xpath(".//*[local-name()='ins']"))
        # Claim numbering unchanged and never renumbered by diffing.
        self.assertIn("1. A toy with a striped ramp.", dd.accept_revisions_plain_text(result.redline).decode())
        self.assertIn("2. The toy of claim 1 with a felt stop.", dd.accept_revisions_plain_text(result.redline).decode())
        comments = dd._read_parts(result.redline)["word/comments.xml"].decode("utf-8")
        self.assertIn("SCOPE_NOTE", comments)

    def test_revision_two_removed_paragraph_is_explicit_deletion(self):
        parent = sample_ir()
        child = json.loads(json.dumps(parent))
        child["revision"] = 2
        child["sections"][1]["paragraphs"] = [p for p in child["sections"][1]["paragraphs"] if p["id"] != "P.0003"]
        child["findings"] = []
        result = dd.render_dual_docx(child, "US", parent=parent)
        self.assertFalse(result.blocked, result.findings)
        root = dd._document_xml(result.redline)
        deleted_text = "".join(
            el.text or "" for el in root.xpath("//*[local-name()='delText']")
        )
        self.assertIn("A curved catch wall", deleted_text)
        self.assertTrue(result.parity.passed)

    def test_us_adapter_rules(self):
        ir = dd.CanonicalIR.model_validate(sample_ir())
        result = dd.render_dual_docx(ir, "US")
        self.assertFalse(result.blocked, result.findings)
        clean = result.filing_clean
        self.assertEqual(dd.validate_filing_clean(clean, ir, "US"), [])
        parts = dd._read_parts(clean)
        root = dd._document_xml(clean)
        sect = dd._sections(clean)[0]
        pg_sz = sect.find(dd._w("pgSz"))
        pg_mar = sect.find(dd._w("pgMar"))
        self.assertEqual((int(pg_sz.get(dd._w("w"))), int(pg_sz.get(dd._w("h")))), (12240, 15840))
        self.assertEqual(pg_sz.get(dd._w("orient")), None)
        self.assertGreaterEqual(int(pg_mar.get(dd._w("top"))), 1134)
        self.assertGreaterEqual(int(pg_mar.get(dd._w("bottom"))), 1134)
        self.assertGreaterEqual(int(pg_mar.get(dd._w("right"))), 1134)
        self.assertGreaterEqual(int(pg_mar.get(dd._w("left"))), 1417)
        self.assertIsNone(sect.find(dd._w("lnNumType")))
        # Approved literal fonts, no theme attrs.
        for el in root.iter():
            if dd._local(el) == "rFonts":
                for attr in el.attrib:
                    self.assertFalse(etree.QName(attr).localname.endswith("Theme"))
        fonts = set(dd._fonts_in_document(clean))
        self.assertTrue(fonts <= set(dd.APPROVED_FONTS) | {dd.MATH_FONT})
        # OMML with Cambria Math.
        omath = root.xpath("//*[local-name()='oMath']", namespaces={"m": dd.M_NS})
        self.assertTrue(omath)
        math_fonts = omath[0].xpath(".//*[local-name()='rFonts']")
        self.assertTrue(any(el.get(dd._w("ascii")) == "Cambria Math" for el in math_fonts))
        # [0001] sequential paragraph numbering and no watermark.
        text = dd._all_text(root)
        self.assertIn("[0001] A toy ramp feeds", text)
        self.assertIn("[0002] The tray edge includes", text)
        self.assertIn("[0003] A curved catch wall", text)
        self.assertNotIn("REVIEW — NOT FOR FILING", text)
        self.assertNotIn("I/We Claim", text)
        self.assertNotIn("Signature:", text)
        self.assertRegex(parts["[Content_Types].xml"].decode(), r"document\.main\+xml")
        self.assertNotIn("customXml", " ".join(parts))
        self.assertNotIn("vbaProject", " ".join(parts))
        dd.assert_sanitized(clean)

    def test_india_form_2_adapter_rules(self):
        ir = dd.CanonicalIR.model_validate(sample_ir())
        result = dd.render_dual_docx(ir, "IN")
        self.assertFalse(result.blocked, result.findings)
        clean = result.filing_clean
        self.assertEqual(dd.validate_filing_clean(clean, ir, "IN"), [])
        parts = dd._read_parts(clean)
        root = dd._document_xml(clean)
        sections = dd._sections(clean)
        first = sections[0]
        pg_sz = first.find(dd._w("pgSz"))
        pg_mar = first.find(dd._w("pgMar"))
        self.assertEqual((int(pg_sz.get(dd._w("w"))), int(pg_sz.get(dd._w("h")))), (11906, 16838))
        self.assertGreaterEqual(int(pg_mar.get(dd._w("top"))), 2268)
        self.assertGreaterEqual(int(pg_mar.get(dd._w("left"))), 2268)
        self.assertGreaterEqual(int(pg_mar.get(dd._w("bottom"))), 1701)
        self.assertGreaterEqual(int(pg_mar.get(dd._w("right"))), 1701)
        self.assertTrue(all(section.find(dd._w("lnNumType")) is not None for section in sections))
        for section in sections:
            self.assertEqual(section.find(dd._w("lnNumType")).get(dd._w("countBy")), "5")
        # Font height >= 0.28 cm (12pt = 24 half-points) and 1.5 line spacing.
        sizes = [int(el.get(dd._w("val"))) for el in root.iter(dd._w("sz"))]
        self.assertTrue(sizes)
        self.assertGreaterEqual(min(sizes), 16)
        spacing_lines = [el.get(dd._w("line")) for el in root.iter(dd._w("spacing"))]
        self.assertIn("360", spacing_lines)
        # Bottom-centered static page numbers (no dynamic fields anywhere).
        footers = sorted(name for name in parts if re.match(r"word/footer\d+\.xml$", name))
        self.assertGreaterEqual(len(footers), 3)
        numbers = []
        for name in footers:
            froot = dd._parse_xml(parts[name])
            self.assertEqual(froot.xpath("//*[local-name()='fldChar' or local-name()='fldSimple' or local-name()='instrText']"), [])
            for paragraph in froot.iter(dd._w("p")):
                jc = paragraph.find(f"{dd._w('pPr')}/{dd._w('jc')}")
                text = "".join(t.text or "" for t in paragraph.iter() if dd._local(t) == "t")
                self.assertEqual(jc.get(dd._w("val")), "center")
                numbers.append(int(text))
        self.assertEqual(numbers, list(range(1, len(numbers) + 1)))
        # Title/abstract limits and parenthesized refs in body.
        text = dd._all_text(root)
        self.assertIn("tray (102)", text)
        self.assertIn("felt stop (104)", text)
        self.assertIn("catch wall (106)", text)
        # Fresh-page I/We Claim + blank signature block, no auto S-signature.
        all_text = dd._all_xml_text(clean)
        self.assertIn("FORM 2", all_text)
        self.assertIn("I/We Claim", all_text)
        self.assertIn("Dated this", all_text)
        self.assertIn("Signature: ____________________________________________", all_text)
        self.assertNotIn("Name of applicant / authorised patent agent: " + "_" * 5 + "S", all_text)
        self.assertIsNone(re.search(r"(?<!\w)/[A-Za-z][A-Za-z0-9 .,'-]{1,60}/(?!\w)", all_text))
        # No dynamic fields/watermark/comments/revisions in the sanitized package.
        dd.assert_sanitized(clean)
        self.assertNotIn("word/comments.xml", parts)
        self.assertNotIn("REVIEW — NOT FOR FILING", json.dumps({k: v.decode("utf-8", "ignore") for k, v in parts.items()}))
        # I/We Claim must be on a fresh page (find section break before it).
        paragraphs = list(root.iter(dd._w("p")))
        iwe_index = next(
            i for i, p in enumerate(paragraphs)
            if "".join(t.text or "" for t in p.iter() if dd._local(t) == "t").strip() == "I/We Claim"
        )
        self.assertGreater(iwe_index, 0)
        # There is a section break paragraph before the I/We Claim paragraph.
        self.assertTrue(
            any(
                p.find(f"{dd._w('pPr')}/{dd._w('sectPr')}") is not None
                for p in paragraphs[:iwe_index]
            )
        )

    def test_india_format_violations_hard_block_without_truncation(self):
        ir = sample_ir(
            title=" ".join(["word"] * 16),
            abstract=" ".join(["abstract"] * 151),
        )
        result = dd.render_dual_docx(ir, "IN")
        self.assertTrue(result.blocked)
        self.assertIsNone(result.redline)
        self.assertIsNone(result.filing_clean)
        codes = {finding["ruleId"] for finding in result.findings}
        self.assertIn("IN_TITLE_WORDS", codes)
        self.assertIn("IN_ABSTRACT_WORDS", codes)
        self.assertTrue(all(f["code"] == "FORMAT_VIOLATION" for f in result.findings))
        # No auto truncation: original IR is unchanged and still over limit.
        self.assertEqual(len(ir["title"].split()), 16)
        self.assertEqual(len(ir["abstract"].split()), 151)

        bare = sample_ir()
        bare["sections"][1]["paragraphs"][0]["text"] = "The tray edge includes a felt stop 104."
        result = dd.render_dual_docx(bare, "IN")
        self.assertTrue(result.blocked)
        self.assertTrue(any(f["ruleId"] == "IN_REFERENCE_NUMERAL" for f in result.findings))

    def test_parity_oracle_detects_mismatch_and_blocks_both(self):
        ir = dd.CanonicalIR.model_validate(sample_ir())
        result = dd.render_dual_docx(ir, "US")
        self.assertTrue(result.parity.passed)
        parts = dd._read_parts(result.filing_clean)
        tampered = parts["word/document.xml"].replace(
            b"A toy ramp feeds a felt piece into a tray (102).",
            b"A toy ramp feeds a real felt piece into a tray (102).",
        )
        self.assertNotEqual(tampered, parts["word/document.xml"])
        parts["word/document.xml"] = tampered
        tampered_clean = write_parts(parts)
        parity = dd.check_parity(result.redline, tampered_clean, "US")
        self.assertFalse(parity.passed)
        self.assertTrue(parity.redline_blocked)
        self.assertTrue(parity.clean_blocked)
        self.assertEqual(parity.reason, "parity_text_mismatch")
        with self.assertRaises(dd.ParityMismatchError) as caught:
            dd.enforce_parity(result.redline, tampered_clean, "US")
        self.assertTrue(caught.exception.result.redline_blocked)
        self.assertTrue(caught.exception.result.clean_blocked)
        # Prove the render gate blocks both documents when parity fails.
        original = dd.check_parity
        dd.check_parity = lambda redline, clean, jurisdiction: dd.ParityResult(False, True, True, "0", "1", "parity_text_mismatch")
        try:
            blocked = dd.render_dual_docx(ir, "US")
        finally:
            dd.check_parity = original
        self.assertTrue(blocked.blocked)
        self.assertIsNone(blocked.redline)
        self.assertIsNone(blocked.filing_clean)
        self.assertEqual(blocked.findings[0]["code"], "PARITY_MISMATCH")

    def test_sanitizer_strips_adversarial_ooxml_traps(self):
        ir = dd.CanonicalIR.model_validate(sample_ir())
        base = dd.render_dual_docx(ir, "US").filing_clean
        parts = dd._read_parts(base)
        xml = parts["word/document.xml"].decode("utf-8")
        # Inject sdt around a new visible paragraph with a stable tag.
        sdt_paragraph = (
            '<w:sdt><w:sdtPr><w:tag w:val="TRAP.SDT"/></w:sdtPr><w:sdtContent>'
            "<w:p><w:r><w:t>Content Control Visible Trap</w:t></w:r></w:p>"
            "</w:sdtContent></w:sdt>"
        )
        injected = (
            "<w:p><w:r><w:t>Inserted Trap Text</w:t></w:r></w:p>"
            "<w:p><w:ins w:id=\"91\" w:author=\"Trap\" w:date=\"2026-01-01T00:00:00Z\">"
            "<w:r><w:t>Tracked Insertion Trap</w:t></w:r></w:ins></w:p>"
            "<w:p><w:del w:id=\"92\" w:author=\"Trap\" w:date=\"2026-01-01T00:00:00Z\">"
            "<w:r><w:delText>Tracked Deletion Trap</w:delText></w:r></w:del></w:p>"
            "<w:p><w:commentRangeStart w:id=\"1\"/><w:r><w:t>Comment anchor</w:t></w:r>"
            "<w:commentRangeEnd w:id=\"1\"/><w:r><w:commentReference w:id=\"1\"/></w:r></w:p>"
            "<w:p><w:r><w:rPr><w:vanish/></w:rPr><w:t>Hidden Text Trap</w:t></w:r></w:p>"
            "<w:p><w:bookmarkStart w:id=\"7\" w:name=\"TRAP_BOOKMARK\"/>"
            "<w:fldSimple w:instr=\" PAGE \"><w:r><w:t>1</w:t></w:r></w:fldSimple>"
            "<w:fldChar w:fldCharType=\"begin\"/><w:instrText> MERGEFIELD rubric </w:instrText>"
            "<w:bookmarkEnd w:id=\"7\"/></w:p>"
            "<w:p><w:r><w:pict><v:shape xmlns:v=\"urn:schemas-microsoft-com:vml\" "
            "id=\"PowerPlusWaterMarkObject9\"><v:textpath string=\"REVIEW — NOT FOR FILING\"/></v:shape></w:pict></w:r></w:p>"
            "<w:p><w:r><w:t>findingmetadata rubricmetadata canary</w:t></w:r></w:p>"
        )
        injected = injected.replace("<w:p>", f'<w:p xmlns:w="{dd.W_NS}">')
        xml = xml.replace("</w:body>", sdt_paragraph + injected + "</w:body>")
        xml = xml.replace("<w:rFonts", '<w:rFonts w:asciiTheme="minorHAnsi" w:hAnsiTheme="majorHAnsi"', 1)
        parts["word/document.xml"] = xml.encode("utf-8")
        # Comments part loaded via python-docx comment machinery to include rels/content types.
        doc = Document(io.BytesIO(base))
        paragraph = doc.add_paragraph("Comment Setup")
        doc.add_comment(paragraph.runs[0], text="findingmetadata canary", author="Trap")
        buf = io.BytesIO()
        doc.save(buf)
        comment_parts = dd._read_parts(buf.getvalue())
        for name in comment_parts:
            if name not in parts or name in ("word/document.xml", "[Content_Types].xml", "word/_rels/document.xml.rels"):
                if name == "word/document.xml":
                    # keep injected document.xml, but merge relationship id for comments
                    continue
                parts[name] = comment_parts[name]
        # Add comment relationship and content-type override explicitly.
        rels = dd._parse_xml(parts["word/_rels/document.xml.rels"])
        rel = etree.SubElement(rels, "{http://schemas.openxmlformats.org/package/2006/relationships}Relationship")
        rel.set("Id", "rIdTrapComment")
        rel.set("Type", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments")
        rel.set("Target", "comments.xml")
        parts["word/_rels/document.xml.rels"] = dd._serialize_xml(rels)
        ct = dd._parse_xml(parts["[Content_Types].xml"])
        override = etree.SubElement(ct, "{http://schemas.openxmlformats.org/package/2006/content-types}Override")
        override.set("PartName", "/word/comments.xml")
        override.set("ContentType", "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml")
        parts["[Content_Types].xml"] = dd._serialize_xml(ct)
        # Custom XML part + relationship + content type.
        parts["customXml/item1.xml"] = b"<root><findingmetadata>rubricmetadata</findingmetadata></root>"
        parts["customXml/itemProps1.xml"] = b"<props/>"
        ct = dd._parse_xml(parts["[Content_Types].xml"])
        for part_name, ctype in (
            ("/customXml/item1.xml", "application/xml"),
            ("/customXml/itemProps1.xml", "application/vnd.openxmlformats-officedocument.customXmlProperties+xml"),
        ):
            el = etree.SubElement(ct, "{http://schemas.openxmlformats.org/package/2006/content-types}Override")
            el.set("PartName", part_name)
            el.set("ContentType", ctype)
        parts["[Content_Types].xml"] = dd._serialize_xml(ct)
        # Macro binary and macro-enabled main document content type.
        parts["word/vbaProject.bin"] = b"\xD0\xCF\x11\xE0macro-canary"
        ct = dd._parse_xml(parts["[Content_Types].xml"])
        for el in ct:
            if el.get("PartName") == "/word/document.xml":
                el.set("ContentType", "application/vnd.ms-word.document.macroEnabled.main+xml")
            if el.get("PartName") == "/word/vbaProject.bin":
                ct.remove(el)
                break
        else:
            macro_override = etree.SubElement(ct, "{http://schemas.openxmlformats.org/package/2006/content-types}Override")
            macro_override.set("PartName", "/word/vbaProject.bin")
            macro_override.set("ContentType", "application/vnd.ms-office.vbaProject")
        parts["[Content_Types].xml"] = dd._serialize_xml(ct)
        # custom docProps metadata containing rubric/finding canaries.
        parts["docProps/custom.xml"] = b"<Properties><property><vt:lpwstr>rubricmetadata findingmetadata</vt:lpwstr></property></Properties>"
        # Theme font trap.
        if "word/theme/theme1.xml" in parts:
            theme = dd._parse_xml(parts["word/theme/theme1.xml"])
            for el in theme.iter():
                if el.get("typeface") is not None:
                    el.set("typeface", "Comic Sans MS")
            parts["word/theme/theme1.xml"] = dd._serialize_xml(theme)
        trap = write_parts(parts)

        cleaned = dd.sanitize_docx(trap)
        self.assertEqual(dd.sanitized_violations(cleaned), [])
        # Idempotent and deterministic.
        self.assertEqual(cleaned, dd.sanitize_docx(cleaned))
        self.assertEqual(cleaned, dd.sanitize_docx(trap))
        names = part_names(cleaned)
        self.assertFalse(any("customXml" in name or "vba" in name or "comments" in name for name in names))
        self.assertNotIn("docProps/custom.xml", names)
        self.assertNotIn("docProps/app.xml", names)
        cleaned_parts = dd._read_parts(cleaned)
        blob = "\n".join(v.decode("utf-8", "ignore") for v in cleaned_parts.values())
        for forbidden in (
            "REVIEW — NOT FOR FILING",
            "Hidden Text Trap",
            "Tracked Deletion Trap",
            "rubricmetadata",
            "findingmetadata",
            "MERGEFIELD",
            "TRAP_BOOKMARK",
            "Comic Sans MS",
            "macro-canary",
        ):
            self.assertNotIn(forbidden, blob)
        # Accepted/visible text is preserved.
        self.assertIn("Content Control Visible Trap", blob)
        self.assertIn("Tracked Insertion Trap", blob)
        root = dd._document_xml(cleaned)
        self.assertEqual(root.xpath("//*[local-name()='sdt']"), [])
        self.assertEqual(root.xpath("//*[local-name()='ins']"), [])
        self.assertEqual(root.xpath("//*[local-name()='del']"), [])
        self.assertEqual(root.xpath("//*[local-name()='fldSimple' or local-name()='fldChar' or local-name()='instrText']"), [])
        self.assertEqual(root.xpath("//*[local-name()='bookmarkStart' or local-name()='bookmarkEnd']"), [])
        self.assertIn("document.main+xml", cleaned_parts["[Content_Types].xml"].decode())
        self.assertIn("Times New Roman", cleaned_parts["word/theme/theme1.xml"].decode())
        self.assertNotIn("asciiTheme", cleaned_parts["word/document.xml"].decode())
        # Sanitized package still opens in python-docx.
        Document(io.BytesIO(cleaned))

    def test_preflight_structural_and_injected_300dpi_tiff_policy(self):
        ir = dd.CanonicalIR.model_validate(sample_ir())
        result = dd.render_dual_docx(ir, "IN")
        clean = result.filing_clean
        # Injected converter: valid A4 300-DPI bitonal TIFF passes.
        tiff = make_tiff(2480, 3508, dpi=300, bits=1, compression=4)
        passed = dd.preflight_docx(
            clean,
            page_format="A4",
            converter=lambda docx_bytes, page_format: ([tiff], 1),
        )
        self.assertEqual(passed.status, "passed", passed.violations)
        self.assertTrue(passed.structural_ok)
        self.assertTrue(passed.renderer_available)
        self.assertEqual(passed.tiff_pages, 1)
        # Wrong DPI / wrong dimensions / blank / page parity fail the policy.
        bad_dpi = make_tiff(2480, 3508, dpi=150)
        failed = dd.preflight_docx(
            clean, page_format="A4", converter=lambda docx_bytes, page_format: ([bad_dpi], 1)
        )
        self.assertEqual(failed.status, "failed")
        self.assertTrue(any("TIFF_DPI" in v for v in failed.violations))
        wrong_size = make_tiff(2550, 3300, dpi=300)
        failed_size = dd.preflight_docx(
            clean, page_format="A4", converter=lambda docx_bytes, page_format: ([wrong_size], 1)
        )
        self.assertTrue(any("TIFF_DIMENSIONS" in v for v in failed_size.violations))
        failed_count = dd.preflight_docx(
            clean, page_format="A4", converter=lambda docx_bytes, page_format: ([tiff], 2)
        )
        self.assertTrue(any("PAGE_COUNT_MISMATCH" in v for v in failed_count.violations))
        # Missing renderer is reported honestly while structural checks still run.
        previous = (dd.find_libreoffice, dd.find_rasterizer)
        dd.find_libreoffice = lambda: None
        dd.find_rasterizer = lambda: None
        try:
            unavailable = dd.preflight_docx(clean, page_format="A4")
        finally:
            dd.find_libreoffice, dd.find_rasterizer = previous
        self.assertEqual(unavailable.status, "renderer_unavailable")
        self.assertTrue(unavailable.structural_ok)
        self.assertIn("not installed", unavailable.availability_note or "")
        with self.assertRaises(dd.PreflightUnavailable):
            dd.find_libreoffice = lambda: None
            dd.find_rasterizer = lambda: None
            try:
                dd.preflight_docx(clean, page_format="A4", require_renderer=True)
            finally:
                dd.find_libreoffice, dd.find_rasterizer = previous
        # Structural failure is never hidden.
        structurally_bad = dd.preflight_docx(b"not a docx", page_format="A4")
        self.assertEqual(structurally_bad.status, "failed")
        self.assertFalse(structurally_bad.structural_ok)

    def test_real_local_toolchain_preflight_availability_is_documented(self):
        ir = dd.CanonicalIR.model_validate(sample_ir())
        result = dd.render_dual_docx(ir, "US")
        clean = result.filing_clean
        libreoffice = dd.find_libreoffice()
        rasterizer = dd.find_rasterizer()
        if libreoffice and rasterizer:
            real = dd.preflight_docx(clean, page_format="Letter")
            self.assertEqual(real.status, "passed", real.violations)
            self.assertTrue(real.renderer_available)
            self.assertGreaterEqual(real.tiff_pages or 0, 1)
        else:
            # Document the actual tool availability honestly; structural preflight still runs.
            honest = dd.preflight_docx(clean, page_format="Letter")
            self.assertEqual(honest.status, "renderer_unavailable")
            self.assertTrue(honest.structural_ok)
            self.assertIn(libreoffice is None or rasterizer is None, [True])
            self.assertIn("not installed", honest.availability_note or "")
            # Real Poppler rasterization of a synthetic PDF still exercises the TIFF parser end to end.
            if rasterizer:
                content = b"BT /F1 24 Tf 72 720 Td (Synthetic preflight canary) Tj ET"
                objects = [
                    b"<< /Type /Catalog /Pages 2 0 R >>",
                    b"<< /Type /Pages /Kids [3 0 R] /Count 1 >>",
                    b"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 4 0 R >> >> /Contents 5 0 R >>",
                    b"<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>",
                    b"<< /Length " + str(len(content)).encode() + b" >>\nstream\n" + content + b"\nendstream",
                ]
                pdf = bytearray(b"%PDF-1.4\n")
                offsets = []
                for index, obj in enumerate(objects, 1):
                    offsets.append(len(pdf))
                    pdf += f"{index} 0 obj\n".encode() + obj + b"\nendobj\n"
                xref = len(pdf)
                pdf += f"xref\n0 {len(objects) + 1}\n0000000000 65535 f \n".encode()
                for offset in offsets:
                    pdf += f"{offset:010d} 00000 n \n".encode()
                pdf += f"trailer\n<< /Size {len(objects) + 1} /Root 1 0 R >>\nstartxref\n{xref}\n%%EOF\n".encode()
                with tempfile.TemporaryDirectory() as tmp:
                    directory = Path(tmp)
                    pdf_path = directory / "canary.pdf"
                    pdf_path.write_bytes(bytes(pdf))
                    subprocess.run(
                        [rasterizer, "-r", "300", "-mono", "-tiff", str(pdf_path), str(directory / "page")],
                        check=True,
                        capture_output=True,
                    )
                    files = sorted(directory.glob("page-*.tif*"))
                    self.assertTrue(files)
                    tiff_bytes = files[0].read_bytes()
                    self.assertEqual(
                        dd.validate_tiff_policy(tiff_bytes, page_format="Letter", expected_pages=1),
                        [],
                    )

    def test_xpath_assertions_are_deterministic_and_reject_unsanitized_redline(self):
        ir = dd.CanonicalIR.model_validate(sample_ir())
        result = dd.render_dual_docx(ir, "US")
        self.assertEqual(dd.sanitized_violations(result.redline), dd.sanitized_violations(result.redline))
        self.assertTrue(dd.sanitized_violations(result.redline))
        with self.assertRaises(dd.SanitizationError):
            dd.assert_sanitized(result.redline)
        self.assertEqual(dd.sanitized_violations(result.filing_clean), [])
        dd.assert_sanitized(result.filing_clean)


if __name__ == "__main__":
    unittest.main()
