"""Synthetic Phase 3 drawings tests: Track A/B, PDF/A-1b, Poppler TIFF, REF parity."""

from __future__ import annotations

import copy
from hashlib import sha256
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import tempfile
import unittest
from urllib.parse import urlsplit
from uuid import uuid4

import psycopg
from psycopg import sql
from psycopg.rows import dict_row

from patent_worker.drawing_ir import (
    DrawingFormatError,
    LayoutOverflow,
    RasterBlocked,
    ReferenceBinding,
    SUPPORTED_TEMPLATES,
    assert_parity,
    canonical_ir,
    generate_track_a_ir,
    generate_track_a_set,
    ir_hash,
    parse_restricted_svg,
    strip_prose_anchors,
    typed_prose_anchor,
    validate_ir,
    validate_prose_anchors,
    validate_restricted_svg,
)
from patent_worker.drawing_render import (
    A4_TIFF_HEIGHT,
    A4_TIFF_WIDTH,
    Bitmap,
    preflight_bitmap,
    parse_tiff,
    render_track_a,
    validate_pdfa,
)
from patent_worker.svg_handoff import generate_handoffs, validate_track_b_svg

ROOT = Path(__file__).resolve().parents[2]
ADMIN_URL = os.getenv("PATENT_TEST_ADMIN_DATABASE_URL")


def ref_bindings(count: int = 3) -> list[dict]:
    return [
        {
            "refId": f"REF.{index:04d}",
            "numeral": index,
            "kgNodeIds": [f"KG.N{index:04d}"],
            "claimElementIds": [f"C1.E{index}"],
            "paragraphAnchors": [f"P.{index + 1:04d}"],
            "figureIds": ["FIG.1"],
        }
        for index in range(1, count + 1)
    ]


def nodes_with_refs(count: int = 3) -> list[dict]:
    labels = ["Sensor", "Control", "Output", "Memory", "Valve"]
    return [
        {"id": f"n{index}", "label": labels[(index - 1) % len(labels)], "refId": f"REF.{index:04d}"}
        for index in range(1, count + 1)
    ]


def edges_chain(count: int = 3) -> list[dict]:
    return [{"from": f"n{index}", "to": f"n{index + 1}"} for index in range(1, count)]


def pdftotext(pdf: bytes) -> str:
    binary = os.environ.get("PATENT_PDFTOTEXT") or shutil.which("pdftotext") or "/opt/homebrew/bin/pdftotext"
    if not os.path.exists(binary):
        raise AssertionError("pdftotext (Pinned Poppler) must be installed for drawing tests")
    with tempfile.NamedTemporaryFile(suffix=".pdf") as handle:
        handle.write(pdf)
        handle.flush()
        result = subprocess.run([binary, handle.name, "-"], capture_output=True, timeout=30, check=True)
    return result.stdout.decode("utf-8", errors="replace")


class DrawingTests(unittest.TestCase):
    def test_all_six_templates_pdfa1b_tiff_and_determinism(self):
        refs = ref_bindings(3)
        first_pdf = None
        for template in SUPPORTED_TEMPLATES:
            with self.subTest(template=template):
                ir = generate_track_a_ir(
                    template, nodes_with_refs(3), edges_chain(3),
                    title="Synthetic Tray Control", catchword="Tray Control",
                    profile="INDIA", references=refs,
                )
                self.assertEqual(validate_ir(ir), [])
                result = render_track_a(ir)
                self.assertTrue(result["preflight"]["ok"], result["preflight"]["violations"])
                self.assertEqual(validate_pdfa(result["pdfa"], expected_sheets=1), [])
                self.assertLessEqual(len(result["pdfa"]), 25 * 1024 * 1024)
                self.assertTrue(result["pdfa"].startswith(b"%PDF-1.4"))
                self.assertIn(b"<pdfaid:part>1</pdfaid:part>", result["pdfa"])
                self.assertIn(b"<pdfaid:conformance>B</pdfaid:conformance>", result["pdfa"])
                self.assertIn(b"/GTS_PDFA1", result["pdfa"])
                self.assertIn(b"/FontFile2", result["pdfa"])
                self.assertIn(b"/ToUnicode", result["pdfa"])
                self.assertNotIn(b"/Subtype /Image", result["pdfa"])
                self.assertNotIn(b"/DeviceRGB", result["pdfa"])
                self.assertNotIn(b"/Annots", result["pdfa"])
                self.assertNotIn(b"<pdfaid:part>2", result["pdfa"])
                tiff = result["tiffPages"][0]
                tags, bitmap = parse_tiff(tiff)
                self.assertEqual((bitmap.width, bitmap.height), (2480, 3508))
                self.assertEqual(tiff[:2], b"II")
                self.assertEqual(tags["compression"], 4)
                self.assertTrue(tags["single_strip"])
                self.assertGreaterEqual(tags["rows_per_strip"], A4_TIFF_HEIGHT)
                self.assertEqual(tags["bits"], 1)
                page = result["preflight"]["pages"][0]
                self.assertTrue(page["checks"]["blank"])
                self.assertTrue(page["checks"]["clipped"])
                self.assertTrue(page["checks"]["strokesOk"])
                self.assertTrue(page["checks"]["capHeightOk"])
                self.assertTrue(page["checks"]["twoThirdsOk"])
                self.assertGreaterEqual(page["metrics"]["minStrokePx"], 2)
                self.assertGreaterEqual(page["metrics"]["capHeightPx"], 38)
                if template == "layered_stack":
                    self.assertTrue(page["checks"]["hatchSpacingOk"])
                    self.assertGreaterEqual(page["metrics"]["hatchSpacingPx"], 9)
                if first_pdf is None:
                    first_pdf = result["pdfa"]
                # Deterministic PDF bytes for a fixed IR.
                if template == "flowchart":
                    again = render_track_a(ir, run_preflight=False)
                    self.assertEqual(again["pdfa"], result["pdfa"])
                    self.assertEqual(again["irSha256"], result["irSha256"])
                    self.assertEqual(canonical_ir(ir), result["canonicalIr"])
                    self.assertEqual(ir_hash(ir), result["irSha256"])
        self.assertEqual(
            sha256(first_pdf).hexdigest(),
            sha256(render_track_a(generate_track_a_ir(
                SUPPORTED_TEMPLATES[0], nodes_with_refs(3), edges_chain(3),
                title="Synthetic Tray Control", catchword="Tray Control",
                profile="INDIA", references=ref_bindings(3),
            ), run_preflight=False)["pdfa"]).hexdigest(),
        )

    def test_layout_overflow_hard_blocks_without_auto_shrinking(self):
        capacity = {
            "block_architecture": 18, "flowchart": 9, "dataflow_pipeline": 27,
            "sequence_interaction": 21, "state_machine": 18, "layered_stack": 9,
        }
        for template, cap in capacity.items():
            with self.subTest(template=template):
                nodes = [{"id": f"n{i}", "label": f"N{i}"} for i in range(cap + 1)]
                with self.assertRaises(LayoutOverflow) as ctx:
                    generate_track_a_ir(template, nodes, [])
                self.assertEqual(ctx.exception.code, "LAYOUT_OVERFLOW")
        with self.assertRaises(LayoutOverflow):
            generate_track_a_ir("flowchart", [{"id": "n1", "label": "A", "width": 130, "height": 16}], [])
        with self.assertRaises(DrawingFormatError) as small:
            generate_track_a_ir("flowchart", [{"id": "n1", "label": "A", "width": 20, "height": 12}], [])
        self.assertEqual(small.exception.code, "DRAWING_FORMAT_VIOLATION")
        # Normal layout stays on the 5mm grid, >=30x12mm nodes and >=8mm gutter.
        ir = generate_track_a_ir("dataflow_pipeline", nodes_with_refs(3), edges_chain(3), references=ref_bindings(3))
        sheet = ir["sheets"][0]
        for node in sheet["nodes"]:
            self.assertEqual(node["x"] % 5, 0)
            self.assertEqual(node["y"] % 5, 0)
            self.assertGreaterEqual(node["width"], 30)
            self.assertGreaterEqual(node["height"], 12)
        for a, b in zip(sheet["nodes"], sheet["nodes"][1:]):
            gap = (b["x"] - (a["x"] + a["width"])) if a["y"] == b["y"] else (b["y"] - (a["y"] + a["height"]))
            self.assertGreaterEqual(gap, 8)

    def test_deterministic_validators_and_raster_block(self):
        refs = ref_bindings(2)
        base = generate_track_a_ir(
            "layered_stack", nodes_with_refs(2), edges_chain(2),
            title="Tray Control", catchword="Tray Control", references=refs,
        )

        def codes(mutated):
            return {v["code"] for v in validate_ir(mutated)}

        mutated = copy.deepcopy(base)
        mutated["sheets"][0]["nodes"][0]["strokeWidth"] = 0.62
        self.assertIn("LINE_WEIGHT", codes(mutated))

        mutated = copy.deepcopy(base)
        mutated["sheets"][0]["edges"][0]["strokeWidth"] = 0.42
        self.assertIn("LINE_WEIGHT", codes(mutated))

        mutated = copy.deepcopy(base)
        mutated["sheets"][0]["hatches"][0]["strokeWidth"] = 0.10
        self.assertIn("LINE_WEIGHT", codes(mutated))

        mutated = copy.deepcopy(base)
        mutated["sheets"][0]["hatches"][0]["angle"] = 30
        self.assertIn("HATCH_ANGLE", codes(mutated))

        mutated = copy.deepcopy(base)
        mutated["sheets"][0]["hatches"][0]["spacing"] = 3.0
        self.assertIn("HATCH_SPACING", codes(mutated))

        mutated = copy.deepcopy(base)
        mutated["sheets"][0]["hatches"][1]["angle"] = 45
        self.assertIn("HATCH_ALTERNATION", codes(mutated))

        mutated = copy.deepcopy(base)
        mutated["sheets"][0]["labels"][0]["fontSize"] = 4.0
        self.assertIn("CAP_HEIGHT", codes(mutated))

        mutated = copy.deepcopy(base)
        mutated["sheets"][0]["catchword"] = "FOUR WORD CATCHWORDS HERE"
        self.assertIn("CATCHWORD", codes(mutated))

        mutated = copy.deepcopy(base)
        for label in mutated["sheets"][0]["labels"]:
            if label.get("role") == "numeral":
                label["text"] = "(1)"
                break
        self.assertIn("BARE_ARABIC_NUMERAL", codes(mutated))

        mutated = copy.deepcopy(base)
        for label in mutated["sheets"][0]["labels"]:
            if label.get("role") == "numeral":
                label.pop("refId", None)
                break
        self.assertIn("ORPHAN_NUMERAL", codes(mutated))

        mutated = copy.deepcopy(base)
        mutated["sheets"][0]["nodes"][0]["refId"] = "REF.0099"
        self.assertIn("REFERENCE_NOT_DECLARED", codes(mutated))

        # Non-consecutive FIG. 1 / FIG. 3 is a hard block.
        bad_set = generate_track_a_set([
            {"template": "flowchart", "nodes": nodes_with_refs(2), "edges": edges_chain(2), "figureNumber": 1},
            {"template": "flowchart", "nodes": nodes_with_refs(2), "edges": edges_chain(2), "figureNumber": 3},
        ], references=refs)
        self.assertIn("FIGURE_SEQUENCE", codes(bad_set.model_dump(by_alias=True, exclude_none=True)))

        # Phase 1 pilot rasters are hard-blocked unless re-authored via Track B.
        with self.assertRaises(RasterBlocked) as ctx:
            generate_track_a_ir("flowchart", [{"id": "n1", "label": "A", "image": "data:image/png;base64,AA=="}], [])
        self.assertEqual(ctx.exception.code, "RASTER_INPUT_BLOCKED")
        mutated = copy.deepcopy(base)
        mutated["metadata"]["raster"] = True
        self.assertIn("RASTER_INPUT", codes(mutated))

    def test_restricted_svg_grammar_forbids_unsafe_constructs_and_allows_permitted_tags(self):
        allowed = """<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="210mm" height="297mm" viewBox="0 0 210 297">
          <g id="geometry">
            <rect x="45" y="50" width="38" height="16" fill="none" stroke="#000000" stroke-width="0.35"/>
            <line x1="45" y1="70" x2="80" y2="70" stroke="#000000" stroke-width="0.25" fill="none"/>
            <polyline points="45,75 60,75 60,85" fill="none" stroke="#000000" stroke-width="0.25"/>
            <polygon points="90,50 110,50 100,66" fill="none" stroke="#000000" stroke-width="0.35"/>
            <circle cx="100" cy="100" r="8" fill="none" stroke="#000000" stroke-width="0.35"/>
            <ellipse cx="100" cy="130" rx="10" ry="4" fill="none" stroke="#000000" stroke-width="0.35"/>
            <path d="M 50 100 L 70 100 L 70 120 Z" fill="none" stroke="#000000" stroke-width="0.35"/>
          </g>
          <g id="labels">
            <text x="60" y="60" font-family="PatentSans" font-size="6" fill="#000000">Sensor</text>
          </g>
        </svg>"""
        self.assertEqual(validate_restricted_svg(allowed), [])
        self.assertIsNotNone(parse_restricted_svg(allowed))

        base = getattr(self, "_handoff_svg", None)
        if base is None:
            refs = ref_bindings(2)
            ir = generate_track_a_ir(
                "layered_stack", nodes_with_refs(2), edges_chain(2),
                title="Tray Control", catchword="Tray Control", references=refs,
            )
            base = generate_handoffs(ir, refs)[0]["templateSvg"]
            self._handoff_svg = base
        for snippet in [
            '<image href="data:image/png;base64,AAAA"/>',
            "<style>text { fill: red; }</style>",
            "<script>alert(1)</script>",
            "<filter id=\"f\"/>",
            "<linearGradient id=\"g\"/>",
            "<radialGradient id=\"g\"/>",
            "<mask id=\"m\"/>",
            "<pattern id=\"p\"/>",
            "<defs><rect width=\"1\" height=\"1\"/></defs>",
            "<use href=\"#x\"/>",
            "<foreignObject>",
        ]:
            with self.subTest(snippet=snippet):
                svg = base.replace('    <text ', snippet + '\n    <text ', 1)
                self.assertTrue(validate_restricted_svg(svg), snippet)
        # CSS / external refs / events are rejected as attributes.
        for attr in ['style="fill:black"', 'class="x"', 'href="https://example.test/x"', 'onclick="x()"']:
            with self.subTest(attr=attr):
                svg = base.replace('<g id="labels">', f'<g id="labels"><text x="50" y="60" {attr}>x</text>', 1)
                self.assertTrue(validate_restricted_svg(svg), attr)

    def test_handoff_template_roundtrip_forbidden_and_orphan_rejections(self):
        refs = ref_bindings(2)
        ir = generate_track_a_ir(
            "layered_stack", nodes_with_refs(2), edges_chain(2),
            title="Tray Control", catchword="Tray Control", references=refs,
        )
        handoffs = generate_handoffs(ir, refs)
        self.assertEqual(len(handoffs), 1)
        handoff = handoffs[0]
        for layer in ("guides", "geometry", "hatching", "connectors", "labels"):
            self.assertIn(f'<g id="{layer}">', handoff["templateSvg"])
        self.assertNotIn('<g id="figure-labels"', handoff["templateSvg"])
        self.assertNotIn('<g id="sheet-frame"', handoff["templateSvg"])
        self.assertIn('data-ref-id="REF-0001"', handoff["templateSvg"])
        self.assertIn('data-ref-id="REF-0002"', handoff["templateSvg"])
        self.assertEqual(handoff["manifest"]["fixedLayers"], ["guides", "geometry", "hatching", "connectors", "labels"])
        self.assertEqual(handoff["manifest"]["platformRetainedLayers"], ["figure-labels", "sheet-frame"])
        self.assertEqual([r["dataRefId"] for r in handoff["manifest"]["refs"]], ["REF-0001", "REF-0002"])
        self.assertEqual(handoff["svgSha256"], sha256(handoff["templateSvg"].encode()).hexdigest())
        # Deterministic templates/manifests.
        self.assertEqual(generate_handoffs(ir, refs)[0]["templateSvg"], handoff["templateSvg"])
        self.assertEqual(generate_handoffs(ir, refs)[0]["manifest"], handoff["manifest"])

        valid = validate_track_b_svg(handoff["templateSvg"], handoff["manifest"], refs)
        self.assertTrue(valid["ok"], valid.get("violations"))
        self.assertTrue(valid["preflight"]["ok"])
        self.assertEqual(validate_pdfa(valid["pdfa"], expected_sheets=1), [])
        self.assertEqual(validate_ir(valid["trackB_ir"]), [])
        tags, bitmap = parse_tiff(valid["tiffPages"][0])
        self.assertEqual((bitmap.width, bitmap.height), (A4_TIFF_WIDTH, A4_TIFF_HEIGHT))
        self.assertEqual(tags["compression"], 4)
        self.assertTrue(tags["single_strip"])
        valid_again = validate_track_b_svg(handoff["templateSvg"], handoff["manifest"], refs)
        self.assertEqual(valid_again["pdfa"], valid["pdfa"])
        self.assertEqual(valid_again["irSha256"], valid["irSha256"])

        svg = handoff["templateSvg"]
        cases = [
            (svg.replace('<g id="labels">', '<g id="labels"><image href="data:image/png;base64,AA=="/>'), "FORBIDDEN_SVG_TAG"),
            (svg.replace('>Sensor<', '>999<'), "ORPHAN_NUMERAL"),
            (svg.replace('data-ref-id="REF-0002"', 'data-ref-id="REF-0099"', 1), "UNDECLARED_REFERENCE_NUMERAL"),
            (re.sub(r'\sdata-ref-id="REF-0002"', '', svg), "MISSING_REFERENCE_NUMERAL"),
            (svg.replace('stroke-width="0.35"', 'stroke-width="0.60"', 1), "LINE_WEIGHT"),
            (svg.replace('font-size="6"', 'font-size="4"', 1), "CAP_HEIGHT"),
            (svg.replace('<g id="guides">', '<g id="sheet-frame"/>\n  <g id="guides">', 1), "PLATFORM_LAYER_FORBIDDEN"),
            (svg.replace('<g id="connectors">', '<g id="connectors"><rect x="45" y="50" width="10" height="10" stroke="#000000" stroke-width="0.25" fill="none"/>', 1), "FORBIDDEN_SVG_TAG"),
        ]
        for tampered, expected in cases:
            with self.subTest(expected=expected):
                result = validate_track_b_svg(tampered, handoff["manifest"], refs)
                self.assertFalse(result["ok"])
                self.assertIn(expected, {v["code"] for v in result["violations"]}, result["violations"])
        # Remove a required fixed layer.
        without_guides = re.sub(r'  <g id="guides">.*?  </g>\n', '', svg, count=1, flags=re.S)
        missing = validate_track_b_svg(without_guides, handoff["manifest"], refs)
        self.assertFalse(missing["ok"])
        self.assertIn("FIXED_LAYER", {v["code"] for v in missing["violations"]})

        # Hatch spacing + alternating adjacent part rules on hand-built restricted SVG.
        def hatch_svg(second_angle: int, spacing: float = 1.5) -> str:
            def group(part_id: str, angle: int, offset: float, adjacent: str = "") -> str:
                adj = f' data-adjacent-to="{adjacent}"' if adjacent else ""
                lines = []
                import math as _math
                theta = _math.radians(angle)
                dx, dy = _math.cos(theta), _math.sin(theta)
                nx, ny = -dy, dx
                cx, cy = 80.0, 80.0
                for index in range(3):
                    c = offset + index * spacing
                    px, py = cx + nx * c, cy + ny * c
                    p1 = (round(px - dx * 30, 4), round(py - dy * 30, 4))
                    p2 = (round(px + dx * 30, 4), round(py + dy * 30, 4))
                    lines.append(
                        f'<line x1="{p1[0]}" y1="{p1[1]}" x2="{p2[0]}" y2="{p2[1]}" '
                        'stroke="#000000" stroke-width="0.18" fill="none"/>'
                    )
                return (
                    f'<g data-part-id="{part_id}" data-hatch-angle="{angle}" '
                    f'data-hatch-spacing="{spacing}"{adj}>' + "".join(lines) + "</g>"
                )
            return (
                '<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="210mm" height="297mm" viewBox="0 0 210 297">'
                '<g id="guides"/><g id="geometry"><rect x="45" y="50" width="30" height="12" fill="none" stroke="#000000" stroke-width="0.35"/></g>'
                f'<g id="hatching">{group("P1", 45, 20.0)}{group("P2", second_angle, 20.0, "P1")}</g>'
                '<g id="connectors"/><g id="labels"><text x="60" y="70" font-family="PatentSans" font-size="6" fill="#000000">Tray</text></g></svg>'
            )
        manifest = {
            "version": "drawing-handoff.v1", "profile": "INDIA", "applicant": "SYNTHETIC APPLICANT",
            "title": "Hatch Test", "template": "layered_stack", "sheetNumber": 1, "sheetCount": 1,
            "figureNumber": 1, "figureLabel": "FIG. 1", "catchword": "Hatch Test",
            "fixedLayers": ["guides", "geometry", "hatching", "connectors", "labels"],
            "refs": [], "registry": [],
        }
        alternating = validate_track_b_svg(hatch_svg(135), manifest, [], render=False)
        self.assertTrue(alternating["ok"], alternating.get("violations"))
        same_angle = validate_track_b_svg(hatch_svg(45), manifest, [], render=False)
        self.assertIn("HATCH_ALTERNATION", {v["code"] for v in same_angle["violations"]})
        tight = validate_track_b_svg(hatch_svg(135, spacing=0.5), manifest, [], render=False)
        self.assertIn("HATCH_SPACING", {v["code"] for v in tight["violations"]})

    def test_pixel_preflight_rejects_blank_clipped_thin_and_tight_hatch(self):
        refs = ref_bindings(2)
        ir = generate_track_a_ir(
            "layered_stack", nodes_with_refs(2), edges_chain(2),
            title="Tray Control", catchword="Tray Control", references=refs,
        )
        rendered = render_track_a(ir)
        tags, bitmap = parse_tiff(rendered["tiffPages"][0])
        report, violations = preflight_bitmap(bitmap, hatch_regions=rendered["hatchRegions"])
        self.assertEqual(violations, [])
        self.assertTrue(report["checks"]["strokesOk"])
        self.assertTrue(report["checks"]["capHeightOk"])

        blank = Bitmap(A4_TIFF_WIDTH, A4_TIFF_HEIGHT, tuple(0 for _ in range(A4_TIFF_HEIGHT)))
        _, blank_violations = preflight_bitmap(blank)
        self.assertIn("BLANK_SHEET", {v["code"] for v in blank_violations})

        row_black = (1 << A4_TIFF_WIDTH) - 1
        clipped_rows = [0] * A4_TIFF_HEIGHT
        clipped_rows[0] = row_black
        clipped = Bitmap(A4_TIFF_WIDTH, A4_TIFF_HEIGHT, tuple(clipped_rows))
        _, clipped_violations = preflight_bitmap(clipped)
        self.assertIn("CLIPPED_SHEET", {v["code"] for v in clipped_violations})

        # One-pixel horizontal stroke within the safe box: ink >= 200px but thickness < 2px.
        thin_rows = [0] * A4_TIFF_HEIGHT
        thin_mask = 0
        for x in range(600, 1400):
            thin_mask |= 1 << (A4_TIFF_WIDTH - 1 - x)
        thin_rows[700] = thin_mask
        thin = Bitmap(A4_TIFF_WIDTH, A4_TIFF_HEIGHT, tuple(thin_rows))
        report, thin_violations = preflight_bitmap(thin, two_thirds=False)
        self.assertLess(report["metrics"]["minStrokePx"], 2)
        self.assertIn("STROKE_TOO_THIN", {v["code"] for v in thin_violations})

        # Hatch lines 6px apart at 45° => perpendicular 4.2px < 9px.
        pattern = 0
        for index in range(40):
            x = 610 + index * 6
            pattern |= 1 << (A4_TIFF_WIDTH - 1 - x)
        hatch_rows = [0] * A4_TIFF_HEIGHT
        for y in range(600, 701):
            hatch_rows[y] = pattern
        hatch_bitmap = Bitmap(A4_TIFF_WIDTH, A4_TIFF_HEIGHT, tuple(hatch_rows))
        _, hatch_violations = preflight_bitmap(
            hatch_bitmap,
            hatch_regions=[{
                "sheetNumber": 1, "partId": "P1",
                "bboxMm": {"x": 52.0, "y": 50.0, "width": 25.0, "height": 10.0},
                "angle": 45, "spacingMm": 0.8,
            }],
            two_thirds=False,
        )
        self.assertIn("HATCH_SPACING_TOO_SMALL", {v["code"] for v in hatch_violations})

    def test_pdfa_markers_reject_version_color_and_metadata_tampering(self):
        ir = generate_track_a_ir(
            "flowchart", nodes_with_refs(2), edges_chain(2),
            title="Tray Control", catchword="Tray Control", references=ref_bindings(2),
        )
        pdf = render_track_a(ir, run_preflight=False)["pdfa"]
        self.assertEqual(validate_pdfa(pdf, expected_sheets=1), [])
        mutations = [
            (pdf.replace(b"%PDF-1.4", b"%PDF-1.7", 1), "PDF_VERSION"),
            (pdf.replace(b"/DestOutputProfile", b"/DeviceRGB /DestOutputProfile", 1), "COLOR_SPACE"),
            (pdf.replace(b"<pdfaid:part>1</pdfaid:part>", b"<pdfaid:part>2</pdfaid:part>", 1), "PDFA_VERSION"),
            (pdf.replace(b"/FontFile2", b"/FontFile3", 1), "FONT_EMBED"),
            (pdf.replace(b"/Type /Catalog", b"/Type /Catalog /Annots []", 1), "ANNOTATIONS"),
        ]
        for tampered, expected in mutations:
            with self.subTest(expected=expected):
                codes = {v["code"] for v in validate_pdfa(tampered, expected_sheets=1)}
                self.assertIn(expected, codes)

    def test_us_pct_india_adapters(self):
        refs = ref_bindings(2)
        specs = [
            {"template": "flowchart", "nodes": nodes_with_refs(2), "edges": edges_chain(2),
             "figureNumber": 1, "catchword": "First View"},
            {"template": "state_machine", "nodes": nodes_with_refs(2), "edges": edges_chain(2),
             "figureNumber": 2, "catchword": "Second View"},
        ]
        for profile in ("US", "PCT", "INDIA"):
            with self.subTest(profile=profile):
                aset = generate_track_a_set(specs, profile=profile, title="Adapter Test", references=refs)
                result = render_track_a(aset, run_preflight=False)
                text = " ".join(pdftotext(result["pdfa"]).split())
                self.assertEqual(validate_pdfa(result["pdfa"], expected_sheets=2), [])
                self.assertEqual(len(result["sheetMeta"]), 2)
                if profile == "US":
                    self.assertIn("1/2", text)
                    self.assertIn("2/2", text)
                    self.assertIn("FIG. 1", text)
                    self.assertIn("FIG. 2", text)
                    self.assertTrue(result["sheetMeta"][0]["sheetLabelInsideSight"])
                elif profile == "PCT":
                    self.assertIn("1/2", text)
                    self.assertIn("2/2", text)
                    self.assertTrue(result["sheetMeta"][0]["sheetLabelOutsideMargin"])
                else:
                    self.assertIn("APPLICANT: SYNTHETIC APPLICANT", text)
                    self.assertIn("Sheet 1 of 2", text)
                    self.assertIn("Sheet 2 of 2", text)
                    self.assertEqual(result["sheetMeta"][0]["signatureBoxMm"],
                                     {"x": 130.0, "y": 273.0, "width": 60.0, "height": 17.0})
        # US sole view suppresses FIG.
        us_single = generate_track_a_ir(
            "flowchart", nodes_with_refs(2), edges_chain(2),
            title="Sole View", catchword="Sole View", profile="US", references=refs,
        )
        single = render_track_a(us_single, run_preflight=False)
        text = " ".join(pdftotext(single["pdfa"]).split())
        self.assertNotIn("FIG.", text)
        self.assertIn("1/1", text)
        self.assertTrue(single["sheetMeta"][0]["soleViewFigureSuppressed"])

    def test_reference_registry_prose_anchors_and_parity_oracle(self):
        binding = ReferenceBinding(
            refId="REF.0012", numeral=12,
            kgNodeIds=["KG.N0012"], claimElementIds=["C1.E1"],
            paragraphAnchors=["P.0002"], figureIds=["FIG.1"],
        )
        us = typed_prose_anchor("US", "REF.0012", "claim_element", "C1.E1", 12)
        india = typed_prose_anchor("INDIA", "REF.0012", "claim_element", "C1.E1", 12)
        pct = typed_prose_anchor("PCT", "REF.0012", "claim_element", "C1.E1", 12)
        self.assertNotEqual(us, india)
        self.assertNotEqual(us, pct)
        self.assertIn("|12}}", us)
        self.assertIn("|(12)}}", india)
        review = f"The sensor {us} couples to the controller."
        filing = f"The sensor {india} couples to the controller."
        self.assertEqual(strip_prose_anchors(review), "The sensor 12 couples to the controller.")
        self.assertEqual(assert_parity(review, filing), "The sensor 12 couples to the controller.")
        self.assertEqual(validate_prose_anchors(review, [binding]), [])
        orphan = validate_prose_anchors(
            typed_prose_anchor("US", "REF.0099", "claim_element", "C2.E1", 99), [binding],
        )
        self.assertIn("ORPHAN_REFERENCE_NUMERAL", {v["code"] for v in orphan})
        mismatch = validate_prose_anchors(
            "{{US:REF.0012:claim_element:C1.E1|13}}", [binding],
        )
        self.assertIn("REF_NUMERAL_MISMATCH", {v["code"] for v in mismatch})


@unittest.skipUnless(ADMIN_URL, "set PATENT_TEST_ADMIN_DATABASE_URL to an isolated test server's admin DSN")
class ReferenceRegistryDatabaseTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if urlsplit(ADMIN_URL).hostname not in {"localhost", "127.0.0.1"}:
            raise ValueError("Use a disposable localhost Postgres cluster.")
        cls.dbname = f"drawing_refs_{uuid4().hex}"
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("CREATE DATABASE {}").format(sql.Identifier(cls.dbname)))
        cls.addClassCleanup(cls.drop_database)
        with psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True) as owner:
            owner.execute((ROOT / "db/bootstrap-roles.sql").read_text())
        with psycopg.connect(ADMIN_URL, dbname=cls.dbname, autocommit=True) as owner:
            owner.execute("SET ROLE patent_schema")
            for migration in sorted((ROOT / "db/migrations").glob("*.sql")):
                owner.execute(migration.read_text())

    @classmethod
    def drop_database(cls):
        with psycopg.connect(ADMIN_URL, autocommit=True) as admin:
            admin.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(cls.dbname)))

    def web_connection(self):
        conn = psycopg.connect(ADMIN_URL, dbname=self.dbname, autocommit=False, row_factory=dict_row)
        conn.execute("SET ROLE patent_web")
        return conn

    def test_allocate_reference_numerals_is_monotonic_revision_bound_and_never_reused(self):
        with self.web_connection() as conn:
            with conn.cursor() as cur:
                cur.execute(
                    "SELECT * FROM patent.provision_identity('user_reg','org_reg','tenant_owner','Registry Firm', %s)",
                    ("2026-02-01T10:00:00Z",),
                )
                tenant = cur.fetchone()
                tenant_id = tenant["tenant_id"]
                cur.execute(
                    "SELECT set_config('app.tenant_id',%s,true), set_config('app.user_id',%s,true), set_config('app.now',%s,true)",
                    (str(tenant_id), "user_reg", "2026-02-01T10:00:00Z"),
                )
                matter_id = str(uuid4())
                cur.execute(
                    """INSERT INTO patent.matters
                       (matter_id, tenant_id, title, owner_user_id, created_by_user_id, created_at, updated_at)
                       VALUES (%s,%s,'Registry Matter','user_reg','user_reg',%s,%s)""",
                    (matter_id, tenant_id, "2026-02-01T10:00:00Z", "2026-02-01T10:00:00Z"),
                )
                cur.execute(
                    """INSERT INTO patent.matter_members
                       (member_id, tenant_id, matter_id, user_id, role, is_external_guest, granted_by_user_id, created_at)
                       VALUES (%s,%s,%s,'user_reg','matter_lead',false,'user_reg',%s)""",
                    (str(uuid4()), tenant_id, matter_id, "2026-02-01T10:00:00Z"),
                )
                revision_id = str(uuid4())
                cur.execute(
                    """INSERT INTO patent.drawing_revisions
                       (revision_id, tenant_id, matter_id, revision_number, track, sheet_number, sheet_count,
                        profile, drawing_ir, ir_canonical, ir_sha256, svg, svg_sha256, pdfa, pdf_sha256,
                        created_by_user_id, created_at)
                       VALUES (%s,%s,%s,1,'A',1,1,'INDIA','{}'::jsonb,'{}',%s,'<svg/>',%s,%s,%s,'user_reg',%s)""",
                    (
                        revision_id, tenant_id, matter_id, "a" * 64, "b" * 64, b"%PDF-1.4", "c" * 64,
                        "2026-02-01T10:00:00Z",
                    ),
                )
                cur.execute(
                    "SELECT ref_id, numeral FROM patent.allocate_reference_numeral(%s,%s,%s,%s,%s,%s,%s)",
                    (matter_id, revision_id, ["KG.N0001"], ["C1.E1"], ["P.0002"], ["FIG.1"], "2026-02-01T10:00:00Z"),
                )
                first = cur.fetchone()
                self.assertEqual((first["ref_id"], first["numeral"]), ("REF.0001", 1))
                cur.execute(
                    "SELECT ref_id, numeral FROM patent.allocate_reference_numeral(%s,%s,%s,%s,%s,%s,%s)",
                    (matter_id, revision_id, ["KG.N0002"], ["C1.E2"], ["P.0003"], ["FIG.1"], "2026-02-01T10:00:00Z"),
                )
                second = cur.fetchone()
                self.assertEqual((second["ref_id"], second["numeral"]), ("REF.0002", 2))
                conn.commit()
                cur.execute(
                    "SELECT set_config('app.tenant_id',%s,true), set_config('app.user_id',%s,true), set_config('app.now',%s,true)",
                    (str(tenant_id), "user_reg", "2026-02-01T10:00:00Z"),
                )
                cur.execute(
                    """SELECT numeral, ref_id, bound_revision_id, kg_node_ids, claim_element_ids,
                              paragraph_anchors, figure_ids
                         FROM patent.reference_numerals WHERE matter_id = %s ORDER BY numeral""",
                    (matter_id,),
                )
                rows = cur.fetchall()
                self.assertEqual([row["ref_id"] for row in rows], ["REF.0001", "REF.0002"])
                self.assertEqual([str(row["bound_revision_id"]) for row in rows], [revision_id, revision_id])
                self.assertEqual(rows[0]["kg_node_ids"], ["KG.N0001"])
                self.assertEqual(rows[0]["claim_element_ids"], ["C1.E1"])
                self.assertEqual(rows[0]["paragraph_anchors"], ["P.0002"])
                self.assertEqual(rows[0]["figure_ids"], ["FIG.1"])
                # Reusing or lowering a numeral is rejected by the monotonic trigger.
                self.assertRaises(
                    psycopg.Error,
                    lambda: cur.execute(
                        """INSERT INTO patent.reference_numerals
                           (tenant_id, matter_id, numeral, ref_id, created_by_user_id, created_at)
                           VALUES (%s,%s,1,'REF.0001','user_reg',%s)""",
                        (tenant_id, matter_id, "2026-02-01T10:00:00Z"),
                    ),
                )
                conn.rollback()
                cur.execute(
                    "SELECT set_config('app.tenant_id',%s,true), set_config('app.user_id',%s,true), set_config('app.now',%s,true)",
                    (str(tenant_id), "user_reg", "2026-02-01T10:00:00Z"),
                )
                cur.execute(
                    "SELECT ref_id, numeral FROM patent.allocate_reference_numeral(%s,NULL,%s,%s,%s,%s,%s)",
                    (matter_id, ["KG.N0003"], ["C2.E1"], ["P.0004"], ["FIG.2"], "2026-02-01T10:00:00Z"),
                )
                third = cur.fetchone()
                self.assertEqual((third["ref_id"], third["numeral"]), ("REF.0003", 3))
                conn.commit()
                # Append-only and no DELETE privilege for web role.
                with self.assertRaises(psycopg.Error) as ctx:
                    cur.execute("UPDATE patent.reference_numerals SET numeral = 9 WHERE matter_id = %s", (matter_id,))
                self.assertTrue(
                    "append_only_table" in str(ctx.exception) or getattr(ctx.exception, "sqlstate", None) == "42501",
                    str(ctx.exception),
                )
                conn.rollback()
                with self.assertRaises(psycopg.Error) as acl:
                    cur.execute("DELETE FROM patent.reference_numerals WHERE matter_id = %s", (matter_id,))
                self.assertEqual(getattr(acl.exception, "sqlstate", None), "42501")


if __name__ == "__main__":
    unittest.main()
