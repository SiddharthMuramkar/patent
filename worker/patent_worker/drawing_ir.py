"""Canonical Drawing IR, Track A layout, validators, Restricted SVG grammar and
Reference Numeral Registry helpers.

All geometry is in millimetres on an A4 portrait page (210 x 297 mm). The
India-strict safe box is 140 x 227 mm with 40 mm top/left and 30 mm bottom/right
margins. The module is deterministic and has no model or network access.
"""

from __future__ import annotations

from hashlib import sha256
import json
import math
import re
from dataclasses import dataclass
from typing import Any, Iterable, Mapping, Sequence

from lxml import etree
from pydantic import BaseModel, ConfigDict, Field

# ---------------------------------------------------------------------------
# Constants
# ---------------------------------------------------------------------------

PAGE_WIDTH_MM = 210.0
PAGE_HEIGHT_MM = 297.0
SAFE_X0 = 40.0
SAFE_Y0 = 40.0
SAFE_X1 = 180.0
SAFE_Y1 = 267.0
SAFE_WIDTH_MM = 140.0
SAFE_HEIGHT_MM = 227.0
GRID_MM = 5.0
GUTTER_MM = 8.0
MIN_NODE_WIDTH_MM = 30.0
MIN_NODE_HEIGHT_MM = 12.0
MIN_CAP_HEIGHT_MM = 3.2
CAP_HEIGHT_RATIO = 0.7  # embedded PatentSans cap height / em
MIN_FONT_SIZE_MM = MIN_CAP_HEIGHT_MM / CAP_HEIGHT_RATIO
MIN_WEIGHT_MM = 0.15
MAX_WEIGHT_MM = 0.70
LINE_WEIGHTS = {
    "outline": (0.35, 0.05),
    "connector": (0.25, 0.03),
    "hatch": (0.18, 0.02),
}
HATCH_SPACING_MIN = 0.8
HATCH_SPACING_MAX = 2.5
HATCH_ANGLES = (45, 135)
FIGURE_RE = re.compile(r"^FIG\. ([1-9]\d*)([A-Z]?)$")
REF_RE = re.compile(r"^REF\.(\d{4})$")
DATA_REF_RE = re.compile(r"^REF[.-](\d{4})$")
NUMERAL_RE = re.compile(r"^[1-9]\d*$")
PART_ID_RE = re.compile(r"^[A-Za-z0-9_.-]+$")

SUPPORTED_TEMPLATES = (
    "block_architecture",
    "flowchart",
    "dataflow_pipeline",
    "sequence_interaction",
    "state_machine",
    "layered_stack",
)
SUPPORTED_PROFILES = ("US", "PCT", "INDIA")
FIXED_LAYERS = ("guides", "geometry", "hatching", "connectors", "labels")
PLATFORM_LAYERS = ("figure-labels", "sheet-frame")
ALL_LAYERS = FIXED_LAYERS + PLATFORM_LAYERS

SVG_NS = "http://www.w3.org/2000/svg"
ALLOWED_SVG_TAGS = frozenset(
    {"svg", "g", "rect", "line", "polyline", "polygon", "circle", "ellipse", "path", "text"}
)
FORBIDDEN_SVG_TAGS = frozenset(
    {
        "image", "style", "script", "filter", "linearGradient", "radialGradient",
        "mask", "pattern", "defs", "use", "foreignObject", "iframe", "object",
        "embed", "a", "switch", "symbol", "marker", "clipPath", "metadata",
        "title", "desc", "animate", "animateTransform", "set", "textPath", "tspan",
    }
)
ALLOWED_SVG_ATTRS = {
    "svg": {"version", "width", "height", "viewBox", "xmlns"},
    "g": {"id", "data-part-id", "data-hatch-angle", "data-hatch-spacing", "data-adjacent-to"},
    "rect": {"x", "y", "width", "height", "rx", "ry", "fill", "stroke", "stroke-width", "data-ref-id"},
    "line": {"x1", "y1", "x2", "y2", "fill", "stroke", "stroke-width", "data-ref-id", "data-arrow"},
    "polyline": {"points", "fill", "stroke", "stroke-width", "data-ref-id", "data-arrow"},
    "polygon": {"points", "fill", "stroke", "stroke-width", "data-ref-id", "data-arrow"},
    "circle": {"cx", "cy", "r", "fill", "stroke", "stroke-width", "data-ref-id"},
    "ellipse": {"cx", "cy", "rx", "ry", "fill", "stroke", "stroke-width", "data-ref-id"},
    "path": {"d", "fill", "stroke", "stroke-width", "data-ref-id", "data-arrow"},
    "text": {
        "x", "y", "font-family", "font-size", "text-anchor", "dominant-baseline",
        "fill", "stroke", "stroke-width", "data-ref-id",
    },
}
ALLOWED_FILLS = {"none", "#000", "#000000", "#fff", "#ffffff", "#FFFFFF", "black", "white"}


class DrawingError(Exception):
    """Base deterministic drawing error carrying a fixed finding code."""

    code = "DRAWING_ERROR"

    def __init__(self, code: str | None = None, violations: Sequence[dict[str, Any]] | None = None,
                 detail: str | None = None):
        if code is not None:
            self.code = code
        self.violations = list(violations or [])
        self.detail = detail
        super().__init__(self.code if detail is None else f"{self.code}: {detail}")


class LayoutOverflow(DrawingError):
    code = "LAYOUT_OVERFLOW"


class DrawingFormatError(DrawingError):
    code = "DRAWING_FORMAT_VIOLATION"

    def __init__(self, violations: Sequence[dict[str, Any]] | None = None, detail: str | None = None):
        super().__init__("DRAWING_FORMAT_VIOLATION", violations, detail)


class RasterBlocked(DrawingError):
    code = "RASTER_INPUT_BLOCKED"

    def __init__(self, detail: str = "Phase 1 pilot rasters are hard-blocked unless re-authored via Track B"):
        super().__init__("RASTER_INPUT_BLOCKED", [], detail)


class SvgGrammarError(DrawingError):
    code = "DRAWING_FORMAT_VIOLATION"

    def __init__(self, violations: Sequence[dict[str, Any]] | None = None):
        super().__init__("DRAWING_FORMAT_VIOLATION", violations)


class ParityMismatch(DrawingError):
    code = "PARITY_MISMATCH"


# ---------------------------------------------------------------------------
# Canonical IR models
# ---------------------------------------------------------------------------


class _Model(BaseModel):
    model_config = ConfigDict(populate_by_name=True, extra="allow")


class ReferenceBinding(_Model):
    ref_id: str = Field(alias="refId")
    numeral: int
    kg_node_ids: list[str] = Field(default_factory=list, alias="kgNodeIds")
    claim_element_ids: list[str] = Field(default_factory=list, alias="claimElementIds")
    paragraph_anchors: list[str] = Field(default_factory=list, alias="paragraphAnchors")
    figure_ids: list[str] = Field(default_factory=list, alias="figureIds")

    def data_ref_id(self) -> str:
        return "REF-" + self.ref_id.split(".", 1)[1]


class DrawingNode(_Model):
    id: str
    label: str = ""
    x: float = 0.0
    y: float = 0.0
    width: float = 30.0
    height: float = 12.0
    shape: str = "rect"
    ref_id: str | None = Field(default=None, alias="refId")
    numeral: int | None = None
    stroke_width: float = Field(default=0.35, alias="strokeWidth")


class DrawingEdge(_Model):
    id: str | None = None
    source: str
    target: str
    points: list[tuple[float, float]]
    arrow: bool = True
    kind: str = "connector"
    stroke_width: float = Field(default=0.25, alias="strokeWidth")


class HatchPart(_Model):
    part_id: str = Field(alias="partId")
    x: float
    y: float
    width: float
    height: float
    angle: int = 45
    spacing: float = 1.5
    stroke_width: float = Field(default=0.18, alias="strokeWidth")
    adjacent_to: list[str] = Field(default_factory=list, alias="adjacentTo")


class TextLabel(_Model):
    id: str | None = None
    text: str
    x: float
    y: float
    font_size: float = Field(default=6.0, alias="fontSize")
    role: str = "label"
    ref_id: str | None = Field(default=None, alias="refId")
    anchor: str = "start"
    fill: str = "#000000"


class DrawingSheet(_Model):
    template: str | None = None
    sheet_number: int = Field(alias="sheetNumber")
    sheet_count: int = Field(alias="sheetCount")
    figure_label: str = Field(alias="figureLabel")
    figure_number: int = Field(default=1, alias="figureNumber")
    figure_suffix: str = Field(default="", alias="figureSuffix")
    catchword: str = ""
    nodes: list[DrawingNode] = Field(default_factory=list)
    edges: list[DrawingEdge] = Field(default_factory=list)
    hatches: list[HatchPart] = Field(default_factory=list)
    labels: list[TextLabel] = Field(default_factory=list)
    primitives: list[dict[str, Any]] = Field(default_factory=list)


class DrawingSet(_Model):
    version: str = "drawing-ir.v1"
    track: str = "A"
    profile: str = "INDIA"
    template: str | None = None
    applicant: str = "SYNTHETIC APPLICANT"
    title: str = ""
    sheets: list[DrawingSheet] = Field(default_factory=list)
    references: list[ReferenceBinding] = Field(default_factory=list)
    metadata: dict[str, Any] = Field(default_factory=dict)


def ref_id_for(numeral: int) -> str:
    if not isinstance(numeral, int) or numeral < 1 or numeral > 9999:
        raise ValueError("numeral_out_of_range")
    return f"REF.{numeral:04d}"


def numeral_for_ref_id(ref_id: str) -> int:
    match = REF_RE.match(ref_id)
    if not match:
        raise ValueError("invalid_ref_id")
    return int(match.group(1))


def normalize_data_ref(value: str) -> str:
    """Accept the handoff's REF-#### spelling and canonical REF.####."""
    match = DATA_REF_RE.match(value)
    if not match:
        raise ValueError("invalid_data_ref_id")
    return f"REF.{match.group(1)}"


def canonical_json(value: Any) -> str:
    """Canonical JSON: sorted object keys, compact separators, UTF-8 text."""
    if isinstance(value, BaseModel):
        value = value.model_dump(by_alias=True, exclude_none=True)
    return json.dumps(value, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def canonical_ir(ir: DrawingSet | Mapping[str, Any]) -> str:
    if isinstance(ir, DrawingSet):
        payload: Any = ir.model_dump(by_alias=True, exclude_none=True)
    else:
        payload = DrawingSet.model_validate(ir).model_dump(by_alias=True, exclude_none=True)
    return canonical_json(payload)


def ir_hash(ir: DrawingSet | Mapping[str, Any]) -> str:
    return sha256(canonical_ir(ir).encode("utf-8")).hexdigest()


def normalize_ir(ir: DrawingSet | Mapping[str, Any]) -> DrawingSet:
    if isinstance(ir, DrawingSet):
        return ir
    return DrawingSet.model_validate(ir)


# ---------------------------------------------------------------------------
# Layout generation (Track A deterministic templates)
# ---------------------------------------------------------------------------


def _violation(code: str, target: str, detail: str) -> dict[str, str]:
    return {"code": code, "target": target, "detail": detail}


def _is_multiple(value: float, step: float = GRID_MM, eps: float = 1e-6) -> bool:
    return abs(value / step - round(value / step)) < eps


def assert_no_raster_input(payload: Any) -> None:
    """Hard-block Phase 1 pilot raster inputs; Track B is the only raster path."""
    if isinstance(payload, Mapping):
        if "rasterInputs" in payload or "drawingFiles" in payload or "bitmap" in payload:
            raise RasterBlocked()
        for key, value in payload.items():
            if str(key).lower() in {"raster", "rasterinputs", "drawingfiles", "image", "images", "bitmap", "png", "jpeg", "jpg", "src", "dataurl"} and value:
                raise RasterBlocked()
            assert_no_raster_input(value)
    elif isinstance(payload, (list, tuple)):
        for item in payload:
            assert_no_raster_input(item)
    elif isinstance(payload, (bytes, bytearray)):
        raise RasterBlocked()


def _layout_positions(template: str, specs: Sequence[Mapping[str, Any]]) -> list[dict[str, float]]:
    if template not in SUPPORTED_TEMPLATES:
        raise DrawingFormatError([_violation("UNKNOWN_TEMPLATE", str(template), "unsupported template")])
    configs = {
        "block_architecture": {"xs": [45.0, 110.0], "w": 57.0, "h": 17.0, "max_rows": 9},
        "flowchart": {"xs": [70.0], "w": 70.0, "h": 17.0, "max_rows": 9},
        "dataflow_pipeline": {"xs": [45.0, 90.0, 135.0], "w": 37.0, "h": 17.0, "max_rows": 9},
        "sequence_interaction": {"xs": [45.0, 90.0, 135.0], "w": 37.0, "h": 17.0, "max_rows": 7},
        "state_machine": {"xs": [45.0, 110.0], "w": 57.0, "h": 17.0, "max_rows": 9},
        "layered_stack": {"xs": [50.0], "w": 120.0, "h": 17.0, "max_rows": 9},
    }
    cfg = configs[template]
    cols = len(cfg["xs"])
    capacity = cols * cfg["max_rows"]
    if len(specs) > capacity:
        raise LayoutOverflow("LAYOUT_OVERFLOW", detail=f"template capacity exceeded ({len(specs)} > {capacity})")
    positions: list[dict[str, float]] = []
    for index, spec in enumerate(specs):
        width = float(spec.get("width", cfg["w"]))
        height = float(spec.get("height", cfg["h"]))
        if width < MIN_NODE_WIDTH_MM or height < MIN_NODE_HEIGHT_MM:
            raise DrawingFormatError(
                [_violation("NODE_TOO_SMALL", str(spec.get("id", index)),
                            f"node must be at least {MIN_NODE_WIDTH_MM}x{MIN_NODE_HEIGHT_MM} mm")]
            )
        row, col = divmod(index, cols)
        x = float(cfg["xs"][col])
        y = 50.0 + row * 25.0
        positions.append({"x": x, "y": y, "width": width, "height": height})
    # Overflow on custom dimensions, overlap, gutter or safe box: never shrink.
    for pos in positions:
        if (pos["x"] < SAFE_X0 or pos["y"] < SAFE_Y0 or
                pos["x"] + pos["width"] > SAFE_X1 + 1e-9 or
                pos["y"] + pos["height"] > SAFE_Y1 + 1e-9):
            raise LayoutOverflow("LAYOUT_OVERFLOW", detail="node falls outside the India-strict safe box")
    for i in range(len(positions)):
        for j in range(i + 1, len(positions)):
            a, b = positions[i], positions[j]
            dx = max(a["x"] - (b["x"] + b["width"]), b["x"] - (a["x"] + a["width"]), 0.0)
            dy = max(a["y"] - (b["y"] + b["height"]), b["y"] - (a["y"] + a["height"]), 0.0)
            if dx <= 1e-9 and dy <= 1e-9:
                raise LayoutOverflow("LAYOUT_OVERFLOW", detail="nodes overlap")
            if dx < GUTTER_MM - 1e-9 and dy < GUTTER_MM - 1e-9:
                raise LayoutOverflow("LAYOUT_OVERFLOW", detail="node gutter below 8 mm")
    return positions


def _merge_orthogonal_points(points: list[tuple[float, float]]) -> list[tuple[float, float]]:
    cleaned: list[tuple[float, float]] = []
    for point in points:
        if cleaned and abs(point[0] - cleaned[-1][0]) < 1e-9 and abs(point[1] - cleaned[-1][1]) < 1e-9:
            continue
        cleaned.append((round(point[0], 6), round(point[1], 6)))
    if len(cleaned) <= 2:
        return cleaned
    result = [cleaned[0]]
    for i in range(1, len(cleaned) - 1):
        prev = result[-1]
        cur = cleaned[i]
        nxt = cleaned[i + 1]
        same_x = abs(prev[0] - cur[0]) < 1e-9 and abs(cur[0] - nxt[0]) < 1e-9
        same_y = abs(prev[1] - cur[1]) < 1e-9 and abs(cur[1] - nxt[1]) < 1e-9
        if same_x or same_y:
            continue
        result.append(cur)
    result.append(cleaned[-1])
    return result


def _route_orthogonal(src: DrawingNode, dst: DrawingNode) -> list[tuple[float, float]]:
    scx, scy = src.x + src.width / 2, src.y + src.height / 2
    dcx, dcy = dst.x + dst.width / 2, dst.y + dst.height / 2
    if abs(scx - dcx) < 1e-9:
        if dst.y >= src.y + src.height:
            pts = [(scx, src.y + src.height), (dcx, dst.y)]
        elif src.y >= dst.y + dst.height:
            pts = [(scx, src.y), (dcx, dst.y + dst.height)]
        else:
            pts = [(src.x + src.width, scy), (dst.x, dcy)]
    elif dst.y >= src.y + src.height:
        mid = ((src.y + src.height) + dst.y) / 2
        pts = [(scx, src.y + src.height), (scx, mid), (dcx, mid), (dcx, dst.y)]
    elif src.y >= dst.y + dst.height:
        mid = ((dst.y + dst.height) + src.y) / 2
        pts = [(scx, src.y), (scx, mid), (dcx, mid), (dcx, dst.y + dst.height)]
    elif dst.x >= src.x + src.width:
        mid = ((src.x + src.width) + dst.x) / 2
        pts = [(src.x + src.width, scy), (mid, scy), (mid, dcy), (dst.x, dcy)]
    elif src.x >= dst.x + dst.width:
        mid = ((dst.x + dst.width) + src.x) / 2
        pts = [(src.x, scy), (mid, scy), (mid, dcy), (dst.x + dst.width, dcy)]
    else:
        # Overlapping projections should only happen on degenerate custom layouts.
        pts = [(scx, src.y + src.height), (dcx, dst.y)]
    pts = _merge_orthogonal_points(pts)
    # Clamp/check within safe box: routing outside is an overflow, never shrunk.
    for x, y in pts:
        if x < SAFE_X0 - 1e-9 or x > SAFE_X1 + 1e-9 or y < SAFE_Y0 - 1e-9 or y > SAFE_Y1 + 1e-9:
            raise LayoutOverflow("LAYOUT_OVERFLOW", detail="orthogonal connector leaves safe box")
    return pts


def generate_hatch_lines(part: HatchPart) -> list[tuple[tuple[float, float], tuple[float, float]]]:
    """Clip parallel hatch lines at 45/135 degrees to the part rectangle."""
    x0, y0 = part.x, part.y
    x1, y1 = part.x + part.width, part.y + part.height
    angle = math.radians(part.angle)
    dx, dy = math.cos(angle), math.sin(angle)
    # Normal to line direction.
    nx, ny = -dy, dx
    corners = [(x0, y0), (x1, y0), (x1, y1), (x0, y1)]
    offsets = [cx * nx + cy * ny for cx, cy in corners]
    cmin, cmax = min(offsets), max(offsets)
    spacing = float(part.spacing)
    if spacing <= 0:
        return []
    # Deterministic start so lines are symmetric in the rectangle.
    first = cmin + spacing / 2.0
    lines: list[tuple[tuple[float, float], tuple[float, float]]] = []
    c = first
    while c <= cmax + 1e-9:
        points: list[tuple[float, float]] = []
        # Intersect line nx*x + ny*y = c with each rectangle edge.
        if abs(ny) > 1e-9:
            for x in (x0, x1):
                y = (c - nx * x) / ny
                if y0 - 1e-6 <= y <= y1 + 1e-6:
                    points.append((x, min(max(y, y0), y1)))
        if abs(nx) > 1e-9:
            for y in (y0, y1):
                x = (c - ny * y) / nx
                if x0 - 1e-6 <= x <= x1 + 1e-6:
                    points.append((min(max(x, x0), x1), y))
        unique: list[tuple[float, float]] = []
        for point in points:
            if not any(abs(point[0] - q[0]) < 1e-6 and abs(point[1] - q[1]) < 1e-6 for q in unique):
                unique.append(point)
        if len(unique) >= 2:
            unique.sort()
            lines.append((unique[0], unique[-1]))
        c += spacing
    return lines


def _normalize_node_specs(nodes: Sequence[Mapping[str, Any]]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    seen: set[str] = set()
    for index, raw in enumerate(nodes):
        if not isinstance(raw, Mapping):
            raise DrawingFormatError([_violation("INVALID_NODE", str(index), "node must be an object")])
        node_id = str(raw.get("id", ""))
        if not node_id or node_id in seen:
            raise DrawingFormatError([_violation("INVALID_NODE", node_id or str(index), "unique node id required")])
        seen.add(node_id)
        normalized.append(dict(raw))
    return normalized


def _normalize_edges(edges: Sequence[Mapping[str, Any]], node_ids: set[str]) -> list[dict[str, Any]]:
    normalized: list[dict[str, Any]] = []
    for index, raw in enumerate(edges):
        source = raw.get("source", raw.get("from"))
        target = raw.get("target", raw.get("to"))
        if source not in node_ids or target not in node_ids or source == target:
            raise DrawingFormatError(
                [_violation("INVALID_EDGE", str(raw.get("id", index)), "edge endpoints must reference distinct nodes")]
            )
        normalized.append({
            "id": raw.get("id", f"E{index + 1}"),
            "source": source,
            "target": target,
            "arrow": bool(raw.get("arrow", True)),
            "kind": "connector",
        })
    return normalized


def _make_sheet(
    template: str,
    nodes: Sequence[Mapping[str, Any]],
    edges: Sequence[Mapping[str, Any]],
    *,
    figure_number: int,
    figure_suffix: str,
    sheet_number: int,
    sheet_count: int,
    catchword: str,
    references: dict[str, ReferenceBinding],
    parts: Sequence[Mapping[str, Any]] | None,
) -> DrawingSheet:
    node_specs = _normalize_node_specs(nodes)
    positions = _layout_positions(template, node_specs)
    model_nodes: list[DrawingNode] = []
    for spec, pos in zip(node_specs, positions, strict=True):
        ref_id = spec.get("refId")
        numeral = spec.get("numeral")
        if ref_id is not None:
            ref_id = str(ref_id)
            if ref_id not in references:
                raise DrawingFormatError([_violation("REFERENCE_NOT_DECLARED", ref_id, "reference binding missing")])
            if numeral is None:
                numeral = references[ref_id].numeral
        if numeral is not None:
            numeral = int(numeral)
        model_nodes.append(DrawingNode(
            id=str(spec["id"]),
            label=str(spec.get("label", "")),
            x=pos["x"], y=pos["y"], width=pos["width"], height=pos["height"],
            shape=str(spec.get("shape", "rect")),
            ref_id=ref_id,
            numeral=numeral,
            stroke_width=float(spec.get("strokeWidth", 0.35)),
        ))
    node_map = {node.id: node for node in model_nodes}
    edge_specs = _normalize_edges(edges, set(node_map))
    model_edges: list[DrawingEdge] = []
    for spec in edge_specs:
        src, dst = node_map[spec["source"]], node_map[spec["target"]]
        model_edges.append(DrawingEdge(
            id=spec["id"], source=src.id, target=dst.id,
            points=_route_orthogonal(src, dst),
            arrow=spec["arrow"],
            kind="connector",
            stroke_width=0.25,
        ))

    hatches: list[HatchPart] = []
    if template == "layered_stack":
        for index, node in enumerate(model_nodes):
            part = HatchPart(
                partId=f"P{index + 1}",
                x=node.x, y=node.y, width=node.width, height=node.height,
                angle=45 if index % 2 == 0 else 135,
                spacing=1.5,
                adjacent_to=[f"P{index}"] if index else [],
                stroke_width=0.18,
            )
            hatches.append(part)
    if parts:
        for index, raw in enumerate(parts):
            hatches.append(HatchPart.model_validate(raw))

    labels: list[TextLabel] = []
    for node in model_nodes:
        if node.label:
            labels.append(TextLabel(
                text=node.label,
                x=node.x + node.width / 2,
                y=node.y + node.height / 2 + 2.0,
                font_size=6.0,
                role="label",
                anchor="middle",
            ))
        if node.ref_id is not None and node.numeral is not None:
            labels.append(TextLabel(
                text=str(node.numeral),
                x=node.x + node.width / 2,
                y=node.y + 5.0,
                font_size=6.0,
                role="numeral",
                ref_id=node.ref_id,
                anchor="middle",
            ))
    label = f"FIG. {figure_number}{figure_suffix}"
    return DrawingSheet(
        template=template,
        sheetNumber=sheet_number,
        sheetCount=sheet_count,
        figureLabel=label,
        figureNumber=figure_number,
        figureSuffix=figure_suffix,
        catchword=catchword,
        nodes=model_nodes,
        edges=model_edges,
        hatches=hatches,
        labels=labels,
    )


def generate_track_a_set(
    sheets: Sequence[Mapping[str, Any]],
    *,
    profile: str = "INDIA",
    applicant: str = "SYNTHETIC APPLICANT",
    title: str = "",
    references: Sequence[Mapping[str, Any] | ReferenceBinding] = (),
    metadata: Mapping[str, Any] | None = None,
) -> DrawingSet:
    """Build a deterministic multi-sheet Track A drawing set from sheet specs."""
    assert_no_raster_input(sheets)
    if profile not in SUPPORTED_PROFILES:
        raise DrawingFormatError([_violation("UNKNOWN_PROFILE", str(profile), "profile must be US, PCT or INDIA")])
    if not sheets:
        raise DrawingFormatError([_violation("NO_SHEETS", "drawing", "at least one sheet is required")])
    binding_list = [
        item if isinstance(item, ReferenceBinding) else ReferenceBinding.model_validate(item)
        for item in references
    ]
    ref_map: dict[str, ReferenceBinding] = {}
    for binding in binding_list:
        if binding.ref_id in ref_map:
            raise DrawingFormatError([_violation("DUPLICATE_REFERENCE", binding.ref_id, "duplicate reference binding")])
        ref_map[binding.ref_id] = binding
    total = len(sheets)
    model_sheets: list[DrawingSheet] = []
    for index, spec in enumerate(sheets):
        template = str(spec.get("template", ""))
        if template not in SUPPORTED_TEMPLATES:
            raise DrawingFormatError([_violation("UNKNOWN_TEMPLATE", template, "unsupported template")])
        figure_number = int(spec.get("figureNumber", index + 1))
        figure_suffix = str(spec.get("figureSuffix", ""))
        sheet_number = int(spec.get("sheetNumber", index + 1))
        sheet = _make_sheet(
            template,
            spec.get("nodes", []),
            spec.get("edges", []),
            figure_number=figure_number,
            figure_suffix=figure_suffix,
            sheet_number=sheet_number,
            sheet_count=total,
            catchword=str(spec.get("catchword", spec.get("title", title or "Synthetic Diagram"))),
            references=ref_map,
            parts=spec.get("parts"),
        )
        model_sheets.append(sheet)
    return DrawingSet(
        version="drawing-ir.v1",
        track="A",
        profile=profile,
        template=str(sheets[0].get("template", "")) if total == 1 else None,
        applicant=applicant,
        title=title,
        sheets=model_sheets,
        references=binding_list,
        metadata=dict(metadata or {}),
    )


def generate_track_a_ir(
    template: str,
    nodes: Sequence[Mapping[str, Any]],
    edges: Sequence[Mapping[str, Any]] = (),
    *,
    title: str = "Synthetic Diagram",
    catchword: str | None = None,
    applicant: str = "SYNTHETIC APPLICANT",
    profile: str = "INDIA",
    figure_number: int = 1,
    figure_suffix: str = "",
    sheet_number: int = 1,
    sheet_count: int = 1,
    references: Sequence[Mapping[str, Any] | ReferenceBinding] = (),
    parts: Sequence[Mapping[str, Any]] | None = None,
) -> dict[str, Any]:
    """Convenience single-sheet Track A generator returning canonical JSON IR."""
    assert_no_raster_input(nodes)
    assert_no_raster_input(edges)
    ir = generate_track_a_set(
        [{
            "template": template,
            "nodes": list(nodes),
            "edges": list(edges),
            "figureNumber": figure_number,
            "figureSuffix": figure_suffix,
            "sheetNumber": sheet_number,
            "sheetCount": sheet_count,
            "catchword": catchword if catchword is not None else title,
            "parts": list(parts) if parts else None,
        }],
        profile=profile,
        applicant=applicant,
        title=title,
        references=references,
    )
    validate_or_raise(ir)
    return ir.model_dump(by_alias=True, exclude_none=True)


# ---------------------------------------------------------------------------
# Deterministic validators
# ---------------------------------------------------------------------------


def _weight_ok(value: float, role: str) -> bool:
    nominal, tolerance = LINE_WEIGHTS[role]
    return (MIN_WEIGHT_MM - 1e-9) <= value <= (MAX_WEIGHT_MM + 1e-9) and abs(value - nominal) <= tolerance + 1e-9


def _check_catchword(text: str, target: str) -> list[dict[str, str]]:
    if not text:
        return []
    words = [w for w in text.strip().split() if w]
    if len(words) > 3 or len(text) > 24:
        return [_violation("CATCHWORD", target, "catchwords must be at most 3 words and 24 characters")]
    return []


def validate_ir(ir: DrawingSet | Mapping[str, Any]) -> list[dict[str, Any]]:
    """Return deterministic DRAWING_FORMAT_VIOLATION findings; never repairs."""
    try:
        aset = normalize_ir(ir)
    except Exception as exc:  # pydantic validation error -> deterministic code
        return [_violation("INVALID_IR", "drawing", str(exc))]
    violations: list[dict[str, str]] = []
    if aset.version != "drawing-ir.v1":
        violations.append(_violation("IR_VERSION", "version", "unsupported Drawing IR version"))
    if aset.profile not in SUPPORTED_PROFILES:
        violations.append(_violation("UNKNOWN_PROFILE", aset.profile, "unsupported profile"))
    if aset.track not in ("A", "B"):
        violations.append(_violation("INVALID_TRACK", aset.track, "track must be A or B"))
    if aset.track == "A":
        if aset.template and aset.template not in SUPPORTED_TEMPLATES and len(aset.sheets) == 1:
            violations.append(_violation("UNKNOWN_TEMPLATE", aset.template, "unsupported template"))
        if any(sheet.primitives for sheet in aset.sheets):
            violations.append(_violation("INVALID_IR", "primitives", "Track A IR must not contain raster/raw primitives"))
    if not aset.sheets:
        violations.append(_violation("NO_SHEETS", "drawing", "at least one sheet is required"))
        return violations
    if "rasterInputs" in aset.metadata or "raster" in aset.metadata or "images" in aset.metadata:
        violations.append(_violation("RASTER_INPUT", "metadata", "raster inputs require Track B"))

    # Reference numeral registry declarations.
    refs: dict[str, ReferenceBinding] = {}
    for binding in aset.references:
        if not REF_RE.match(binding.ref_id):
            violations.append(_violation("INVALID_REF_ID", binding.ref_id, "reference id must be REF.####"))
            continue
        if binding.numeral != numeral_for_ref_id(binding.ref_id):
            violations.append(_violation("REF_NUMERAL_MISMATCH", binding.ref_id, "numeral does not match REF id"))
        if binding.ref_id in refs:
            violations.append(_violation("DUPLICATE_REFERENCE", binding.ref_id, "duplicate reference binding"))
        refs[binding.ref_id] = binding

    total_sheets = len(aset.sheets)
    prev_num = 0
    prev_suffix = ""
    single_track_b_sheet = aset.track == "B" and total_sheets == 1
    for expected_sheet, sheet in enumerate(aset.sheets, 1):
        target = f"sheet:{sheet.sheet_number}"
        if aset.track == "B" and total_sheets == 1:
            if not (1 <= sheet.sheet_number <= sheet.sheet_count):
                violations.append(_violation("SHEET_PARITY", target, "sheet number must fit sheet count"))
        elif sheet.sheet_number != expected_sheet or sheet.sheet_count != total_sheets:
            violations.append(_violation("SHEET_PARITY", target, "sheet numbering/count must be consecutive and match"))
        violations.extend(_check_catchword(sheet.catchword, target))
        fig_match = FIGURE_RE.match(sheet.figure_label)
        if not fig_match:
            violations.append(_violation("FIGURE_LABEL", sheet.figure_label, "figure label must be FIG. N or FIG. NA"))
        else:
            num = int(fig_match.group(1))
            suffix = fig_match.group(2)
            if num != sheet.figure_number or suffix != sheet.figure_suffix:
                violations.append(_violation("FIGURE_LABEL", sheet.figure_label, "figure label disagrees with figure number"))
            if single_track_b_sheet:
                valid_seq = True
            elif expected_sheet == 1:
                valid_seq = num == 1 and (suffix == "" or suffix == "A")
            elif prev_suffix == "":
                valid_seq = suffix == "" and num == prev_num + 1
            else:
                if suffix == "":
                    valid_seq = num == prev_num + 1
                else:
                    valid_seq = num == prev_num and ord(suffix) == ord(prev_suffix) + 1
            if not valid_seq:
                violations.append(_violation("FIGURE_SEQUENCE", sheet.figure_label, "figures must be consecutive FIG. N / FIG. NA"))
            prev_num, prev_suffix = num, suffix

        node_ids: set[str] = set()
        for node in sheet.nodes:
            if node.id in node_ids:
                violations.append(_violation("DUPLICATE_NODE", node.id, "node id must be unique"))
            node_ids.add(node.id)
            if node.width < MIN_NODE_WIDTH_MM - 1e-9 or node.height < MIN_NODE_HEIGHT_MM - 1e-9:
                violations.append(_violation("NODE_TOO_SMALL", node.id, "node below 30x12 mm minimum"))
            if not (_is_multiple(node.x) and _is_multiple(node.y)):
                violations.append(_violation("GRID_ALIGNMENT", node.id, "node origin must lie on the 5 mm grid"))
            if (node.x < SAFE_X0 - 1e-9 or node.y < SAFE_Y0 - 1e-9 or
                    node.x + node.width > SAFE_X1 + 1e-9 or
                    node.y + node.height > SAFE_Y1 + 1e-9):
                violations.append(_violation("SAFE_BOX", node.id, "node must stay inside the India-strict safe box"))
            if not _weight_ok(node.stroke_width, "outline"):
                violations.append(_violation("LINE_WEIGHT", node.id, "outline must be 0.35±0.05 mm and within 0.15–0.70 mm"))
            if node.ref_id is not None:
                binding = refs.get(node.ref_id)
                if binding is None:
                    violations.append(_violation("REFERENCE_NOT_DECLARED", node.ref_id, "reference not declared in registry"))
                elif node.numeral is not None and node.numeral != binding.numeral:
                    violations.append(_violation("REF_NUMERAL_MISMATCH", node.id, "node numeral mismatch"))
            if node.numeral is not None and (node.numeral < 1 or node.numeral > 9999):
                violations.append(_violation("INVALID_NUMERAL", node.id, "numeral out of range"))
            if aset.track == "A" and not _weight_ok(node.stroke_width, "outline"):
                pass
        for i in range(len(sheet.nodes)):
            for j in range(i + 1, len(sheet.nodes)):
                a, b = sheet.nodes[i], sheet.nodes[j]
                dx = max(a.x - (b.x + b.width), b.x - (a.x + a.width), 0.0)
                dy = max(a.y - (b.y + b.height), b.y - (a.y + a.height), 0.0)
                if dx <= 1e-9 and dy <= 1e-9:
                    violations.append(_violation("NODE_OVERLAP", f"{a.id}/{b.id}", "nodes overlap"))
                elif dx < GUTTER_MM - 1e-9 and dy < GUTTER_MM - 1e-9:
                    violations.append(_violation("NODE_GUTTER", f"{a.id}/{b.id}", "node gutter below 8 mm"))
        node_map = {node.id: node for node in sheet.nodes}
        for edge in sheet.edges:
            if edge.source not in node_map or edge.target not in node_map:
                violations.append(_violation("INVALID_EDGE", str(edge.id), "edge references unknown node"))
            if not _weight_ok(edge.stroke_width, "connector"):
                violations.append(_violation("LINE_WEIGHT", str(edge.id or "edge"), "connector must be 0.25±0.03 mm and within 0.15–0.70 mm"))
            if len(edge.points) < 2:
                violations.append(_violation("ROUTING", str(edge.id or "edge"), "connector needs at least two points"))
            for (x1, y1), (x2, y2) in zip(edge.points, edge.points[1:]):
                if abs(x1 - x2) > 1e-6 and abs(y1 - y2) > 1e-6:
                    violations.append(_violation("NON_ORTHOGONAL", str(edge.id or "edge"), "connectors must be orthogonal"))
                    break
                if (min(x1, x2) < SAFE_X0 - 1e-6 or max(x1, x2) > SAFE_X1 + 1e-6 or
                        min(y1, y2) < SAFE_Y0 - 1e-6 or max(y1, y2) > SAFE_Y1 + 1e-6):
                    violations.append(_violation("SAFE_BOX", str(edge.id or "edge"), "connector leaves safe box"))
                    break
        part_map = {part.part_id: part for part in sheet.hatches}
        for part in sheet.hatches:
            if part.angle not in HATCH_ANGLES:
                violations.append(_violation("HATCH_ANGLE", part.part_id, "hatching must be 45° or 135°"))
            if not (HATCH_SPACING_MIN - 1e-9 <= part.spacing <= HATCH_SPACING_MAX + 1e-9):
                violations.append(_violation("HATCH_SPACING", part.part_id, "hatch spacing must be 0.8–2.5 mm"))
            if not _weight_ok(part.stroke_width, "hatch"):
                violations.append(_violation("LINE_WEIGHT", part.part_id, "hatch stroke must be 0.18±0.02 mm and within 0.15–0.70 mm"))
            if (part.x < SAFE_X0 - 1e-9 or part.y < SAFE_Y0 - 1e-9 or
                    part.x + part.width > SAFE_X1 + 1e-9 or
                    part.y + part.height > SAFE_Y1 + 1e-9):
                violations.append(_violation("SAFE_BOX", part.part_id, "hatch part leaves safe box"))
        for part in sheet.hatches:
            neighbors = set(part.adjacent_to)
            for other in sheet.hatches:
                if other is part:
                    continue
                if other.part_id in neighbors or part.part_id in other.adjacent_to:
                    if other.angle == part.angle:
                        violations.append(_violation("HATCH_ALTERNATION", f"{part.part_id}/{other.part_id}", "adjacent parts must alternate 45°/135°"))
                        break
        for i in range(len(sheet.hatches)):
            for j in range(i + 1, len(sheet.hatches)):
                a, b = sheet.hatches[i], sheet.hatches[j]
                if a.part_id in b.adjacent_to or b.part_id in a.adjacent_to:
                    continue
                gap_x = max(a.x - (b.x + b.width), b.x - (a.x + a.width), 0.0)
                gap_y = max(a.y - (b.y + b.height), b.y - (a.y + a.height), 0.0)
                overlap_x = min(a.x + a.width, b.x + b.width) - max(a.x, b.x) >= -1.0
                overlap_y = min(a.y + a.height, b.y + b.height) - max(a.y, b.y) >= -1.0
                if gap_x <= 2.0 and gap_y <= 2.0 and (overlap_x or overlap_y) and a.angle == b.angle:
                    violations.append(_violation("HATCH_ALTERNATION", f"{a.part_id}/{b.part_id}", "adjacent parts must alternate 45°/135°"))
        for label in sheet.labels:
            if label.role == "catchword":
                violations.extend(_check_catchword(label.text, target))
            if label.font_size * CAP_HEIGHT_RATIO < MIN_CAP_HEIGHT_MM - 1e-9:
                violations.append(_violation("CAP_HEIGHT", label.text[:24], "cap height must be at least 3.2 mm"))
            if label.x < SAFE_X0 - 1e-9 or label.x > SAFE_X1 + 1e-9 or label.y < SAFE_Y0 - 1e-9 or label.y > SAFE_Y1 + 1e-9:
                violations.append(_violation("SAFE_BOX", label.text[:24], "label leaves safe box"))
            if label.role == "numeral" or label.ref_id is not None:
                if not NUMERAL_RE.match(label.text):
                    violations.append(_violation("BARE_ARABIC_NUMERAL", label.text, "drawing numerals must be bare Arabic numerals"))
                if label.ref_id is None:
                    violations.append(_violation("ORPHAN_NUMERAL", label.text, "numeral has no REF binding"))
                else:
                    binding = refs.get(label.ref_id)
                    if binding is None:
                        violations.append(_violation("REFERENCE_NOT_DECLARED", label.ref_id, "numeral reference not declared"))
                    elif NUMERAL_RE.match(label.text) and int(label.text) != binding.numeral:
                        violations.append(_violation("REF_NUMERAL_MISMATCH", label.text, "numeral does not match registry"))
            if label.text.startswith("FIG.") and not FIGURE_RE.match(label.text):
                violations.append(_violation("FIGURE_LABEL", label.text, "invalid figure label"))
        violations.extend(_check_catchword(sheet.figure_label if sheet.figure_label.startswith("FIG.") else "", target))
    return violations


def validate_or_raise(ir: DrawingSet | Mapping[str, Any]) -> DrawingSet:
    violations = validate_ir(ir)
    if violations:
        raise DrawingFormatError(violations)
    return normalize_ir(ir)


assert_valid_ir = validate_or_raise


# ---------------------------------------------------------------------------
# Restricted SVG Grammar
# ---------------------------------------------------------------------------


@dataclass(frozen=True)
class SvgNode:
    tag: str
    attrs: dict[str, str]
    text: str | None
    children: tuple["SvgNode", ...]
    layer: str | None = None


def _local(tag: str) -> str:
    if tag.startswith("{"):
        return tag.split("}", 1)[1]
    return tag


def _parse_svg_xml(svg: bytes | str) -> etree._Element:
    if isinstance(svg, str):
        raw = svg.encode("utf-8")
    else:
        raw = bytes(svg)
    lower = raw[:4096].decode("utf-8", errors="ignore").lower()
    if "<!doctype" in lower or "<!entity" in lower or "<?xml-stylesheet" in lower:
        raise SvgGrammarError([_violation("FORBIDDEN_XML", "svg", "DTD, entities and stylesheets are forbidden")])
    parser = etree.XMLParser(
        resolve_entities=False,
        no_network=True,
        load_dtd=False,
        dtd_validation=False,
        huge_tree=False,
        remove_comments=False,
        remove_pis=False,
        recover=False,
    )
    try:
        return etree.fromstring(raw, parser)
    except etree.XMLSyntaxError as exc:
        raise SvgGrammarError([_violation("SVG_PARSE_ERROR", "svg", str(exc)[:160])]) from None


def _check_attr_value(tag: str, name: str, value: str, violations: list[dict[str, str]]) -> None:
    lowered = value.lower()
    if name.startswith("on") or name in {"style", "class", "href"} or "xlink" in name:
        violations.append(_violation("FORBIDDEN_SVG_ATTR", tag, f"{name} is forbidden"))
        return
    if "url(" in lowered or "data:" in lowered or "http://" in lowered or "https://" in lowered or "file:" in lowered:
        violations.append(_violation("EXTERNAL_REFERENCE", tag, f"{name} contains a forbidden reference"))
        return
    if name in {"fill", "stroke"} and value not in ALLOWED_FILLS:
        violations.append(_violation("COLOR_NOT_BLACK_WHITE", tag, f"{name} must be black/white/none"))
        return
    if name == "font-family" and value not in {"PatentSans", "sans-serif", "PatentSans-Regular"}:
        violations.append(_violation("FORBIDDEN_FONT", tag, "only the pinned PatentSans font is allowed"))
        return
    if name == "font-size":
        try:
            if float(value) * CAP_HEIGHT_RATIO < MIN_CAP_HEIGHT_MM - 1e-9:
                violations.append(_violation("CAP_HEIGHT", tag, "cap height must be at least 3.2 mm"))
        except ValueError:
            violations.append(_violation("INVALID_ATTR", tag, "invalid font-size"))
    if name in {"stroke-width"}:
        try:
            width = float(value)
        except ValueError:
            violations.append(_violation("INVALID_ATTR", tag, "invalid stroke-width"))
            return
        if not (MIN_WEIGHT_MM - 1e-9 <= width <= MAX_WEIGHT_MM + 1e-9):
            # Layer-specific checks refine this; keep deterministic failure for global bounds.
            violations.append(_violation("LINE_WEIGHT", tag, "stroke width outside 0.15–0.70 mm"))
    if name == "data-ref-id" and not DATA_REF_RE.match(value):
        violations.append(_violation("INVALID_REF_ID", tag, "data-ref-id must be REF-#### or REF.####"))
    if tag != "svg" and name in {"x", "y", "x1", "y1", "x2", "y2", "width", "height", "cx", "cy", "r", "rx", "ry"}:
        try:
            number = float(value)
        except ValueError:
            violations.append(_violation("INVALID_ATTR", tag, f"invalid {name}"))
            return
        if number < 0:
            violations.append(_violation("INVALID_ATTR", tag, f"negative {name}"))
    if name == "points":
        if not re.match(r"^[0-9eE+.,\-\s]+$", value):
            violations.append(_violation("INVALID_ATTR", tag, "invalid points"))
        else:
            nums = [n for n in re.split(r"[,\s]+", value.strip()) if n]
            if len(nums) < 4 or len(nums) % 2 != 0:
                violations.append(_violation("INVALID_ATTR", tag, "points must contain coordinate pairs"))
            elif tag == "polygon" and len(nums) < 6:
                violations.append(_violation("INVALID_ATTR", tag, "polygon needs at least three points"))
    if name == "d":
        if not re.match(r"^[MmLlHhVvCcQqZz0-9eE+.,\-\s]+$", value):
            violations.append(_violation("PATH_SYNTAX", tag, "invalid path data"))
    if name == "data-arrow" and value not in {"true", "false"}:
        violations.append(_violation("INVALID_ATTR", tag, "data-arrow must be true or false"))
    if tag == "text" and name == "text-anchor" and value not in {"start", "middle", "end"}:
        violations.append(_violation("INVALID_ATTR", tag, "invalid text-anchor"))
    if tag == "text" and name == "dominant-baseline" and value not in {"alphabetic", "middle", "central", "hanging"}:
        violations.append(_violation("INVALID_ATTR", tag, "invalid dominant-baseline"))


def parse_restricted_svg(svg: bytes | str) -> SvgNode:
    """Parse and enforce the Restricted SVG Grammar; raises SvgGrammarError."""
    root = _parse_svg_xml(svg)
    violations: list[dict[str, str]] = []

    def walk(element: etree._Element, layer: str | None = None, depth: int = 0) -> SvgNode | None:
        if not isinstance(element.tag, str):
            violations.append(_violation("FORBIDDEN_SVG_NODE", "svg", "comments and processing instructions are forbidden"))
            return None
        local = _local(element.tag)
        ns = element.tag.split("}", 1)[0][1:] if element.tag.startswith("{") else None
        if ns not in (None, SVG_NS):
            violations.append(_violation("FORBIDDEN_NAMESPACE", local, "foreign XML namespaces are forbidden"))
            return None
        if local not in ALLOWED_SVG_TAGS or local in FORBIDDEN_SVG_TAGS:
            violations.append(_violation("FORBIDDEN_SVG_TAG", local, "tag is outside the Restricted SVG Grammar"))
            return None
        attrs: dict[str, str] = {}
        for raw_name, raw_value in element.attrib.items():
            if raw_name.startswith("{"):
                attr_ns, attr_local = raw_name[1:].split("}", 1)
                if attr_ns == "http://www.w3.org/XML/1998/namespace" and attr_local == "space":
                    continue
                violations.append(_violation("FORBIDDEN_SVG_ATTR", local, f"namespaced attribute {attr_local} is forbidden"))
                continue
            name = raw_name
            value = raw_value
            allowed = ALLOWED_SVG_ATTRS.get(local, set())
            if name not in allowed:
                violations.append(_violation("FORBIDDEN_SVG_ATTR", local, f"{name} is not allowed"))
                continue
            _check_attr_value(local, name, value, violations)
            attrs[name] = value
        if local == "svg":
            if attrs.get("version") != "1.1":
                violations.append(_violation("SVG_VERSION", "svg", "SVG 1.1 root required"))
            if attrs.get("width") != "210mm" or attrs.get("height") != "297mm":
                violations.append(_violation("SVG_SIZE", "svg", "A4 portrait 210mm x 297mm required"))
            if attrs.get("viewBox") not in (None, "0 0 210 297"):
                violations.append(_violation("SVG_VIEWBOX", "svg", "viewBox must be 0 0 210 297"))
            if "xmlns" in attrs and attrs["xmlns"] != SVG_NS:
                violations.append(_violation("FORBIDDEN_NAMESPACE", "svg", "svg namespace required"))
        if local == "g":
            layer_id = attrs.get("id")
            if layer_id is not None:
                if depth != 1:
                    violations.append(_violation("LAYER_STRUCTURE", layer_id, "layer groups must be direct children of svg"))
                if layer_id in PLATFORM_LAYERS:
                    violations.append(_violation("PLATFORM_LAYER_FORBIDDEN", layer_id, "platform retains figure-labels/sheet-frame"))
                layer = layer_id
            elif layer == "hatching":
                if not attrs.get("data-part-id") or not PART_ID_RE.match(attrs["data-part-id"]):
                    violations.append(_violation("HATCH_GROUP", "hatching", "hatch groups require a valid data-part-id"))
                if attrs.get("data-hatch-angle") not in {"45", "135"}:
                    violations.append(_violation("HATCH_ANGLE", attrs.get("data-part-id", "hatching"), "hatch group requires 45 or 135 data-hatch-angle"))
                if "data-hatch-spacing" in attrs:
                    try:
                        spacing = float(attrs["data-hatch-spacing"])
                        if not (HATCH_SPACING_MIN - 1e-9 <= spacing <= HATCH_SPACING_MAX + 1e-9):
                            violations.append(_violation("HATCH_SPACING", attrs.get("data-part-id", "hatching"), "hatch spacing must be 0.8–2.5 mm"))
                    except ValueError:
                        violations.append(_violation("INVALID_ATTR", "g", "invalid data-hatch-spacing"))
        if local == "text":
            if len(element):
                violations.append(_violation("TEXT_CHILD", "text", "text elements must not contain child elements"))
            if element.text is None or not element.text.strip():
                violations.append(_violation("EMPTY_TEXT", "text", "text content required"))
            if element.text and (len(element.text) > 120 or any(ord(c) < 32 or ord(c) > 126 for c in element.text)):
                violations.append(_violation("INVALID_TEXT", "text", "text must be 1-120 printable ASCII characters"))
        children: list[SvgNode] = []
        for child in element:
            parsed = walk(child, layer, depth + 1)
            if parsed is not None:
                children.append(parsed)
        return SvgNode(local, attrs, element.text, tuple(children), layer)

    parsed = walk(root)
    if violations:
        raise SvgGrammarError(violations)
    if parsed is None:
        raise SvgGrammarError([_violation("SVG_PARSE_ERROR", "svg", "empty SVG")])
    return parsed


def validate_restricted_svg(svg: bytes | str) -> list[dict[str, str]]:
    try:
        parse_restricted_svg(svg)
    except SvgGrammarError as exc:
        return list(exc.violations)
    return []


def iter_svg_elements(node: SvgNode) -> Iterable[SvgNode]:
    yield node
    for child in node.children:
        yield from iter_svg_elements(child)


# ---------------------------------------------------------------------------
# Reference Numeral Registry typed prose anchors / Parity Oracle
# ---------------------------------------------------------------------------


ANCHOR_TYPES = ("kg_node", "claim_element", "paragraph_anchor", "figure")
_PROFILE_TOKEN = {"US": "US", "PCT": "PCT", "INDIA": "IN"}
_ANCHOR_RE = re.compile(
    r"\{\{(?:US|PCT|IN):(REF\.\d{4}):([a-z_]+):([^|}]+)\|(\(?\d+\)?)\}\}"
)


def typed_prose_anchor(
    profile: str,
    ref_id: str,
    anchor_type: str,
    target_id: str,
    numeral: int,
) -> str:
    """Render a typed prose anchor for a profile.

    US/PCT render the bare Arabic numeral, India renders a parenthesised
    numeral. The Parity Oracle strips the typed wrapper and canonicalises the
    numeral so review and filing prose compare byte-identically.
    """
    if profile not in _PROFILE_TOKEN:
        raise ValueError("unsupported_profile")
    if not REF_RE.match(ref_id) or numeral_for_ref_id(ref_id) != numeral:
        raise ValueError("ref_numeral_mismatch")
    if anchor_type not in ANCHOR_TYPES:
        raise ValueError("invalid_anchor_type")
    if not target_id or any(c in target_id for c in "|}\r\n"):
        raise ValueError("invalid_anchor_target")
    token_profile = _PROFILE_TOKEN[profile]
    rendered = f"({numeral})" if profile == "INDIA" else str(numeral)
    return f"{{{{{token_profile}:{ref_id}:{anchor_type}:{target_id}|{rendered}}}}}"


def strip_prose_anchors(text: str) -> str:
    """Strip typed anchors to the canonical bare numeral used by Parity Oracle."""
    def replace(match: re.Match[str]) -> str:
        ref_id = match.group(1)
        anchor_type = match.group(2)
        numeral_text = match.group(4)
        if anchor_type not in ANCHOR_TYPES:
            raise ValueError("invalid_anchor_type")
        digits = numeral_text.strip("()")
        if numeral_for_ref_id(ref_id) != int(digits):
            raise ValueError("ref_numeral_mismatch")
        return digits
    return _ANCHOR_RE.sub(replace, text)


def assert_parity(review_text: str, filing_clean_text: str) -> str:
    left = strip_prose_anchors(review_text)
    right = strip_prose_anchors(filing_clean_text)
    if left != right:
        raise ParityMismatch("PARITY_MISMATCH", detail="prose differs after anchor stripping")
    return left


def validate_prose_anchors(text: str, registry: Iterable[Mapping[str, Any] | ReferenceBinding]) -> list[dict[str, str]]:
    """Detect orphan or undeclared typed anchors/numerals in prose."""
    refs: dict[str, ReferenceBinding] = {}
    for item in registry:
        binding = item if isinstance(item, ReferenceBinding) else ReferenceBinding.model_validate(item)
        refs[binding.ref_id] = binding
    violations: list[dict[str, str]] = []
    for match in _ANCHOR_RE.finditer(text):
        ref_id, anchor_type, _target, numeral_text = match.groups()
        binding = refs.get(ref_id)
        if binding is None:
            violations.append(_violation("ORPHAN_REFERENCE_NUMERAL", ref_id, "prose anchor has no registry binding"))
            continue
        if anchor_type not in ANCHOR_TYPES:
            violations.append(_violation("INVALID_ANCHOR_TYPE", ref_id, "unknown typed anchor"))
        digits = numeral_text.strip("()")
        if int(digits) != binding.numeral:
            violations.append(_violation("REF_NUMERAL_MISMATCH", ref_id, "prose numeral does not match registry"))
    # Malformed anchor tokens or stray REF.#### references are orphans too.
    valid_spans = {(m.start(), m.end()) for m in _ANCHOR_RE.finditer(text)}
    for match in re.finditer(r"REF\.\d{4}", text):
        if any(start <= match.start() and match.end() <= end for start, end in valid_spans):
            continue
        # Locate the enclosing token if this is part of a malformed anchor.
        token_start = text.rfind("{{", 0, match.start())
        token_end = text.find("}}", match.end())
        if token_start != -1 and token_end != -1 and token_end - token_start < 200:
            violations.append(_violation("ORPHAN_REFERENCE_NUMERAL", match.group(0), "malformed prose anchor"))
        elif match.group(0) not in refs:
            violations.append(_violation("ORPHAN_REFERENCE_NUMERAL", match.group(0), "undeclared reference"))
    return violations
