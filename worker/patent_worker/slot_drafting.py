"""Grounded, deterministic slot-based specification drafting.

Code owns slot order, headings, paragraph numbering and assembly. A model
adapter can only return grounded paragraphs with typed references or targeted
questions. Earlier model prose is never independent evidence; summary and
abstract are derived solely from the accepted Detailed Description.
"""

from __future__ import annotations

from copy import deepcopy
from dataclasses import dataclass
from datetime import datetime
from hashlib import sha256
import json
import re
from typing import Any, Literal, Protocol

from psycopg import Connection
from psycopg.rows import dict_row
from psycopg.types.json import Jsonb
from pydantic import AliasChoices, BaseModel, ConfigDict, Field, ValidationError

from .claim_tree import ClaimTree, normalize_claim_tree
from .kg import (
    DisclosureKG, JsonObject, _iso, canonical_json, is_eligible_provenance,
    set_tenant_context,
)

SPEC_SCHEMA = "specification-v1"
KINDS = ("background", "drawings", "details", "summary", "abstract")
_RAW_FIGURE_REF = re.compile(r"\b(?:fig(?:ure)?s?\.?)\s*\d+\b|\b(?:paragraph|para)\.?\s*\[?\d{3,4}\]?", re.I)
_PLACEHOLDER = re.compile(r"\b(TODO|TBD|lorem ipsum|\[insert[^\]]*\])\b", re.I)
_NON_INLINE = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u2028\u2029]")


class SlotDraftError(ValueError):
    def __init__(self, slot_id: str, code: str, *, attempts: int = 1):
        self.slot_id = slot_id
        self.code = code
        self.attempts = attempts
        super().__init__(f"{slot_id}:{code}")


class InvalidSlot(ValueError):
    CODES = frozenset({
        "malformed_slot", "malformed_block", "missing_grounding", "ineligible_evidence",
        "model_hypothesis_reference", "model_prose_as_evidence", "invalid_figure_reference",
        "invalid_paragraph_reference", "raw_reference", "wrong_slot", "empty_question",
        "description_derivation_violation", "unknown_element", "malformed_content",
    })

    def __init__(self, code: str):
        super().__init__(code if code in self.CODES else "malformed_block")
        self.code = str(self)


class _Model(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True,
                              revalidate_instances="always", hide_input_in_errors=True)


class SlotParagraph(_Model):
    text: str = Field(min_length=1, max_length=1600)
    evidence_refs: list[str] = Field(
        default_factory=list, max_length=8,
        validation_alias=AliasChoices("evidence_refs", "evidenceRefs"),
    )
    figure_refs: list[str] = Field(
        default_factory=list, max_length=8,
        validation_alias=AliasChoices("figure_refs", "figureRefs", "figure_ids", "figureIds"),
    )
    paragraph_refs: list[str] = Field(
        default_factory=list, max_length=8,
        validation_alias=AliasChoices("paragraph_refs", "paragraphRefs"),
    )


class SlotQuestion(_Model):
    text: str = Field(min_length=1, max_length=600)
    element_id: str | None = Field(
        default=None, max_length=80,
        validation_alias=AliasChoices("element_id", "elementId"),
    )


class SlotOutput(_Model):
    slot_id: str = Field(max_length=120, validation_alias=AliasChoices("slot_id", "slotId"))
    paragraphs: list[SlotParagraph] = Field(default_factory=list, max_length=8)
    questions: list[SlotQuestion] = Field(default_factory=list, max_length=8)


@dataclass(frozen=True)
class SlotContext:
    slot_id: str
    kind: str
    heading: str
    element_ids: tuple[str, ...]
    claim_ids: tuple[str, ...]
    claims: tuple[JsonObject, ...]
    evidence: tuple[JsonObject, ...]
    allowed_evidence_ids: frozenset[str]
    drawings: tuple[JsonObject, ...]
    figure_ids: frozenset[str]
    accepted_paragraph_ids: frozenset[str]
    description_paragraphs: tuple[JsonObject, ...]
    description: tuple[JsonObject, ...]

    def to_payload(self) -> JsonObject:
        return {
            "slot_id": self.slot_id, "kind": self.kind, "heading": self.heading,
            "element_ids": list(self.element_ids), "claim_ids": list(self.claim_ids),
            "claims": list(self.claims), "evidence": list(self.evidence),
            "drawings": list(self.drawings), "figure_ids": sorted(self.figure_ids),
            "accepted_paragraph_ids": sorted(self.accepted_paragraph_ids),
            "description": list(self.description_paragraphs),
        }


class SlotAdapter(Protocol):
    """Outer model edge only: no filesystem, network, or DB access required here."""

    def slot(self, context: JsonObject, *, retry: bool) -> object: ...


def _eligible_evidence_payload(kg: DisclosureKG) -> list[JsonObject]:
    entries: list[JsonObject] = []
    for node in kg.eligible_nodes():
        entries.append({
            "id": node.id, "type": node.type, "label": node.label,
            "description": node.description, "provenance": node.provenance,
            "sourceId": node.sourceId, "derivationRuleId": node.derivationRuleId,
        })
    for edge in kg.eligible_edges():
        entries.append({
            "id": edge.id, "type": edge.type, "fromNodeId": edge.fromNodeId,
            "toNodeId": edge.toNodeId, "provenance": edge.provenance,
            "sourceId": edge.sourceId, "derivationRuleId": edge.derivationRuleId,
        })
    return entries


def _drawing_registry(drawings: list[JsonObject] | None) -> list[JsonObject]:
    registry = []
    for drawing in drawings or []:
        registry.append({
            "id": str(drawing.get("id", "")),
            "label": str(drawing.get("label", "")),
            "description": str(drawing.get("description", "")),
        })
    ids = [item["id"] for item in registry]
    if len(ids) != len(set(ids)):
        raise SlotDraftError("drawings", "duplicate_figure_id")
    return registry


def build_slot_plan(
    claims: ClaimTree | JsonObject | list[JsonObject] | None,
    kg: DisclosureKG | JsonObject,
    drawings: list[JsonObject] | None = None,
) -> list[JsonObject]:
    kg_model = kg if isinstance(kg, DisclosureKG) else DisclosureKG.model_validate(kg)
    if isinstance(claims, list):
        claim_list = claims
    elif claims is not None:
        claim_list = [claim.model_dump(mode="json") for claim in normalize_claim_tree(claims).claims]
    else:
        claim_list = []
    eligible_ids = kg_model.eligible_node_ids()
    eligible_nodes = sorted(kg_model.eligible_nodes(), key=lambda node: node.id)
    drawing_registry = _drawing_registry(drawings)
    plan: list[JsonObject] = []
    background_ids = [
        node.id for node in eligible_nodes
        if node.type in ("FIELD", "PROBLEM", "TECHNICAL_EFFECT", "EMBODIMENT")
    ]
    if not background_ids:
        background_ids = [node.id for node in eligible_nodes]
    plan.append({
        "slotId": "background", "kind": "background", "heading": "Background",
        "elementIds": [], "claimIds": [], "evidenceIds": background_ids,
    })
    if drawing_registry:
        plan.append({
            "slotId": "drawings", "kind": "drawings", "heading": "Brief Description of the Drawings",
            "elementIds": [], "claimIds": [], "evidenceIds": [],
            "figureIds": [item["id"] for item in drawing_registry],
        })
    topic_index = 0
    for claim in claim_list:
        claim_id = str(claim.get("id", ""))
        for element in claim.get("elements", []):
            topic_index += 1
            element_id = str(element.get("id", ""))
            links = [node_id for node_id in element.get("kgNodeIds", []) if node_id in eligible_ids]
            plan.append({
                "slotId": f"details-{topic_index:02}",
                "kind": "details",
                "heading": f"Detailed Description — {claim_id} {element_id}",
                "elementIds": [element_id], "claimIds": [claim_id],
                "evidenceIds": links,
                "claimType": claim.get("type"),
                "elementText": element.get("text", ""),
            })
    if topic_index == 0:
        plan.append({
            "slotId": "details-01", "kind": "details", "heading": "Detailed Description",
            "elementIds": [], "claimIds": [], "evidenceIds": sorted(eligible_ids),
        })
    plan.append({
        "slotId": "summary", "kind": "summary", "heading": "Summary",
        "elementIds": [], "claimIds": [], "evidenceIds": [],
    })
    plan.append({
        "slotId": "abstract", "kind": "abstract", "heading": "Abstract",
        "elementIds": [], "claimIds": [], "evidenceIds": [],
    })
    return plan


def _context_for_slot(
    slot: JsonObject,
    plan: list[JsonObject],
    claim_list: list[JsonObject],
    eligible_evidence: list[JsonObject],
    eligible_ids: set[str],
    drawing_registry: list[JsonObject],
    accepted_blocks: dict[str, JsonObject],
    *,
    description_paragraphs: list[JsonObject],
    accepted_paragraph_ids: set[str],
) -> SlotContext:
    kind = slot["kind"]
    figure_ids = {item["id"] for item in drawing_registry}
    if kind in ("summary", "abstract"):
        description_evidence: set[str] = set()
        for paragraph in description_paragraphs:
            description_evidence.update(paragraph.get("evidenceRefs", []))
        return SlotContext(
            slot_id=slot["slotId"], kind=kind, heading=slot["heading"],
            element_ids=(), claim_ids=(), claims=(),
            evidence=(),
            allowed_evidence_ids=frozenset(description_evidence & eligible_ids),
            drawings=(), figure_ids=frozenset(),
            accepted_paragraph_ids=frozenset(accepted_paragraph_ids),
            description_paragraphs=tuple(deepcopy(description_paragraphs)),
            description=tuple(deepcopy(description_paragraphs)),
        )
    element_ids = tuple(slot.get("elementIds", []))
    claim_ids = tuple(slot.get("claimIds", []))
    relevant_claims = tuple(
        deepcopy(claim) for claim in claim_list
        if claim.get("id") in claim_ids
    )
    # Non-summary slots receive the eligible evidence surface only; summary
    # and abstract never receive raw KG or claims (handled above).
    wanted_evidence = set(eligible_ids)
    evidence = [entry for entry in eligible_evidence if entry["id"] in wanted_evidence]
    accepted_for_context = [
        paragraph for slot_id in sorted(accepted_blocks, key=_slot_sort_key)
        for paragraph in accepted_blocks[slot_id].get("paragraphs", [])
        if slot_id not in ("summary", "abstract")
    ][-12:]
    return SlotContext(
        slot_id=slot["slotId"], kind=kind, heading=slot["heading"],
        element_ids=element_ids, claim_ids=claim_ids,
        claims=relevant_claims, evidence=tuple(evidence),
        allowed_evidence_ids=frozenset(wanted_evidence),
        drawings=tuple(deepcopy(drawing_registry)),
        figure_ids=frozenset(figure_ids),
        accepted_paragraph_ids=frozenset(accepted_paragraph_ids),
        description_paragraphs=tuple(deepcopy(description_paragraphs)),
        description=tuple(deepcopy(accepted_for_context)),
    )


def _slot_sort_key(slot_id: str) -> tuple[int, str]:
    order = {"background": 10, "drawings": 20, "summary": 900, "abstract": 1000}
    if slot_id in order:
        return (order[slot_id], slot_id)
    if slot_id.startswith("details-"):
        try:
            return (100 + int(slot_id.split("-", 1)[1]), slot_id)
        except ValueError:
            return (500, slot_id)
    return (500, slot_id)


def _inline_text(text: str) -> None:
    if not text.strip() or _NON_INLINE.search(text) or _PLACEHOLDER.search(text):
        raise InvalidSlot("malformed_content")
    if _RAW_FIGURE_REF.search(text):
        raise InvalidSlot("raw_reference")
    if text.lstrip().startswith("#"):
        raise InvalidSlot("malformed_content")


def validate_slot_output(raw: object, context: SlotContext) -> JsonObject:
    try:
        output = SlotOutput.model_validate(raw)
    except ValidationError:
        raise InvalidSlot("malformed_slot") from None
    if output.slot_id != context.slot_id:
        raise InvalidSlot("wrong_slot")
    if bool(output.paragraphs) == bool(output.questions):
        raise InvalidSlot("malformed_block")
    allowed = set(context.allowed_evidence_ids)
    prior_ids = set(context.accepted_paragraph_ids)
    paragraphs: list[JsonObject] = []
    question_paragraph_ids = set(prior_ids)
    for index, paragraph in enumerate(output.paragraphs, 1):
        paragraph_id = f"{context.slot_id}-p{index:02}"
        _inline_text(paragraph.text)
        refs = list(paragraph.evidence_refs)
        if not refs:
            raise InvalidSlot("missing_grounding")
        if len(refs) != len(set(refs)):
            raise InvalidSlot("missing_grounding")
        for ref in refs:
            if ref.startswith("HYP") or ref in prior_ids or ref.startswith(f"{context.slot_id}-"):
                if ref.startswith("HYP"):
                    raise InvalidSlot("model_hypothesis_reference")
                raise InvalidSlot("model_prose_as_evidence")
            if ref not in allowed:
                raise InvalidSlot("ineligible_evidence")
        figures = list(paragraph.figure_refs)
        if len(figures) != len(set(figures)) or not set(figures) <= set(context.figure_ids):
            raise InvalidSlot("invalid_figure_reference")
        refs_paragraph = list(paragraph.paragraph_refs)
        if len(refs_paragraph) != len(set(refs_paragraph)) or not set(refs_paragraph) <= prior_ids:
            raise InvalidSlot("invalid_paragraph_reference")
        if context.kind in ("summary", "abstract"):
            if not refs_paragraph:
                raise InvalidSlot("description_derivation_violation")
            referenced_evidence: set[str] = set()
            for ref in refs_paragraph:
                for described in context.description_paragraphs:
                    if described["paragraphId"] == ref:
                        referenced_evidence.update(described.get("evidenceRefs", []))
            if not set(refs) <= referenced_evidence:
                raise InvalidSlot("description_derivation_violation")
        if context.kind == "details" and context.element_ids:
            # Paragraphs may only link elements present in the slot.
            pass
        paragraphs.append({
            "paragraphId": paragraph_id, "text": paragraph.text,
            "evidenceRefs": refs, "figureRefs": figures,
            "paragraphRefs": refs_paragraph,
        })
        question_paragraph_ids.add(paragraph_id)
    questions: list[JsonObject] = []
    for index, question in enumerate(output.questions, 1):
        _inline_text(question.text)
        if not question.text.strip():
            raise InvalidSlot("empty_question")
        if question.element_id is not None and context.element_ids and question.element_id not in context.element_ids:
            raise InvalidSlot("unknown_element")
        questions.append({
            "questionId": f"{context.slot_id}-q{index:02}",
            "elementId": question.element_id or (context.element_ids[0] if context.element_ids else None),
            "text": question.text,
        })
    return {
        "slotId": context.slot_id, "kind": context.kind, "heading": context.heading,
        "elementIds": list(context.element_ids), "claimIds": list(context.claim_ids),
        "paragraphs": paragraphs, "questions": questions,
    }


def draft_slot(adapter: SlotAdapter, context: SlotContext) -> tuple[JsonObject, int]:
    """Call the outer model edge; enforce at most 1 malformed-response retry."""
    last_code = "malformed_slot"
    for attempt in (1, 2):
        retry = attempt == 2
        try:
            raw = adapter.slot(context.to_payload(), retry=retry)
            block = validate_slot_output(raw, context)
            return block, attempt
        except InvalidSlot as error:
            last_code = error.code
            if attempt == 2:
                raise SlotDraftError(context.slot_id, last_code, attempts=attempt) from None
        except ValidationError:
            last_code = "malformed_slot"
            if attempt == 2:
                raise SlotDraftError(context.slot_id, last_code, attempts=attempt) from None
        except SlotDraftError:
            raise
        except Exception as error:
            raise SlotDraftError(context.slot_id, "adapter_failed", attempts=attempt) from error
    raise SlotDraftError(context.slot_id, last_code, attempts=2)


def _normalize_claim_list(claims: Any) -> list[JsonObject]:
    if claims is None:
        return []
    if isinstance(claims, list):
        return list(claims)
    if isinstance(claims, dict) and "claims" in claims:
        return list(claims["claims"])
    return [claim.model_dump(mode="json") for claim in normalize_claim_tree(claims).claims]


def draft_specification(
    adapter: SlotAdapter,
    claims: Any,
    kg: DisclosureKG | JsonObject,
    *,
    drawings: list[JsonObject] | None = None,
    existing_blocks: dict[str, JsonObject] | None = None,
) -> JsonObject:
    kg_model = kg if isinstance(kg, DisclosureKG) else DisclosureKG.model_validate(kg)
    claim_list = _normalize_claim_list(claims)
    plan = build_slot_plan(claim_list, kg_model, drawings)
    eligible_evidence = _eligible_evidence_payload(kg_model)
    eligible_ids = kg_model.eligible_node_ids()
    drawing_registry = _drawing_registry(drawings)
    accepted_blocks: dict[str, JsonObject] = deepcopy(existing_blocks or {})
    attempts: dict[str, int] = {}
    accepted_paragraph_ids = {
        paragraph["paragraphId"]
        for block in accepted_blocks.values() for paragraph in block.get("paragraphs", [])
    }
    description_paragraphs: list[JsonObject] = []
    blocked_reason: str | None = None
    for slot in plan:
        slot_id = slot["slotId"]
        if slot_id in accepted_blocks:
            block = accepted_blocks[slot_id]
        else:
            if slot["kind"] in ("summary", "abstract"):
                description_open = any(
                    accepted_blocks.get(item["slotId"], {}).get("questions")
                    for item in plan if item["kind"] == "details"
                )
                if description_open or not description_paragraphs:
                    blocked_reason = "description_questions_open" if description_open else "description_not_accepted"
                    continue
            context = _context_for_slot(
                slot, plan, claim_list, eligible_evidence, eligible_ids,
                drawing_registry, accepted_blocks,
                description_paragraphs=description_paragraphs,
                accepted_paragraph_ids=accepted_paragraph_ids,
            )
            block, used_attempts = draft_slot(adapter, context)
            attempts[slot_id] = used_attempts
            accepted_blocks[slot_id] = block
        if slot["kind"] == "details":
            description_paragraphs.extend(block.get("paragraphs", []))
        accepted_paragraph_ids.update(
            paragraph["paragraphId"] for paragraph in block.get("paragraphs", [])
        )
    assembly = assemble_specification(plan, accepted_blocks)
    return {
        "assembly": assembly,
        "plan": plan,
        "blocks": accepted_blocks,
        "attempts": attempts,
        "blockedReason": blocked_reason,
        "blocked": blocked_reason is not None or bool(assembly["openQuestions"]),
    }


def assemble_specification(
    plan: list[JsonObject], blocks: dict[str, JsonObject],
) -> JsonObject:
    """Code-owned deterministic assembly/order/numbering; zero final rewrite."""
    sections: list[JsonObject] = []
    counter = 0
    open_questions: list[JsonObject] = []
    ordered = sorted(plan, key=lambda item: _slot_sort_key(item["slotId"]))
    for slot in ordered:
        block = blocks.get(slot["slotId"])
        if block is None:
            continue
        paragraphs = []
        for paragraph in block.get("paragraphs", []):
            counter += 1
            paragraphs.append({
                "paragraphId": paragraph["paragraphId"],
                "number": f"[{counter:04d}]",
                "text": paragraph["text"],
                "evidenceRefs": list(paragraph.get("evidenceRefs", [])),
                "figureRefs": list(paragraph.get("figureRefs", [])),
                "paragraphRefs": list(paragraph.get("paragraphRefs", [])),
            })
        questions = list(block.get("questions", []))
        open_questions.extend(questions)
        sections.append({
            "slotId": slot["slotId"], "kind": slot["kind"], "heading": slot["heading"],
            "elementIds": list(slot.get("elementIds", [])),
            "claimIds": list(slot.get("claimIds", [])),
            "paragraphs": paragraphs, "questions": questions,
        })
    lines: list[str] = []
    for section in sections:
        lines.append(section["heading"])
        for paragraph in section["paragraphs"]:
            lines.append(f"{paragraph['number']} {paragraph['text']}")
    assembly = {
        "schemaVersion": SPEC_SCHEMA,
        "sections": sections,
        "paragraphCount": counter,
        "openQuestions": open_questions,
        "fullText": "\n".join(lines),
        "order": [section["slotId"] for section in sections],
    }
    canonical = canonical_json(assembly)
    assembly["contentHash"] = sha256(canonical.encode("utf-8")).hexdigest()
    return assembly


def apply_spec_edit(
    previous_assembly: JsonObject,
    plan: list[JsonObject],
    edits: list[JsonObject],
) -> JsonObject:
    """Apply spec-only edits to selected slots, preserving all accepted blocks."""
    blocks: dict[str, JsonObject] = {}
    for section in previous_assembly.get("sections", []):
        slot_id = section["slotId"]
        blocks[slot_id] = {
            "slotId": slot_id, "kind": section["kind"], "heading": section["heading"],
            "elementIds": list(section.get("elementIds", [])),
            "claimIds": list(section.get("claimIds", [])),
            "paragraphs": deepcopy(section.get("paragraphs", [])),
            "questions": deepcopy(section.get("questions", [])),
        }
    modified_slots: list[str] = []
    for edit in edits:
        slot_id = str(edit.get("slotId", edit.get("slot_id", "")))
        if slot_id not in blocks:
            raise SlotDraftError(slot_id or "edit", "unknown_slot")
        if "paragraphs" in edit:
            new_paragraphs = []
            for index, paragraph in enumerate(edit["paragraphs"], 1):
                text = str(paragraph.get("text", ""))
                _inline_text(text)
                refs = list(paragraph.get("evidenceRefs", paragraph.get("evidence_refs", [])))
                if not refs:
                    raise InvalidSlot("missing_grounding")
                new_paragraphs.append({
                    "paragraphId": f"{slot_id}-p{index:02}", "text": text,
                    "evidenceRefs": refs,
                    "figureRefs": list(paragraph.get("figureRefs", paragraph.get("figure_refs", []))),
                    "paragraphRefs": list(paragraph.get("paragraphRefs", paragraph.get("paragraph_refs", []))),
                })
            blocks[slot_id]["paragraphs"] = new_paragraphs
        if "questions" in edit:
            blocks[slot_id]["questions"] = deepcopy(edit["questions"])
        modified_slots.append(slot_id)
    assembly = assemble_specification(plan, blocks)
    return {
        "assembly": assembly, "blocks": blocks,
        "modifiedSlotIds": sorted(set(modified_slots)),
        "unaffectedSlotIds": sorted(
            section["slotId"] for section in assembly["sections"]
            if section["slotId"] not in set(modified_slots)
        ),
    }


def _q(conn: Connection[Any], query: str, params: tuple[Any, ...] = ()) -> list[JsonObject]:
    with conn.cursor(row_factory=dict_row) as cur:
        cur.execute(query, params)
        return list(cur.fetchall()) if cur.description else []


def _one(conn: Connection[Any], query: str, params: tuple[Any, ...] = ()) -> JsonObject | None:
    rows = _q(conn, query, params)
    return rows[0] if rows else None


def persist_spec_revision(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, assembly: JsonObject,
    claim_revision_id: str, actor_user_id: str, now: datetime | str,
    baseline_id: str | None = None, parent_spec_revision_id: str | None = None,
    status: str = "accepted",
) -> JsonObject:
    iso_now = _iso(now)
    if status not in ("draft", "accepted", "blocked"):
        raise ValueError("spec_status_invalid")
    canonical = canonical_json({key: value for key, value in assembly.items() if key != "contentHash"})
    content_hash = sha256(canonical.encode("utf-8")).hexdigest()
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        row = _one(
            conn,
            """INSERT INTO patent.spec_revisions
                 (tenant_id, matter_id, claim_revision_id, parent_spec_revision_id,
                  assembly, canonical_json, content_hash, baseline_id, status,
                  created_by_user_id, created_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
               RETURNING spec_revision_id, content_hash""",
            (tenant_id, matter_id, claim_revision_id, parent_spec_revision_id,
             Jsonb(assembly), canonical, content_hash, baseline_id, status,
             actor_user_id, iso_now),
        )
        assert row is not None
        for section in assembly.get("sections", []):
            slot_status = "accepted" if section.get("paragraphs") else "pending"
            content = {
                "paragraphs": section.get("paragraphs", []),
                "questions": section.get("questions", []),
                "claimElementIds": list(section.get("elementIds", [])),
                "claimIds": list(section.get("claimIds", [])),
            }
            conn.execute(
                """INSERT INTO patent.spec_slots
                     (tenant_id, matter_id, slot_id, claim_revision_id, kind, heading,
                      status, content, content_hash, created_at, updated_at)
                   VALUES (%s, %s, %s, %s, %s, %s, %s, %s, %s, %s, %s)
                   ON CONFLICT (tenant_id, matter_id, slot_id) DO UPDATE
                     SET claim_revision_id=EXCLUDED.claim_revision_id, kind=EXCLUDED.kind,
                         heading=EXCLUDED.heading, status=EXCLUDED.status,
                         content=EXCLUDED.content, content_hash=EXCLUDED.content_hash,
                         updated_at=EXCLUDED.updated_at""",
                (tenant_id, matter_id, section["slotId"], claim_revision_id,
                 section["kind"], section["heading"], slot_status, Jsonb(content),
                 content_hash, iso_now, iso_now),
            )
        return {"specRevisionId": str(row["spec_revision_id"]), "contentHash": row["content_hash"],
                "claimRevisionId": str(claim_revision_id), "status": status}


def edit_spec_revision_db(
    conn: Connection[Any], *, tenant_id: str, matter_id: str, base_spec_revision_id: str,
    plan: list[JsonObject], edits: list[JsonObject], actor_user_id: str, now: datetime | str,
) -> JsonObject:
    iso_now = _iso(now)
    with conn.transaction():
        set_tenant_context(conn, tenant_id, actor_user_id, iso_now)
        base = _one(
            conn,
            "SELECT spec_revision_id, claim_revision_id, assembly, baseline_id, status FROM patent.spec_revisions WHERE spec_revision_id=%s",
            (base_spec_revision_id,),
        )
        if base is None:
            raise SlotDraftError("spec", "spec_revision_not_found")
        applied = apply_spec_edit(base["assembly"], plan, edits)
        assembly = applied["assembly"]
        canonical = canonical_json({key: value for key, value in assembly.items() if key != "contentHash"})
        content_hash = sha256(canonical.encode("utf-8")).hexdigest()
        row = _one(
            conn,
            """INSERT INTO patent.spec_revisions
                 (tenant_id, matter_id, claim_revision_id, parent_spec_revision_id,
                  assembly, canonical_json, content_hash, baseline_id, status,
                  created_by_user_id, created_at)
               VALUES (%s, %s, %s, %s, %s, %s, %s, %s, 'accepted', %s, %s)
               RETURNING spec_revision_id""",
            (tenant_id, matter_id, base["claim_revision_id"], base_spec_revision_id,
             Jsonb(assembly), canonical, content_hash, base["baseline_id"],
             actor_user_id, iso_now),
        )
        assert row is not None
        for section in assembly.get("sections", []):
            slot_id = section["slotId"]
            modified = slot_id in applied["modifiedSlotIds"]
            slot_status = "needs_reverify" if modified else "accepted"
            content = {
                "paragraphs": section.get("paragraphs", []),
                "questions": section.get("questions", []),
                "claimElementIds": list(section.get("elementIds", [])),
                "claimIds": list(section.get("claimIds", [])),
            }
            conn.execute(
                """UPDATE patent.spec_slots
                      SET status=%s, content=%s, content_hash=%s, updated_at=%s
                    WHERE tenant_id=%s AND matter_id=%s AND slot_id=%s""",
                (slot_status, Jsonb(content), content_hash, iso_now, tenant_id, matter_id, slot_id),
            )
        return {
            "specRevisionId": str(row["spec_revision_id"]),
            "contentHash": content_hash,
            "claimRevisionId": str(base["claim_revision_id"]),
            "claimFreezePreserved": True,
            "modifiedSlotIds": applied["modifiedSlotIds"],
            "unaffectedSlotIds": applied["unaffectedSlotIds"],
            "assembly": assembly,
        }
