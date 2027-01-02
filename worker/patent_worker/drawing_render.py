"""Pure-vector PDF/A-1b drawing renderer, Poppler 300-DPI TIFF preflight and
pure-Python CCITT Group 4 TIFF codec.

No raster libraries, no network, no model calls and never LibreOffice.
"""

from __future__ import annotations

import base64
import json
import math
import os
import re
import shutil
import struct
import subprocess
import tempfile
import zlib
from dataclasses import dataclass
from typing import Any, Iterable, Mapping, Sequence

from .drawing_ir import (
    CAP_HEIGHT_RATIO,
    DrawingEdge,
    DrawingError,
    DrawingFormatError,
    DrawingNode,
    DrawingSet,
    DrawingSheet,
    HatchPart,
    LINE_WEIGHTS,
    LayoutOverflow,
    MAX_WEIGHT_MM,
    MIN_CAP_HEIGHT_MM,
    MIN_WEIGHT_MM,
    PAGE_HEIGHT_MM,
    PAGE_WIDTH_MM,
    PLATFORM_LAYERS,
    SAFE_HEIGHT_MM,
    SAFE_WIDTH_MM,
    SAFE_X0,
    SAFE_X1,
    SAFE_Y0,
    SAFE_Y1,
    TextLabel,
    canonical_ir,
    generate_hatch_lines,
    ir_hash,
    normalize_ir,
    validate_or_raise,
)

MM_TO_PT = 72.0 / 25.4
A4_WIDTH_PT = PAGE_WIDTH_MM * MM_TO_PT
A4_HEIGHT_PT = PAGE_HEIGHT_MM * MM_TO_PT
MAX_PDF_BYTES = 25 * 1024 * 1024
A4_TIFF_WIDTH = 2480
A4_TIFF_HEIGHT = 3508
RENDERER_VERSION = "patent-drawing-renderer-v1"
FONT_NAME = "PatentSans-Regular"

# ---------------------------------------------------------------------------
# Embedded pinned sans-serif TrueType subset (5x7 block sans)
# ---------------------------------------------------------------------------

_FONT_PATTERNS: dict[str, tuple[str, ...]] = {
    " ": (".....",) * 7,
    "0": (".###.", "#...#", "#..##", "#.#.#", "##..#", "#...#", ".###."),
    "1": ("..#..", ".##..", "..#..", "..#..", "..#..", "..#..", ".###."),
    "2": (".###.", "#...#", "....#", "...#.", "..#..", ".#...", "#####"),
    "3": ("####.", "....#", "....#", ".###.", "....#", "....#", "####."),
    "4": ("...#.", "..##.", ".#.#.", "#..#.", "#####", "...#.", "...#."),
    "5": ("#####", "#....", "####.", "....#", "....#", "#...#", ".###."),
    "6": ("..##.", ".#...", "#....", "####.", "#...#", "#...#", ".###."),
    "7": ("#####", "....#", "...#.", "..#..", ".#...", ".#...", ".#..."),
    "8": (".###.", "#...#", "#...#", ".###.", "#...#", "#...#", ".###."),
    "9": (".###.", "#...#", "#...#", ".####", "....#", "...#.", ".##.."),
    "A": (".###.", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"),
    "B": ("####.", "#...#", "#...#", "####.", "#...#", "#...#", "####."),
    "C": (".###.", "#...#", "#....", "#....", "#....", "#...#", ".###."),
    "D": ("####.", "#...#", "#...#", "#...#", "#...#", "#...#", "####."),
    "E": ("#####", "#....", "#....", "####.", "#....", "#....", "#####"),
    "F": ("#####", "#....", "#....", "####.", "#....", "#....", "#...."),
    "G": (".###.", "#...#", "#....", "#.###", "#...#", "#...#", ".####"),
    "H": ("#...#", "#...#", "#...#", "#####", "#...#", "#...#", "#...#"),
    "I": (".###.", "..#..", "..#..", "..#..", "..#..", "..#..", ".###."),
    "J": ("..###", "...#.", "...#.", "...#.", "...#.", "#..#.", ".##.."),
    "K": ("#...#", "#..#.", "#.#..", "##...", "#.#..", "#..#.", "#...#"),
    "L": ("#....", "#....", "#....", "#....", "#....", "#....", "#####"),
    "M": ("#...#", "##.##", "#.#.#", "#.#.#", "#...#", "#...#", "#...#"),
    "N": ("#...#", "##..#", "#.#.#", "#..##", "#...#", "#...#", "#...#"),
    "O": (".###.", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."),
    "P": ("####.", "#...#", "#...#", "####.", "#....", "#....", "#...."),
    "Q": (".###.", "#...#", "#...#", "#...#", "#.#.#", "#..#.", ".##.#"),
    "R": ("####.", "#...#", "#...#", "####.", "#.#..", "#..#.", "#...#"),
    "S": (".####", "#....", "#....", ".###.", "....#", "....#", "####."),
    "T": ("#####", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."),
    "U": ("#...#", "#...#", "#...#", "#...#", "#...#", "#...#", ".###."),
    "V": ("#...#", "#...#", "#...#", "#...#", "#...#", ".#.#.", "..#.."),
    "W": ("#...#", "#...#", "#...#", "#.#.#", "#.#.#", "##.##", "#...#"),
    "X": ("#...#", "#...#", ".#.#.", "..#..", ".#.#.", "#...#", "#...#"),
    "Y": ("#...#", "#...#", ".#.#.", "..#..", "..#..", "..#..", "..#.."),
    "Z": ("#####", "....#", "...#.", "..#..", ".#...", "#....", "#####"),
    ".": (".....", ".....", ".....", ".....", ".....", "..#..", "..#.."),
    ",": (".....", ".....", ".....", ".....", "..#..", "..#..", ".#..."),
    ":": (".....", "..#..", "..#..", ".....", "..#..", "..#..", "....."),
    ";": (".....", "..#..", "..#..", ".....", "..#..", "..#..", ".#..."),
    "-": (".....", ".....", ".....", "#####", ".....", ".....", "....."),
    "_": (".....", ".....", ".....", ".....", ".....", ".....", "#####"),
    "/": ("....#", "....#", "...#.", "..#..", ".#...", "#....", "#...."),
    "\\": ("#....", "#....", ".#...", "..#..", "...#.", "....#", "....#"),
    "(": ("...#.", "..#..", ".#...", ".#...", ".#...", "..#..", "...#."),
    ")": (".#...", "..#..", "...#.", "...#.", "...#.", "..#..", ".#..."),
    "[": (".###.", ".#...", ".#...", ".#...", ".#...", ".#...", ".###."),
    "]": (".###.", "...#.", "...#.", "...#.", "...#.", "...#.", ".###."),
    "+": (".....", "..#..", "..#..", "#####", "..#..", "..#..", "....."),
    "=": (".....", ".....", "#####", ".....", "#####", ".....", "....."),
    "<": ("...#.", "..#..", ".#...", "#....", ".#...", "..#..", "...#."),
    ">": (".#...", "..#..", "...#.", "....#", "...#.", "..#..", ".#..."),
    "!": ("..#..", "..#..", "..#..", "..#..", "..#..", ".....", "..#.."),
    "?": (".###.", "#...#", "....#", "...#.", "..#..", ".....", "..#.."),
    "'": ("..#..", "..#..", ".#...", ".....", ".....", ".....", "....."),
    '"': (".#.#.", ".#.#.", ".#.#.", ".....", ".....", ".....", "....."),
    "#": (".#.#.", ".#.#.", "#####", ".#.#.", "#####", ".#.#.", ".#.#."),
    "%": ("##..#", "##.#.", "...#.", "..#..", ".#...", ".#.##", "#..##"),
    "&": (".##..", "#..#.", "#..#.", ".##..", "#.#.#", "#..#.", ".##.#"),
    "*": (".....", "..#..", "#.#.#", ".###.", "#.#.#", "..#..", "....."),
    "@": (".###.", "#...#", "#.###", "#.#.#", "#.###", "#....", ".###."),
    "|": ("..#..", "..#..", "..#..", "..#..", "..#..", "..#..", "..#.."),
    "~": (".....", ".....", ".##.#", "#..#.", ".....", ".....", "....."),
    "^": ("..#..", ".#.#.", "#...#", ".....", ".....", ".....", "....."),
    "$": ("..#..", ".####", "#.#..", ".###.", "..#.#", "####.", "..#.."),
}


def _glyph_pattern(char: str) -> tuple[str, ...]:
    if char in _FONT_PATTERNS:
        return _FONT_PATTERNS[char]
    upper = char.upper()
    if upper in _FONT_PATTERNS:
        return _FONT_PATTERNS[upper]
    return (".....",) * 7


def _build_glyph(pattern: tuple[str, ...]) -> bytes:
    rectangles: list[tuple[int, int, int, int]] = []
    for row_index, row in enumerate(pattern):
        col = 0
        while col < 5:
            if row[col] == "#":
                start = col
                while col < 5 and row[col] == "#":
                    col += 1
                x_left = 50 + start * 100
                x_right = 50 + col * 100
                y_top = 700 - row_index * 100
                y_bottom = y_top - 100
                rectangles.append((x_left, y_bottom, x_right, y_top))
            else:
                col += 1
    if not rectangles:
        return b""
    contours: list[list[tuple[int, int]]] = []
    for x0, y0, x1, y1 in rectangles:
        # Clockwise outer contour in TrueType coordinates (y up).
        contours.append([(x0, y0), (x0, y1), (x1, y1), (x1, y0)])
    xs = [p[0] for c in contours for p in c]
    ys = [p[1] for c in contours for p in c]
    out = bytearray()
    out += struct.pack(">hhhhh", len(contours), min(xs), min(ys), max(xs), max(ys))
    point_count = 0
    for contour in contours:
        point_count += len(contour)
        out += struct.pack(">H", point_count - 1)
    out += struct.pack(">H", 0)  # instructionLength
    flags = bytearray()
    x_coords = bytearray()
    y_coords = bytearray()
    prev_x = prev_y = 0
    for contour in contours:
        for x, y in contour:
            flags.append(0x01)  # on-curve, 16-bit deltas
            x_coords += struct.pack(">h", x - prev_x)
            y_coords += struct.pack(">h", y - prev_y)
            prev_x, prev_y = x, y
    out += flags + x_coords + y_coords
    return bytes(out)


def _ttf_checksum(data: bytes) -> int:
    padded = data + b"\x00" * ((-len(data)) % 4)
    return sum(struct.unpack(f">{len(padded) // 4}I", padded)) & 0xFFFFFFFF


def _build_ttf() -> bytes:
    codepoints = list(range(32, 127))
    glyphs: list[bytes] = [_build_glyph(("#####", "#...#", "#...#", "#...#", "#...#", "#...#", "#####"))]
    for code in codepoints:
        glyphs.append(_build_glyph(_glyph_pattern(chr(code))))
    num_glyphs = len(glyphs)
    glyf = bytearray()
    loca = bytearray()
    offsets: list[int] = []
    for glyph in glyphs:
        offsets.append(len(glyf))
        loca += struct.pack(">I", len(glyf))
        glyf += glyph
        if len(glyf) % 2:
            glyf += b"\x00"
    offsets.append(len(glyf))
    loca += struct.pack(">I", len(glyf))

    # cmap format 4 mapping 0x20..0x7E -> glyph 1..95
    seg_count = 2
    end_codes = [0x7E, 0xFFFF]
    start_codes = [0x20, 0xFFFF]
    id_deltas = [(1 - 0x20) & 0xFFFF, 0x0001]
    id_range_offsets = [0, 0]
    sub = bytearray()
    sub += struct.pack(">HHHHHHH", 4, 0, 0, 0, 0, 0, 0)  # patched later
    sub = bytearray()
    sub += struct.pack(">H", 4)
    length_pos = len(sub)
    sub += struct.pack(">H", 0)
    sub += struct.pack(">H", 0)
    sub += struct.pack(">HHHH", seg_count * 2, 4, 1, 0)
    for value in end_codes:
        sub += struct.pack(">H", value)
    sub += struct.pack(">H", 0)
    for value in start_codes:
        sub += struct.pack(">H", value)
    for value in id_deltas:
        sub += struct.pack(">H", value)
    for value in id_range_offsets:
        sub += struct.pack(">H", value)
    struct.pack_into(">H", sub, length_pos, len(sub))
    cmap = bytearray(struct.pack(">HH", 0, 1) + struct.pack(">HHI", 3, 1, 12) + sub)

    # hmtx: 96 glyphs, advance 600, lsb 50
    hmtx = b"".join(struct.pack(">Hh", 600, 50) for _ in range(num_glyphs))
    maxp = bytearray(struct.pack(">IH", 0x00010000, num_glyphs))
    maxp += struct.pack(">HHHHHHHHHHHHH", 35, 140, 0, 0, 2, 0, 0, 0, 0, 0, 0, 0, 0)

    hhea = bytearray()
    hhea += struct.pack(">I", 0x00010000)
    hhea += struct.pack(">hhh", 800, -200, 0)
    hhea += struct.pack(">H", 600)
    hhea += struct.pack(">hhh", 50, 0, 550)
    hhea += struct.pack(">hhh", 1, 0, 0)
    hhea += struct.pack(">hhhh", 0, 0, 0, 0)
    hhea += struct.pack(">hH", 0, num_glyphs)

    # Fixed timestamp 2026-01-01T00:00:00Z in TrueType epoch (1904).
    tt_time = 3858796800
    head = bytearray()
    head += struct.pack(">II", 0x00010000, 0x00010000)
    head += struct.pack(">I", 0)  # checkSumAdjustment patched later
    head += struct.pack(">I", 0x5F0F3CF5)
    head += struct.pack(">HH", 0x000B, 1000)
    head += struct.pack(">QQ", tt_time, tt_time)
    head += struct.pack(">hhhh", 50, 0, 550, 700)
    head += struct.pack(">HH", 0, 8)
    head += struct.pack(">hhh", 2, 1, 0)

    os2 = bytearray()
    os2 += struct.pack(">H", 0)  # version
    os2 += struct.pack(">h", 600)  # xAvgCharWidth
    os2 += struct.pack(">HH", 400, 5)
    os2 += struct.pack(">HH", 0, 0)
    os2 += struct.pack(">hhhhhh", 650, 600, 0, 75, 650, 600)
    os2 += struct.pack(">hh", 0, 350)
    os2 += struct.pack(">hh", 50, 300)
    os2 += struct.pack(">h", 0)
    os2 += bytes([2, 0, 5, 3, 0, 0, 0, 0, 0, 0])
    os2 += struct.pack(">IIII", 0, 0, 0, 0)
    os2 += b"PTNT"
    os2 += struct.pack(">HHH", 0x0040, 0x20, 0x7E)
    os2 += struct.pack(">hhhHH", 800, -200, 0, 800, 200)
    os2 += struct.pack(">II", 0, 0)

    def utf16(text: str) -> bytes:
        return text.encode("utf-16-be")

    name_entries = [
        (1, "PatentSans"),
        (2, "Regular"),
        (3, "PatentSans-Regular-1.0"),
        (4, "PatentSans-Regular"),
        (6, "PatentSans-Regular"),
    ]
    strings = b""
    records = bytearray()
    for name_id, text in name_entries:
        encoded = utf16(text)
        records += struct.pack(">HHHHHH", 3, 1, 0x0409, name_id, len(encoded), len(strings))
        strings += encoded
    name = bytearray(struct.pack(">HHH", 0, len(name_entries), 6 + 12 * len(name_entries)))
    name += records
    name += strings

    post = struct.pack(">I", 0x00030000)
    post += struct.pack(">i", 0)  # italicAngle
    post += struct.pack(">hh", -100, 50)
    post += struct.pack(">IIII", 0, 0, 0, 0)

    tables = {
        "OS/2": bytes(os2),
        "cmap": bytes(cmap),
        "glyf": bytes(glyf),
        "head": bytes(head),
        "hhea": bytes(hhea),
        "hmtx": hmtx,
        "loca": bytes(loca),
        "maxp": bytes(maxp),
        "name": bytes(name),
        "post": post,
    }
    tags = sorted(tables)
    num_tables = len(tags)
    entry_selector = int(math.floor(math.log2(num_tables)))
    search_range = (2 ** entry_selector) * 16
    range_shift = num_tables * 16 - search_range
    header = struct.pack(">IHHHH", 0x00010000, num_tables, search_range, entry_selector, range_shift)
    directory_len = 12 + 16 * num_tables
    offset = directory_len
    records_bytes = bytearray()
    data_bytes = bytearray()
    head_offset = None
    for tag in tags:
        data = tables[tag]
        if tag == "head":
            head_offset = offset
        records_bytes += tag.encode("ascii") + struct.pack(">III", _ttf_checksum(data), offset, len(data))
        padded = data + b"\x00" * ((-len(data)) % 4)
        data_bytes += padded
        offset += len(padded)
    font = bytearray(header + records_bytes + data_bytes)
    total_checksum = _ttf_checksum(bytes(font))
    adjustment = (0xB1B0AFBA - total_checksum) & 0xFFFFFFFF
    assert head_offset is not None
    struct.pack_into(">I", font, head_offset + 8, adjustment)
    return bytes(font)


_PDF_FONT_BYTES: bytes | None = None


def embedded_font_bytes() -> bytes:
    global _PDF_FONT_BYTES
    if _PDF_FONT_BYTES is None:
        _PDF_FONT_BYTES = _build_ttf()
    return _PDF_FONT_BYTES


# ---------------------------------------------------------------------------
# Minimal sRGB ICC output-intent profile (deterministic)
# ---------------------------------------------------------------------------


def _icc_profile() -> bytes:
    """Minimal deterministic Gray Gamma 2.2 ICC output-intent profile."""
    def s15(value: float) -> bytes:
        return struct.pack(">i", int(round(value * 65536.0)))

    def text_tag(text: str) -> bytes:
        return b"text\x00\x00\x00\x00" + text.encode("ascii") + b"\x00"

    def desc_tag(text: str) -> bytes:
        ascii_bytes = text.encode("ascii") + b"\x00"
        body = bytearray(b"desc\x00\x00\x00\x00")
        body += struct.pack(">I", len(ascii_bytes)) + ascii_bytes
        body += struct.pack(">II", 0, 0)
        body += struct.pack(">H", 0)
        body += bytes([0])
        body += bytes(67)
        return bytes(body)

    def xyz_tag(x: float, y: float, z: float) -> bytes:
        return b"XYZ \x00\x00\x00\x00" + s15(x) + s15(y) + s15(z)

    def curve_tag(gamma: float) -> bytes:
        return b"curv\x00\x00\x00\x00" + struct.pack(">I", 1) + struct.pack(">H", int(round(gamma * 256)))

    tags_data = [
        (b"desc", desc_tag("PatentSans Gray 2.2")),
        (b"cprt", text_tag("Synthetic Gray profile for PDF/A-1b drawings")),
        (b"wtpt", xyz_tag(0.9642, 1.0, 0.8249)),
        (b"kTRC", curve_tag(2.2)),
    ]
    table = bytearray(struct.pack(">I", len(tags_data)))
    payload = bytearray()
    offset = 128 + 4 + 12 * len(tags_data)
    offsets = []
    for signature, data in tags_data:
        offsets.append((signature, offset, len(data)))
        payload += data
        while len(payload) % 4:
            payload += b"\x00"
        offset = 128 + 4 + 12 * len(tags_data) + len(payload)
    for signature, tag_offset, tag_len in offsets:
        table += signature + struct.pack(">II", tag_offset, tag_len)
    header = bytearray()
    header += struct.pack(">I", 128 + len(table) + len(payload))
    header += b"\x00\x00\x00\x00"
    header += struct.pack(">I", 0x02100000)
    header += b"mntrGRAYXYZ "
    header += struct.pack(">HHHHHH", 2026, 1, 1, 0, 0, 0)
    header += b"acspAPPL"
    header += struct.pack(">III", 0, 0, 0)  # flags, manufacturer, model
    header += b"\x00" * 8  # attributes
    header += struct.pack(">I", 0)  # rendering intent
    header += s15(0.9642) + s15(1.0) + s15(0.8249)
    header += b"\x00\x00\x00\x00"  # creator
    header += bytes(16)  # profile id
    header += bytes(28)  # reserved
    assert len(header) == 128, len(header)
    return bytes(header + table + payload)


# ---------------------------------------------------------------------------
# Scene / adapter rendering
# ---------------------------------------------------------------------------


def _text_escape(text: str) -> str:
    text = "".join(c if 32 <= ord(c) <= 126 else "?" for c in text)
    return text.replace("\\", "\\\\").replace("(", "\\(").replace(")", "\\)")


def _pdf_num(value: float) -> str:
    text = f"{value:.4f}".rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def _x_pt(mm: float) -> float:
    return mm * MM_TO_PT


def _y_pt(mm: float) -> float:
    return (PAGE_HEIGHT_MM - mm) * MM_TO_PT


def _arrowhead_points(points: Sequence[tuple[float, float]], length: float = 2.5, half_width: float = 1.2) -> list[tuple[float, float]]:
    (x1, y1), (x2, y2) = points[-2], points[-1]
    dx, dy = x2 - x1, y2 - y1
    dist = math.hypot(dx, dy)
    if dist < 1e-9:
        return []
    ux, uy = dx / dist, dy / dist
    bx, by = x2 - ux * length, y2 - uy * length
    px, py = -uy * half_width, ux * half_width
    return [(x2, y2), (bx + px, by + py), (bx - px, by - py)]


def _platform_ops(
    profile: str,
    sheet_number: int,
    sheet_count: int,
    figure_label: str,
    applicant: str,
    catchword: str,
) -> tuple[list[dict[str, Any]], dict[str, Any]]:
    ops: list[dict[str, Any]] = []
    # Renderer-owned sheet frame around the India-strict safe box.
    ops.append({
        "kind": "rect", "x": SAFE_X0, "y": SAFE_Y0, "width": SAFE_WIDTH_MM, "height": SAFE_HEIGHT_MM,
        "stroke": "#000000", "stroke_width": 0.35, "fill": "none", "layer": "sheet-frame",
    })
    meta: dict[str, Any] = {"profile": profile, "sheetNumber": sheet_number, "sheetCount": sheet_count}
    if profile == "INDIA":
        ops.append({
            "kind": "text", "text": f"APPLICANT: {applicant.upper()}",
            "x": 15.0, "y": 20.0, "font_size": 6.0, "anchor": "start",
            "fill": "#000000", "layer": "sheet-frame",
        })
        ops.append({
            "kind": "text", "text": f"Sheet {sheet_number} of {sheet_count}",
            "x": 195.0, "y": 20.0, "font_size": 6.0, "anchor": "end",
            "fill": "#000000", "layer": "sheet-frame",
        })
        # Blank signature box (no signature content), bottom-right margin.
        ops.append({
            "kind": "rect", "x": 130.0, "y": 273.0, "width": 60.0, "height": 17.0,
            "stroke": "#000000", "stroke_width": 0.35, "fill": "none", "layer": "sheet-frame",
        })
        meta["signatureBoxMm"] = {"x": 130.0, "y": 273.0, "width": 60.0, "height": 17.0}
        if figure_label:
            ops.append({
                "kind": "text", "text": figure_label,
                "x": 105.0, "y": 29.0, "font_size": 6.0, "anchor": "middle",
                "fill": "#000000", "layer": "figure-labels",
            })
    elif profile == "US":
        # 1/N inside the drawing sight; sole-view suppresses FIG.
        ops.append({
            "kind": "text", "text": f"{sheet_number}/{sheet_count}",
            "x": 176.0, "y": 47.0, "font_size": 6.0, "anchor": "end",
            "fill": "#000000", "layer": "figure-labels",
        })
        meta["sheetLabelInsideSight"] = True
        if sheet_count > 1 and figure_label:
            ops.append({
                "kind": "text", "text": figure_label,
                "x": 105.0, "y": 29.0, "font_size": 6.0, "anchor": "middle",
                "fill": "#000000", "layer": "figure-labels",
            })
        else:
            meta["soleViewFigureSuppressed"] = True
    elif profile == "PCT":
        # 1/N outside the drawing margin (top margin).
        ops.append({
            "kind": "text", "text": f"{sheet_number}/{sheet_count}",
            "x": 105.0, "y": 20.0, "font_size": 6.0, "anchor": "middle",
            "fill": "#000000", "layer": "figure-labels",
        })
        meta["sheetLabelOutsideMargin"] = True
        if figure_label:
            ops.append({
                "kind": "text", "text": figure_label,
                "x": 105.0, "y": 29.0, "font_size": 6.0, "anchor": "middle",
                "fill": "#000000", "layer": "figure-labels",
            })
    if catchword:
        ops.append({
            "kind": "text", "text": catchword.upper(),
            "x": 105.0, "y": 36.0, "font_size": 6.0, "anchor": "middle",
            "fill": "#000000", "layer": "figure-labels",
        })
    return ops, meta


def scene_from_ir(aset: DrawingSet) -> tuple[list[dict[str, Any]], list[dict[str, Any]], list[dict[str, Any]]]:
    """Return (per-sheet ops, sheet metadata, hatch regions for preflight)."""
    all_ops: list[dict[str, Any]] = []
    all_meta: list[dict[str, Any]] = []
    hatch_regions: list[dict[str, Any]] = []
    for sheet in aset.sheets:
        ops: list[dict[str, Any]] = []
        for part in sheet.hatches:
            lines = generate_hatch_lines(part)
            for (p1, p2) in lines:
                ops.append({
                    "kind": "line", "x1": p1[0], "y1": p1[1], "x2": p2[0], "y2": p2[1],
                    "stroke": "#000000", "stroke_width": part.stroke_width, "fill": "none",
                    "layer": "hatching",
                })
            if lines:
                hatch_regions.append({
                    "sheetNumber": sheet.sheet_number,
                    "partId": part.part_id,
                    "bboxMm": {"x": part.x, "y": part.y, "width": part.width, "height": part.height},
                    "angle": part.angle, "spacingMm": part.spacing,
                })
        for node in sheet.nodes:
            ops.append({
                "kind": "rect", "x": node.x, "y": node.y, "width": node.width, "height": node.height,
                "stroke": "#000000", "stroke_width": node.stroke_width, "fill": "none", "layer": "geometry",
            })
        for edge in sheet.edges:
            ops.append({
                "kind": "polyline", "points": list(edge.points),
                "stroke": "#000000", "stroke_width": edge.stroke_width, "fill": "none",
                "layer": "connectors", "arrow": edge.arrow,
            })
        for label in sheet.labels:
            ops.append({
                "kind": "text", "text": label.text, "x": label.x, "y": label.y,
                "font_size": label.font_size, "anchor": label.anchor, "fill": "#000000",
                "layer": "labels",
            })
        platform_ops, meta = _platform_ops(
            aset.profile, sheet.sheet_number, sheet.sheet_count, sheet.figure_label,
            aset.applicant, sheet.catchword,
        )
        ops.extend(platform_ops)
        all_ops.append(ops)
        all_meta.append(meta)
    return all_ops, all_meta, hatch_regions


# ---------------------------------------------------------------------------
# PDF/A-1b writer
# ---------------------------------------------------------------------------


def _icc_stream() -> bytes:
    return _icc_profile()


def _xmp_metadata(title: str) -> bytes:
    safe_title = (title or "Patent Drawings").replace("&", "&amp;").replace("<", "&lt;").replace(">", "&gt;")
    xmp = f"""<?xpacket begin="\ufeff" id="W5M0MpCehiHzreSzNTczkc9d"?>
<x:xmpmeta xmlns:x="adobe:ns:meta/">
 <rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#">
  <rdf:Description rdf:about="" xmlns:pdfaid="http://www.aiim.org/pdfa/ns/id/">
   <pdfaid:part>1</pdfaid:part>
   <pdfaid:conformance>B</pdfaid:conformance>
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:dc="http://purl.org/dc/elements/1.1/">
   <dc:title><rdf:Alt><rdf:li xml:lang="x-default">{safe_title}</rdf:li></rdf:Alt></dc:title>
   <dc:format>application/pdf</dc:format>
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:xmp="http://ns.adobe.com/xap/1.0/">
   <xmp:CreateDate>2026-01-01T00:00:00Z</xmp:CreateDate>
   <xmp:ModifyDate>2026-01-01T00:00:00Z</xmp:ModifyDate>
   <xmp:MetadataDate>2026-01-01T00:00:00Z</xmp:MetadataDate>
   <xmp:CreatorTool>PatentStudio Drawing Renderer</xmp:CreatorTool>
  </rdf:Description>
  <rdf:Description rdf:about="" xmlns:pdf="http://ns.adobe.com/pdf/1.3/">
   <pdf:Producer>PatentStudio PDF/A-1b Renderer</pdf:Producer>
   <pdf:Trapped>False</pdf:Trapped>
  </rdf:Description>
 </rdf:RDF>
</x:xmpmeta>
<?xpacket end="w"?>"""
    return xmp.encode("utf-8")


def _to_unicode_cmap() -> bytes:
    return b"""/CIDInit /ProcSet findresource begin
12 dict begin
begincmap
/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def
/CMapName /Adobe-Identity-UCS def
/CMapType 2 def
1 begincodespacerange
<00> <FF>
endcodespacerange
1 beginbfrange
<20> <7E> <0020>
endbfrange
endcmap
CMapName currentdict /CMap defineresource pop
end
end
"""


def _parse_path(d: str) -> list[tuple[str, list[float]]]:
    tokens = re.findall(r"[MmLlHhVvZzCcQq]|-?(?:\d+\.?\d*|\.\d+)", d)
    commands: list[tuple[str, list[float]]] = []
    index = 0
    current_cmd: str | None = None
    while index < len(tokens):
        token = tokens[index]
        if token in "MmLlHhVvZzCcQq":
            current_cmd = token
            index += 1
            if token in "Zz":
                commands.append((token, []))
                continue
        if current_cmd is None:
            raise DrawingFormatError([{"code": "PATH_SYNTAX", "target": "path", "detail": "path must start with a command"}])
        arity = {"M": 2, "m": 2, "L": 2, "l": 2, "H": 1, "h": 1, "V": 1, "v": 1, "C": 6, "c": 6, "Q": 4, "q": 4}[current_cmd]
        if index + arity > len(tokens):
            raise DrawingFormatError([{"code": "PATH_SYNTAX", "target": "path", "detail": "truncated path"}])
        try:
            values = [float(tokens[index + i]) for i in range(arity)]
        except ValueError:
            raise DrawingFormatError([{"code": "PATH_SYNTAX", "target": "path", "detail": "invalid path coordinate"}]) from None
        index += arity
        commands.append((current_cmd, values))
        if current_cmd == "M":
            current_cmd = "L"
        elif current_cmd == "m":
            current_cmd = "l"
    return commands


def _emit_ops(content: list[str], ops: Iterable[dict[str, Any]], *, offset_op: int = 0) -> None:
    for op in ops:
        kind = op["kind"]
        layer = op.get("layer", "")
        if layer == "guides":
            continue
        stroke = op.get("stroke", "none")
        fill = op.get("fill", "none")
        stroke_on = stroke not in (None, "none", "white", "#fff", "#ffffff")
        fill_on = fill not in (None, "none", "white", "#fff", "#ffffff")
        stroke_width = float(op.get("stroke_width", 0.35))
        if kind == "rect":
            x, y, w, h = (float(op[k]) for k in ("x", "y", "width", "height"))
            x0, y0 = _x_pt(x), _y_pt(y + h)
            content.append("q")
            if stroke_on:
                content.append(f"0 G {_pdf_num(stroke_width * MM_TO_PT)} w")
            content.append(f"{_pdf_num(x0)} {_pdf_num(y0)} {_pdf_num(w * MM_TO_PT)} {_pdf_num(h * MM_TO_PT)} re")
            content.append("B" if stroke_on and fill_on else ("S" if stroke_on else ("f" if fill_on else "n")))
            content.append("Q")
        elif kind == "line":
            x1, y1, x2, y2 = (float(op[k]) for k in ("x1", "y1", "x2", "y2"))
            content.append("q")
            if stroke_on:
                content.append(f"0 G {_pdf_num(stroke_width * MM_TO_PT)} w")
            content.append(f"{_pdf_num(_x_pt(x1))} {_pdf_num(_y_pt(y1))} m {_pdf_num(_x_pt(x2))} {_pdf_num(_y_pt(y2))} l")
            content.append("S" if stroke_on else "n")
            content.append("Q")
        elif kind in ("polyline", "polygon"):
            points = [(float(p[0]), float(p[1])) for p in op.get("points", [])]
            if len(points) < 2:
                continue
            content.append("q")
            if stroke_on:
                content.append(f"0 G {_pdf_num(stroke_width * MM_TO_PT)} w")
            first = points[0]
            content.append(f"{_pdf_num(_x_pt(first[0]))} {_pdf_num(_y_pt(first[1]))} m")
            for px, py in points[1:]:
                content.append(f"{_pdf_num(_x_pt(px))} {_pdf_num(_y_pt(py))} l")
            if kind == "polygon":
                content.append("h")
            content.append("B" if stroke_on and fill_on else ("S" if stroke_on else ("f" if fill_on else "n")))
            content.append("Q")
            if kind == "polyline" and op.get("arrow"):
                tri = _arrowhead_points(points)
                if tri:
                    content.append("q 0 g")
                    content.append(f"{_pdf_num(_x_pt(tri[0][0]))} {_pdf_num(_y_pt(tri[0][1]))} m")
                    for px, py in tri[1:]:
                        content.append(f"{_pdf_num(_x_pt(px))} {_pdf_num(_y_pt(py))} l")
                    content.append("h f Q")
        elif kind in ("circle", "ellipse"):
            cx, cy = float(op["cx"]), float(op["cy"])
            if kind == "circle":
                rx = ry = float(op["r"])
            else:
                rx, ry = float(op["rx"]), float(op["ry"])
            k = 0.5522847498307936
            pts = [
                (cx + rx, cy), (cx + rx, cy + k * ry), (cx + k * rx, cy + ry), (cx, cy + ry),
                (cx - k * rx, cy + ry), (cx - rx, cy + k * ry), (cx - rx, cy),
                (cx - rx, cy - k * ry), (cx - k * rx, cy - ry), (cx, cy - ry),
                (cx + k * rx, cy - ry), (cx + rx, cy - k * ry), (cx + rx, cy),
            ]
            content.append("q")
            if stroke_on:
                content.append(f"0 G {_pdf_num(stroke_width * MM_TO_PT)} w")
            content.append(f"{_pdf_num(_x_pt(pts[0][0]))} {_pdf_num(_y_pt(pts[0][1]))} m")
            for i in range(1, len(pts), 3):
                p1, p2, p3 = pts[i], pts[i + 1], pts[i + 2]
                content.append(
                    f"{_pdf_num(_x_pt(p1[0]))} {_pdf_num(_y_pt(p1[1]))} "
                    f"{_pdf_num(_x_pt(p2[0]))} {_pdf_num(_y_pt(p2[1]))} "
                    f"{_pdf_num(_x_pt(p3[0]))} {_pdf_num(_y_pt(p3[1]))} c"
                )
            content.append("h")
            content.append("B" if stroke_on and fill_on else ("S" if stroke_on else ("f" if fill_on else "n")))
            content.append("Q")
        elif kind == "path":
            commands = _parse_path(str(op.get("d", "")))
            content.append("q")
            if stroke_on:
                content.append(f"0 G {_pdf_num(stroke_width * MM_TO_PT)} w")
            cx = cy = 0.0
            sx = sy = 0.0
            for cmd, vals in commands:
                if cmd in "Mm":
                    nx, ny = vals[0] + (cx if cmd == "m" else 0), vals[1] + (cy if cmd == "m" else 0)
                    content.append(f"{_pdf_num(_x_pt(nx))} {_pdf_num(_y_pt(ny))} m")
                    cx, cy = nx, ny
                    sx, sy = nx, ny
                elif cmd in "Ll":
                    nx, ny = vals[0] + (cx if cmd == "l" else 0), vals[1] + (cy if cmd == "l" else 0)
                    content.append(f"{_pdf_num(_x_pt(nx))} {_pdf_num(_y_pt(ny))} l")
                    cx, cy = nx, ny
                elif cmd in "Hh":
                    nx = vals[0] + (cx if cmd == "h" else 0)
                    content.append(f"{_pdf_num(_x_pt(nx))} {_pdf_num(_y_pt(cy))} l")
                    cx = nx
                elif cmd in "Vv":
                    ny = vals[0] + (cy if cmd == "v" else 0)
                    content.append(f"{_pdf_num(_x_pt(cx))} {_pdf_num(_y_pt(ny))} l")
                    cy = ny
                elif cmd in "Cc":
                    x1, y1, x2, y2, x3, y3 = vals
                    if cmd == "c":
                        x1 += cx; y1 += cy; x2 += cx; y2 += cy; x3 += cx; y3 += cy
                    content.append(
                        f"{_pdf_num(_x_pt(x1))} {_pdf_num(_y_pt(y1))} "
                        f"{_pdf_num(_x_pt(x2))} {_pdf_num(_y_pt(y2))} "
                        f"{_pdf_num(_x_pt(x3))} {_pdf_num(_y_pt(y3))} c"
                    )
                    cx, cy = x3, y3
                elif cmd in "Qq":
                    qx, qy, x3, y3 = vals
                    if cmd == "q":
                        qx += cx; qy += cy; x3 += cx; y3 += cy
                    c1x, c1y = cx + 2.0 / 3.0 * (qx - cx), cy + 2.0 / 3.0 * (qy - cy)
                    c2x, c2y = x3 + 2.0 / 3.0 * (qx - x3), y3 + 2.0 / 3.0 * (qy - y3)
                    content.append(
                        f"{_pdf_num(_x_pt(c1x))} {_pdf_num(_y_pt(c1y))} "
                        f"{_pdf_num(_x_pt(c2x))} {_pdf_num(_y_pt(c2y))} "
                        f"{_pdf_num(_x_pt(x3))} {_pdf_num(_y_pt(y3))} c"
                    )
                    cx, cy = x3, y3
                elif cmd in "Zz":
                    content.append("h")
                    cx, cy = sx, sy
            content.append("B" if stroke_on and fill_on else ("S" if stroke_on else ("f" if fill_on else "n")))
            content.append("Q")
        elif kind == "text":
            text = str(op.get("text", ""))
            if not text:
                continue
            size_mm = float(op.get("font_size", 6.0))
            size_pt = size_mm * MM_TO_PT
            anchor = op.get("anchor", "start")
            width_mm = len(text) * 0.6 * size_mm
            x = float(op["x"]) - (width_mm / 2.0 if anchor == "middle" else (width_mm if anchor == "end" else 0.0))
            y = float(op["y"])
            content.append("q 0 g")
            content.append(
                f"BT /F1 {_pdf_num(size_pt)} Tf 1 0 0 1 {_pdf_num(_x_pt(x))} {_pdf_num(_y_pt(y))} Tm "
                f"({_text_escape(text)}) Tj ET"
            )
            content.append("Q")


def _stream_obj(dictionary: str, data: bytes) -> bytes:
    return b"<< " + dictionary.encode("ascii") + b" /Length " + str(len(data)).encode() + b" >>\nstream\n" + data + b"\nendstream"


def build_pdfa(sheet_ops_list: Sequence[Sequence[dict[str, Any]]], title: str = "Patent Drawings") -> bytes:
    """Build deterministic pure-vector PDF/A-1b (PDF 1.4) bytes."""
    if not sheet_ops_list:
        raise DrawingFormatError([{"code": "NO_SHEETS", "target": "drawing", "detail": "at least one sheet"}])
    font_bytes = embedded_font_bytes()
    icc = _icc_stream()
    xmp = _xmp_metadata(title)
    to_unicode = _to_unicode_cmap()

    objects: dict[int, bytes] = {}
    page_objects: list[tuple[int, int]] = []
    content_objects: dict[int, bytes] = {}
    next_id = 10
    for ops in sheet_ops_list:
        content: list[str] = ["q"]
        _emit_ops(content, ops)
        content.append("Q")
        stream_data = ("\n".join(content) + "\n").encode("ascii")
        page_id = next_id
        content_id = next_id + 1
        next_id += 2
        page_objects.append((page_id, content_id))
        content_objects[content_id] = _stream_obj("", stream_data)
        objects[page_id] = (
            f"<< /Type /Page /Parent 2 0 R /MediaBox [0 0 {_pdf_num(A4_WIDTH_PT)} {_pdf_num(A4_HEIGHT_PT)}] "
            f"/Resources << /ProcSet [/PDF /Text] /Font << /F1 3 0 R >> >> /Contents {content_id} 0 R >>"
        ).encode("ascii")

    widths = " ".join("600" for _ in range(95))
    objects[1] = (
        b"<< /Type /Catalog /Pages 2 0 R /Metadata 7 0 R /OutputIntents [8 0 R] "
        b"/ViewerPreferences << /DisplayDocTitle true /PrintScaling /None >> >>"
    )
    kids = " ".join(f"{pid} 0 R" for pid, _ in page_objects)
    objects[2] = f"<< /Type /Pages /Kids [{kids}] /Count {len(page_objects)} >>".encode("ascii")
    objects[3] = (
        f"<< /Type /Font /Subtype /TrueType /BaseFont /{FONT_NAME} /FirstChar 32 /LastChar 126 "
        f"/Widths [{widths}] /Encoding /WinAnsiEncoding /FontDescriptor 4 0 R /ToUnicode 6 0 R >>"
    ).encode("ascii")
    objects[4] = (
        f"<< /Type /FontDescriptor /FontName /{FONT_NAME} /Flags 32 /FontBBox [0 0 600 800] "
        f"/ItalicAngle 0 /Ascent 800 /Descent -200 /CapHeight 700 /StemV 80 /MissingWidth 600 /FontFile2 5 0 R >>"
    ).encode("ascii")
    objects[5] = _stream_obj(f"/Length1 {len(font_bytes)}", font_bytes)
    objects[6] = _stream_obj("", to_unicode)
    objects[7] = _stream_obj("/Type /Metadata /Subtype /XML", xmp)
    objects[8] = (
        b"<< /Type /OutputIntent /S /GTS_PDFA1 /OutputConditionIdentifier (Gray Gamma 2.2) "
        b"/Info (Gray Gamma 2.2) /RegistryName (http://www.color.org) /DestOutputProfile 9 0 R >>"
    )
    objects[9] = _stream_obj("/N 1", icc)
    objects.update(content_objects)

    total = max(objects) + 1
    output = bytearray(b"%PDF-1.4\n%\xe2\xe3\xcf\xd3\n")
    offsets: dict[int, int] = {}
    for obj_id in range(1, total):
        offsets[obj_id] = len(output)
        output += f"{obj_id} 0 obj\n".encode("ascii") + objects[obj_id] + b"\nendobj\n"
    xref_pos = len(output)
    output += f"xref\n0 {total}\n".encode("ascii")
    output += b"0000000000 65535 f \n"
    for obj_id in range(1, total):
        output += f"{offsets[obj_id]:010d} 00000 n \n".encode("ascii")
    digest = sha256_bytes(bytes(output)).hex()
    output += (
        f"trailer\n<< /Size {total} /Root 1 0 R /ID [<{digest}><{digest}>] >>\n"
        f"startxref\n{xref_pos}\n%%EOF\n"
    ).encode("ascii")
    if len(output) > MAX_PDF_BYTES:
        raise DrawingError("PDF_TOO_LARGE", detail="PDF/A-1b exceeds 25 MB")
    return bytes(output)


def sha256_bytes(data: bytes) -> bytes:
    import hashlib

    return hashlib.sha256(data).digest()


def validate_pdfa(pdf: bytes, expected_sheets: int | None = None) -> list[dict[str, str]]:
    violations: list[dict[str, str]] = []

    def add(code: str, target: str, detail: str) -> None:
        violations.append({"code": code, "target": target, "detail": detail})

    if len(pdf) > MAX_PDF_BYTES:
        add("PDF_TOO_LARGE", "pdf", "PDF exceeds 25 MB")
    if not pdf.startswith(b"%PDF-1.4"):
        add("PDF_VERSION", "pdf", "must be PDF 1.4 for PDF/A-1b")
    if b"%%EOF" not in pdf[-64:]:
        add("PDF_EOF", "pdf", "missing %%EOF")
    lower = pdf.lower()
    if b"<pdfaid:part>2" in lower or b"<pdfaid:part>3" in lower or b"pdf/a-2" in lower or b"pdf/a-3" in lower:
        add("PDFA_VERSION", "xmp", "only PDF/A-1b is permitted")
    if b"<pdfaid:part>1</pdfaid:part>" not in pdf or b"<pdfaid:conformance>b</pdfaid:conformance>" not in lower:
        add("XMP_PDFA1B", "xmp", "deterministic PDF/A-1b XMP markers required")
    for marker, code, detail in [
        (b"/GTS_PDFA1", "OUTPUT_INTENT", "GTS_PDFA1 OutputIntent required"),
        (b"/FontFile2", "FONT_EMBED", "embedded TrueType font required"),
        (b"/ToUnicode", "TOUNICODE", "ToUnicode CMap required"),
        (b"/DestOutputProfile", "ICC_PROFILE", "output intent ICC profile required"),
    ]:
        if marker not in pdf:
            add(code, "pdf", detail)
    forbidden = [
        (b"/Subtype /Image", "RASTER_IMAGE", "raster images are forbidden"),
        (b"/DeviceRGB", "COLOR_SPACE", "DeviceRGB is forbidden (B&W only)"),
        (b"/DeviceCMYK", "COLOR_SPACE", "DeviceCMYK is forbidden (B&W only)"),
        (b"/ExtGState", "TRANSPARENCY", "transparency/ExtGState is forbidden"),
        (b"/OCProperties", "LAYERS", "optional content layers are forbidden"),
        (b"/Annots", "ANNOTATIONS", "annotations are forbidden"),
        (b"/JavaScript", "SCRIPTS", "scripts are forbidden"),
        (b"/AcroForm", "FORMS", "AcroForm is forbidden"),
        (b"/SMask", "TRANSPARENCY", "soft masks are forbidden"),
        (b"/FontFile3", "FONT_TYPE", "only the pinned TrueType font is used"),
    ]
    for marker, code, detail in forbidden:
        if marker in pdf:
            add(code, "pdf", detail)
    if re.search(rb"/CA\s+(?!1\b)|/ca\s+(?!1\b)", pdf):
        add("TRANSPARENCY", "pdf", "alpha constants are forbidden")
    pages = len(re.findall(rb"/Type\s*/Page\b", pdf))
    if pages < 1:
        add("PAGE_COUNT", "pdf", "at least one page required")
    if expected_sheets is not None and pages != expected_sheets:
        add("PAGE_PARITY", "pdf", f"PDF pages {pages} != expected sheets {expected_sheets}")
    # Only DeviceGray 0/1 operators are emitted; disallow colour operators in content streams.
    content_streams = _extract_content_streams(pdf)
    for index, stream in enumerate(content_streams, 1):
        text = stream.decode("latin-1", errors="ignore")
        stripped = re.sub(r"\((?:\\.|[^\\()])*\)", "", text)
        if re.search(r"\b(?:rg|RG|k|K|sc|SC|scn|SCN)\b", stripped):
            add("COLOR_OPERATOR", f"page:{index}", "only black/white DeviceGray operators are allowed")
        if re.search(r"\b(?:gs|Do|BDC|BMC|EMC|sh|BI|ID|EI)\b", stripped):
            add("FORBIDDEN_OPERATOR", f"page:{index}", "transparency/image/layer operators are forbidden")
    return violations


def _extract_content_streams(pdf: bytes) -> list[bytes]:
    streams: list[bytes] = []
    for match in re.finditer(rb"<<([^>]*)>>\s*stream\n", pdf):
        dictionary = match.group(1)
        start = match.end()
        length_match = re.search(rb"/Length\s+(\d+)", dictionary)
        if not length_match:
            continue
        length = int(length_match.group(1))
        streams.append(pdf[start:start + length])
    # Page contents are streams containing BT/Tj or path operators with no /Type dict.
    return [s for s in streams if b"BT " in s or b" re" in s or b" m " in s]


# ---------------------------------------------------------------------------
# CCITT Group 4 MH code tables and encoder/decoder
# ---------------------------------------------------------------------------

_MH_ENCODED = (
    "eNrtl0ly3DAMRe+itRcAJ5E5Ti6Rhct3TwvzV1VuEJcXxBcITiAe+/v6ff36vuj6ddHnj/nzz9fXxY/A9Gm1T0uk/jQeZci3R5rSTZpLm8/3W4OJvK1Nj3HceLw4xlSTw5TxW8xIzG6me4+w9fvMBajDyg7mcmcX89mukCunhNFurW6NejWuu6VSK8GtY5mydxxlQPOaKbnXqpOwQ7hRk64bJqt9cQGylZ3q3HSMzqiJH6xBx+0dNfEbsCPqN1ETv1U1nV+/URO/DZrGO6g9fgPWofEGoyZ+DY5HU7ajJn6jHpDFm6iJ3wJN492oid+uCWbxDmpyaQgSQ+JNRk38Wk1PjTd7TRcdd5as8hyaE/qq36rZZ351Ha5t1KTvgb564wmyWfouhr6yttVgD1TrqEk8WIcWAUhxv6MNRb1GCwfWhCa4XCruAVuoxzQ2irJmbrjZtmPrpercCQ9LCyGNl/r43mvj4Ujc3dtLlfJ5Fh6uxD1162NlTA0zwevs3i9ZvLnmF3tic+P1ku0kCLNHvfsYL1m8B23MFyvad3vJWrv7wkzS2IteCaaxF+RJAOFu+yVr0T85ZGTQLlfB9/+TVgSidD8lW2LVjUq6xKIbMwxlBZnvhar4tkGgatxOA1XlyKqjeaEfvaEqvuPAyizuXIQqXz9f158Ef2aFo5uN/NZU9pPTnxP/fvGlGfi3C7y1Gzv8GdlvuWVvDf3S7B2hVpZth37m9XSLnfeBLWF9FCrlfNQZh7zvJMWrpMA9dr8Urwp1LkBPvk831dnfRGbePg113r71SG4nar3ihdh+Pfz4o9j1WIZ+H2lzIXSQeKXNhcxB4Hy5af/j+2JpQGlzkjiOYLS0OQmc5B5p84u89KZuJa7H32lzkLYQldLmIGwWI61+WYVmj8PS7yNtDqIWSq60OUia5WvutJOgyYZFaXOSM2q8UTOquxEz0n/5ZUhQRlU+vjYubIxa7ljkPOqRAicOs7oaCssb5o6YZNOh8FDK0UhBXIx75WVqzCvvSONdeUUa68ob0jlXnpDOuPKCdL6VB6SzjfMUnWucB+lMK69H51l5PDrLuPycMI6ZxIVhTAVrKzamgovzKv+H1r+g9fMXOAqk7Q=="
)
_MH_TABLES = json.loads(zlib.decompress(base64.b64decode(_MH_ENCODED)).decode("ascii"))
_WHITE_MH: dict[int, str] = {int(k): v for k, v in _MH_TABLES["w"].items()}
_BLACK_MH: dict[int, str] = {int(k): v for k, v in _MH_TABLES["b"].items()}
_WHITE_MH_DECODE = {code: run for run, code in _WHITE_MH.items()}
_BLACK_MH_DECODE = {code: run for run, code in _BLACK_MH.items()}


def _mh_code(run: int, color: str) -> str:
    table = _WHITE_MH if color == "w" else _BLACK_MH
    if run < 0:
        raise ValueError("negative_run")
    parts: list[str] = []
    while run >= 64:
        makeup = min((run // 64) * 64, 2560)
        parts.append(table[makeup])
        run -= makeup
    parts.append(table[run])
    return "".join(parts)


def _bit_string_to_bytes(bits: str) -> bytes:
    remainder = (-len(bits)) % 8
    bits += "0" * remainder
    return bytes(int(bits[i:i + 8], 2) for i in range(0, len(bits), 8))


def encode_g4(rows: Sequence[int], width: int, height: int) -> bytes:
    """Encode rows (int bitmask with x at bit width-1-x, 1=black) as G4.

    Uses valid 2D horizontal mode pairs with MH run codes for every line.
    Single-strip CCITT Group 4 permits this encoding and libtiff/Poppler decode
    it identically.
    """
    bits: list[str] = []
    for row in rows:
        runs: list[int] = []
        current = 0
        count = 0
        for x in range(width):
            pixel = 1 if (row >> (width - 1 - x)) & 1 else 0
            if pixel == current:
                count += 1
            else:
                runs.append(count)
                current = pixel
                count = 1
        runs.append(count)
        if len(runs) % 2 == 1:
            runs.append(0)
        for index in range(0, len(runs), 2):
            bits.append("001")
            bits.append(_mh_code(runs[index], "w"))
            bits.append(_mh_code(runs[index + 1], "b"))
    bits.append("000000000001000000000001")  # EOFB
    return _bit_string_to_bytes("".join(bits))


@dataclass(frozen=True)
class Bitmap:
    width: int
    height: int
    rows: tuple[int, ...]

    def get(self, x: int, y: int) -> int:
        return (self.rows[y] >> (self.width - 1 - x)) & 1

    @property
    def ink_pixels(self) -> int:
        return sum(row.bit_count() for row in self.rows)


def build_g4_tiff(bitmap: Bitmap) -> bytes:
    """Little-endian single-strip CCITT Group 4 A4 TIFF."""
    data = encode_g4(bitmap.rows, bitmap.width, bitmap.height)
    # IFD entries sorted by tag.
    # 256 width, 257 height, 258 bits, 259 compression, 262 photometric,
    # 273 strip offset, 277 samples/pixel, 278 rows/strip, 279 strip bytes,
    # 282 xres, 283 yres, 284 planar, 296 resolution unit, 305 software
    software = b"PatentStudio Poppler Preflight\x00"
    tags_spec = [
        (256, 3, 1, bitmap.width),
        (257, 3, 1, bitmap.height),
        (258, 3, 1, 1),
        (259, 3, 1, 4),  # CCITT Group 4
        (262, 3, 1, 0),  # WhiteIsZero
        (273, 4, 1, 0),  # patched
        (277, 3, 1, 1),
        (278, 4, 1, bitmap.height),
        (279, 4, 1, len(data)),
        (282, 5, 1, 0),  # patched
        (283, 5, 1, 0),  # patched
        (284, 3, 1, 1),
        (296, 3, 1, 2),
        (305, 2, len(software), 0),  # patched, ASCII
    ]
    n = len(tags_spec)
    ifd_size = 2 + n * 12 + 4
    extra_start = 8 + ifd_size
    xres_offset = extra_start
    yres_offset = extra_start + 8
    software_offset = extra_start + 16
    data_offset = software_offset + len(software)
    if data_offset % 2:
        data_offset += 1
    out = bytearray(b"II*\x00" + struct.pack("<I", 8))
    out += struct.pack("<H", n)
    for tag, typ, count, value in tags_spec:
        if tag == 273:
            value = data_offset
        elif tag == 282:
            value = xres_offset
        elif tag == 283:
            value = yres_offset
        elif tag == 305:
            value = software_offset
        if typ == 3 and count == 1:
            out += struct.pack("<HHIHH", tag, typ, count, value & 0xFFFF, 0)
        elif typ == 2:
            out += struct.pack("<HHII", tag, typ, count, value)
        else:
            out += struct.pack("<HHII", tag, typ, count, value)
    out += struct.pack("<I", 0)
    out += struct.pack("<II", 300, 1) + struct.pack("<II", 300, 1)
    out += software
    while len(out) < data_offset:
        out += b"\x00"
    out += data
    return bytes(out)


_TIFF_TAGS = {
    256: "width", 257: "height", 258: "bits", 259: "compression", 262: "photometric",
    273: "strip_offsets", 277: "samples", 278: "rows_per_strip", 279: "strip_byte_counts",
    282: "x_resolution", 283: "y_resolution", 284: "planar", 296: "resolution_unit",
    305: "software",
}


def parse_tiff(data: bytes) -> tuple[dict[str, Any], Bitmap]:
    """Pure-Python single-strip little-endian CCITT G4 TIFF parser/decoder."""
    if len(data) < 8 or data[:2] != b"II":
        raise DrawingError("TIFF_FORMAT", detail="TIFF must be little-endian classic TIFF")
    magic, ifd_offset = struct.unpack("<HI", data[2:8])
    if magic != 42:
        raise DrawingError("TIFF_FORMAT", detail="invalid TIFF magic")
    count = struct.unpack_from("<H", data, ifd_offset)[0]
    tags: dict[str, Any] = {}
    type_sizes = {1: 1, 2: 1, 3: 2, 4: 4, 5: 8}
    for i in range(count):
        entry_offset = ifd_offset + 2 + i * 12
        tag, typ, cnt = struct.unpack_from("<HHI", data, entry_offset)
        value_offset = entry_offset + 8
        size = type_sizes.get(typ, 1) * cnt
        if size <= 4:
            raw_value = data[value_offset:value_offset + size]
        else:
            offset = struct.unpack_from("<I", data, value_offset)[0]
            raw_value = data[offset:offset + size]
        name = _TIFF_TAGS.get(tag)
        if not name:
            continue
        if typ == 3:
            value = list(struct.unpack(f"<{cnt}H", raw_value)) if cnt > 1 else struct.unpack("<H", raw_value)[0]
        elif typ == 4:
            value = list(struct.unpack(f"<{cnt}I", raw_value)) if cnt > 1 else struct.unpack("<I", raw_value)[0]
        elif typ == 5:
            nums = struct.unpack(f"<{cnt * 2}I", raw_value)
            value = [(nums[j], nums[j + 1]) for j in range(0, len(nums), 2)]
        elif typ == 2:
            value = raw_value.rstrip(b"\x00").decode("ascii", errors="replace")
        else:
            value = raw_value
        tags[name] = value
    if tags.get("compression") != 4:
        raise DrawingError("TIFF_COMPRESSION", detail="TIFF must use CCITT Group 4 compression")
    width, height = int(tags["width"]), int(tags["height"])
    if int(tags.get("bits", 0)) != 1 or int(tags.get("samples", 0)) != 1:
        raise DrawingError("TIFF_FORMAT", detail="TIFF must be 1-bit single-sample")
    offsets = tags.get("strip_offsets")
    counts = tags.get("strip_byte_counts")
    if isinstance(offsets, int):
        offsets, counts = [offsets], [counts]
    if not isinstance(offsets, list) or len(offsets) != 1:
        raise DrawingError("TIFF_STRIP", detail="TIFF must be a single strip")
    rows_per_strip = int(tags.get("rows_per_strip", 0))
    if rows_per_strip < height:
        raise DrawingError("TIFF_STRIP", detail="single strip must cover the full image")
    strip = data[offsets[0]:offsets[0] + int(counts[0])]
    bitmap = decode_g4(strip, width, height)
    tags["single_strip"] = len(offsets) == 1
    return tags, bitmap


def _read_mh_code(bits: str, pos: int, table: dict[str, int]) -> tuple[int, int]:
    candidate = ""
    for length in range(1, 14):
        if pos + length > len(bits):
            break
        candidate += bits[pos + length - 1]
        if candidate in table:
            return table[candidate], pos + length
    raise DrawingError("TIFF_DECODE", detail="invalid MH code")


def _read_mh_run(bits: str, pos: int, table: dict[str, int]) -> tuple[int, int]:
    total = 0
    while True:
        value, pos = _read_mh_code(bits, pos, table)
        total += value
        if value < 64:
            return total, pos


def decode_g4(strip: bytes, width: int, height: int) -> Bitmap:
    bits = "".join(f"{byte:08b}" for byte in strip)
    pos = 0
    rows: list[int] = []
    for _ in range(height):
        row = 0
        x = 0
        while x < width:
            if bits[pos:pos + 3] == "001":
                pos += 3
                white_run, pos = _read_mh_run(bits, pos, _WHITE_MH_DECODE)
                black_run, pos = _read_mh_run(bits, pos, _BLACK_MH_DECODE)
                # Set black run bits: black from x+white_run to x+white_run+black_run.
                start = x + white_run
                end = min(width, start + black_run)
                if end > start:
                    # Bits stored with x at position width-1-x.
                    mask = ((1 << (end - start)) - 1) << (width - end)
                    row |= mask
                advance = white_run + black_run
                if advance <= 0:
                    raise DrawingError("TIFF_DECODE", detail="zero run in G4 stream")
                x += advance
            elif bits[pos:pos + 1] == "1":
                # V(0): copy current position from previous (or white) reference.
                pos += 1
                # Decode remaining as horizontal to keep parser simple; our encoder never emits V0.
                raise DrawingError("TIFF_DECODE", detail="unsupported G4 vertical mode in parser")
            else:
                raise DrawingError("TIFF_DECODE", detail="unsupported G4 mode in parser")
        rows.append(row)
    return Bitmap(width, height, tuple(rows))


# ---------------------------------------------------------------------------
# Poppler conversion and pixel preflight
# ---------------------------------------------------------------------------


def _poppler_binary(name: str) -> str | None:
    configured = os.environ.get(f"PATENT_{name.upper()}")
    if configured:
        return configured
    found = shutil.which(name)
    if found:
        return found
    candidate = f"/opt/homebrew/bin/{name}"
    return candidate if os.path.exists(candidate) else None


def _run_poppler(args: list[str]) -> subprocess.CompletedProcess[bytes]:
    binary = args[0]
    try:
        result = subprocess.run(args, capture_output=True, timeout=120, check=False)
    except OSError as exc:
        raise DrawingError("PDF_PREFLIGHT_TOOL_MISSING", detail=str(exc)) from None
    if result.returncode != 0:
        raise DrawingError("PDF_PREFLIGHT_FAILED", detail=result.stderr.decode("utf-8", errors="replace")[:200])
    return result


def poppler_version() -> str:
    pdftoppm = _poppler_binary("pdftoppm")
    if not pdftoppm:
        raise DrawingError("PDF_PREFLIGHT_TOOL_MISSING", detail="pinned Poppler pdftoppm is not installed")
    result = subprocess.run([pdftoppm, "-v"], capture_output=True, timeout=30, check=False)
    text = (result.stdout + result.stderr).decode("utf-8", errors="replace")
    match = re.search(r"pdftoppm version ([0-9.]+)", text)
    return match.group(1) if match else "unknown"


def _parse_pbm(data: bytes) -> Bitmap:
    if not data.startswith(b"P4"):
        raise DrawingError("PBM_FORMAT", detail="expected binary PBM output from Poppler")
    index = 2
    tokens: list[str] = []
    while len(tokens) < 2:
        while index < len(data) and data[index] in b" \t\r\n":
            index += 1
        if index < len(data) and data[index:index + 1] == b"#":
            while index < len(data) and data[index] != 10:
                index += 1
            continue
        start = index
        while index < len(data) and data[index] not in b" \t\r\n":
            index += 1
        if start == index:
            break
        tokens.append(data[start:index].decode("ascii"))
    if len(tokens) != 2:
        raise DrawingError("PBM_FORMAT", detail="invalid PBM header")
    width, height = int(tokens[0]), int(tokens[1])
    while index < len(data) and data[index] in b" \t\r\n":
        index += 1
    row_bytes = (width + 7) // 8
    expected = row_bytes * height
    raw = data[index:index + expected]
    if len(raw) != expected:
        raise DrawingError("PBM_FORMAT", detail="truncated PBM raster")
    rows: list[int] = []
    for y in range(height):
        row_data = raw[y * row_bytes:(y + 1) * row_bytes]
        row_int = int.from_bytes(row_data, "big")
        # PBM bit 1 is black; padding bits at right are irrelevant.
        rows.append(row_int)
    return Bitmap(width, height, tuple(rows))


def convert_pdf_to_tiff_pages(pdf: bytes, *, expected_sheets: int | None = None) -> tuple[list[bytes], str]:
    pdftoppm = _poppler_binary("pdftoppm")
    if not pdftoppm:
        raise DrawingError("PDF_PREFLIGHT_TOOL_MISSING", detail="pinned Poppler pdftoppm is not installed")
    version = poppler_version()
    pdfinfo = _poppler_binary("pdfinfo")
    if pdfinfo:
        with tempfile.NamedTemporaryFile(suffix=".pdf") as temp_pdf:
            temp_pdf.write(pdf)
            temp_pdf.flush()
            info = _run_poppler([pdfinfo, temp_pdf.name])
            info_text = info.stdout.decode("utf-8", errors="replace")
            pages_match = re.search(r"^Pages:\s+(\d+)", info_text, re.M)
            info_pages = int(pages_match.group(1)) if pages_match else None
            if info_pages is None:
                raise DrawingError("PDFINFO_FAILED", detail="page count unavailable")
            size_match = re.search(r"^Page size:\s+([0-9.]+) x ([0-9.]+) pts", info_text, re.M)
            if size_match:
                pw, ph = float(size_match.group(1)), float(size_match.group(2))
                if abs(pw - A4_WIDTH_PT) > 2.0 or abs(ph - A4_HEIGHT_PT) > 2.0:
                    raise DrawingError("PAGE_SIZE", detail=f"expected A4 portrait, got {pw}x{ph} pts")
            expected_pages = expected_sheets if expected_sheets is not None else info_pages
            if info_pages != expected_pages:
                raise DrawingError("PAGE_PARITY", detail=f"pdfinfo pages {info_pages} != expected {expected_pages}")
    else:
        info_pages = None
    tiff_pages: list[bytes] = []
    with tempfile.TemporaryDirectory() as directory:
        pdf_path = os.path.join(directory, "drawing.pdf")
        with open(pdf_path, "wb") as handle:
            handle.write(pdf)
        prefix = os.path.join(directory, "page")
        _run_poppler([pdftoppm, "-mono", "-r", "300", "-scale-to-x", str(A4_TIFF_WIDTH), "-scale-to-y", str(A4_TIFF_HEIGHT), "-aa", "no", "-aaVector", "no", "-q", pdf_path, prefix])
        files = sorted(
            (name for name in os.listdir(directory) if name.startswith("page-") and name.endswith(".pbm")),
            key=lambda name: int(re.search(r"-(\d+)\.pbm$", name).group(1)),
        )
        if not files:
            raise DrawingError("PDF_PREFLIGHT_FAILED", detail="Poppler produced no raster pages")
        if info_pages is not None and len(files) != info_pages:
            raise DrawingError("PAGE_PARITY", detail="poppler page count mismatch")
        if expected_sheets is not None and len(files) != expected_sheets:
            raise DrawingError("PAGE_PARITY", detail=f"poppler pages {len(files)} != expected {expected_sheets}")
        for name in files:
            with open(os.path.join(directory, name), "rb") as handle:
                bitmap = _parse_pbm(handle.read())
            if bitmap.width != A4_TIFF_WIDTH or bitmap.height != A4_TIFF_HEIGHT:
                raise DrawingError("PAGE_DIMENSIONS", detail=f"expected 2480x3508, got {bitmap.width}x{bitmap.height}")
            tiff = build_g4_tiff(bitmap)
            tags, decoded = parse_tiff(tiff)
            if (decoded.width, decoded.height) != (A4_TIFF_WIDTH, A4_TIFF_HEIGHT):
                raise DrawingError("TIFF_DIMENSIONS", detail="TIFF dimensions mismatch")
            if decoded.rows != bitmap.rows:
                raise DrawingError("TIFF_ROUNDTRIP", detail="G4 TIFF did not round-trip pixels")
            tiff_pages.append(tiff)
    return tiff_pages, version


@dataclass
class Component:
    x0: int
    y0: int
    x1: int
    y1: int
    pixels: int

    @property
    def width(self) -> int:
        return self.x1 - self.x0 + 1

    @property
    def height(self) -> int:
        return self.y1 - self.y0 + 1


def _bitmap_components(bitmap: Bitmap) -> list[Component]:
    parent: list[int] = []

    def find(a: int) -> int:
        while parent[a] != a:
            parent[a] = parent[parent[a]]
            a = parent[a]
        return a

    def union(a: int, b: int) -> int:
        ra, rb = find(a), find(b)
        if ra != rb:
            parent[rb] = ra
        return ra

    comp_bounds: list[list[int]] = []  # x0,y0,x1,y1,pixels
    prev_runs: list[tuple[int, int, int]] = []
    run_re = re.compile(r"1+")
    w = bitmap.width
    for y, row in enumerate(bitmap.rows):
        if row == 0:
            prev_runs = []
            continue
        binary = format(row, f"0{w}b")
        current_runs: list[tuple[int, int, int]] = []
        for match in run_re.finditer(binary):
            x0, x1 = match.start(), match.end() - 1
            touches: list[int] = []
            for px0, px1, cid in prev_runs:
                if px1 + 1 >= x0 and px0 - 1 <= x1:
                    touches.append(find(cid))
            if touches:
                root = touches[0]
                for other in touches[1:]:
                    root = union(root, other)
                comp = comp_bounds[root]
                comp[0] = min(comp[0], x0)
                comp[1] = min(comp[1], y)
                comp[2] = max(comp[2], x1)
                comp[3] = max(comp[3], y)
                comp[4] += x1 - x0 + 1
            else:
                root = len(parent)
                parent.append(root)
                comp_bounds.append([x0, y, x1, y, x1 - x0 + 1])
            current_runs.append((x0, x1, root))
        prev_runs = current_runs
    merged: dict[int, list[int]] = {}
    for cid, bounds in enumerate(comp_bounds):
        root = find(cid)
        if root not in merged:
            merged[root] = bounds[:]
        else:
            target = merged[root]
            target[0] = min(target[0], bounds[0])
            target[1] = min(target[1], bounds[1])
            target[2] = max(target[2], bounds[2])
            target[3] = max(target[3], bounds[3])
            target[4] += bounds[4]
    return [Component(b[0], b[1], b[2], b[3], b[4]) for b in merged.values()]


def _percentile(values: Sequence[float], q: float) -> float:
    if not values:
        return 0.0
    ordered = sorted(values)
    index = min(len(ordered) - 1, max(0, int(round((len(ordered) - 1) * q))))
    return float(ordered[index])


def _pixel_metrics(bitmap: Bitmap) -> dict[str, Any]:
    ink = bitmap.ink_pixels
    if ink == 0:
        return {
            "inkPixels": 0, "inkBBoxPx": None, "minStrokePx": 0, "capHeightPx": 0,
            "componentCount": 0, "strokesOk": False, "capOk": False,
        }
    min_x, min_y, max_x, max_y = bitmap.width, bitmap.height, -1, -1
    for y, row in enumerate(bitmap.rows):
        if row:
            if y < min_y:
                min_y = y
            max_y = y
            highest = row.bit_length() - 1
            lowest = (row & -row).bit_length() - 1
            x_left = bitmap.width - 1 - highest
            x_right = bitmap.width - 1 - lowest
            if x_left < min_x:
                min_x = x_left
            if x_right > max_x:
                max_x = x_right
    comps = _bitmap_components(bitmap)
    long_comps = [c for c in comps if max(c.width, c.height) >= 20 and c.pixels >= 10]
    thicknesses = []
    for comp in long_comps:
        dim = max(comp.width, comp.height)
        thicknesses.append(comp.pixels / dim)
    min_stroke = int(math.floor(min(thicknesses))) if thicknesses else 0
    text_candidates = [
        c.height for c in comps
        if 12 <= c.height <= 140 and 4 <= c.width <= 180 and c.width <= max(c.height * 2.2, 20)
        and c.pixels >= 12
    ]
    cap_height = _percentile(text_candidates, 0.75)
    return {
        "inkPixels": ink,
        "inkBBoxPx": {"x0": min_x, "y0": min_y, "x1": max_x, "y1": max_y},
        "minStrokePx": min_stroke,
        "capHeightPx": cap_height,
        "componentCount": len(comps),
        "strokeSamples": len(thicknesses),
        "capSamples": len(text_candidates),
    }


def _hatch_spacing_px(bitmap: Bitmap, region: Mapping[str, Any]) -> float | None:
    bbox = region["bboxMm"]
    angle = math.radians(float(region["angle"]))
    x0 = int(math.ceil((float(bbox["x"]) + 1.0) * 300.0 / 25.4))
    x1 = int(math.floor((float(bbox["x"]) + float(bbox["width"]) - 1.0) * 300.0 / 25.4))
    y_mid = int(round((float(bbox["y"]) + float(bbox["height"]) / 2.0) * 300.0 / 25.4))
    y_mid = min(max(0, y_mid), bitmap.height - 1)
    row = bitmap.rows[y_mid]
    # Extract black runs in x0..x1 via string slice.
    binary = format(row, f"0{bitmap.width}b")
    segment = binary[max(0, x0):min(bitmap.width, x1)]
    centers = []
    for match in re.finditer(r"1+", segment):
        centers.append((match.start() + match.end() - 1) / 2.0 + max(0, x0))
    if len(centers) < 2:
        return None
    gaps = [centers[i + 1] - centers[i] for i in range(len(centers) - 1)]
    horizontal_gap = _percentile(gaps, 0.5)
    # Perpendicular spacing = horizontal gap * |sin(theta)| for lines at theta.
    return horizontal_gap * abs(math.sin(angle))


def _downsample_2_3(bitmap: Bitmap) -> Bitmap:
    out_w = int(round(bitmap.width * 2.0 / 3.0))
    out_h = int(round(bitmap.height * 2.0 / 3.0))
    x_map = [min(bitmap.width - 1, int(ox * 1.5)) for ox in range(out_w)]
    out_rows: list[int] = []
    for oy in range(out_h):
        y = min(bitmap.height - 1, int(oy * 1.5))
        binary = format(bitmap.rows[y], f"0{bitmap.width}b")
        chars = "".join(binary[i] for i in x_map)
        out_rows.append(int(chars, 2) if chars else 0)
    return Bitmap(out_w, out_h, tuple(out_rows))


def preflight_bitmap(bitmap: Bitmap, *, sheet_number: int = 1, hatch_regions: Sequence[Mapping[str, Any]] = (),
                     two_thirds: bool = True) -> tuple[dict[str, Any], list[dict[str, str]]]:
    violations: list[dict[str, str]] = []
    metrics = _pixel_metrics(bitmap)
    # Blank / clipped checks.
    if metrics["inkPixels"] < 200:
        violations.append({"code": "BLANK_SHEET", "target": f"page:{sheet_number}", "detail": "page has no drawing ink"})
    bbox = metrics["inkBBoxPx"]
    margin_px = int(round(5.0 * 300.0 / 25.4))  # 5 mm outer safety margin
    if bbox is not None:
        if (bbox["x0"] < margin_px or bbox["y0"] < margin_px or
                bbox["x1"] > bitmap.width - 1 - margin_px or
                bbox["y1"] > bitmap.height - 1 - margin_px):
            violations.append({"code": "CLIPPED_SHEET", "target": f"page:{sheet_number}", "detail": "ink clipped at page edge"})
    if metrics["minStrokePx"] < 2:
        violations.append({"code": "STROKE_TOO_THIN", "target": f"page:{sheet_number}", "detail": "strokes must render at >= 2 px"})
    if metrics["capHeightPx"] < 38.0:
        violations.append({"code": "CAP_HEIGHT_TOO_SMALL", "target": f"page:{sheet_number}", "detail": "text cap height must render at >= 38 px"})
    hatch_measured: list[float] = []
    for region in hatch_regions:
        if int(region.get("sheetNumber", sheet_number)) != sheet_number:
            continue
        spacing = _hatch_spacing_px(bitmap, region)
        if spacing is None:
            violations.append({"code": "HATCH_UNMEASURABLE", "target": str(region.get("partId", "hatch")), "detail": "hatch spacing could not be measured"})
        else:
            hatch_measured.append(spacing)
            if spacing < 9.0:
                violations.append({"code": "HATCH_SPACING_TOO_SMALL", "target": str(region.get("partId", "hatch")), "detail": "hatch spacing must render at >= 9 px"})
    reduced_metrics: dict[str, Any] | None = None
    if two_thirds:
        reduced = _downsample_2_3(bitmap)
        reduced_ink = reduced.ink_pixels
        expected_ratio = metrics["inkPixels"] * (4.0 / 9.0)
        retention = reduced_ink / expected_ratio if expected_ratio > 0 else 0.0
        reduced_metrics = {
            "width": reduced.width, "height": reduced.height, "inkPixels": reduced_ink,
            "inkRetention": retention,
            "capHeightPx": metrics["capHeightPx"] * (2.0 / 3.0),
            "minStrokePx": metrics["minStrokePx"] * (2.0 / 3.0),
            "hatchSpacingPx": min(hatch_measured) * (2.0 / 3.0) if hatch_measured else None,
        }
        if reduced_ink < 200 or retention < 0.45 or retention > 2.0:
            violations.append({"code": "TWO_THIRDS_REDUCTION", "target": f"page:{sheet_number}", "detail": "two-thirds-reduction legibility failed"})
        if reduced_metrics["capHeightPx"] < 24.0:
            violations.append({"code": "TWO_THIRDS_REDUCTION", "target": f"page:{sheet_number}", "detail": "text cap height illegible at two-thirds reduction"})
        if (reduced_metrics["minStrokePx"] < 1.0 or
                (reduced_metrics["hatchSpacingPx"] is not None and reduced_metrics["hatchSpacingPx"] < 6.0)):
            violations.append({"code": "TWO_THIRDS_REDUCTION", "target": f"page:{sheet_number}", "detail": "strokes/hatching illegible at two-thirds reduction"})
    report = {
        "sheetNumber": sheet_number,
        "width": bitmap.width,
        "height": bitmap.height,
        "checks": {
            "blank": metrics["inkPixels"] >= 200,
            "clipped": not any(v["code"] == "CLIPPED_SHEET" for v in violations),
            "strokesOk": metrics["minStrokePx"] >= 2,
            "capHeightOk": metrics["capHeightPx"] >= 38.0,
            "hatchSpacingOk": all(x >= 9.0 for x in hatch_measured),
            "twoThirdsOk": reduced_metrics is not None and not any(v["code"] == "TWO_THIRDS_REDUCTION" for v in violations),
        },
        "metrics": {
            "inkPixels": metrics["inkPixels"],
            "inkBBoxPx": metrics["inkBBoxPx"],
            "minStrokePx": metrics["minStrokePx"],
            "capHeightPx": metrics["capHeightPx"],
            "hatchSpacingPx": min(hatch_measured) if hatch_measured else None,
            "components": metrics["componentCount"],
        },
        "twoThirds": reduced_metrics,
    }
    return report, violations


def preflight_pdf(
    pdf: bytes,
    *,
    expected_sheets: int | None = None,
    hatch_regions: Sequence[Mapping[str, Any]] = (),
    two_thirds: bool = True,
) -> dict[str, Any]:
    violations = validate_pdfa(pdf, expected_sheets)
    if violations:
        return {"ok": False, "violations": violations, "pages": [], "renderer": RENDERER_VERSION}
    tiff_pages, version = convert_pdf_to_tiff_pages(pdf, expected_sheets=expected_sheets)
    pdfa_violations = validate_pdfa(pdf, expected_sheets=len(tiff_pages))
    if pdfa_violations:
        return {"ok": False, "violations": pdfa_violations, "pages": [], "renderer": RENDERER_VERSION}
    page_reports: list[dict[str, Any]] = []
    all_violations: list[dict[str, str]] = []
    for index, tiff in enumerate(tiff_pages, 1):
        parsed_tags, bitmap = parse_tiff(tiff)
        report, page_violations = preflight_bitmap(
            bitmap, sheet_number=index, hatch_regions=hatch_regions, two_thirds=two_thirds,
        )
        report["tiff"] = {
            "compression": parsed_tags["compression"],
            "singleStrip": bool(parsed_tags.get("single_strip")),
            "width": bitmap.width,
            "height": bitmap.height,
            "littleEndian": True,
        }
        page_reports.append(report)
        all_violations.extend(page_violations)
    return {
        "ok": not all_violations,
        "violations": all_violations,
        "pages": page_reports,
        "pageCount": len(tiff_pages),
        "expectedSheets": expected_sheets if expected_sheets is not None else len(tiff_pages),
        "popplerVersion": version,
        "renderer": RENDERER_VERSION,
        "tiffBytes": [len(t) for t in tiff_pages],
    }


def tiff_pages_for_pdf(pdf: bytes, *, expected_sheets: int | None = None) -> list[bytes]:
    pages, _ = convert_pdf_to_tiff_pages(pdf, expected_sheets=expected_sheets)
    return pages


# ---------------------------------------------------------------------------
# High-level Track A render
# ---------------------------------------------------------------------------


def render_pdfa_from_ops(sheet_ops_list: Sequence[Sequence[dict[str, Any]]], title: str) -> bytes:
    return build_pdfa(sheet_ops_list, title=title)


def render_track_a(ir: DrawingSet | Mapping[str, Any], *, run_preflight: bool = True) -> dict[str, Any]:
    """Validate, render deterministic PDF/A-1b and run Poppler TIFF preflight."""
    from .drawing_ir import assert_no_raster_input

    if isinstance(ir, Mapping):
        assert_no_raster_input({k: v for k, v in ir.items() if k in {"rasterInputs", "drawingFiles", "images"}})
    aset = validate_or_raise(ir)
    if aset.track != "A":
        raise DrawingFormatError([{"code": "INVALID_TRACK", "target": "track", "detail": "expected Track A IR"}])
    sheet_ops, sheet_meta, hatch_regions = scene_from_ir(aset)
    pdf = render_pdfa_from_ops(sheet_ops, aset.title or "Patent Drawings")
    pdf_violations = validate_pdfa(pdf, expected_sheets=len(aset.sheets))
    if pdf_violations:
        raise DrawingFormatError(pdf_violations)
    preflight = preflight_pdf(
        pdf, expected_sheets=len(aset.sheets), hatch_regions=hatch_regions, two_thirds=run_preflight,
    ) if run_preflight else None
    if preflight is not None and not preflight["ok"]:
        raise DrawingFormatError(preflight["violations"])
    tiff_pages = tiff_pages_for_pdf(pdf, expected_sheets=len(aset.sheets)) if preflight is not None else []
    from .svg_handoff import generate_handoffs
    handoffs = generate_handoffs(aset)
    svgs = [handoff["templateSvg"] for handoff in handoffs]
    svg = svgs[0] if svgs else ""
    return {
        "ir": aset.model_dump(by_alias=True, exclude_none=True),
        "canonicalIr": canonical_ir(aset),
        "irSha256": ir_hash(aset),
        "svg": svg,
        "svgs": svgs,
        "svgSha256": __import__("hashlib").sha256(svg.encode("utf-8")).hexdigest(),
        "pdfa": pdf,
        "pdfSha256": __import__("hashlib").sha256(pdf).hexdigest(),
        "tiffPages": tiff_pages,
        "preflight": preflight,
        "sheetMeta": sheet_meta,
        "hatchRegions": hatch_regions,
        "pdfaValidation": pdf_violations,
    }


def render_track_a_pdf(ir: DrawingSet | Mapping[str, Any]) -> bytes:
    return render_track_a(ir, run_preflight=False)["pdfa"]


# ---------------------------------------------------------------------------
# JSON CLI bridge used by the web drawing workflow (real worker subprocess)
# ---------------------------------------------------------------------------


def _encode_result(result: Mapping[str, Any]) -> dict[str, Any]:
    encoded: dict[str, Any] = {}
    for key, value in result.items():
        if key in {"pdfa"} and isinstance(value, (bytes, bytearray)):
            encoded["pdfaBase64"] = base64.b64encode(bytes(value)).decode("ascii")
        elif key == "tiffPages":
            encoded["tiffPagesBase64"] = [
                base64.b64encode(bytes(page)).decode("ascii") for page in value
            ]
        elif key == "references":
            continue
        elif key == "tiffBytes":
            encoded[key] = value
        else:
            encoded[key] = value
    return encoded


def _emit_json(payload: Mapping[str, Any]) -> None:
    import sys

    sys.stdout.write(json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str))
    sys.stdout.write("\n")
    sys.stdout.flush()


def dispatch_command(request: Mapping[str, Any]) -> dict[str, Any]:
    """Execute one drawing_render JSON command and return its serializable response."""
    command = request.get("command")
    try:
        if command == "track_a":
            result = render_track_a(request["ir"], run_preflight=bool(request.get("runPreflight", True)))
            payload = _encode_result(result)
            payload["ok"] = True
            return payload
        if command == "track_a_build":
            from .drawing_ir import generate_track_a_set

            aset = generate_track_a_set(
                request.get("sheets", []),
                profile=request.get("profile", "INDIA"),
                applicant=request.get("applicant", "SYNTHETIC APPLICANT"),
                title=request.get("title", ""),
                references=request.get("references", []),
                metadata=request.get("metadata"),
            )
            result = render_track_a(aset, run_preflight=bool(request.get("runPreflight", True)))
            payload = _encode_result(result)
            payload["ok"] = True
            return payload
        if command == "handoff":
            from .svg_handoff import generate_handoffs

            handoffs = generate_handoffs(request["ir"], request.get("registry"))
            return {"ok": True, "handoffs": handoffs}
        if command == "track_b":
            from .svg_handoff import validate_track_b_svg

            result = validate_track_b_svg(
                request["svg"], request["manifest"], request.get("registry"),
                render=bool(request.get("runPreflight", True)),
            )
            payload: dict[str, Any] = {
                "ok": bool(result.get("ok")),
                "valid": bool(result.get("valid")),
                "violations": result.get("violations", []),
                "renderer": result.get("renderer"),
            }
            for key in ("preflight", "sheetMeta", "hatchRegions", "trackB_ir", "canonicalIr", "irSha256", "pdfSha256"):
                if key in result:
                    payload[key] = result[key]
            if "pdfa" in result:
                payload["pdfaBase64"] = base64.b64encode(result["pdfa"]).decode("ascii")
            if "tiffPages" in result:
                payload["tiffPagesBase64"] = [
                    base64.b64encode(page).decode("ascii") for page in result["tiffPages"]
                ]
            return payload
        return {"ok": False, "code": "UNKNOWN_COMMAND", "violations": []}
    except DrawingError as exc:
        return {
            "ok": False, "code": exc.code,
            "violations": list(exc.violations),
            "detail": exc.detail,
        }
    except (KeyError, TypeError, ValueError) as exc:
        return {"ok": False, "code": "INVALID_REQUEST", "violations": [], "detail": str(exc)[:200]}


def main(argv: Sequence[str] | None = None) -> int:
    import sys

    _ = argv
    raw = sys.stdin.read()
    try:
        request = json.loads(raw) if raw.strip() else {}
    except json.JSONDecodeError:
        _emit_json({"ok": False, "code": "INVALID_REQUEST", "violations": []})
        return 1
    if not isinstance(request, Mapping):
        _emit_json({"ok": False, "code": "INVALID_REQUEST", "violations": []})
        return 1
    payload = dispatch_command(request)
    _emit_json(payload)
    return 1 if payload.get("code") == "UNKNOWN_COMMAND" else 0


if __name__ == "__main__":
    raise SystemExit(main())
