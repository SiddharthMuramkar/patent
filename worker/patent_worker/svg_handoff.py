"""Track B illustrator handoff: per-sheet SVG 1.1 templates, manifests,
restricted round-trip validation, PDF/A-1b rendering and Poppler preflight.
"""

from __future__ import annotations

from hashlib import sha256
import math
import re
from typing import Any, Mapping, Sequence
from xml.sax.saxutils import escape as xml_escape

from .drawing_ir import (
    ALLOWED_SVG_TAGS,
    CAP_HEIGHT_RATIO,
    DrawingError,
    DrawingFormatError,
    DrawingSet,
    DrawingSheet,
    FIXED_LAYERS,
    FIGURE_RE,
    HATCH_ANGLES,
    HATCH_SPACING_MAX,
    HATCH_SPACING_MIN,
    LINE_WEIGHTS,
    MIN_CAP_HEIGHT_MM,
    MIN_FONT_SIZE_MM,
    PART_ID_RE,
    PLATFORM_LAYERS,
    REF_RE,
    ReferenceBinding,
    SAFE_HEIGHT_MM,
    SAFE_WIDTH_MM,
    SAFE_X0,
    SAFE_X1,
    SAFE_Y0,
    SAFE_Y1,
    SvgGrammarError,
    SvgNode,
    canonical_ir,
    canonical_json,
    generate_hatch_lines,
    ir_hash,
    normalize_data_ref,
    normalize_ir,
    numeral_for_ref_id,
    parse_restricted_svg,
    validate_ir,
    validate_or_raise,
    _weight_ok,
)
from .drawing_render import (
    A4_TIFF_HEIGHT,
    A4_TIFF_WIDTH,
    RENDERER_VERSION,
    _parse_path,
    _platform_ops,
    build_pdfa,
    preflight_pdf,
    render_track_a,
    tiff_pages_for_pdf,
    validate_pdfa,
)

HANDOFF_VERSION = "drawing-handoff.v1"
NUMERAL_ONLY_RE = re.compile(r"^\d+$")
PUNCT_NUMERAL_RE = re.compile(r"^[\s()\[\].,:;/\-]*\d[\s()\[\].,:;/\-]*$")


def _fmt(value: float) -> str:
    text = f"{float(value):.4f}".rstrip("0").rstrip(".")
    return "0" if text in ("", "-0") else text


def _attr(value: str) -> str:
    return xml_escape(value, {'"': "&quot;"})


def _binding_from_any(raw: Mapping[str, Any]) -> ReferenceBinding:
    data = dict(raw)
    if "refId" not in data and "dataRefId" in data:
        data["refId"] = normalize_data_ref(str(data["dataRefId"]))
    if "dataRefId" not in data and "refId" in data and REF_RE.match(str(data["refId"])):
        data["dataRefId"] = "REF-" + str(data["refId"]).split(".", 1)[1]
    return ReferenceBinding.model_validate(data)


def _manifest_ref(binding: ReferenceBinding) -> dict[str, Any]:
    return {
        "dataRefId": binding.data_ref_id(),
        "refId": binding.ref_id,
        "numeral": binding.numeral,
        "kgNodeIds": binding.kg_node_ids,
        "claimElementIds": binding.claim_element_ids,
        "paragraphAnchors": binding.paragraph_anchors,
        "figureIds": binding.figure_ids,
    }


def _template_svg(aset: DrawingSet, sheet: DrawingSheet, sheet_refs: Sequence[ReferenceBinding]) -> str:
    ref_data = {binding.ref_id: binding.data_ref_id() for binding in sheet_refs}
    lines: list[str] = [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<svg xmlns="http://www.w3.org/2000/svg" version="1.1" width="210mm" height="297mm" viewBox="0 0 210 297">',
        '  <g id="guides">',
    ]
    # 5 mm grid inside the India-strict safe box; guides are not printed.
    x = SAFE_X0
    while x <= SAFE_X1 + 1e-9:
        lines.append(
            f'    <line x1="{_fmt(x)}" y1="{_fmt(SAFE_Y0)}" x2="{_fmt(x)}" y2="{_fmt(SAFE_Y1)}" '
            'stroke="#000000" stroke-width="0.15" fill="none"/>'
        )
        x += 5.0
    y = SAFE_Y0
    while y <= SAFE_Y1 + 1e-9:
        lines.append(
            f'    <line x1="{_fmt(SAFE_X0)}" y1="{_fmt(y)}" x2="{_fmt(SAFE_X1)}" y2="{_fmt(y)}" '
            'stroke="#000000" stroke-width="0.15" fill="none"/>'
        )
        y += 5.0
    lines.append("  </g>")
    lines.append('  <g id="geometry">')
    for node in sheet.nodes:
        ref_attr = f' data-ref-id="{ref_data[node.ref_id]}"' if node.ref_id and node.ref_id in ref_data else ""
        lines.append(
            f'    <rect x="{_fmt(node.x)}" y="{_fmt(node.y)}" width="{_fmt(node.width)}" '
            f'height="{_fmt(node.height)}" fill="none" stroke="#000000" '
            f'stroke-width="{_fmt(node.stroke_width)}"{ref_attr}/>'
        )
    lines.append("  </g>")
    lines.append('  <g id="hatching">')
    for part in sheet.hatches:
        adjacent = " ".join(part.adjacent_to)
        adj_attr = f' data-adjacent-to="{_attr(adjacent)}"' if adjacent else ""
        lines.append(
            f'    <g data-part-id="{_attr(part.part_id)}" data-hatch-angle="{part.angle}" '
            f'data-hatch-spacing="{_fmt(part.spacing)}"{adj_attr}>'
        )
        for (p1, p2) in generate_hatch_lines(part):
            lines.append(
                f'      <line x1="{_fmt(p1[0])}" y1="{_fmt(p1[1])}" x2="{_fmt(p2[0])}" '
                f'y2="{_fmt(p2[1])}" stroke="#000000" stroke-width="{_fmt(part.stroke_width)}" fill="none"/>'
            )
        lines.append("    </g>")
    lines.append("  </g>")
    lines.append('  <g id="connectors">')
    for edge in sheet.edges:
        points = " ".join(f"{_fmt(px)},{_fmt(py)}" for px, py in edge.points)
        arrow = "true" if edge.arrow else "false"
        lines.append(
            f'    <polyline points="{points}" fill="none" stroke="#000000" '
            f'stroke-width="{_fmt(edge.stroke_width)}" data-arrow="{arrow}"/>'
        )
    lines.append("  </g>")
    lines.append('  <g id="labels">')
    for label in sheet.labels:
        ref_attr = ""
        if label.ref_id and label.ref_id in ref_data:
            ref_attr = f' data-ref-id="{ref_data[label.ref_id]}"'
        lines.append(
            f'    <text x="{_fmt(label.x)}" y="{_fmt(label.y)}" font-family="PatentSans" '
            f'font-size="{_fmt(label.font_size)}" text-anchor="{label.anchor}" fill="#000000"{ref_attr}>'
            f'{_attr(label.text)}</text>'
        )
    lines.append("  </g>")
    lines.append("</svg>")
    return "\n".join(lines) + "\n"


def generate_handoffs(
    ir: DrawingSet | Mapping[str, Any],
    registry: Sequence[Mapping[str, Any] | ReferenceBinding] | None = None,
) -> list[dict[str, Any]]:
    """Generate per-sheet SVG 1.1 handoff templates and manifests."""
    aset = validate_or_raise(ir)
    registry_bindings = [
        item if isinstance(item, ReferenceBinding) else _binding_from_any(item)
        for item in (registry if registry is not None else aset.references)
    ]
    registry_by_ref: dict[str, ReferenceBinding] = {}
    for binding in registry_bindings:
        registry_by_ref[binding.ref_id] = binding
    # Include source IR references in the registry view even when a partial registry was supplied.
    for binding in aset.references:
        registry_by_ref.setdefault(binding.ref_id, binding)
    registry_sorted = sorted(registry_by_ref.values(), key=lambda b: b.numeral)
    results: list[dict[str, Any]] = []
    for sheet in aset.sheets:
        used_ids = sorted(
            {node.ref_id for node in sheet.nodes if node.ref_id} |
            {label.ref_id for label in sheet.labels if label.ref_id},
            key=lambda ref: numeral_for_ref_id(ref),
        )
        sheet_refs: list[ReferenceBinding] = []
        for ref_id in used_ids:
            binding = registry_by_ref.get(ref_id)
            if binding is None:
                raise DrawingFormatError([{
                    "code": "REFERENCE_NOT_DECLARED", "target": ref_id,
                    "detail": "sheet reference missing from registry",
                }])
            sheet_refs.append(binding)
        svg = _template_svg(aset, sheet, sheet_refs)
        manifest: dict[str, Any] = {
            "version": HANDOFF_VERSION,
            "matterId": aset.metadata.get("matterId"),
            "sourceRevisionId": aset.metadata.get("revisionId"),
            "irSha256": ir_hash(aset),
            "profile": aset.profile,
            "applicant": aset.applicant,
            "title": aset.title,
            "template": sheet.template or aset.template,
            "sheetNumber": sheet.sheet_number,
            "sheetCount": sheet.sheet_count,
            "figureNumber": sheet.figure_number,
            "figureLabel": sheet.figure_label,
            "catchword": sheet.catchword,
            "page": {
                "widthMm": 210.0, "heightMm": 297.0, "gridMm": 5.0, "gutterMm": 8.0,
                "safeBoxMm": {"x0": SAFE_X0, "y0": SAFE_Y0, "x1": SAFE_X1, "y1": SAFE_Y1},
            },
            "fixedLayers": list(FIXED_LAYERS),
            "platformRetainedLayers": list(PLATFORM_LAYERS),
            "lineWeightsMm": {
                "outline": LINE_WEIGHTS["outline"][0],
                "connector": LINE_WEIGHTS["connector"][0],
                "hatch": LINE_WEIGHTS["hatch"][0],
                "globalBounds": [0.15, 0.70],
            },
            "rules": {
                "capHeightMm": MIN_CAP_HEIGHT_MM,
                "hatchAngles": list(HATCH_ANGLES),
                "hatchSpacingMm": [HATCH_SPACING_MIN, HATCH_SPACING_MAX],
                "minStrokePx": 2,
                "minCapPx": 38,
                "minHatchSpacingPx": 9,
                "tiff": {
                    "width": A4_TIFF_WIDTH, "height": A4_TIFF_HEIGHT, "dpi": 300,
                    "compression": "CCITT_G4", "endian": "little", "strips": 1,
                },
            },
            "refs": [_manifest_ref(binding) for binding in sheet_refs],
            "registry": [_manifest_ref(binding) for binding in registry_sorted],
        }
        svg_hash = sha256(svg.encode("utf-8")).hexdigest()
        manifest["svgSha256"] = svg_hash
        manifest_hash = sha256(canonical_json(manifest).encode("utf-8")).hexdigest()
        results.append({
            "sheetNumber": sheet.sheet_number,
            "sheetCount": sheet.sheet_count,
            "figureLabel": sheet.figure_label,
            "templateSvg": svg,
            "manifest": manifest,
            "svgSha256": svg_hash,
            "manifestSha256": manifest_hash,
        })
    return results


build_handoff_templates = generate_handoffs
generate_handoff_templates = generate_handoffs


def _parse_points(value: str) -> list[tuple[float, float]]:
    tokens = [token for token in re.split(r"[,\s]+", value.strip()) if token]
    if len(tokens) < 4 or len(tokens) % 2:
        raise DrawingFormatError([{"code": "INVALID_POINTS", "target": "svg", "detail": "invalid points"}])
    try:
        numbers = [float(token) for token in tokens]
    except ValueError:
        raise DrawingFormatError([{"code": "INVALID_POINTS", "target": "svg", "detail": "invalid points"}]) from None
    return [(numbers[i], numbers[i + 1]) for i in range(0, len(numbers), 2)]


def _path_geometry_points(d: str) -> list[tuple[float, float]]:
    commands = _parse_path(d)
    points: list[tuple[float, float]] = []
    cx = cy = 0.0
    for cmd, vals in commands:
        if cmd in "Mm":
            nx, ny = vals[0] + (cx if cmd == "m" else 0), vals[1] + (cy if cmd == "m" else 0)
            cx, cy = nx, ny
            points.append((cx, cy))
        elif cmd in "Ll":
            nx, ny = vals[0] + (cx if cmd == "l" else 0), vals[1] + (cy if cmd == "l" else 0)
            cx, cy = nx, ny
            points.append((cx, cy))
        elif cmd in "Hh":
            cx = vals[0] + (cx if cmd == "h" else 0)
            points.append((cx, cy))
        elif cmd in "Vv":
            cy = vals[0] + (cy if cmd == "v" else 0)
            points.append((cx, cy))
        elif cmd in "Cc":
            coords = list(vals)
            if cmd == "c":
                coords = [coords[0] + cx, coords[1] + cy, coords[2] + cx, coords[3] + cy,
                          coords[4] + cx, coords[5] + cy]
            points.extend([(coords[0], coords[1]), (coords[2], coords[3]), (coords[4], coords[5])])
            cx, cy = coords[4], coords[5]
        elif cmd in "Qq":
            coords = list(vals)
            if cmd == "q":
                coords = [coords[0] + cx, coords[1] + cy, coords[2] + cx, coords[3] + cy]
            points.extend([(coords[0], coords[1]), (coords[2], coords[3])])
            cx, cy = coords[2], coords[3]
    return points


def _num(attrs: Mapping[str, str], name: str, default: float = 0.0) -> float:
    return float(attrs.get(name, default))


def _element_points(element: SvgNode) -> list[tuple[float, float]]:
    tag, attrs = element.tag, element.attrs
    if tag == "rect":
        x, y = _num(attrs, "x"), _num(attrs, "y")
        w, h = _num(attrs, "width"), _num(attrs, "height")
        return [(x, y), (x + w, y + h)]
    if tag == "line":
        return [(_num(attrs, "x1"), _num(attrs, "y1")), (_num(attrs, "x2"), _num(attrs, "y2"))]
    if tag in ("polyline", "polygon"):
        return _parse_points(attrs.get("points", ""))
    if tag == "circle":
        cx, cy, r = _num(attrs, "cx"), _num(attrs, "cy"), _num(attrs, "r")
        return [(cx - r, cy - r), (cx + r, cy + r)]
    if tag == "ellipse":
        cx, cy, rx, ry = _num(attrs, "cx"), _num(attrs, "cy"), _num(attrs, "rx"), _num(attrs, "ry")
        return [(cx - rx, cy - ry), (cx + rx, cy + ry)]
    if tag == "path":
        return _path_geometry_points(attrs.get("d", ""))
    if tag == "text":
        return [(_num(attrs, "x"), _num(attrs, "y"))]
    return []


def _bbox(points: Sequence[tuple[float, float]]) -> tuple[float, float, float, float]:
    xs = [p[0] for p in points]
    ys = [p[1] for p in points]
    return min(xs), min(ys), max(xs), max(ys)


def _within_safe_box(points: Sequence[tuple[float, float]]) -> bool:
    if not points:
        return True
    x0, y0, x1, y1 = _bbox(points)
    return (
        x0 >= SAFE_X0 - 1e-6 and y0 >= SAFE_Y0 - 1e-6 and
        x1 <= SAFE_X1 + 1e-6 and y1 <= SAFE_Y1 + 1e-6
    )


def _layer_children(root: SvgNode) -> tuple[dict[str, SvgNode], list[dict[str, str]]]:
    violations: list[dict[str, str]] = []
    layers: dict[str, SvgNode] = {}
    for child in root.children:
        if child.tag != "g" or "id" not in child.attrs:
            violations.append({"code": "LAYER_STRUCTURE", "target": child.tag, "detail": "fixed top-level layer groups required"})
            continue
        layer = child.attrs["id"]
        if layer not in FIXED_LAYERS:
            violations.append({"code": "FIXED_LAYER", "target": layer, "detail": "unknown or platform-owned layer"})
            continue
        if layer in layers:
            violations.append({"code": "FIXED_LAYER", "target": layer, "detail": "duplicate layer"})
            continue
        layers[layer] = child
    for required in FIXED_LAYERS:
        if required not in layers:
            violations.append({"code": "FIXED_LAYER", "target": required, "detail": "missing fixed layer"})
    if root.children and any(child.tag == "g" and child.attrs.get("id") in PLATFORM_LAYERS for child in root.children):
        violations.append({"code": "PLATFORM_LAYER_FORBIDDEN", "target": "layer", "detail": "platform retains figure-labels/sheet-frame"})
    return layers, violations


def _stroke_and_fill(element: SvgNode, role: str, violations: list[dict[str, str]]) -> dict[str, Any]:
    attrs = element.attrs
    stroke = attrs.get("stroke", "none")
    fill = attrs.get("fill", "none")
    stroke_width = 0.0
    weight_role = {"geometry": "outline", "connectors": "connector", "hatching": "hatch", "hatch": "hatch"}.get(role, role)
    black_strokes = {"#000000", "#000", "black"}
    white_tones = {"none", "white", "#fff", "#ffffff", "#FFFFFF"}
    if weight_role in ("outline", "connector", "hatch"):
        if stroke not in black_strokes:
            violations.append({"code": "LINE_WEIGHT", "target": f"{role}:{element.tag}", "detail": "black stroke required"})
        elif "stroke-width" not in attrs:
            violations.append({"code": "LINE_WEIGHT", "target": f"{role}:{element.tag}", "detail": "stroke-width required"})
        else:
            stroke_width = float(attrs["stroke-width"])
            if not _weight_ok(stroke_width, weight_role):
                violations.append({
                    "code": "LINE_WEIGHT", "target": f"{role}:{element.tag}",
                    "detail": f"{role} stroke width outside {role} tolerance/bounds",
                })
    elif stroke not in white_tones:
        if "stroke-width" not in attrs:
            violations.append({"code": "LINE_WEIGHT", "target": f"{role}:{element.tag}", "detail": "stroke-width required"})
        else:
            stroke_width = float(attrs["stroke-width"])
            if not _weight_ok(stroke_width, weight_role):
                violations.append({
                    "code": "LINE_WEIGHT", "target": f"{role}:{element.tag}",
                    "detail": f"{role} stroke width outside tolerance/bounds",
                })
    return {"stroke": stroke, "fill": fill, "stroke_width": stroke_width}


def _svg_element_to_op(element: SvgNode, role: str, violations: list[dict[str, str]]) -> dict[str, Any] | None:
    attrs = element.attrs
    style = _stroke_and_fill(element, role, violations)
    tag = element.tag
    if tag == "rect":
        return {
            "kind": "rect", "x": _num(attrs, "x"), "y": _num(attrs, "y"),
            "width": _num(attrs, "width"), "height": _num(attrs, "height"),
            "stroke": style["stroke"], "stroke_width": style["stroke_width"],
            "fill": style["fill"], "layer": role,
        }
    if tag == "line":
        return {
            "kind": "line", "x1": _num(attrs, "x1"), "y1": _num(attrs, "y1"),
            "x2": _num(attrs, "x2"), "y2": _num(attrs, "y2"),
            "stroke": style["stroke"], "stroke_width": style["stroke_width"],
            "fill": style["fill"], "layer": role,
        }
    if tag in ("polyline", "polygon"):
        return {
            "kind": tag, "points": _parse_points(attrs.get("points", "")),
            "stroke": style["stroke"], "stroke_width": style["stroke_width"],
            "fill": style["fill"], "layer": role,
            "arrow": attrs.get("data-arrow") == "true",
        }
    if tag == "circle":
        return {
            "kind": "circle", "cx": _num(attrs, "cx"), "cy": _num(attrs, "cy"), "r": _num(attrs, "r"),
            "stroke": style["stroke"], "stroke_width": style["stroke_width"],
            "fill": style["fill"], "layer": role,
        }
    if tag == "ellipse":
        return {
            "kind": "ellipse", "cx": _num(attrs, "cx"), "cy": _num(attrs, "cy"),
            "rx": _num(attrs, "rx"), "ry": _num(attrs, "ry"),
            "stroke": style["stroke"], "stroke_width": style["stroke_width"],
            "fill": style["fill"], "layer": role,
        }
    if tag == "path":
        return {
            "kind": "path", "d": attrs.get("d", ""),
            "stroke": style["stroke"], "stroke_width": style["stroke_width"],
            "fill": style["fill"], "layer": role,
            "arrow": attrs.get("data-arrow") == "true",
        }
    return None


def _collect_hatch_groups(layer: SvgNode, sheet_number: int, violations: list[dict[str, str]]) -> tuple[list[dict[str, Any]], list[dict[str, Any]]]:
    hatch_regions: list[dict[str, Any]] = []
    ops: list[dict[str, Any]] = []
    groups: list[dict[str, Any]] = []
    for child in layer.children:
        if child.tag != "g":
            violations.append({"code": "LAYER_STRUCTURE", "target": "hatching", "detail": "hatching must contain part groups only"})
            continue
        attrs = child.attrs
        part_id = attrs.get("data-part-id", "")
        if not PART_ID_RE.match(part_id):
            violations.append({"code": "HATCH_GROUP", "target": "hatching", "detail": "valid data-part-id required"})
            continue
        try:
            declared_angle = int(attrs.get("data-hatch-angle", ""))
        except ValueError:
            declared_angle = 0
        if declared_angle not in HATCH_ANGLES:
            violations.append({"code": "HATCH_ANGLE", "target": part_id, "detail": "angle must be 45 or 135"})
        lines_data: list[tuple[tuple[float, float], tuple[float, float]]] = []
        group_ops: list[dict[str, Any]] = []
        for line in child.children:
            if line.tag != "line":
                violations.append({"code": "FORBIDDEN_SVG_TAG", "target": part_id, "detail": "hatching groups contain line elements only"})
                continue
            style = _stroke_and_fill(line, "hatch", violations)
            p1 = (_num(line.attrs, "x1"), _num(line.attrs, "y1"))
            p2 = (_num(line.attrs, "x2"), _num(line.attrs, "y2"))
            if not _within_safe_box([p1, p2]):
                violations.append({"code": "SAFE_BOX", "target": part_id, "detail": "hatch line outside safe box"})
            lines_data.append((p1, p2))
            group_ops.append({
                "kind": "line", "x1": p1[0], "y1": p1[1], "x2": p2[0], "y2": p2[1],
                "stroke": style["stroke"], "stroke_width": style["stroke_width"],
                "fill": style["fill"], "layer": "hatching",
            })
        # Validate angles and spacing from actual line geometry.
        angles_seen: list[int] = []
        offsets: list[float] = []
        nx = ny = 0.0
        direction_angle = None
        for p1, p2 in lines_data:
            dx, dy = p2[0] - p1[0], p2[1] - p1[1]
            if abs(dx) < 1e-9 and abs(dy) < 1e-9:
                violations.append({"code": "HATCH_GEOMETRY", "target": part_id, "detail": "zero-length hatch line"})
                continue
            angle_deg = math.degrees(math.atan2(dy, dx)) % 180.0
            if abs(angle_deg - 45.0) <= 1.0:
                line_angle = 45
            elif abs(angle_deg - 135.0) <= 1.0:
                line_angle = 135
            else:
                line_angle = int(round(angle_deg))
            angles_seen.append(line_angle)
            if line_angle != declared_angle:
                violations.append({"code": "HATCH_ANGLE", "target": part_id, "detail": "hatch line angle disagrees with group angle"})
            if direction_angle is None:
                direction_angle = line_angle
                length = math.hypot(dx, dy)
                ux, uy = dx / length, dy / length
                nx, ny = -uy, ux
            offsets.append(nx * p1[0] + ny * p1[1])
        if len(lines_data) < 2:
            violations.append({"code": "HATCH_SPACING", "target": part_id, "detail": "at least two hatch lines required to verify spacing"})
        if len(offsets) >= 2:
            ordered = sorted(offsets)
            diffs = [ordered[i + 1] - ordered[i] for i in range(len(ordered) - 1)]
            declared_spacing = attrs.get("data-hatch-spacing")
            if declared_spacing is not None:
                try:
                    declared_value = float(declared_spacing)
                    if not (HATCH_SPACING_MIN - 1e-9 <= declared_value <= HATCH_SPACING_MAX + 1e-9):
                        violations.append({"code": "HATCH_SPACING", "target": part_id, "detail": "declared spacing out of range"})
                    for diff in diffs:
                        if abs(diff - declared_value) > 0.25:
                            violations.append({"code": "HATCH_SPACING", "target": part_id, "detail": "actual hatch spacing differs from declared"})
                            break
                except ValueError:
                    violations.append({"code": "HATCH_SPACING", "target": part_id, "detail": "invalid data-hatch-spacing"})
            for diff in diffs:
                if not (HATCH_SPACING_MIN - 1e-9 <= diff <= HATCH_SPACING_MAX + 1e-9):
                    violations.append({"code": "HATCH_SPACING", "target": part_id, "detail": "hatch spacing must be 0.8–2.5 mm"})
                    break
        points = [p for pair in lines_data for p in pair]
        bbox = None
        if points:
            x0, y0, x1, y1 = _bbox(points)
            bbox = {"x": x0, "y": y0, "width": x1 - x0, "height": y1 - y0}
            hatch_regions.append({
                "sheetNumber": sheet_number, "partId": part_id, "bboxMm": bbox,
                "angle": declared_angle,
                "spacingMm": float(attrs.get("data-hatch-spacing", 0) or 0) or None,
            })
        groups.append({
            "partId": part_id, "angle": declared_angle, "bbox": bbox,
            "adjacentTo": [token for token in re.split(r"[\s,]+", attrs.get("data-adjacent-to", "")) if token],
        })
        ops.extend(group_ops)
    # Adjacent parts must alternate 45/135.
    group_map = {group["partId"]: group for group in groups}
    for group in groups:
        for neighbor_id in group["adjacentTo"]:
            neighbor = group_map.get(neighbor_id)
            if neighbor is None:
                violations.append({"code": "HATCH_ALTERNATION", "target": group["partId"], "detail": "adjacent hatch part missing"})
            elif neighbor["angle"] == group["angle"]:
                violations.append({"code": "HATCH_ALTERNATION", "target": f"{group['partId']}/{neighbor_id}", "detail": "adjacent parts must alternate 45°/135°"})
    for i in range(len(groups)):
        for j in range(i + 1, len(groups)):
            a, b = groups[i], groups[j]
            if a["bbox"] is None or b["bbox"] is None:
                continue
            ax0, ay0 = a["bbox"]["x"], a["bbox"]["y"]
            ax1, ay1 = ax0 + a["bbox"]["width"], ay0 + a["bbox"]["height"]
            bx0, by0 = b["bbox"]["x"], b["bbox"]["y"]
            bx1, by1 = bx0 + b["bbox"]["width"], by0 + b["bbox"]["height"]
            gap_x = max(ax0 - bx1, bx0 - ax1, 0.0)
            gap_y = max(ay0 - by1, by0 - ay1, 0.0)
            overlap_x = min(ax1, bx1) - max(ax0, bx0) >= -1.0
            overlap_y = min(ay1, by1) - max(ay0, by0) >= -1.0
            if gap_x <= 2.0 and gap_y <= 2.0 and (overlap_x or overlap_y) and a["angle"] == b["angle"]:
                violations.append({"code": "HATCH_ALTERNATION", "target": f"{a['partId']}/{b['partId']}", "detail": "adjacent parts must alternate 45°/135°"})
    return hatch_regions, ops


def validate_track_b_svg(
    svg: bytes | str,
    manifest: Mapping[str, Any],
    registry: Sequence[Mapping[str, Any] | ReferenceBinding] | None = None,
    *,
    render: bool = True,
) -> dict[str, Any]:
    """Validate an uploaded Track B SVG round-trip deterministically.

    Returns a JSON-friendly report; never raises for validation findings. When
    render=True it also renders deterministic PDF/A-1b and runs Poppler
    300-DPI TIFF preflight.
    """
    violations: list[dict[str, Any]] = []
    try:
        root = parse_restricted_svg(svg)
    except SvgGrammarError as exc:
        return {"ok": False, "valid": False, "violations": list(exc.violations), "renderer": RENDERER_VERSION}
    except DrawingError as exc:
        return {"ok": False, "valid": False, "violations": list(exc.violations) or [{"code": exc.code, "target": "svg", "detail": str(exc)}], "renderer": RENDERER_VERSION}

    def add(code: str, target: str, detail: str) -> None:
        violations.append({"code": code, "target": target, "detail": detail})

    layers, layer_violations = _layer_children(root)
    violations.extend(layer_violations)

    # Registry and sheet-level declared refs.
    reg_items = list(registry) if registry is not None else list(manifest.get("registry", []))
    if not reg_items:
        reg_items = list(manifest.get("registry", []))
    reg_by_ref: dict[str, ReferenceBinding] = {}
    for raw in reg_items:
        try:
            binding = _binding_from_any(raw)
        except Exception:
            add("INVALID_MANIFEST_REF", "registry", "invalid registry entry")
            continue
        reg_by_ref[binding.ref_id] = binding
    if registry is not None:
        for raw in manifest.get("registry", []):
            try:
                binding = _binding_from_any(raw)
                reg_by_ref.setdefault(binding.ref_id, binding)
            except Exception:
                pass
    declared_by_ref: dict[str, ReferenceBinding] = {}
    for raw in manifest.get("refs", []):
        try:
            binding = _binding_from_any(raw)
            if binding.ref_id not in reg_by_ref:
                add("UNDECLARED_REFERENCE_NUMERAL", binding.ref_id, "manifest reference is not in the Matter registry")
            elif binding.numeral != reg_by_ref[binding.ref_id].numeral:
                add("REF_NUMERAL_MISMATCH", binding.ref_id, "manifest numeral disagrees with registry")
            declared_by_ref[binding.ref_id] = binding
        except Exception:
            add("INVALID_MANIFEST_REF", "refs", "invalid manifest reference")
    # Manifest metadata rules.
    profile = str(manifest.get("profile", "INDIA"))
    if profile not in ("US", "PCT", "INDIA"):
        add("UNKNOWN_PROFILE", profile, "profile must be US, PCT or INDIA")
    sheet_number = int(manifest.get("sheetNumber", 0) or 0)
    sheet_count = int(manifest.get("sheetCount", 0) or 0)
    if not (1 <= sheet_number <= sheet_count):
        add("SHEET_PARITY", "manifest", "sheet number/count invalid")
    figure_label = str(manifest.get("figureLabel", ""))
    if not FIGURE_RE.match(figure_label):
        add("FIGURE_LABEL", figure_label, "figure label must be FIG. N or FIG. NA")
    catchword = str(manifest.get("catchword", ""))
    if catchword:
        words = [w for w in catchword.strip().split() if w]
        if len(words) > 3 or len(catchword) > 24:
            add("CATCHWORD", "manifest", "catchword must be <=3 words and <=24 characters")
    for expected_layer in manifest.get("fixedLayers", list(FIXED_LAYERS)):
        if expected_layer not in FIXED_LAYERS:
            add("FIXED_LAYER", str(expected_layer), "manifest declares unknown layer")
    for layer_name, layer_node in layers.items():
        if layer_name == "guides":
            for child in layer_node.children:
                if child.tag not in {"line", "polyline", "rect"}:
                    add("FORBIDDEN_SVG_TAG", "guides", "guides may only contain line/polyline/rect")
                elif child.tag in {"line", "polyline", "rect"}:
                    try:
                        if not _within_safe_box(_element_points(child)):
                            add("SAFE_BOX", "guides", "guide element outside safe box")
                    except DrawingFormatError:
                        add("INVALID_POINTS", "guides", "invalid guide geometry")
            continue
        if layer_name in ("geometry", "connectors", "labels"):
            for child in layer_node.children:
                if child.tag == "g":
                    add("LAYER_STRUCTURE", layer_name, "nested groups are only allowed for hatching parts")
        allowed_children = {
            "geometry": {"rect", "line", "polyline", "polygon", "circle", "ellipse", "path"},
            "connectors": {"line", "polyline", "polygon", "path"},
            "labels": {"text"},
        }
        if layer_name in allowed_children:
            for child in layer_node.children:
                if child.tag not in allowed_children[layer_name]:
                    add("FORBIDDEN_SVG_TAG", f"{layer_name}:{child.tag}", "element not allowed in this fixed layer")
                if layer_name == "labels" and child.tag == "text":
                    if "font-size" not in child.attrs:
                        add("CAP_HEIGHT", "labels", "font-size required on labels")
                    if "font-family" not in child.attrs:
                        add("FORBIDDEN_FONT", "labels", "pinned PatentSans font-family required")
                try:
                    points = _element_points(child)
                    if not _within_safe_box(points):
                        add("SAFE_BOX", f"{layer_name}:{child.tag}", "element outside India-strict safe box")
                except (DrawingFormatError, ValueError):
                    add("INVALID_ATTRIBUTES", f"{layer_name}:{child.tag}", "invalid geometry attributes")

    # Reference bindings, orphan numerals and bare Arabic numerals.
    referenced: set[str] = set()
    for layer_name in ("geometry", "hatching", "connectors", "labels"):
        layer_node = layers.get(layer_name)
        if layer_node is None:
            continue
        stack = list(layer_node.children)
        while stack:
            element = stack.pop()
            stack.extend(element.children)
            ref_attr = element.attrs.get("data-ref-id")
            if ref_attr is not None:
                try:
                    canonical = normalize_data_ref(ref_attr)
                except ValueError:
                    add("INVALID_REF_ID", ref_attr, "data-ref-id must be REF-#### or REF.####")
                    continue
                if canonical not in reg_by_ref:
                    add("UNDECLARED_REFERENCE_NUMERAL", canonical, "data-ref-id not in Matter registry")
                elif canonical not in declared_by_ref:
                    add("UNDECLARED_REFERENCE_NUMERAL", canonical, "data-ref-id not declared in sheet manifest")
                else:
                    referenced.add(canonical)
                if element.tag == "text":
                    binding = reg_by_ref.get(canonical)
                    if binding is not None and element.text is not None and str(element.text).strip() != str(binding.numeral):
                        add("BARE_ARABIC_NUMERAL", str(element.text), "bound label must be the bare Arabic registry numeral")
            if element.tag == "text":
                text_value = (element.text or "").strip()
                if NUMERAL_ONLY_RE.match(text_value):
                    if ref_attr is None:
                        add("ORPHAN_NUMERAL", text_value, "numeric label has no data-ref-id binding")
                elif PUNCT_NUMERAL_RE.match(text_value):
                    add("BARE_ARABIC_NUMERAL", text_value, "drawing numerals must be bare Arabic numerals")
    for ref_id in sorted(declared_by_ref):
        if ref_id not in referenced:
            add("MISSING_REFERENCE_NUMERAL", ref_id, "declared sheet reference not bound in SVG")

    # Line weights for geometry/connectors and hatching + cap height for labels.
    ops: list[dict[str, Any]] = []
    hatch_regions: list[dict[str, Any]] = []
    if "geometry" in layers:
        for child in layers["geometry"].children:
            if child.tag in {"rect", "line", "polyline", "polygon", "circle", "ellipse", "path"}:
                op = _svg_element_to_op(child, "geometry", violations)
                if op:
                    ops.append(op)
    if "connectors" in layers:
        for child in layers["connectors"].children:
            if child.tag in {"line", "polyline", "polygon", "path"}:
                op = _svg_element_to_op(child, "connectors", violations)
                if op:
                    ops.append(op)
    if "hatching" in layers:
        regions, hatch_ops = _collect_hatch_groups(layers["hatching"], sheet_number, violations)
        hatch_regions.extend(regions)
        ops.extend(hatch_ops)
    if "labels" in layers:
        for child in layers["labels"].children:
            if child.tag != "text":
                continue
            font_size = float(child.attrs.get("font-size", 0) or 0)
            if font_size * CAP_HEIGHT_RATIO < MIN_CAP_HEIGHT_MM - 1e-9:
                add("CAP_HEIGHT", str(child.text or ""), "cap height must be at least 3.2 mm")
            if "data-ref-id" not in child.attrs and NUMERAL_ONLY_RE.match((child.text or "").strip()):
                pass  # already reported orphan
            ops.append({
                "kind": "text", "text": str(child.text or ""),
                "x": _num(child.attrs, "x"), "y": _num(child.attrs, "y"),
                "font_size": font_size,
                "anchor": child.attrs.get("text-anchor", "start"),
                "fill": child.attrs.get("fill", "#000000"),
                "layer": "labels",
            })

    if violations:
        return {
            "ok": False, "valid": False, "violations": violations,
            "renderer": RENDERER_VERSION, "sheetMeta": [],
        }

    # Build platform rendering ops and PDF/A-1b.
    platform_ops, sheet_meta = _platform_ops(
        profile, sheet_number, sheet_count, figure_label,
        str(manifest.get("applicant", "SYNTHETIC APPLICANT")), catchword,
    )
    all_ops = ops + platform_ops
    title = str(manifest.get("title", "Patent Drawings"))
    try:
        pdf = build_pdfa([all_ops], title=title)
        pdf_violations = validate_pdfa(pdf, expected_sheets=1)
        if pdf_violations:
            return {
                "ok": False, "valid": False, "violations": pdf_violations,
                "renderer": RENDERER_VERSION, "sheetMeta": [sheet_meta],
            }
        preflight = preflight_pdf(
            pdf, expected_sheets=1, hatch_regions=hatch_regions, two_thirds=True,
        ) if render else None
        if preflight is not None and not preflight["ok"]:
            return {
                "ok": False, "valid": False, "violations": preflight["violations"],
                "renderer": RENDERER_VERSION, "sheetMeta": [sheet_meta], "preflight": preflight,
                "pdfa": pdf,
            }
        tiff_pages = tiff_pages_for_pdf(pdf, expected_sheets=1) if preflight is not None else []
    except DrawingError as exc:
        return {
            "ok": False, "valid": False,
            "violations": list(exc.violations) or [{"code": exc.code, "target": "drawing", "detail": str(exc)}],
            "renderer": RENDERER_VERSION, "sheetMeta": [sheet_meta],
        }

    fig_match = FIGURE_RE.match(figure_label)
    figure_number = int(fig_match.group(1)) if fig_match else 1
    figure_suffix = fig_match.group(2) if fig_match else ""
    track_b_set = DrawingSet(
        version="drawing-ir.v1",
        track="B",
        profile=profile,
        template=str(manifest.get("template") or "") or None,
        applicant=str(manifest.get("applicant", "SYNTHETIC APPLICANT")),
        title=title,
        sheets=[DrawingSheet(
            template=str(manifest.get("template") or "") or None,
            sheetNumber=sheet_number,
            sheetCount=sheet_count,
            figureLabel=figure_label,
            figureNumber=figure_number,
            figureSuffix=figure_suffix,
            catchword=catchword,
            primitives=ops,
        )],
        references=sorted(reg_by_ref.values(), key=lambda b: b.numeral),
        metadata={
            "matterId": manifest.get("matterId"),
            "revisionId": manifest.get("sourceRevisionId"),
            "irSha256": manifest.get("irSha256"),
            "handoffVersion": HANDOFF_VERSION,
        },
    )
    track_b_ir = track_b_set.model_dump(by_alias=True, exclude_none=True)
    return {
        "ok": True,
        "valid": True,
        "violations": [],
        "renderer": RENDERER_VERSION,
        "pdfa": pdf,
        "pdfSha256": sha256(pdf).hexdigest(),
        "tiffPages": tiff_pages,
        "preflight": preflight,
        "sheetMeta": [sheet_meta],
        "hatchRegions": hatch_regions,
        "trackB_ir": track_b_ir,
        "canonicalIr": canonical_ir(track_b_set),
        "irSha256": ir_hash(track_b_set),
        "references": reg_by_ref,
    }


def render_track_b(
    svg: bytes | str,
    manifest: Mapping[str, Any],
    registry: Sequence[Mapping[str, Any] | ReferenceBinding] | None = None,
) -> dict[str, Any]:
    result = validate_track_b_svg(svg, manifest, registry, render=True)
    if not result["ok"]:
        raise DrawingFormatError(result.get("violations") or [{
            "code": "DRAWING_FORMAT_VIOLATION", "target": "svg", "detail": "Track B validation failed",
        }])
    return result


def assert_valid_track_b_svg(
    svg: bytes | str,
    manifest: Mapping[str, Any],
    registry: Sequence[Mapping[str, Any] | ReferenceBinding] | None = None,
) -> dict[str, Any]:
    result = validate_track_b_svg(svg, manifest, registry, render=True)
    if not result["ok"]:
        raise DrawingFormatError(result.get("violations") or [{
            "code": "DRAWING_FORMAT_VIOLATION", "target": "svg", "detail": "Track B validation failed",
        }])
    return result
