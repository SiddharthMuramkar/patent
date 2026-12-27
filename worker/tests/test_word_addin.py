"""Hardened lxml OOXML, re-anchoring, tombstones, rebase and DB schema tests."""

from __future__ import annotations

import base64
import copy
import io
import os
from pathlib import Path
import unittest
from urllib.parse import urlsplit
from uuid import uuid4
import zipfile

from lxml import etree
import psycopg
from psycopg import sql
from psycopg.rows import dict_row

from patent_worker import word_addin as wa
from patent_worker.word_addin import M, W, _w

ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")
MATH_TAG = f"{{{M}}}"


def base_spec():
    return {
        "schema": "word-addin-spec-v1",
        "title": "Synthetic folding ramp",
        "blocks": [
            {"id": "H.0001", "kind": "title", "section": "front", "text": "Synthetic folding ramp"},
            {"id": "H.0002", "kind": "heading", "section": "description", "text": "Detailed Description"},
            {
                "id": "P.0001", "kind": "description_paragraph", "section": "description",
                "text": "The ramp folds along a hinge.", "grounding": ["C1.E1"],
                "slotKey": "desc-1", "numbering": "[0001]",
            },
            {
                "id": "P.0002", "kind": "description_paragraph", "section": "description",
                "text": "A stop limits travel.", "grounding": ["C1.E2"],
                "slotKey": "desc-2", "numbering": "[0002]",
            },
            {"id": "T.0001", "kind": "table", "section": "description", "rows": [["A", "B"], ["C", "D"]]},
            {"id": "EQ.0001", "kind": "equation", "section": "description", "text": "x+y"},
            {
                "id": "D.0001", "kind": "drawing_anchor", "section": "description",
                "text": "FIG. 1 · REF-0001", "figure": 1, "refNumeral": "REF-0001",
            },
            {"id": "I.0001", "kind": "image", "section": "description"},
            {"id": "FN.0001", "kind": "footnote", "section": "description", "text": "Synthetic footnote."},
            {"id": "FD.0001", "kind": "field", "section": "description", "text": "Synthetic field."},
            {"id": "H.0003", "kind": "heading", "section": "claims", "text": "Claims"},
            {"id": "CL.1", "kind": "claim", "section": "claims", "text": "A folding ramp system."},
            {"id": "C1.E1", "kind": "claim_element", "section": "claims", "text": "a hinge along an edge;"},
            {"id": "C1.E2", "kind": "claim_element", "section": "claims", "text": "a stop limiting travel."},
            {"id": "H.0004", "kind": "heading", "section": "abstract", "text": "Abstract"},
            {
                "id": "P.0003", "kind": "abstract_paragraph", "section": "abstract",
                "text": "A folding ramp with a hinge and stop.", "slotKey": "abstract",
            },
        ],
    }


def spec_with_second_grounder():
    spec = base_spec()
    for block in spec["blocks"]:
        if block["id"] == "P.0001":
            block["grounding"] = ["C1.E1", "C1.E2"]
    return spec


def known_anchors(spec):
    return [block["id"] for block in spec["blocks"]]


def rewrite_part(docx: bytes, fn) -> bytes:
    source = zipfile.ZipFile(io.BytesIO(docx))
    entries = [(info.filename, source.read(info.filename)) for info in source.infolist()]
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target:
        for name, data in entries:
            if name == "word/document.xml":
                root = etree.fromstring(data)
                fn(root)
                data = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            target.writestr(info, data)
    return out.getvalue()


def find_sdt(root, tag):
    for sdt in root.iter(_w("sdt")):
        tag_el = sdt.find(f"{_w('sdtPr')}/{_w('tag')}")
        if tag_el is not None and tag_el.get(_w("val")) == tag:
            return sdt
    return None


def paragraph_of(root, tag):
    sdt = find_sdt(root, tag)
    if sdt is None:
        raise AssertionError(f"missing sdt {tag}")
    return sdt.find(f"{_w('sdtContent')}/{_w('p')}")


def make_tracked(old: str, new: str, author: str = "user_rev", rid: int = 100):
    dele = etree.Element(_w("del"))
    dele.set(_w("id"), str(rid))
    dele.set(_w("author"), author)
    dele.set(_w("date"), "2026-01-01T00:00:00Z")
    run = etree.SubElement(dele, _w("r"))
    text = etree.SubElement(run, _w("delText"))
    text.text = old
    ins = etree.Element(_w("ins"))
    ins.set(_w("id"), str(rid + 1))
    ins.set(_w("author"), author)
    ins.set(_w("date"), "2026-01-01T00:00:00Z")
    run2 = etree.SubElement(ins, _w("r"))
    text2 = etree.SubElement(run2, _w("t"))
    text2.text = new
    return dele, ins


def tracked_replace_paragraph(paragraph, old: str, new: str, *, author: str = "user_rev",
                              markup: bool = True, rid: int = 100) -> None:
    for node in paragraph.iter(_w("t")):
        if node.text and old in node.text:
            before, after = node.text.split(old, 1)
            node.text = before
            run = node.getparent()
            parent = run.getparent()
            index = list(parent).index(run)
            if markup:
                dele, ins = make_tracked(old, new, author, rid)
                parent.insert(index + 1, dele)
                parent.insert(index + 2, ins)
                if after:
                    extra = etree.Element(_w("r"))
                    text = etree.SubElement(extra, _w("t"))
                    text.text = after
                    parent.insert(index + 3, extra)
                # Drop an empty trailing run created by replacing text.
                if not (node.text or ""):
                    parent.remove(run)
            else:
                node.text = before + new + after
            return
    raise AssertionError(f"text {old!r} not found")


def mutate_tracked_replace(docx: bytes, tag: str, old: str, new: str, **kwargs) -> bytes:
    def apply(root):
        tracked_replace_paragraph(paragraph_of(root, tag), old, new, **kwargs)
    return rewrite_part(docx, apply)


def tracked_delete_paragraph(paragraph, author: str = "user_rev", rid: int = 400) -> None:
    for run in list(paragraph):
        if run.tag != _w("r"):
            continue
        text = "".join(node.text or "" for node in run.iter(_w("t")))
        index = list(paragraph).index(run)
        paragraph.remove(run)
        if not text:
            continue
        dele = etree.Element(_w("del"))
        dele.set(_w("id"), str(rid))
        dele.set(_w("author"), author)
        dele.set(_w("date"), "2026-01-01T00:00:00Z")
        new_run = etree.SubElement(dele, _w("r"))
        node = etree.SubElement(new_run, _w("delText"))
        node.text = text
        paragraph.insert(index, dele)


def mutate_delete_tracked(docx: bytes, tag: str) -> bytes:
    def apply(root):
        tracked_delete_paragraph(paragraph_of(root, tag))
    return rewrite_part(docx, apply)


def mutate_remove_block(docx: bytes, tag: str) -> bytes:
    def apply(root):
        sdt = find_sdt(root, tag)
        if sdt is None:
            raise AssertionError(tag)
        root.find(_w("body")).remove(sdt)
    return rewrite_part(docx, apply)


def mutate_move_after(docx: bytes, tag: str, after_tag: str) -> bytes:
    def apply(root):
        body = root.find(_w("body"))
        sdt = find_sdt(root, tag)
        anchor = find_sdt(root, after_tag)
        body.remove(sdt)
        body.insert(list(body).index(anchor) + 1, sdt)
    return rewrite_part(docx, apply)


def mutate_duplicate_split(docx: bytes, tag: str, new_text: str) -> bytes:
    def apply(root):
        original = find_sdt(root, tag)
        duplicate = copy.deepcopy(original)
        paragraph = duplicate.find(f"{_w('sdtContent')}/{_w('p')}")
        for child in list(paragraph):
            paragraph.remove(child)
        ins = etree.SubElement(paragraph, _w("ins"))
        ins.set(_w("id"), "501")
        ins.set(_w("author"), "user_rev")
        ins.set(_w("date"), "2026-01-01T00:00:00Z")
        run = etree.SubElement(ins, _w("r"))
        node = etree.SubElement(run, _w("t"))
        node.text = new_text
        body = root.find(_w("body"))
        body.insert(list(body).index(original) + 1, duplicate)
    return rewrite_part(docx, apply)


def mutate_unpaired_move(docx: bytes, tag: str, old: str) -> bytes:
    def apply(root):
        paragraph = paragraph_of(root, tag)
        for node in paragraph.iter(_w("t")):
            if node.text and old in node.text:
                before, after = node.text.split(old, 1)
                node.text = before
                run = node.getparent()
                index = list(paragraph).index(run)
                move = etree.Element(_w("moveFrom"))
                move.set(_w("id"), "770")
                move.set(_w("author"), "user_rev")
                move.set(_w("date"), "2026-01-01T00:00:00Z")
                r = etree.SubElement(move, _w("r"))
                etree.SubElement(r, _w("delText")).text = old
                paragraph.insert(index + 1, move)
                if after:
                    extra = etree.Element(_w("r"))
                    etree.SubElement(extra, _w("t")).text = after
                    paragraph.insert(index + 2, extra)
                if not (node.text or ""):
                    paragraph.remove(run)
                return
        raise AssertionError("text missing")
    return rewrite_part(docx, apply)


def mutate_move_pair(docx: bytes, source_tag: str, target_tag: str, old: str) -> bytes:
    def apply(root):
        source = paragraph_of(root, source_tag)
        for node in source.iter(_w("t")):
            if node.text and old in node.text:
                before, after = node.text.split(old, 1)
                node.text = before
                run = node.getparent()
                index = list(source).index(run)
                move = etree.Element(_w("moveFrom"))
                move.set(_w("id"), "771")
                move.set(_w("author"), "user_rev")
                move.set(_w("date"), "2026-01-01T00:00:00Z")
                r = etree.SubElement(move, _w("r"))
                etree.SubElement(r, _w("delText")).text = old
                source.insert(index + 1, move)
                if after:
                    extra = etree.Element(_w("r"))
                    etree.SubElement(extra, _w("t")).text = after
                    source.insert(index + 2, extra)
                if not (node.text or ""):
                    source.remove(run)
                break
        target = paragraph_of(root, target_tag)
        move_to = etree.SubElement(target, _w("moveTo"))
        move_to.set(_w("id"), "771")
        move_to.set(_w("author"), "user_rev")
        move_to.set(_w("date"), "2026-01-01T00:00:00Z")
        r2 = etree.SubElement(move_to, _w("r"))
        etree.SubElement(r2, _w("t")).text = old
    return rewrite_part(docx, apply)


def mutate_table_cell(docx: bytes, tag: str, old: str, new: str) -> bytes:
    def apply(root):
        paragraph = paragraph_of(root, tag)
        for node in paragraph.iter(_w("t")):
            if node.text == old:
                node.text = ""
                run = node.getparent()
                index = list(paragraph).index(run)
                paragraph.remove(run)
                dele, ins = make_tracked(old, new, "user_rev", 600)
                paragraph.insert(index, dele)
                paragraph.insert(index + 1, ins)
                return
        raise AssertionError(old)
    return rewrite_part(docx, apply)


def mutate_equation(docx: bytes, tag: str, old: str, new: str) -> bytes:
    def apply(root):
        paragraph = paragraph_of(root, tag)
        math = next(paragraph.iter(f"{MATH_TAG}oMath"))
        for child in list(math):
            math.remove(child)
        for kind, text, rid in (("del", old, 700), ("ins", new, 701)):
            wrapper = etree.SubElement(math, _w(kind))
            wrapper.set(_w("id"), str(rid))
            wrapper.set(_w("author"), "user_rev")
            wrapper.set(_w("date"), "2026-01-01T00:00:00Z")
            mr = etree.SubElement(wrapper, f"{MATH_TAG}r")
            mt = etree.SubElement(mr, f"{MATH_TAG}t")
            mt.text = text
    return rewrite_part(docx, apply)


def add_comment(docx: bytes, anchor_tag: str, comment_id: str, body: str,
                author: str = "user_rev") -> bytes:
    source = zipfile.ZipFile(io.BytesIO(docx))
    names = source.namelist()
    entries = [(name, source.read(name)) for name in names]
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target:
        for name, data in entries:
            if name == "word/document.xml":
                root = etree.fromstring(data)
                paragraph = paragraph_of(root, anchor_tag)
                start = etree.Element(_w("commentRangeStart"))
                start.set(_w("id"), comment_id)
                paragraph.insert(0, start)
                end = etree.Element(_w("commentRangeEnd"))
                end.set(_w("id"), comment_id)
                paragraph.append(end)
                ref_run = etree.Element(_w("r"))
                ref = etree.SubElement(ref_run, _w("commentReference"))
                ref.set(_w("id"), comment_id)
                paragraph.append(ref_run)
                data = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
            if name == "word/comments.xml":
                root = etree.fromstring(data)
                comment = etree.SubElement(root, _w("comment"))
                comment.set(_w("id"), comment_id)
                comment.set(_w("author"), author)
                comment.set(_w("date"), "2026-01-01T00:00:00Z")
                p = etree.SubElement(comment, _w("p"))
                r = etree.SubElement(p, _w("r"))
                etree.SubElement(r, _w("t")).text = body
                data = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
            if name == "word/_rels/document.xml.rels" and "word/comments.xml" not in names:
                root = etree.fromstring(data)
                rel = etree.SubElement(root, "{http://schemas.openxmlformats.org/package/2006/relationships}Relationship")
                rel.set("Id", "rIdComments")
                rel.set("Type", "http://schemas.openxmlformats.org/officeDocument/2006/relationships/comments")
                rel.set("Target", "comments.xml")
                data = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
            if name == "[Content_Types].xml" and "word/comments.xml" not in names:
                root = etree.fromstring(data)
                override = etree.SubElement(root, "{http://schemas.openxmlformats.org/package/2006/content-types}Override")
                override.set("PartName", "/word/comments.xml")
                override.set("ContentType", "application/vnd.openxmlformats-officedocument.wordprocessingml.comments+xml")
                data = etree.tostring(root, xml_declaration=True, encoding="UTF-8", standalone=True)
            info = zipfile.ZipInfo(name, date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            target.writestr(info, data)
        if "word/comments.xml" not in names:
            root = etree.Element(_w("comments"), nsmap={"w": W})
            comment = etree.SubElement(root, _w("comment"))
            comment.set(_w("id"), comment_id)
            comment.set(_w("author"), author)
            comment.set(_w("date"), "2026-01-01T00:00:00Z")
            p = etree.SubElement(comment, _w("p"))
            r = etree.SubElement(p, _w("r"))
            etree.SubElement(r, _w("t")).text = body
            info = zipfile.ZipInfo("word/comments.xml", date_time=(2026, 1, 1, 0, 0, 0))
            info.compress_type = zipfile.ZIP_DEFLATED
            target.writestr(info, etree.tostring(root, xml_declaration=True, encoding="UTF-8"))
    return out.getvalue()


def mutate_add_macro(docx: bytes) -> bytes:
    source = zipfile.ZipFile(io.BytesIO(docx))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target:
        for info in source.infolist():
            target.writestr(info, source.read(info.filename))
        target.writestr("word/vbaProject.bin", b"SYNTHETIC-MACRO-PLACEHOLDER")
    return out.getvalue()


def mutate_xxe(docx: bytes) -> bytes:
    source = zipfile.ZipFile(io.BytesIO(docx))
    out = io.BytesIO()
    with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target:
        for info in source.infolist():
            data = source.read(info.filename)
            if info.filename == "word/document.xml":
                text = data.decode("utf-8")
                text = text.replace(
                    "?>",
                    '?><!DOCTYPE foo [<!ENTITY xxe SYSTEM "file:///etc/passwd">]>',
                    1,
                ).replace("The ramp folds along a hinge.", "&xxe;", 1)
                data = text.encode("utf-8")
            target.writestr(info, data)
    return out.getvalue()


def mutate_malformed_deltext(docx: bytes, tag: str) -> bytes:
    def apply(root):
        paragraph = paragraph_of(root, tag)
        run = etree.SubElement(paragraph, _w("r"))
        etree.SubElement(run, _w("delText")).text = "orphan"
    return rewrite_part(docx, apply)


def mutate_wrong_author(docx: bytes, tag: str, old: str, new: str) -> bytes:
    return mutate_tracked_replace(docx, tag, old, new, author="intruder")


def analyze(spec, docx, *, mode="phase3", user="user_rev", resolution=None, known=None,
            pending="rev1"):
    return wa.analyze_sync(
        spec, docx, user_id=user, edit_mode=mode, resolution_map=resolution or {},
        pending_revision_id=pending, known_anchors=known if known is not None else known_anchors(spec),
    )


class WordAddinEngineTests(unittest.TestCase):
    def setUp(self):
        self.spec = base_spec()
        self.docx = wa.render_working_copy(self.spec, {b["id"]: f"op_{b['id']}" for b in self.spec["blocks"]})

    def test_render_working_copy_structure_anchors_watermark_and_opaque_custom_xml(self):
        rendered = wa.render_working_copy(self.spec, {"P.0001": "opaque_abc123"})
        self.assertEqual(rendered, wa.render_working_copy(self.spec, {"P.0001": "opaque_abc123"}))
        archive = zipfile.ZipFile(io.BytesIO(rendered))
        self.assertIn("word/document.xml", archive.namelist())
        self.assertIn("customXml/item1.xml", archive.namelist())
        headers = [archive.read(name) for name in archive.namelist() if name.startswith("word/header")]
        self.assertTrue(any("REVIEW — NOT FOR FILING" in blob.decode("utf-8") for blob in headers))
        self.assertIn(b"trackRevisions", archive.read("word/settings.xml"))
        document = archive.read("word/document.xml").decode("utf-8")
        for tag in ("P.0001", "P.0002", "CL.1", "C1.E1", "C1.E2", "T.0001", "EQ.0001", "D.0001"):
            self.assertIn(f'w:val="{tag}"', document)
        custom = archive.read("customXml/item1.xml").decode("utf-8")
        self.assertIn('readOnly="true"', custom)
        self.assertIn("opaque_abc123", custom)
        self.assertNotIn("user_rev", custom)
        self.assertNotIn("token", custom.lower())

    def test_hardened_ooxml_rejects_xxe_macros_ole_size_and_corruption(self):
        r = analyze(self.spec, mutate_xxe(self.docx))
        self.assertFalse(r["ok"])
        self.assertEqual(r["code"], "UNSAFE_OOXML")
        self.assertEqual(r["details"]["reason"], "doctype_or_entity_forbidden")

        macro = analyze(self.spec, mutate_add_macro(self.docx))
        self.assertEqual(macro["code"], "UNSAFE_OOXML")
        self.assertEqual(macro["details"]["reason"], "macro_enabled")

        ole = analyze(self.spec, b"\xd0\xcf\x11\xe0\xa1\xb1\x1a\xe1" + b"0" * 100)
        self.assertEqual(ole["code"], "UNSAFE_OOXML")
        self.assertEqual(ole["details"]["reason"], "ole_or_encrypted_document")

        oversized = analyze(self.spec, b"0" * (wa.MAX_OOXML_BYTES + 1))
        self.assertEqual(oversized["code"], "PAYLOAD_TOO_LARGE")
        self.assertEqual(oversized["http_status"], 413)

        corrupt = mutate_malformed_deltext(self.docx, "P.0001")
        r_corrupt = analyze(self.spec, corrupt)
        self.assertEqual(r_corrupt["code"], "MALFORMED_REVISION_MARKUP")

        bad_zip = rewrite_part(self.docx, lambda root: None)
        # Rewrite document.xml with invalid XML bytes.
        source = zipfile.ZipFile(io.BytesIO(self.docx))
        out = io.BytesIO()
        with zipfile.ZipFile(out, "w", zipfile.ZIP_DEFLATED) as target:
            for info in source.infolist():
                data = source.read(info.filename)
                if info.filename == "word/document.xml":
                    data = b"<w:document><unclosed>"
                target.writestr(info, data)
        malformed = analyze(self.spec, out.getvalue())
        self.assertEqual(malformed["code"], "MALFORMED_REVISION_MARKUP")

    def test_valid_tracked_change_accepted_and_untracked_or_accept_all_rejected(self):
        edited = mutate_tracked_replace(self.docx, "P.0001", "folds", "bends")
        result = analyze(self.spec, edited)
        self.assertTrue(result["ok"], result)
        self.assertTrue(result["content_changed"])
        self.assertEqual(result["changed_anchors"], ["P.0001"])
        p1 = next(b for b in result["new_spec"]["blocks"] if b["id"] == "P.0001")
        self.assertEqual(p1["text"], "The ramp bends along a hinge.")

        untracked = mutate_tracked_replace(self.docx, "P.0001", "folds", "bends", markup=False)
        r = analyze(self.spec, untracked)
        self.assertEqual(r["code"], "UNTRACKED_EDIT")

        # Accept All merges the insertion/deletion into plain text; no tracked markup remains.
        def accept_all(root):
            for parent in root.iter():
                for child in list(parent):
                    if child.tag in (_w("del"), _w("moveFrom")):
                        parent.remove(child)
                    elif child.tag in (_w("ins"), _w("moveTo")):
                        index = list(parent).index(child)
                        parent.remove(child)
                        for offset, grand in enumerate(list(child)):
                            parent.insert(index + offset, grand)

        accept_doc = rewrite_part(edited, accept_all)
        r_accept = analyze(self.spec, accept_doc)
        self.assertEqual(r_accept["code"], "UNTRACKED_EDIT")

        # Reject All removes tracked insertions and restores deleted text: no content change.
        def reject_all(root):
            for parent in root.iter():
                for child in list(parent):
                    if child.tag in (_w("ins"), _w("moveTo")):
                        parent.remove(child)
                    elif child.tag in (_w("del"), _w("moveFrom")):
                        index = list(parent).index(child)
                        parent.remove(child)
                        for offset, grand in enumerate(list(child)):
                            for node in grand.iter(_w("delText")):
                                node.tag = _w("t")
                            parent.insert(index + offset, grand)

        reject_doc = rewrite_part(edited, reject_all)
        r_reject = analyze(self.spec, reject_doc)
        self.assertTrue(r_reject["ok"])
        self.assertTrue(r_reject["no_content_change"])

    def test_revision_author_and_markup_validation_and_moves(self):
        wrong = mutate_wrong_author(self.docx, "P.0001", "folds", "bends")
        self.assertEqual(analyze(self.spec, wrong)["code"], "UNTRACKED_EDIT")

        bad = mutate_malformed_deltext(self.docx, "P.0001")
        self.assertEqual(analyze(self.spec, bad)["code"], "MALFORMED_REVISION_MARKUP")

        nested = mutate_tracked_replace(self.docx, "P.0001", "folds", "bends")
        def nest_ins(root):
            p = paragraph_of(root, "P.0001")
            ins = next(p.iter(_w("ins")))
            inner = copy.deepcopy(ins)
            inner.set(_w("id"), "999")
            ins.append(inner)
        nested = rewrite_part(nested, nest_ins)
        self.assertEqual(analyze(self.spec, nested)["code"], "MALFORMED_REVISION_MARKUP")

        unpaired = mutate_unpaired_move(self.docx, "P.0001", "folds")
        self.assertEqual(analyze(self.spec, unpaired)["code"], "MALFORMED_REVISION_MARKUP")

        moved = mutate_move_pair(self.docx, "P.0001", "P.0002", "folds ")
        result = analyze(self.spec, moved)
        self.assertTrue(result["ok"], result)
        p1 = next(b for b in result["new_spec"]["blocks"] if b["id"] == "P.0001")
        p2 = next(b for b in result["new_spec"]["blocks"] if b["id"] == "P.0002")
        self.assertEqual(p1["text"], "The ramp along a hinge.")
        self.assertIn("folds", p2["text"])

    def test_read_only_blocks_rejected_in_phase2_and_phase3_claim_table_equation_drawing_editable(self):
        # Claim element edit rejected in phase2.
        claim_edit = mutate_tracked_replace(self.docx, "C1.E1", "a hinge along an edge;", "a hinge along the edge;")
        r2 = analyze(self.spec, claim_edit, mode="phase2")
        self.assertEqual(r2["code"], "READ_ONLY_BLOCK_EDIT")
        claim_text_edit = mutate_tracked_replace(self.docx, "CL.1", "A folding ramp system.", "A folding ramp apparatus.")
        self.assertEqual(analyze(self.spec, claim_text_edit, mode="phase2")["code"], "READ_ONLY_BLOCK_EDIT")

        for tag, old, new in [
            ("H.0002", "Detailed Description", "Description"),
            ("T.0001.R1.C1", "A", "Z"),
            ("D.0001", "REF-0001", "REF-0002"),
        ]:
            if tag == "T.0001.R1.C1":
                edited = mutate_table_cell(self.docx, tag, old, new)
            else:
                edited = mutate_tracked_replace(self.docx, tag, old, new)
            r = analyze(self.spec, edited, mode="phase2")
            self.assertEqual(r["code"], "READ_ONLY_BLOCK_EDIT", tag)

        eq_edit = mutate_equation(self.docx, "EQ.0001", "x+y", "x+y+z")
        self.assertEqual(analyze(self.spec, eq_edit, mode="phase2")["code"], "READ_ONLY_BLOCK_EDIT")

        # Phase 3 claim element edit accepted with claim delta and impacted slots limited to changed element.
        r_claim = analyze(self.spec, claim_edit, mode="phase3")
        self.assertTrue(r_claim["ok"], r_claim)
        self.assertTrue(r_claim["claim_changed"])
        impacted = {slot["slotKey"] for slot in r_claim["impacted_slots"]}
        retained = {slot["slotKey"] for slot in r_claim["retained_slots"]}
        self.assertEqual(impacted, {"desc-1"})
        self.assertIn("desc-2", retained)
        self.assertIn("abstract", retained)
        r_claim_text = analyze(self.spec, claim_text_edit, mode="phase3")
        self.assertTrue(r_claim_text["ok"], r_claim_text)
        self.assertTrue(r_claim_text["claim_changed"])

        table_edit = mutate_table_cell(self.docx, "T.0001.R1.C1", "A", "Z")
        r_table = analyze(self.spec, table_edit, mode="phase3")
        self.assertTrue(r_table["ok"], r_table)
        self.assertEqual(next(b for b in r_table["new_spec"]["blocks"] if b["id"] == "T.0001")["rows"][0][0], "Z")

        r_eq = analyze(self.spec, eq_edit, mode="phase3")
        self.assertTrue(r_eq["ok"], r_eq)
        eq = next(b for b in r_eq["new_spec"]["blocks"] if b["id"] == "EQ.0001")
        self.assertEqual(eq["text"], "x+y+z")
        self.assertIn("x+y+z", eq["omml"])

        drawing_edit = mutate_tracked_replace(self.docx, "D.0001", "REF-0001", "REF-0002")
        r_draw = analyze(self.spec, drawing_edit, mode="phase3")
        self.assertTrue(r_draw["ok"], r_draw)
        drawing = next(b for b in r_draw["new_spec"]["blocks"] if b["id"] == "D.0001")
        self.assertEqual(drawing["refNumeral"], "REF-0002")
        self.assertEqual(drawing["figure"], 1)

        bad_draw = mutate_tracked_replace(self.docx, "D.0001", "REF-0001", "REF-XX")
        self.assertEqual(analyze(self.spec, bad_draw, mode="phase3")["code"], "TYPED_ANCHOR_INVALID")
        reuse_draw = mutate_tracked_replace(self.docx, "D.0001", "REF-0001", "REF-0001")
        # Same text is a no-op; non-monotonic incremented-back is covered by invalid format.
        self.assertTrue(analyze(self.spec, reuse_draw, mode="phase3")["ok"])

        # Image/footnote/field stay read-only in phase 3.
        def image_mutation(root):
            p = paragraph_of(root, "I.0001")
            ins = etree.SubElement(p, _w("ins"))
            ins.set(_w("id"), "881")
            ins.set(_w("author"), "user_rev")
            ins.set(_w("date"), "2026-01-01T00:00:00Z")
            r = etree.SubElement(ins, _w("r"))
            etree.SubElement(r, _w("t")).text = "edit"
        image_edit = rewrite_part(self.docx, image_mutation)
        self.assertEqual(analyze(self.spec, image_edit, mode="phase3")["code"], "READ_ONLY_BLOCK_EDIT")
        footnote_edit = mutate_tracked_replace(self.docx, "FN.0001", "Synthetic footnote.", "Changed.")
        self.assertEqual(analyze(self.spec, footnote_edit, mode="phase3")["code"], "READ_ONLY_BLOCK_EDIT")
        field_edit = mutate_tracked_replace(self.docx, "FD.0001", "Synthetic field.", "Changed.")
        self.assertEqual(analyze(self.spec, field_edit, mode="phase3")["code"], "READ_ONLY_BLOCK_EDIT")

        # Embedding a read-only structure (OMML equation) inside editable prose is rejected.
        def embed_omml(root):
            p = paragraph_of(root, "P.0001")
            math = etree.SubElement(p, f"{MATH_TAG}oMath")
            mr = etree.SubElement(math, f"{MATH_TAG}r")
            mt = etree.SubElement(mr, f"{MATH_TAG}t")
            mt.text = "z"
        embedded = rewrite_part(self.docx, embed_omml)
        self.assertEqual(analyze(self.spec, embedded, mode="phase3")["code"], "READ_ONLY_BLOCK_EDIT")

    def test_comments_formatting_and_noop_return_no_content_change(self):
        formatting = rewrite_part(self.docx, lambda root: None)
        # Formatting-only: add bold to an existing run.
        def bold(root):
            p = paragraph_of(root, "P.0001")
            r = next(p.iter(_w("r")))
            rpr = etree.Element(_w("rPr"))
            etree.SubElement(rpr, _w("b"))
            r.insert(0, rpr)
        formatting = rewrite_part(self.docx, bold)
        r = analyze(self.spec, formatting)
        self.assertTrue(r["ok"])
        self.assertTrue(r["no_content_change"])
        self.assertEqual(r["comments"], [])

        commented = add_comment(self.docx, "P.0001", "2001", "Non-canonical reviewer note.")
        rc = analyze(self.spec, commented)
        self.assertTrue(rc["ok"])
        self.assertTrue(rc["no_content_change"])
        self.assertEqual(len(rc["comments"]), 1)
        self.assertEqual(rc["comments"][0]["anchorTag"], "P.0001")
        self.assertEqual(rc["comments"][0]["body"], "Non-canonical reviewer note.")

        unchanged = analyze(self.spec, self.docx)
        self.assertTrue(unchanged["no_content_change"])

    def test_reanchor_reorder_preserves_ids_and_recomputes_numbering(self):
        def reorder(root):
            body = root.find(_w("body"))
            p1 = find_sdt(root, "P.0001")
            p2 = find_sdt(root, "P.0002")
            body.remove(p1)
            body.remove(p2)
            target = find_sdt(root, "T.0001")
            index = list(body).index(target)
            body.insert(index, p2)
            body.insert(index + 1, p1)
        reordered = rewrite_part(self.docx, reorder)
        r = analyze(self.spec, reordered)
        self.assertTrue(r["ok"], r)
        self.assertTrue(r["content_changed"])
        active = [b for b in r["new_spec"]["blocks"] if not b.get("tombstone") and b["kind"] == "description_paragraph"]
        self.assertEqual([b["id"] for b in active], ["P.0002", "P.0001"])
        self.assertEqual(active[0]["numbering"], "[0001]")
        self.assertEqual(active[1]["numbering"], "[0002]")

    def test_resolution_missing_duplicate_moved_merge_and_tombstones(self):
        # Missing anchor requires explicit resolution.
        removed = mutate_remove_block(self.docx, "P.0002")
        r = analyze(self.spec, removed)
        self.assertEqual(r["code"], "SYNC_NEEDS_RESOLUTION")
        self.assertEqual(r["details"]["missingAnchors"], ["P.0002"])
        # Sole grounding deletion blocks with GROUNDING_GAP.
        r_gap = analyze(self.spec, removed, resolution={"missing": {"P.0002": {"action": "delete"}}})
        self.assertEqual(r_gap["code"], "GROUNDING_GAP")

        # With a second grounder, deletion succeeds and records deleted_in_revision tombstone.
        spec2 = spec_with_second_grounder()
        doc2 = wa.render_working_copy(spec2, {"P.0002": "x"})
        removed2 = mutate_remove_block(doc2, "P.0002")
        r_del = analyze(spec2, removed2, resolution={"missing": {"P.0002": {"action": "delete"}}}, pending="rev-del")
        self.assertTrue(r_del["ok"], r_del)
        tomb = next(b for b in r_del["new_spec"]["blocks"] if b["id"] == "P.0002")
        self.assertTrue(tomb["tombstone"])
        self.assertEqual(tomb["deleted_in_revision"], "rev-del")
        events = {e["anchorTag"]: e for e in r_del["anchor_events"]}
        self.assertEqual(events["P.0002"]["status"], "deleted")

        # Duplicate anchor requires resolution; explicit mapping allocates split_from.
        split_doc = mutate_duplicate_split(self.docx, "P.0001", "Split continuation.")
        r_dup = analyze(self.spec, split_doc)
        self.assertEqual(r_dup["code"], "SYNC_NEEDS_RESOLUTION")
        self.assertEqual(r_dup["details"]["duplicateAnchors"][0]["anchorTag"], "P.0001")
        r_split = analyze(self.spec, split_doc, resolution={"duplicates": {"P.0001": ["P.0001", "P.0007"]}})
        self.assertTrue(r_split["ok"], r_split)
        split_block = next(b for b in r_split["new_spec"]["blocks"] if b["id"] == "P.0007")
        self.assertEqual(split_block["split_from"], "P.0001")
        self.assertEqual(split_block["text"], "Split continuation.")

        # Unknown new anchor requires explicit splits map; tombstoned ID reuse rejected.
        unknown_doc = mutate_duplicate_split(self.docx, "P.0002", "New paragraph.")
        # Remove original duplicate tag P.0002? Keep P.0002 plus unknown duplicate still same tag; instead rename tag.
        def rename_duplicate(root):
            sdt = find_sdt(root, "P.0002")
            # There is only one P.0002 in self.docx; duplicate it with a new tag P.0009.
            duplicate = copy.deepcopy(sdt)
            duplicate.find(f"{_w('sdtPr')}/{_w('tag')}").set(_w("val"), "P.0009")
            p = duplicate.find(f"{_w('sdtContent')}/{_w('p')}")
            for child in list(p):
                p.remove(child)
            ins = etree.SubElement(p, _w("ins"))
            ins.set(_w("id"), "910")
            ins.set(_w("author"), "user_rev")
            ins.set(_w("date"), "2026-01-01T00:00:00Z")
            r = etree.SubElement(ins, _w("r"))
            etree.SubElement(r, _w("t")).text = "Brand new."
            body = root.find(_w("body"))
            body.insert(list(body).index(sdt) + 1, duplicate)
        unknown = rewrite_part(self.docx, rename_duplicate)
        r_unknown = analyze(self.spec, unknown)
        self.assertEqual(r_unknown["code"], "SYNC_NEEDS_RESOLUTION")
        self.assertEqual(r_unknown["details"]["unknownAnchors"], ["P.0009"])
        r_unknown_ok = analyze(self.spec, unknown, resolution={"splits": {"P.0009": {"splitFrom": "P.0001"}}})
        self.assertTrue(r_unknown_ok["ok"], r_unknown_ok)
        self.assertEqual(next(b for b in r_unknown_ok["new_spec"]["blocks"] if b["id"] == "P.0009")["split_from"], "P.0001")
        r_reuse = analyze(
            self.spec, unknown,
            resolution={"splits": {"P.0009": {"splitFrom": "P.0001"}}},
            known=known_anchors(self.spec) + ["P.0009"],
        )
        self.assertEqual(r_reuse["code"], "ANCHOR_REUSE")

        # Moved across sections requires explicit map.
        moved = mutate_move_after(self.docx, "P.0002", "H.0004")
        r_moved = analyze(self.spec, moved)
        self.assertEqual(r_moved["code"], "SYNC_NEEDS_RESOLUTION")
        self.assertEqual(r_moved["details"]["movedAnchors"][0]["anchorTag"], "P.0002")
        r_moved_ok = analyze(self.spec, moved, resolution={"moved": {"P.0002": {"accept": True}}})
        self.assertTrue(r_moved_ok["ok"], r_moved_ok)
        self.assertEqual(next(b for b in r_moved_ok["new_spec"]["blocks"] if b["id"] == "P.0002")["section"], "abstract")

        # Merge later into earlier retains earlier ID and tombstones later with merged_into.
        spec2 = spec_with_second_grounder()
        doc2 = wa.render_working_copy(spec2, {"P.0002": "x"})
        merge_later = mutate_remove_block(doc2, "P.0002")
        r_merge = analyze(
            spec2, merge_later, resolution={"missing": {"P.0002": {"action": "merge", "into": "P.0001"}}},
            pending="rev-merge",
        )
        self.assertTrue(r_merge["ok"], r_merge)
        p1 = next(b for b in r_merge["new_spec"]["blocks"] if b["id"] == "P.0001")
        p2 = next(b for b in r_merge["new_spec"]["blocks"] if b["id"] == "P.0002")
        self.assertFalse(p1.get("tombstone", False))
        self.assertTrue(p2["tombstone"])
        self.assertEqual(p2["merged_into"], "P.0001")
        self.assertEqual(p2["deleted_in_revision"], "rev-merge")

        # Merge earlier into later keeps the earlier ID active and tombstones the later ID.
        merge_earlier = mutate_remove_block(doc2, "P.0001")
        r_merge2 = analyze(
            spec2, merge_earlier, resolution={"merges": {"P.0001": {"into": "P.0002"}}},
            pending="rev-merge2",
        )
        self.assertTrue(r_merge2["ok"], r_merge2)
        active_ids = [b["id"] for b in r_merge2["new_spec"]["blocks"] if not b.get("tombstone")]
        self.assertIn("P.0001", active_ids)
        self.assertNotIn("P.0002", active_ids)
        tomb = next(b for b in r_merge2["new_spec"]["blocks"] if b["id"] == "P.0002")
        self.assertEqual(tomb["merged_into"], "P.0001")

    def test_rebase_merges_remote_and_local_edits_conflicts_and_tombstones(self):
        local = mutate_tracked_replace(self.docx, "P.0001", "folds", "bends")
        head = copy.deepcopy(self.spec)
        head["blocks"][3]["text"] = "A stop strictly limits travel."
        rebased = wa.rebase_sync(
            self.spec, head, local, user_id="user_rev", edit_mode="phase3",
            pending_revision_id="rev-rebase", known_anchors=known_anchors(self.spec),
            head_revision_id="head-rev",
        )
        self.assertTrue(rebased["ok"], rebased)
        texts = {b["id"]: b.get("text") for b in rebased["new_spec"]["blocks"] if not b.get("tombstone")}
        self.assertEqual(texts["P.0001"], "The ramp bends along a hinge.")
        self.assertEqual(texts["P.0002"], "A stop strictly limits travel.")
        self.assertTrue(rebased["rebased_ooxml"])

        # Conflict when both sides changed the same paragraph differently.
        head_conflict = copy.deepcopy(self.spec)
        head_conflict["blocks"][2]["text"] = "The ramp folds along a steel hinge."
        conflict = wa.rebase_sync(
            self.spec, head_conflict, local, user_id="user_rev", edit_mode="phase3",
            pending_revision_id="rev-conflict", known_anchors=known_anchors(self.spec),
            head_revision_id="head-rev",
        )
        self.assertFalse(conflict["ok"])
        self.assertEqual(conflict["outcome"], "SYNC_NEEDS_RESOLUTION")
        self.assertEqual(conflict["details"]["conflicts"][0]["anchorTag"], "P.0001")
        resolved = wa.rebase_sync(
            self.spec, head_conflict, local, user_id="user_rev", edit_mode="phase3",
            resolution_map={"conflicts": {"P.0001": {"accept": "local"}}},
            pending_revision_id="rev-conflict", known_anchors=known_anchors(self.spec),
            head_revision_id="head-rev",
        )
        self.assertTrue(resolved["ok"], resolved)
        self.assertEqual(
            next(b for b in resolved["new_spec"]["blocks"] if b["id"] == "P.0001")["text"],
            "The ramp bends along a hinge.",
        )

        # Local tombstone is preserved when rebasing onto a remote prose edit.
        spec2 = spec_with_second_grounder()
        doc2 = wa.render_working_copy(spec2, {"P.0001": "x"})
        local_delete = mutate_delete_tracked(doc2, "P.0002")
        head2 = copy.deepcopy(spec2)
        head2["blocks"][2]["text"] = "The ramp bends remotely along a hinge."
        rebased_delete = wa.rebase_sync(
            spec2, head2, local_delete, user_id="user_rev", edit_mode="phase3",
            pending_revision_id="rev-del-rebase", known_anchors=known_anchors(spec2),
            head_revision_id="head-rev",
        )
        self.assertTrue(rebased_delete["ok"], rebased_delete)
        tomb = next(b for b in rebased_delete["new_spec"]["blocks"] if b["id"] == "P.0002")
        self.assertTrue(tomb["tombstone"])
        self.assertEqual(tomb["deleted_in_revision"], "rev-del-rebase")

    def test_expanded_block_round_trip_validation_after_tracked_edits(self):
        table_edit = mutate_table_cell(self.docx, "T.0001.R1.C1", "A", "Z")
        eq_edit = mutate_equation(self.docx, "EQ.0001", "x+y", "x+y+1")
        drawing_edit = mutate_tracked_replace(self.docx, "D.0001", "REF-0001", "REF-0002")
        current = self.docx
        for edited in (table_edit, eq_edit, drawing_edit):
            result = analyze(self.spec, edited, mode="phase3")
            self.assertTrue(result["ok"], result)
            current = result["new_spec"]
        self.assertEqual(wa.validate_round_trip(current)["ok"], True)
        rerendered = wa.render_working_copy(current, {b["id"]: "op" for b in current["blocks"] if not b.get("tombstone")})
        no_change = analyze(current, rerendered, mode="phase3")
        self.assertTrue(no_change["ok"])
        self.assertTrue(no_change["no_content_change"])

    def test_comments_are_non_canonical_and_do_not_change_content(self):
        commented = add_comment(self.docx, "P.0002", "3001", "Confirm stop wording.")
        result = analyze(self.spec, commented)
        self.assertTrue(result["ok"])
        self.assertTrue(result["no_content_change"])
        self.assertFalse(result["content_changed"])
        self.assertEqual(result["comments"][0]["wordCommentId"], "3001")
        parsed = wa.parse_comments(commented, "user_rev")
        self.assertTrue(parsed["ok"])
        self.assertEqual(parsed["comments"][0]["anchorTag"], "P.0002")


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class WordAddinDatabaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"word_addin_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(cls.dbname)))
        cls.addClassCleanup(cls.drop_database)
        cls.owner = psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True, row_factory=dict_row)
        cls.addClassCleanup(cls.owner.close)
        cls.owner.execute((ROOT / "db/bootstrap-roles.sql").read_text())
        cls.owner.execute("SET ROLE patent_schema")
        for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
            cls.owner.execute(migration.read_text())

    @classmethod
    def drop_database(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {}").format(sql.Identifier(cls.dbname)))

    def test_word_addin_tables_force_rls_and_protect_tombstoned_anchors(self):
        rows = self.owner.execute(
            """
            SELECT c.relname, c.relrowsecurity, c.relforcerowsecurity
              FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
             WHERE n.nspname = 'patent' AND c.relkind = 'r' AND c.relname LIKE 'word_addin_%%'
             ORDER BY c.relname
            """
        ).fetchall()
        self.assertEqual(len(rows), 16)
        for row in rows:
            self.assertTrue(row["relrowsecurity"], row["relname"])
            self.assertTrue(row["relforcerowsecurity"], row["relname"])
        policies = self.owner.execute(
            """
            SELECT tablename, count(*) FILTER (WHERE permissive = 'RESTRICTIVE') AS restrictive
              FROM pg_policies WHERE schemaname = 'patent' AND tablename LIKE 'word_addin_%%'
             GROUP BY tablename
            """
        ).fetchall()
        self.assertEqual(len(policies), 16)
        for row in policies:
            self.assertGreaterEqual(row["restrictive"], 1, row["tablename"])

        # Tombstoned IDs cannot be reactivated and anchor rows cannot be deleted.
        tenant = str(uuid4())
        self.owner.execute("SELECT set_config('app.tenant_id', %s, false), set_config('app.user_id', 'u', false)", (tenant,))
        self.owner.execute(
            "INSERT INTO patent.tenants (tenant_id, tenant_kind, display_name, created_by_user_id) VALUES (%s, 'firm', 'Fixture firm', 'u')",
            (tenant,),
        )
        matter = str(uuid4())
        self.owner.execute(
            "INSERT INTO patent.matters (matter_id, tenant_id, title, owner_user_id, created_by_user_id) VALUES (%s, %s, 'Fixture', 'u', 'u')",
            (matter, tenant),
        )
        self.owner.execute(
            """INSERT INTO patent.matter_members
                 (tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id)
               VALUES (%s, %s, 'u', 'matter_lead', false, 'u')""",
            (tenant, matter),
        )
        revision = str(uuid4())
        self.owner.execute(
            """
            INSERT INTO patent.word_addin_revisions
              (revision_id, tenant_id, matter_id, revision_number, revision_kind, edit_mode, spec, ir_hash,
               verification_status, created_by_user_id, created_at)
            VALUES (%s, %s, %s, 1, 'BASELINE', 'phase2', '{}'::jsonb, %s, 'not_required', 'u', now())
            """,
            (revision, tenant, matter, "a" * 64),
        )
        self.owner.execute(
            """
            INSERT INTO patent.word_addin_anchors
              (tenant_id, matter_id, anchor_tag, kind, status, first_revision_id, last_revision_id,
               deleted_in_revision, updated_at)
            VALUES (%s, %s, 'P.0001', 'description_paragraph', 'deleted', %s, %s, %s, now())
            """,
            (tenant, matter, revision, revision, revision),
        )
        with self.assertRaises(Exception):
            self.owner.execute(
                "UPDATE patent.word_addin_anchors SET status = 'active' WHERE matter_id = %s AND anchor_tag = 'P.0001'",
                (matter,),
            )
        self.owner.execute(
            "DELETE FROM patent.word_addin_anchors WHERE matter_id = %s AND anchor_tag = 'P.0001'",
            (matter,),
        )

    def test_runtime_roles_have_no_delete_and_verify_roles_still_passes(self):
        for role in ("patent_web", "patent_worker"):
            result = self.owner.execute(
                """
                SELECT count(*)::int AS bad
                  FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
                 WHERE n.nspname = 'patent' AND c.relkind = 'r' AND c.relname LIKE 'word_addin_%%'
                   AND has_table_privilege(%s, c.oid, 'DELETE,TRUNCATE,TRIGGER')
                """,
                (role,),
            ).fetchone()
            self.assertEqual(result["bad"], 0, role)
        verify = (ROOT / "db/verify-roles.sql").read_text()
        for role in ("patent_schema", "patent_web", "patent_worker"):
            with psycopg.connect(ADMIN_URL, dbname=self.dbname, autocommit=True, user=role, row_factory=dict_row) as conn:
                row = conn.execute(verify).fetchone()
            self.assertEqual(row["login"], role)
            self.assertTrue(row["restricted_login"], role)
            self.assertTrue(row["schema_permissions"], role)
            self.assertTrue(row["table_permissions"], role)


if __name__ == "__main__":
    unittest.main()
