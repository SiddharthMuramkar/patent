"""Provenance-gated Disclosure Knowledge Graph and gap-driven interview.

The KG is canonical, content-addressed JSON. Model output is quarantined as a
hypothesis until a human explicitly accepts, edits, or rejects it. Silence never
ratifies anything, and MODEL_HYPOTHESIS entries can never ground or serialize
into a filing artifact.
"""

from __future__ import annotations

from datetime import datetime, timezone
from hashlib import sha256
import json
import re
from typing import Any, Literal, Protocol

from psycopg import Connection
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import BaseModel, ConfigDict, Field, model_validator

type JsonObject = dict[str, Any]

SCHEMA_VERSION = "disclosure-kg-v1"
NODE_TYPES: tuple[str, ...] = (
    "PROBLEM", "FIELD", "COMPONENT", "STEP", "DATA_FLOW", "PARAMETER",
    "TECHNICAL_EFFECT", "EMBODIMENT", "ALTERNATIVE", "OBSERVABLE_ARTIFACT", "TERM",
)
EDGE_TYPES: tuple[str, ...] = (
    "PART_OF", "PRECEDES", "PRODUCES", "MEASURES", "REALIZES",
    "ALTERNATIVE_TO", "OBSERVABLE_VIA", "DEPENDS_ON", "GROUNDS",
)
NodeType = Literal[
    "PROBLEM", "FIELD", "COMPONENT", "STEP", "DATA_FLOW", "PARAMETER",
    "TECHNICAL_EFFECT", "EMBODIMENT", "ALTERNATIVE", "OBSERVABLE_ARTIFACT", "TERM",
]
EdgeType = Literal[
    "PART_OF", "PRECEDES", "PRODUCES", "MEASURES", "REALIZES",
    "ALTERNATIVE_TO", "OBSERVABLE_VIA", "DEPENDS_ON", "GROUNDS",
]
ProvenanceState = Literal[
    "INVENTOR_ATTESTED", "INVENTOR_RATIFIED_PROPOSAL", "DERIVED", "MODEL_HYPOTHESIS",
]
ELIGIBLE_PROVENANCE = frozenset({
    "INVENTOR_ATTESTED", "INVENTOR_RATIFIED_PROPOSAL", "DERIVED",
})
DERIVATION_RULE_RE = re.compile(r"^[A-Z][A-Z0-9_.:-]{2,63}$")
SOURCE_ID_RE = re.compile(r"^SRC\d{4}$")
NODE_ID_RE = re.compile(r"^KG\.N\d{4}$")
EDGE_ID_RE = re.compile(r"^KG\.E\d{4}$")
HYP_ID_RE = re.compile(r"^HYP\d{4}$")
SHA256_RE = re.compile(r"^[0-9a-f]{64}$")


class KgError(ValueError):
    """Fixed-code KG validation or state error."""


class KGExportBlocked(KgError):
    """Downstream export is hard-blocked by provenance/grounding rules."""


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", revalidate_instances="always",
                              hide_input_in_errors=True)


class TextAnchor(_Model):
    kind: Literal["text"] = "text"
    sourceId: str = Field(pattern=r"^SRC\d{4}$")
    start: int = Field(ge=0)
    end: int = Field(gt=0)

    @model_validator(mode="after")
    def _order(self) -> "TextAnchor":
        if self.end <= self.start:
            raise ValueError("anchor_offsets_invalid")
        return self


class DrawingRegion(_Model):
    x: float = Field(ge=0)
    y: float = Field(ge=0)
    width: float = Field(gt=0)
    height: float = Field(gt=0)


class DrawingAnchor(_Model):
    kind: Literal["drawing"] = "drawing"
    sourceId: str = Field(pattern=r"^SRC\d{4}$")
    region: DrawingRegion
    label: str = Field(min_length=1, max_length=160)


class KgSource(_Model):
    sourceId: str = Field(pattern=r"^SRC\d{4}$")
    kind: Literal["text", "drawing"]
    contentSha256: str = Field(pattern=r"^[0-9a-f]{64}$")
    contentText: str | None = None
    metadata: JsonObject = Field(default_factory=dict)

    @model_validator(mode="after")
    def _hash_matches(self) -> "KgSource":
        if self.kind == "text":
            if self.contentText is None:
                raise ValueError("text_source_content_required")
            expected = sha256(self.contentText.encode("utf-8")).hexdigest()
            if self.contentSha256 != expected:
                raise ValueError("source_content_hash_mismatch")
        elif self.contentText is not None:
            expected = sha256(self.contentText.encode("utf-8")).hexdigest()
            if self.contentSha256 != expected:
                raise ValueError("source_content_hash_mismatch")
        return self


class KgNode(_Model):
    id: str = Field(pattern=r"^KG\.N\d{4}$")
    type: NodeType
    label: str = Field(min_length=1, max_length=160)
    description: str = Field(min_length=1, max_length=2000)
    provenance: ProvenanceState
    derivationRuleId: str | None = None
    sourceId: str | None = Field(default=None, pattern=r"^SRC\d{4}$")
    anchor: TextAnchor | DrawingAnchor | None = None
    tags: list[str] = Field(default_factory=list, max_length=16)

    @model_validator(mode="after")
    def _provenance_rules(self) -> "KgNode":
        if self.provenance == "DERIVED":
            if not self.derivationRuleId or not DERIVATION_RULE_RE.match(self.derivationRuleId):
                raise ValueError("derivation_rule_required")
        elif self.derivationRuleId is not None:
            raise ValueError("derivation_rule_only_for_derived")
        if self.anchor is not None:
            if self.sourceId is None or self.anchor.sourceId != self.sourceId:
                raise ValueError("anchor_source_mismatch")
        if self.sourceId is not None and self.anchor is None:
            raise ValueError("anchor_required_with_source")
        return self


class KgEdge(_Model):
    id: str = Field(pattern=r"^KG\.E\d{4}$")
    type: EdgeType
    fromNodeId: str = Field(pattern=r"^KG\.N\d{4}$")
    toNodeId: str = Field(pattern=r"^KG\.N\d{4}$")
    provenance: ProvenanceState
    derivationRuleId: str | None = None
    sourceId: str | None = Field(default=None, pattern=r"^SRC\d{4}$")
    anchor: TextAnchor | DrawingAnchor | None = None

    @model_validator(mode="after")
    def _provenance_rules(self) -> "KgEdge":
        if self.fromNodeId == self.toNodeId:
            raise ValueError("self_edge_forbidden")
        if self.provenance == "DERIVED":
            if not self.derivationRuleId or not DERIVATION_RULE_RE.match(self.derivationRuleId):
                raise ValueError("derivation_rule_required")
        elif self.derivationRuleId is not None:
            raise ValueError("derivation_rule_only_for_derived")
        if self.anchor is not None and (self.sourceId is None or self.anchor.sourceId != self.sourceId):
            raise ValueError("anchor_source_mismatch")
        if self.sourceId is not None and self.anchor is None:
            raise ValueError("anchor_required_with_source")
        return self


class Hypothesis(_Model):
    id: str = Field(pattern=r"^HYP\d{4}$")
    label: str = Field(min_length=1, max_length=160)
    description: str = Field(min_length=1, max_length=2000)
    nodeType: NodeType
    status: Literal["pending", "accepted", "edited", "rejected"] = "pending"
    linkedNodeId: str | None = Field(default=None, pattern=r"^KG\.N\d{4}$")
    decisionReason: str | None = Field(default=None, max_length=1000)
    decidedBy: str | None = Field(default=None, max_length=200)
    decidedAt: str | None = Field(default=None, max_length=80)
    tags: list[str] = Field(default_factory=list, max_length=16)

    @property
    def quarantined(self) -> bool:
        return self.status == "pending" or self.status == "rejected"

    @property
    def provenance(self) -> str:
        return "MODEL_HYPOTHESIS" if self.status in ("pending", "rejected") else "INVENTOR_RATIFIED_PROPOSAL"


class DisclosureKG(_Model):
    schemaVersion: Literal["disclosure-kg-v1"] = SCHEMA_VERSION
    sources: list[KgSource] = Field(default_factory=list)
    nodes: list[KgNode] = Field(default_factory=list)
    edges: list[KgEdge] = Field(default_factory=list)
    hypotheses: list[Hypothesis] = Field(default_factory=list)

    @model_validator(mode="after")
    def _integrity(self) -> "DisclosureKG":
        def unique(values: list[str], code: str) -> set[str]:
            if len(values) != len(set(values)):
                raise ValueError(code)
            return set(values)

        source_ids = unique([s.sourceId for s in self.sources], "duplicate_source_id")
        node_ids = unique([n.id for n in self.nodes], "duplicate_node_id")
        unique([e.id for e in self.edges], "duplicate_edge_id")
        unique([h.id for h in self.hypotheses], "duplicate_hypothesis_id")
        by_source = {source.sourceId: source for source in self.sources}
        for node in self.nodes:
            if node.sourceId is not None and node.sourceId not in source_ids:
                raise ValueError("unknown_source")
            if node.anchor is not None:
                _validate_anchor(node.anchor, by_source)
        for edge in self.edges:
            if edge.fromNodeId not in node_ids or edge.toNodeId not in node_ids:
                raise ValueError("unknown_node")
            if edge.sourceId is not None and edge.sourceId not in source_ids:
                raise ValueError("unknown_source")
            if edge.anchor is not None:
                _validate_anchor(edge.anchor, by_source)
        for hyp in self.hypotheses:
            if hyp.linkedNodeId is not None and hyp.linkedNodeId not in node_ids:
                raise ValueError("unknown_node")
            if hyp.status == "pending" and hyp.linkedNodeId is not None:
                raise ValueError("pending_hypothesis_cannot_link_node")
        return self

    @property
    def quarantined(self) -> list[Hypothesis]:
        return [hyp for hyp in self.hypotheses if hyp.status == "pending"]

    def eligible_nodes(self) -> list[KgNode]:
        return [node for node in self.nodes if is_eligible_provenance(node.provenance, node.derivationRuleId)]

    def eligible_edges(self) -> list[KgEdge]:
        node_ids = {node.id for node in self.eligible_nodes()}
        return [
            edge for edge in self.edges
            if is_eligible_provenance(edge.provenance, edge.derivationRuleId)
            and edge.fromNodeId in node_ids and edge.toNodeId in node_ids
        ]

    def eligible_evidence(self) -> list[JsonObject]:
        entries: list[JsonObject] = []
        for node in self.eligible_nodes():
            entries.append({"kind": "node", **_dump(node)})
        for edge in self.eligible_edges():
            entries.append({"kind": "edge", **_dump(edge)})
        return sorted(entries, key=lambda entry: (entry["kind"], entry["id"]))

    def eligible_node_ids(self) -> set[str]:
        return {node.id for node in self.eligible_nodes()}

    def eligible_link_count(self) -> int:
        return len(self.eligible_nodes()) + len(self.eligible_edges())

    def export_state(self) -> JsonObject:
        links = self.eligible_link_count()
        reasons: list[str] = []
        if links == 0:
            reasons.append("ZERO_ELIGIBLE_EVIDENCE")
        return {
            "eligibleNodeIds": sorted(self.eligible_node_ids()),
            "eligibleEdgeIds": sorted(edge.id for edge in self.eligible_edges()),
            "eligibleLinkCount": links,
            "exportBlocked": links == 0,
            "blockReasons": reasons,
        }

    def canonical_document(self) -> JsonObject:
        return _canonical_document(self)

    def canonical_json(self) -> str:
        return canonical_json(self.canonical_document())

    def revision_hash(self) -> str:
        return sha256(self.canonical_json().encode("utf-8")).hexdigest()

    def filing_artifact(self, *, require_eligible: bool = True) -> JsonObject:
        state = self.export_state()
        if require_eligible and state["exportBlocked"]:
            raise KGExportBlocked("zero_eligible_evidence")
        kept_nodes = self.eligible_nodes()
        kept_edges = self.eligible_edges()
        kept_source_ids = {n.sourceId for n in kept_nodes if n.sourceId}
        kept_source_ids.update({e.sourceId for e in kept_edges if e.sourceId})
        kept_sources = [s for s in self.sources if s.sourceId in kept_source_ids]
        document = DisclosureKG(
            schemaVersion=SCHEMA_VERSION,
            sources=kept_sources,
            nodes=kept_nodes,
            edges=kept_edges,
            hypotheses=[],
        ).canonical_document()
        return {
            "document": document,
            "revisionHash": self.revision_hash(),
            "eligibleLinkCount": state["eligibleLinkCount"],
        }


def _validate_anchor(anchor: TextAnchor | DrawingAnchor, sources: dict[str, KgSource]) -> None:
    source = sources.get(anchor.sourceId)
    if source is None:
        raise ValueError("anchor_unknown_source")
    if isinstance(anchor, TextAnchor):
        if source.contentText is None:
            raise ValueError("anchor_source_text_required")
        if anchor.end > len(source.contentText):
            raise ValueError("anchor_out_of_bounds")
    else:
        if source.kind != "drawing":
            raise ValueError("drawing_anchor_requires_drawing_source")


def _dump(model: BaseModel) -> JsonObject:
    return model.model_dump(mode="json", exclude_none=True)


def _canonical_document(kg: DisclosureKG) -> JsonObject:
    document = kg.model_dump(mode="json", exclude_none=True)
    document["sources"] = sorted(document.get("sources", []), key=lambda item: item["sourceId"])
    document["nodes"] = sorted(document.get("nodes", []), key=lambda item: item["id"])
    document["edges"] = sorted(document.get("edges", []), key=lambda item: item["id"])
    document["hypotheses"] = sorted(document.get("hypotheses", []), key=lambda item: item["id"])
    return _sort_keys(document)


def _sort_keys(value: Any) -> Any:
    if isinstance(value, dict):
        return {key: _sort_keys(value[key]) for key in sorted(value)}
    if isinstance(value, list):
        return [_sort_keys(item) for item in value]
    return value


def canonical_json(document: Any) -> str:
    return json.dumps(document, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def kg_from_document(document: JsonObject | str) -> DisclosureKG:
    parsed = json.loads(document) if isinstance(document, str) else document
    return DisclosureKG.model_validate(parsed)


def kg_revision_hash(kg: DisclosureKG | JsonObject) -> str:
    model = kg if isinstance(kg, DisclosureKG) else DisclosureKG.model_validate(kg)
    return model.revision_hash()


def is_eligible_provenance(provenance: str, derivation_rule_id: str | None = None) -> bool:
    if provenance not in ELIGIBLE_PROVENANCE:
        return False
    if provenance == "DERIVED":
        return bool(derivation_rule_id and DERIVATION_RULE_RE.match(derivation_rule_id))
    return True


def make_text_source(source_id: str, text: str, metadata: JsonObject | None = None) -> KgSource:
    return KgSource(
        sourceId=source_id,
        kind="text",
        contentSha256=sha256(text.encode("utf-8")).hexdigest(),
        contentText=text,
        metadata=metadata or {},
    )


def make_drawing_source(source_id: str, content_sha256: str, metadata: JsonObject | None = None) -> KgSource:
    if not SHA256_RE.match(content_sha256):
        raise KgError("source_hash_invalid")
    return KgSource(sourceId=source_id, kind="drawing", contentSha256=content_sha256,
                    metadata=metadata or {})


def make_anchor(source: KgSource, start: int, end: int) -> TextAnchor:
    if source.kind != "text" or source.contentText is None:
        raise KgError("text_source_required")
    if start < 0 or end > len(source.contentText) or end <= start:
        raise KgError("anchor_out_of_bounds")
    return TextAnchor(sourceId=source.sourceId, start=start, end=end)


def make_drawing_anchor(source_id: str, *, x: float, y: float, width: float, height: float,
                        label: str) -> DrawingAnchor:
    return DrawingAnchor(sourceId=source_id, region=DrawingRegion(x=x, y=y, width=width, height=height),
                         label=label)


def next_prefixed_id(prefix: str, existing: set[str] | list[str]) -> str:
    pattern = re.compile(rf"^{re.escape(prefix)}(\d{{4}})$")
    highest = 0
    for value in existing:
        match = pattern.match(value)
        if match:
            highest = max(highest, int(match.group(1)))
    return f"{prefix}{highest + 1:04d}"


def add_node(kg: DisclosureKG, *, node_type: NodeType, label: str, description: str,
             provenance: ProvenanceState, source: KgSource | None = None,
             anchor: TextAnchor | DrawingAnchor | None = None,
             derivation_rule_id: str | None = None, tags: list[str] | None = None) -> tuple[DisclosureKG, KgNode]:
    nodes = list(kg.nodes)
    sources = list(kg.sources)
    node_id = next_prefixed_id("KG.N", {node.id for node in nodes})
    if source is not None:
        if all(item.sourceId != source.sourceId for item in sources):
            sources.append(source)
        else:
            existing = next(item for item in sources if item.sourceId == source.sourceId)
            if existing.contentSha256 != source.contentSha256:
                raise KgError("source_content_conflict")
    node = KgNode(
        id=node_id, type=node_type, label=label, description=description,
        provenance=provenance, derivationRuleId=derivation_rule_id,
        sourceId=source.sourceId if source else None,
        anchor=anchor, tags=tags or [],
    )
    nodes.append(node)
    return kg.model_copy(update={"sources": sources, "nodes": nodes}), node


def add_edge(kg: DisclosureKG, *, edge_type: EdgeType, from_node_id: str, to_node_id: str,
             provenance: ProvenanceState, derivation_rule_id: str | None = None,
             source: KgSource | None = None, anchor: TextAnchor | DrawingAnchor | None = None) -> tuple[DisclosureKG, KgEdge]:
    edges = list(kg.edges)
    sources = list(kg.sources)
    if source is not None and all(item.sourceId != source.sourceId for item in sources):
        sources.append(source)
    edge = KgEdge(
        id=next_prefixed_id("KG.E", {edge.id for edge in edges}),
        type=edge_type, fromNodeId=from_node_id, toNodeId=to_node_id,
        provenance=provenance, derivationRuleId=derivation_rule_id,
        sourceId=source.sourceId if source else None, anchor=anchor,
    )
    edges.append(edge)
    return kg.model_copy(update={"sources": sources, "edges": edges}), edge


def add_hypothesis(kg: DisclosureKG, *, label: str, description: str, node_type: NodeType,
                   tags: list[str] | None = None) -> tuple[DisclosureKG, Hypothesis]:
    hypotheses = list(kg.hypotheses)
    hyp = Hypothesis(
        id=next_prefixed_id("HYP", {item.id for item in hypotheses}),
        label=label, description=description, nodeType=node_type, status="pending",
        tags=tags or [],
    )
    hypotheses.append(hyp)
    return kg.model_copy(update={"hypotheses": hypotheses}), hyp


def resolve_silence(kg: DisclosureKG) -> DisclosureKG:
    """Time passing/silence never ratifies a hypothesis; status is unchanged."""
    return DisclosureKG.model_validate(kg.canonical_document())


def ratify_hypothesis(
    kg: DisclosureKG,
    hypothesis_id: str,
    decision: str,
    *,
    actor_user_id: str,
    now: datetime,
    edited: JsonObject | None = None,
    reason: str | None = None,
) -> tuple[DisclosureKG, list[JsonObject]]:
    if decision not in ("accept", "edit", "reject"):
        raise KgError("invalid_hypothesis_decision")
    hyp = next((item for item in kg.hypotheses if item.id == hypothesis_id), None)
    if hyp is None:
        raise KgError("hypothesis_not_found")
    if hyp.status != "pending":
        raise KgError("hypothesis_already_decided")
    stamp = _iso(now)
    nodes = list(kg.nodes)
    sources = list(kg.sources)
    edges = list(kg.edges)
    hypotheses = list(kg.hypotheses)
    audits: list[JsonObject] = []
    linked_node_id: str | None = None
    if decision in ("accept", "edit"):
        payload = _dump(hyp)
        if edited:
            for key in ("label", "description", "nodeType", "tags"):
                if key in edited:
                    payload[key] = edited[key]
        label = str(payload["label"])
        description = str(payload["description"])
        node_type = payload["nodeType"]
        tags = list(payload.get("tags", []))
        source_id = next_prefixed_id("SRC", {item.sourceId for item in sources})
        source_text = f"{label}: {description}"
        source = make_text_source(source_id, source_text, {"kind": "ratification_attestation",
                                                             "hypothesisId": hypothesis_id})
        sources.append(source)
        anchor = make_anchor(source, 0, len(source_text))
        node_id = next_prefixed_id("KG.N", {item.id for item in nodes})
        node = KgNode(
            id=node_id, type=node_type, label=label, description=description,
            provenance="INVENTOR_RATIFIED_PROPOSAL", sourceId=source.sourceId,
            anchor=anchor, tags=tags,
        )
        nodes.append(node)
        linked_node_id = node_id
        new_status = "accepted" if decision == "accept" else "edited"
        hypotheses = [
            item.model_copy(update={
                "status": new_status, "linkedNodeId": node_id,
                "decisionReason": reason, "decidedBy": actor_user_id, "decidedAt": stamp,
            }) if item.id == hypothesis_id else item
            for item in hypotheses
        ]
        audits.append({
            "eventType": "hypothesis_accepted" if decision == "accept" else "hypothesis_edited",
            "subjectId": hypothesis_id, "actorUserId": actor_user_id, "createdAt": stamp,
            "details": {"linkedNodeId": node_id, "provenance": "INVENTOR_RATIFIED_PROPOSAL"},
        })
    else:
        hypotheses = [
            item.model_copy(update={
                "status": "rejected", "decisionReason": reason,
                "decidedBy": actor_user_id, "decidedAt": stamp,
            }) if item.id == hypothesis_id else item
            for item in hypotheses
        ]
        audits.append({
            "eventType": "hypothesis_rejected", "subjectId": hypothesis_id,
            "actorUserId": actor_user_id, "createdAt": stamp,
            "details": {"reason": reason or ""},
        })
    updated = DisclosureKG(
        schemaVersion=SCHEMA_VERSION, sources=sources, nodes=nodes, edges=edges,
        hypotheses=hypotheses,
    )
    return updated, audits


# ---------------------------------------------------------------------------
# Gap-driven interview checklist.
# ---------------------------------------------------------------------------
CHECKLIST: tuple[JsonObject, ...] = (
    {"key": "problem_field", "category": "mandatory", "title": "Problem and field",
     "question": "What technical problem does the invention solve, and in which technical field does it operate?",
     "dependentSlots": ["background"]},
    {"key": "sequence", "category": "mandatory", "title": "Sequence",
     "question": "What are the ordered steps of the method and which step precedes which?",
     "dependentSlots": ["details-sequence"]},
    {"key": "architecture_data_flow", "category": "mandatory", "title": "Architecture and data flow",
     "question": "Which components form the architecture and how does data flow between them?",
     "dependentSlots": ["details-architecture"]},
    {"key": "worked_embodiment", "category": "mandatory", "title": "Worked embodiment / best method",
     "question": "Describe at least one complete worked embodiment or the best method of using it.",
     "dependentSlots": ["details-embodiment"]},
    {"key": "technical_effect", "category": "mandatory", "title": "Technical effect",
     "question": "What concrete technical effect does the invention produce and how is it caused?",
     "dependentSlots": ["details-effect"]},
    {"key": "parameters_thresholds", "category": "conditional", "title": "Parameters and thresholds",
     "question": "Which parameters, ranges, or thresholds are required, and what values are operative?",
     "dependentSlots": ["details-parameters"]},
    {"key": "alternatives", "category": "conditional", "title": "Alternatives",
     "question": "Which alternative components, steps, or arrangements are contemplated?",
     "dependentSlots": ["details-alternatives"]},
    {"key": "observability_artifacts", "category": "conditional", "title": "Observability artifacts",
     "question": "What observable output, measurement, or artifact shows the technical effect occurred?",
     "dependentSlots": ["details-observability"]},
    {"key": "glossary_terms", "category": "conditional", "title": "Glossary terms",
     "question": "Which acronyms or specialized terms need an explicit definition?",
     "dependentSlots": ["details-terms"]},
    {"key": "drawings_advisory", "category": "advisory", "title": "Drawing descriptions",
     "question": "Which figures should be described and what does each view show?",
     "dependentSlots": []},
    {"key": "commercial_advisory", "category": "advisory", "title": "Commercial context",
     "question": "Who uses this embodiment and in what operational setting?",
     "dependentSlots": []},
)

_UNIT_MEASURE_RE = re.compile(
    r"\b\d+(?:\.\d+)?\s*(?:%|percent|degrees?|mm|cm|ms|s\b|hz|khz|mhz|gb|mb|kb|v\b|w\b|a\b|kg|g\b)\b"
    r"|\bthreshold\b|\brange\b|\bwithin\s+\d", re.I,
)
_OBSERVABLE_RE = re.compile(r"\b(measur\w*|observ\w*|sensor\w*|report\w*|display\w*|output\w*)\b", re.I)
_ALTERNATIVE_RE = re.compile(r"\b(alternativ\w*|variant\w*)\b", re.I)
_ACRONYM_RE = re.compile(r"\b[A-Z]{2,}[A-Z0-9]*\b")


def _eligible_text(kg: DisclosureKG) -> str:
    return " ".join(f"{node.label} {node.description}" for node in kg.eligible_nodes())


def _conditional_triggered(kg: DisclosureKG, key: str) -> bool:
    nodes = kg.eligible_nodes()
    types = {node.type for node in nodes}
    text = _eligible_text(kg)
    if key == "parameters_thresholds":
        return "PARAMETER" in types or bool(_UNIT_MEASURE_RE.search(text))
    if key == "alternatives":
        return "ALTERNATIVE" in types or bool(_ALTERNATIVE_RE.search(text))
    if key == "observability_artifacts":
        return "OBSERVABLE_ARTIFACT" in types or any(edge.type == "OBSERVABLE_VIA" for edge in kg.eligible_edges()) or bool(_OBSERVABLE_RE.search(text))
    if key == "glossary_terms":
        return "TERM" in types or bool(_ACRONYM_RE.search(text))
    return False


def _checklist_satisfied(kg: DisclosureKG, key: str) -> bool:
    nodes = kg.eligible_nodes()
    types = {node.type for node in nodes}
    edges = kg.eligible_edges()
    if key == "problem_field":
        return "PROBLEM" in types and "FIELD" in types
    if key == "sequence":
        return "STEP" in types and any(edge.type == "PRECEDES" for edge in edges)
    if key == "architecture_data_flow":
        return "COMPONENT" in types and "DATA_FLOW" in types
    if key == "worked_embodiment":
        return "EMBODIMENT" in types
    if key == "technical_effect":
        return "TECHNICAL_EFFECT" in types
    if key == "parameters_thresholds":
        return "PARAMETER" in types
    if key == "alternatives":
        return "ALTERNATIVE" in types
    if key == "observability_artifacts":
        return "OBSERVABLE_ARTIFACT" in types or any(edge.type == "OBSERVABLE_VIA" for edge in edges)
    if key == "glossary_terms":
        return "TERM" in types
    if key == "drawings_advisory":
        return any(source.kind == "drawing" for source in kg.sources) or any(node.type == "OBSERVABLE_ARTIFACT" for node in nodes)
    if key == "commercial_advisory":
        return any(node.type == "EMBODIMENT" for node in nodes)
    return False


def evaluate_checklist(
    kg: DisclosureKG,
    *,
    waived_keys: set[str] | None = None,
    open_gap_keys: set[str] | None = None,
) -> list[JsonObject]:
    waived = waived_keys or set()
    open_gaps = open_gap_keys or set()
    results: list[JsonObject] = []
    for item in CHECKLIST:
        key = item["key"]
        category = item["category"]
        triggered = category != "conditional" or _conditional_triggered(kg, key)
        satisfied = _checklist_satisfied(kg, key) if triggered else True
        blocking = category == "mandatory" or (category == "conditional" and triggered)
        if not triggered:
            status = "not_applicable"
        elif satisfied:
            status = "satisfied"
        elif key in waived:
            status = "waived"
        else:
            status = "missing"
        results.append({
            "key": key, "title": item["title"], "category": category,
            "blocking": blocking and status == "missing",
            "triggered": triggered, "satisfied": satisfied,
            "status": status, "question": item["question"],
            "dependentSlots": list(item["dependentSlots"]),
            "openGap": key in open_gaps,
        })
    return results


def next_questions(
    kg: DisclosureKG,
    *,
    budget: int = 3,
    waived_keys: set[str] | None = None,
    open_gap_keys: set[str] | None = None,
) -> list[JsonObject]:
    if budget < 1:
        raise KgError("budget_invalid")
    items = evaluate_checklist(kg, waived_keys=waived_keys, open_gap_keys=open_gap_keys)
    questions: list[JsonObject] = []
    for item in items:
        if item["status"] == "missing" and item["key"] not in (open_gap_keys or set()):
            questions.append({
                "questionKey": item["key"], "checklistKey": item["key"],
                "text": item["question"], "blocking": item["blocking"],
                "dependentSlots": item["dependentSlots"],
            })
    return questions[:budget]


def hypothesis_cards(kg: DisclosureKG, *, limit: int = 8) -> list[JsonObject]:
    cards = []
    for hyp in kg.quarantined[:limit]:
        cards.append({
            "hypothesisId": hyp.id, "label": hyp.label,
            "description": hyp.description, "nodeType": hyp.nodeType,
            "provenance": "MODEL_HYPOTHESIS", "quarantined": True,
            "actions": ["accept", "edit", "reject"],
        })
    return cards


def interview_exit_state(
    kg: DisclosureKG,
    *,
    waived_gaps: list[JsonObject] | None = None,
    open_gaps: list[JsonObject] | None = None,
    human_confirmed: bool = False,
) -> JsonObject:
    waived = waived_gaps or []
    opened = open_gaps or []
    waived_keys = {str(gap["checklistKey"]) for gap in waived}
    open_keys = {str(gap["checklistKey"]) for gap in opened}
    items = evaluate_checklist(kg, waived_keys=waived_keys, open_gap_keys=open_keys)
    blocking_items = [item for item in items if item["blocking"] or (item["key"] in open_keys and item["status"] not in ("satisfied", "waived"))]
    blocked_slots: set[str] = set()
    for gap in [*opened, *waived]:
        for slot in gap.get("dependentSlots", []):
            blocked_slots.add(str(slot))
    for item in blocking_items:
        blocked_slots.update(item.get("dependentSlots", []))
    blocking_open_gaps = [gap for gap in opened if gap.get("checklistKey") not in waived_keys]
    can_exit = not blocking_items and not blocking_open_gaps and bool(human_confirmed)
    return {
        "canExit": can_exit,
        "humanConfirmed": bool(human_confirmed),
        "blockingItems": blocking_items,
        "openGaps": opened,
        "waivedGaps": waived,
        "blockedSlots": sorted(blocked_slots),
    }


def pending_hypotheses(kg: DisclosureKG) -> list[Hypothesis]:
    return [hyp for hyp in kg.hypotheses if hyp.status == "pending"]


# ---------------------------------------------------------------------------
# DB persistence helpers (real worker/Postgres seam).
# ---------------------------------------------------------------------------
def _iso(value: datetime | str) -> str:
    if isinstance(value, str):
        parsed = datetime.fromisoformat(value.replace("Z", "+00:00"))
        return parsed.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")
    if value.tzinfo is None:
        value = value.replace(tzinfo=timezone.utc)
    return value.astimezone(timezone.utc).isoformat().replace("+00:00", "Z")


def _rows(conn: Connection[Any], query: str, params: tuple[Any, ...] = ()) -> list[JsonObject]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(query, params)
        return list(cur.fetchall()) if cur.description else []


def _one(conn: Connection[Any], query: str, params: tuple[Any, ...] = ()) -> JsonObject | None:
    rows = _rows(conn, query, params)
    return rows[0] if rows else None


def set_tenant_context(conn: Connection[Any], tenant_id: str, user_id: str, now: datetime | str) -> None:
    conn.execute(
        "SELECT set_config('app.tenant_id', %s, true), set_config('app.user_id', %s, true), set_config('app.now', %s, true)",
        (tenant_id, user_id, _iso(now)),
    )


def append_kg_audit(
    conn: Connection[Any], tenant_id: str, matter_id: str, revision_id: str | None,
    event_type: str, subject_id: str | None, actor_user_id: str, details: JsonObject, now: datetime | str,
) -> None:
    conn.execute(
        """INSERT INTO patent.kg_audit_events
             (tenant_id, matter_id, revision_id, event_type, subject_id, actor_user_id, details, created_at)
           VALUES (%s, %s, %s, %s, %s, %s, %s, %s)""",
        (tenant_id, matter_id, revision_id, event_type,
         str(subject_id) if subject_id is not None else None, actor_user_id,
         Jsonb(details), _iso(now)),
    )


def compute_evidence_fingerprint(kg: DisclosureKG, node_ids: list[str] | set[str]) -> str:
    wanted = set(node_ids)
    entries = []
    for node in kg.nodes:
        if node.id in wanted:
            eligible = is_eligible_provenance(node.provenance, node.derivationRuleId)
            entries.append({"kind": "node", "eligible": eligible, **_dump(node)})
    for edge in kg.edges:
        if edge.fromNodeId in wanted or edge.toNodeId in wanted:
            eligible = is_eligible_provenance(edge.provenance, edge.derivationRuleId) and edge.fromNodeId in kg.eligible_node_ids() and edge.toNodeId in kg.eligible_node_ids()
            entries.append({"kind": "edge", "eligible": eligible, **_dump(edge)})
    entries.sort(key=lambda entry: (entry["kind"], entry["id"]))
    return sha256(canonical_json(entries).encode("utf-8")).hexdigest()


def _load_kg_by_revision(conn: Connection[Any], revision_id: str) -> DisclosureKG | None:
    row = _one(conn, "SELECT document FROM patent.kg_revisions WHERE revision_id = %s", (revision_id,))
    return kg_from_document(row["document"]) if row else None


def create_kg_revision(
    conn: Connection[Any],
    *,
    tenant_id: str,
    matter_id: str,
    kg: DisclosureKG | JsonObject,
    actor_user_id: str,
    now: datetime | str,
    parent_revision_id: str | None = None,
    event_type: str = "kg_revision_created",
    audit_events: list[JsonObject] | None = None,
) -> JsonObject:
    model = kg if isinstance(kg, DisclosureKG) else DisclosureKG.model_validate(kg)
    document = model.canonical_document()
    canonical = canonical_json(document)
    revision_hash = sha256(canonical.encode("utf-8")).hexdigest()
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        # Sources are immutable and content-hashed.
        for source in document.get("sources", []):
            existing = _one(
                conn,
                "SELECT content_sha256 FROM patent.kg_sources WHERE tenant_id=%s AND matter_id=%s AND source_id=%s",
                (tenant_id, matter_id, source["sourceId"]),
            )
            if existing:
                if existing["content_sha256"] != source["contentSha256"]:
                    raise KgError("source_content_conflict")
            else:
                conn.execute(
                    """INSERT INTO patent.kg_sources
                         (tenant_id, matter_id, source_id, kind, content_sha256, content_text, metadata,
                          created_by_user_id, created_at)
                       VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)""",
                    (tenant_id, matter_id, source["sourceId"], source["kind"], source["contentSha256"],
                     source.get("contentText"), Jsonb(source.get("metadata", {})), actor_user_id, iso_now),
                )
        state = model.export_state()
        prev_state = _one(
            conn, "SELECT current_revision_id FROM patent.kg_export_state WHERE tenant_id=%s AND matter_id=%s FOR UPDATE",
            (tenant_id, matter_id),
        )
        prev_revision_id = prev_state["current_revision_id"] if prev_state else None
        parent = parent_revision_id or prev_revision_id
        revision = _one(
            conn,
            """INSERT INTO patent.kg_revisions
                 (tenant_id, matter_id, parent_revision_id, schema_version, document, canonical_json,
                  revision_hash, created_by_user_id, created_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
               ON CONFLICT (tenant_id, matter_id, revision_hash) DO NOTHING
               RETURNING revision_id, revision_hash, created_at""",
            (tenant_id, matter_id, parent, SCHEMA_VERSION, Jsonb(document), canonical,
             revision_hash, actor_user_id, iso_now),
        )
        if revision is None:
            revision = _one(
                conn,
                """SELECT revision_id, revision_hash, created_at FROM patent.kg_revisions
                    WHERE tenant_id=%s AND matter_id=%s AND revision_hash=%s""",
                (tenant_id, matter_id, revision_hash),
            )
        assert revision is not None
        for hyp in model.hypotheses:
            conn.execute(
                """INSERT INTO patent.kg_hypotheses
                     (tenant_id, matter_id, hypothesis_id, payload, status, decision_reason,
                      decided_by_user_id, decided_at, created_at)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s)
                   ON CONFLICT (tenant_id, matter_id, hypothesis_id) DO UPDATE
                     SET payload = EXCLUDED.payload, status = EXCLUDED.status,
                         decision_reason = EXCLUDED.decision_reason,
                         decided_by_user_id = EXCLUDED.decided_by_user_id,
                         decided_at = EXCLUDED.decided_at""",
                (tenant_id, matter_id, hyp.id, Jsonb(_dump(hyp)), hyp.status, hyp.decisionReason,
                 hyp.decidedBy, hyp.decidedAt, iso_now),
            )
        block_reasons = list(state["blockReasons"])
        previous_kg = _load_kg_by_revision(conn, prev_revision_id) if prev_revision_id and prev_revision_id != revision["revision_id"] else None
        stale_bindings: list[JsonObject] = []
        if previous_kg is not None:
            bindings = _rows(
                conn,
                "SELECT binding_id, slot_id, claim_element_id, kg_node_ids, evidence_fingerprint, status FROM patent.kg_spec_bindings WHERE tenant_id=%s AND matter_id=%s",
                (tenant_id, matter_id),
            )
            for binding in bindings:
                new_fp = compute_evidence_fingerprint(model, list(binding["kg_node_ids"]))
                if new_fp != binding["evidence_fingerprint"]:
                    conn.execute(
                        """UPDATE patent.kg_spec_bindings
                              SET evidence_fingerprint=%s, status='stale', stale_reason=%s, updated_at=%s
                            WHERE binding_id=%s""",
                        (new_fp, "KG_EVIDENCE_CHANGED", iso_now, binding["binding_id"]),
                    )
                    stale_bindings.append({"slotId": binding["slot_id"], "claimElementId": binding["claim_element_id"]})
                    if binding["claim_element_id"]:
                        if "CLAIM_GROUNDING_EVIDENCE_CHANGED" not in block_reasons:
                            block_reasons.append("CLAIM_GROUNDING_EVIDENCE_CHANGED")
                        conn.execute(
                            "UPDATE patent.spec_slots SET status='blocked_stale', updated_at=%s WHERE tenant_id=%s AND matter_id=%s AND slot_id=%s AND status NOT IN ('pending')",
                            (iso_now, tenant_id, matter_id, binding["slot_id"]),
                        )
                    else:
                        conn.execute(
                            "UPDATE patent.spec_slots SET status='needs_redraft', updated_at=%s WHERE tenant_id=%s AND matter_id=%s AND slot_id=%s AND status IN ('drafted','accepted')",
                            (iso_now, tenant_id, matter_id, binding["slot_id"]),
                        )
        export_blocked = state["exportBlocked"] or bool(block_reasons)
        if prev_state:
            conn.execute(
                """UPDATE patent.kg_export_state
                      SET current_revision_id=%s, export_blocked=%s, block_reasons=%s,
                          eligible_link_count=%s, updated_at=%s
                    WHERE tenant_id=%s AND matter_id=%s""",
                (revision["revision_id"], export_blocked, Jsonb(block_reasons),
                 state["eligibleLinkCount"], iso_now, tenant_id, matter_id),
            )
        else:
            conn.execute(
                """INSERT INTO patent.kg_export_state
                     (tenant_id, matter_id, current_revision_id, export_blocked, block_reasons,
                      eligible_link_count, updated_at)
                   VALUES (%s, %s, %s, %s, %s, %s, %s)""",
                (tenant_id, matter_id, revision["revision_id"], export_blocked, Jsonb(block_reasons),
                 state["eligibleLinkCount"], iso_now),
            )
        append_kg_audit(
            conn, tenant_id, matter_id, revision["revision_id"], event_type,
            revision["revision_id"], actor_user_id,
            {"revisionHash": revision_hash, "eligibleLinkCount": state["eligibleLinkCount"],
             "exportBlocked": export_blocked, "staleBindings": stale_bindings}, iso_now,
        )
        for event in audit_events or []:
            append_kg_audit(
                conn, tenant_id, matter_id, revision["revision_id"], str(event["eventType"]),
                event.get("subjectId"), str(event.get("actorUserId", actor_user_id)),
                event.get("details", {}), event.get("createdAt", iso_now),
            )
    return {
        "revisionId": str(revision["revision_id"]),
        "revisionHash": revision_hash,
        "canonicalJson": canonical,
        "exportBlocked": export_blocked,
        "blockReasons": block_reasons,
        "eligibleLinkCount": state["eligibleLinkCount"],
        "staleBindings": stale_bindings,
    }


def register_spec_binding(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, slot_id: str,
    claim_element_id: str | None, kg_revision_id: str, kg_node_ids: list[str],
    actor_user_id: str, now: datetime | str,
) -> JsonObject:
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        kg = _load_kg_by_revision(conn, kg_revision_id)
        if kg is None:
            raise KgError("kg_revision_not_found")
        fingerprint = compute_evidence_fingerprint(kg, kg_node_ids)
        row = _one(
            conn,
            """INSERT INTO patent.kg_spec_bindings
                 (tenant_id, matter_id, slot_id, claim_element_id, kg_revision_id, kg_node_ids,
                  evidence_fingerprint, status, created_at, updated_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s, 'fresh', %s, %s)
               ON CONFLICT (tenant_id, matter_id, slot_id, claim_element_id) DO UPDATE
                 SET kg_revision_id=EXCLUDED.kg_revision_id, kg_node_ids=EXCLUDED.kg_node_ids,
                     evidence_fingerprint=EXCLUDED.evidence_fingerprint, status='fresh',
                     stale_reason=NULL, updated_at=EXCLUDED.updated_at
               RETURNING binding_id""",
            (tenant_id, matter_id, slot_id, claim_element_id or "", kg_revision_id,
             list(kg_node_ids), fingerprint, iso_now, iso_now),
        )
        return {"bindingId": str(row["binding_id"]), "evidenceFingerprint": fingerprint}


def kg_export_gate(conn: Connection[Any], tenant_id: str, matter_id: str, actor_user_id: str,
                   now: datetime | str) -> JsonObject:
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        state = _one(
            conn,
            "SELECT current_revision_id, export_blocked, block_reasons, eligible_link_count FROM patent.kg_export_state WHERE tenant_id=%s AND matter_id=%s",
            (tenant_id, matter_id),
        )
        if state is None:
            return {"exportBlocked": True, "blockReasons": ["NO_KG_REVISION"], "eligibleLinkCount": 0, "currentRevisionId": None}
        kg = _load_kg_by_revision(conn, state["current_revision_id"])
        reasons = list(state["block_reasons"] or [])
        if kg is None:
            reasons.append("NO_KG_REVISION")
        else:
            for reason in kg.export_state()["blockReasons"]:
                if reason not in reasons:
                    reasons.append(reason)
        blocked = bool(state["export_blocked"]) or bool(reasons) or (kg is not None and kg.export_state()["exportBlocked"])
        return {
            "exportBlocked": blocked, "blockReasons": reasons,
            "eligibleLinkCount": state["eligible_link_count"],
            "currentRevisionId": str(state["current_revision_id"]) if state["current_revision_id"] else None,
        }


def persist_hypothesis_decision(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, base_kg: DisclosureKG,
    hypothesis_id: str, decision: str, actor_user_id: str, now: datetime | str,
    edited: JsonObject | None = None, reason: str | None = None,
) -> JsonObject:
    updated, audits = ratify_hypothesis(
        base_kg, hypothesis_id, decision, actor_user_id=actor_user_id,
        now=now if isinstance(now, datetime) else datetime.fromisoformat(_iso(now).replace("Z", "+00:00")),
        edited=edited, reason=reason,
    )
    revision = create_kg_revision(
        conn, tenant_id=tenant_id, matter_id=matter_id, kg=updated,
        actor_user_id=actor_user_id, now=now, event_type="kg_hypothesis_decision",
        audit_events=audits,
    )
    return {"revision": revision, "kg": updated, "auditEvents": audits}


# ---------------------------------------------------------------------------
# Interview persistence with DB-level HITL pause/resume.
# ---------------------------------------------------------------------------
def _load_session(conn: Connection[Any], session_id: str) -> JsonObject:
    session = _one(conn, "SELECT * FROM patent.kg_interview_sessions WHERE session_id=%s", (session_id,))
    if session is None:
        raise KgError("interview_session_not_found")
    return session


def _load_gaps(conn: Connection[Any], session_id: str) -> tuple[list[JsonObject], list[JsonObject]]:
    rows = _rows(
        conn,
        "SELECT gap_id, checklist_key, description, status, dependent_slots, waived_by_user_id, waiver_reason FROM patent.kg_coverage_gaps WHERE session_id=%s AND status IN ('open','waived') ORDER BY created_at, gap_id",
        (session_id,),
    )
    mapped = [{
        "gapId": str(row["gap_id"]), "checklistKey": row["checklist_key"],
        "description": row["description"], "status": row["status"],
        "dependentSlots": list(row["dependent_slots"] or []),
        "waivedByUserId": row["waived_by_user_id"], "waiverReason": row["waiver_reason"],
    } for row in rows]
    return ([g for g in mapped if g["status"] == "open"], [g for g in mapped if g["status"] == "waived"])


def create_interview_session(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, kg_revision_id: str,
    actor_user_id: str, now: datetime | str, question_budget: int = 3,
) -> JsonObject:
    iso_now = _iso(now)
    if question_budget < 1 or question_budget > 8:
        raise KgError("question_budget_invalid")
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        row = _one(
            conn,
            """INSERT INTO patent.kg_interview_sessions
                 (tenant_id, matter_id, kg_revision_id, status, turn, question_budget,
                  created_at, updated_at)
               VALUES (%s, %s, %s, 'collecting', 0, %s, %s, %s)
               RETURNING session_id, status, turn""",
            (tenant_id, matter_id, kg_revision_id, question_budget, iso_now, iso_now),
        )
        assert row is not None
        append_kg_audit(conn, tenant_id, matter_id, kg_revision_id, "interview_started",
                        row["session_id"], actor_user_id, {"questionBudget": question_budget}, iso_now)
        return {"sessionId": str(row["session_id"]), "status": row["status"], "turn": row["turn"]}


def worker_open_interview_turn(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, session_id: str,
    actor_user_id: str, now: datetime | str,
) -> JsonObject:
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        session = _load_session(conn, session_id)
        if session["status"] == "advanced":
            return {"sessionId": session_id, "status": "advanced", "turn": session["turn"],
                    "paused": False, "questions": [], "cards": []}
        kg_row = _one(conn, "SELECT document FROM patent.kg_revisions WHERE revision_id=%s", (session["kg_revision_id"],))
        if kg_row is None:
            raise KgError("kg_revision_not_found")
        kg = kg_from_document(kg_row["document"])
        open_gaps, waived_gaps = _load_gaps(conn, session_id)
        waived_keys = {gap["checklistKey"] for gap in waived_gaps}
        open_keys = {gap["checklistKey"] for gap in open_gaps}
        questions = next_questions(kg, budget=int(session["question_budget"]), waived_keys=waived_keys,
                                   open_gap_keys=open_keys)
        cards = hypothesis_cards(kg)
        if questions or cards:
            next_turn = int(session["turn"]) + 1
            turn = _one(
                conn,
                """INSERT INTO patent.kg_interview_turns
                     (session_id, tenant_id, matter_id, turn_seq, status, questions, cards, created_at)
                   VALUES (%s, %s, %s, %s, 'awaiting_human', %s, %s, %s)
                   ON CONFLICT (session_id, turn_seq) DO UPDATE SET questions=EXCLUDED.questions, cards=EXCLUDED.cards
                   RETURNING turn_id, turn_seq, status""",
                (session_id, tenant_id, matter_id, next_turn, Jsonb(questions), Jsonb(cards), iso_now),
            )
            conn.execute(
                """UPDATE patent.kg_interview_sessions
                      SET status='awaiting_human', turn=%s, pending_questions=%s, pending_cards=%s, updated_at=%s
                    WHERE session_id=%s""",
                (next_turn, Jsonb(questions), Jsonb(cards), iso_now, session_id),
            )
            append_kg_audit(conn, tenant_id, matter_id, session["kg_revision_id"], "interview_awaiting_human",
                            session_id, actor_user_id,
                            {"turn": next_turn, "questionCount": len(questions), "cardCount": len(cards)}, iso_now)
            return {"sessionId": str(session_id), "status": "awaiting_human", "paused": True,
                    "turn": next_turn, "turnId": str(turn["turn_id"]),
                    "questions": questions, "cards": cards}
        exit_state = interview_exit_state(kg, waived_gaps=waived_gaps, open_gaps=open_gaps,
                                          human_confirmed=False)
        status = "ready_to_advance" if exit_state["canExit"] else "awaiting_human"
        if open_gaps:
            status = "awaiting_human"
        conn.execute(
            "UPDATE patent.kg_interview_sessions SET status=%s, pending_questions='[]'::jsonb, pending_cards='[]'::jsonb, updated_at=%s WHERE session_id=%s",
            (status, iso_now, session_id),
        )
        append_kg_audit(conn, tenant_id, matter_id, session["kg_revision_id"], "interview_review_ready",
                        session_id, actor_user_id, {"status": status, "openGaps": len(open_gaps)}, iso_now)
        return {"sessionId": str(session_id), "status": status, "paused": status == "awaiting_human",
                "turn": session["turn"], "questions": [], "cards": [],
                "exitState": exit_state}


def ensure_attested_answer_node(
    kg: DisclosureKG, *, checklist_key: str, text: str, node_type: NodeType | None = None,
    tags: list[str] | None = None,
) -> tuple[DisclosureKG, KgNode]:
    primary = {
        "problem_field": "PROBLEM", "sequence": "STEP",
        "architecture_data_flow": "DATA_FLOW", "worked_embodiment": "EMBODIMENT",
        "technical_effect": "TECHNICAL_EFFECT", "parameters_thresholds": "PARAMETER",
        "alternatives": "ALTERNATIVE", "observability_artifacts": "OBSERVABLE_ARTIFACT",
        "glossary_terms": "TERM", "drawings_advisory": "EMBODIMENT",
        "commercial_advisory": "EMBODIMENT",
    }.get(checklist_key, "EMBODIMENT")
    chosen: NodeType = node_type or primary  # type: ignore[assignment]
    source_id = next_prefixed_id("SRC", {source.sourceId for source in kg.sources})
    sources = list(kg.sources)
    source_text = text.strip()
    if not source_text:
        raise KgError("answer_text_required")
    source = make_text_source(source_id, source_text, {"kind": "inventor_answer", "checklistKey": checklist_key})
    sources.append(source)
    anchor = make_anchor(source, 0, len(source_text))
    node_id = next_prefixed_id("KG.N", {node.id for node in kg.nodes})
    label = source_text[:80]
    node = KgNode(
        id=node_id, type=chosen, label=label, description=source_text,
        provenance="INVENTOR_ATTESTED", sourceId=source.sourceId, anchor=anchor,
        tags=tags or ["interview_answer"],
    )
    updated = DisclosureKG(
        schemaVersion=SCHEMA_VERSION, sources=sources, nodes=[*kg.nodes, node],
        edges=list(kg.edges), hypotheses=list(kg.hypotheses),
    )
    return updated, node


def _answer_is_unknown(answer: JsonObject) -> bool:
    if answer.get("decision") == "I_DONT_KNOW" or answer.get("unknown") is True:
        return True
    value = answer.get("answer")
    if isinstance(value, str) and value.strip().casefold().replace("’", "'") in {
        "i don't know", "i dont know", "don't know", "dont know", "unknown", "idk", "not sure",
    }:
        return True
    return False


def resume_interview_turn(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, session_id: str,
    response: JsonObject, actor_user_id: str, now: datetime | str,
) -> JsonObject:
    iso_now = _iso(now)
    now_dt = now if isinstance(now, datetime) else datetime.fromisoformat(iso_now.replace("Z", "+00:00"))
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        session = _load_session(conn, session_id)
        if session["status"] == "advanced":
            return {"sessionId": session_id, "status": "advanced", "advanced": True,
                    "turn": session["turn"]}
        turn_row = _one(
            conn,
            "SELECT * FROM patent.kg_interview_turns WHERE session_id=%s AND turn_seq=%s FOR UPDATE",
            (session_id, session["turn"]),
        )
        if turn_row is None or turn_row["status"] != "awaiting_human":
            raise KgError("no_pending_interview_turn")
        kg_row = _one(conn, "SELECT document FROM patent.kg_revisions WHERE revision_id=%s", (session["kg_revision_id"],))
        kg = kg_from_document(kg_row["document"])
        audits: list[JsonObject] = []
        changed = False
        # Explicit accept/edit/reject decisions on hypothesis cards.
        for decision in response.get("hypothesisDecisions", []) or []:
            hyp_id = str(decision.get("hypothesisId", ""))
            action = str(decision.get("decision", ""))
            kg, hyp_audits = ratify_hypothesis(
                kg, hyp_id, action, actor_user_id=actor_user_id, now=now_dt,
                edited=decision.get("edited"), reason=decision.get("reason"),
            )
            audits.extend(hyp_audits)
            changed = True
        answers = list(response.get("answers", []) or [])
        stored_answers = list(session["answers"] or [])
        for answer in answers:
            checklist_key = str(answer.get("checklistKey", "")).strip()
            if not checklist_key:
                raise KgError("checklist_key_required")
            stored_answers.append(answer)
            if _answer_is_unknown(answer):
                description = str(answer.get("text") or answer.get("reason") or f"Inventor does not know: {checklist_key}")
                existing = _one(
                    conn,
                    "SELECT gap_id FROM patent.kg_coverage_gaps WHERE session_id=%s AND checklist_key=%s AND status='open'",
                    (session_id, checklist_key),
                )
                item = next((entry for entry in CHECKLIST if entry["key"] == checklist_key), None)
                dependent_slots = list(item["dependentSlots"]) if item else []
                if existing is None:
                    gap = _one(
                        conn,
                        """INSERT INTO patent.kg_coverage_gaps
                             (tenant_id, matter_id, session_id, checklist_key, description, status,
                              dependent_slots, created_at, updated_at)
                           VALUES (%s, %s, %s, %s, %s, 'open', %s, %s, %s)
                           RETURNING gap_id""",
                        (tenant_id, matter_id, session_id, checklist_key, description[:1000],
                         dependent_slots, iso_now, iso_now),
                    )
                    append_kg_audit(conn, tenant_id, matter_id, session["kg_revision_id"],
                                    "coverage_gap_opened", gap["gap_id"], actor_user_id,
                                    {"checklistKey": checklist_key, "dependentSlots": dependent_slots}, iso_now)
                audits.append({"eventType": "interview_answer_unknown", "subjectId": checklist_key,
                               "actorUserId": actor_user_id, "createdAt": iso_now,
                               "details": {"checklistKey": checklist_key}})
            else:
                nodes_requested = answer.get("nodes")
                if nodes_requested:
                    for requested in nodes_requested:
                        kg, newNode = ensure_attested_answer_node(
                            kg, checklist_key=checklist_key,
                            text=str(requested.get("description", "")),
                            node_type=requested.get("type"),
                            tags=requested.get("tags"),
                        )
                        changed = True
                        append_kg_audit(conn, tenant_id, matter_id, session["kg_revision_id"],
                                        "kg_node_attested", newNode.id, actor_user_id,
                                        {"checklistKey": checklist_key, "nodeType": newNode.type}, iso_now)
                else:
                    kg, newNode = ensure_attested_answer_node(
                        kg, checklist_key=checklist_key,
                        text=str(answer.get("text", "")),
                        node_type=answer.get("nodeType"),
                    )
                    changed = True
                    append_kg_audit(conn, tenant_id, matter_id, session["kg_revision_id"],
                                    "kg_node_attested", newNode.id, actor_user_id,
                                    {"checklistKey": checklist_key, "nodeType": newNode.type}, iso_now)
                audits.append({"eventType": "interview_answer_recorded", "subjectId": checklist_key,
                               "actorUserId": actor_user_id, "createdAt": iso_now,
                               "details": {"checklistKey": checklist_key}})
        kg_revision_id = session["kg_revision_id"]
        if changed:
            revision = create_kg_revision(
                conn, tenant_id=tenant_id, matter_id=matter_id, kg=kg,
                actor_user_id=actor_user_id, now=iso_now,
                event_type="interview_turn_committed", audit_events=audits,
            )
            kg_revision_id = revision["revisionId"]
        else:
            for event in audits:
                append_kg_audit(conn, tenant_id, matter_id, kg_revision_id,
                                str(event["eventType"]), event.get("subjectId"), actor_user_id,
                                event.get("details", {}), iso_now)
        # Close gaps whose checklist requirement is now satisfied by eligible evidence.
        open_rows = _rows(
            conn,
            "SELECT gap_id, checklist_key FROM patent.kg_coverage_gaps WHERE session_id=%s AND status='open'",
            (session_id,),
        )
        for gap in open_rows:
            if _checklist_satisfied(kg, gap["checklist_key"]):
                conn.execute(
                    "UPDATE patent.kg_coverage_gaps SET status='closed', updated_at=%s WHERE gap_id=%s",
                    (iso_now, gap["gap_id"]),
                )
                append_kg_audit(conn, tenant_id, matter_id, kg_revision_id, "coverage_gap_closed",
                                gap["gap_id"], actor_user_id, {"checklistKey": gap["checklist_key"]}, iso_now)
        conn.execute(
            "UPDATE patent.kg_interview_turns SET status='completed', response=%s, completed_at=%s WHERE turn_id=%s",
            (Jsonb(response), iso_now, turn_row["turn_id"]),
        )
        conn.execute(
            "UPDATE patent.kg_interview_sessions SET kg_revision_id=%s, answers=%s, updated_at=%s WHERE session_id=%s",
            (kg_revision_id, Jsonb(stored_answers), iso_now, session_id),
        )
        open_gaps, waived_gaps = _load_gaps(conn, session_id)
        waived_keys = {gap["checklistKey"] for gap in waived_gaps}
        open_keys = {gap["checklistKey"] for gap in open_gaps}
        exit_state = interview_exit_state(kg, waived_gaps=waived_gaps, open_gaps=open_gaps,
                                          human_confirmed=bool(response.get("confirmAdvance")))
        result: JsonObject = {
            "sessionId": str(session_id), "kgRevisionId": str(kg_revision_id),
            "turn": session["turn"], "advanced": False,
            "exitState": exit_state,
        }
        if response.get("confirmAdvance"):
            if not exit_state["canExit"]:
                result["status"] = "blocked"
                result["error"] = "blocking_gaps_remain"
                append_kg_audit(conn, tenant_id, matter_id, kg_revision_id,
                                "interview_advance_blocked", session_id, actor_user_id,
                                {"blockingGaps": len(exit_state["openGaps"]),
                                 "blockingItems": [item["key"] for item in exit_state["blockingItems"]]}, iso_now)
                return result
            conn.execute(
                """UPDATE patent.kg_interview_sessions
                      SET status='advanced', confirmed_by_user_id=%s, confirmed_at=%s,
                          updated_at=%s WHERE session_id=%s""",
                (actor_user_id, iso_now, iso_now, session_id),
            )
            append_kg_audit(conn, tenant_id, matter_id, kg_revision_id, "interview_advanced",
                            session_id, actor_user_id,
                            {"blockedSlots": exit_state["blockedSlots"],
                             "waivedGaps": [gap["gapId"] for gap in waived_gaps]}, iso_now)
            result.update({"status": "advanced", "advanced": True})
            return result
        questions = next_questions(kg, budget=int(session["question_budget"]),
                                   waived_keys=waived_keys, open_gap_keys=open_keys)
        cards = hypothesis_cards(kg)
        if open_gaps or questions or cards:
            next_turn = int(session["turn"]) + 1
            new_turn = _one(
                conn,
                """INSERT INTO patent.kg_interview_turns
                     (session_id, tenant_id, matter_id, turn_seq, status, questions, cards, created_at)
                   VALUES (%s, %s, %s, %s, 'awaiting_human', %s, %s, %s)
                   RETURNING turn_id, turn_seq""",
                (session_id, tenant_id, matter_id, next_turn, Jsonb(questions), Jsonb(cards), iso_now),
            )
            conn.execute(
                """UPDATE patent.kg_interview_sessions
                      SET status='awaiting_human', turn=%s, pending_questions=%s,
                          pending_cards=%s, updated_at=%s WHERE session_id=%s""",
                (next_turn, Jsonb(questions), Jsonb(cards), iso_now, session_id),
            )
            result.update({"status": "awaiting_human", "turn": next_turn,
                           "turnId": str(new_turn["turn_id"]), "questions": questions, "cards": cards})
        else:
            conn.execute(
                """UPDATE patent.kg_interview_sessions
                      SET status='ready_to_advance', pending_questions='[]'::jsonb,
                          pending_cards='[]'::jsonb, updated_at=%s WHERE session_id=%s""",
                (iso_now, session_id),
            )
            result["status"] = "ready_to_advance"
        return result


def confirm_interview_advance(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, session_id: str,
    actor_user_id: str, now: datetime | str,
) -> JsonObject:
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        session = _load_session(conn, session_id)
        if session["status"] == "advanced":
            return {"sessionId": str(session_id), "status": "advanced", "advanced": True,
                    "confirmedByUserId": session["confirmed_by_user_id"]}
        kg_row = _one(conn, "SELECT document FROM patent.kg_revisions WHERE revision_id=%s", (session["kg_revision_id"],))
        kg = kg_from_document(kg_row["document"])
        open_gaps, waived_gaps = _load_gaps(conn, session_id)
        exit_state = interview_exit_state(kg, waived_gaps=waived_gaps, open_gaps=open_gaps,
                                          human_confirmed=True)
        if not exit_state["canExit"]:
            append_kg_audit(conn, tenant_id, matter_id, session["kg_revision_id"],
                            "interview_advance_blocked", session_id, actor_user_id,
                            {"openGaps": len(open_gaps),
                             "blockingItems": [item["key"] for item in exit_state["blockingItems"]]}, iso_now)
            return {"sessionId": str(session_id), "status": session["status"], "advanced": False,
                    "error": "blocking_gaps_remain", "exitState": exit_state}
        conn.execute(
            """UPDATE patent.kg_interview_sessions
                  SET status='advanced', confirmed_by_user_id=%s, confirmed_at=%s, updated_at=%s
                WHERE session_id=%s""",
            (actor_user_id, iso_now, iso_now, session_id),
        )
        append_kg_audit(conn, tenant_id, matter_id, session["kg_revision_id"], "interview_advanced",
                        session_id, actor_user_id,
                        {"blockedSlots": exit_state["blockedSlots"],
                         "waivedGaps": [gap["gapId"] for gap in waived_gaps]}, iso_now)
        return {"sessionId": str(session_id), "status": "advanced", "advanced": True,
                "confirmedByUserId": actor_user_id, "exitState": exit_state}


def waive_coverage_gap(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, session_id: str,
    gap_id: str, reason: str, actor_user_id: str, now: datetime | str,
) -> JsonObject:
    iso_now = _iso(now)
    if not reason or not reason.strip() or len(reason.strip()) > 1000:
        raise KgError("reason_required")
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        session = _load_session(conn, session_id)
        row = _one(
            conn,
            """UPDATE patent.kg_coverage_gaps
                  SET status='waived', waived_by_user_id=%s, waiver_reason=%s,
                      waived_at=%s, updated_at=%s
                WHERE gap_id=%s AND session_id=%s AND status='open'
                RETURNING gap_id, checklist_key, dependent_slots, status""",
            (actor_user_id, reason.strip(), iso_now, iso_now, gap_id, session_id),
        )
        if row is None:
            raise KgError("coverage_gap_not_found")
        append_kg_audit(conn, tenant_id, matter_id, session["kg_revision_id"],
                        "coverage_gap_waived", gap_id, actor_user_id,
                        {"checklistKey": row["checklist_key"],
                         "dependentSlots": list(row["dependent_slots"] or []),
                         "reason": reason.strip()}, iso_now)
        # Waived gaps keep dependent specification slots visibly blocked.
        for slot in row["dependent_slots"] or []:
            conn.execute(
                """INSERT INTO patent.spec_slots
                     (tenant_id, matter_id, slot_id, claim_revision_id, kind, heading, status, created_at, updated_at)
                   VALUES (%s, %s, %s, NULL, 'details', %s, 'blocked_stale', %s, %s)
                   ON CONFLICT (tenant_id, matter_id, slot_id) DO UPDATE
                     SET status='blocked_stale', updated_at=EXCLUDED.updated_at""",
                (tenant_id, matter_id, slot, f"Blocked by waived coverage gap: {row['checklist_key']}",
                 iso_now, iso_now),
            )
        open_gaps, waived_gaps = _load_gaps(conn, session_id)
        kg_row = _one(conn, "SELECT document FROM patent.kg_revisions WHERE revision_id=%s", (session["kg_revision_id"],))
        kg = kg_from_document(kg_row["document"])
        state = interview_exit_state(kg, waived_gaps=waived_gaps, open_gaps=open_gaps, human_confirmed=False)
        return {
            "gapId": str(row["gap_id"]), "status": row["status"],
            "dependentSlots": list(row["dependent_slots"] or []),
            "blockedSlots": state["blockedSlots"],
        }


def blocked_dependent_slots(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, session_id: str,
    actor_user_id: str, now: datetime | str,
) -> list[str]:
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        session = _load_session(conn, session_id)
        kg_row = _one(conn, "SELECT document FROM patent.kg_revisions WHERE revision_id=%s", (session["kg_revision_id"],))
        kg = kg_from_document(kg_row["document"])
        open_gaps, waived_gaps = _load_gaps(conn, session_id)
        return interview_exit_state(kg, waived_gaps=waived_gaps, open_gaps=open_gaps)["blockedSlots"]


class InterviewModelAdapter(Protocol):
    """Outer model edge for proposing questions/hypotheses; never evidence."""

    def propose(self, context: JsonObject) -> object: ...
